import type { ClientConnectionMethod, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";

import {
  resolveRemoteDpopWebSocketConnectionUrl,
  type RemoteEnvironmentAuthError,
} from "../../authorization/remote.ts";
import type {
  AuthorizedRemoteEnvironment,
  RemoteEnvironmentAuthorization,
} from "../../authorization/service.ts";
import * as TokenStore from "../../authorization/tokenStore.ts";
import { credentialMissingError, mapRemoteDpopEnvironmentError } from "../../connection/errors.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "../../connection/model.ts";
import { translatableDetail } from "../../errors/translatable.ts";
import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as ManagedRelay from "../../relay/managedRelay.ts";
import { isVerificationCodeRequired } from "./refusal.ts";
import {
  VerificationPasses,
  type LockedRoute,
  type VerificationPass,
} from "./VerificationPasses.ts";

type Authorization = RemoteEnvironmentAuthorization["Service"];

interface Endpoint {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

/**
 * Connects with the pass from this device's last unlock where a host requires a verification
 * code. Without a pass the host refuses, and the refusal is remembered as the route to unlock.
 */
export const forLockedHosts = Effect.fn("lockedHostAuthorization.make")(function* (
  authorization: Authorization,
  verifyEndpoint: (input: {
    readonly expectedEnvironmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly connectionMethod: ClientConnectionMethod;
  }) => Effect.Effect<ExecutionEnvironmentDescriptor, ConnectionAttemptError>,
) {
  const passes = yield* VerificationPasses;
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const tokenStore = yield* TokenStore.RemoteDpopAccessTokenStore;
  const httpClient = yield* HttpClient.HttpClient;

  const connect = Effect.fn("lockedHostAuthorization.connect")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly paired: Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly withPass: (
      pass: VerificationPass,
    ) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly route: Effect.Effect<Omit<LockedRoute, "environmentId">, ConnectionAttemptError>;
  }) {
    const { environmentId } = input;
    const usePass = (pass: VerificationPass) =>
      input.withPass(pass).pipe(
        Effect.catchIf(
          (error) => error._tag === "ConnectionBlockedError" && error.reason === "authentication",
          () => passes.refused(environmentId, pass).pipe(Effect.as(undefined)),
        ),
      );
    const held = yield* passes.usable(environmentId);
    const admitted = held === undefined ? undefined : yield* usePass(held);
    if (admitted !== undefined) return admitted;
    return yield* input.paired.pipe(
      Effect.catchIf(isVerificationCodeRequired, (error) =>
        Effect.gen(function* () {
          passes.rememberLockedRoute({ environmentId, ...(yield* input.route) });
          const shared = yield* passes.fromOtherWindows(environmentId);
          const sharedAdmitted = shared === undefined ? undefined : yield* usePass(shared);
          return sharedAdmitted ?? (yield* error);
        }),
      ),
    );
  });

  const openDpopSocket = Effect.fn("lockedHostAuthorization.openDpopSocket")(function* (
    environmentId: EnvironmentId,
    endpoint: Endpoint,
    connectionMethod: "relay" | "direct",
    pass: VerificationPass,
  ) {
    const descriptor = yield* verifyEndpoint({
      expectedEnvironmentId: environmentId,
      httpBaseUrl: endpoint.httpBaseUrl,
      connectionMethod,
    });
    const socketUrl = yield* resolveRemoteDpopWebSocketConnectionUrl({
      httpBaseUrl: endpoint.httpBaseUrl,
      wsBaseUrl: endpoint.wsBaseUrl,
      accessToken: pass.accessToken,
      createProof: (proof) =>
        signer.createProof(proof).pipe(
          Effect.mapError(
            () =>
              new ConnectionBlockedError({
                reason: "configuration",
                ...translatableDetail(msg("Could not create the websocket authorization proof.")),
              }),
          ),
        ),
      clientMetadata: presentation.metadata,
      connectionMethod,
    }).pipe(
      Effect.mapError((error: RemoteEnvironmentAuthError | ConnectionBlockedError) =>
        error._tag === "ConnectionBlockedError"
          ? error
          : mapRemoteDpopEnvironmentError(error, connectionMethod),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    return {
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: endpoint.httpBaseUrl,
      socketUrl,
      descriptor,
      httpAuthorization: {
        _tag: "Dpop",
        accessToken: pass.accessToken,
        expiresAtEpochMs: pass.expiresAtEpochMs,
        unlocked: true,
      },
    } satisfies AuthorizedRemoteEnvironment;
  });

  const relayEndpoint = (environmentId: EnvironmentId) =>
    authorization.authorizeDpopHttp({ expectedEnvironmentId: environmentId }).pipe(
      Effect.andThen(tokenStore.get(environmentId)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(credentialMissingError(environmentId)),
          onSome: (token) => Effect.succeed<Endpoint>(token.endpoint),
        }),
      ),
    );

  // Renewed by each request that uses it.
  const pairedDpop = { _tag: "Dpop", accessToken: "", expiresAtEpochMs: 0 } as const;

  return {
    ...authorization,
    authorizeBearer: (input) =>
      connect({
        environmentId: input.expectedEnvironmentId,
        paired: authorization.authorizeBearer(input),
        withPass: (pass) =>
          authorization.authorizeBearer({ ...input, bearerToken: pass.accessToken }).pipe(
            Effect.map((authorized) => ({
              ...authorized,
              httpAuthorization: { _tag: "Bearer", token: pass.accessToken, unlocked: true },
            })),
          ),
        route: Effect.succeed({
          httpBaseUrl: input.httpBaseUrl,
          httpAuthorization: { _tag: "Bearer", token: input.bearerToken },
          target: { _tag: "BearerConnectionTarget" },
        }),
      }),
    authorizeDirectDpop: (input) =>
      connect({
        environmentId: input.expectedEnvironmentId,
        paired: authorization.authorizeDirectDpop(input),
        withPass: (pass) => openDpopSocket(input.expectedEnvironmentId, input, "direct", pass),
        route: Effect.succeed({
          httpBaseUrl: input.httpBaseUrl,
          httpAuthorization: {
            ...pairedDpop,
            directConnection: { connectionId: input.connectionId, httpBaseUrl: input.httpBaseUrl },
          },
          target: { _tag: "BearerConnectionTarget" },
        }),
      }),
    authorizeDpop: (input) => {
      const direct = input.directEndpoint;
      const endpoint =
        direct === undefined ? relayEndpoint(input.expectedEnvironmentId) : Effect.succeed(direct);
      return connect({
        environmentId: input.expectedEnvironmentId,
        paired: authorization.authorizeDpop(input),
        withPass: (pass) =>
          Effect.flatMap(endpoint, (reached) =>
            openDpopSocket(
              input.expectedEnvironmentId,
              reached,
              direct === undefined ? "relay" : "direct",
              pass,
            ),
          ),
        route: Effect.map(endpoint, ({ httpBaseUrl }) => ({
          httpBaseUrl,
          httpAuthorization: pairedDpop,
          target: {
            _tag: direct === undefined ? "RelayConnectionTarget" : "BearerConnectionTarget",
          },
        })),
      });
    },
  } satisfies Authorization;
});
