import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

export const threadReader = (store: ProjectionStoreV2["Service"]) =>
  Effect.fn("Programs.thread")(
    function* (id: ThreadId) {
      const { runs, subagents, runtimeRequests } = yield* store.getThreadRecords(
        id,
        ["runs", "subagents", "runtimeRequests"],
        {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          includeLatestRun: true,
          runtimeRequestStatuses: ["pending"],
        },
      );
      const shell = yield* store.getThreadShell(id);
      if (!shell) return { state: "unknown" as const };
      if (
        (yield* store.hasPendingDelegatedCompletion(id)) ||
        subagents.some(
          (task) =>
            isOrchestrationV2WorkActive(task.status) ||
            task.completionDelivery?.state === "pending" ||
            task.completionDelivery?.state === "claimed",
        ) ||
        shell.handoffBlocked ||
        shell.activityRunStatus ||
        shell.pendingRuntimeRequest ||
        runtimeRequests.length ||
        shell.pendingBackgroundTasks?.length ||
        runs.some((r) =>
          ["queued", "preparing", "starting", "running", "waiting"].includes(r.status),
        )
      )
        return { state: "busy" as const };
      return {
        state: "idle" as const,
        lastWork: runs.reduce(
          (last, r) => Math.max(last, DateTime.toEpochMillis(r.completedAt ?? r.requestedAt)),
          0,
        ),
      };
    },
    Effect.orElseSucceed(() => ({ state: "unknown" as const })),
  );
