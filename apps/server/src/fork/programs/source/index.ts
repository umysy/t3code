import * as NodeOS from "node:os";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/programs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../../../config.ts";
import * as Projection from "../../../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../../../orchestration-v2/ProjectStore.ts";
import type { Observation, ProgramSource } from "../ports.ts";
import { nativeWindows } from "./native.ts";
import { sizes, normalize } from "./disk.ts";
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
    Effect.catchCause(() => Effect.succeed(null)),
  );
  if (!native || Option.isNone(db) || Option.isNone(config) || Option.isNone(projection))
    return { ...unsupported, sample: Effect.succeed({ coverage: "failed" } as const) };
  const store = yield* Projects.make.pipe(Effect.provideService(SqlClient.SqlClient, db.value));
  const disk = yield* Effect.acquireRelease(
    Effect.promise(() => sizes(config.value.stateDir)),
    (d) => Effect.promise(() => d.stop()),
  );
  const projects = Effect.fn("Programs.projects")(
    function* (ids: ThreadId[]) {
      const links = yield* projection.value.getThreadLinkMetadata(ids);
      const result = new Map<ThreadId, ProjectId>();
      for (const id of ids) if (links[id]?.projectId) result.set(id, links[id].projectId);
      return result;
    },
    Effect.orElseSucceed(() => null),
  );
  const projectUse = Effect.fn("Programs.projectUse")(function* (programs: readonly Observation[]) {
    const all = yield* store.listShells().pipe(
      Effect.mapError(
        // oxlint-disable-next-line t3code/require-error-cause -- Wire errors must not expose database details.
        () => new P.ProgramError({ code: "failed", message: "Projects unavailable." }),
      ),
    );
    const diskFor = disk.update(
      all.map((p) => p.workspaceRoot),
      yield* Clock.currentTimeMillis,
    );
    const counted = new Set<string>();
    return all.map(({ id, workspaceRoot }) => {
      const rows = programs.filter(
        (p) => p.owner.kind !== "unresolved" && p.owner.projectId === id,
      );
      const root = normalize(workspaceRoot);
      const disk = counted.has(root) ? null : diskFor(workspaceRoot);
      counted.add(root);
      return {
        projectId: id,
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
  return source;
});
