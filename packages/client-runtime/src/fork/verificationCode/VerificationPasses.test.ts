import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as VerificationPasses from "./VerificationPasses.ts";

const server = EnvironmentId.make("env-server");
const pass = { accessToken: "pass-1", expiresAtEpochMs: 28_800_000, reconnectMinutes: 5 };
const reconnectWithin = Duration.minutes(pass.reconnectMinutes);

/** Opens windows that hear each other but, like a `BroadcastChannel`, not themselves. */
const makeOpenWindow = () => {
  const inboxes: Array<Queue.Queue<unknown>> = [];
  return Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<unknown>();
    inboxes.push(inbox);
    const context = yield* Layer.build(
      VerificationPasses.layer.pipe(
        Layer.provide(
          Layer.succeed(VerificationPasses.OtherWindows, {
            post: (message) => {
              for (const other of inboxes) if (other !== inbox) Queue.offerUnsafe(other, message);
            },
            messages: Stream.fromQueue(inbox),
          }),
        ),
      ),
    );
    return Context.get(context, VerificationPasses.VerificationPasses);
  });
};

/** Runs what windows sent each other, and gives up on windows that did not answer. */
const askWindows = (window: VerificationPasses.VerificationPasses["Service"]) =>
  Effect.gen(function* () {
    const asked = yield* Effect.forkChild(window.fromOtherWindows(server), {
      startImmediately: true,
    });
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(asked);
  });

describe("VerificationPasses", () => {
  it.effect("unlocks every window at once, including ones opened later", () =>
    Effect.gen(function* () {
      const openWindow = makeOpenWindow();
      const main = yield* openWindow;
      const thread = yield* openWindow;
      const unlocked = yield* Effect.forkChild(Stream.runHead(thread.unlocks), {
        startImmediately: true,
      });
      expect(yield* askWindows(thread)).toBeUndefined();

      yield* main.unlocked(server, pass);
      yield* Fiber.join(unlocked);
      expect(yield* thread.usable(server)).toEqual(pass);

      const late = yield* openWindow;
      expect(yield* askWindows(late)).toEqual(pass);
      // Another window may not know yet that the host refused it. Taking it back would try again.
      yield* late.refused(server, pass);
      expect(yield* askWindows(late)).toBeUndefined();
      expect(late.holds(server)).toBe(false);
      const next = { ...pass, accessToken: "pass-2" };
      yield* main.unlocked(server, next);
      expect(yield* askWindows(late)).toEqual(next);
    }),
  );

  it.effect("gives out no pass once the last connection that used it stayed closed", () =>
    Effect.gen(function* () {
      const openWindow = makeOpenWindow();
      const window = yield* openWindow;
      yield* window.unlocked(server, pass);
      const connectFor = (time: Duration.Duration) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* window.heldByConnection(server, pass);
            // A replacement connects beside the one it takes over from.
            yield* Effect.scoped(window.heldByConnection(server, pass));
            yield* TestClock.adjust(time);
            expect(yield* window.usable(server)).toEqual(pass);
          }),
        );
      // Each drop has the whole time to come back, also after an earlier one.
      for (const _ of ["first drop", "second drop"]) {
        yield* connectFor(reconnectWithin);
        yield* TestClock.adjust(Duration.subtract(reconnectWithin, Duration.millis(1)));
        expect(yield* window.usable(server)).toEqual(pass);
      }
      // An attempt that started in time may connect only after the time is up.
      yield* TestClock.adjust(reconnectWithin);
      yield* connectFor(Duration.zero);

      yield* TestClock.adjust(reconnectWithin);
      expect(yield* askWindows(yield* openWindow)).toBeUndefined();
      expect(yield* window.usable(server)).toBeUndefined();
      expect(window.holds(server)).toBe(false);
    }),
  );
});
