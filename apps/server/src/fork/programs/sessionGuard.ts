import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type * as P from "@t3tools/contracts/programs";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { key, type Dependencies, type Observation, type Records } from "./ports.ts";
import { bounded } from "./operations.ts";
import { holdsSession, GRACE_MS } from "./rules.ts";
import type { Sampling } from "./sampling.ts";
import type * as Semaphore from "effect/Semaphore";
export function sessionGuard(
  sampling: Sampling,
  read: Dependencies["store"]["read"],
  promises: () => Records["keeps"],
  locked: ReturnType<Semaphore.Semaphore["withPermits"]>,
) {
  const { sample, releasing, closing, facts } = sampling;
  const promised = (keep: P.ProgramKeep | undefined, now: number) =>
    !!keep &&
    Date.parse(keep.until) + (keep.by === "user" && keep.afterwards === "close" ? GRACE_MS : 0) >
      now;
  const guardIdle = <A, E, R>(
    sessionId: string,
    threadId: ThreadId | undefined,
    release: Effect.Effect<A, E, R>,
    reserve: (check: Effect.Effect<boolean>) => Effect.Effect<boolean> = (check) => check,
  ) =>
    Effect.acquireUseRelease(
      reserve(
        locked(
          Effect.gen(function* () {
            if (releasing.has(sessionId)) return false;
            const relevant = (p: Observation) =>
              p.sessionId === sessionId &&
              (!threadId || p.owner.kind !== "command" || p.owner.threadId === threadId);
            const fallback = Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              return sampling.lastSeen.some(
                (p) =>
                  relevant(p) &&
                  (closing.has(key(p.id)) || promised(promises().get(key(p.id)), now)),
              );
            });
            const held = yield* Effect.gen(function* () {
              const result = yield* sample();
              if (result.coverage === "unsupported") return false;
              const rows = (
                result.coverage === "ready" ? result.programs : sampling.lastSeen
              ).filter(relevant);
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
      ).pipe(Effect.catchDefect(() => Effect.succeed(true))),
      (reserved): Effect.Effect<A | "retry", E, R> =>
        reserved ? release : Effect.succeed("retry" as const),
      (reserved) =>
        Effect.sync(() => {
          if (reserved) releasing.delete(sessionId);
        }),
    );
  return guardIdle;
}
