import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, VERIFICATION_CODE_RECONNECT_WITHIN } from "@t3tools/contracts";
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
const pass = { accessToken: "pass-1", expiresAtEpochMs: 28_800_000 };

/** Windows that hear each other but, like a `BroadcastChannel`, not themselves. */
const openWindows = Effect.fnUntraced(function* (count: number) {
  const inboxes = yield* Effect.forEach(Array.from({ length: count }), () =>
    Queue.unbounded<unknown>(),
  );
  return yield* Effect.forEach(inboxes, (inbox) =>
    Layer.build(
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
    ).pipe(Effect.map((context) => Context.get(context, VerificationPasses.VerificationPasses))),
  );
});

/** Runs what windows sent each other, and gives up on windows that did not answer. */
const askWindows = (
  window: VerificationPasses.VerificationPasses["Service"],
  refused?: VerificationPasses.VerificationPass,
) =>
  Effect.gen(function* () {
    const asked = yield* Effect.forkChild(window.fromOtherWindows(server, refused), {
      startImmediately: true,
    });
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(asked);
  });

describe("VerificationPasses", () => {
  it.effect("unlocks every window at once, including ones opened later", () =>
    Effect.gen(function* () {
      const [main, thread, late] = yield* openWindows(3);
      const unlocked = yield* Effect.forkChild(Stream.runHead(thread!.unlocks), {
        startImmediately: true,
      });
      expect(yield* askWindows(thread!)).toBeUndefined();

      yield* main!.unlocked(server, pass);
      yield* Fiber.join(unlocked);
      expect(yield* thread!.usable(server)).toEqual(pass);

      yield* late!.forget(server, pass);
      expect(yield* askWindows(late!)).toEqual(pass);
      // Another window may not know yet that the host refused it.
      expect(yield* askWindows(late!, pass)).toBeUndefined();
    }),
  );

  it.effect("gives out no pass once the last connection that used it stayed closed", () =>
    Effect.gen(function* () {
      const [window, other] = yield* openWindows(2);
      yield* window!.unlocked(server, pass);
      const connectFor = (time: Duration.Duration) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* window!.heldByConnection(server, pass);
            // A replacement connects beside the one it takes over from.
            yield* Effect.scoped(window!.heldByConnection(server, pass));
            yield* TestClock.adjust(time);
            expect(yield* window!.usable(server)).toEqual(pass);
          }),
        );
      // Each drop has the whole time to come back, also after an earlier one.
      for (const _ of ["first drop", "second drop"]) {
        yield* connectFor(VERIFICATION_CODE_RECONNECT_WITHIN);
        yield* TestClock.adjust(
          Duration.subtract(VERIFICATION_CODE_RECONNECT_WITHIN, Duration.millis(1)),
        );
        expect(yield* window!.usable(server)).toEqual(pass);
      }
      // An attempt that started in time may connect only after the time is up.
      yield* TestClock.adjust(VERIFICATION_CODE_RECONNECT_WITHIN);
      yield* connectFor(Duration.zero);

      yield* TestClock.adjust(VERIFICATION_CODE_RECONNECT_WITHIN);
      yield* other!.forget(server, pass);
      expect(yield* askWindows(other!)).toBeUndefined();
      expect(yield* window!.usable(server)).toBeUndefined();
      expect(window!.holds(server)).toBe(false);
    }),
  );
});
