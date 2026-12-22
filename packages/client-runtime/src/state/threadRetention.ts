export const THREAD_SNAPSHOT_IDLE_TTL_MS = 5 * 60_000;
/** Maximum number of inactive thread detail resume snapshots retained in memory. */
export const THREAD_SNAPSHOT_MAX_RETAINED = 12;
/** Window during which a recently confirmed live snapshot avoids a blocking sync state on reopen. */
export const THREAD_DETAIL_FRESHNESS_MS = 30_000;
