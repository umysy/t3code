import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

interface Ticket {
  readonly turn: Deferred.Deferred<void>;
  hasTurn: boolean;
}

/**
 * Like a semaphore, but the effect that asked last goes first. For images that is the one the
 * reader looks at: a conversation opens at its end, and a scroll mounts the rows it reaches.
 */
export function makeNewestFirst(limit: number) {
  const waiting: Array<Ticket> = [];
  let running = 0;
  const giveTurns = () => {
    while (running < limit) {
      const next = waiting.pop();
      if (next === undefined) return;
      running += 1;
      next.hasTurn = true;
      Deferred.doneUnsafe(next.turn, Effect.void);
    }
  };
  return {
    withPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const ticket: Ticket = { turn: Deferred.makeUnsafe(), hasTurn: false };
          waiting.push(ticket);
          return ticket;
        }),
        (ticket) =>
          // The others that ask at the same moment join the queue before anyone gets a turn.
          Effect.yieldNow.pipe(
            Effect.andThen(Effect.sync(giveTurns)),
            Effect.andThen(Deferred.await(ticket.turn)),
            Effect.andThen(effect),
          ),
        (ticket) =>
          Effect.sync(() => {
            if (ticket.hasTurn) running -= 1;
            else waiting.splice(waiting.indexOf(ticket), 1);
            giveTurns();
          }),
      ),
  };
}
