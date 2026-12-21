// oxlint-disable effecttsgo/node-builtin-import -- Image preview worker pool and file caching use Node built-ins directly.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import type { ChatImageInlinePreview } from "@t3tools/contracts";

import {
  MAX_PREVIEW_SOURCE_BYTES,
  MIN_PREVIEW_SOURCE_BYTES,
  PREWARM_IMAGE_PREVIEW_VARIANTS,
  transformImagePreviewBundle,
  type ImagePreviewBundleResult,
  type ImagePreviewRequest,
  type ImagePreviewResult,
} from "./imagePreviewCodec.ts";
import { mediaFileRevision, openReadOnlyPreviewHandle, readBoundedMediaFile } from "./MediaFile.ts";

export {
  createTinyImagePreview,
  decodeJpeg,
  decodePng,
  encodeJpeg,
  encodePng,
  parseImagePreviewRequest,
  PREWARM_IMAGE_PREVIEW_VARIANTS,
  TINY_PREVIEW_MAX_CHARS,
  transformImagePreviewBundle,
  transformImagePreviewBytes,
  type ImagePreviewBundleResult,
  type ImagePreviewRequest,
  type ImagePreviewResult,
} from "./imagePreviewCodec.ts";

const MAX_CONCURRENT_TRANSFORMS = 2;
const MAX_CONCURRENT_BACKGROUND_PREWARMS = 1;
const CACHE_MAX_ENTRIES = 128;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const TINY_CACHE_MAX_ENTRIES = 256;
const WORKER_IDLE_TIMEOUT_MS = 120_000;
interface PooledWorker {
  readonly worker: NodeWorkerThreads.Worker;
  busy: boolean;
  currentJobId: number | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface PendingWorkerJob {
  readonly resolve: (value: ImagePreviewBundleResult) => void;
  readonly reject: (reason: unknown) => void;
}

const workerPool: PooledWorker[] = [];
const workerPendingJobs = new Map<number, PendingWorkerJob>();
let workerJobSeq = 0;
let workersDisabled = !NodeWorkerThreads.isMainThread;
const MIN_WORKER_OFFLOAD_BYTES = 64 * 1024;

function resolveWorkerEntryUrl(): URL | null {
  try {
    const dir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
    for (const candidate of [
      "imagePreviewWorker.mjs",
      "imagePreviewWorker.ts",
      NodePath.join("assets", "imagePreviewWorker.mjs"),
    ]) {
      const fullPath = NodePath.join(dir, candidate);
      if (NodeFS.existsSync(fullPath)) {
        return NodeURL.pathToFileURL(fullPath);
      }
    }
  } catch {
    // Ignore when import.meta.url is not a file URL (e.g. bundled SEA).
  }
  return null;
}

function disposePooledWorker(slot: PooledWorker): void {
  if (slot.idleTimer !== null) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  const idx = workerPool.indexOf(slot);
  if (idx !== -1) workerPool.splice(idx, 1);
  void slot.worker.terminate().catch(() => undefined);
}

function scheduleWorkerIdleClose(slot: PooledWorker): void {
  if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
  slot.worker.unref();
  // oxlint-disable-next-line effecttsgo/global-timers -- Node worker lifetime requires an unref-able timer outside the Effect runtime.
  slot.idleTimer = setTimeout(() => {
    if (!slot.busy) disposePooledWorker(slot);
  }, WORKER_IDLE_TIMEOUT_MS);
  slot.idleTimer.unref();
}

function acquireWorker(): PooledWorker | null {
  if (workersDisabled) return null;
  const idle = workerPool.find((slot) => !slot.busy);
  if (idle) {
    if (idle.idleTimer !== null) {
      clearTimeout(idle.idleTimer);
      idle.idleTimer = null;
    }
    idle.busy = true;
    idle.worker.ref();
    return idle;
  }
  if (workerPool.length >= MAX_CONCURRENT_TRANSFORMS) return null;
  const entryUrl = resolveWorkerEntryUrl();
  if (!entryUrl) {
    workersDisabled = true;
    return null;
  }
  try {
    const worker = new NodeWorkerThreads.Worker(entryUrl);
    const slot: PooledWorker = { worker, busy: true, currentJobId: null, idleTimer: null };
    workerPool.push(slot);
    const failSlotJob = (reason: Error) => {
      if (slot.currentJobId === null) return;
      const jobId = slot.currentJobId;
      slot.currentJobId = null;
      const job = workerPendingJobs.get(jobId);
      if (job) {
        workerPendingJobs.delete(jobId);
        job.reject(reason);
      }
    };
    worker.on(
      "message",
      (msg: { id: number; ok: boolean; bundle?: ImagePreviewBundleResult; error?: string }) => {
        if (slot.currentJobId === msg.id) slot.currentJobId = null;
        const job = workerPendingJobs.get(msg.id);
        if (job) {
          workerPendingJobs.delete(msg.id);
          slot.busy = false;
          scheduleWorkerIdleClose(slot);
          if (msg.ok && msg.bundle) job.resolve(msg.bundle);
          else job.reject(new Error(msg.error ?? "Image preview worker failed."));
        }
      },
    );
    worker.on("error", () => {
      workersDisabled = true;
      failSlotJob(new Error("Image preview worker crashed."));
      disposePooledWorker(slot);
    });
    worker.on("exit", (code) => {
      const idx = workerPool.indexOf(slot);
      if (idx !== -1) workerPool.splice(idx, 1);
      failSlotJob(new Error(`Image preview worker exited with code ${code}`));
    });
    return slot;
  } catch {
    workersDisabled = true;
    return null;
  }
}

export async function shutdownImagePreviewWorkersForTesting(): Promise<void> {
  const slots = [...workerPool];
  workerPool.length = 0;
  await Promise.all(
    slots.map((slot) => {
      if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
      return slot.worker.terminate().catch(() => undefined);
    }),
  );
}

async function runImagePreviewBundleOffMainThread(
  sourceBytes: Uint8Array,
  mimeType: string,
  requests: ReadonlyArray<ImagePreviewRequest>,
  includeTiny: boolean,
  ownsBuffer = false,
): Promise<ImagePreviewBundleResult> {
  if (sourceBytes.byteLength >= MIN_WORKER_OFFLOAD_BYTES) {
    const slot = acquireWorker();
    if (slot !== null) {
      try {
        let transferable: Uint8Array;
        if (
          ownsBuffer &&
          sourceBytes.buffer instanceof ArrayBuffer &&
          sourceBytes.byteOffset === 0 &&
          sourceBytes.byteLength === sourceBytes.buffer.byteLength
        ) {
          transferable = sourceBytes;
        } else {
          transferable = new Uint8Array(sourceBytes.byteLength);
          transferable.set(sourceBytes);
        }
        const id = ++workerJobSeq;
        slot.currentJobId = id;
        return await new Promise<ImagePreviewBundleResult>((resolve, reject) => {
          workerPendingJobs.set(id, { resolve, reject });
          const transferList =
            transferable.buffer instanceof ArrayBuffer ? [transferable.buffer] : [];
          slot.worker.postMessage(
            { id, sourceBytes: transferable, mimeType, requests, includeTiny },
            transferList,
          );
        });
      } catch {
        // Worker failed (e.g. loader unsupported); fall through cleanly to in-process fallback.
      }
    }
  }
  return transformImagePreviewBundle(sourceBytes, mimeType, requests, includeTiny);
}

const previewCache = new Map<string, ImagePreviewResult | null>();
let previewCacheBytes = 0;
const tinyPreviewCache = new Map<string, ChatImageInlinePreview | null>();
const inFlightPreviews = new Map<string, Promise<ImagePreviewResult | null>>();
const inFlightPrewarms = new Map<string, Promise<ChatImageInlinePreview | null>>();
const inFlightTinyOnly = new Map<string, Promise<ChatImageInlinePreview | null>>();
const activePrewarmByPath = new Map<string, Promise<ChatImageInlinePreview | null>>();
const aliasedPrewarmByTargetPath = new Map<string, Promise<ChatImageInlinePreview | null>>();
const pendingAliasesBySourcePath = new Map<string, Set<string>>();
let activeForegroundTransforms = 0;
let activeBackgroundTransforms = 0;
const foregroundWaitQueue: Array<() => void> = [];
const backgroundWaitQueue: Array<() => void> = [];

function pumpTransformQueues(): void {
  while (
    foregroundWaitQueue.length > 0 &&
    activeForegroundTransforms + activeBackgroundTransforms < MAX_CONCURRENT_TRANSFORMS
  ) {
    const next = foregroundWaitQueue.shift()!;
    activeForegroundTransforms++;
    next();
  }
  while (
    backgroundWaitQueue.length > 0 &&
    foregroundWaitQueue.length === 0 &&
    activeForegroundTransforms === 0 &&
    activeBackgroundTransforms < MAX_CONCURRENT_BACKGROUND_PREWARMS &&
    activeForegroundTransforms + activeBackgroundTransforms < MAX_CONCURRENT_TRANSFORMS
  ) {
    const next = backgroundWaitQueue.shift()!;
    activeBackgroundTransforms++;
    next();
  }
}

function acquireTransformSlot(priority: "foreground" | "background"): Promise<void> {
  if (priority === "foreground") {
    if (activeForegroundTransforms + activeBackgroundTransforms < MAX_CONCURRENT_TRANSFORMS) {
      activeForegroundTransforms++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      foregroundWaitQueue.push(resolve);
    });
  }
  if (
    foregroundWaitQueue.length === 0 &&
    activeForegroundTransforms === 0 &&
    activeBackgroundTransforms < MAX_CONCURRENT_BACKGROUND_PREWARMS &&
    activeForegroundTransforms + activeBackgroundTransforms < MAX_CONCURRENT_TRANSFORMS
  ) {
    activeBackgroundTransforms++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    backgroundWaitQueue.push(resolve);
  });
}

