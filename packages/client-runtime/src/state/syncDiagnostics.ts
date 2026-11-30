import * as Effect from "effect/Effect";
import * as References from "effect/References";

export function isClientSyncDebugEnabled(): boolean {
  if (typeof globalThis === "undefined") return false;
  const filter = (globalThis as Record<string, unknown>).__T3_DEBUG__;
  return filter === true || (Array.isArray(filter) && filter.includes("sync"));
}

export function logClientSyncDiagnostic(
  event: string,
  attributes: Record<string, string | number | boolean>,
): void {
  if (!isClientSyncDebugEnabled()) return;
  Effect.runSync(
    Effect.logDebug("[t3:sync]", event, attributes).pipe(
      Effect.provideService(References.MinimumLogLevel, "Debug"),
    ),
  );
}
