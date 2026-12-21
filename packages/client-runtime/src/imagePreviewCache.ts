import {
  observeFetchResponseTransfer,
  sharedTransferSpeedEstimator,
  type TransferSpeedEstimator,
} from "./transferSpeed.ts";

const CACHE_KEY_PREFIX = "v1|";
const BROWSER_CACHE_NAME = "t3code-media-preview-v1";
const SYNTHETIC_CACHE_ORIGIN = "https://t3code-media-cache.invalid/";
const DEFAULT_MAX_MEMORY_ENTRIES = 64;
const DEFAULT_MAX_MEMORY_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_PERSISTENT_ENTRIES = 128;
export const DEFAULT_MAX_SINGLE_ENTRY_BYTES = 4 * 1024 * 1024;

export interface ScopedImageCacheKeyInput {
  readonly environmentId: string;
  readonly accountScope?: string | null | undefined;
  readonly resourceKey: string;
  readonly revision?: string | null | undefined;
  readonly variant: string;
}

export interface CachedImageEntry {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

export interface ScopedImageCacheFetchResult extends CachedImageEntry {
  readonly fromCache: boolean;
  readonly objectUrl?: string | undefined;
}

export interface CrossSessionImageCacheCleanupEvent {
  readonly scope: "all" | "environment" | "account" | "resource";
  readonly environmentId?: string | undefined;
  readonly accountScope?: string | undefined;
  readonly resourceKey?: string | undefined;
}

function encodePart(value: string): string {
  return encodeURIComponent(value.trim());
}

/**
 * Builds a deterministic, credential-free cache key isolated by environment, account scope,
 * resource identity, revision, and requested preview variant. Signed URLs and auth tokens
 * must never be passed into this key.
 */
export function buildScopedImageCacheKey(input: ScopedImageCacheKeyInput): string {
  const env = encodePart(input.environmentId);
  const acct = encodePart(
    input.accountScope && input.accountScope.trim().length > 0 ? input.accountScope : "default",
  );
  const res = encodePart(input.resourceKey);
  const rev = encodePart(
    input.revision && input.revision.trim().length > 0 ? input.revision : "immutable",
  );
  const variant = encodePart(input.variant);
  return `${CACHE_KEY_PREFIX}env:${env}|acct:${acct}|res:${res}|rev:${rev}|var:${variant}`;
}

export function scopedImageKeyMatchesEnvironment(key: string, environmentId: string): boolean {
  return key.startsWith(`${CACHE_KEY_PREFIX}env:${encodePart(environmentId)}|`);
}

export function scopedImageKeyMatchesAccount(key: string, accountScope: string): boolean {
  return key.includes(`|acct:${encodePart(accountScope)}|`);
}

export function scopedImageKeyMatchesResource(
  key: string,
  environmentId: string,
  resourceKey: string,
): boolean {
  return (
    scopedImageKeyMatchesEnvironment(key, environmentId) &&
    key.includes(`|res:${encodePart(resourceKey)}|`)
  );
}

interface MemoryRecord {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  objectUrl: string | null;
}

interface InFlightFetch {
  readonly controller: AbortController;
  readonly promise: Promise<CachedImageEntry | null>;
  waiters: number;
  invalidated: boolean;
}

interface CacheStorageLike {
  open: (cacheName: string) => Promise<{
    match: (request: string) => Promise<Response | undefined>;
    put: (request: string, response: Response) => Promise<void>;
    delete: (request: string) => Promise<boolean>;
    keys: () => Promise<ReadonlyArray<{ readonly url: string }>>;
  }>;
  delete: (cacheName: string) => Promise<boolean>;
}

function getBrowserCacheStorage(): CacheStorageLike | null {
  const candidate = (globalThis as { readonly caches?: CacheStorageLike }).caches;
  if (candidate && typeof candidate.open === "function" && typeof candidate.delete === "function") {
    return candidate;
  }
  return null;
}

function syntheticCacheUrl(key: string): string {
  return `${SYNTHETIC_CACHE_ORIGIN}${encodeURIComponent(key)}`;
}

function keyFromSyntheticCacheUrl(url: string): string | null {
  if (!url.startsWith(SYNTHETIC_CACHE_ORIGIN)) return null;
  try {
    return decodeURIComponent(url.slice(SYNTHETIC_CACHE_ORIGIN.length));
  } catch {
    return null;
  }
}

export interface CrossSessionImageCache {
  readonly peekMemory: (key: string) => CachedImageEntry | null;
  readonly peekObjectUrl: (key: string) => string | null;
  readonly get: (key: string) => Promise<CachedImageEntry | null>;
  readonly getObjectUrl: (key: string) => Promise<string | null>;
  readonly put: (key: string, entry: CachedImageEntry) => Promise<void>;
  readonly fetchAndCache: (input: {
    readonly key: string;
    readonly signedUrl: string;
    readonly signal?: AbortSignal | undefined;
    readonly environmentId?: string | null | undefined;
    readonly createObjectUrl?: boolean | undefined;
    readonly priority?: "foreground" | "prefetch" | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly estimator?: TransferSpeedEstimator | undefined;
  }) => Promise<ScopedImageCacheFetchResult | null>;
  readonly clearEnvironment: (environmentId: string) => Promise<void>;
  readonly clearAccount: (accountScope: string) => Promise<void>;
  readonly clearResource: (environmentId: string, resourceKey: string) => Promise<void>;
  readonly clearAll: () => Promise<void>;
  readonly registerCleanupListener: (
    listener: (event: CrossSessionImageCacheCleanupEvent) => void | Promise<void>,
  ) => () => void;
  readonly activeForegroundCount: () => number;
  readonly subscribeForegroundIdle: (listener: () => void) => () => void;
  readonly stats: () => {
    readonly entries: number;
    readonly bytes: number;
    readonly inFlight: number;
  };
}

export function createCrossSessionImageCache(options?: {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxPersistentEntries?: number;
  readonly maxSingleEntryBytes?: number;
  readonly cacheName?: string;
  readonly useBrowserCacheStorage?: boolean;
}): CrossSessionImageCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_MEMORY_BYTES;
  const maxPersistentEntries = options?.maxPersistentEntries ?? DEFAULT_MAX_PERSISTENT_ENTRIES;
  const maxSingleEntryBytes = options?.maxSingleEntryBytes ?? DEFAULT_MAX_SINGLE_ENTRY_BYTES;
  const cacheName = options?.cacheName ?? BROWSER_CACHE_NAME;
  const useBrowserStorage = options?.useBrowserCacheStorage ?? true;

