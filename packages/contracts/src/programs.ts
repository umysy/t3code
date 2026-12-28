import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ResourceTelemetryProcessIdentity } from "./resourceTelemetry.ts";

/**
 * What agents left running on one computer, and everything that may be done about it. The factory
 * page and the agents' tools call the same operations, so both are held to the same rules and both
 * are in the same log. Every id means something on its own environment only.
 */

/** A pid with its start time, because Windows gives the pid of an ended program to another one. */
export const ProgramId = ResourceTelemetryProcessIdentity;
export type ProgramId = typeof ProgramId.Type;

const Purpose = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const Finding = Schema.String.check(Schema.isMaxLength(1_000));

export const ProgramOwner = Schema.Union([
  /** A command that one thread's agent certainly started. The only kind that can be closed. */
  Schema.Struct({
    kind: Schema.Literal("command"),
    threadId: ThreadId,
    projectId: ProjectId,
    agent: TrimmedNonEmptyString,
  }),
  /** The agent itself or what it needs, such as its MCP servers. T3 ends these with the session. */
  Schema.Struct({
    kind: Schema.Literal("agent"),
    agent: TrimmedNonEmptyString,
    /** Null when several threads share it, as they do a Codex app-server. */
    threadId: Schema.NullOr(ThreadId),
    projectId: Schema.NullOr(ProjectId),
  }),
  /** Below an agent, but it cannot be told whose it is. */
  Schema.Struct({ kind: Schema.Literal("unresolved"), agent: TrimmedNonEmptyString }),
]);
export type ProgramOwner = typeof ProgramOwner.Type;

/** Optional on the existing wire shapes so older clients can skip it. */
const Remote = Schema.optionalKey(
  Schema.Struct({
    /** The link's session here. The computer reports its own environment and names, so they prove nothing. */
    link: Schema.String,
    environmentId: EnvironmentId,
    label: Schema.String,
    title: Schema.String,
  }),
);

/** What was said about how long a program is needed, and what may happen to it afterwards. */
export const ProgramKeep = Schema.Struct({
  purpose: Purpose,
  until: IsoDateTime,
  remote: Schema.optionalKey(
    Schema.Struct({ link: Schema.String, threadId: ThreadId, minutes: NonNegativeInt }),
  ),
  by: Schema.Literals(["user", "agent"]),
  /** `close` lets T3 close it by itself. From an agent it is a proposal, which the page puts to the user. */
  afterwards: Schema.Literals(["close", "ask"]),
});
export type ProgramKeep = typeof ProgramKeep.Type;

export const ProgramState = Schema.Literals([
  "in-use",
  "kept",
  /** Its time is over and T3 closes it soon. */
  "closing-soon",
  /** Its thread is idle and nothing says that it should stay: the user decides. */
  "left-open",
  /** Whether its thread is idle cannot be told. */
  "unknown",
  /** Not a command of one thread: only shown. */
  "protected",
]);
export type ProgramState = typeof ProgramState.Type;

export const Program = Schema.Struct({
  id: ProgramId,
  owner: ProgramOwner,
  state: ProgramState,
  /** Program names only: command lines can carry secrets. */
  names: Schema.Array(TrimmedNonEmptyString),
  processes: NonNegativeInt,
  /** Of the whole computer, 0 to 100. Null while unknown, which is not zero. */
  cpuPercent: Schema.NullOr(Schema.Number),
  /** Resident memory, as everywhere in this contract. */
  memoryBytes: Schema.NullOr(NonNegativeInt),
  startedAt: IsoDateTime,
  listening: Schema.NullOr(Schema.Boolean),
  keep: Schema.NullOr(ProgramKeep),
  /** Since when it is left open or about to be closed. */
  since: Schema.NullOr(IsoDateTime),
});
export type Program = typeof Program.Type;

export const ProjectUse = Schema.Struct({
  partial: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  projectId: ProjectId,
  cpuPercent: Schema.NullOr(Schema.Number),
  memoryBytes: Schema.NullOr(NonNegativeInt),
  disk: Schema.NullOr(
    Schema.Struct({
      bytes: NonNegativeInt,
      measuredAt: IsoDateTime,
      /** Still counting: at least this much. */
      partial: Schema.Boolean,
    }),
  ),
});
export type ProjectUse = typeof ProjectUse.Type;

/** An agent's wish to close a program of another thread, which waits for the user. */
export const ProgramRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  program: ProgramId,
  names: Schema.Array(TrimmedNonEmptyString),
  requestedBy: ThreadId,
  remote: Remote,
  reason: Purpose,
  at: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type ProgramRequest = typeof ProgramRequest.Type;

