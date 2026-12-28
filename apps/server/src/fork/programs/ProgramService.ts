import type { ProgressSnapshot } from "@t3tools/contracts/factory";
import { ServerConfig } from "../../config.ts";
import { supervise } from "./supervisor.ts";
import { enableHooks } from "./evidence.ts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as P from "@t3tools/contracts/programs";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { key, type CliPeer, type Dependencies, type Observation } from "./ports.ts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import { makeTitles } from "./titles.ts";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import { closesAt, programState, finished, type ProgramFacts } from "./rules.ts";
import { failure, bounded, details, iso, t3, type Caller } from "./operations.ts";
import { sampling as createSampling, projectTotals } from "./sampling.ts";
import { history } from "./history.ts";
import { closing } from "./closing.ts";
import { actions } from "./actions.ts";
import { investigations } from "./investigations.ts";
import { sessionGuard } from "./sessionGuard.ts";
import { threadReader } from "./thread.ts";
import * as Source from "./source/index.ts";
import * as Store from "./store/index.ts";
import * as Investigation from "./investigate/index.ts";

const empty = (coverage: P.ProgramSnapshot["coverage"], now: number): P.ProgramSnapshot => ({
  coverage,
  unreadSessions: 0,
  sampledAt: iso(now),
  programs: [],
  projects: [],
  requests: [],
});

