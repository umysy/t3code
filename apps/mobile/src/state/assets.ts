import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  ASSET_URL_REUSE_MIN_TTL_MS,
  assetUrlStateFromResult,
  blockedAssetUrlState,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  EMPTY_ASSET_URL_ATOM,
  makeRevisionedAssetUrlFamily,
  resolveReusableAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react-native";
import { m } from "../i18n/messages";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { projectFaviconDatabaseCache } from "../lib/projectFaviconDatabaseCache";
import { type AssetUrlState, deriveAssetUrlState } from "./asset-url-state";
import { appAtomRegistry } from "./atom-registry";
import { environmentProjectCloneListAtom } from "./projectClones";
import { environmentSession, usePreparedConnection } from "./session";
import { useEnvironmentPresentation } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { useAtomQueryRunner } from "./use-atom-query-runner";

export type { AssetUrlFailureReason, AssetUrlState } from "./asset-url-state";

export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

export const projectFaviconUrlAtom = createProjectFaviconUrlAtomFamily({
  imageCache: projectFaviconDatabaseCache,
  createUrl: assetEnvironment.createUrl,
  preparedConnection: environmentSession.preparedConnectionValueAtom,
  projectClones: environmentProjectCloneListAtom,
});

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

/**
 * Pass `revision` for a host file whose bytes can change under the same path; each new
 * revision re-mints the URL so the image reloads.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const fileAccessSession = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const messages = useMessages();
  const fileEnvironment = useEnvironmentPresentation(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const blocked = blockedAssetUrlState(resource, fileAccess);
  const preparedConnection = usePreparedConnection(environmentId);
  const connectionPhase = fileEnvironment.presentation?.connection.phase ?? "available";
  const result = useAtomValue(
    blocked !== null || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision }),
  );
  const shared =
    blocked ??
    assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    );
  return deriveAssetUrlState({
    connectionPhase,
    shared: shared._tag === "Failure" && result.waiting ? { _tag: "Loading" } : shared,
  });
}

export function useAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const state = useAssetUrlState(environmentId, resource);
  return state._tag === "Success" ? state.url : null;
}

/** Explicit playback and sharing must reauthorize files that may have been replaced on disk. */
export function useRefreshAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): () => Promise<string | null> {
  const refresh = useRefreshAssetUrlSuccess(environmentId, resource);
  return async () => (await refresh())?.url ?? null;
}

/** {@link useRefreshAssetUrl} that also returns the server's file revision. */
export function useRefreshAssetUrlSuccess(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
) {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  return async () => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const state = assetUrlStateFromResult(
      await createUrl({ environmentId, input: { resource } }),
      httpBaseUrl,
    );
    return state._tag === "Success" ? state : null;
  };
}

/**
 * Tracks the connection session generation under which an asset atom's value was last
 * observed so a cached URL from before a reconnect is never reused after reconnect.
 */
const verifiedAssetGenerations = new WeakMap<
  object,
  { readonly generation: number; readonly baseUrl: string }
>();

function readCurrentSessionGeneration(environmentId: EnvironmentId): number | null {
  const atom = environmentCatalog.sessionGenerationAtom(environmentId);
  if (atom === null || atom === undefined) return null;
  return appAtomRegistry.get(atom);
}

function peekReusableAssetStateForBaseUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  httpBaseUrl: string,
) {
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const current = appAtomRegistry.get(atom);
  const reusable = resolveReusableAssetUrl(
    current,
    httpBaseUrl,
    Date.now(),
    ASSET_URL_REUSE_MIN_TTL_MS,
  );
  if (reusable === null) return null;
  const generation = readCurrentSessionGeneration(environmentId);
  if (generation !== null) {
    const verified = verifiedAssetGenerations.get(current);
    if (
      verified !== undefined &&
      (verified.generation !== generation || verified.baseUrl !== httpBaseUrl)
    ) {
      return null;
    }
    if (verified === undefined) {
      verifiedAssetGenerations.set(current, { generation, baseUrl: httpBaseUrl });
    }
  }
  return reusable;
}

/** Host filesystem paths can change on disk at any time under the same path. */
export function isMutableAssetResource(resource: AssetResource): boolean {
  return (
    resource._tag === "media-file" ||
    resource._tag === "workspace-file" ||
    resource._tag === "draft-workspace-file"
  );
}

function peekReusableAssetState(
  environmentId: EnvironmentId,
  resource: AssetResource,
): Extract<AssetUrlState, { readonly _tag: "Success" }> | null {
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  if (connection._tag === "None") return null;
  return peekReusableAssetStateForBaseUrl(environmentId, resource, connection.value.httpBaseUrl);
}

/** Non-subscribing peek for an already-authorized session-current asset URL. */
export function peekReusableAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
): string | null {
  return peekReusableAssetState(environmentId, resource)?.url ?? null;
}

/**
 * Reuses an already-minted valid URL for the current connection session when available,
 * avoiding a redundant WebSocket round-trip on preview open or playback start.
 * Falls back to minting on cache miss, near-expiry, reconnect, or `forceRefresh`.
 */
