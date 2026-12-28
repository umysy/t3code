import type { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as P from "@t3tools/contracts/programs";
import type * as Effect from "effect/Effect";
import type { ProgramFacts } from "./rules.ts";

export type Observation = Omit<P.Program, "state" | "keep" | "since"> & {
  readonly sessionId: string;
};
export type Sample =
  | {
      coverage: "ready";
      programs: readonly Observation[];
      /** Sessions that could not be read this time. What is known of their programs still stands. */
      unread?: ReadonlySet<string>;
      unreadPids?: ReadonlyMap<string, ReadonlySet<number> | null>;
      unreadProjects?: ReadonlyMap<string, ProjectId>;
    }
  | { coverage: "failed" | "unsupported" | "starting"; cause?: unknown };
export type EndResult = Extract<
  P.ProgramCloseResult,
  { kind: "closed" | "already-ended" | "incomplete" }
>;
export interface CliPeer {
  readonly clientPort: number;
  readonly serverPort: number;
  readonly ipv6: boolean;
}
export type CliCaller = P.ProgramCliReply["actor"];
export interface ProgramSource {
  readonly caller?: (peer: CliPeer) => Effect.Effect<CliCaller>;
  readonly watchDisk?: Effect.Effect<Effect.Effect<void>, never, import("effect/Scope").Scope>;
  readonly sample: Effect.Effect<Sample>;
  readonly projectUse: (
    programs: readonly Observation[],
  ) => Effect.Effect<readonly P.ProjectUse[], P.ProgramError>;
  readonly end: (
    id: P.ProgramId,
    revalidate: Effect.Effect<boolean>,
    actor?: P.ProgramActor["kind"],
  ) => Effect.Effect<EndResult, P.ProgramError>;
}
export const key = (id: P.ProgramId) => id.pid + "@" + id.startTimeMs;
export type Entry = Omit<P.ProgramLogEntry, "seq">;
export interface Records {
  readonly retries: ReadonlyMap<string, Retry>;
  readonly declined: ReadonlyMap<string, number>;
  readonly keeps: ReadonlyMap<string, P.ProgramKeep>;
  readonly requests: ReadonlyMap<string, P.ProgramRequest>;
  readonly investigations: ReadonlyMap<ThreadId, Observation>;
}
export interface Retry {
  attempts: number;
  after: number;
}
export interface Change {
  readonly retry?: Retry;
  readonly declined?: { id: string; until: number };
  readonly entry: Entry;
  readonly request?: P.ProgramRequest;
  readonly removeRequest?: string;
  readonly investigation?: Observation;
  readonly intent?: string;
}
export interface ProgramStore {
  readonly previous: Effect.Effect<readonly Entry[], P.ProgramError>;
  readonly read: Effect.Effect<Records, P.ProgramError>;
  readonly log: (
    input: P.ProgramLogInput & { readonly pid?: number },
  ) => Effect.Effect<P.ProgramLogResult, P.ProgramError>;
  readonly begin: (
    entry: Omit<Entry, "action">,
    reason: string,
  ) => Effect.Effect<string, P.ProgramError>;
  /** One durable step: all of the changes or none, so that a busy moment costs one disk write. */
  readonly write: (...changes: readonly Change[]) => Effect.Effect<void, P.ProgramError>;
  readonly forgetRequest: (id: string) => Effect.Effect<void, P.ProgramError>;
}
export interface Dependencies {
  readonly source: ProgramSource;
  readonly store: ProgramStore;
  readonly thread: (
    id: ThreadId,
  ) => Effect.Effect<{ state: ProgramFacts["thread"]; lastWork?: number }>;
  readonly investigate: (
    program: Observation,
    launch?: ThreadLaunchService["Service"],
  ) => Effect.Effect<ThreadId, P.ProgramError>;
}
