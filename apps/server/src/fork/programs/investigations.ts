import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type * as P from "@t3tools/contracts/programs";
import { key, type Dependencies } from "./ports.ts";
import { details, failure, type Caller } from "./operations.ts";
import * as Deferred from "effect/Deferred";
import type { Sampling } from "./sampling.ts";
import type { History } from "./history.ts";
export function investigations(
  { investigate, store }: Dependencies,
  read: Dependencies["store"]["read"],
  lookup: Sampling["lookup"],
  record: History["record"],
  serialize: typeof import("./operations.ts").bounded,
) {
  const launches = new Map<string, Deferred.Deferred<P.ProgramInvestigateResult, P.ProgramError>>();
  return (actor: Caller | null, launch?: Parameters<Dependencies["investigate"]>[1]) => {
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
              Effect.tapCause((cause) => Effect.logWarning("Investigation failed", cause)),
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
      if (actor?.kind !== "agent" || actor.remote) return yield* failure("not-allowed");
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
    return { start, explain };
  };
}