export async function resolveAssetUrlSuccess(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
  options?: { readonly forceRefresh?: boolean },
): Promise<Extract<AssetUrlState, { readonly _tag: "Success" }> | null> {
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  const initialConnection = appAtomRegistry.get(connectionAtom);
  if (initialConnection._tag === "None") return null;
  if (options?.forceRefresh !== true) {
    const cached = peekReusableAssetStateForBaseUrl(
      environmentId,
      resource,
      initialConnection.value.httpBaseUrl,
    );
    if (cached !== null) return cached;
  }
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const generationBefore = readCurrentSessionGeneration(environmentId);
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "asset url",
    refresh: options?.forceRefresh === true,
    reportFailure: false,
    ...(signal ? { signal } : {}),
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  // A route or session can change while the query runs; resolve against the connection now current.
  const connection = appAtomRegistry.get(connectionAtom);
  if (connection._tag === "None") return null;
  const generationAfter = readCurrentSessionGeneration(environmentId);
  if (
    generationBefore !== null &&
    generationAfter !== null &&
    generationBefore !== generationAfter
  ) {
    return null;
  }
  if (generationAfter !== null) {
    verifiedAssetGenerations.set(result, {
      generation: generationAfter,
      baseUrl: connection.value.httpBaseUrl,
    });
  }
  const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
  return state._tag === "Success" ? state : null;
}

export async function resolveAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
  options?: { readonly forceRefresh?: boolean },
): Promise<string | null> {
  return (await resolveAssetUrlSuccess(environmentId, resource, signal, options))?.url ?? null;
}

/** Reuses a valid session-current URL first, minting fresh only on miss, expiry, or forceRefresh. */
export function useResolveAssetUrlSuccess(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
) {
  const connection = usePreparedConnection(environmentId);
  return async (options?: { readonly forceRefresh?: boolean }) => {
    if (environmentId === null || resource === null || connection._tag === "None") return null;
    return resolveAssetUrlSuccess(environmentId, resource, undefined, options).catch(() => null);
  };
}

/**
 * {@link useRefreshAssetUrl} for async tasks that resolve several resources at once. Resolves
 * null without a connection and rejects with the server's error when it refuses the URL.
 */
export async function refreshAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
): Promise<string | null> {
  return resolveAssetUrl(environmentId, resource, signal, { forceRefresh: true });
}

export interface AuthorizedAssetUrl {
  readonly url: string;
  readonly authorizedAt: number;
}

interface FreshAssetUrlKey {
  readonly environmentId: EnvironmentId | null;
  readonly resource: AssetResource;
  /** A reconnect changes the base URL, and any URL minted against the old one is unusable. */
  readonly httpBaseUrl: string | null;
  /** Bumped by Retry so a file replaced on disk is reauthorized. */
  readonly revision: number;
}

class AssetUrlUnavailableError extends Schema.TaggedError<AssetUrlUnavailableError>()(
  "AssetUrlUnavailableError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

// Plain-object keys compare structurally (Effect `Equal`/`Hash`).
const freshAssetUrlFamily = Atom.family((key: FreshAssetUrlKey) =>
  Atom.make(
    Effect.tryPromise({
      try: async (signal) =>
        key.environmentId === null
          ? null
          : await resolveAssetUrl(key.environmentId, key.resource, signal, {
              forceRefresh: key.revision > 0,
            }).catch(() => null),
      catch: (cause) =>
        new AssetUrlUnavailableError({
          message: errorDisplayMessage(cause, m) ?? m(msg("The attachment is unavailable.")),
          cause,
        }),
    }).pipe(
      Effect.flatMap((url) =>
        url
          ? Effect.map(Clock.currentTimeMillis, (authorizedAt): AuthorizedAssetUrl => ({
              url,
              authorizedAt,
            }))
          : Effect.fail(
              new AssetUrlUnavailableError({
                message: m(msg("Reconnect to this environment and try again.")),
              }),
            ),
      ),
    ),
  ).pipe(Atom.withLabel("fresh-asset-url")),
);

const noFreshAssetUrl = Atom.make(
  AsyncResult.initial<AuthorizedAssetUrl, AssetUrlUnavailableError>(),
).pipe(Atom.withLabel("fresh-asset-url:none"));
const noSessionGeneration = Atom.make(0);

/**
 * A signed URL minted when the reader mounts, not a cached one: cached links can
 * expire while the client is suspended.
 */
export function useFreshAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision: number,
): AsyncResult.AsyncResult<AuthorizedAssetUrl, Error> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const atom =
    resource === null
      ? noFreshAssetUrl
      : freshAssetUrlFamily({ environmentId, resource, httpBaseUrl, revision });
  // Minting fails at once while the environment is unreachable; mint again once a new session is
  // up instead of keeping the error until Retry.
  const sessionGeneration =
    environmentId === null
      ? noSessionGeneration
      : environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    if (AsyncResult.isFailure(appAtomRegistry.get(atom))) appAtomRegistry.refresh(atom);
  });
  return useAtomValue(atom);
}
