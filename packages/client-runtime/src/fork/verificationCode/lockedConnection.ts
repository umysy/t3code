import * as Effect from "effect/Effect";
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

const LOCK_CHECK_TIMEOUT_MS = 2_500;

/** Whether closing this connection starts to end its unlock, so nothing should replace it early. */
export const endsUnlockWhenClosed = (prepared: PreparedConnection) =>
  prepared.httpAuthorization?.unlocked === true;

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
