import { describe, expect, it } from "@effect/vitest";
import type { VerificationCodeRefusedError, VerificationCodeSettings } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import * as Result from "effect/Result";

import { EnvironmentUnlock } from "../src/fork/verificationCode/EnvironmentUnlock.ts";
import { createVerificationCodeAtoms } from "../src/fork/verificationCode/settings.ts";
import { runAtomCommand } from "../src/state/runtime.ts";
import {
  atomRegistry,
  awaitAtomSuccess,
  type HostRef,
  makeAtomRuntime,
} from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Client, Connection } = Story;

const RIGHT_CODE = "123456";
const PASS = "pass-from-unlocking";
const TICKET_PATH = "/api/auth/websocket-ticket/rpc";

const bearerOf = (headers: Headers | Readonly<Record<string, string>>) => {
  const authorization =
    headers instanceof Headers ? headers.get("authorization") : headers["authorization"];
  return authorization?.split(" ")[1];
};

/** The host wants a code from this device, and never forgets a pass by itself. */
const requireCode = (box: HostRef) =>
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

describe("Spec: Hosts that require a verification code", () => {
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

  it.effect("locks without retrying, connects after a right code, and locks when it drops", () => {
    const locked = Story.Host.define("env-locked", {
      label: "Server",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    const open = Story.Host.define("env-open", {
      label: "Home PC",
      httpBaseUrl: "http://100.101.102.91:3773",
    });
    return Story.make({ name: "verification-code-bearer", hosts: [locked, open] })(
      requireCode(locked),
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
      Client.awaitPhase(locked, "blocked"),
      expectLocked(locked),
      ticketTokens(locked, ["paired", PASS, "paired"]),
      Client.expectConnected(open, { generation: 1 }),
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
