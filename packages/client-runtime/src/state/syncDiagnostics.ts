import * as Effect from "effect/Effect";
import * as LogLevel from "effect/LogLevel";

export function isClientSyncDebugEnabled(): boolean {
  if (typeof globalThis === "undefined") return false;
  const filter = (globalThis as Record<string, unknown>).__T3_DEBUG__;
  return filter === true || (Array.isArray(filter) && filter.includes("sync"));
}

export const isSyncDiagnosticsEnabled: Effect.Effect<boolean> = Effect.suspend(() =>
  isClientSyncDebugEnabled() ? Effect.succeed(true) : LogLevel.isEnabled("Debug"),
);

export function logClientSyncDiagnostic(event: string, attributes: Record<string, string | number | boolean>): void {
  if (!isClientSyncDebugEnabled()) return;
  console.debug("[t3:sync]", event, attributes);
}