function releaseTransformSlot(priority: "foreground" | "background"): void {
  if (priority === "foreground") {
    activeForegroundTransforms = Math.max(0, activeForegroundTransforms - 1);
  } else {
    activeBackgroundTransforms = Math.max(0, activeBackgroundTransforms - 1);
  }
  pumpTransformQueues();
}

export function getImagePreviewSchedulerStatsForTesting(): {
  readonly activeForeground: number;
  readonly activeBackground: number;
  readonly queuedForeground: number;
  readonly queuedBackground: number;
} {
  return {
    activeForeground: activeForegroundTransforms,
    activeBackground: activeBackgroundTransforms,
    queuedForeground: foregroundWaitQueue.length,
    queuedBackground: backgroundWaitQueue.length,
  };
}

export async function drainImagePreviewPrewarmsForTesting(): Promise<void> {
  // A prewarm is registered by path before stat resolves its revision, and owns its alias copies.
  while (activePrewarmByPath.size > 0 || inFlightTinyOnly.size > 0) {
    await Promise.allSettled([...activePrewarmByPath.values(), ...inFlightTinyOnly.values()]);
  }
}

function setCachedPreview(key: string, value: ImagePreviewResult | null): void {
  const byteSize = value?.bytes.byteLength ?? 0;
  if (byteSize > CACHE_MAX_BYTES) return;
  const existing = previewCache.get(key);
  if (existing !== undefined) {
    previewCacheBytes -= existing?.bytes.byteLength ?? 0;
    previewCache.delete(key);
  }
  while (
    previewCache.size >= CACHE_MAX_ENTRIES ||
    (byteSize > 0 && previewCacheBytes + byteSize > CACHE_MAX_BYTES)
  ) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = previewCache.get(oldestKey);
    previewCache.delete(oldestKey);
    previewCacheBytes -= oldest?.bytes.byteLength ?? 0;
  }
  previewCache.set(key, value);
  previewCacheBytes += byteSize;
}

