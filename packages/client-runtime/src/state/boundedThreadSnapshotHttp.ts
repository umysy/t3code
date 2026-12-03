import type { ThreadId } from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient } from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";
import {
  elapsedMillis,
  environmentSyncCycleMeta,
  estimateJsonUtf8Bytes,
  isSyncDiagnosticsEnabled,
  logSyncMilestone,
} from "./syncDiagnostics.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const DEFAULT_BOUNDED_THREAD_SNAPSHOT_TIMEOUT_MS = 6_000;

export const fetchEnvironmentBoundedThreadSnapshot = Effect.fn(
  "clientRuntime.state.fetchEnvironmentBoundedThreadSnapshot",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
  readonly timeoutMs?: number;
}) {
  const diagnosticsEnabled = yield* isSyncDiagnosticsEnabled;
  const startedAt = diagnosticsEnabled ? yield* Clock.monotonicTimeNanos : 0n;
  const endpoint = {
    params: { threadId: input.threadId },
    query: {
      compactTurnItems: "1",
      dedupeBodies: "1",
      compactIds: "1",
      deferWork: "1",
    },
  };
  const raw = yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadBoundedSnapshot(endpoint),
    timeoutMs: input.timeoutMs ?? DEFAULT_BOUNDED_THREAD_SNAPSHOT_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.threadBoundedSnapshot({
        ...endpoint,
        headers: withOrchestrationProtocolHeader(headers),
      }),
  });
  const decodedAt = diagnosticsEnabled ? yield* Clock.monotonicTimeNanos : 0n;
  const { turnItemsOmitLocalVisible, ...snapshot } = raw;
  const result = {
    ...snapshot,
    projection: boundedSnapshotProjection({ ...snapshot, turnItemsOmitLocalVisible }),
  };
  if (diagnosticsEnabled) {
    const projectedAt = yield* Clock.monotonicTimeNanos;
    yield* logSyncMilestone("thread.http.decode", () => ({
      environmentId: input.prepared.environmentId,
      label: input.prepared.label,
      threadId: input.threadId,
      sequence: result.snapshotSequence,
      turnItems: result.projection.turnItems.length,
      visibleTurnItems: result.projection.visibleTurnItems.length,
      hasMoreHistory: result.hasMoreHistory,
      httpDecodeMs: elapsedMillis(startedAt, decodedAt),
      projectionMs: elapsedMillis(decodedAt, projectedAt),
      totalMs: elapsedMillis(startedAt, projectedAt),
      payloadBytes: estimateJsonUtf8Bytes(raw),
      ...environmentSyncCycleMeta(input.prepared.environmentId, projectedAt),
    }));
  }
  return result;
});

/**
 * A structured EnvironmentResourceNotFoundError means the thread is missing. Any other failure
 * leaves the snapshot to the socket.
 */
export const layer: Layer.Layer<
  ThreadSnapshotLoader.ThreadSnapshotLoader,
  never,
  HttpClient.HttpClient
> = Layer.effect(
  ThreadSnapshotLoader.ThreadSnapshotLoader,
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );
    return ThreadSnapshotLoader.ThreadSnapshotLoader.of({
      load: Effect.fn("ThreadSnapshotLoader.load")(function (
        prepared: PreparedConnection,
        threadId: ThreadId,
      ) {
        return fetchEnvironmentBoundedThreadSnapshot({
          prepared,
          threadId,
          signer,
          remoteAuthorization,
        }).pipe(
          Effect.map((bounded): ThreadSnapshotLoader.ThreadSnapshotLoadResult => ({
            _tag: "present",
            snapshot: {
              snapshotSequence: bounded.snapshotSequence,
              projection: bounded.projection,
              latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
            },
            history: {
              historyCursor: bounded.historyCursor,
              hasMoreHistory: bounded.hasMoreHistory,
              latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
            },
          })),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.catchTags({
            EnvironmentResourceNotFoundError: () =>
              Effect.logDebug(
                "Bounded thread snapshot not found over HTTP; treating the thread as deleted.",
              ).pipe(
                Effect.annotateLogs({ threadId }),
                Effect.as({
                  _tag: "missing",
                } satisfies ThreadSnapshotLoader.ThreadSnapshotLoadResult),
              ),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Could not load the bounded thread snapshot over HTTP; using the socket snapshot instead.",
            ).pipe(
              Effect.annotateLogs({ threadId, cause: Cause.pretty(cause) }),
              Effect.as({
                _tag: "unavailable",
              } satisfies ThreadSnapshotLoader.ThreadSnapshotLoadResult),
            ),
          ),
        );
      }),
    });
  }),
);
