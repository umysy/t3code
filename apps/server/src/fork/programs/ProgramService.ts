import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/programs";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import type { ReadySample } from "./source/source.ts";
import {
  key,
  type Entry,
  type Dependencies,
  type Change,
  type Observation,
  type Records,
} from "./ports.ts";
import {
  GRACE_MS,
  decideClose,
  programState,
  closesAt,
  holdsSession,
  mayKeep,
  type ProgramFacts,
} from "./rules.ts";
import { threadReader } from "./thread.ts";
import * as Source from "./source/index.ts";
import * as Store from "./store/index.ts";
import * as Investigation from "./investigate/index.ts";

const t3 = { kind: "t3" } as const;
const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
const failure = (code: P.ProgramError["code"]) =>
  new P.ProgramError({ code, message: "Program operation unavailable." });
const details = (p: Observation, actor: P.ProgramActor, now: number) => ({
  program: p.id,
  names: p.names,
  owner: p.owner,
  actor,
  at: iso(now),
  memoryBytes: p.memoryBytes,
});
type Caller = Exclude<P.ProgramActor, { kind: "t3" }>;
const empty = (coverage: P.ProgramSnapshot["coverage"], now: number): P.ProgramSnapshot => ({
  coverage,
  unreadSessions: 0,
  sampledAt: iso(now),
  programs: [],
  projects: [],
  requests: [],
});

