import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { ConnectionTarget, PreparedConnection } from "../../connection/model.ts";

/** Stands in for the pairing credential from a right code until this device locks again. */
const VerificationPass = Schema.Struct({
  accessToken: Schema.String,
  expiresAtEpochMs: Schema.Number,
  /** How long the host keeps it after the last connection that used it closed. */
  reconnectMinutes: Schema.Number,
});
export type VerificationPass = typeof VerificationPass.Type;

const WindowMessage = Schema.Union([
  Schema.TaggedStruct("PassWanted", { environmentId: EnvironmentId }),
  /** Has no pass when unlocking set a cookie, which every window shares already. */
  Schema.TaggedStruct("Unlocked", {
    environmentId: EnvironmentId,
    pass: Schema.NullOr(VerificationPass),
  }),
]);
type WindowMessage = typeof WindowMessage.Type;
const decodeWindowMessage = Schema.decodeUnknownOption(WindowMessage);

/** This app's other windows on this device. The host locks a device, not a window. */
export interface OtherWindows {
  readonly post: (message: unknown) => void;
  readonly messages: Stream.Stream<unknown>;
}
export const OtherWindows = Context.Reference<OtherWindows | undefined>(
  "@t3tools/client-runtime/fork/verificationCode/VerificationPasses/OtherWindows",
  { defaultValue: () => undefined },
);

/** How to reach a host that refused this device, with its pairing credential. */
export type LockedRoute = Pick<
  PreparedConnection,
  "environmentId" | "httpBaseUrl" | "httpAuthorization"
> & { readonly target: Pick<ConnectionTarget, "_tag"> };

/** Windows answer in a few milliseconds. The locked screen waits this long when there is none. */
const OTHER_WINDOWS_ANSWER_WITHIN = "150 millis";

