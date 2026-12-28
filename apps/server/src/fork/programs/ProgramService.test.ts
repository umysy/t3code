import { describe, expect, it } from "@effect/vitest";
import { waitsForBackground } from "./thread.ts";
import * as Stream from "effect/Stream";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  commandFixture,
  logFixture,
  snapshotFixture,
} from "@t3tools/contracts/fork/programFixtures";
import * as P from "@t3tools/contracts/programs";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { codexBackgroundThreads } from "./evidence.ts";
import { makeWindows } from "../../process/agentScope.ts";
import { connectionActor, toolActor } from "./actors.ts";
import { memoryStore, memorySource } from "./memory.ts";
import { make } from "./ProgramService.ts";
import * as Source from "./source/index.ts";
import { key, type Dependencies, type Observation } from "./ports.ts";

const decodeProject = Schema.decodeEffect(P.ProjectUse);
const decodeSnapshot = Schema.decodeEffect(P.ProgramSnapshot);
const isSnapshot = Schema.is(P.ProgramSnapshot);
const isLog = Schema.is(P.ProgramLogResult);
const mine = ThreadId.make("builder");
const other = ThreadId.make("reviewer");
const p: Observation = { ...commandFixture, sessionId: "shared" };
const close = { program: p.id, reason: "Done", confirmed: true };
const keep = { program: p.id, purpose: "Tests", minutes: 1, afterwards: "close" } as const;
const user = connectionActor({
  subject: "desktop",
  sessionDeviceType: "desktop",
  scopes: [AuthOrchestrationOperateScope],
});
const agent = (threadId: ThreadId) => toolActor({ thread: { threadId }, client: undefined });
const setup = Effect.fn("test.setup")(function* (overrides: Partial<Dependencies> = {}) {
  const memory = memorySource([p]);
  const service = yield* make({
    source: memory.source,
    store: memoryStore(),
    thread: () => Effect.succeed({ state: "idle" }),
    investigate: () => Effect.succeed(other),
    ...overrides,
  });
  yield* service.refresh();
  return {
    ...memory,
    service,
    user: service.bind(user),
    owner: service.bind(agent(mine)),
    other: service.bind(agent(other)),
  };
});
const request = Effect.fn("test.request")(function* (s: Effect.Success<ReturnType<typeof setup>>) {
  const result = yield* s.other.close(close);
  if (result.kind !== "asked") throw new Error("Expected a request");
  return result.request;
});
describe("ProgramService", () => {
  const peer = { clientPort: 1234, serverPort: 5678, ipv6: false };
  it.effect("allows only identified agents to request a close or propose a keep from the CLI", () =>
    Effect.gen(function* () {
      const memory = memorySource([p]);
      let actor: P.ProgramCliReply["actor"] = { kind: "unknown", why: "outside-job" };
      const { service } = yield* setup({
        source: { ...memory.source, caller: () => Effect.succeed(actor) },
      });
      const manage = (input: P.ProgramCliInput) => service.manage(peer, input);
      const stop = { kind: "close", program: p.id, reason: "Done" } as const;
      const save = { kind: "keep", ...keep } as const;
      expect((yield* manage(save)).result.kind).toBe("read-only");
      expect((yield* manage(stop)).result.kind).toBe("read-only");
      expect((yield* service.snapshot).programs).toHaveLength(1);
      expect((yield* service.snapshot).programs[0]?.keep).toBeNull();
      actor = { kind: "agent", threadId: mine };
      expect((yield* manage({ kind: "close", program: p.id })).result.kind).toBe("reason-required");
      expect((yield* manage(save)).result).toMatchObject({
        kind: "kept",
        keep: { by: "agent", afterwards: "close" },
      });
      actor = { kind: "agent", threadId: other };
      expect((yield* manage(stop)).result.kind).toBe("asked");
      expect((yield* service.log({})).entries[0]?.actor).toEqual(actor);
      expect(memory.programs.size).toBe(1);
    }),
  );
  it.effect("asks a user about an active keep but closes an idle non-listener directly", () =>
    Effect.gen(function* () {
      const q = { ...p, id: { ...p.id, pid: 4333 }, listening: false };
      const memory = memorySource([{ ...p, listening: false }, q]);
      const page = (yield* setup({ source: memory.source })).user;
      yield* page.keep({ ...keep, afterwards: "ask" });
      expect((yield* page.close({ program: p.id, confirmed: false })).kind).toBe("confirm");
      expect((yield* page.close({ program: q.id, confirmed: false })).kind).toBe("closed");
    }),
  );
  it.effect.each(["initial", "final"])("challenges a page close at the %s check", (when) =>
    Effect.gen(function* () {
      const memory = memorySource([{ ...p, listening: when === "initial" }]);
      let checks = 0;
      const s = yield* setup({
        source: {
          ...memory.source,
          end: (id, check) => {
            checks++;
            memory.programs.set(key(id), { ...p, listening: true });
            return memory.source.end(id, check);
          },
        },
      });
      expect(yield* s.user.close({ program: p.id, confirmed: false })).toMatchObject({
        kind: "confirm",
        program: { id: p.id, listening: true },
      });
      expect(checks).toBe(when === "initial" ? 0 : 1);
      expect(memory.programs.size).toBe(1);
      expect(yield* s.user.close({ program: p.id, confirmed: true })).toEqual({ kind: "closed" });
    }),
  );
  it.effect("closes the CLI agent's own program immediately and logs its thread", () =>
    Effect.gen(function* () {
      const actor = { kind: "agent", threadId: mine } as const;
      const { service } = yield* setup({
        source: { ...memorySource([p]).source, caller: () => Effect.succeed(actor) },
      });
      expect(yield* service.manage(peer, { kind: "close", program: p.id, reason: "Done" })).toEqual(
        {
          actor,
          result: { kind: "closed" },
        },
      );
      expect((yield* service.log({})).entries[0]?.actor).toEqual(actor);
    }),
  );
  it("ignores unattended commands and scheduled jobs but waits for agent work", () => {
    expect(
      waitsForBackground([
        { taskId: "shell", kind: "command" },
        { taskId: "claude-session-cron:x", kind: "command" },
        { taskId: "claude-scheduled-wakeup", kind: "background_task" },
        { taskId: "pull-request-watch:x", kind: "monitor", awaited: true },
        { taskId: "watch", kind: "monitor" },
      ]),
    ).toBe(false);
    for (const kind of ["subagent", "background_task"] as const)
      expect(waitsForBackground([{ taskId: "workflow", kind }])).toBe(true);
    expect(waitsForBackground([{ taskId: "build", kind: "command", awaited: true }])).toBe(true);
  });
  it.effect("reads a thread once and retains the known part of one affected project", () =>
    Effect.gen(function* () {
      const row = snapshotFixture.projects[0]!;
      const q = { ...p, id: { ...p.id, pid: 123 } };
      const clean = { ...row, projectId: ProjectId.make("unaffected") };
      let reads = 0;
      const s = yield* setup({
        thread: () =>
          Effect.sync(() => {
            reads++;
            return { state: "idle" as const };
          }),
        source: {
          ...memorySource([]).source,
          sample: Effect.succeed({
            coverage: "ready",
            programs: [p, q],
            unread: new Set(["lost"]),
            unreadProjects: new Map([["lost", row.projectId]]),
          }),
          projectUse: () => Effect.succeed([row, clean]),
        },
      });
      expect(reads).toBe(1);
      expect((yield* s.service.snapshot).projects).toEqual([{ ...row, partial: true }, clean]);
      const { partial: _, ...old } = row;
      expect((yield* decodeProject(old)).partial).toBe(false);
    }),
  );
  it.effect("watches disk only inside the stream scope", () =>
    Effect.gen(function* () {
      let active = 0;
      const s = yield* setup({
        source: {
          ...memorySource([]).source,
          watchDisk: Effect.acquireRelease(
            Effect.sync(() => {
              active++;
              return Effect.void;
            }),
            () =>
              Effect.sync(() => {
                active--;
              }),
          ),
        },
      });
      expect(active).toBe(0);
      yield* Stream.runForEach(Stream.take(s.service.subscribe, 1), () =>
        Effect.sync(() => {
          expect(active).toBe(1);
        }),
      );
      expect(active).toBe(0);
    }),
  );
  it.effect("logs consecutive failures only on a state change", () =>
    Effect.gen(function* () {
      let broken = false;
      const logs: unknown[] = [];
      const s = yield* setup({
        source: {
          ...memorySource([]).source,
          sample: Effect.sync(() =>
            broken
              ? { coverage: "failed" as const, cause: new Error("read failure") }
              : { coverage: "ready" as const, programs: [] },
          ),
        },
      });
      const refresh = s.service.refresh().pipe(
        Effect.provide(
          Logger.layer(
            [
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Warn") logs.push(message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      for (const state of [true, true, false, true]) {
        broken = state;
        yield* refresh;
      }
      expect(logs).toHaveLength(2);
    }),
  );
  it.effect("returns the authorized result after the ordinary round deadline", () =>
    Effect.gen(function* () {
      const m = memorySource([p]);
      const s = yield* setup({
        source: {
          ...m.source,
          end: (id, check) =>
            m.source.end(id, check).pipe(Effect.tap(() => Effect.sleep("6 seconds"))),
        },
      });
      const run = yield* Effect.forkChild(s.user.close({ program: p.id, confirmed: true }));
      yield* TestClock.adjust("7 seconds");
      expect(yield* Fiber.join(run)).toEqual({ kind: "closed" });
    }),
  );
  it.effect("reuses a proposal and respects a decline for an hour", () =>
    Effect.gen(function* () {
      const s = yield* setup();
      const id = yield* request(s);
      expect(yield* request(s)).toBe(id);
      yield* s.user.decide({ request: id, approve: false });
      expect((yield* Effect.flip(s.other.close(close))).code).toBe("request-declined");
      yield* TestClock.adjust("1 hour");
      expect(yield* request(s)).not.toBe(id);
    }),
  );
  it.effect("releases a failed intent and accepts a user click without a reason", () =>
    Effect.gen(function* () {
      const store = memoryStore();
      let fail = true;
      const s = yield* setup({
        store: {
          ...store,
          begin: (...args) =>
            fail
              ? Effect.fail(new P.ProgramError({ code: "failed", message: "disk" }))
              : store.begin(...args),
        },
      });
      yield* Effect.flip(s.user.close(close));
      expect(yield* s.service.guardIdle(p.sessionId, undefined, Effect.succeed("free"))).toBe(
        "free",
      );
      fail = false;
      expect(yield* s.user.close({ program: p.id, confirmed: true })).toEqual({ kind: "closed" });
      expect((yield* s.service.log({})).entries[0]?.action).toMatchObject({
        reason: "Closed by user",
      });
    }),
  );
  it.effect(
    "backs off, lets other programs pass and releases the session after three attempts",
    () =>
      Effect.gen(function* () {
        const q = { ...p, id: { ...p.id, pid: 123 } };
        const m = memorySource([p, q]);
        let attempts = 0;
        const store = memoryStore();
        const source = {
          ...m.source,
          end: ((id, check) =>
            id.pid === p.id.pid
              ? Effect.as(
                  Effect.tap(check, () =>
                    Effect.sync(() => {
                      attempts++;
                    }),
                  ),
                  { kind: "incomplete" as const, left: 1 },
                )
              : m.source.end(id, check)) satisfies Dependencies["source"]["end"],
        };
        const s = yield* setup({ source, store });
        yield* s.user.keep(keep);
        yield* s.user.keep({ ...keep, program: q.id });
        yield* TestClock.adjust("11 minutes");
        yield* s.service.refresh();
        yield* TestClock.adjust("5 seconds");
        yield* s.service.refresh();
        expect(m.programs.has(key(q.id))).toBe(false);
        expect(attempts).toBe(1);
        yield* TestClock.adjust("25 seconds");
        yield* s.service.refresh();
        yield* TestClock.adjust("119 seconds");
        yield* s.service.refresh();
        expect(attempts).toBe(2);
        yield* TestClock.adjust("1 second");
        yield* s.service.refresh();
        expect(yield* s.service.guardIdle(p.sessionId, undefined, Effect.succeed("free"))).toBe(
          "free",
        );
        const again = yield* setup({ store, source });
        yield* TestClock.adjust("20 minutes");
        yield* again.service.refresh();
        expect(attempts).toBe(3);
        expect(
          (yield* store.log({})).entries.filter(
            (e) => e.action.kind === "close" && e.action.reason.includes("stopped"),
          ),
        ).toHaveLength(1);
      }),
  );
  it.effect.each(["slow", "write"])("keeps a known close through a %s failure", (mode) =>
    Effect.gen(function* () {
      const m = memorySource([p]);
      const store = memoryStore();
      let broken = false;
      const s = yield* setup({
        store: {
          ...store,
          write: (...changes) =>
            broken
              ? Effect.fail(new P.ProgramError({ code: "failed", message: "disk" }))
              : store.write(...changes),
        },
        source: {
          ...m.source,
          end: (id, check) =>
            m.source
              .end(id, check)
              .pipe(Effect.tap(() => (mode === "slow" ? Effect.sleep("6 seconds") : Effect.void))),
        },
      });
      yield* s.user.keep(keep);
      yield* TestClock.adjust("11 minutes");
      broken = mode === "write";
      const fiber = yield* Effect.forkChild(s.service.refresh());
      yield* TestClock.adjust("7 seconds");
      yield* Fiber.join(fiber);
      broken = false;
      yield* s.service.refresh();
      const log = (yield* store.log({})).entries;
      expect(log.filter((e) => e.action.kind === "ended")).toHaveLength(0);
      expect(
        log.filter((e) => e.action.kind === "close" && e.action.result.kind === "closed"),
      ).toHaveLength(1);
    }),
  );

  it.effect("releases unrelated and unpromised sessions with disabled history", () =>
    Effect.gen(function* () {
      const store = memoryStore();
      let broken = false;
      const s = yield* setup({
        store: {
          ...store,
          read: Effect.suspend(() =>
            broken
              ? Effect.fail(new P.ProgramError({ code: "failed", message: "broken" }))
              : store.read,
          ),
        },
      });
      const check = (id: string) => s.service.guardIdle(id, undefined, Effect.succeed("released"));
      broken = true;
      yield* s.service.refresh();
      expect((yield* s.service.snapshot).programs[0]).toMatchObject({
        state: "unknown",
        memoryBytes: p.memoryBytes,
      });
      expect(yield* check("other")).toBe("released");
      expect(yield* check("shared")).toBe("released");
      broken = false;
      yield* s.user.keep(keep);
      broken = true;
      expect(yield* check("shared")).toBe("retry");
      yield* TestClock.adjust("11 minutes");
      expect(yield* check("shared")).toBe("released");
    }),
  );
  it.effect.each(["owner", "thread"])("expires promises with unknown %s", (mode) =>
    Effect.gen(function* () {
      const s = yield* setup({ thread: () => Effect.succeed({ state: "unknown" }) });
      yield* s.user.keep(keep);
      if (mode === "owner")
        s.programs.set(key(p.id), { ...p, owner: { kind: "unresolved", agent: "codex" } });
      const check = () => s.service.guardIdle("shared", undefined, Effect.succeed("released"));
      yield* TestClock.adjust("10 minutes");
      expect(yield* check()).toBe("retry");
      yield* TestClock.adjust("1 minute");
      expect(yield* check()).toBe("released");
    }),
  );
  it.effect.each(["success", "failure"])(
    "reserves a timed-out investigation until late %s",
    (mode) =>
      Effect.gen(function* () {
        let calls = 0;
        const started = yield* Deferred.make<void>();
        const store = memoryStore();
        const s = yield* setup({
          store,
          investigate: () =>
            Effect.gen(function* () {
              if ((yield* store.read).investigations.has(mine)) return mine;
              if (++calls > 1) return other;
              yield* Deferred.succeed(started, undefined);
              yield* Effect.sleep("1 minute");
              if (mode === "failure")
                return yield* new P.ProgramError({ code: "failed", message: "failed" });
              return mine;
            }).pipe(Effect.uninterruptible),
        });
        const launch = () => Effect.result(s.user.investigate({ program: p.id }));
        const first = yield* Effect.forkChild(launch());
        const second = yield* Effect.forkChild(launch());
        yield* Deferred.await(started);
        yield* TestClock.adjust("30 seconds");
        expect(first.pollUnsafe()).toBeDefined();
        expect(second.pollUnsafe()).toBeDefined();
        const failed = yield* Fiber.join(first);
        expect(failed._tag).toBe("Failure");
        expect(yield* Fiber.join(second)).toEqual(failed);
        expect(yield* launch()).toEqual(failed);
        expect(calls).toBe(1);
        yield* TestClock.adjust("30 seconds");
        const id = mode === "success" ? mine : other;
        expect(yield* s.user.investigate({ program: p.id })).toEqual({ threadId: id });
        expect(calls).toBe(mode === "success" ? 1 : 2);
        expect(
          (yield* s.service.log({})).entries.flatMap(({ action }) =>
            action.kind === "investigation" ? [action.threadId] : [],
          ),
        ).toEqual(mode === "success" ? [mine] : [other, null]);
      }),
  );
  it.effect.each(["success", "failure", "disconnect", "ended"])(
    "shares launches outside the lock on %s",
    (mode) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>(),
          finish = yield* Deferred.make<void>();
        let calls = 0,
          released = false;
        const s = yield* setup({
          investigate: () =>
            Effect.gen(function* () {
              calls++;
              yield* Deferred.succeed(ready, undefined);
              yield* Deferred.await(finish);
              if (mode === "failure")
                return yield* new P.ProgramError({ code: "failed", message: "failed" });
              return other;
            }),
        });
        const launch = () => Effect.result(s.user.investigate({ program: p.id }));
        const first = yield* Effect.forkChild(launch());
        yield* Deferred.await(ready);
        const second = yield* Effect.forkChild(launch());
        const idle = yield* Effect.forkChild(
          s.service.guardIdle(
            "elsewhere",
            undefined,
            Effect.sync(() => {
              released = true;
            }),
          ),
        );
        yield* TestClock.adjust(1);
        if (mode === "disconnect") yield* Effect.forkChild(Fiber.interrupt(first));
        if (mode === "ended") {
          s.programs.clear();
          yield* s.service.refresh();
        }
        const free = released;
        yield* Deferred.succeed(finish, undefined);
        const result = yield* Fiber.join(second);
        yield* Fiber.join(idle);
        if (mode === "ended") {
          yield* s.service.refresh();
          const actions = (yield* s.service.log({})).entries.map((e) => e.action.kind);
          expect(actions.filter((k) => k === "ended")).toHaveLength(1);
          expect(actions.filter((k) => k === "observed")).toHaveLength(1);
        }
        expect(free).toBe(true);
        expect(calls).toBe(1);
        expect(result._tag).toBe(mode === "failure" ? "Failure" : "Success");
        expect(
          (yield* s.service.log({})).entries.filter((e) => e.action.kind === "investigation"),
        ).toHaveLength(1);
      }),
  );
  it.effect("reports unread sessions even without prior programs", () =>
    Effect.gen(function* () {
      const s = yield* setup({
        source: {
          ...memorySource([]).source,
          sample: Effect.succeed({ coverage: "ready", programs: [], unread: new Set(["lost"]) }),
          projectUse: () => Effect.succeed(snapshotFixture.projects),
        },
      });
      const snap = yield* s.service.snapshot;
      expect(snap.unreadSessions).toBe(1);
      expect(snap.projects[0]?.memoryBytes).toBeNull();
      const { unreadSessions: _, ...legacy } = snapshotFixture;
      expect((yield* decodeSnapshot(legacy)).unreadSessions).toBe(0);
    }),
  );
  it.effect.each(["sample", "projection", "projects"] as const)(
    "bounds a stalled %s during refresh",
    (stage) =>
      Effect.gen(function* () {
        const memory = memorySource([p]);
        let stalled = false;
        const s = yield* setup({
          source: {
            ...memory.source,
            sample: Effect.suspend((): Dependencies["source"]["sample"] =>
              stalled && stage === "sample" ? Effect.never : memory.source.sample,
            ),
            projectUse: () => (stalled && stage === "projects" ? Effect.never : Effect.succeed([])),
          },
          thread: () =>
            stalled && stage === "projection" ? Effect.never : Effect.succeed({ state: "idle" }),
        });
        stalled = true;
        const refresh = yield* Effect.forkChild(s.service.refresh());
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(refresh);
        expect((yield* s.service.snapshot).coverage).toBe("failed");
        stalled = false;
        expect(yield* s.service.guardIdle("other", undefined, Effect.succeed("released"))).toBe(
          "released",
        );
      }),
  );
  it.effect("reserves only the releasing session while its provider shuts down", () =>
    Effect.gen(function* () {
      const s = yield* setup();
      const ready = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        s.service.guardIdle(
          "shared",
          undefined,
          Effect.andThen(Deferred.succeed(ready, undefined), Deferred.await(done)),
        ),
      );
      yield* Deferred.await(ready);
      expect(yield* s.service.guardIdle("other", undefined, Effect.succeed("released"))).toBe(
        "released",
      );
      expect(yield* s.service.guardIdle("shared", undefined, Effect.succeed("released"))).toBe(
        "retry",
      );
      expect((yield* Effect.flip(s.user.keep(keep))).code).toBe("failed");
      yield* Deferred.succeed(done, undefined);
      yield* Fiber.join(first);
    }),
  );
  it("shares wire fixtures", () => {
    expect(isSnapshot(snapshotFixture)).toBe(true);
    expect(isLog(logFixture)).toBe(true);
  });
  it.effect("reports unsupported without interpreting it as an empty successful sample", () =>
    Effect.gen(function* () {
      const s = yield* setup({ source: yield* Source.make });
      expect((yield* s.service.snapshot).coverage).toBe("unsupported");
      expect((yield* Effect.flip(s.user.close(close))).code).toBe("unsupported");
    }),
  );
  it.effect("shows what came of an action without waiting for the next sample", () =>
    Effect.gen(function* () {
      const s = yield* setup();
      yield* s.user.keep(keep);
      expect((yield* s.service.snapshot).programs[0]?.state).toBe("kept");
      yield* s.user.close(close);
      expect((yield* s.service.snapshot).programs).toEqual([]);
    }),
  );
  it.effect("requires user agreement and restarts grace when work resumes", () =>
    Effect.gen(function* () {
      let busy = false;
      const s = yield* setup({
        thread: () => Effect.sync(() => ({ state: busy ? ("busy" as const) : ("idle" as const) })),
      });
      expect((yield* s.owner.keep({ ...keep, by: "user" } as P.ProgramKeepInput)).by).toBe("agent");
      yield* TestClock.adjust("20 minutes");
      yield* s.service.refresh();
      expect(s.programs.size).toBe(1);
      const proposal = yield* s.owner.keep(keep);
      const agreement = { program: p.id, purpose: proposal.purpose, agreeUntil: proposal.until };
      expect((yield* Effect.flip(s.owner.keep(agreement))).code).toBe("not-allowed");
      expect((yield* s.user.keep(agreement)).until).toBe(proposal.until);
      expect(yield* s.owner.close(close)).toEqual({ kind: "refused", why: "kept-by-user" });
      yield* TestClock.adjust("8 minutes");
      busy = true;
      yield* s.service.refresh();
      busy = false;
      yield* s.service.refresh();
      yield* TestClock.adjust("9 minutes");
      yield* s.service.refresh();
      expect(s.programs.size).toBe(1);
      yield* TestClock.adjust("1 minute");
      yield* s.service.refresh();
      expect(s.programs.size).toBe(0);
      expect((yield* s.service.log({})).entries[0]).toMatchObject({
        actor: { kind: "t3" },
        action: { kind: "close", result: { kind: "closed" } },
      });
    }),
  );
  it.effect.each(["approve", "decline", "expire", "gone"])("%s a request only once", (outcome) =>
    Effect.gen(function* () {
      const s = yield* setup();
      const id = yield* request(s);
      const input = { request: id, approve: outcome !== "decline" };
      expect((yield* Effect.flip(s.other.decide(input))).code).toBe("not-allowed");
      if (outcome === "gone") s.programs.clear();
      if (outcome === "expire") yield* TestClock.adjust("1 day");
      if (outcome === "expire")
        expect((yield* Effect.flip(s.user.decide(input))).code).toBe("request-over");
      else
        expect((yield* s.user.decide(input)).kind).toBe(
          outcome === "approve" ? "closed" : outcome === "gone" ? "already-ended" : "declined",
        );
      expect((yield* Effect.flip(s.user.decide(input))).code).toBe("request-over");
      expect(s.programs.size).toBe(outcome === "approve" || outcome === "gone" ? 0 : 1);
    }),
  );
  it.effect("serializes duplicate closes and idle release through the result", () =>
    Effect.gen(function* () {
      const memory = memorySource([p]);
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let ended = 0;
      const actors: Array<P.ProgramActor["kind"] | undefined> = [];
      const s = yield* setup({
        source: {
          ...memory.source,
          end: (id, revalidate, actor) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(finish);
              actors.push(actor);
              ended++;
              return yield* memory.source.end(id, revalidate);
            }),
        },
      });
      const first = yield* Effect.forkChild(s.owner.close(close));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(s.user.close(close));
      const release = yield* Effect.forkChild(
        s.service.guardIdle(
          "shared",
          undefined,
          Effect.sync(() => ended),
        ),
      );
      yield* Effect.yieldNow;
      expect(ended).toBe(0);
      yield* Deferred.succeed(finish, undefined);
      expect((yield* Fiber.join(first)).kind).toBe("closed");
      expect((yield* Fiber.join(second)).kind).toBe("already-ended");
      expect(actors).toEqual(["agent"]);
      expect(yield* Fiber.join(release)).toBe(1);
      expect(ended).toBe(1);
    }),
  );
  it.effect(
    "holds the shared session and only the kept thread past four hours and through grace",
    () =>
      Effect.gen(function* () {
        const s = yield* setup();
        yield* s.user.keep({ ...keep, minutes: 301 });
        const check = (id?: ThreadId) =>
          s.service.guardIdle("shared", id, Effect.succeed("released"));
        yield* TestClock.adjust("5 hours");
        expect(yield* check()).toBe("retry");
        expect(yield* check(mine)).toBe("retry");
        expect(yield* check(other)).toBe("released");
        yield* TestClock.adjust("10 minutes");
        expect(yield* check()).toBe("retry");
        yield* TestClock.adjust("1 minute");
        expect(yield* check()).toBe("retry");
        yield* s.service.refresh();
        expect(yield* check()).toBe("released");
      }),
  );
  it.effect("resets grace if work starts during the final source check", () =>
    Effect.gen(function* () {
      let busy = false;
      const m = memorySource([p]);
      const s = yield* setup({
        source: {
          ...m.source,
          end: (id, check) =>
            Effect.suspend(() => {
              busy = true;
              return m.source.end(id, check);
            }),
        },
        thread: () =>
          Effect.sync(() => (busy ? { state: "busy" as const } : { state: "idle" as const })),
      });
      yield* s.user.keep(keep);
      yield* TestClock.adjust("11 minutes");
      yield* s.service.refresh();
      expect(m.programs.size).toBe(1);
      expect((yield* s.service.log({})).entries[0]?.action).toMatchObject({
        kind: "close",
        result: { kind: "refused", why: "in-use" },
      });
      busy = false;
      yield* s.service.refresh();
      yield* TestClock.adjust("9 minutes");
      yield* s.service.refresh();
      expect(
        (yield* s.service.log({})).entries.filter((e) => e.action.kind === "close"),
      ).toHaveLength(1);
    }),
  );
  it.effect("refuses changed ownership at the last check", () =>
    Effect.gen(function* () {
      const m = memorySource([p]);
      const s = yield* setup({
        source: {
          ...m.source,
          end: (id, check) =>
            Effect.suspend(() => {
              m.programs.set(key(id), { ...p, owner: { kind: "unresolved", agent: "codex" } });
              return m.source.end(id, check);
            }),
        },
      });
      expect(yield* s.user.close(close)).toEqual({ kind: "refused", why: "protected" });
      expect(m.programs.size).toBe(1);
    }),
  );
  it.effect("never infers an exit from a failed read", () =>
    Effect.gen(function* () {
      let failed = false;
      const s = yield* setup({
        source: {
          ...memorySource([p]).source,
          sample: Effect.sync(() =>
            failed ? { coverage: "failed" } : { coverage: "ready", programs: [p] },
          ),
        },
      });
      failed = true;
      yield* s.service.refresh();
      expect((yield* s.service.snapshot).coverage).toBe("failed");
      expect(yield* s.service.guardIdle("shared", mine, Effect.succeed("released"))).toBe(
        "released",
      );
      expect((yield* Effect.flip(s.user.close(close))).code).toBe("failed");
      expect((yield* s.service.log({})).entries.some((e) => e.action.kind === "ended")).toBe(false);
    }),
  );
  it.effect(
    "limits a failed sample to the last known session and the agreed deadline plus grace",
    () =>
      Effect.gen(function* () {
        let failed = false;
        const s = yield* setup({
          source: {
            ...memorySource([p]).source,
            sample: Effect.sync(() =>
              failed ? { coverage: "failed" } : { coverage: "ready", programs: [p] },
            ),
          },
        });
        yield* s.user.keep(keep);
        failed = true;
        yield* s.service.refresh();
        const idle = (session: string, id?: ThreadId) =>
          s.service.guardIdle(session, id, Effect.succeed("released"));
        expect(yield* idle("shared")).toBe("retry");
        expect(yield* idle("unrelated")).toBe("released");
        expect(yield* idle("shared", other)).toBe("released");
        yield* TestClock.adjust("10 minutes");
        expect(yield* idle("shared", mine)).toBe("retry");
        yield* TestClock.adjust("1 minute");
        expect(yield* idle("shared")).toBe("released");
        expect(
          (yield* s.service.log({})).entries.some(
            (e) => e.action.kind === "close" || e.action.kind === "ended",
          ),
        ).toBe(false);
      }),
  );
  it.effect.each(["idle", "busy", "unknown"] as const)(
    "keeps unread programs and checks thread work during the gap (%s)",
    (gap) =>
      Effect.gen(function* () {
        let unread = false;
        const m = memorySource([p]);
        const s = yield* setup({
          source: {
            ...m.source,
            sample: Effect.suspend((): Dependencies["source"]["sample"] =>
              unread
                ? Effect.succeed({
                    coverage: "ready" as const,
                    programs: [],
                    unread: new Set([p.sessionId]),
                  })
                : m.source.sample,
            ),
          },
          thread: () => Effect.sync(() => ({ state: unread ? gap : ("idle" as const) })),
        });
        yield* s.user.keep(keep);
        yield* TestClock.adjust("2 minutes");
        yield* s.service.refresh();
        const before = (yield* s.service.snapshot).programs[0]!;
        unread = true;
        yield* s.service.refresh();
        expect((yield* s.service.snapshot).programs[0]).toMatchObject({
          id: p.id,
          state: "unknown",
          since: before.since,
          cpuPercent: null,
          memoryBytes: null,
        });
        expect(yield* s.service.guardIdle(p.sessionId, mine, Effect.succeed("released"))).toBe(
          "retry",
        );
        for (const actor of [s.owner, s.user, s.other])
          expect((yield* Effect.flip(actor.close(close))).code).toBe("failed");
        yield* TestClock.adjust("9 minutes");
        yield* s.service.refresh();
        expect(m.programs.size).toBe(1);
        expect((yield* s.service.log({})).entries.some((e) => e.action.kind === "ended")).toBe(
          false,
        );
        unread = false;
        yield* s.service.refresh();
        expect(m.programs.size).toBe(gap === "idle" ? 0 : 1);
        if (gap !== "idle") {
          yield* TestClock.adjust("10 minutes");
          yield* s.service.refresh();
          expect(m.programs.size).toBe(0);
        }
      }),
  );
  it.effect(
    "keeps other sessions usable through a read gap without restarting their episodes",
    () =>
      Effect.gen(function* () {
        const q = { ...p, id: { ...p.id, pid: 501 }, sessionId: "other" };
        const m = memorySource([p, q]);
        let gap = false;
        const s = yield* setup({
          source: {
            ...m.source,
            sample: Effect.suspend((): Dependencies["source"]["sample"] =>
              gap
                ? Effect.succeed({
                    coverage: "ready" as const,
                    programs: [q],
                    unread: new Set([p.sessionId]),
                  })
                : m.source.sample,
            ),
          },
        });
        const initial = (yield* s.service.snapshot).programs[0]!;
        gap = true;
        yield* TestClock.adjust("1 minute");
        yield* s.service.refresh();
        expect((yield* s.service.snapshot).programs).toHaveLength(2);
        expect(yield* s.user.close({ ...close, program: q.id })).toEqual({ kind: "closed" });
        gap = false;
        yield* s.service.refresh();
        expect((yield* s.service.snapshot).programs[0]?.since).toBe(initial.since);
        expect((yield* s.service.log({ program: p.id })).entries.map((e) => e.action.kind)).toEqual(
          ["left-open", "observed"],
        );
      }),
  );
  it.effect(
    "batches observations and endings and omits short busy commands and protected processes",
    () =>
      Effect.gen(function* () {
        const commands = [1, 2, 3].map((pid) => ({ ...p, id: { pid, startTimeMs: 1 } }));
        const m = memorySource([
          ...commands,
          { ...p, owner: { kind: "unresolved", agent: "codex" } },
        ]);
        const store = memoryStore();
        const batches: string[][] = [];
        const s = yield* setup({
          source: m.source,
          thread: () => Effect.succeed({ state: "busy" }),
          store: {
            ...store,
            write: (...changes) => {
              batches.push(changes.map((c) => c.entry.action.kind));
              return store.write(...changes);
            },
          },
        });
        yield* TestClock.adjust("60 seconds");
        m.programs.delete(key(commands[0]!.id));
        yield* s.service.refresh();
        expect(batches).toEqual([]);
        yield* TestClock.adjust(1);
        yield* s.service.refresh();
        yield* s.service.refresh();
        m.programs.clear();
        yield* s.service.refresh();
        expect(batches).toEqual([
          ["observed", "observed"],
          ["ended", "ended"],
        ]);
      }),
  );
  it.effect("records a short command once before its first user action", () =>
    Effect.gen(function* () {
      const s = yield* setup({ thread: () => Effect.succeed({ state: "busy" }) });
      expect((yield* s.service.log({})).entries).toHaveLength(0);
      yield* s.user.keep(keep);
      yield* s.service.refresh();
      s.programs.clear();
      yield* s.service.refresh();
      expect((yield* s.service.log({})).entries.map((e) => e.action.kind)).toEqual([
        "ended",
        "kept",
        "observed",
      ]);
    }),
  );
  it.effect("waits for a complete sample before restoring active history exactly once", () =>
    Effect.gen(function* () {
      let gap = true,
        reads = 0;
      const entry = logFixture.entries[0]!;
      const gone = { ...entry, program: { ...p.id, pid: 502 } };
      const store = {
        ...memoryStore(),
        previous: Effect.sync(() => {
          reads++;
          return [entry, gone];
        }),
      };
      const s = yield* setup({
        store,
        source: {
          ...memorySource([p]).source,
          sample: Effect.sync(() => ({
            coverage: "ready" as const,
            programs: [p],
            unread: new Set(gap ? ["unread"] : []),
          })),
        },
      });
      expect(reads).toBe(0);
      expect((yield* s.service.log({})).entries).toHaveLength(0);
      gap = false;
      yield* s.service.refresh();
      yield* s.service.refresh();
      expect(reads).toBe(1);
      const log = (yield* s.service.log({})).entries;
      expect(log.filter((e) => e.action.kind === "ended").map((e) => e.program)).toEqual([
        gone.program,
      ]);
      expect(log.some((e) => e.action.kind === "observed")).toBe(false);
    }),
  );
  it.effect(
    "restores readable sessions at 60 seconds and reconciles each outstanding job independently",
    () =>
      Effect.gen(function* () {
        const entry = logFixture.entries[0]!;
        const delayed = { ...p, id: { ...p.id, pid: 503 }, sessionId: "delayed" };
        const gone = { ...p.id, pid: 504 };
        const absent = { ...p.id, pid: 505 };
        const fresh = { ...p, id: { ...p.id, pid: 506 } };
        const entries = [
          entry,
          ...[delayed.id, gone, absent].map((program) => ({ ...entry, program })),
        ];
        let reads = 0;
        const store = {
          ...memoryStore(),
          previous: Effect.sync(() => {
            reads++;
            return entries;
          }),
        };
        const jobs = new Map([
          ["delayed", new Set([503])],
          ["gone", new Set([504])],
          ["stuck", new Set([507])],
        ]);
        const s = yield* setup({
          store,
          source: {
            ...memorySource([]).source,
            sample: Effect.sync(() => ({
              coverage: "ready" as const,
              programs: jobs.has("delayed") ? [p, fresh] : [p, fresh, delayed],
              unread: new Set(jobs.keys()),
              unreadPids: jobs,
            })),
          },
        });
        yield* TestClock.adjust("59 seconds");
        yield* s.service.refresh();
        expect(reads).toBe(0);
        yield* TestClock.adjust("1 second");
        yield* s.service.refresh();
        const first = (yield* s.service.log({})).entries;
        expect(first.filter((e) => e.action.kind === "observed").map((e) => e.program)).toEqual([
          fresh.id,
        ]);
        expect(first.filter((e) => e.action.kind === "ended").map((e) => e.program)).toEqual([
          absent,
        ]);
        expect(first.filter((e) => e.action.kind === "left-open")).toHaveLength(2);
        jobs.delete("delayed");
        yield* s.service.refresh();
        expect(
          (yield* s.service.log({ program: delayed.id })).entries.map((e) => e.action.kind),
        ).toEqual(["left-open"]);
        jobs.delete("gone");
        yield* s.service.refresh();
        yield* s.service.refresh();
        expect((yield* s.service.log({ program: gone })).entries.map((e) => e.action.kind)).toEqual(
          ["ended"],
        );
        expect(reads).toBe(1);
      }),
  );
  it.effect("defers an unknown PID list until the original unread session recovers", () =>
    Effect.gen(function* () {
      const entry = logFixture.entries[0]!;
      let unread = "original";
      const store = { ...memoryStore(), previous: Effect.succeed([entry]) };
      const s = yield* setup({
        store,
        source: {
          ...memorySource([]).source,
          sample: Effect.sync(() => ({
            coverage: "ready" as const,
            programs: [],
            unread: new Set([unread]),
          })),
        },
      });
      yield* TestClock.adjust("60 seconds");
      yield* s.service.refresh();
      expect((yield* s.service.log({})).entries).toHaveLength(0);
      unread = "new";
      yield* s.service.refresh();
      expect((yield* s.service.log({})).entries.map((e) => e.action.kind)).toEqual(["ended"]);
    }),
  );
  it.effect("commits automatic close outcomes with the other refresh entries", () =>
    Effect.gen(function* () {
      const q = { ...p, id: { ...p.id, pid: 502 } };
      const m = memorySource([p, q]);
      const store = memoryStore();
      const batches: string[][] = [];
      const s = yield* setup({
        source: m.source,
        store: {
          ...store,
          write: (...changes) => {
            batches.push(changes.map((c) => c.entry.action.kind));
            return store.write(...changes);
          },
        },
      });
      yield* s.user.keep(keep);
      batches.length = 0;
      m.programs.delete(key(q.id));
      yield* TestClock.adjust("11 minutes");
      yield* s.service.refresh();
      expect(batches).toEqual([["ended", "close"]]);
      expect(m.programs.size).toBe(0);
    }),
  );
  it.effect("does not pin Codex without a job", () =>
    Effect.gen(function* () {
      const scope = makeWindows(() => undefined);
      const { unit } = yield* scope.wrap({
        name: "codex",
        command: "fake",
        args: [],
        shared: true,
      });
      yield* scope.hold(unit!, 10);
      expect(scope.windowsJobPids?.(unit!)).toEqual([]);
      expect(codexBackgroundThreads(null)).toEqual([]);
    }),
  );
  it("uses only readable shell marks for the Codex idle probe", () => {
    const rows = new Map<number, { value: string | null }>([
      [10, { value: null }],
      [12, { value: "native" }],
    ]);
    expect(codexBackgroundThreads(rows)).toEqual(["native"]);
    rows.delete(12);
    expect(codexBackgroundThreads(rows)).toEqual([]);
  });
  it.effect("binds only authenticated users and scoped local tools", () =>
    Effect.gen(function* () {
      const s = yield* setup();
      for (const actor of [
        toolActor({ thread: undefined, client: undefined }),
        toolActor({ thread: { threadId: mine }, client: { linked: true } }),
        connectionActor({ subject: "desktop", sessionDeviceType: "desktop", scopes: [] }),
        connectionActor({
          subject: "desktop",
          scopes: [AuthOrchestrationOperateScope],
          sessionDeviceType: "bot",
        }),
        connectionActor({ subject: "desktop", scopes: [AuthOrchestrationOperateScope] }),
        connectionActor({
          subject: "paired",
          sessionDeviceType: "unknown",
          scopes: [AuthOrchestrationOperateScope],
        }),
        connectionActor({
          subject: "mcp-client",
          sessionDeviceType: "desktop",
          scopes: [AuthOrchestrationOperateScope],
        }),
      ]) {
        const a = s.service.bind(actor);
        expect((yield* Effect.flip(a.close(close))).code).toBe("not-allowed");
        expect((yield* Effect.flip(a.keep(keep))).code).toBe("not-allowed");
        expect((yield* Effect.flip(a.decide({ request: "id", approve: true }))).code).toBe(
          "not-allowed",
        );
        expect((yield* Effect.flip(a.investigate({ program: p.id }))).code).toBe("not-allowed");
      }
      for (const sessionDeviceType of ["desktop", "mobile", "tablet"] as const)
        expect(
          connectionActor({
            subject: "paired",
            scopes: [AuthOrchestrationOperateScope],
            sessionDeviceType,
          }),
        ).toEqual(user);
      yield* s.user.investigate({ program: p.id });
      yield* s.user.close(close);
      const report = { cause: "Test", fix: "Stop" };
      expect((yield* Effect.flip(s.owner.explain(report))).code).toBe("not-an-investigation");
      expect(yield* s.other.explain(report)).toEqual({ ok: true });
    }),
  );
  it.effect("tracks two held roots and distinguishes empty from unreadable", () =>
    Effect.gen(function* () {
      let pids: number[] | null = [10, 11, 12];
      const scope = makeWindows(() => ({
        add: () => true,
        stop: () => {},
        release: () => {},
        metrics: () => undefined,
        pids: () => pids,
      }));
      const { unit } = yield* scope.wrap({
        name: "codex",
        command: "fake",
        args: [],
        shared: true,
      });
      yield* scope.hold(unit!, 10);
      yield* scope.hold(unit!, 11);
      scope.registerShellReader?.(unit!, "shared", (members) =>
        Effect.succeed(
          members.map((pid) => ({ pid, startTimeMs: 1, nativeThread: "native", threadId: mine })),
        ),
      );
      const job = scope.windowsJobs!()[0]!;
      expect(job).toMatchObject({ shared: true, roots: [10, 11], pids, sessionId: "shared" });
      expect(yield* job.shells).toEqual([
        { pid: 12, startTimeMs: 1, nativeThread: "native", threadId: mine },
      ]);
      pids = [];
      expect(scope.windowsJobs?.()[0]?.pids).toEqual([]);
      pids = null;
      expect(scope.windowsJobs?.()[0]?.pids).toBeNull();
    }),
  );
});
