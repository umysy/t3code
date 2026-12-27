import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { threadKey } from "../state/entities.ts";

// Allow quick back-and-forth navigation without showing a sync mask. After 30 seconds
// a retained page may be visibly stale even though its five-minute idle lease is valid.
const QUICK_RETURN_MS = 30_000;

export const isFresh = (confirmedAtMs: number | undefined, nowMs: number) =>
  confirmedAtMs === undefined || nowMs - confirmedAtMs <= QUICK_RETURN_MS;

export function createShellHints(
  active: ReadonlyMap<EnvironmentId, ReadonlyMap<string, { shellUpdatedAtMs?: number }>>,
) {
  // The tap precedes the open subscription. Keep only the pending selection on each host.
  const pending = new Map<EnvironmentId, { key: string; updatedAtMs: number }>();
  return {
    note(ref: ScopedThreadRef, updatedAtMs: number) {
      if (!Number.isFinite(updatedAtMs)) return;
      const key = threadKey(ref);
      const cache = active.get(ref.environmentId)?.get(key);
      if (cache) {
        cache.shellUpdatedAtMs = Math.max(cache.shellUpdatedAtMs ?? updatedAtMs, updatedAtMs);
        pending.delete(ref.environmentId);
      } else {
        pending.set(ref.environmentId, { key, updatedAtMs });
      }
    },
    take(environmentId: EnvironmentId, key: string) {
      const hint = pending.get(environmentId);
      if (hint?.key !== key) return undefined;
      pending.delete(environmentId);
      return hint.updatedAtMs;
    },
    remove(environmentId: EnvironmentId) {
      pending.delete(environmentId);
    },
  };
}
