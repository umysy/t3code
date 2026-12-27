import type { ProgramActor, ProgramKeep, ProgramOwner, ProgramState } from "@t3tools/contracts/programs";

import type { PressureLevel } from "../memoryPressure/pressure.ts";

const MINUTE = 60_000;

/**
 * How long a program whose time is over stays, so that its thread can take it up again. Pressure
 * makes this shorter. It never decides which programs may be closed.
 */
const GRACE_MS: Record<PressureLevel, number> = {
  ok: 10 * MINUTE,
  tight: 3 * MINUTE,
  critical: MINUTE,
};

export interface ProgramFacts {
  readonly owner: ProgramOwner;
  /** `unknown` when a run, a subagent or background work could not be read. */
  readonly thread: "busy" | "idle" | "unknown";
  /** Since when the thread is idle without a gap in what T3 saw. */
  readonly idleSince: number | null;
  readonly keep: ProgramKeep | null;
}

export function programState(facts: ProgramFacts, now: number): ProgramState {
  if (facts.owner.kind !== "command") return "protected";
  if (facts.thread === "busy") return "in-use";
  if (facts.keep !== null && Date.parse(facts.keep.until) > now) return "kept";
  if (facts.thread === "unknown" || facts.idleSince === null) return "unknown";
  return facts.keep?.afterwards === "close" ? "closing-soon" : "left-open";
}

/** When T3 closes it by itself, or null for never. Being quiet is no reason: a server waits. */
export function closesAt(facts: ProgramFacts, pressure: PressureLevel, now: number): number | null {
  if (programState(facts, now) !== "closing-soon") return null;
  return Math.max(Date.parse(facts.keep!.until), facts.idleSince!) + GRACE_MS[pressure];
}

export type CloseDecision =
  | "close"
  | "ask"
  | { readonly refused: "protected" | "kept-by-user" | "in-use" | "unknown" };

/** Every close goes through here, and again right before the program is ended. */
export function decideClose(
  actor: ProgramActor,
  facts: ProgramFacts,
  pressure: PressureLevel,
  now: number,
): CloseDecision {
  const { owner, keep } = facts;
  if (owner.kind !== "command") return { refused: "protected" };
  if (actor.kind === "user") return "close";
  const state = programState(facts, now);
  if (state === "kept" && keep?.by === "user") return { refused: "kept-by-user" };
  if (actor.kind === "agent") return actor.threadId === owner.threadId ? "close" : "ask";
  const at = closesAt(facts, pressure, now);
  if (at !== null && at <= now) return "close";
  return { refused: state === "unknown" ? "unknown" : "in-use" };
}
