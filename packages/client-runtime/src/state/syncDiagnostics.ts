import * as Effect from "effect/Effect";
import * as LogLevel from "effect/LogLevel";

export type SyncCycleTrigger = "open" | "wake";

interface EnvironmentSyncCycle {
  readonly trigger: SyncCycleTrigger;
  readonly reason: string;
  readonly startedAtNanos: bigint;
}

const syncCyclesByEnvironment = new Map<string, EnvironmentSyncCycle>();
let utf8Encoder: TextEncoder | null | undefined;

function getUtf8Encoder(): TextEncoder | null {
  if (utf8Encoder === undefined) {
    utf8Encoder = typeof TextEncoder === "undefined" ? null : new TextEncoder();
  }
  return utf8Encoder;
}

/**
 * Runtime opt-in for client sync timing/size diagnostics across Web, Desktop, and Mobile.
 * Enable in DevTools or React Native with `globalThis.__T3_DEBUG__ = ["sync"]` (or `true`).
 */
function isClientSyncDebugEnabled(): boolean {
  if (typeof globalThis === "undefined") return false;
  const filter = (globalThis as Record<string, unknown>).__T3_DEBUG__;
  return filter === true || (Array.isArray(filter) && filter.includes("sync"));
}

export const isSyncDiagnosticsEnabled: Effect.Effect<boolean> = Effect.suspend(() =>
  isClientSyncDebugEnabled() ? Effect.succeed(true) : LogLevel.isEnabled("Debug"),
);

export function elapsedMillis(startNanos: bigint, endNanos: bigint): number {
  const delta = endNanos - startNanos;
  if (delta <= 0n) return 0;
  return Math.round((Number(delta) / 1e6) * 10) / 10;
}

/** Call only behind a debug gate to avoid hot-path encoding allocations. */
export function estimateUtf8Bytes(text: string): number {
  const encoder = getUtf8Encoder();
  return encoder === null ? text.length : encoder.encode(text).byteLength;
}

/** Call only behind a debug gate to avoid hot-path JSON serialization. */
export function estimateJsonUtf8Bytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 0 : estimateUtf8Bytes(encoded);
  } catch {
    return 0;
  }
}

export function recordEnvironmentSyncCycle(
  environmentId: string,
  trigger: SyncCycleTrigger,
  reason: string,
  startedAtNanos: bigint,
): void {
  if (trigger === "open" && syncCyclesByEnvironment.has(environmentId)) return;
  syncCyclesByEnvironment.set(environmentId, { trigger, reason, startedAtNanos });
}

export function clearEnvironmentSyncCycle(environmentId: string): void {
  syncCyclesByEnvironment.delete(environmentId);
}

export function environmentSyncCycleMeta(
  environmentId: string,
  nowNanos: bigint,
): {
  readonly cycleTrigger: SyncCycleTrigger | null;
  readonly cycleReason: string | null;
  readonly sinceCycleMs: number | null;
} {
  const cycle = syncCyclesByEnvironment.get(environmentId);
  if (cycle === undefined) {
    return { cycleTrigger: null, cycleReason: null, sinceCycleMs: null };
  }
  return {
    cycleTrigger: cycle.trigger,
    cycleReason: cycle.reason,
    sinceCycleMs: elapsedMillis(cycle.startedAtNanos, nowNanos),
  };
}

export function parseContentLengthHeader(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function writeSyncConsole(event: string, details: Readonly<Record<string, unknown>>): void {
  // @effect-diagnostics-next-line globalConsole:off -- Opt-in DevTools/RN output when __T3_DEBUG__ enables sync without raising Effect's MinimumLogLevel.
  console.debug(`[t3-sync] ${event}`, details);
}

/**
 * Emits a structured sync diagnostic milestone when either `globalThis.__T3_DEBUG__` includes
 * `"sync"` or Effect's minimum log level allows `Debug`. `buildDetails` is skipped when disabled
 * so production hot paths incur zero extra allocations.
 */
// Untraced: diagnostic milestone emitter called on hot sync paths; avoids creating a span per log.
export const logSyncMilestone = Effect.fnUntraced(function* (
  event: string,
  buildDetails: () => Readonly<Record<string, unknown>>,
) {
  const consoleEnabled = isClientSyncDebugEnabled();
  const effectDebugEnabled = yield* LogLevel.isEnabled("Debug");
  if (!consoleEnabled && !effectDebugEnabled) return;
  const details = buildDetails();
  if (consoleEnabled) {
    writeSyncConsole(event, details);
  }
  if (effectDebugEnabled) {
    yield* Effect.logDebug(`sync.${event}`, details);
  }
});
