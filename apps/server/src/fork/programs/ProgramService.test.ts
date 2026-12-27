import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  commandFixture,
  logFixture,
  snapshotFixture,
} from "@t3tools/contracts/fork/programFixtures";
import * as P from "@t3tools/contracts/programs";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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

const isSnapshot = Schema.is(P.ProgramSnapshot);
const isLog = Schema.is(P.ProgramLogResult);
const mine = ThreadId.make("builder");
const other = ThreadId.make("reviewer");
const p: Observation = { ...commandFixture, sessionId: "shared" };
const close = { program: p.id, reason: "Done" };
const keep = { program: p.id, purpose: "Tests", minutes: 1, afterwards: "close" } as const;
const user = connectionActor({ subject: "desktop", scopes: [AuthOrchestrationOperateScope] });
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
      const s = yield* setup({
        source: {
          ...memory.source,
          end: (id, revalidate) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(finish);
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
        connectionActor({ subject: "desktop", scopes: [] }),
        connectionActor({ subject: "mcp-client", scopes: [AuthOrchestrationOperateScope] }),
      ]) {
        const a = s.service.bind(actor);
        expect((yield* Effect.flip(a.close(close))).code).toBe("not-allowed");
        expect((yield* Effect.flip(a.keep(keep))).code).toBe("not-allowed");
      }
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
