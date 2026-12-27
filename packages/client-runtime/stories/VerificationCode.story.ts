import { WS_METHODS } from "@t3tools/contracts/rpc";
import { UsageSummary } from "@t3tools/contracts/usage";
import { AuthDiagnosticsReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES,
  type VerificationCodeRefusedError,
  type VerificationCodeSettings,
} from "@t3tools/contracts/fork/verificationCode";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentUnlock } from "../src/fork/verificationCode/EnvironmentUnlock.ts";
import { createVerificationCodeAtoms } from "../src/fork/verificationCode/settings.ts";
import * as EnvironmentShells from "../src/state/environmentShells.ts";
import * as EnvironmentServers from "../src/state/environmentServers.ts";
import { createServerEnvironmentAtoms } from "../src/state/server.ts";
import { createEnvironmentSessionAtoms } from "../src/state/session.ts";
import * as EnvironmentThreads from "../src/state/environmentThreads.ts";
import {
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
  v2ThreadShell,
} from "../src/state/orchestrationV2TestFixtures.ts";
import { runAtomCommand } from "../src/state/runtime.ts";
import {
  atomRegistry,
  awaitAtom,
  awaitAtomSuccess,
  awaitRef,
  type ClientStoryState,
  type HostRef,
  makeAtomRuntime,
  recordRpcStream,
} from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Client, Connection } = Story;

const encodeUsageSummary = Schema.encodeSync(UsageSummary);
const RIGHT_CODE = "123456";
const PASS = "pass-from-unlocking";
const TICKET_PATH = "/api/auth/websocket-ticket/rpc";

const bearerOf = (headers: Headers | Readonly<Record<string, string>>) => {
  const authorization =
    headers instanceof Headers ? headers.get("authorization") : headers["authorization"];
  return authorization?.split(" ")[1];
};

/**
 * The host wants a code from this device, and never forgets a pass by itself. Without
 * `reconnectMinutes` it predates that choice.
 */
const requireCode = (box: HostRef, reconnectMinutes?: number) =>
  Story.Host.configure(box, "requires a verification code", (host) => {
    host.setHttpHandler(TICKET_PATH, ({ headers }) =>
      Effect.succeed(
        bearerOf(headers) === PASS
          ? Response.json({ ticket: "ticket", expiresAt: "2099-01-01T00:00:00.000Z" })
          : Response.json(
              {
                _tag: "EnvironmentAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_credential",
                credentialFailureReason: "verification_code_required",
                traceId: "trace-locked",
              },
              { status: 401 },
            ),
      ),
    );
    host.setHttpHandler("/api/auth/session", () =>
      Effect.succeed(
        Response.json({
          authenticated: false,
          auth: host.serverConfig.auth,
          verificationCode: { state: "locked" },
        }),
      ),
    );
    host.setHttpHandler("/api/auth/verification-code/unlock", ({ headers, body }) =>
      Effect.succeed(
        bearerOf(headers) !== PASS && body?.includes(RIGHT_CODE) === true
          ? Response.json({
              ...(headers.has("authorization") ? { accessToken: PASS } : {}),
              ...(reconnectMinutes === undefined ? {} : { reconnectMinutes }),
              expiresAt: "2099-01-01T00:00:00.000Z",
              wrongCodes: 1,
            })
          : Response.json(
              {
                _tag: "VerificationCodeRefusedError",
                reason: "wrong_code",
                lock: { state: "locked" },
                triesLeft: 4,
              },
              { status: 403 },
            ),
      ),
    );
  });

const enterCode = (
  box: HostRef,
  code: string,
  expected: { readonly wrongCodes: number } | Pick<VerificationCodeRefusedError, "reason">,
) =>
  Story.do(`enter ${code} for ${box.environmentId}`, (state) =>
    Effect.gen(function* () {
      const unlock = Context.get(state.runtimeContext(), EnvironmentUnlock);
      expect(yield* unlock.lock(box.environmentId)).toEqual({ state: "locked" });
      const answer = yield* Effect.result(unlock.unlock(box.environmentId, code));
      expect(Result.merge(answer)).toMatchObject(expected);
    }),
  );

