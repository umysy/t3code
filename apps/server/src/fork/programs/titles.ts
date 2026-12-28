import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as P from "@t3tools/contracts/programs";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
export const makeTitles = Effect.gen(function* () {
  const projects = yield* Projects.ProjectStoreV2;
  const threads = yield* Projection.ProjectionStoreV2;
  const threadTitle = (id: ThreadId) =>
    threads.getThreadShell(id).pipe(
      Effect.map((thread) => thread?.title),
      Effect.orElseSucceed(() => undefined),
    );
  const titles = Effect.fn("Programs.titles")(function* (
    result: P.ProgramSnapshot | P.ProgramLogResult,
  ) {
    const projectIds = new Set<ProjectId>();
    const threadIds = new Set<ThreadId>();

    for (const { owner } of "programs" in result ? result.programs : result.entries) {
      if (owner.kind === "unresolved") continue;
      if (owner.projectId) projectIds.add(owner.projectId);
      if (owner.threadId) threadIds.add(owner.threadId);
    }
    if ("programs" in result) {
      for (const p of result.projects) projectIds.add(p.projectId);
      for (const r of result.requests) if (!r.remote) threadIds.add(r.requestedBy);
    } else {
      for (const { actor, action } of result.entries) {
        if (actor.kind === "agent" && !actor.remote) threadIds.add(actor.threadId);
        if (action.kind === "investigation" && action.threadId) threadIds.add(action.threadId);
      }
    }
    const projectNames = new Map<string, string>();
    const threadNames = new Map<string, string>();
    for (const id of projectIds) {
      const project = yield* projects.getShell(id).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(project)) projectNames.set(id, project.value.title);
    }
    for (const id of threadIds) {
      const title = yield* threadTitle(id);
      if (title) threadNames.set(id, title);
    }
    return {
      projectNames: Object.fromEntries(projectNames),
      threadNames: Object.fromEntries(threadNames),
    };
  });
  return { titles, threadTitle };
});
