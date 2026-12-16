import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as LogLevel from "effect/LogLevel";

/**
 * Runtime opt-in for client sync timing/size diagnostics across Web, Desktop, and Mobile.
 * Enable in DevTools or React Native with `globalThis.__T3_DEBUG__ = ["sync"]` (or `true`).
 */
export function isClientSyncDebugEnabled(): boolean {
  if (typeof globalThis === "undefined") return false;
  const filter = (globalThis as Record<string, unknown>).__T3_DEBUG__;
  return filter === true || (Array.isArray(filter) && filter.includes("sync"));
}

export function elapsedMillis(startNanos: bigint, endNanos: bigint): number {
  const delta = endNanos - startNanos;
  if (delta <= 0n) return 0;
  return Math.round((Number(delta) / 1e6) * 10) / 10;
}

/**
 * Emits a structured sync diagnostic milestone when either `globalThis.__T3_DEBUG__` includes
 * `"sync"` or Effect's minimum log level allows `Debug`. `buildDetails` is skipped when disabled
 * so production hot paths incur zero extra allocations.
 */
export const logSyncMilestone =
  /* Diagnostic logging helper: untraced so milestone emission does not allocate a span. */
  Effect.fnUntraced(function* (
    event: string,
    buildDetails: () => Readonly<Record<string, unknown>>,
  ) {
    const consoleEnabled = isClientSyncDebugEnabled();
    const effectDebugEnabled = yield* LogLevel.isEnabled("Debug");
    if (!consoleEnabled && !effectDebugEnabled) return;
    const details = buildDetails();
    if (consoleEnabled) {
      yield* Console.debug(`[t3-sync] ${event}`, details);
    }
    if (effectDebugEnabled) {
      yield* Effect.logDebug(`sync.${event}`, details);
    }
  });

/** Synchronous console diagnostic for pure Atom derivations; no-op unless `__T3_DEBUG__` enables `"sync"`. */
export function logClientSyncConsole(
  event: string,
  buildDetails: () => Readonly<Record<string, unknown>>,
): void {
  if (!isClientSyncDebugEnabled()) return;
  Effect.runSync(Console.debug(`[t3-sync] ${event}`, buildDetails()));
}
