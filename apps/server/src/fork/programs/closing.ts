import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as P from "@t3tools/contracts/programs";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { key, type Dependencies, type Observation } from "./ports.ts";
import { details, failure, iso, bounded } from "./operations.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  decideClose,
  programState,
  requestedBy,
  finished,
  nextRetry,
  exhausted,
  stoppedReason,
  type ProgramFacts,
} from "./rules.ts";
import type { History, Batch } from "./history.ts";
import type { Sampling } from "./sampling.ts";
export const requestKey = (
  id: P.ProgramId,
  thread: ThreadId,
  remote?: P.ProgramRequest["remote"],
) => (remote ? JSON.stringify([key(id), remote.environmentId, thread]) : key(id) + ":" + thread);
export function closing(
  store: Dependencies["store"],
  source: Dependencies["source"],
  read: Dependencies["store"]["read"],
  sampling: Sampling,
  record: History["record"],
) {
  const { lookup, facts, closing } = sampling;
  const perform = Effect.fn("Programs.close")(function* (
    actor: P.ProgramActor,
    p: Observation,
    reason: string,
    {
      request,
      batch,
      initial,
      challenge,
    }: {
      request?: P.ProgramRequest;
      batch?: Batch;
      initial?: ProgramFacts;
      challenge?: { program?: P.Program } | undefined;
    } = {},
  ): Effect.fn.Return<P.ProgramCloseResult, P.ProgramError> {
    const records = yield* bounded(read);
    const current = initial ?? (yield* bounded(facts(p, records)));
    const now = yield* Clock.currentTimeMillis;
    const decision = decideClose(actor, current, now);
    function needsConfirmation(
      { sessionId: _, ...wire }: Observation,
      facts: ProgramFacts,
      at: number,
    ) {
      if (!challenge) return false;
      const program = { ...wire, keep: facts.keep, state: programState(facts, at), since: null };
      if (!P.needsCloseConfirmation(program, !!facts.keep && Date.parse(facts.keep.until) > at))
        return false;
      challenge.program = program;
      return true;
    }
    let result: P.ProgramCloseResult;
    let asked: P.ProgramRequest | undefined;

    if (typeof decision === "object") result = { kind: "refused", why: decision.refused };
    else if (decision === "ask" && actor.kind === "agent") {
      const existing = [...records.requests.values()].find(
        (r) =>
          key(r.program) === key(p.id) && requestedBy(r, actor) && Date.parse(r.expiresAt) > now,
      );
      if (existing) return { kind: "asked", request: existing.id };
      if ((records.declined.get(requestKey(p.id, actor.threadId, actor.remote)) ?? 0) > now)
        return yield* failure("request-declined");
      asked = {
        id: SecureRandom.uuidV4Unsafe(),
        program: p.id,
        names: p.names,
        requestedBy: actor.threadId,
        ...(actor.remote ? { remote: actor.remote } : {}),
        reason,
        at: iso(now),
        expiresAt: iso(now + 60 * 60000),
      };
      result = { kind: "asked", request: asked.id };
    } else if (decision === "close") {
      if (needsConfirmation(p, current, now)) return { kind: "refused", why: "in-use" };
      const id = key(p.id);
      return yield* Effect.uninterruptible(
        Effect.gen(function* (): Effect.gen.Return<P.ProgramCloseResult, P.ProgramError> {
          closing.add(id);
          const intent = yield* bounded(store.begin(details(p, actor, now), reason));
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
            if (needsConfirmation(latest, updated, at)) {
              refusal = { kind: "refused", why: "in-use" };
              return false;
            }
            authorized = true;
            return true;
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.as(Effect.logWarning("Close revalidation failed", cause), false),
            ),
          );
          const ended = yield* source.end(p.id, revalidate, actor.kind).pipe(
            Effect.interruptible,
            Effect.timeout("15 seconds"),
            Effect.catchCause((cause) =>
              Effect.as(Effect.logWarning("Program close failed", cause), {
                kind: "incomplete" as const,
                left: null,
              }),
            ),
          );
          result =
            refusal ??
            (!authorized && ended.kind === "closed" ? { kind: "incomplete", left: null } : ended);
          const at = yield* Clock.currentTimeMillis;
          const retry = nextRetry(records.retries.get(id)?.attempts ?? 0, at);
          const automatic = actor.kind === "t3" && result.kind === "incomplete";
          const message = automatic && exhausted(retry.attempts) ? stoppedReason : reason;
          yield* record(
            p,
            {
              entry: {
                ...details(p, actor, at),
                action: { kind: "close", reason: message, result },
              },
              intent,
              ...(automatic ? { retry } : {}),
              ...(request ? { removeRequest: request.id } : {}),
            },
            batch,
          );
          if (finished(result)) {
            batch?.next.delete(id);
            sampling.forget(id);
          }
          if (batch) yield* batch.commit;
          return result;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              closing.delete(id);
            }),
          ),
        ),
      );
    } else return yield* failure("not-allowed");
    yield* bounded(
      record(
        p,
        {
          entry: { ...details(p, actor, now), action: { kind: "close", reason, result } },
          ...(asked ? { request: asked } : {}),
          ...(request ? { removeRequest: request.id } : {}),
        },
        batch,
      ),
    );
    if (batch) yield* batch.commit;
    return result;
  });
  return perform;
}
