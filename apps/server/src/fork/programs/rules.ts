import type {
  ProgramActor,
  ProgramAction,
  ProgramCloseResult,
  ProgramKeep,
  ProgramOwner,
  ProgramRequest,
  ProgramState,
} from "@t3tools/contracts/programs";

/** How long a program whose time is over stays, so that its thread can take it up again. */
export const GRACE_MS = 10 * 60_000;
/** A command that runs this long gets a log entry. */
export const LASTING_MS = 60_000;

export interface ProgramFacts {
  readonly owner: ProgramOwner;
  /**
   * Whether the thread works. That the program itself still runs is not work, or it would hold
   * itself open. `unknown` when a run, a subagent or background work could not be read.
   */
  readonly thread: "busy" | "idle" | "unknown";
  /** Since when the thread is idle without a gap in what T3 saw. */
  readonly idleSince: number | null;
  readonly keep: ProgramKeep | null;
  /** From before a close begins until its result is known. */
  readonly closing: boolean;
}

const keepHolds = (keep: ProgramKeep | null, now: number): keep is ProgramKeep =>
  keep !== null && Date.parse(keep.until) > now;

const keptByUser = (facts: ProgramFacts, now: number) =>
  keepHolds(facts.keep, now) && facts.keep.by === "user";

/**
 * Only the user can agree that a program ends after its time. Its thread cannot know who else uses
 * it, and nothing that can be measured proves that nobody does.
 */
const closeAgreed = ({ keep }: ProgramFacts) => keep?.by === "user" && keep.afterwards === "close";

export function programState(facts: ProgramFacts, now: number): ProgramState {
  if (facts.owner.kind !== "command") return "protected";
  if (facts.thread === "busy") return "in-use";
  if (keepHolds(facts.keep, now)) return "kept";
  if (facts.thread === "unknown" || facts.idleSince === null) return "unknown";
  return closeAgreed(facts) ? "closing-soon" : "left-open";
}

/** When T3 closes it by itself, or null for never. Being quiet is no reason: a server waits. */
export function closesAt(facts: ProgramFacts, now: number): number | null {
  if (programState(facts, now) !== "closing-soon") return null;
  return Math.max(Date.parse(facts.keep!.until), facts.idleSince!) + GRACE_MS;
}

export type CloseDecision =
  | "close"
  | "ask"
  | { readonly refused: "protected" | "kept-by-user" | "in-use" | "unknown" };

/** Every close goes through here, and again right before the program is ended. */
export function decideClose(actor: ProgramActor, facts: ProgramFacts, now: number): CloseDecision {
  if (facts.owner.kind !== "command") return { refused: "protected" };
  if (actor.kind === "user") return "close";
  if (actor.kind === "agent" && actor.remote) return "ask";
  if (keptByUser(facts, now)) return { refused: "kept-by-user" };
  if (facts.thread === "unknown") return { refused: "unknown" };
  // An agent ends its own programs mostly while it works.
  if (actor.kind === "agent") return actor.threadId === facts.owner.threadId ? "close" : "ask";
  const at = closesAt(facts, now);
  return at !== null && at <= now ? "close" : { refused: "in-use" };
}

export function requestedBy(
  request: ProgramRequest,
  agent: Extract<ProgramActor, { kind: "agent" }>,
) {
  return request.requestedBy === agent.threadId && request.remote?.link === agent.remote?.link;
}

/** The program's own thread speaks first, a linked agent only where nobody spoke, the user over all. */
export function mayKeep(actor: ProgramActor, facts: ProgramFacts, now: number): boolean {
  if (facts.owner.kind !== "command" || actor.kind === "t3") return false;
  if (actor.kind === "user") return true;
  if (keptByUser(facts, now)) return false;
  if (!actor.remote) return actor.threadId === facts.owner.threadId;
  if (!keepHolds(facts.keep, now)) return true;
  const { remote } = facts.keep;
  return remote?.link === actor.remote.link && remote.threadId === actor.threadId;
}

/**
 * Whether ending the session would break a promise or cut into a close, because it ends the program
 * too. This holds the session's process and is not work of the thread. A program that is due stays
 * covered until it is closed, so the session cannot end it first and leave it out of the log.
 */
export function holdsSession(facts: ProgramFacts, now: number): boolean {
  if (facts.owner.kind !== "command") return false;
  return facts.closing || keepHolds(facts.keep, now) || programState(facts, now) === "closing-soon";
}

export const finished = (result: ProgramCloseResult) =>
  result.kind === "closed" || result.kind === "already-ended";
export const ended = (action: ProgramAction) =>
  action.kind === "ended" || (action.kind === "close" && finished(action.result));
const retryDelays = [30_000, 120_000] as const;
export const stoppedReason = "Automatic close stopped after three attempts. Please close manually.";
export const exhausted = (attempts: number) => attempts > retryDelays.length;
export function nextRetry(previous: number, now: number) {
  return { attempts: previous + 1, after: now + (retryDelays[previous] ?? 0) };
}
