import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  assetUrlStateFromResult,
  blockedAssetUrlState,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  EMPTY_ASSET_URL_ATOM,
  makeRevisionedAssetUrlFamily,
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

const PREVIEW_URL_CACHE_TTL_MS = 5 * 60_000;
const PREVIEW_URL_CACHE_MAX_ENTRIES = 256;

type PreviewUrlCacheEntry = {
  readonly url: string;
  readonly expiresAt: number;
};

const previewUrlCache = new Map<string, PreviewUrlCacheEntry>();
type InFlightPreviewUrlRefresh = {
  readonly controller: AbortController;
  readonly promise: Promise<string | null>;
  readers: number;
  settled: boolean;
};

const inFlightPreviewUrlRefreshes = new Map<string, InFlightPreviewUrlRefresh>();

function previewUrlKey(environmentId: EnvironmentId, resource: AssetResource): string {
  // Attachment metadata can differ between an inline image and a document viewer
  // (for example, the latter adds `disposition`). The attachment ID is the stable
  // identity used by the asset route, so keep one URL for both readers.
  const identity =
    resource._tag === "attachment"
      ? { _tag: resource._tag, attachmentId: resource.attachmentId }
      : resource;
  return JSON.stringify([environmentId, identity]);
}

function rememberPreviewUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  state: Extract<AssetUrlState, { readonly _tag: "Success" }>,
): void {
  const key = previewUrlKey(environmentId, resource);
  previewUrlCache.delete(key);
  previewUrlCache.set(key, { url: state.url, expiresAt: state.expiresAt });
  while (previewUrlCache.size > PREVIEW_URL_CACHE_MAX_ENTRIES) {
    const oldest = previewUrlCache.keys().next().value;
    if (oldest === undefined) break;
    previewUrlCache.delete(oldest);
  }
}

/** Returns a still-authorized URL already used by an inline media reader. */
export function peekAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  httpBaseUrl?: string | null,
): string | null {
  const key = previewUrlKey(environmentId, resource);
  const cached = previewUrlCache.get(key);
  if (cached === undefined) return null;
  if (cached.expiresAt - Date.now() <= PREVIEW_URL_CACHE_TTL_MS) {
    previewUrlCache.delete(key);
    return null;
  }
  if (httpBaseUrl !== undefined) {
    if (httpBaseUrl === null) return null;
    try {
      if (new URL(cached.url).origin !== new URL(httpBaseUrl).origin) {
        previewUrlCache.delete(key);
        return null;
      }
    } catch {
      previewUrlCache.delete(key);
      return null;
    }
  } else {
    const connection = appAtomRegistry.get(
      environmentSession.preparedConnectionValueAtom(environmentId),
    );
    if (connection._tag === "Some") {
      try {
        if (new URL(cached.url).origin !== new URL(connection.value.httpBaseUrl).origin) {
          previewUrlCache.delete(key);
          return null;
        }
      } catch {
        previewUrlCache.delete(key);
        return null;
      }
    }
  }
  previewUrlCache.delete(key);
  previewUrlCache.set(key, cached);
  return cached.url;
}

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
  if (environmentId !== null && resource !== null && shared._tag === "Success") {
    rememberPreviewUrl(environmentId, resource, shared);
  }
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
    if (state._tag === "Success") rememberPreviewUrl(environmentId, resource, state);
    return state._tag === "Success" ? state.url : null;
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
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
  const key = previewUrlKey(environmentId, resource);
  let refresh = inFlightPreviewUrlRefreshes.get(key);
  if (refresh?.controller.signal.aborted) {
    inFlightPreviewUrlRefreshes.delete(key);
    refresh = undefined;
  }
  if (refresh === undefined) {
    const controller = new AbortController();
    const promise = refreshAssetUrlImpl(environmentId, resource, controller.signal);
    refresh = { controller, promise, readers: 0, settled: false };
    inFlightPreviewUrlRefreshes.set(key, refresh);
    void promise.then(
      () => {
        refresh!.settled = true;
        if (inFlightPreviewUrlRefreshes.get(key) === refresh)
          inFlightPreviewUrlRefreshes.delete(key);
      },
      () => {
        refresh!.settled = true;
        if (inFlightPreviewUrlRefreshes.get(key) === refresh)
          inFlightPreviewUrlRefreshes.delete(key);
      },
    );
  }
  return await awaitSharedPreviewRefresh(refresh, signal);
}

async function awaitSharedPreviewRefresh(
  refresh: InFlightPreviewUrlRefresh,
  signal?: AbortSignal,
): Promise<string | null> {
  refresh.readers += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    refresh.readers -= 1;
    if (refresh.readers === 0 && !refresh.settled) refresh.controller.abort();
  };
  if (signal?.aborted) {
    release();
    throw new Error("Asset URL refresh was aborted");
  }
  const result = refresh.promise.finally(release);
  if (!signal) return result;
  let abort: (() => void) | undefined;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => {
      release();
      reject(new Error("Asset URL refresh was aborted"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([result, canceled]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function refreshAssetUrlImpl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
): Promise<string | null> {
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "asset url",
    refresh: true,
    reportFailure: false,
    ...(signal ? { signal } : {}),
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  // A route can change while the query runs; resolve against the connection now current.
  const connection = appAtomRegistry.get(connectionAtom);
  if (connection._tag === "None") return null;
  const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
  if (state._tag === "Success") rememberPreviewUrl(environmentId, resource, state);
  return state._tag === "Success" ? state.url : null;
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
          : key.revision === 0
            ? (peekAssetUrl(key.environmentId, key.resource, key.httpBaseUrl) ??
              (await refreshAssetUrl(key.environmentId, key.resource, signal).catch(() => null)))
            : await refreshAssetUrl(key.environmentId, key.resource, signal).catch(() => null),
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
