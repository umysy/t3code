import { EnvironmentId, VERIFICATION_CODE_RECONNECT_WITHIN } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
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
    readonly current: (environmentId: EnvironmentId) => VerificationPass | undefined;
    /** Takes over another window's pass, unless it is the one the host just refused. */
    readonly fromOtherWindows: (
      environmentId: EnvironmentId,
      refused?: VerificationPass,
    ) => Effect.Effect<VerificationPass | undefined>;
    /** Keeps the pass and shares it with the other windows. */
    readonly unlocked: (
      environmentId: EnvironmentId,
      pass: VerificationPass | null,
    ) => Effect.Effect<void>;
    readonly forget: (
      environmentId: EnvironmentId,
      pass: Pick<VerificationPass, "accessToken">,
    ) => Effect.Effect<void>;
    /** Forgets the pass once the last connection that uses it stays closed, as the host does. */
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
  const awaitingReconnect = yield* FiberMap.make<string>();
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

  if (windows !== undefined) {
    yield* windows.messages.pipe(
      Stream.runForEach((received) => {
        const message = Option.getOrUndefined(decodeWindowMessage(received));
        if (message === undefined) return Effect.void;
        if (message._tag === "Unlocked") return keep(message.environmentId, message.pass);
        const pass = passes.get(message.environmentId);
        return pass === undefined
          ? Effect.void
          : tellWindows({ _tag: "Unlocked", environmentId: message.environmentId, pass });
      }),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  const forget: VerificationPasses["Service"]["forget"] = (environmentId, pass) =>
    Effect.sync(() => {
      if (passes.get(environmentId)?.accessToken === pass.accessToken) passes.delete(environmentId);
    });

  return VerificationPasses.of({
    current: (environmentId) => passes.get(environmentId),
    fromOtherWindows: Effect.fn("VerificationPasses.fromOtherWindows")(
      function* (environmentId, refused) {
        if (windows === undefined) return undefined;
        const waiting = wanted.get(environmentId) ?? (yield* Deferred.make<void>());
        wanted.set(environmentId, waiting);
        yield* tellWindows({ _tag: "PassWanted", environmentId });
        yield* Deferred.await(waiting).pipe(
          Effect.timeoutOption(OTHER_WINDOWS_ANSWER_WITHIN),
          Effect.ensuring(Effect.sync(() => wanted.delete(environmentId))),
        );
        const pass = passes.get(environmentId);
        return pass?.accessToken === refused?.accessToken ? undefined : pass;
      },
    ),
    unlocked: Effect.fn("VerificationPasses.unlocked")(function* (environmentId, pass) {
      yield* keep(environmentId, pass);
      yield* tellWindows({ _tag: "Unlocked", environmentId, pass });
    }),
    forget,
    heldByConnection: Effect.fn("VerificationPasses.heldByConnection")(
      function* (environmentId, pass) {
        const { accessToken } = pass;
        connections.set(accessToken, (connections.get(accessToken) ?? 0) + 1);
        yield* Effect.addFinalizer(() => {
          const left = (connections.get(accessToken) ?? 1) - 1;
          if (left > 0) return Effect.sync(() => connections.set(accessToken, left));
          connections.delete(accessToken);
          return FiberMap.run(
            awaitingReconnect,
            accessToken,
            Effect.gen(function* () {
              yield* Effect.sleep(VERIFICATION_CODE_RECONNECT_WITHIN);
              if (!connections.has(accessToken)) yield* forget(environmentId, pass);
            }),
          );
        });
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