export const make = Effect.fn("ProgramService.make")(function* (
  deps: Dependencies,
  names: Effect.Success<typeof makeTitles> = {
    titles: () => Effect.succeed({ projectNames: {}, threadNames: {} }),
    threadTitle: () => Effect.undefined,
  },
) {
  const { store, source, thread } = deps;
  const lock = yield* Semaphore.make(1);
  // A sample can affect several threads in a shared job. Serialize it with release and mutation.
  const locked = lock.withPermits(1);
  const journal = history(store, yield* Clock.currentTimeMillis);
  const sampling = createSampling(source, thread, journal.previous);
  const { idle, episodes, releasing, sample } = sampling;
  const serialize = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    locked(bounded(Effect.andThen(journal.flush, work)));
  let promises: ReadonlyMap<string, P.ProgramKeep> = new Map();
  const read = Effect.tap(Effect.andThen(journal.flush, store.read), (records) =>
    Effect.sync(() => {
      promises = records.keeps;
    }),
  );
  const live = yield* SubscriptionRef.make(empty("starting", yield* Clock.currentTimeMillis));
  const perform = closing(store, source, read, sampling, journal.record);
  const guardIdle = sessionGuard(sampling, read, () => promises, locked);
  const agentActions = actions(
    store,
    read,
    sampling,
    journal.record,
    perform,
    (id, value) => {
      promises = new Map(promises).set(id, value);
    },
    serialize,
    locked,
  );
  const investigation = investigations(deps, read, sampling.lookup, journal.record, serialize);
  let historyUnavailable = false;
  const prepare = Effect.fn("Programs.prepare")(function* () {
    const result = yield* sample();
    const now = yield* Clock.currentTimeMillis;
    if (result.coverage !== "ready") {
      if ((yield* SubscriptionRef.get(live)).coverage !== result.coverage) {
        if (result.coverage === "failed")
          yield* Effect.logWarning("Program sampling failed", result.cause);
        yield* SubscriptionRef.set(live, empty(result.coverage, now));
      }
      return;
    }
    const state = yield* Effect.result(
      Effect.andThen(journal.flush, Effect.andThen(journal.restore(result, now), read)),
    );
    if (state._tag === "Failure") {
      if (!historyUnavailable) yield* Effect.logError("Program history unavailable", state.failure);
      historyUnavailable = true;
      idle.clear();
      episodes.clear();
      const projects = yield* source.projectUse(result.programs);
      yield* SubscriptionRef.set(live, {
        ...empty("ready", now),
        unreadSessions: result.unread?.size ?? 0,
        projects: projectTotals(projects, result, result.programs),
        programs: result.programs.map(({ sessionId: _, ...p }) => ({
          ...p,
          state: p.owner.kind === "command" ? ("unknown" as const) : ("protected" as const),
          since: null,
          keep: null,
        })),
      });
      return;
    }
    historyUnavailable = false;
    const records = state.success;
    const batch = journal.prepare(result, now);
    const { seen, next, changes } = batch;
    const { restored, observed } = journal;
    const facts = sampling.round();
    for (const id of episodes.keys()) if (!seen.has(id)) episodes.delete(id);
    const programs: P.Program[] = [];
    const threads = new Set<ThreadId>();
    let due: { p: Observation; f: ProgramFacts; after: number } | undefined;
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
            if (restored || state === "closing-soon") episodes.set(id, { state, since: iso(now) });
          }
        } else episodes.delete(id);
        const at = closesAt(f, now);
        const after = records.retries.get(id)?.after ?? 0;
        if (
          at !== null &&
          at <= now &&
          after <= now &&
          !releasing.has(p.sessionId) &&
          (!due || after < due.after)
        )
          due = { p, f, after };
      }
      programs.push({ ...wire, state, since: episodes.get(id)?.since ?? null, keep: f.keep });
    }
    return { due, batch, result, programs, threads, now, records };
  }, bounded);
  const refresh = Effect.fn("Programs.refresh")(
    function* () {
      const round = yield* prepare();
      if (!round) return;
      const { due, batch, result, programs, threads, now, records } = round;
      const { seen } = batch;
      if (due) {
        const outcome = yield* perform(t3, due.p, "Agreed keep expired", undefined, batch, due.f);
        if (finished(outcome)) seen.delete(key(due.p.id));
      } else yield* batch.commit;
      yield* bounded(
        Effect.gen(function* () {
          for (const id of idle.keys()) if (!threads.has(id)) idle.delete(id);
          const requests: P.ProgramRequest[] = [];
          for (const r of records.requests.values()) {
            if (
              !(Date.parse(r.expiresAt) > now) ||
              (!seen.has(key(r.program)) && !result.unread?.size)
            )
              yield* store.forgetRequest(r.id);
            else requests.push(r);
          }
          const surviving = result.programs.filter((p) => seen.has(key(p.id)));
          const projects = yield* source.projectUse(surviving);
          yield* SubscriptionRef.set(live, {
            coverage: "ready",
            unreadSessions: result.unread?.size ?? 0,
            sampledAt: iso(now),
            programs: programs.filter((p) => seen.has(key(p.id))),
            requests,
            projects: projectTotals(projects, result, surviving),
          });
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        if ((yield* SubscriptionRef.get(live)).coverage !== "failed")
          yield* Effect.logWarning("Program refresh failed", cause);
        idle.clear();
        episodes.clear();
        yield* SubscriptionRef.set(live, empty("failed", yield* Clock.currentTimeMillis));
      }),
    ),
    locked,
  );

  const bind = (actor: Caller | null, launch?: Parameters<Dependencies["investigate"]>[1]) => {
    const { keep, close, decide } = agentActions(actor);
    const { start, explain } = investigation(actor, launch);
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
  const identify = Effect.fn("Programs.identify")(function* (peer: CliPeer | null) {
    return peer && source.caller
      ? yield* locked(bounded(source.caller(peer))).pipe(
          Effect.orElseSucceed(() => ({ kind: "unknown", why: "sessions" }) as const),
        )
      : ({ kind: "unknown", why: "client" } as const);
  });
  const manageAs = Effect.fn("Programs.manageAs")(function* (
    actor: P.ProgramCliReply["actor"],
    input: P.ProgramCliInput,
  ): Effect.fn.Return<P.ProgramCliReply> {
    if (actor.kind === "unknown") return { actor, result: { kind: "read-only" } };
    const commands = bind(actor);
    const run = Effect.gen(function* (): Effect.gen.Return<
      P.ProgramCliReply["result"],
      P.ProgramError
    > {
      if (input.kind === "keep") {
        if (actor.kind === "user" && input.afterwards === "close") return { kind: "page-only" };
        return { kind: "kept", keep: yield* commands.keep(input) };
      }
      if (actor.kind === "agent" && !input.reason) return { kind: "reason-required" };
      if (actor.kind === "user" && !input.yes) {
        const confirmation = yield* serialize(
          Effect.gen(function* () {
            const p = yield* sampling.lookup(input.program);
            if (!p || p.owner.kind !== "command") return;
            const facts = yield* sampling.facts(p, yield* read);
            const now = yield* Clock.currentTimeMillis;
            const { sessionId: _, ...wire } = p;
            const program = {
              ...wire,
              keep: facts.keep,
              state: programState(facts, now),
              since: null,
            };
            if (
              P.needsCloseConfirmation(program, !!facts.keep && Date.parse(facts.keep.until) > now)
            )
              return program;
          }),
        );
        if (confirmation) return { kind: "confirm", program: confirmation };
      }
      return yield* commands.close(input);
    });
    return {
      actor,
      result: yield* run.pipe(
        Effect.catch(({ code }) => Effect.succeed({ kind: "error", code } as const)),
      ),
    };
  });
  return {
    switchFactory: (
      _actor: Caller | null,
      _enabled: boolean,
    ): Effect.Effect<void, P.ProgramError> => Effect.fail(failure("not-allowed")),
    progress: (read: () => Stream.Stream<ProgressSnapshot>) => read(),
    threadTitle: (id: ThreadId): Effect.Effect<string | undefined> => names.threadTitle(id),
    withTitles: <A extends P.ProgramSnapshot | P.ProgramLogResult>(value: A) =>
      names.titles(value).pipe(Effect.map((titles) => ({ ...value, ...titles }))),
    identify,
    manageAs,
    manage: (peer: CliPeer | null, input: P.ProgramCliInput) =>
      Effect.flatMap(identify(peer), (actor) => manageAs(actor, input)),
    bind,
    guardIdle,
    refresh,
    log: store.log,
    snapshot: SubscriptionRef.get(live),
    subscribe: Stream.unwrap(
      Effect.map(source.watchDisk ?? Effect.succeed(Effect.void), (update) =>
        SubscriptionRef.changes(live).pipe(Stream.tap(() => update)),
      ),
    ),
  };
});

export class ProgramService extends Context.Service<
  ProgramService,
  Effect.Success<ReturnType<typeof make>>
>()("t3/fork/programs/ProgramService") {}

const open = Effect.gen(function* () {
  const store = yield* Store.make;
  yield* store.read;
  yield* enableHooks;
  return yield* make(
    {
      source: yield* Source.make,
      store,
      investigate: yield* Investigation.make,
      thread: threadReader(yield* Projection.ProjectionStoreV2),
    },
    yield* makeTitles,
  );
}).pipe(Effect.provide(Layer.merge(Projects.layer, Projection.layer)));

export const layer = Layer.effect(
  ProgramService,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* supervise(
      config.stateDir,
      Effect.suspend(() =>
        open.pipe(Effect.provideService(Layer.CurrentMemoMap, Layer.makeMemoMapUnsafe())),
      ),
    );
  }),
);
