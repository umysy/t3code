import * as NodeOS from "node:os";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/programs";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../../../config.ts";
import * as Projection from "../../../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../../../orchestration-v2/ProjectStore.ts";
import type { Observation, ProgramSource } from "../ports.ts";
import { nativeWindows } from "./native.ts";
import { withCause } from "../operations.ts";
import { folderUsage, normalize } from "./disk.ts";
import { sum, windowsSource } from "./source.ts";

const unsupported: ProgramSource = {
  sample: Effect.succeed({ coverage: "unsupported" }),
  projectUse: () => Effect.succeed([]),
  end: () => Effect.succeed({ kind: "incomplete", left: null }),
};
export const make = Effect.gen(function* () {
  const jobs = (yield* AgentScope).windowsJobs;
  if ((yield* HostProcess.Platform) !== "win32" || !jobs) return unsupported;
  const db = yield* Effect.serviceOption(SqlClient.SqlClient);
  const config = yield* Effect.serviceOption(Config.ServerConfig);
  const projection = yield* Effect.serviceOption(Projection.ProjectionStoreV2);
  const native = yield* Effect.sync(nativeWindows).pipe(
    Effect.catchCause((cause) =>
      Effect.as(Effect.logError("Native process inspection unavailable", cause), null),
    ),
  );
  if (!native || Option.isNone(db) || Option.isNone(config) || Option.isNone(projection))
    return { ...unsupported, sample: Effect.succeed({ coverage: "failed" } as const) };
  const store = yield* Projects.make.pipe(Effect.provideService(SqlClient.SqlClient, db.value));
  const folders = folderUsage(config.value.stateDir);
  const projects = Effect.fn("Programs.projects")(function* (ids: ThreadId[]) {
    const links = yield* projection.value.getThreadLinkMetadata(ids);
    const result = new Map<ThreadId, ProjectId>();
    for (const id of ids) if (links[id]?.projectId) result.set(id, links[id].projectId);
    return result;
  });
  const projectUse = Effect.fn("Programs.projectUse")(function* (programs: readonly Observation[]) {
    const all = yield* store
      .listShells()
      .pipe(
        Effect.mapError((cause) =>
          withCause(
            new P.ProgramError({ code: "failed", message: "Projects unavailable." }),
            cause,
          ),
        ),
      );
    const diskFor = folders.snapshot(all.map((p) => p.workspaceRoot));
    const counted = new Set<string>();
    return all.map(({ id, workspaceRoot }) => {
      const rows = programs.filter(
        (p) => p.owner.kind !== "unresolved" && p.owner.projectId === id,
      );
      const root = normalize(workspaceRoot);
      const disk = counted.has(root) ? null : (diskFor?.(workspaceRoot) ?? null);
      counted.add(root);
      return {
        projectId: id,
        partial: rows.some((p) => p.cpuPercent === null || p.memoryBytes === null),
        disk,
        cpuPercent: sum(rows, "cpuPercent"),
        memoryBytes: sum(rows, "memoryBytes"),
      };
    });
  });
  const { source, release } = windowsSource(
    native,
    jobs,
    projects,
    Math.max(1, NodeOS.cpus().length),
    projectUse,
  );
  yield* Effect.addFinalizer(() => Effect.sync(release));
  return { ...source, watchDisk: folders.watch };
});
