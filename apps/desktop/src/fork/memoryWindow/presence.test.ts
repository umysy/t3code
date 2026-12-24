import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { followPresence } from "./presence.ts";

it.effect("leaves once per absence, and returns only to an unlocked computer", () =>
  Effect.gen(function* () {
    const listeners = new Map<string, () => void>();
    const listen = (name: string, listener: () => void) =>
      Effect.sync(() => void listeners.set(name, listener));
    const seen: string[] = [];
    let idleState: "active" | "locked" = "active";
    const after = (event: string, lockScreen: typeof idleState = "active") => {
      idleState = lockScreen;
      listeners.get(event)?.();
      return seen.splice(0);
    };
    yield* followPresence({
      powerMonitor: {
        onSimpleEvent: listen,
        getSystemIdleState: () => Effect.sync(() => idleState),
      },
      onOpenedAgain: (listener) => listen("opened-again", listener),
      leave: Effect.sync(() => void seen.push("leave")),
      back: Effect.sync(() => void seen.push("back")),
    });

    assert.deepStrictEqual(after("opened-again"), []);
    assert.deepStrictEqual(after("lock-screen"), ["leave"]);
    assert.deepStrictEqual(after("suspend"), []);
    assert.deepStrictEqual(after("resume", "locked"), []);
    assert.deepStrictEqual(after("opened-again", "locked"), []);
    assert.deepStrictEqual(after("unlock-screen"), ["back"]);
    assert.deepStrictEqual(after("suspend"), ["leave"]);
    assert.deepStrictEqual(after("resume"), ["back"]);
    // Windows does not always say that it was unlocked.
    assert.deepStrictEqual(after("lock-screen"), ["leave"]);
    assert.deepStrictEqual(after("opened-again"), ["back"]);
  }).pipe(Effect.scoped),
);