export const factoryOffMessage =
  "The factory is off on this computer. The user can turn it on on the Factory page.";
export const FactoryState = Schema.Struct({
  enabled: Schema.Boolean,
  since: IsoDateTime,
  by: Schema.Literals(["user", "t3"]),
  reason: Schema.Literals(["manual", "state", "startup", "sampling", "crashes"]),
});
export type FactoryState = typeof FactoryState.Type;
export const FactorySwitch = Schema.Struct({ enabled: Schema.Boolean });

export const ProgramSnapshot = Schema.Struct({
  sampledAt: IsoDateTime,
  unreadSessions: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /** `unsupported`: this server cannot tell what agents started, which is not the same as nothing. */
  coverage: Schema.Literals(["ready", "starting", "failed", "unsupported", "off"]),
  factory: Schema.optionalKey(FactoryState),
  programs: Schema.Array(Program),
  projects: Schema.Array(ProjectUse),
  requests: Schema.Array(ProgramRequest),
});
export type ProgramSnapshot = typeof ProgramSnapshot.Type;

export const ProgramComputer = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type ProgramComputer = typeof ProgramComputer.Type;
const Agent = Schema.Struct({ kind: Schema.Literal("agent"), threadId: ThreadId, remote: Remote });
/** Who did it, set by the server from the connection or the tool call, never by the caller. */
export const ProgramActor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Agent,
  Schema.Struct({ kind: Schema.Literal("t3") }),
]);
export type ProgramActor = typeof ProgramActor.Type;

export const ProgramCloseResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("closed") }),
  Schema.Struct({ kind: Schema.Literal("already-ended") }),
  /** Some of it still runs or could not be checked. */
  Schema.Struct({ kind: Schema.Literal("incomplete"), left: Schema.NullOr(NonNegativeInt) }),
  Schema.Struct({ kind: Schema.Literal("asked"), request: TrimmedNonEmptyString }),
  Schema.Struct({
    kind: Schema.Literal("refused"),
    why: Schema.Literals(["protected", "kept-by-user", "in-use", "unknown"]),
  }),
]);
export type ProgramCloseResult = typeof ProgramCloseResult.Type;

export const ProgramAction = Schema.Union([
  /** First seen. T3 looks every few seconds, so a short program may never be. */
  Schema.Struct({ kind: Schema.Literal("observed") }),
  Schema.Struct({ kind: Schema.Literal("left-open") }),
  Schema.Struct({ kind: Schema.Literal("kept"), keep: ProgramKeep }),
  Schema.Struct({
    kind: Schema.Literal("close"),
    reason: Purpose,
    result: ProgramCloseResult,
  }),
  Schema.Struct({ kind: Schema.Literal("request-declined"), request: TrimmedNonEmptyString }),
  /** It ended without being closed from here. */
  Schema.Struct({ kind: Schema.Literal("ended") }),
  Schema.Struct({
    kind: Schema.Literal("investigation"),
    /** Null when the thread could not be started. */
    threadId: Schema.NullOr(ThreadId),
  }),
  /** Only the investigating thread can write this, also after the program ended. */
  Schema.Struct({ kind: Schema.Literal("explained"), cause: Finding, fix: Finding }),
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
  /** When it was last measured before this, not what closing it gave back. */
  memoryBytes: Schema.NullOr(NonNegativeInt),
});
export type ProgramLogEntry = typeof ProgramLogEntry.Type;

export const ProgramLogInput = Schema.Struct({
  program: Schema.optionalKey(ProgramId),
  projectId: Schema.optionalKey(ProjectId),
  /** Entries older than this `seq`. */
  before: Schema.optionalKey(NonNegativeInt),
});
export type ProgramLogInput = typeof ProgramLogInput.Type;

export const ProgramLogResult = Schema.Struct({ entries: Schema.Array(ProgramLogEntry) });
export type ProgramLogResult = typeof ProgramLogResult.Type;

export const ProgramKeepDurationInput = Schema.Struct({
  program: ProgramId,
  purpose: Purpose,
  minutes: NonNegativeInt.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 60 })),
  afterwards: ProgramKeep.fields.afterwards,
});
/** Accept only the exact proposal shown, without extending its deadline. */
export const ProgramKeepInput = Schema.Union([
  ProgramKeepDurationInput,
  Schema.Struct({ program: ProgramId, agreeUntil: IsoDateTime, purpose: Purpose }),
]);
export type ProgramKeepInput = typeof ProgramKeepInput.Type;

export const ProgramCloseInput = Schema.Struct({
  confirmed: Schema.Boolean,
  program: ProgramId,
  reason: Schema.optionalKey(Purpose),
});
export type ProgramCloseInput = typeof ProgramCloseInput.Type;