function setCachedTinyPreview(cacheKey: string, value: ChatImageInlinePreview | null): void {
  tinyPreviewCache.delete(cacheKey);
  while (tinyPreviewCache.size >= TINY_CACHE_MAX_ENTRIES) {
    const oldestKey = tinyPreviewCache.keys().next().value;
    if (oldestKey === undefined) break;
    tinyPreviewCache.delete(oldestKey);
  }
  tinyPreviewCache.set(cacheKey, value);
}

export function clearImagePreviewCacheForTesting(): void {
  previewCache.clear();
  previewCacheBytes = 0;
  tinyPreviewCache.clear();
}

function previewVariantCacheKey(cacheKey: string, request: ImagePreviewRequest): string {
  return `${cacheKey}:w=${request.maxWidth}:q=${request.quality}`;
}

async function readFileForPreview(filePath: string): Promise<{
  readonly cacheKey: string;
  readonly bytes: Uint8Array;
} | null> {
  try {
    const handle = await openReadOnlyPreviewHandle(filePath);
    try {
      const st = await handle.stat({ bigint: true });
      if (!st.isFile()) return null;
      const rev = mediaFileRevision(st);
      const bytes = await readBoundedMediaFile({ handle, info: st }, MAX_PREVIEW_SOURCE_BYTES);
      if (!bytes) return null;
      return { cacheKey: `${filePath}:${rev}`, bytes };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function statCacheKey(filePath: string): Promise<string | null> {
  try {
    const st = await NodeFSP.stat(filePath, { bigint: true });
    if (!st.isFile()) return null;
    return `${filePath}:${mediaFileRevision(st)}`;
  } catch {
    return null;
  }
}

function copyCachedPreviewKeys(fromKey: string, toKey: string): ChatImageInlinePreview | null {
  for (const req of PREWARM_IMAGE_PREVIEW_VARIANTS) {
    const srcVarKey = previewVariantCacheKey(fromKey, req);
    if (previewCache.has(srcVarKey)) {
      setCachedPreview(previewVariantCacheKey(toKey, req), previewCache.get(srcVarKey) ?? null);
    }
  }
  if (tinyPreviewCache.has(fromKey)) {
    const tiny = tinyPreviewCache.get(fromKey) ?? null;
    setCachedTinyPreview(toKey, tiny);
    return tiny;
  }
  return null;
}

async function flushPendingAliasesForPath(
  fromPath: string,
  resolvedFromKey: string,
): Promise<void> {
  const targets = pendingAliasesBySourcePath.get(fromPath);
  if (!targets || targets.size === 0) return;
  pendingAliasesBySourcePath.delete(fromPath);
  await Promise.all(
    [...targets].map(async (toPath) => {
      const toKey = await statCacheKey(toPath);
      if (toKey) {
        copyCachedPreviewKeys(resolvedFromKey, toKey);
      }
      if (aliasedPrewarmByTargetPath.get(toPath) === activePrewarmByPath.get(fromPath)) {
        aliasedPrewarmByTargetPath.delete(toPath);
      }
    }),
  );
}

/**
 * Copies prewarmed variants from pending upload to claimed path without re-decoding.
 * Waits at most `waitMs` (0 = non-blocking) and attaches a background continuation if still in flight.
 */
export async function aliasImagePreviewCacheForFile(
  fromPath: string,
  toPath: string,
  options?: { readonly waitMs?: number },
): Promise<ChatImageInlinePreview | null> {
  const pendingUploadPrewarm = activePrewarmByPath.get(fromPath);
  if (pendingUploadPrewarm) {
    let targets = pendingAliasesBySourcePath.get(fromPath);
    if (!targets) {
      targets = new Set<string>();
      pendingAliasesBySourcePath.set(fromPath, targets);
    }
    targets.add(toPath);
    aliasedPrewarmByTargetPath.set(toPath, pendingUploadPrewarm);

    const waitMs = options?.waitMs;
    if (waitMs === 0) {
      return null;
    }
    if (waitMs !== undefined && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;
      try {
        await Promise.race([
          pendingUploadPrewarm
            .then(() => {
              settled = true;
            })
            .catch(() => {
              settled = true;
            }),
          new Promise<void>((resolve) => {
            // oxlint-disable-next-line effecttsgo/global-timers -- Bounded wait must not keep process alive.
            timer = setTimeout(resolve, waitMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      if (!settled) return null;
    } else {
      await pendingUploadPrewarm.catch(() => null);
    }
  }
  const [fromKey, toKey] = await Promise.all([statCacheKey(fromPath), statCacheKey(toPath)]);
  if (!fromKey || !toKey) return null;
  return copyCachedPreviewKeys(fromKey, toKey);
}

/** Returns true when an upload prewarm is already in flight and aliased to populate `filePath`. */
export function hasPendingPrewarmForFile(filePath: string): boolean {
  return activePrewarmByPath.has(filePath) || aliasedPrewarmByTargetPath.has(filePath);
}

/**
 * Generates and caches standard multi-size previews (1280px, 640px) plus a strict-capped tiny
 * inline preview in a single off-main-thread decode so first views never block HTTP or the event loop.
 */
export async function prewarmImagePreviews(input: {
  readonly filePath: string;
  readonly mimeType: string;
  readonly sourceBytes?: Uint8Array | undefined;
}): Promise<ChatImageInlinePreview | null> {
  const normalized = input.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized !== "image/png" && normalized !== "image/jpeg") {
    return null;
  }

  const existingByPath = activePrewarmByPath.get(input.filePath);
  if (existingByPath) return existingByPath;

  const aliased = aliasedPrewarmByTargetPath.get(input.filePath);
  if (aliased) return aliased;

  let registeredKey: string | null = null;
  let task!: Promise<ChatImageInlinePreview | null>;
  task = (async (): Promise<ChatImageInlinePreview | null> => {
    const key = await statCacheKey(input.filePath);
    if (!key) return null;

    const allWarm =
      tinyPreviewCache.has(key) &&
      PREWARM_IMAGE_PREVIEW_VARIANTS.every((req) =>
        previewCache.has(previewVariantCacheKey(key, req)),
      );
    if (allWarm) {
      await flushPendingAliasesForPath(input.filePath, key);
      return tinyPreviewCache.get(key) ?? null;
    }

    const existing = inFlightPrewarms.get(key);
    if (existing) return existing;

    registeredKey = key;
    inFlightPrewarms.set(key, task);

    await acquireTransformSlot("background");
    try {
      let bytes = input.sourceBytes ?? null;
      let ownsBuffer = false;
      let resolvedKey = key;
      if (!bytes) {
        const read = await readFileForPreview(input.filePath);
        if (!read) return null;
        bytes = read.bytes;
        ownsBuffer = true;
        resolvedKey = read.cacheKey;
      }
      const bundle = await runImagePreviewBundleOffMainThread(
        bytes,
        normalized,
        PREWARM_IMAGE_PREVIEW_VARIANTS,
        true,
        ownsBuffer,
      );
      for (const item of bundle.variants) {
        setCachedPreview(previewVariantCacheKey(resolvedKey, item.request), item.result);
      }
      setCachedTinyPreview(resolvedKey, bundle.tiny);
      await flushPendingAliasesForPath(input.filePath, resolvedKey);
      return bundle.tiny;
    } catch {
      return null;
    } finally {
      releaseTransformSlot("background");
      if (registeredKey !== null && inFlightPrewarms.get(registeredKey) === task) {
        inFlightPrewarms.delete(registeredKey);
      }
    }
  })();

  // Register synchronously before any `await` so immediate post-upload claims see the in-flight prewarm.
  activePrewarmByPath.set(input.filePath, task);
  try {
    return await task;
  } finally {
    if (activePrewarmByPath.get(input.filePath) === task) {
      activePrewarmByPath.delete(input.filePath);
    }
    const staleTargets = pendingAliasesBySourcePath.get(input.filePath);
    if (staleTargets) {
      for (const target of staleTargets) {
        if (aliasedPrewarmByTargetPath.get(target) === task) {
          aliasedPrewarmByTargetPath.delete(target);
        }
      }
      pendingAliasesBySourcePath.delete(input.filePath);
    }
  }
}

/** Fire-and-forget multi-size preview pre-generation; never throws or blocks the caller. */
export function scheduleImagePreviewPrewarm(input: {
  readonly filePath: string;
  readonly mimeType: string;
  readonly sourceBytes?: Uint8Array | undefined;
}): void {
  if (hasPendingPrewarmForFile(input.filePath)) return;
  void prewarmImagePreviews(input).catch(() => undefined);
}

/**
 * Returns a strict-capped tiny inline preview + original dimensions for an image attachment,
 * reusing upload prewarm work when ready and bounding wait time so sending never stalls.
 */
export async function getOrCreateTinyImagePreview(input: {
  readonly filePath: string;
  readonly mimeType: string;
  readonly sourceBytes?: Uint8Array | undefined;
  readonly timeoutMs?: number;
  readonly tinyOnly?: boolean;
}): Promise<ChatImageInlinePreview | null> {
  const normalized = input.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized !== "image/png" && normalized !== "image/jpeg") {
    return null;
  }
  const key = await statCacheKey(input.filePath);
  if (!key) return null;
  if (tinyPreviewCache.has(key)) {
    return tinyPreviewCache.get(key) ?? null;
  }

  const raceWithTimeout = async (
    promise: Promise<ChatImageInlinePreview | null>,
  ): Promise<ChatImageInlinePreview | null> => {
    const timeoutMs = input.timeoutMs ?? 500;
    if (timeoutMs <= 0) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise.catch(() => null),
        new Promise<null>((resolve) => {
          // oxlint-disable-next-line effecttsgo/global-timers -- The optional preview deadline must not keep the process alive.
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const existingPrewarm =
    inFlightPrewarms.get(key) ?? aliasedPrewarmByTargetPath.get(input.filePath);
  if (existingPrewarm) {
    return raceWithTimeout(existingPrewarm);
  }

  if (input.tinyOnly) {
    let tinyTask = inFlightTinyOnly.get(key);
    if (!tinyTask) {
      tinyTask = (async (): Promise<ChatImageInlinePreview | null> => {
        await acquireTransformSlot("foreground");
        try {
          let bytes = input.sourceBytes ?? null;
          let ownsBuffer = false;
          let resolvedKey = key;
          if (!bytes) {
            const read = await readFileForPreview(input.filePath);
            if (!read) return null;
            bytes = read.bytes;
            ownsBuffer = true;
            resolvedKey = read.cacheKey;
          }
          const bundle = await runImagePreviewBundleOffMainThread(
            bytes,
            normalized,
            [],
            true,
            ownsBuffer,
          );
          setCachedTinyPreview(resolvedKey, bundle.tiny);
          return bundle.tiny;
        } catch {
          return null;
        } finally {
          releaseTransformSlot("foreground");
          inFlightTinyOnly.delete(key);
        }
      })();
      inFlightTinyOnly.set(key, tinyTask);
    }
    return raceWithTimeout(tinyTask);
  }

  return raceWithTimeout(prewarmImagePreviews(input));
}

/**
 * Generates or retrieves a cached preview variant for a PNG or JPEG asset off the main event loop.
 * Always returns null on unsupported/malformed inputs or when no meaningful size savings exist,
 * allowing callers to serve the original file unchanged.
 */
export async function getOrCreateImagePreview(input: {
  readonly cacheKey: string;
  readonly mimeType: string;
  readonly sourceSize: number;
  readonly request: ImagePreviewRequest;
  readonly readSource: () => Promise<Uint8Array | null>;
  readonly onSourceRead?: (bytes: Uint8Array) => void;
}): Promise<ImagePreviewResult | null> {
  if (input.sourceSize < MIN_PREVIEW_SOURCE_BYTES || input.sourceSize > MAX_PREVIEW_SOURCE_BYTES) {
    return null;
  }
  const normalized = input.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized !== "image/png" && normalized !== "image/jpeg") {
    return null;
  }

  const fullKey = previewVariantCacheKey(input.cacheKey, input.request);
  if (previewCache.has(fullKey)) {
    const hit = previewCache.get(fullKey) ?? null;
    previewCache.delete(fullKey);
    previewCache.set(fullKey, hit);
    return hit;
  }

  // Wait briefly if a prewarm for this exact file revision is already decoding it.
  const prewarm = inFlightPrewarms.get(input.cacheKey);
  if (prewarm) {
    await prewarm.catch(() => null);
    if (previewCache.has(fullKey)) {
      const hit = previewCache.get(fullKey) ?? null;
      previewCache.delete(fullKey);
      previewCache.set(fullKey, hit);
      return hit;
    }
  }

  const pending = inFlightPreviews.get(fullKey);
  if (pending) return pending;

  const task = (async (): Promise<ImagePreviewResult | null> => {
    await acquireTransformSlot("foreground");
    try {
      const sourceBytes = await input.readSource();
      if (!sourceBytes) return null;
      input.onSourceRead?.(sourceBytes);
      const bundle = await runImagePreviewBundleOffMainThread(
        sourceBytes,
        normalized,
        [input.request],
        false,
        false,
      );
      const result = bundle.variants[0]?.result ?? null;
      setCachedPreview(fullKey, result);
      return result;
    } catch {
      return null;
    } finally {
      releaseTransformSlot("foreground");
      inFlightPreviews.delete(fullKey);
    }
  })();

  inFlightPreviews.set(fullKey, task);
  return task;
}