/** Nothing gets through for as long as an unlocked device may be away, then the network is back. */
const outlastUnlock = (
  box: HostRef,
  reconnectMinutes = DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES,
  duringDrop?: ReturnType<typeof Story.do>,
) =>
  [
    Connection.setEndpoint(box, { failSocketOpen: true }),
    Story.Host.dropSockets(box),
    Client.awaitPhase(box, "backoff"),
    Story.advance(Duration.minutes(reconnectMinutes)),
    ...(duringDrop === undefined ? [] : [duringDrop]),
    Connection.setEndpoint(box, { failSocketOpen: false }),
    Client.retryNow(box),
    Client.awaitPhase(box, "blocked"),
  ] as const;

const expectLocked = (box: HostRef) =>
  Connection.expectState(box, {
    phase: "blocked",
    failure: { reason: "authentication", failureCause: "verification_code_required" },
  });

const ticketTokens = (box: HostRef, expected: ReadonlyArray<string>) =>
  Story.do(`${box.environmentId} saw credentials ${expected.join(", ")}`, (state) => {
    const requests = state.host(box).httpRequests.filter((r) => r.pathname === TICKET_PATH);
    expect(requests.map((request) => bearerOf(request.headers))).toEqual(expected);
  });

const expectPassNotStored = Story.do("no pass in storage", (state) => {
  const { credentials, dpopTokens, profiles, queryCache } = state.storage;
  const stored = [credentials, dpopTokens, profiles, queryCache].flatMap((map) => [...map]);
  expect(stored.length).toBeGreaterThan(0);
  expect(JSON.stringify(stored)).not.toContain(PASS);
});

const SETTINGS_PATH = "/api/auth/verification-code";

/** Runs `use` with the settings of a connected host that lists one T3 Connect device. */
const withSettings = (
  label: string,
  box: HostRef,
  use: (context: {
    readonly atoms: ReturnType<typeof createVerificationCodeAtoms>;
    readonly registry: AtomRegistry.AtomRegistry;
    readonly posted: ReadonlyArray<string>;
  }) => Effect.Effect<void>,
  read?: () => Response,
) =>
  Story.do(label, (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const posted: Array<string> = [];
        const device = {
          id: "key:laptop",
          connectCode: "ABCD-EFGH",
          linkedEnvironment: false,
          codeRequired: true,
          stopped: false,
          wrongCodes: 0,
        };
        const answer = () =>
          Response.json({
            enabled: true,
            legacyOfficeMode: false,
            devices: [{ ...device, codeRequired: posted.length === 0 }],
          });
        const host = state.host(box);
        host.setHttpHandler(SETTINGS_PATH, () => Effect.sync(read ?? answer));
        host.setHttpHandler(`${SETTINGS_PATH}/device`, ({ body }) =>
          Effect.sync(() => {
            posted.push(body ?? "");
            return answer();
          }),
        );
        const registry = yield* atomRegistry();
        const nobodyPairs = Atom.make(AsyncResult.initial<never>());
        const atoms = createVerificationCodeAtoms(yield* makeAtomRuntime(state), () => nobodyPairs);
        yield* use({ atoms, registry, posted });
      }),
    ),
  );

const OTHER_THREAD_ID = ThreadId.make("thread-closed");
const encodeShellItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeThreadItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));

const projectionOf = ({ threadId }: Record<string, unknown>) =>
  threadId === OTHER_THREAD_ID
    ? { ...v2Projection, thread: { ...v2Projection.thread, id: OTHER_THREAD_ID } }
    : v2Projection;

