import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { scopedThreadKey } from "../lib/scopedEntities";

// The idle saver already handles transitions it witnessed. The two lists can present
// different wrappers for the same shell, and neither should keep that shell alive.
const handled = new WeakSet<EnvironmentThreadShell["source"]>();

export function noteIdlePage(thread: EnvironmentThreadShell | null) {
  if (thread) handled.add(thread.source);
}

// Cover the likely next tap and one alternative without downloading a whole unread inbox.
const MAX_DONE_PAGES = 2;

export function recentDoneThreads(
  threads: readonly EnvironmentThreadShell[],
  selectedKey: string | null,
  eligible: (thread: EnvironmentThreadShell) => boolean,
) {
  const recent: { thread: EnvironmentThreadShell; completedAt: string }[] = [];
  for (const thread of threads) {
    const completedAt = thread.latestRun?.completedAt;
    if (
      !completedAt ||
      thread.latestRun?.status !== "completed" ||
      !hasUnseenCompletion(thread) ||
      resolveThreadListRowStatus(thread) !== "ready" ||
      scopedThreadKey(thread.environmentId, thread.id) === selectedKey ||
      !eligible(thread)
    )
      continue;
    const index = recent.findIndex((row) => row.completedAt < completedAt);
    if (index < 0 && recent.length === MAX_DONE_PAGES) continue;
    recent.splice(index < 0 ? recent.length : index, 0, { thread, completedAt });
    if (recent.length > MAX_DONE_PAGES) recent.pop();
  }
  // Count already saved pages towards the limit, or every update warms two more.
  return recent.flatMap(({ thread }) => (handled.has(thread.source) ? [] : [thread]));
}