  const memory = new Map<string, MemoryRecord>();
  let memoryBytes = 0;
  const inFlight = new Map<string, InFlightFetch>();
  const cleanupListeners = new Set<
    (event: CrossSessionImageCacheCleanupEvent) => void | Promise<void>
  >();
  let foregroundFetches = 0;
  const foregroundIdleListeners = new Set<() => void>();

  const beginForeground = () => {
    foregroundFetches += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      foregroundFetches = Math.max(0, foregroundFetches - 1);
      if (foregroundFetches === 0) {
        for (const listener of foregroundIdleListeners) {
          try {
            listener();
          } catch {
            // Best-effort wakeup for paused prefetchers.
          }
        }
      }
    };
  };

  const openPersistentCache = async () => {
    if (!useBrowserStorage) return null;
    const storage = getBrowserCacheStorage();
    if (!storage) return null;
    try {
      return await storage.open(cacheName);
    } catch {
      return null;
    }
  };

  const revokeRecord = (record: MemoryRecord) => {
    if (
      record.objectUrl !== null &&
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      URL.revokeObjectURL(record.objectUrl);
      record.objectUrl = null;
    }
  };

  const toStandaloneBlobPart = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    if (
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
    ) {
      return bytes as Uint8Array<ArrayBuffer>;
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy;
  };

  const ensureObjectUrl = (record: MemoryRecord): string | null => {
    if (record.objectUrl !== null) return record.objectUrl;
    if (
      typeof Blob === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return null;
    }
    record.objectUrl = URL.createObjectURL(
      new Blob([toStandaloneBlobPart(record.bytes)], { type: record.mimeType }),
    );
    return record.objectUrl;
  };

  const deleteMemoryKey = (key: string) => {
    const existing = memory.get(key);
    if (!existing) return;
    memory.delete(key);
    memoryBytes -= existing.bytes.byteLength;
    revokeRecord(existing);
  };

  const putMemory = (key: string, entry: CachedImageEntry): MemoryRecord | null => {
    const size = entry.bytes.byteLength;
    if (size <= 0 || size > maxSingleEntryBytes || size > maxBytes) return null;
    deleteMemoryKey(key);
    while (memory.size >= maxEntries || memoryBytes + size > maxBytes) {
      const oldestKey = memory.keys().next().value;
      if (oldestKey === undefined) break;
      deleteMemoryKey(oldestKey);
    }
    const record: MemoryRecord = {
      bytes: entry.bytes,
      mimeType: entry.mimeType,
      objectUrl: null,
    };
    memory.set(key, record);
    memoryBytes += size;
    return record;
  };

  const touchMemory = (key: string): MemoryRecord | null => {
    const hit = memory.get(key);
    if (!hit) return null;
    memory.delete(key);
    memory.set(key, hit);
    return hit;
  };

  const notifyCleanup = async (event: CrossSessionImageCacheCleanupEvent) => {
    await Promise.allSettled(
      [...cleanupListeners].map((listener) => Promise.resolve(listener(event))),
    );
  };

  const abortMatchingInFlight = (predicate: (key: string) => boolean) => {
    for (const [key, state] of inFlight) {
      if (!predicate(key)) continue;
      state.invalidated = true;
      state.controller.abort();
      inFlight.delete(key);
    }
  };

  const purgePersistentMatching = async (predicate: (key: string) => boolean) => {
    const cache = await openPersistentCache();
    if (!cache) return;
    try {
      const requests = await cache.keys();
      await Promise.allSettled(
        requests.map((req) => {
          const decodedKey = keyFromSyntheticCacheUrl(req.url);
          if (decodedKey !== null && predicate(decodedKey)) {
            return cache.delete(req.url);
          }
          return Promise.resolve(false);
        }),
      );
    } catch {
      // Best-effort persistent purge.
    }
  };

  const get = async (key: string): Promise<CachedImageEntry | null> => {
    const mem = touchMemory(key);
    if (mem) return { bytes: mem.bytes, mimeType: mem.mimeType };
    const cache = await openPersistentCache();
    if (!cache) return null;
    try {
      const matched = await cache.match(syntheticCacheUrl(key));
      if (!matched) return null;
      const buf = new Uint8Array(await matched.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > maxSingleEntryBytes) {
        void cache.delete(syntheticCacheUrl(key)).catch(() => undefined);
        return null;
      }
      const mimeType = matched.headers.get("content-type") ?? "application/octet-stream";
      putMemory(key, { bytes: buf, mimeType });
      return { bytes: buf, mimeType };
    } catch {
      return null;
    }
  };

  const persistToBrowserCache = async (key: string, entry: CachedImageEntry): Promise<void> => {
    const cache = await openPersistentCache();
    if (!cache || typeof Response === "undefined") return;
    try {
      await cache.put(
        syntheticCacheUrl(key),
        new Response(toStandaloneBlobPart(entry.bytes), {
          status: 200,
          headers: {
            "Content-Type": entry.mimeType,
            "Cache-Control": "private, max-age=3600",
          },
        }),
      );
      const keys = await cache.keys();
      if (keys.length > maxPersistentEntries) {
        const overflow = keys.length - maxPersistentEntries;
        await Promise.allSettled(keys.slice(0, overflow).map((req) => cache.delete(req.url)));
      }
    } catch {
      // Quota or private browsing restrictions must not break image rendering.
    }
  };

  const put = async (key: string, entry: CachedImageEntry): Promise<void> => {
    if (entry.bytes.byteLength <= 0 || entry.bytes.byteLength > maxSingleEntryBytes) return;
    putMemory(key, entry);
    await persistToBrowserCache(key, entry);
  };

  const getObjectUrl = async (key: string): Promise<string | null> => {
    const mem = touchMemory(key);
    if (mem) return ensureObjectUrl(mem);
    const entry = await get(key);
    if (!entry) return null;
    const loaded = memory.get(key);
    return loaded ? ensureObjectUrl(loaded) : null;
  };

  const fetchAndCache: CrossSessionImageCache["fetchAndCache"] = async (input) => {
    if (input.signal?.aborted) return null;
    const cached = await get(input.key);
    if (input.signal?.aborted) return null;
    if (cached !== null) {
      const record = memory.get(input.key);
      return {
        ...cached,
        fromCache: true,
        ...(input.createObjectUrl && record
          ? { objectUrl: ensureObjectUrl(record) ?? undefined }
          : {}),
      };
    }

    const endForeground = input.priority === "foreground" ? beginForeground() : null;
    let state = inFlight.get(input.key);
    if (!state) {
      const controller = new AbortController();
      const doFetch = input.fetchImpl ?? fetch;
      const fetchState: InFlightFetch = {
        controller,
        waiters: 0,
        invalidated: false,
        promise: Promise.resolve(null),
      };
      const promise = (async (): Promise<CachedImageEntry | null> => {
        try {
          const requestStartedAt = globalThis.performance.now();
          const fetchInit: RequestInit & { priority?: "high" | "low" } = {
            signal: controller.signal,
            ...(input.priority === "prefetch"
              ? { priority: "low" }
              : input.priority === "foreground"
                ? { priority: "high" }
                : {}),
          };
          const response = await doFetch(input.signedUrl, fetchInit);
          const headersReceivedAt = globalThis.performance.now();
          if (
            !response.ok ||
            Number(response.headers.get("content-length")) >
              Math.min(maxSingleEntryBytes, maxBytes) ||
            /(?:^|,)\s*(?:no-store|no-cache)\s*(?:,|$)/i.test(
              response.headers.get("cache-control") ?? "",
            )
          ) {
            void response.body?.cancel().catch(() => undefined);
            return null;
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          const bodyCompletedAt = globalThis.performance.now();
          observeFetchResponseTransfer({
            url: input.signedUrl,
            response,
            bodyBytesRead: bytes.byteLength,
            requestStartedAt,
            headersReceivedAt,
            bodyCompletedAt,
            environmentId: input.environmentId,
            source: "scoped-image-cache-fetch",
            estimator: input.estimator ?? sharedTransferSpeedEstimator,
          });
          if (controller.signal.aborted || fetchState.invalidated) return null;
          const mimeType =
            response.headers.get("content-type")?.split(";", 1)[0]?.trim() ||
            "application/octet-stream";
          const entry: CachedImageEntry = { bytes, mimeType };
          // Populate memory synchronously and persist to browser CacheStorage in the background
          // so first paint never stalls behind IndexedDB/CacheStorage disk I/O.
          putMemory(input.key, entry);
          if (entry.bytes.byteLength > 0 && entry.bytes.byteLength <= maxSingleEntryBytes) {
            void persistToBrowserCache(input.key, entry);
          }
          return entry;
        } catch {
          return null;
        } finally {
          if (inFlight.get(input.key) === fetchState) {
            inFlight.delete(input.key);
          }
        }
      })();
      (fetchState as { promise: Promise<CachedImageEntry | null> }).promise = promise;
      inFlight.set(input.key, fetchState);
      state = fetchState;
    }

    state.waiters += 1;
    let detached = false;
    const onAbort = () => {
      if (detached) return;
      detached = true;
      state.waiters -= 1;
      if (state.waiters <= 0) {
        state.controller.abort();
        if (inFlight.get(input.key) === state) inFlight.delete(input.key);
      }
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const entry = await state.promise;
      if (input.signal?.aborted || state.invalidated || entry === null) return null;
      const record = memory.get(input.key);
      return {
        ...entry,
        fromCache: false,
        ...(input.createObjectUrl && record
          ? { objectUrl: ensureObjectUrl(record) ?? undefined }
          : {}),
      };
    } finally {
      endForeground?.();
      input.signal?.removeEventListener("abort", onAbort);
      if (!detached) {
        detached = true;
        state.waiters -= 1;
      }
    }
  };

  return {
    peekMemory: (key) => {
      const hit = touchMemory(key);
      return hit ? { bytes: hit.bytes, mimeType: hit.mimeType } : null;
    },
    peekObjectUrl: (key) => {
      const hit = touchMemory(key);
      return hit ? ensureObjectUrl(hit) : null;
    },
    get,
    getObjectUrl,
    put,
    fetchAndCache,
    clearEnvironment: async (environmentId) => {
      const match = (key: string) => scopedImageKeyMatchesEnvironment(key, environmentId);
      abortMatchingInFlight(match);
      for (const key of memory.keys()) {
        if (match(key)) deleteMemoryKey(key);
      }
      await purgePersistentMatching(match);
      await notifyCleanup({ scope: "environment", environmentId });
    },
    clearAccount: async (accountScope) => {
      const match = (key: string) => scopedImageKeyMatchesAccount(key, accountScope);
      abortMatchingInFlight(match);
      for (const key of memory.keys()) {
        if (match(key)) deleteMemoryKey(key);
      }
      await purgePersistentMatching(match);
      await notifyCleanup({ scope: "account", accountScope });
    },
    clearResource: async (environmentId, resourceKey) => {
      const match = (key: string) => scopedImageKeyMatchesResource(key, environmentId, resourceKey);
      abortMatchingInFlight(match);
      for (const key of memory.keys()) {
        if (match(key)) deleteMemoryKey(key);
      }
      await purgePersistentMatching(match);
      await notifyCleanup({ scope: "resource", environmentId, resourceKey });
    },
    clearAll: async () => {
      abortMatchingInFlight(() => true);
      for (const key of memory.keys()) {
        deleteMemoryKey(key);
      }
      const storage = useBrowserStorage ? getBrowserCacheStorage() : null;
      if (storage) {
        await storage.delete(cacheName).catch(() => false);
      }
      await notifyCleanup({ scope: "all" });
    },
    registerCleanupListener: (listener) => {
      cleanupListeners.add(listener);
      return () => {
        cleanupListeners.delete(listener);
      };
    },
    activeForegroundCount: () => foregroundFetches,
    subscribeForegroundIdle: (listener) => {
      foregroundIdleListeners.add(listener);
      return () => {
        foregroundIdleListeners.delete(listener);
      };
    },
    stats: () => ({
      entries: memory.size,
      bytes: memoryBytes,
      inFlight: inFlight.size,
    }),
  };
}

