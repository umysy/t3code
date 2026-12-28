import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES as activeStatuses,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  type PendingBackgroundWorkTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export function waitsForBackground(tasks: readonly PendingBackgroundWorkTask[] = []) {
  return backgroundWorkHoldsCompletion(
    tasks.filter(
      (t) =>
        !isPullRequestWatchTask(t) &&
        t.taskId !== "claude-scheduled-wakeup" &&
        !t.taskId.startsWith("claude-session-cron:"),
    ),
  );
}
export const threadReader = (store: ProjectionStoreV2["Service"]) =>
  Effect.fn("Programs.thread")(
    function* (id: ThreadId) {
      const { runs, subagents, runtimeRequests } = yield* store.getThreadRecords(
        id,
        ["runs", "subagents", "runtimeRequests"],
        {
          runStatuses: activeStatuses,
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
        waitsForBackground(shell.pendingBackgroundTasks) ||
        runs.some((r) => activeStatuses.some((status) => status === r.status))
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
