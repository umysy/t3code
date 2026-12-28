import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type * as P from "@t3tools/contracts/programs";
import {
  key,
  type Dependencies,
  type Observation,
  type Change,
  type Entry,
  type Sample,
} from "./ports.ts";
import { details, iso, t3, bounded } from "./operations.ts";
import { ended } from "./rules.ts";

export const reconcile = Effect.fn("ProgramStore.restore")(function* (
  store: Dependencies["store"],
  sample: Extract<Sample, { coverage: "ready" }>,
  at: string,
  previous: Map<string, Observation>,
) {
  const live = new Map(sample.programs.map((p) => [key(p.id), p]));
  const ended: Change[] = [];
  const entries = yield* store.previous;
  for (const entry of entries) {
    const id = key(entry.program);
    const current = live.get(id);
    if (current) previous.set(id, current);
    else if (!sample.unread?.size)
      ended.push({
        entry: { ...entry, at, actor: { kind: "t3" }, action: { kind: "ended" } },
      });
  }
  if (ended.length) yield* store.write(...ended);
  return entries;
});

export interface Batch {
  changes: Change[];
  next: Map<string, Observation>;
  commit: Effect.Effect<void, P.ProgramError>;
}
export function history(store: Dependencies["store"], started: number) {
  // Keep the exact transaction and its matching in-memory transition until both succeed.
  let deferred: Effect.Effect<void, P.ProgramError> | undefined;
  const flush = Effect.suspend(() => deferred ?? Effect.void);
  function commit(changes: Change[], publish: () => void) {
    return Effect.uninterruptible(
      Effect.suspend(() => {
        const write = Effect.andThen(
          bounded(Effect.suspend(() => store.write(...changes))),
          Effect.sync(() => {
            publish();
            deferred = undefined;
          }),
        );
        if (changes.some((change) => change.intent)) deferred = write;
        return write;
      }),
    );
  }
  const previous = new Map<string, Observation>();
  const restoreBy = started + 60_000;
  let restored = false;
  const pending = new Map<string, { entry: Entry; sessions: Set<string> }>();
  const restore = Effect.fn("Programs.restore")(function* (
    result: Extract<Sample, { coverage: "ready" }>,
    now: number,
  ) {
    if (restored || (result.unread?.size && now < restoreBy)) return;

    previous.clear();
    const entries = yield* reconcile(store, result, iso(now), previous);
    if (result.unread?.size) {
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
    }
    restored = true;
  });
  const observed = (p: Observation, now: number): Change => ({
    entry: { ...details(p, t3, now), action: { kind: "observed" } },
  });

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
      const survived =
        pending.has(id) ||
        (!restored &&
          !change?.intent &&
          (yield* store.previous).some((e) => key(e.program) === id));
      if (!survived) changes.push(observed(p, yield* Clock.currentTimeMillis));
    }
    if (change) changes.push(change);
    if (batch) batch.changes.push(...changes);
    else {
      if (changes.length)
        yield* commit(changes, () => {
          pending.delete(id);
          if (change && ended(change.entry.action)) previous.delete(id);
          else if (p.owner.kind === "command" && change?.entry.action.kind !== "explained")
            previous.set(id, p);
        });
      return;
    }
    if (p.owner.kind === "command" && change?.entry.action.kind !== "explained") active.set(id, p);
  });
  function prepare(result: Extract<Sample, { coverage: "ready" }>, now: number) {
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
    return {
      seen,
      changes,
      next,
      commit: Effect.suspend(() =>
        changes.length
          ? commit(changes, () => {
              for (const id of settled) pending.delete(id);
              previous.clear();
              for (const [id, p] of next) previous.set(id, p);
            })
          : Effect.void,
      ),
    };
  }
  return {
    flush,
    previous,
    record,
    observed,
    prepare,
    restore,
    get restored() {
      return restored;
    },
  };
}
export type History = ReturnType<typeof history>;