export const sharedCrossSessionImageCache = createCrossSessionImageCache();

export function* nearbyMediaRows(length: number, first: number, last: number, radius = 8) {
  if (first < 0 || first > last || last >= length) return;
  for (let index = Math.max(0, first - radius); index < first; index++) yield index;
  for (let index = last + 1; index < Math.min(length, last + 1 + radius); index++) yield index;
}

export type MediaScrollDirection = "up" | "down" | "idle";

export interface PrefetchableMediaItem {
  readonly key: string;
  readonly index: number;
}

export interface DirectionalMediaPrefetcher {
  readonly updateViewport: (input: {
    readonly items: ReadonlyArray<PrefetchableMediaItem>;
    readonly firstVisibleIndex: number;
    readonly lastVisibleIndex: number;
    readonly prefetch: (item: PrefetchableMediaItem, signal: AbortSignal) => Promise<void>;
  }) => {
    readonly direction: MediaScrollDirection;
    readonly scheduledKeys: ReadonlyArray<string>;
    readonly cancelledKeys: ReadonlyArray<string>;
  };
  readonly resume: () => void;
  readonly cancelAll: () => void;
  readonly resetCompleted: (prefix?: string) => void;
  readonly activeCount: () => number;
}

export function createDirectionalMediaPrefetcher(options?: {
  readonly maxAhead?: number;
  readonly maxBehind?: number;
  readonly maxConcurrency?: number;
  readonly maxCompletedKeys?: number;
  readonly idleDelayMs?: number;
  readonly isForegroundBusy?: () => boolean;
}): DirectionalMediaPrefetcher {
  const maxAhead = Math.max(0, options?.maxAhead ?? 3);
  const maxBehind = Math.max(0, options?.maxBehind ?? 1);
  const maxConcurrency = Math.max(1, options?.maxConcurrency ?? 2);
  const maxCompletedKeys = Math.max(16, options?.maxCompletedKeys ?? 256);
  const idleDelayMs = Math.max(0, options?.idleDelayMs ?? 0);
  const isForegroundBusy = options?.isForegroundBusy;

  let lastFirstVisible: number | null = null;
  let lastLastVisible: number | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const active = new Map<string, AbortController>();
  const pendingQueue: Array<{
    readonly item: PrefetchableMediaItem;
    readonly prefetch: (item: PrefetchableMediaItem, signal: AbortSignal) => Promise<void>;
  }> = [];
  const completed = new Set<string>();

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const markCompleted = (key: string) => {
    completed.delete(key);
    while (completed.size >= maxCompletedKeys) {
      const oldest = completed.keys().next().value;
      if (oldest === undefined) break;
      completed.delete(oldest);
    }
    completed.add(key);
  };

  const pump = () => {
    if (isForegroundBusy?.()) return;
    while (active.size < maxConcurrency && pendingQueue.length > 0) {
      if (isForegroundBusy?.()) return;
      const next = pendingQueue.shift()!;
      if (active.has(next.item.key) || completed.has(next.item.key)) continue;
      const controller = new AbortController();
      active.set(next.item.key, controller);
      void next
        .prefetch(next.item, controller.signal)
        .then(
          () => {
            if (!controller.signal.aborted) {
              markCompleted(next.item.key);
            }
          },
          () => undefined,
        )
        .finally(() => {
          if (active.get(next.item.key) === controller) {
            active.delete(next.item.key);
          }
          pump();
        });
    }
  };

  const schedulePump = () => {
    clearIdleTimer();
    if (idleDelayMs <= 0) {
      pump();
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-timers -- Scroll settle debounce stays outside Effect runtime.
    idleTimer = setTimeout(() => {
      idleTimer = null;
      pump();
    }, idleDelayMs);
  };

  return {
    updateViewport: ({ items, firstVisibleIndex, lastVisibleIndex, prefetch }) => {
      let direction: MediaScrollDirection = "idle";
      if (lastFirstVisible !== null && lastLastVisible !== null) {
        if (firstVisibleIndex > lastFirstVisible || lastVisibleIndex > lastLastVisible) {
          direction = "down";
        } else if (firstVisibleIndex < lastFirstVisible || lastVisibleIndex < lastLastVisible) {
          direction = "up";
        }
      }
      lastFirstVisible = firstVisibleIndex;
      lastLastVisible = lastVisibleIndex;

      // Pick bounded lookahead items strictly outside the currently visible range in scroll direction.
      const targets: PrefetchableMediaItem[] = [];
      if (direction === "up") {
        const upCandidates = items
          .filter((item) => item.index < firstVisibleIndex)
          .sort((a, b) => b.index - a.index)
          .slice(0, maxAhead);
        targets.push(...upCandidates);
      } else if (direction === "down") {
        const downCandidates = items
          .filter((item) => item.index > lastVisibleIndex)
          .sort((a, b) => a.index - b.index)
          .slice(0, maxAhead);
        targets.push(...downCandidates);
      } else {
        // Idle: gently warm adjacent items (preferring earlier/newer nearby without flooding).
        const below = items
          .filter((item) => item.index > lastVisibleIndex)
          .sort((a, b) => a.index - b.index)
          .slice(0, Math.min(2, maxAhead));
        const above = items
          .filter((item) => item.index < firstVisibleIndex)
          .sort((a, b) => b.index - a.index)
          .slice(0, maxBehind);
        targets.push(...below, ...above);
      }

      const targetKeys = new Set(targets.map((t) => t.key));
      const cancelledKeys: string[] = [];

      // Cancel queued items no longer in the prefetch window.
      for (let i = pendingQueue.length - 1; i >= 0; i--) {
        if (!targetKeys.has(pendingQueue[i]!.item.key)) {
          pendingQueue.splice(i, 1);
        }
      }

      // Cancel in-flight prefetches that moved out of the directional window.
      for (const [key, controller] of active) {
        if (!targetKeys.has(key)) {
          controller.abort();
          active.delete(key);
          cancelledKeys.push(key);
        }
      }

      const scheduledKeys: string[] = [];
      for (const item of targets) {
        if (active.has(item.key) || completed.has(item.key)) continue;
        if (pendingQueue.some((entry) => entry.item.key === item.key)) continue;
        pendingQueue.push({ item, prefetch });
        scheduledKeys.push(item.key);
      }
      schedulePump();

      return { direction, scheduledKeys, cancelledKeys };
    },
    resume: () => {
      if (idleTimer === null) {
        pump();
      }
    },
    cancelAll: () => {
      clearIdleTimer();
      pendingQueue.length = 0;
      for (const controller of active.values()) {
        controller.abort();
      }
      active.clear();
      lastFirstVisible = null;
      lastLastVisible = null;
    },
    resetCompleted: (prefix) => {
      if (!prefix) {
        completed.clear();
        return;
      }
      for (const key of completed) {
        if (key.startsWith(prefix)) completed.delete(key);
      }
    },
    activeCount: () => active.size,
  };
}
