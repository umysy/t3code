import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { ElectronPowerMonitor } from "../../electron/ElectronPowerMonitor.ts";

/** Runs `leave` when Windows locks or the computer sleeps, and `back` once the person returns. */
export const followPresence = Effect.fn("desktop.memoryWindow.followPresence")(function* (input: {
  readonly powerMonitor: Pick<
    ElectronPowerMonitor["Service"],
    "onSimpleEvent" | "getSystemIdleState"
  >;
  readonly onOpenedAgain: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  readonly leave: Effect.Effect<void>;
  readonly back: Effect.Effect<void>;
}) {
  const { powerMonitor } = input;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let locked = false;
  let asleep = false;
  let away = false;
  const follow = Effect.suspend(() => {
    if (away === (locked || asleep)) return Effect.void;
    away = !away;
    return away ? input.leave : input.back;
  });
  // Only "locked" matters here, and Windows reports it whatever the idle seconds are.
  const followLockScreen = Effect.flatMap(powerMonitor.getSystemIdleState(60), (state) => {
    asleep = false;
    locked = state === "locked";
    return follow;
  });

  yield* powerMonitor.onSimpleEvent("lock-screen", () => {
    locked = true;
    runFork(follow);
  });
  yield* powerMonitor.onSimpleEvent("unlock-screen", () => {
    locked = false;
    asleep = false;
    runFork(follow);
  });
  yield* powerMonitor.onSimpleEvent("suspend", () => {
    asleep = true;
    runFork(follow);
  });
  yield* powerMonitor.onSimpleEvent("resume", () => runFork(followLockScreen));
  // Windows can forget to say that it was unlocked. Starting the app again must still show it.
  yield* input.onOpenedAgain(() => runFork(followLockScreen));
});
