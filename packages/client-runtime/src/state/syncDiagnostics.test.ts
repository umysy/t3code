import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { vi } from "vite-plus/test";

import {
  clearEnvironmentSyncCycle,
  elapsedMillis,
  environmentSyncCycleMeta,
  estimateJsonUtf8Bytes,
  isSyncDiagnosticsEnabled,
  logSyncMilestone,
  parseContentLengthHeader,
  recordEnvironmentSyncCycle,
} from "./syncDiagnostics.ts";

describe("syncDiagnostics", () => {
  it.effect("skips building details when neither console debug nor Effect Debug is enabled", () =>
    Effect.gen(function* () {
      const target = globalThis as Record<string, unknown>;
      const previous = target.__T3_DEBUG__;
      delete target.__T3_DEBUG__;
      try {
        expect(yield* isSyncDiagnosticsEnabled).toBe(false);
        let built = 0;
        yield* logSyncMilestone("shell.test.noop", () => {
          built += 1;
          return { secret: "must-not-run" };
        });
        expect(built).toBe(0);
      } finally {
        if (previous === undefined) delete target.__T3_DEBUG__;
        else target.__T3_DEBUG__ = previous;
      }
    }).pipe(Effect.provideService(References.MinimumLogLevel, "Info")),
  );

  it.effect("emits structured console diagnostics when __T3_DEBUG__ includes sync", () =>
    Effect.gen(function* () {
      const target = globalThis as Record<string, unknown>;
      const previous = target.__T3_DEBUG__;
      target.__T3_DEBUG__ = ["sync"];
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      try {
        expect(yield* isSyncDiagnosticsEnabled).toBe(true);
        yield* logSyncMilestone("shell.test.enabled", () => ({ durationMs: 12.5 }));
        expect(debugSpy).toHaveBeenCalledWith("[t3-sync] shell.test.enabled", { durationMs: 12.5 });
      } finally {
        debugSpy.mockRestore();
        if (previous === undefined) delete target.__T3_DEBUG__;
        else target.__T3_DEBUG__ = previous;
      }
    }).pipe(Effect.provideService(References.MinimumLogLevel, "Info")),
  );

  it.effect("emits Effect Debug logs when MinimumLogLevel allows Debug", () =>
    Effect.gen(function* () {
      const target = globalThis as Record<string, unknown>;
      const previous = target.__T3_DEBUG__;
      delete target.__T3_DEBUG__;
      const messages: Array<unknown> = [];
      const captureLogger = Logger.make((options) => {
        messages.push(options.message);
      });
      try {
        yield* logSyncMilestone("shell.test.effect", () => ({ payloadBytes: 256 })).pipe(
          Effect.provide(Logger.layer([captureLogger])),
          Effect.provideService(References.MinimumLogLevel, "Debug"),
        );
        expect(messages).toContainEqual(["sync.shell.test.effect", { payloadBytes: 256 }]);
      } finally {
        if (previous === undefined) delete target.__T3_DEBUG__;
        else target.__T3_DEBUG__ = previous;
      }
    }),
  );

  it("tracks per-environment open and wake cycles and computes byte/time helpers", () => {
    const envId = "env-sync-cycle-test";
    recordEnvironmentSyncCycle(envId, "open", "shell-init", 1_000_000n);
    recordEnvironmentSyncCycle(envId, "open", "supervisor-init", 5_000_000n);
    expect(environmentSyncCycleMeta(envId, 11_500_000n)).toEqual({
      cycleTrigger: "open",
      cycleReason: "shell-init",
      sinceCycleMs: 10.5,
    });

    recordEnvironmentSyncCycle(envId, "wake", "application-active-long", 20_000_000n);
    expect(environmentSyncCycleMeta(envId, 25_250_000n)).toEqual({
      cycleTrigger: "wake",
      cycleReason: "application-active-long",
      sinceCycleMs: 5.3,
    });

    clearEnvironmentSyncCycle(envId);
    expect(environmentSyncCycleMeta(envId, 30_000_000n)).toEqual({
      cycleTrigger: null,
      cycleReason: null,
      sinceCycleMs: null,
    });
    recordEnvironmentSyncCycle(envId, "open", "supervisor-init", 30_000_000n);
    expect(environmentSyncCycleMeta(envId, 32_000_000n)).toEqual({
      cycleTrigger: "open",
      cycleReason: "supervisor-init",
      sinceCycleMs: 2,
    });
    clearEnvironmentSyncCycle(envId);

    expect(elapsedMillis(10_000_000n, 5_000_000n)).toBe(0);
    expect(parseContentLengthHeader("1024")).toBe(1024);
    expect(parseContentLengthHeader("-1")).toBeNull();
    expect(parseContentLengthHeader(undefined)).toBeNull();
    expect(estimateJsonUtf8Bytes({ ok: true })).toBe(11);
  });
});
