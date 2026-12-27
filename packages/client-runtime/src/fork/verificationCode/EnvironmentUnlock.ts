import {
  DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES,
  type VerificationCodeRefusedError,
} from "@t3tools/contracts/fork/verificationCode";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type VerificationCodeLock } from "@t3tools/contracts/fork/verificationCodeLock";
import { msg } from "gt-i18n";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as RemoteEnvironmentAuthorization from "../../authorization/service.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import { translatableMessage } from "../../errors/translatable.ts";
import * as ManagedRelay from "../../relay/managedRelay.ts";
import {
  RemoteEnvironmentAuthFetchError,
  type RemoteEnvironmentRequestError,
} from "../../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "../../state/environmentHttpAuth.ts";
import { VerificationPasses } from "./VerificationPasses.ts";

/** Someone is waiting with a code that changes every 30 seconds, so they need time for another try. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Enters verification codes for environments that refused this device without one. */
export class EnvironmentUnlock extends Context.Service<
  EnvironmentUnlock,
  {
    /** What keeps this device out right now. When nothing does anymore, connects instead. */
    readonly lock: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<VerificationCodeLock | undefined, RemoteEnvironmentRequestError>;
    /** Connects with a right code, and says how many wrong ones came since the last unlock. */
    readonly unlock: (
      environmentId: EnvironmentId,
      code: string,
    ) => Effect.Effect<
      { readonly wrongCodes: number },
      VerificationCodeRefusedError | RemoteEnvironmentRequestError
    >;
  }
>()("@t3tools/client-runtime/fork/verificationCode/EnvironmentUnlock") {}

const make = Effect.gen(function* () {
  const passes = yield* VerificationPasses;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const httpClient = yield* HttpClient.HttpClient;
  const credentials = {
    signer: Option.some(yield* ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: Option.some(
      yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
  };

  const lockedRoute = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const route = passes.lockedRoute(environmentId);
    if (route !== undefined) return route;
    return yield* new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(msg("The environment is not connected.")),
      cause: environmentId,
    });
  });

  // Another window's unlock lands here too.
  yield* passes.unlocks.pipe(
    Stream.runForEach((environmentId) =>
      registry.state(environmentId).pipe(
        Effect.flatMap((state) =>
          state.phase === "connected" ? Effect.void : registry.retryNow(environmentId),
        ),
        Effect.ignore,
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  return EnvironmentUnlock.of({
    lock: Effect.fn("EnvironmentUnlock.lock")(function* (environmentId) {
      const session = yield* executeAuthenticatedEnvironmentHttpRequest({
        ...credentials,
        prepared: yield* lockedRoute(environmentId),
        group: "auth",
        method: "GET",
        url: (urls) => urls.session(),
        timeoutMs: REQUEST_TIMEOUT_MS,
        request: ({ client, headers }) => client.session({ headers }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      if (session.verificationCode === undefined) yield* passes.unlocked(environmentId, null);
      return session.verificationCode;
    }),
    unlock: Effect.fn("EnvironmentUnlock.unlock")(function* (environmentId, code) {
      const answer = yield* executeAuthenticatedEnvironmentHttpRequest({
        ...credentials,
        prepared: yield* lockedRoute(environmentId),
        group: "verificationCode",
        method: "POST",
        url: (urls) => urls.unlock(),
        timeoutMs: REQUEST_TIMEOUT_MS,
        request: ({ client, headers }) =>
          client.unlock({ headers, payload: { code } }).pipe(
            Effect.map(Result.succeed),
            Effect.catchTags({
              VerificationCodeRefusedError: (error) => Effect.succeed(Result.fail(error)),
            }),
          ),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      if (Result.isFailure(answer)) {
        if (answer.failure.reason !== "not_required") return yield* answer.failure;
        yield* passes.unlocked(environmentId, null);
        return { wrongCodes: 0 };
      }
      const { accessToken, expiresAt, reconnectMinutes, wrongCodes } = answer.success;
      yield* passes.unlocked(
        environmentId,
        accessToken === undefined
          ? null
          : {
              accessToken: Redacted.value(accessToken),
              expiresAtEpochMs: DateTime.toEpochMillis(expiresAt),
              reconnectMinutes: reconnectMinutes ?? DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES,
            },
      );
      return { wrongCodes };
    }),
  });
});

export const layer = Layer.effect(EnvironmentUnlock, make);
