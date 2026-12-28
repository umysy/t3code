import * as P from "@t3tools/contracts/programs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { Observation } from "./ports.ts";
export const t3 = { kind: "t3" } as const;
export const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
// Native and database causes stay local. They are not fields of the transport schema.
export function withCause(error: P.ProgramError, cause: unknown) {
  return Object.defineProperty(error, "cause", {
    value: cause,
    enumerable: false,
    configurable: true,
  });
}
export const failure = (code: P.ProgramError["code"]) =>
  new P.ProgramError({ code, message: "Program operation unavailable." });
export const details = (p: Observation, actor: P.ProgramActor, now: number) => ({
  program: p.id,
  names: p.names,
  owner: p.owner,
  actor,
  at: iso(now),
  memoryBytes: p.memoryBytes,
});
export type Caller = Exclude<P.ProgramActor, { kind: "t3" }>;
export const bounded = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  work.pipe(
    Effect.interruptible,
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(failure("failed")) }),
  );