export const make = Effect.fn("ProgramService.make")(function* ({
  source,
  store,
  thread,
  investigate,
}: Dependencies) {
  const lock = yield* Semaphore.make(1);
  // A sample can affect several threads in a shared job. Serialize it with release and mutation.
  const locked = lock.withPermits(1);
  const bounded = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(
      Effect.interruptible,
      Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(failure("failed")) }),
    );
  const serialize = <A, E, R>(work: Effect.Effect<A, E, R>) => locked(bounded(work));
  let promises: ReadonlyMap<string, P.ProgramKeep> = new Map();
  const read = Effect.tap(store.read, (records) =>
    Effect.sync(() => {
      promises = records.keeps;
    }),
  );
  const promised = (keep: P.ProgramKeep | undefined, now: number) =>
    !!keep &&
    Date.parse(keep.until) + (keep.by === "user" && keep.afterwards === "close" ? GRACE_MS : 0) >
      now;
  const releasing = new Set<string>();
  const launches = new Map<string, Deferred.Deferred<P.ProgramInvestigateResult, P.ProgramError>>();
  const live = yield* SubscriptionRef.make(empty("starting", yield* Clock.currentTimeMillis));
  let lastSeen: readonly Observation[] = [];
  const previous = new Map<string, Observation>();
  const restoreBy = (yield* Clock.currentTimeMillis) + 60_000;
  let restored = false;
  const pending = new Map<string, { entry: Entry; sessions: Set<string> }>();
  const restore = Effect.fn("Programs.restore")(function* (result: ReadySample, now: number) {
    if (restored || (result.unread?.size && now < restoreBy)) return;
    const history: Partial<Store.History> = store;
    if (history.previous) previous.clear();
    if (history.previous && result.unread?.size) {
      const entries = yield* history.previous;
      yield* Store.restore(
        { ...store, previous: Effect.succeed(entries) },
        result,
        iso(now),
        previous,
      );
      for (const entry of entries) {
        const id = key(entry.program);
        if (previous.has(id)) continue;
        // The history has no session id. Only exclude a job if we know its PID list.
        const sessions = new Set(
          [...result.unread].filter(
            (session) => result.unreadPids?.get(session)?.has(entry.program.pid) ?? true,
          ),
        );
        pending.set(id, { entry, sessions });
      }
    } else yield* Store.restore(store, result, iso(now), previous);
    restored = true;
  });
  const observed = (p: Observation, now: number): Change => ({
    entry: { ...details(p, t3, now), action: { kind: "observed" } },
  });
  interface Batch {
    changes: Change[];
    next: Map<string, Observation>;
  }
  const record = Effect.fn("Programs.record")(function* (
    p: Observation,
    change?: Change,
    batch?: Batch,
  ) {
    const active = batch?.next ?? previous;
    const changes: Change[] = [];
    const id = key(p.id);
    if (
      !active.has(id) &&
      p.owner.kind === "command" &&
      change?.entry.action.kind !== "explained"
    ) {
      const history: Partial<Store.History> = store;
      const survived =
        pending.has(id) ||
        (!restored &&
          history.previous &&
          (yield* history.previous).some((e) => key(e.program) === id));
      if (!survived) changes.push(observed(p, yield* Clock.currentTimeMillis));
    }
    if (change) changes.push(change);
    if (batch) batch.changes.push(...changes);
    else {
      if (changes.length) yield* store.write(...changes);
      pending.delete(id);
    }
    if (p.owner.kind === "command" && change?.entry.action.kind !== "explained") active.set(id, p);
  });
  const idle = new Map<ThreadId, number>();
  const episodes = new Map<string, { state: P.ProgramState; since: string }>();
  const closing = new Set<string>();
  const facts = Effect.fn("Programs.facts")(function* (
    p: Observation,
    records: Records,
  ): Effect.fn.Return<ProgramFacts> {
    const base = {
      owner: p.owner,
      keep: records.keeps.get(key(p.id)) ?? null,
      closing: closing.has(key(p.id)),
    };
    if (p.owner.kind !== "command") return { ...base, thread: "unknown", idleSince: null };
    const id = p.owner.threadId;
    const work = yield* thread(id);
    if (work.state !== "idle") idle.delete(id);
    else
      idle.set(id, Math.max(idle.get(id) ?? (yield* Clock.currentTimeMillis), work.lastWork ?? 0));
    return { ...base, thread: work.state, idleSince: idle.get(id) ?? null };
  });
  const sample = Effect.fn("Programs.sample")(function* () {
    const result = yield* source.sample;
    if (result.coverage === "ready") {
      if (result.unread?.size) {
        const retained = new Map<string, Observation>();
        for (const p of [...previous.values(), ...lastSeen])
          if (result.unread.has(p.sessionId))
            retained.set(key(p.id), { ...p, cpuPercent: null, memoryBytes: null, listening: null });
        for (const p of result.programs)
          if (!result.unread.has(p.sessionId)) retained.set(key(p.id), p);
        lastSeen = [...retained.values()];
        return { ...result, programs: lastSeen };
      }
      lastSeen = result.programs;
    } else {
      idle.clear();
      episodes.clear();
    }
    return result;
  });
  const lookup = Effect.fn("Programs.lookup")(function* (id: P.ProgramId) {
    const result = yield* sample();
    if (result.coverage !== "ready")
      return yield* failure(result.coverage === "unsupported" ? "unsupported" : "failed");
    const p = result.programs.find((p) => key(p.id) === key(id));
    if (
      (p && releasing.has(p.sessionId)) ||
      (result.unread?.size && (!p || result.unread.has(p.sessionId)))
    )
      return yield* failure("failed");
    return p;
  });
  const perform = Effect.fn("Programs.close")(function* (
    actor: P.ProgramActor,
    p: Observation,
    reason: string,
    request?: P.ProgramRequest,
    batch?: Batch,
  ): Effect.fn.Return<P.ProgramCloseResult, P.ProgramError> {
    const current = yield* facts(p, yield* read);
    const now = yield* Clock.currentTimeMillis;
    const decision = decideClose(actor, current, now);
    let result: P.ProgramCloseResult;
    let asked: P.ProgramRequest | undefined;
    let intent: string | undefined;
    if (typeof decision === "object") result = { kind: "refused", why: decision.refused };
    else if (decision === "ask" && actor.kind === "agent") {
      asked = {
        id: SecureRandom.uuidV4Unsafe(),
        program: p.id,
        names: p.names,
        requestedBy: actor.threadId,
        reason,
        at: iso(now),
        expiresAt: iso(now + 60 * 60000),
      };
      result = { kind: "asked", request: asked.id };
    } else if (decision === "close") {
      const id = key(p.id);
      closing.add(id);
      try {
        intent = yield* store.begin(details(p, actor, now), reason);
        let checked = false;
        let authorized = false;
        let refusal: P.ProgramCloseResult | undefined;
        const revalidate = Effect.gen(function* () {
          if (checked) return false;
          checked = true;
          const latest = yield* lookup(p.id);
          if (!latest) {
            refusal = { kind: "already-ended" };
            return false;
          }
          const updated = yield* facts(latest, yield* read);
          const at = yield* Clock.currentTimeMillis;
          const next = decideClose(actor, updated, at);
          if (request && !(Date.parse(request.expiresAt) > at)) {
            refusal = { kind: "refused", why: "unknown" };
            return false;
          }
          if (
            next !== "close" ||
            latest.sessionId !== p.sessionId ||
            latest.owner.kind !== "command" ||
            p.owner.kind !== "command" ||
            latest.owner.threadId !== p.owner.threadId ||
            latest.owner.projectId !== p.owner.projectId ||
            latest.owner.agent !== p.owner.agent
          ) {
            refusal = {
              kind: "refused",
              why: typeof next === "object" ? next.refused : "protected",
            };
            return false;
          }
          authorized = true;
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        const ended = yield* source
          .end(p.id, revalidate)
          .pipe(
            Effect.catchCause(() => Effect.succeed({ kind: "incomplete" as const, left: null })),
          );
        result =
          refusal ??
          (!authorized && ended.kind === "closed" ? { kind: "incomplete", left: null } : ended);
      } finally {
        closing.delete(id);
      }
    } else return yield* failure("not-allowed");
    yield* record(
      p,
      {
        entry: {
          ...details(p, actor, yield* Clock.currentTimeMillis),
          action: { kind: "close", reason, result },
        },
        ...(asked ? { request: asked } : {}),
        ...(request ? { removeRequest: request.id } : {}),
        ...(intent ? { intent } : {}),
      },
      batch,
    );
    if (result.kind === "closed" || result.kind === "already-ended") {
      (batch?.next ?? previous).delete(key(p.id));
      lastSeen = lastSeen.filter((row) => key(row.id) !== key(p.id));
      episodes.delete(key(p.id));
    }
    return result;
  });
  const refresh = Effect.fn("Programs.refresh")(
    function* () {
      const result = yield* sample();
      const now = yield* Clock.currentTimeMillis;
      if (result.coverage !== "ready") {
        if ((yield* SubscriptionRef.get(live)).coverage !== result.coverage)
          yield* SubscriptionRef.set(live, empty(result.coverage, now));
        return;
      }
      yield* restore(result, now);
      const records = yield* read;
      const seen = new Set(result.programs.map((p) => key(p.id)));
      const changes: Change[] = [];
      const next = new Map(previous);
      const settled: string[] = [];
      if (pending.size) {
        const liveById = new Map(result.programs.map((p) => [key(p.id), p]));
        for (const [id, { entry, sessions }] of pending) {
          const current = liveById.get(id);
          if (current) next.set(id, current);
          else {
            for (const session of sessions)
              if (!result.unread?.has(session)) sessions.delete(session);
            if (sessions.size) continue;
            changes.push({
              entry: { ...entry, at: iso(now), actor: t3, action: { kind: "ended" } },
            });
          }
          settled.push(id);
        }
      }
      for (const [id, p] of previous)
        if (!seen.has(id) && !result.unread?.has(p.sessionId)) {
          changes.push({ entry: { ...details(p, t3, now), action: { kind: "ended" } } });
          next.delete(id);
        }
      for (const id of episodes.keys()) if (!seen.has(id)) episodes.delete(id);
      const programs: P.Program[] = [];
      const threads = new Set<ThreadId>();
      const due: Observation[] = [];
      for (const p of result.programs) {
        const id = key(p.id);
        if (p.owner.kind === "command") threads.add(p.owner.threadId);
        // Thread work is read independently of the job. A busy or unknown interval still resets grace.
        const f = yield* facts(p, records);
        const unread = result.unread?.has(p.sessionId);
        const state = unread ? "unknown" : programState(f, now);
        const { sessionId: _, ...wire } = p;
        if (!unread) {
          const transition = state === "left-open" && episodes.get(id)?.state !== state;
          if (
            restored &&
            p.owner.kind === "command" &&
            !next.has(id) &&
            (transition || now - p.id.startTimeMs >= 60_000)
          ) {
            changes.push(observed(p, now));
            next.set(id, p);
          }
          if (next.has(id)) next.set(id, p);
          if (state === "left-open" || state === "closing-soon") {
            if (episodes.get(id)?.state !== state) {
              if (transition && restored)
                changes.push({ entry: { ...details(p, t3, now), action: { kind: "left-open" } } });
              if (restored || state === "closing-soon")
                episodes.set(id, { state, since: iso(now) });
            }
          } else episodes.delete(id);
          const at = closesAt(f, now);
          if (at !== null && at <= now && !releasing.has(p.sessionId)) due.push(p);
        }
        programs.push({ ...wire, state, since: episodes.get(id)?.since ?? null, keep: f.keep });
      }
      // One at a time: a close may take seconds, and its outcome has to be written within this round.
      for (const p of due.slice(0, 1)) {
        const outcome = yield* perform(t3, p, "Agreed keep expired", undefined, { next, changes });
        if (outcome.kind === "closed" || outcome.kind === "already-ended") seen.delete(key(p.id));
      }
      if (changes.length) yield* store.write(...changes);
      for (const id of settled) pending.delete(id);
      previous.clear();
      for (const [id, p] of next) previous.set(id, p);
      for (const id of idle.keys()) if (!threads.has(id)) idle.delete(id);
      const requests: P.ProgramRequest[] = [];
      for (const r of records.requests.values()) {
        if (!(Date.parse(r.expiresAt) > now) || (!seen.has(key(r.program)) && !result.unread?.size))
          yield* store.forgetRequest(r.id);
        else requests.push(r);
      }
      const projects = yield* source.projectUse(result.programs.filter((p) => seen.has(key(p.id))));
      yield* SubscriptionRef.set(live, {
        coverage: "ready",
        unreadSessions: result.unread?.size ?? 0,
        sampledAt: iso(now),
        programs: programs.filter((p) => seen.has(key(p.id))),
        requests,
        projects: result.unread?.size
          ? projects.map((row) => ({ ...row, cpuPercent: null, memoryBytes: null }))
          : projects,
      });
    },
    bounded,
    Effect.catchCause(() =>
      Effect.gen(function* () {
        idle.clear();
        episodes.clear();
        yield* SubscriptionRef.set(live, empty("failed", yield* Clock.currentTimeMillis));
      }),
    ),
    locked,
  );

  const guardIdle = <A, E, R>(
    sessionId: string,
    threadId: ThreadId | undefined,
    release: Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      locked(
        Effect.gen(function* () {
          if (releasing.has(sessionId)) return false;
          const relevant = (p: Observation) =>
            p.sessionId === sessionId &&
            (!threadId || p.owner.kind !== "command" || p.owner.threadId === threadId);
          const fallback = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            return lastSeen.some(
              (p) =>
                relevant(p) && (closing.has(key(p.id)) || promised(promises.get(key(p.id)), now)),
            );
          });
          const held = yield* Effect.gen(function* () {
            const result = yield* sample();
            if (result.coverage === "unsupported") return false;
            const rows = (result.coverage === "ready" ? result.programs : lastSeen).filter(
              relevant,
            );
            if (!rows.length) return false;
            const records = yield* read;
            if (result.coverage !== "ready" || result.unread?.has(sessionId))
              return yield* fallback;
            for (const p of rows) {
              const f = yield* facts(p, records);
              const now = yield* Clock.currentTimeMillis;
              if (f.owner.kind !== "command" || f.thread === "unknown") {
                if (f.closing || promised(f.keep ?? undefined, now)) return true;
              } else if (holdsSession(f, now)) return true;
            }
            return false;
          }).pipe(
            bounded,
            Effect.catchCause(() => fallback),
          );
          if (held) return false;
          releasing.add(sessionId);
          return true;
        }),
      ),
      (reserved): Effect.Effect<A | "retry", E, R> =>
        reserved ? release : Effect.succeed("retry" as const),
      (reserved) =>
        Effect.sync(() => {
          if (reserved) releasing.delete(sessionId);
        }),
    );
  const bind = (actor: Caller | null, launch?: Parameters<Dependencies["investigate"]>[1]) => {
    const keep = Effect.fn("Programs.keep")(function* (
      input: P.ProgramKeepInput,
    ): Effect.fn.Return<P.ProgramKeep, P.ProgramError> {
      const who = actor;
      if (!who) return yield* failure("not-allowed");
      const p = yield* lookup(input.program);
      if (!p) return yield* failure("not-found");
      const f = yield* facts(p, yield* read);
      const now = yield* Clock.currentTimeMillis;
      if (!mayKeep(who, f, now)) return yield* failure("not-allowed");
      let value: P.ProgramKeep;
      if ("agreeUntil" in input) {
        if (
          who.kind !== "user" ||
          f.keep?.by !== "agent" ||
          f.keep.afterwards !== "close" ||
          f.keep.until !== input.agreeUntil ||
          f.keep.purpose !== input.purpose ||
          !(Date.parse(f.keep.until) > now)
        )
          return yield* failure("not-allowed");
        value = { ...f.keep, by: "user" };
      } else
        value = {
          purpose: input.purpose,
          afterwards: input.afterwards,
          until: iso(now + input.minutes * 60000),
          by: who.kind,
        };
      yield* record(p, {
        entry: { ...details(p, who, now), action: { kind: "kept", keep: value } },
      });
      promises = new Map(promises).set(key(p.id), value);
      episodes.delete(key(p.id));
      return value;
    }, serialize);
    const close = Effect.fn("Programs.requestClose")(function* (
      input: P.ProgramCloseInput,
    ): Effect.fn.Return<P.ProgramCloseResult, P.ProgramError> {
      if (!actor) return yield* failure("not-allowed");
      const p = yield* lookup(input.program);
      if (!p) return { kind: "already-ended" };
      return yield* perform(actor, p, input.reason);
    }, serialize);
    const decide = Effect.fn("Programs.decide")(function* (
      input: P.ProgramDecideInput,
    ): Effect.fn.Return<P.ProgramDecideResult, P.ProgramError> {
      if (actor?.kind !== "user") return yield* failure("not-allowed");
      const request = (yield* read).requests.get(input.request);
      if (!request) return yield* failure("request-over");
      const p = yield* lookup(request.program);
      const now = yield* Clock.currentTimeMillis;
      if (!(Date.parse(request.expiresAt) > now) || !p) {
        yield* store.forgetRequest(request.id);
        if (!p) return { kind: "already-ended" };
        return yield* failure("request-over");
      }
      if (input.approve) return yield* perform(actor, p, request.reason, request);
      yield* record(p, {
        entry: {
          ...details(p, actor, now),
          action: { kind: "request-declined", request: request.id },
        },
        removeRequest: request.id,
      });
      return { kind: "declined" };
    }, serialize);
    const start = Effect.fn("Programs.investigate")(function* (input: P.ProgramInvestigateInput) {
      if (actor?.kind !== "user") return yield* failure("not-allowed");
      const id = key(input.program);
      const reservation = yield* serialize(
        Effect.gen(function* () {
          const existing = launches.get(id);
          if (existing) return { waiting: existing } as const;
          const p = yield* lookup(input.program);
          if (!p) return yield* failure("not-found");
          // Only the reservation proves liveness. The command may exit during launch.
          yield* record(p);
          const done = yield* Deferred.make<P.ProgramInvestigateResult, P.ProgramError>();
          launches.set(id, done);
          return { p, done } as const;
        }),
      );
      if (reservation.waiting) return yield* Deferred.await(reservation.waiting);
      const { p, done } = reservation;
      const outcome = yield* Effect.exit(
        Effect.gen(function* () {
          const result = yield* Effect.result(
            Effect.suspend(() => investigate(p, launch)).pipe(
              Effect.catchCause(() => Effect.fail(failure("failed"))),
            ),
          );
          const threadId = result._tag === "Success" ? result.success : null;
          yield* serialize(
            Effect.gen(function* () {
              // A click while that thread still works leads there and is not another investigation.
              if (threadId && (yield* read).investigations.has(threadId)) return;
              yield* store.write({
                entry: {
                  ...details(p, actor, yield* Clock.currentTimeMillis),
                  action: { kind: "investigation", threadId },
                },
                investigation: p,
              });
            }),
          );
          if (result._tag === "Failure") return yield* result.failure;
          return { threadId: result.success };
        }),
      );
      launches.delete(id);
      yield* Deferred.done(done, outcome);
      return yield* outcome;
    }, Effect.uninterruptible);
    const explain = Effect.fn("Programs.explain")(function* (input: P.ProgramExplainInput) {
      if (actor?.kind !== "agent") return yield* failure("not-allowed");
      const p = (yield* read).investigations.get(actor.threadId);
      if (!p) return yield* failure("not-an-investigation");
      yield* record(p, {
        entry: {
          ...details(p, actor, yield* Clock.currentTimeMillis),
          action: { kind: "explained", cause: input.cause, fix: input.fix },
        },
      });
      return { ok: true as const };
    }, serialize);
    // The page shows what came of an action at once, not with the next sample.
    const shown =
      <I, A, E>(run: (input: I) => Effect.Effect<A, E>) =>
      (input: I) =>
        Effect.tap(run(input), () => refresh());
    return {
      keep: shown(keep),
      close: shown(close),
      decide: shown(decide),
      investigate: start,
      explain,
    };
  };
  return {
    bind,
    guardIdle,
    refresh,
    log: store.log,
    snapshot: SubscriptionRef.get(live),
    subscribe: SubscriptionRef.changes(live),
  };
});

export class ProgramService extends Context.Service<
  ProgramService,
  Effect.Success<ReturnType<typeof make>>
>()("t3/fork/programs/ProgramService") {}
export const layer = Layer.effect(
  ProgramService,
  Effect.gen(function* () {
    const service = yield* make({
      source: yield* Source.make,
      store: yield* Store.make,
      investigate: yield* Investigation.make,
      thread: threadReader(yield* Projection.ProjectionStoreV2),
    });
    yield* service.refresh();
    yield* service.refresh().pipe(Effect.delay("5 seconds"), Effect.forever, Effect.forkScoped);
    return service;
  }),
).pipe(Layer.provide(Projection.layer));
