import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ResourceTelemetryProcessIdentity } from "./resourceTelemetry.ts";

/**
 * What agents left running, and everything that may be done about it. The factory page and the
 * agents' tools call the same operations, so both can do the same and both are in the same log.
 */

/** A pid with its start time, because Windows gives a pid of an ended program to another one. */
export const ProgramId = ResourceTelemetryProcessIdentity;
export type ProgramId = typeof ProgramId.Type;

const Purpose = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

export const ProgramOwner = Schema.Union([
  /** T3 started it, so it is known whose it is. */
  Schema.Struct({
    kind: Schema.Literal("thread"),
    threadId: ThreadId,
    projectId: ProjectId,
    agent: TrimmedNonEmptyString,
  }),
  /** Guessed from the folder it runs in. Shown, and never closed from here. */
  Schema.Struct({ kind: Schema.Literal("folder"), projectId: ProjectId }),
]);
export type ProgramOwner = typeof ProgramOwner.Type;

export const ProgramKeep = Schema.Struct({ purpose: Purpose, until: IsoDateTime });
export type ProgramKeep = typeof ProgramKeep.Type;

export const ProgramState = Schema.Literals([
  /** Its thread is working, or waits for work that still runs. */
  "in-use",
  "kept",
  /** Its thread stopped, and nothing says that it should stay. */
  "left-open",
  /** Somebody else's: only shown. */
  "foreign",
]);
export type ProgramState = typeof ProgramState.Type;

export const Program = Schema.Struct({
  id: ProgramId,
  /** The agent itself, or a command it started, each with its children. */
  part: Schema.Literals(["agent", "command"]),
  owner: ProgramOwner,
  state: ProgramState,
  /** Program names only: command lines can carry secrets. */
  names: Schema.Array(TrimmedNonEmptyString),
  processes: NonNegativeInt,
  /** Share of the whole computer. Null while it is unknown, which is not the same as zero. */
  cpuPercent: Schema.NullOr(Schema.Number),
  memoryBytes: Schema.NullOr(NonNegativeInt),
  startedAt: IsoDateTime,
  keep: Schema.NullOr(ProgramKeep),
});
export type Program = typeof Program.Type;

/** Who did it, set by the server from the connection or the tool call, never by the caller. */
export const ProgramActor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("agent"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("t3") }),
]);
export type ProgramActor = typeof ProgramActor.Type;

export const ProgramAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("started") }),
  Schema.Struct({ kind: Schema.Literal("left-open") }),
  Schema.Struct({ kind: Schema.Literal("reminded") }),
  Schema.Struct({ kind: Schema.Literal("kept"), keep: ProgramKeep }),
  /** An agent asks the user to close a program of another thread. */
  Schema.Struct({ kind: Schema.Literal("close-asked"), reason: Purpose }),
  Schema.Struct({
    kind: Schema.Literal("closed"),
    reason: Purpose,
    freedBytes: Schema.NullOr(NonNegativeInt),
  }),
  Schema.Struct({ kind: Schema.Literal("close-failed"), reason: Purpose }),
  /** It ended without being closed from here. */
  Schema.Struct({ kind: Schema.Literal("ended") }),
  Schema.Struct({ kind: Schema.Literal("investigated"), investigation: ThreadId }),
  /** What an investigation found: the only text here that an agent writes about the cause. */
  Schema.Struct({
    kind: Schema.Literal("explained"),
    cause: Schema.String.check(Schema.isMaxLength(1_000)),
    fix: Schema.String.check(Schema.isMaxLength(1_000)),
  }),
]);
export type ProgramAction = typeof ProgramAction.Type;

export const ProgramLogEntry = Schema.Struct({
  seq: NonNegativeInt,
  at: IsoDateTime,
  program: ProgramId,
  names: Schema.Array(TrimmedNonEmptyString),
  owner: ProgramOwner,
  actor: ProgramActor,
  action: ProgramAction,
  /** At that moment. */
  memoryBytes: Schema.NullOr(NonNegativeInt),
});
export type ProgramLogEntry = typeof ProgramLogEntry.Type;

export const ProgramListResult = Schema.Struct({
  readAt: IsoDateTime,
  programs: Schema.Array(Program),
});
export type ProgramListResult = typeof ProgramListResult.Type;

export const ProgramLogInput = Schema.Struct({
  program: Schema.optionalKey(ProgramId),
  projectId: Schema.optionalKey(ProjectId),
  before: Schema.optionalKey(NonNegativeInt),
});
export type ProgramLogInput = typeof ProgramLogInput.Type;

export const ProgramLogResult = Schema.Struct({ entries: Schema.Array(ProgramLogEntry) });
export type ProgramLogResult = typeof ProgramLogResult.Type;

export const ProgramKeepInput = Schema.Struct({ program: ProgramId, keep: ProgramKeep });
export type ProgramKeepInput = typeof ProgramKeepInput.Type;

export const ProgramCloseInput = Schema.Struct({ program: ProgramId, reason: Purpose });
export type ProgramCloseInput = typeof ProgramCloseInput.Type;

export const ProgramCloseResult = Schema.Literals([
  "closed",
  "already-ended",
  /** The user has been asked. */
  "asked",
  "not-ours",
  "failed",
]);
export type ProgramCloseResult = typeof ProgramCloseResult.Type;

export const ProgramInvestigateInput = Schema.Struct({ program: ProgramId });
export type ProgramInvestigateInput = typeof ProgramInvestigateInput.Type;

export const ProgramExplainInput = Schema.Struct({
  program: ProgramId,
  cause: Schema.String.check(Schema.isMaxLength(1_000)),
  fix: Schema.String.check(Schema.isMaxLength(1_000)),
});
export type ProgramExplainInput = typeof ProgramExplainInput.Type;
