import { scopedThreadKey } from "../lib/scopedEntities";
import { previewTimings } from "./threadOpenTiming";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentThreads } from "../state/threads";

export function prepareThreadOpen(thread: EnvironmentThreadShell) {
  const { environmentId, id, updatedAt } = thread;
  previewTimings?.open(
    scopedThreadKey(environmentId, id),
    hasUnseenCompletion(thread) ? thread.latestRun?.runId : undefined,
  );
  environmentThreads.noteShellUpdate(appAtomRegistry, environmentId, id, Date.parse(updatedAt));
}