/** What the sidebar and an open thread of `box` show, for as long as the story runs. */
const watchThreads = (box: HostRef) => {
  type Shown = { readonly list: string | null; readonly open: string | null };
  let shown: SubscriptionRef.SubscriptionRef<Shown> | undefined;
  const expectShown = (expected: Shown) =>
    Story.do(`${box.environmentId} shows ${JSON.stringify(expected)}`, () =>
      awaitRef(shown!, ({ list, open }) => list === expected.list && open === expected.open).pipe(
        Effect.asVoid,
      ),
    );
  const otherThread = (state: ClientStoryState) =>
    Context.get(state.runtimeContext(), EnvironmentThreads.EnvironmentThreads)
      .changes({ environmentId: box.environmentId, threadId: OTHER_THREAD_ID })
      .pipe(Stream.map(({ data }) => Option.isSome(data)));
  return {
    openAndLeaveOther: Story.do(`open another thread of ${box.environmentId} and leave`, (state) =>
      otherThread(state).pipe(Stream.filter(Boolean), Stream.runHead, Effect.asVoid),
    ),
    expectOther: (expected: "remembered" | "forgotten") =>
      Story.do(`the thread left on ${box.environmentId} is ${expected}`, (state) =>
        Effect.gen(function* () {
          const shown = yield* Stream.runHead(otherThread(state));
          expect(shown).toEqual(Option.some(expected === "remembered"));
        }),
      ),
    open: Story.do(`open a thread of ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        yield* recordRpcStream<OrchestrationV2ShellStreamItem>(
          state.host(box),
          ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          {
            encode: encodeShellItem,
            onSub: (sub) =>
              sub.send({ kind: "snapshot", snapshot: v2ShellSnapshot }, { kind: "synchronized" }),
          },
        );
        yield* recordRpcStream<OrchestrationV2ThreadStreamItem>(
          state.host(box),
          ORCHESTRATION_V2_WS_METHODS.subscribeThread,
          {
            encode: encodeThreadItem,
            onSub: (sub) =>
              sub.send(
                { kind: "snapshot", snapshotSequence: 1, projection: projectionOf(sub.input) },
                { kind: "synchronized" },
              ),
          },
        );
        const current = yield* SubscriptionRef.make<Shown>({ list: null, open: null });
        shown = current;
        const { environmentId } = box;
        const context = state.runtimeContext();
        yield* Context.get(context, EnvironmentShells.EnvironmentShells)
          .changes(environmentId)
          .pipe(
            Stream.runForEach(({ snapshot }) => {
              const list = Option.getOrNull(snapshot)?.threads[0]?.title ?? null;
              return SubscriptionRef.update(current, (value) => ({ ...value, list }));
            }),
            Effect.forkScoped,
          );
        yield* Context.get(context, EnvironmentThreads.EnvironmentThreads)
          .changes({ environmentId, threadId: v2ThreadId })
          .pipe(
            Stream.runForEach(({ data }) => {
              const open = Option.getOrNull(data)?.thread.title ?? null;
              return SubscriptionRef.update(current, (value) => ({ ...value, open }));
            }),
            Effect.forkScoped,
          );
      }),
    ),
    expectVisible: expectShown({ list: v2ThreadShell.title, open: v2Projection.thread.title }),
    expectHidden: expectShown({ list: null, open: null }),
    expectCached: (expected: boolean) =>
      Story.do(`${box.environmentId} is ${expected ? "" : "not "}in the cache`, ({ storage }) => {
        expect({
          list: storage.shellCache.has(box.environmentId),
          threads: [...storage.threadCache.keys()].some((key) => key.startsWith(box.environmentId)),
        }).toEqual({ list: expected, threads: expected });
      }),
  };
};

describe("Spec: Hosts that require a verification code", () => {
  it.effect("shows no threads of a locked host, and leaves the other hosts alone", () => {
    const locked = Story.Host.define("env-hidden", {
      label: "Server",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    const open = Story.Host.define("env-shown", {
      label: "Home PC",
      httpBaseUrl: "http://100.101.102.91:3773",
    });
    let readConfig: (host: HostRef) => boolean;
    let readAccess: () => boolean;
    let readUsage: () => boolean;
    const watchConfig = (alreadyLocked = false) =>
      Story.do("open Usage and Settings", (state) =>
        Effect.gen(function* () {
          const runtime = yield* makeAtomRuntime(
            state,
            EnvironmentServers.layer({ usageLimitSources: true }),
          );
          const session = createEnvironmentSessionAtoms(runtime);
          const server = createServerEnvironmentAtoms(runtime, session);
          const registry = yield* atomRegistry();
          const { environmentId } = locked;
          const grant = session.sessionStateValueAtom(environmentId);
          const input = Story.Server.usageInput();
          const usage = server.usageSummary({ environmentId, input });
          if (!alreadyLocked) {
            state
              .host(locked)
              .setRpcHandler(WS_METHODS.serverGetUsageSummary, ({ socket, request }) =>
                Effect.sync(() =>
                  socket.sendExitSuccess(
                    request.id,
                    encodeUsageSummary(Story.Server.usageSummary(input, 1)),
                  ),
                ),
              );
          }
          yield* Effect.acquireRelease(
            Effect.sync(() => [registry.mount(grant), registry.mount(usage)]),
            (releases) =>
              Effect.sync(() => {
                for (const release of releases) release();
              }),
          );
          readAccess = () => {
            const current = registry.get(grant);
            return current !== null && sessionGrantsScope(current, AuthDiagnosticsReadScope);
          };
          readUsage = () => AsyncResult.isSuccess(registry.get(usage));
          if (!alreadyLocked) {
            yield* awaitAtom(registry, grant, (value) => value !== null);
            yield* awaitAtomSuccess(registry, usage);
            expect(readAccess()).toBe(true);
          }
          for (const { environmentId } of [locked, open]) {
            const config = server.configValueAtom(environmentId);
            yield* Effect.acquireRelease(
              Effect.sync(() => registry.mount(config)),
              (release) => Effect.sync(release),
            );
            if (!alreadyLocked || environmentId !== locked.environmentId)
              yield* awaitAtom(registry, config, (value) => value !== null);
          }
          readConfig = ({ environmentId }) =>
            registry.get(server.configValueAtom(environmentId)) !== null;
        }),
      );
    const expectConfig = (visible: boolean) =>
      Story.do("check both configurations and access to usage", ({ storage }) => {
        if (!visible) expect(storage.serverConfigCache.has(locked.environmentId)).toBe(false);
        expect([readConfig(locked), readConfig(open)]).toEqual([visible, true]);
        if (!visible) expect([readAccess(), readUsage()]).toEqual([false, false]);
      });
    const lockedThreads = watchThreads(locked);
    const openThreads = watchThreads(open);
    return Story.make({ name: "verification-code-hides-threads", hosts: [locked, open] })(
      requireCode(locked),
      Client.registerBearer(locked, { bearerToken: "paired" }),
      Client.registerBearer(open),
      Client.awaitPhase(locked, "blocked"),
      Client.awaitConnected(open),
      lockedThreads.open,
      openThreads.open,
      openThreads.expectVisible,
      enterCode(locked, RIGHT_CODE, { wrongCodes: 1 }),
      lockedThreads.expectVisible,
      Story.Host.configure(locked, "grant diagnostics", (host) =>
        host.setHttpHandler("/api/auth/session", undefined),
      ),
      watchConfig(),
      Story.advance("5 minutes"),
      lockedThreads.expectCached(true),
      lockedThreads.openAndLeaveOther,
      lockedThreads.expectOther("remembered"),

      ...outlastUnlock(
        locked,
        undefined,
        Story.do("retains offline access", () => {
          expect([readAccess(), readUsage(), readConfig(locked)]).toEqual([true, true, true]);
        }),
      ),
      lockedThreads.expectHidden,
      expectConfig(false),
      lockedThreads.expectCached(false),
      lockedThreads.expectOther("forgotten"),
      Story.Host.configure(locked, "unavailable", (host) =>
        host.setHttpHandler(TICKET_PATH, () => Effect.succeed(new Response(null, { status: 503 }))),
      ),
      Client.retryNow(locked),
      Client.awaitPhase(locked, "backoff"),
      expectConfig(false),
      Client.setEnabled(locked, false),
      Client.awaitPhase(locked, "available"),
      Client.setEnabled(locked, true),
      Client.awaitPhase(locked, "backoff"),
      expectConfig(false),
      requireCode(locked),
      Client.retryNow(locked),
      Client.awaitPhase(locked, "blocked"),
      openThreads.expectVisible,
      watchConfig(true),
      Story.advance("5 minutes"),
      openThreads.expectCached(true),
      expectConfig(false),

      enterCode(locked, RIGHT_CODE, { wrongCodes: 1 }),
      lockedThreads.expectVisible,
      expectConfig(true),
    );
  });

  it.effect("reads the settings again after changing them", () => {
    const box = Story.Host.define("env-settings", {
      label: "Server",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    const target = { environmentId: box.environmentId, input: null };
    return Story.make({ name: "verification-code-settings", hosts: [box] })(
      Client.registerBearer(box),
      Client.awaitConnected(box),
      withSettings("exempt an approved T3 Connect device", box, ({ atoms, registry, posted }) =>
        Effect.gen(function* () {
          const settings = atoms.settings(target);
          yield* Effect.acquireRelease(
            Effect.sync(() => registry.mount(settings)),
            (unmount) => Effect.sync(unmount),
          );
          const needsCode = (value: VerificationCodeSettings | null) =>
            value?.devices?.[0]?.codeRequired;
          yield* awaitAtomSuccess(registry, settings, (value) => needsCode(value) === true);
          const exempt = (connectCode: string) =>
            Effect.promise(() =>
              runAtomCommand(registry, atoms.exemptConnectDevice, {
                environmentId: box.environmentId,
                input: connectCode,
              }),
            );
          expect(AsyncResult.isSuccess(yield* exempt("ZZZZ-ZZZZ"))).toBe(true);
          expect(posted).toEqual([]);
          expect(AsyncResult.isSuccess(yield* exempt("ABCD-EFGH"))).toBe(true);
          expect(posted.map((body) => JSON.parse(body))).toEqual([
            { id: "key:laptop", codeRequired: false },
          ]);
          yield* awaitAtomSuccess(registry, settings, (value) => needsCode(value) === false);
        }).pipe(Effect.scoped),
      ),
    );
  });

  it.effect.each([
    ["a missing path", () => new Response("Not Found", { status: 404 })],
    ["its web app", () => new Response("<!doctype html>", { status: 200 })],
  ] as const)("has no settings on a host that answers with %s", ([, response]) => {
    const box = Story.Host.define("env-older", {
      label: "Server",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    return Story.make({ name: "verification-code-older-host", hosts: [box] })(
      Client.registerBearer(box),
      Client.awaitConnected(box),
      withSettings(
        "read the settings",
        box,
        ({ atoms, registry }) =>
          Effect.gen(function* () {
            const settings = atoms.settings({ environmentId: box.environmentId, input: null });
            expect(yield* awaitAtomSuccess(registry, settings)).toBeNull();
          }),
        response,
      ),
    );
  });

  it.effect(
    "locks without retrying, connects after a right code, and outlives a short drop",
    () => {
      const locked = Story.Host.define("env-locked", {
        label: "Server",
        httpBaseUrl: "http://100.101.102.90:3773",
      });
      const open = Story.Host.define("env-open", {
        label: "Home PC",
        httpBaseUrl: "http://100.101.102.91:3773",
      });
      return Story.make({ name: "verification-code-bearer", hosts: [locked, open] })(
        requireCode(locked, 5),
        Client.registerBearer(locked, { bearerToken: "paired" }),
        Client.registerBearer(open),
        Client.awaitPhase(locked, "blocked"),
        Client.awaitConnected(open),
        expectLocked(locked),
        Story.advance("1 hour"),
        ticketTokens(locked, ["paired"]),

        enterCode(locked, "000000", { reason: "wrong_code" }),
        expectLocked(locked),
        enterCode(locked, RIGHT_CODE, { wrongCodes: 1 }),
        Client.awaitConnected(locked),
        ticketTokens(locked, ["paired", PASS]),
        expectPassNotStored,

        Story.Host.dropSockets(locked),
        Client.awaitPhase(locked, "backoff"),
        Story.advance("1 second"),
        Client.awaitConnected(locked),
        ticketTokens(locked, ["paired", PASS, PASS]),

        // By then an ordinary host would be tried again only after a minute or more.
        Connection.setEndpoint(locked, { failSocketOpen: true }),
        Story.Host.dropSockets(locked),
        Client.awaitPhase(locked, "backoff"),
        Story.advance(Duration.subtract(Duration.minutes(5), Duration.seconds(10))),
        Connection.setEndpoint(locked, { failSocketOpen: false }),
        Story.advance("9 seconds"),
        Client.awaitConnected(locked),

        ...outlastUnlock(locked, 5),
        expectLocked(locked),
        Client.expectConnected(open, { generation: 1 }),
      );
    },
  );

  it.effect.each([
    ["on a retry", (box: HostRef) => Client.retryNow(box)],
    [
      "when an open lock screen asks again",
      (box: HostRef) =>
        Story.do("ask what keeps this device out", (state) =>
          Effect.gen(function* () {
            const unlock = Context.get(state.runtimeContext(), EnvironmentUnlock);
            expect(yield* unlock.lock(box.environmentId)).toBeUndefined();
          }),
        ),
    ],
  ] as const)("connects an exempted device without pairing again, %s", ([, again]) => {
    const box = Story.Host.define("env-exempted", {
      label: "Server",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    return Story.make({ name: "verification-code-exempted", hosts: [box] })(
      requireCode(box),
      Client.registerBearer(box, { bearerToken: "paired" }),
      Client.awaitPhase(box, "blocked"),
      expectLocked(box),
      Story.Host.configure(box, "exempts this device", (host) => {
        host.setHttpHandler(TICKET_PATH, () =>
          Effect.succeed(
            Response.json({ ticket: "ticket", expiresAt: "2099-01-01T00:00:00.000Z" }),
          ),
        );
        host.setHttpHandler("/api/auth/session", () =>
          Effect.succeed(Response.json({ authenticated: true, auth: host.serverConfig.auth })),
        );
      }),
      again(box),
      Client.awaitConnected(box),
      ticketTokens(box, ["paired", "paired"]),
    );
  });

  it.effect("uses the pass for requests of a device that signs with its own key", () => {
    const box = Story.Host.define("env-locked-dpop", {
      label: "Server",
      httpBaseUrl: "http://100.101.102.90:3773",
      dpopEnabled: true,
    });
    return Story.make({ name: "verification-code-dpop", hosts: [box] })(
      requireCode(box),
      Client.pair(box),
      Client.awaitPhase(box, "blocked"),
      expectLocked(box),
      enterCode(box, RIGHT_CODE, { wrongCodes: 1 }),
      Client.awaitConnected(box),
      Auth.rememberCounts(box),
      Auth.fetchSessionState(box, { expectFailure: true }),
      Story.do("the request carried the pass", (state) => {
        const sessions = state
          .host(box)
          .httpRequests.filter((request) => request.pathname === "/api/auth/session");
        expect(bearerOf(sessions.at(-1)!.headers)).toBe(PASS);
      }),
      // Renewing would mint a token that needs the code too.
      Auth.expectCounts(box, { tokenExchangesDelta: 0 }),
      expectPassNotStored,
    );
  });

  it.effect("keeps its T3 Connect token while locked, and unlocks over the tunnel", () => {
    const box = Story.Host.define("env-locked-relay", {
      label: "Server",
      httpBaseUrl: "https://locked.example.test",
      dpopEnabled: true,
    });
    return Story.make({
      name: "verification-code-relay",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      requireCode(box),
      Story.Relay.linkHost(box),
      Client.registerRelay(box),
      Client.awaitPhase(box, "blocked"),
      Client.retryNow(box),
      Story.settle(),
      Client.awaitPhase(box, "blocked"),
      expectLocked(box),
      enterCode(box, RIGHT_CODE, { wrongCodes: 1 }),
      Client.awaitConnected(box),
      Connection.expectTransport(box, { relayConnectCalls: 1 }),
      expectPassNotStored,
    );
  });

  it.effect(
    "shows the lock over a route that does not answer, and stays on the unlocked one",
    () => {
      const lan = "http://192.168.1.20:3773";
      const tailnet = "http://100.101.102.20:3773";
      const box = Story.Host.define("env-locked-routes", {
        label: "Server",
        httpBaseUrl: lan,
        aliasOrigins: [tailnet],
      });
      return Story.make({ name: "verification-code-routes", hosts: [box] })(
        requireCode(box),
        Connection.setEndpoint(box, { origin: lan, httpSilent: true }),
        Client.registerBearer(box, { httpBaseUrl: lan, connectionId: "bearer:lan" }),
        Client.registerBearer(box, { httpBaseUrl: tailnet, connectionId: "bearer:tailnet" }),
        // The other route would take seconds to time out, and could say nothing else.
        Story.advance("1 second"),
        Client.awaitPhase(box, "blocked"),
        expectLocked(box),
        enterCode(box, RIGHT_CODE, { wrongCodes: 1 }),
        Story.advance("1 second"),
        Client.awaitConnected(box),
        Connection.expectState(box, { prepared: { httpBaseUrl: tailnet } }),

        Connection.setEndpoint(box, { origin: lan, httpSilent: false }),
        Connection.remember(box),
        Story.Network.wakeup("network-changed"),
        Story.advance("5 minutes"),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: tailnet } }),
        Connection.expectTransport(box, { socketCountUnchanged: true }),
      );
    },
  );

  it.effect("tells a browser that signs in with a cookie why its socket was refused", () => {
    const box = Story.Host.define("env-locked-browser", {
      label: "Server",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    return Story.make({ name: "verification-code-cookie", hosts: [box] })(
      requireCode(box),
      Connection.setEndpoint(box, { failSocketOpen: true }),
      Client.setPlatformPrimary(box),
      Client.awaitPhase(box, "blocked"),
      expectLocked(box),
      Connection.setEndpoint(box, { failSocketOpen: false }),
      enterCode(box, RIGHT_CODE, { wrongCodes: 1 }),
      Client.awaitConnected(box),
    );
  });
});
