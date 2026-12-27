import type { ProgramActor, ProgramKeep, ProgramOwner, ProgramState } from "@t3tools/contracts/programs";

import type { PressureLevel } from "../memoryPressure/pressure.ts";

const MINUTE = 60_000;

/** How long a program must be quiet after the reminder. The less memory is left, the shorter. */
const QUIET_MS: Record<PressureLevel, number> = {
  ok: 30 * MINUTE,
  tight: 5 * MINUTE,
  critical: MINUTE,
};

export interface ProgramFacts {
  readonly owner: ProgramOwner;
  /** The thread has a turn, a subagent, a queued message or background work it waits for. */
  readonly threadBusy: boolean;
  readonly keep: ProgramKeep | null;
}

export function programState(facts: ProgramFacts, now: number): ProgramState {
  if (facts.owner.kind === "folder") return "foreign";
  if (facts.threadBusy) return "in-use";
  if (facts.keep !== null && Date.parse(facts.keep.until) > now) return "kept";
  return "left-open";
}

export interface LeftOpenFacts extends ProgramFacts {
  readonly remindedAt: number | null;
  /** The last time it used the CPU or had a connection. Null when that cannot be told. */
  readonly lastActiveAt: number | null;
}

/** What T3 does by itself. Anything it cannot tell for sure waits for the user. */
export function nextStep(
  facts: LeftOpenFacts,
  pressure: PressureLevel,
  now: number,
): "nothing" | "remind" | "close" {
  if (programState(facts, now) !== "left-open") return "nothing";
  if (facts.remindedAt === null) return "remind";
  if (facts.lastActiveAt === null) return "nothing";
  const quietSince = Math.max(facts.remindedAt, facts.lastActiveAt);
  return now - quietSince >= QUIET_MS[pressure] ? "close" : "nothing";
}

/** Whether a request to close is carried out, put to the user, or refused. */
export function closeRight(actor: ProgramActor, owner: ProgramOwner): "close" | "ask" | "refuse" {
  if (owner.kind === "folder") return "refuse";
  if (actor.kind === "agent" && actor.threadId !== owner.threadId) return "ask";
  return "close";
}
