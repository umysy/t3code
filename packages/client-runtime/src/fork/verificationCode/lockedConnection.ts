import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionAttemptError, PreparedConnection } from "../../connection/model.ts";
import { environmentEndpointUrl } from "../../environment/endpoint.ts";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../../rpc/http.ts";
import { verificationCodeRequiredError } from "./refusal.ts";
import { VerificationPasses } from "./VerificationPasses.ts";

/** Each failed connection waits for this check, so it must not hold up the next attempt for long. */
const LOCK_CHECK_TIMEOUT_MS = 2_500;

/** Whether closing this connection starts the countdown to a lock, so nothing should replace it early. */
export const holdsUnlock = (prepared: PreparedConnection) =>
  prepared.httpAuthorization?.unlocked === true;

/** This far up the ladder, retries are 4 to 8 seconds apart. */
const UNLOCKED_MAX_BACKOFF_FAILURES = 3;

/** Whether retries must not grow further apart, as the unlock could end before the next one. */
export const keepsBackoff = Effect.fn("lockedConnection.keepsBackoff")(function* (
  environmentId: EnvironmentId,
  backoffFailures: number,
) {
  if (backoffFailures < UNLOCKED_MAX_BACKOFF_FAILURES) return false;
  const passes = yield* Effect.serviceOption(VerificationPasses);
  return Option.isSome(passes) && (yield* passes.value.usable(environmentId)) !== undefined;
});

/** Ties a connection to the unlock that admitted it. */
export const make = Effect.gen(function* () {
  const passes = yield* VerificationPasses;
  const httpClient = yield* HttpClient.HttpClient;

  /** A browser signs in with a cookie and is never told why its socket was refused, so it asks. */
  const explainRefusedSocket = Effect.fn("lockedConnection.explainRefusedSocket")(function* (
    prepared: PreparedConnection,
    failure: ConnectionAttemptError,
  ) {
    if (prepared.httpAuthorization !== null || failure._tag !== "ConnectionTransientError") {
      return yield* failure;
    }
    const auth = yield* makeEnvironmentHttpApiGroupClient(prepared.httpBaseUrl, "auth").pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const session = yield* executeEnvironmentHttpRequest(
      environmentEndpointUrl(prepared.httpBaseUrl, "/api/auth/session"),
      LOCK_CHECK_TIMEOUT_MS,
      auth.session({ headers: {} }),
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { credentials: "include" }),
      Effect.mapError(() => failure),
    );
    if (session.verificationCode === undefined) return yield* failure;
    passes.rememberLockedRoute(prepared);
    return yield* verificationCodeRequiredError();
  });

  const heldBy = (prepared: PreparedConnection) => {
    const authorization = prepared.httpAuthorization;
    if (authorization?.unlocked !== true) return Effect.void;
    return passes.heldByConnection(prepared.environmentId, {
      accessToken:
        authorization._tag === "Bearer" ? authorization.token : authorization.accessToken,
    });
  };

  return { explainRefusedSocket, heldBy };
});