/** The passes this device holds. They are never stored, so closing the app forgets them. */
export class VerificationPasses extends Context.Service<
  VerificationPasses,
  {
    readonly holds: (environmentId: EnvironmentId) => boolean;
    /** The pass to connect with. Forgets one whose last connection closed too long ago. */
    readonly usable: (environmentId: EnvironmentId) => Effect.Effect<VerificationPass | undefined>;
    /** Takes over another window's pass, unless the host refused it here. */
    readonly fromOtherWindows: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<VerificationPass | undefined>;
    /** Keeps the pass and shares it with the other windows. */
    readonly unlocked: (
      environmentId: EnvironmentId,
      pass: VerificationPass | null,
    ) => Effect.Effect<void>;
    /** Forgets a pass for good, also when a window that does not know yet still offers it. */
    readonly refused: (
      environmentId: EnvironmentId,
      pass: Pick<VerificationPass, "accessToken">,
    ) => Effect.Effect<void>;
    /** Keeps the pass usable while this connection is open, and for a while after the last one. */
    readonly heldByConnection: (
      environmentId: EnvironmentId,
      pass: Pick<VerificationPass, "accessToken">,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Environments as they are unlocked, here or in another window. */
    readonly unlocks: Stream.Stream<EnvironmentId>;
    readonly lockedRoute: (environmentId: EnvironmentId) => LockedRoute | undefined;
    readonly rememberLockedRoute: (route: LockedRoute) => void;
  }
>()("@t3tools/client-runtime/fork/verificationCode/VerificationPasses") {}

const make = Effect.gen(function* () {
  const windows = yield* OtherWindows;
  const passes = new Map<EnvironmentId, VerificationPass>();
  const connections = new Map<string, number>();
  const lastClosedAt = new Map<string, number>();
  const refusedTokens = new Set<string>();
  const lockedRoutes = new Map<EnvironmentId, LockedRoute>();
  const wanted = new Map<EnvironmentId, Deferred.Deferred<void>>();
  const unlocks = yield* PubSub.unbounded<EnvironmentId>();

  const tellWindows = (message: WindowMessage) => Effect.sync(() => windows?.post(message));

  const keep = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    pass: VerificationPass | null,
  ) {
    if (pass !== null) passes.set(environmentId, pass);
    const waiting = wanted.get(environmentId);
    if (waiting !== undefined) yield* Deferred.succeed(waiting, undefined);
    yield* PubSub.publish(unlocks, environmentId);
  });

  const forget = (
    environmentId: EnvironmentId,
    { accessToken }: { readonly accessToken: string },
  ) => {
    lastClosedAt.delete(accessToken);
    if (passes.get(environmentId)?.accessToken === accessToken) passes.delete(environmentId);
  };

  // Checked here and not by a timer, so an attempt that started in time keeps its pass.
  const usable: VerificationPasses["Service"]["usable"] = Effect.fnUntraced(
    function* (environmentId) {
      const now = yield* Clock.currentTimeMillis;
      const pass = passes.get(environmentId);
      const closedAt = pass && lastClosedAt.get(pass.accessToken);
      if (pass === undefined || closedAt === undefined) return pass;
      if (now < closedAt + Duration.toMillis(Duration.minutes(pass.reconnectMinutes))) return pass;
      forget(environmentId, pass);
      return undefined;
    },
  );

  if (windows !== undefined) {
    yield* windows.messages.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (received) {
          const message = Option.getOrUndefined(decodeWindowMessage(received));
          if (message === undefined) return;
          const { environmentId } = message;
          if (message._tag === "Unlocked") {
            if (message.pass !== null && refusedTokens.has(message.pass.accessToken)) return;
            return yield* keep(environmentId, message.pass);
          }
          const pass = yield* usable(environmentId);
          if (pass !== undefined) yield* tellWindows({ _tag: "Unlocked", environmentId, pass });
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  return VerificationPasses.of({
    holds: (environmentId) => passes.has(environmentId),
    usable,
    fromOtherWindows: Effect.fn("VerificationPasses.fromOtherWindows")(function* (environmentId) {
      if (windows === undefined) return undefined;
      const waiting = wanted.get(environmentId) ?? (yield* Deferred.make<void>());
      wanted.set(environmentId, waiting);
      yield* tellWindows({ _tag: "PassWanted", environmentId });
      yield* Deferred.await(waiting).pipe(
        Effect.timeoutOption(OTHER_WINDOWS_ANSWER_WITHIN),
        Effect.ensuring(Effect.sync(() => wanted.delete(environmentId))),
      );
      return yield* usable(environmentId);
    }),
    unlocked: Effect.fn("VerificationPasses.unlocked")(function* (environmentId, pass) {
      yield* keep(environmentId, pass);
      yield* tellWindows({ _tag: "Unlocked", environmentId, pass });
    }),
    refused: Effect.fn("VerificationPasses.refused")((environmentId, pass) =>
      Effect.sync(() => {
        refusedTokens.add(pass.accessToken);
        forget(environmentId, pass);
      }),
    ),
    heldByConnection: Effect.fn("VerificationPasses.heldByConnection")(
      function* (environmentId, pass) {
        const { accessToken } = pass;
        connections.set(accessToken, (connections.get(accessToken) ?? 0) + 1);
        lastClosedAt.delete(accessToken);
        yield* Effect.addFinalizer(() =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const left = (connections.get(accessToken) ?? 1) - 1;
            if (left > 0) {
              connections.set(accessToken, left);
              return;
            }
            connections.delete(accessToken);
            if (passes.get(environmentId)?.accessToken === accessToken) {
              lastClosedAt.set(accessToken, now);
            }
          }),
        );
      },
    ),
    unlocks: Stream.fromPubSub(unlocks),
    lockedRoute: (environmentId) => lockedRoutes.get(environmentId),
    rememberLockedRoute: (route) => {
      lockedRoutes.set(route.environmentId, route);
    },
  });
});

export const layer = Layer.effect(VerificationPasses, make);
