import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/programs";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import { key, type Dependencies, type Observation, type Records } from "./ports.ts";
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
  const serialize = lock.withPermits(1);
  const live = yield* SubscriptionRef.make(empty("starting", yield* Clock.currentTimeMillis));
  let lastSeen: readonly Observation[] = [];
  const previous = new Map<string, Observation>();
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
    if (result.coverage === "ready") lastSeen = result.programs;
    else {
      idle.clear();
      episodes.clear();
    }
    return result;
  });
  const lookup = Effect.fn("Programs.lookup")(function* (id: P.ProgramId) {
    const result = yield* sample();
    if (result.coverage !== "ready")
      return yield* failure(result.coverage === "unsupported" ? "unsupported" : "failed");
    return result.programs.find((p) => key(p.id) === key(id));
  });
  const perform = Effect.fn("Programs.close")(function* (
    actor: P.ProgramActor,
    p: Observation,
    reason: string,
    request?: P.ProgramRequest,
  ): Effect.fn.Return<P.ProgramCloseResult, P.ProgramError> {
    const current = yield* facts(p, yield* store.read);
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
          const updated = yield* facts(latest, yield* store.read);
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
    yield* store.write({
      entry: {
        ...details(p, actor, yield* Clock.currentTimeMillis),
        action: { kind: "close", reason, result },
      },
      ...(asked ? { request: asked } : {}),
      ...(request ? { removeRequest: request.id } : {}),
      ...(intent ? { intent } : {}),
    });
    if (result.kind === "closed" || result.kind === "already-ended") {
      previous.delete(key(p.id));
      episodes.delete(key(p.id));
    }
    return result;
  }, Effect.uninterruptible);
  const refresh = Effect.fn("Programs.refresh")(
    function* () {
      const result = yield* sample();
      const now = yield* Clock.currentTimeMillis;
      if (result.coverage !== "ready") {
        if ((yield* SubscriptionRef.get(live)).coverage !== result.coverage)
          yield* SubscriptionRef.set(live, empty(result.coverage, now));
        return;
      }
      const records = yield* store.read;
      const seen = new Set(result.programs.map((p) => key(p.id)));
      for (const [id, p] of previous)
        if (!seen.has(id)) {
          yield* store.write({ entry: { ...details(p, t3, now), action: { kind: "ended" } } });
          previous.delete(id);
          episodes.delete(id);
        }
      const programs: P.Program[] = [];
      const threads = new Set<ThreadId>();
      for (const p of result.programs) {
        const id = key(p.id);
        if (!previous.has(id))
          yield* store.write({ entry: { ...details(p, t3, now), action: { kind: "observed" } } });
        previous.set(id, p);
        if (p.owner.kind === "command") threads.add(p.owner.threadId);
        const f = yield* facts(p, records);
        const state = programState(f, now);
        if (state === "left-open" || state === "closing-soon") {
          if (episodes.get(id)?.state !== state) {
            if (state === "left-open")
              yield* store.write({
                entry: { ...details(p, t3, now), action: { kind: "left-open" } },
              });
            episodes.set(id, { state, since: iso(now) });
          }
        } else episodes.delete(id);
        const due = closesAt(f, now);
        if (due !== null && due <= now) {
          const outcome = yield* perform(t3, p, "Agreed keep expired");
          if (outcome.kind === "closed" || outcome.kind === "already-ended") {
            seen.delete(id);
            continue;
          }
        }
        const { sessionId: _, ...wire } = p;
        programs.push({ ...wire, state, since: episodes.get(id)?.since ?? null, keep: f.keep });
      }
      for (const id of idle.keys()) if (!threads.has(id)) idle.delete(id);
      const requests: P.ProgramRequest[] = [];
      for (const r of records.requests.values()) {
        if (!(Date.parse(r.expiresAt) > now) || !seen.has(key(r.program)))
          yield* store.forgetRequest(r.id);
        else requests.push(r);
      }
      const projects = yield* source.projectUse(result.programs.filter((p) => seen.has(key(p.id))));
      yield* SubscriptionRef.set(live, {
        coverage: "ready",
        sampledAt: iso(now),
        programs,
        requests,
        projects,
      });
    },
    Effect.catchCause(() =>
      Effect.gen(function* () {
        idle.clear();
        episodes.clear();
        yield* SubscriptionRef.set(live, empty("failed", yield* Clock.currentTimeMillis));
      }),
    ),
    serialize,
  );

  const guardIdle = <A, E, R>(
    sessionId: string,
    threadId: ThreadId | undefined,
    release: Effect.Effect<A, E, R>,
  ) =>
    serialize(
      Effect.gen(function* () {
        const held = yield* Effect.gen(function* () {
          const result = yield* sample();
          if (result.coverage === "unsupported") return false;
          const records = yield* store.read;
          const now = yield* Clock.currentTimeMillis;
          for (const p of result.coverage === "ready" ? result.programs : lastSeen) {
            if (p.sessionId !== sessionId) continue;
            if (threadId && p.owner.kind === "command" && p.owner.threadId !== threadId) continue;
            if (result.coverage !== "ready") {
              const id = key(p.id);
              const keep = records.keeps.get(id);
              if (closing.has(id)) return true;
              if (!keep) continue;
              const grace = keep.by === "user" && keep.afterwards === "close" ? GRACE_MS : 0;
              if (Date.parse(keep.until) + grace > now) return true;
              continue;
            }
            const f = yield* facts(p, records);
            if (
              holdsSession(f, yield* Clock.currentTimeMillis) ||
              (f.keep && (p.owner.kind !== "command" || f.thread === "unknown"))
            )
              return true;
          }
          return false;
        }).pipe(Effect.catchCause(() => Effect.succeed(true)));
        if (held) return "retry" as const;
        return yield* release;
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
      const f = yield* facts(p, yield* store.read);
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
      yield* store.write({
        entry: { ...details(p, who, now), action: { kind: "kept", keep: value } },
      });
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
      const request = (yield* store.read).requests.get(input.request);
      if (!request) return yield* failure("request-over");
      const p = yield* lookup(request.program);
      const now = yield* Clock.currentTimeMillis;
      if (!(Date.parse(request.expiresAt) > now) || !p) {
        yield* store.forgetRequest(request.id);
        if (!p) return { kind: "already-ended" };
        return yield* failure("request-over");
      }
      if (input.approve) return yield* perform(actor, p, request.reason, request);
      yield* store.write({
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
      const p = yield* lookup(input.program);
      if (!p) return yield* failure("not-found");
      const result = yield* Effect.result(investigate(p, launch));
      const threadId = result._tag === "Success" ? result.success : null;
      yield* store.write({
        entry: {
          ...details(p, actor, yield* Clock.currentTimeMillis),
          action: { kind: "investigation", threadId },
        },
        investigation: p,
      });
      if (result._tag === "Failure") return yield* result.failure;
      return { threadId: result.success };
    }, serialize);
    const explain = Effect.fn("Programs.explain")(function* (input: P.ProgramExplainInput) {
      if (actor?.kind !== "agent") return yield* failure("not-allowed");
      const p = (yield* store.read).investigations.get(actor.threadId);
      if (!p) return yield* failure("not-an-investigation");
      yield* store.write({
        entry: {
          ...details(p, actor, yield* Clock.currentTimeMillis),
          action: { kind: "explained", cause: input.cause, fix: input.fix },
        },
      });
      return { ok: true as const };
    }, serialize);
    return { keep, close, decide, investigate: start, explain };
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