export const ProgramCloseReply = Schema.Union([
  ProgramCloseResult,
  Schema.Struct({ kind: Schema.Literal("confirm"), program: Program }),
]);
export type ProgramCloseReply = typeof ProgramCloseReply.Type;

export const ProgramDecideInput = Schema.Struct({
  request: TrimmedNonEmptyString,
  approve: Schema.Boolean,
});
export type ProgramDecideInput = typeof ProgramDecideInput.Type;

export const ProgramDecideResult = Schema.Union([
  ProgramCloseResult,
  Schema.Struct({ kind: Schema.Literal("declined") }),
]);
export type ProgramDecideResult = typeof ProgramDecideResult.Type;

export const ProgramInvestigateInput = Schema.Struct({ program: ProgramId });
export type ProgramInvestigateInput = typeof ProgramInvestigateInput.Type;

export const ProgramInvestigateResult = Schema.Struct({ threadId: ThreadId });
export type ProgramInvestigateResult = typeof ProgramInvestigateResult.Type;

export const ProgramExplainInput = Schema.Struct({ cause: Finding, fix: Finding });
export type ProgramExplainInput = typeof ProgramExplainInput.Type;

export class ProgramError extends Schema.TaggedError<ProgramError>()("ProgramError", {
  code: Schema.Literals([
    "not-found",
    "unsupported",
    "not-allowed",
    "request-over",
    "request-declined",
    "not-an-investigation",
    "failed",
  ]),
  message: TrimmedNonEmptyString,
}) {}

export function needsCloseConfirmation(
  p: Pick<Program, "state" | "listening" | "keep">,
  keepActive: boolean,
) {
  return (
    p.state === "in-use" || p.state === "kept" || p.listening === true || !!(p.keep && keepActive)
  );
}

export const ProgramCliInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("close"),
    program: ProgramId,
    reason: Schema.optionalKey(Purpose),
  }),
  Schema.Struct({ kind: Schema.Literal("keep"), ...ProgramKeepDurationInput.fields }),
]);
export type ProgramCliInput = typeof ProgramCliInput.Type;
export const ProgramCliActor = Schema.Union([
  Agent,
  Schema.Struct({
    kind: Schema.Literal("unknown"),
    why: Schema.Literals(["client", "process", "sessions", "thread", "outside-job"]),
  }),
]);
export const ProgramCliReply = Schema.Struct({
  actor: ProgramCliActor,
  result: Schema.Union([
    ProgramCloseResult,
    Schema.Struct({ kind: Schema.Literal("kept"), keep: ProgramKeep }),
    Schema.Struct({ kind: Schema.Literals(["read-only", "reason-required"]) }),
    Schema.Struct({ kind: Schema.Literal("error"), code: ProgramError.fields.code }),
  ]),
});
export type ProgramCliReply = typeof ProgramCliReply.Type;

export const ProgramTitles = {
  projectNames: Schema.Record(Schema.String, Schema.String),
  threadNames: Schema.Record(Schema.String, Schema.String),
};
export const ProgramCliLog = Schema.Struct({
  ...ProgramLogInput.fields,
  pid: Schema.optionalKey(ProgramId.fields.pid),
});
export const ProgramCommand = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("snapshot") }),
  Schema.Struct({ kind: Schema.Literal("log"), input: ProgramCliLog }),
  Schema.Struct({ kind: Schema.Literal("manage"), input: ProgramCliInput }),
]);
export type ProgramCommand = typeof ProgramCommand.Type;
export const ProgramDocument = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    value: Schema.Struct({ ...ProgramSnapshot.fields, ...ProgramTitles }),
  }),
  Schema.Struct({
    kind: Schema.Literal("log"),
    value: Schema.Struct({ ...ProgramLogResult.fields, ...ProgramTitles }),
  }),
  Schema.Struct({ kind: Schema.Literal("manage"), value: ProgramCliReply }),
]);
export type ProgramDocument = typeof ProgramDocument.Type;
export const ProgramTarget = Schema.Union([
  Schema.Struct({ nameOrId: Schema.String }),
  Schema.Struct({ id: EnvironmentId }),
]);
export const ProgramComputerReply = Schema.Union([
  Schema.Struct({ computer: ProgramComputer, document: ProgramDocument }),
  Schema.Struct({ error: Schema.String, candidates: Schema.Array(ProgramComputer) }),
]);
// The shell around a command says nothing when the command itself runs.
export function programNames(names: readonly string[]) {
  const own = names.filter((name) => !/^(conhost|cmd|bash|sh|powershell|pwsh)\.exe$/i.test(name));
  return own.length ? own : names;
}
