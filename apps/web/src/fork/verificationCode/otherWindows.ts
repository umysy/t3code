import { OtherWindows } from "@t3tools/client-runtime/fork/verificationCode";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** Reaches the app's other windows or tabs of this origin. Messages are never written to disk. */
export const layerOtherWindows = Layer.effect(
  OtherWindows,
  Effect.gen(function* () {
    if (typeof BroadcastChannel === "undefined") return undefined;
    const channel = yield* Effect.acquireRelease(
      Effect.sync(() => new BroadcastChannel("t3code:verification-code")),
      (opened) => Effect.sync(() => opened.close()),
    );
    return {
      post: (message) => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
        channel.postMessage(message);
      },
      messages: Stream.callback<unknown>((queue) =>
        Effect.sync(() => {
          channel.addEventListener("message", (event) => Queue.offerUnsafe(queue, event.data));
        }),
      ),
    };
  }),
);
