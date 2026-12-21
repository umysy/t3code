import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

/** Minimum wire bytes for a body-timed transfer observation (excludes tiny RPCs/icons/small gzip). */
export const MIN_TRANSFER_SPEED_SAMPLE_BYTES = 48 * 1024;
/** Minimum wire bytes when only total elapsed time (no separate responseStart/tHeaders) is known. */
export const MIN_TOTAL_TIMING_SAMPLE_BYTES = 256 * 1024;
/** Minimum known original image size where server transcoding can provide net benefit on slow links. */
export const MIN_BENEFICIAL_PREVIEW_SOURCE_BYTES = 128 * 1024;
/** Maximum age before an idle scope's speed estimate expires back to unknown. */
export const TRANSFER_SPEED_TTL_MS = 5 * 60_000;

// Thresholds with hysteresis based on pure-JS PNG->JPEG transcode cost (~350-550 ms):
// <= 45 Mbps: preview breaks even/wins and saves ~90% data; >= 65 Mbps: original is faster.
export const IMAGE_PREVIEW_ENTER_MAX_BYTES_PER_SEC = 5_625_000; // 45 Mbps
export const IMAGE_PREVIEW_EXIT_MIN_BYTES_PER_SEC = 8_125_000; // 65 Mbps
const IMAGE_PREVIEW_INITIAL_SPLIT_BYTES_PER_SEC = 6_875_000; // 55 Mbps

const MIN_CONFIRMED_BODY_DURATION_MS = 0.5;
const MIN_UNCONFIRMED_TOTAL_DURATION_MS = 3;
// On JS-clock fetch reads (without C++ ResourceTiming), a <128 KiB body completing in <0.3 ms
// after headers resolve indicates the payload was already buffered in the OS socket during an
// event-loop stall rather than transferring at multi-gigabit speed.
const JS_FETCH_BUFFERED_STALL_MAX_BYTES = 128 * 1024;
const JS_FETCH_BUFFERED_STALL_MIN_MS = 0.3;
const MIN_SAMPLE_BYTES_PER_SEC = 6_250; // 0.05 Mbps
const MAX_SAMPLE_BYTES_PER_SEC = 1_250_000_000; // 10,000 Mbps
const EWMA_HALF_LIFE_MS = 20_000;
const MODE_SWITCH_CONFIRMATIONS = 2;
const MIN_BENEFICIAL_ORIGINAL_TRANSFER_MS = 180;
const MAX_TRACKED_SCOPES = 64;
const MAX_SEEN_RESOURCE_TIMING_ENTRIES = 256;

const monotonicNowMs = (): number => globalThis.performance.now();

export type TransferSpeedMode = "unknown" | "original" | "preview";

export type TransferObservationRejectReason =
  | "local-or-invalid-url"
  | "cache"
  | "compressed-size-unknown"
  | "server-work-included"
  | "too-small"
  | "invalid-duration"
  | "suspected-cache"
  | "buffered-body-stall";

export interface TransferObservationInput {
  readonly url: string;
  readonly environmentId?: string | null | undefined;
  /** Wire bytes transferred over the network (never decompressed text length for compressed HTTP). */
  readonly wireBytes: number;
  /** Pure body transfer duration in ms AFTER response headers arrived (excludes RTT & server work). */
  readonly bodyTransferMs?: number | undefined;
  /** Total elapsed duration in ms (start -> body complete), fallback when bodyTransferMs is unavailable. */
  readonly totalDurationMs?: number | undefined;
  /** Optional observed TTFB in ms (headersReceivedAt - requestStartedAt) for passive min-RTT floor. */
  readonly ttfbMs?: number | undefined;
  /** True when response used a non-identity Content-Encoding (gzip/br/zstd/deflate). */
  readonly compressed?: boolean | undefined;
  /** True when wireBytes reflects actual encoded wire size (encodedBodySize / Content-Length). */
  readonly wireBytesExact?: boolean | undefined;
  /** True when the runtime verified a network transfer rather than memory/disk cache. */
  readonly confirmedNetwork?: boolean | undefined;
  /** True when served from cache or 304 Not Modified. */
  readonly fromCache?: boolean | undefined;
  /** True when server did heavy CPU work (e.g. image/PDF transcode); blocks totalDurationMs fallback. */
  readonly includesServerWork?: boolean | undefined;
  /** Diagnostic label naming the passive observation source. */
  readonly source?: string | undefined;
  /** Clock override for deterministic tests. */
  readonly now?: number | undefined;
}

export interface TransferObservationOutcome {
  readonly accepted: boolean;
  readonly reason?: TransferObservationRejectReason;
  readonly scopeKey?: string;
  readonly sampleBytesPerSec?: number;
  readonly estimatedBytesPerSec?: number | null;
  readonly mode?: TransferSpeedMode;
  readonly source?: string;
}

export interface TransferSpeedSnapshot {
  readonly scopeKey: string | null;
  readonly mode: TransferSpeedMode;
  readonly estimatedBytesPerSec: number | null;
  readonly estimatedMbps: number | null;
  readonly sampleCount: number;
  readonly minRttMs: number | null;
  readonly lastSampleAt: number | null;
  readonly lastSource: string | null;
  readonly stale: boolean;
}

interface ScopeState {
  mode: TransferSpeedMode;
  ewmaBytesPerSec: number | null;
  sampleCount: number;
  lastSampleAt: number;
  lastSource: string | null;
  minRttMs: number | null;
  pendingMode: "original" | "preview" | null;
  pendingCount: number;
  pendingLogSum: number;
}

interface NavigatorNetworkInformation {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
  readonly downlink?: number;
  readonly addEventListener?: (type: string, listener: () => void) => void;
  readonly removeEventListener?: (type: string, listener: () => void) => void;
}

interface NavigatorWithConnection {
  readonly connection?: NavigatorNetworkInformation;
}

interface PerformanceResourceTimingLike {
  readonly name: string;
  readonly startTime: number;
  readonly requestStart: number;
  readonly responseStart: number;
  readonly responseEnd: number;
  readonly transferSize: number;
  readonly encodedBodySize: number;
  readonly deliveryType?: string;
  readonly responseStatus?: number;
}

export function resolveTransferSpeedScopeKey(
  url: string | null | undefined,
  environmentId?: string | null | undefined,
): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    isLocalLoopbackHost(parsed.hostname)
  ) {
    return null;
  }
  const env =
    typeof environmentId === "string" && environmentId.trim().length > 0
      ? environmentId.trim()
      : null;
  return env !== null ? `env:${env}|${parsed.origin}` : `origin:${parsed.origin}`;
}

export function readBrowserSlowNetworkHint(): boolean {
  const nav = (globalThis as { readonly navigator?: NavigatorWithConnection }).navigator;
  const conn = nav?.connection;
  if (!conn) return false;
  if (conn.saveData === true) return true;
  if (
    conn.effectiveType === "slow-2g" ||
    conn.effectiveType === "2g" ||
    conn.effectiveType === "3g"
  ) {
    return true;
  }
  // Chromium caps downlink at 10 Mbps even on gigabit links; only clearly low values (<= 5 Mbps)
  // are safe as an unknown-state hint, and any real observed transfer overrides this immediately.
  if (
    typeof conn.downlink === "number" &&
    Number.isFinite(conn.downlink) &&
    conn.downlink > 0 &&
    conn.downlink <= 5
  ) {
    return true;
  }
  return false;
}

function hasServerWorkQueryParam(url: string): boolean {
  try {
    const params = new URL(url).searchParams;
    return params.get("preview") === "1" || params.has("pdf-page");
  } catch {
    return false;
  }
}

export interface TransferSpeedEstimator {
  readonly recordObservation: (input: TransferObservationInput) => TransferObservationOutcome;
  readonly recordRtt: (input: {
    readonly url: string;
    readonly environmentId?: string | null | undefined;
    readonly rttMs: number;
    readonly now?: number | undefined;
  }) => void;
  readonly shouldUseImagePreview: (input: {
    readonly url: string;
    readonly environmentId?: string | null | undefined;
    readonly sizeBytes?: number | undefined;
    readonly now?: number | undefined;
  }) => boolean;
  readonly getSnapshot: (
    url: string | null | undefined,
    environmentId?: string | null | undefined,
    now?: number,
  ) => TransferSpeedSnapshot;
  readonly resetEnvironment: (environmentId: string) => void;
  readonly resetAll: () => void;
}

export function createTransferSpeedEstimator(options?: {
  readonly readSlowNetworkHint?: () => boolean;
  readonly ttlMs?: number;
}): TransferSpeedEstimator {
  const readSlowHint = options?.readSlowNetworkHint ?? readBrowserSlowNetworkHint;
  const ttlMs = options?.ttlMs ?? TRANSFER_SPEED_TTL_MS;
  const scopes = new Map<string, ScopeState>();

  const touchScope = (key: string, state: ScopeState) => {
    scopes.delete(key);
    while (scopes.size >= MAX_TRACKED_SCOPES) {
      const oldest = scopes.keys().next().value;
      if (oldest === undefined) break;
      scopes.delete(oldest);
    }
    scopes.set(key, state);
  };

  const getOrCreateScope = (key: string, now: number): ScopeState => {
    const existing = scopes.get(key);
    if (existing !== undefined) {
      if (existing.lastSampleAt > 0 && now - existing.lastSampleAt > ttlMs) {
        const fresh: ScopeState = {
          mode: "unknown",
          ewmaBytesPerSec: null,
          sampleCount: 0,
          lastSampleAt: 0,
          lastSource: null,
          minRttMs: null,
          pendingMode: null,
          pendingCount: 0,
          pendingLogSum: 0,
        };
        touchScope(key, fresh);
        return fresh;
      }
      touchScope(key, existing);
      return existing;
    }
    const created: ScopeState = {
      mode: "unknown",
      ewmaBytesPerSec: null,
      sampleCount: 0,
      lastSampleAt: 0,
      lastSource: null,
      minRttMs: null,
      pendingMode: null,
      pendingCount: 0,
      pendingLogSum: 0,
    };
    touchScope(key, created);
    return created;
  };

  const recordRtt: TransferSpeedEstimator["recordRtt"] = (input) => {
    const scopeKey = resolveTransferSpeedScopeKey(input.url, input.environmentId);
    if (scopeKey === null) return;
    if (!Number.isFinite(input.rttMs) || input.rttMs <= 0 || input.rttMs > 30_000) return;
    const now = input.now ?? monotonicNowMs();
    const state = getOrCreateScope(scopeKey, now);
    state.minRttMs = state.minRttMs === null ? input.rttMs : Math.min(state.minRttMs, input.rttMs);
  };

  const recordObservation: TransferSpeedEstimator["recordObservation"] = (input) => {
    const scopeKey = resolveTransferSpeedScopeKey(input.url, input.environmentId);
    if (scopeKey === null) {
      return { accepted: false, reason: "local-or-invalid-url" };
    }
    if (input.fromCache === true) {
      return { accepted: false, reason: "cache", scopeKey };
    }
    if (input.compressed === true && input.wireBytesExact !== true) {
      return { accepted: false, reason: "compressed-size-unknown", scopeKey };
    }

    const now = input.now ?? monotonicNowMs();
    const state = getOrCreateScope(scopeKey, now);

    // Passively refine baseline RTT from fast non-transcode TTFB observations.
    if (
      input.ttfbMs !== undefined &&
      Number.isFinite(input.ttfbMs) &&
      input.ttfbMs > 0 &&
      input.ttfbMs <= 30_000 &&
      input.includesServerWork !== true
    ) {
      state.minRttMs =
        state.minRttMs === null ? input.ttfbMs : Math.min(state.minRttMs, input.ttfbMs);
    }

    let effectiveMs: number;
    if (input.bodyTransferMs !== undefined) {
      if (!Number.isFinite(input.wireBytes) || input.wireBytes < MIN_TRANSFER_SPEED_SAMPLE_BYTES) {
        return { accepted: false, reason: "too-small", scopeKey };
      }
      if (!Number.isFinite(input.bodyTransferMs) || input.bodyTransferMs < 0) {
        return { accepted: false, reason: "invalid-duration", scopeKey };
      }
      if (input.confirmedNetwork !== true) {
        if (
          input.totalDurationMs !== undefined &&
          input.totalDurationMs < MIN_UNCONFIRMED_TOTAL_DURATION_MS
        ) {
          return { accepted: false, reason: "suspected-cache", scopeKey };
        }
        if (input.totalDurationMs === undefined && input.bodyTransferMs < 1) {
          return { accepted: false, reason: "suspected-cache", scopeKey };
        }
      }
      effectiveMs = Math.max(input.bodyTransferMs, MIN_CONFIRMED_BODY_DURATION_MS);
    } else if (input.totalDurationMs !== undefined) {
      if (input.includesServerWork === true) {
        return { accepted: false, reason: "server-work-included", scopeKey };
      }
      if (!Number.isFinite(input.wireBytes) || input.wireBytes < MIN_TOTAL_TIMING_SAMPLE_BYTES) {
        return { accepted: false, reason: "too-small", scopeKey };
      }
      if (!Number.isFinite(input.totalDurationMs) || input.totalDurationMs < 0) {
        return { accepted: false, reason: "invalid-duration", scopeKey };
      }
      if (
        input.confirmedNetwork !== true &&
        input.totalDurationMs < MIN_UNCONFIRMED_TOTAL_DURATION_MS
      ) {
        return { accepted: false, reason: "suspected-cache", scopeKey };
      }
      const adjusted =
        state.minRttMs !== null && input.totalDurationMs > state.minRttMs * 1.15
          ? input.totalDurationMs - state.minRttMs
          : input.totalDurationMs;
      effectiveMs = Math.max(adjusted, MIN_CONFIRMED_BODY_DURATION_MS);
    } else {
      return { accepted: false, reason: "invalid-duration", scopeKey };
    }

    const rawBytesPerSec = Math.max(
      MIN_SAMPLE_BYTES_PER_SEC,
      Math.min(MAX_SAMPLE_BYTES_PER_SEC, (input.wireBytes / effectiveMs) * 1000),
    );

    if (state.mode === "unknown" || state.ewmaBytesPerSec === null) {
      state.ewmaBytesPerSec = rawBytesPerSec;
      state.mode =
        rawBytesPerSec >= IMAGE_PREVIEW_INITIAL_SPLIT_BYTES_PER_SEC ? "original" : "preview";
      state.pendingMode = null;
      state.pendingCount = 0;
      state.pendingLogSum = 0;
    } else {
      const dt = Math.max(0, now - state.lastSampleAt);
      const timeAlpha = 1 - Math.exp((-dt * Math.LN2) / EWMA_HALF_LIFE_MS);
      const alpha = Math.max(0.5, timeAlpha);
      state.ewmaBytesPerSec = Math.exp(
        (1 - alpha) * Math.log(state.ewmaBytesPerSec) + alpha * Math.log(rawBytesPerSec),
      );

      const targetOppositeMode: "original" | "preview" | null =
        state.mode === "original" && rawBytesPerSec <= IMAGE_PREVIEW_ENTER_MAX_BYTES_PER_SEC
          ? "preview"
          : state.mode === "preview" && rawBytesPerSec >= IMAGE_PREVIEW_EXIT_MIN_BYTES_PER_SEC
            ? "original"
            : null;

      if (targetOppositeMode !== null) {
        if (state.pendingMode === targetOppositeMode) {
          state.pendingCount += 1;
          state.pendingLogSum += Math.log(rawBytesPerSec);
        } else {
          state.pendingMode = targetOppositeMode;
          state.pendingCount = 1;
          state.pendingLogSum = Math.log(rawBytesPerSec);
        }
        if (state.pendingCount >= MODE_SWITCH_CONFIRMATIONS) {
          state.mode = targetOppositeMode;
          state.ewmaBytesPerSec = Math.exp(state.pendingLogSum / state.pendingCount);
          state.pendingMode = null;
          state.pendingCount = 0;
          state.pendingLogSum = 0;
        }
      } else {
        state.pendingMode = null;
        state.pendingCount = 0;
        state.pendingLogSum = 0;
      }
    }

    state.sampleCount += 1;
    state.lastSampleAt = now;
    state.lastSource = input.source ?? null;

    return {
      accepted: true,
      scopeKey,
      sampleBytesPerSec: rawBytesPerSec,
      estimatedBytesPerSec: state.ewmaBytesPerSec,
      mode: state.mode,
      ...(input.source !== undefined ? { source: input.source } : {}),
    };
  };

  const getSnapshot: TransferSpeedEstimator["getSnapshot"] = (
    url,
    environmentId,
    now = monotonicNowMs(),
  ) => {
    const scopeKey = resolveTransferSpeedScopeKey(url, environmentId);
    if (scopeKey === null) {
      return {
        scopeKey: null,
        mode: "unknown",
        estimatedBytesPerSec: null,
        estimatedMbps: null,
        sampleCount: 0,
        minRttMs: null,
        lastSampleAt: null,
        lastSource: null,
        stale: false,
      };
    }
    const existing = scopes.get(scopeKey);
    if (existing === undefined || existing.sampleCount === 0) {
      return {
        scopeKey,
        mode: "unknown",
        estimatedBytesPerSec: null,
        estimatedMbps: null,
        sampleCount: 0,
        minRttMs: existing?.minRttMs ?? null,
        lastSampleAt: null,
        lastSource: null,
        stale: false,
      };
    }
    const stale = existing.lastSampleAt > 0 && now - existing.lastSampleAt > ttlMs;
    if (stale) {
      return {
        scopeKey,
        mode: "unknown",
        estimatedBytesPerSec: null,
        estimatedMbps: null,
        sampleCount: 0,
        minRttMs: null,
        lastSampleAt: existing.lastSampleAt,
        lastSource: existing.lastSource,
        stale: true,
      };
    }
    return {
      scopeKey,
      mode: existing.mode,
      estimatedBytesPerSec: existing.ewmaBytesPerSec,
      estimatedMbps:
        existing.ewmaBytesPerSec !== null
          ? Number(((existing.ewmaBytesPerSec * 8) / 1e6).toFixed(2))
          : null,
      sampleCount: existing.sampleCount,
      minRttMs: existing.minRttMs,
      lastSampleAt: existing.lastSampleAt,
      lastSource: existing.lastSource,
      stale: false,
    };
  };

  const shouldUseImagePreview: TransferSpeedEstimator["shouldUseImagePreview"] = (input) => {
    const scopeKey = resolveTransferSpeedScopeKey(input.url, input.environmentId);
    if (scopeKey === null) return false;
    // Small known originals transfer quickly even on slow links; skip server transcode overhead.
    if (
      input.sizeBytes !== undefined &&
      Number.isFinite(input.sizeBytes) &&
      input.sizeBytes > 0 &&
      input.sizeBytes < MIN_BENEFICIAL_PREVIEW_SOURCE_BYTES
    ) {
      return false;
    }

    const snap = getSnapshot(input.url, input.environmentId, input.now);
    if (snap.mode === "original") return false;
    if (snap.mode === "unknown") {
      return readSlowHint();
    }

    // Low-speed learned ("preview"): verify benefit when original file size is known.
    if (
      input.sizeBytes !== undefined &&
      Number.isFinite(input.sizeBytes) &&
      input.sizeBytes > 0 &&
      snap.estimatedBytesPerSec !== null &&
      snap.estimatedBytesPerSec > 0
    ) {
      const estimatedOriginalTransferMs = (input.sizeBytes / snap.estimatedBytesPerSec) * 1000;
      if (estimatedOriginalTransferMs < MIN_BENEFICIAL_ORIGINAL_TRANSFER_MS) {
        return false;
      }
    }
    return true;
  };

  const resetEnvironment: TransferSpeedEstimator["resetEnvironment"] = (environmentId) => {
    const prefix = `env:${environmentId.trim()}|`;
    for (const key of scopes.keys()) {
      if (key.startsWith(prefix)) {
        scopes.delete(key);
      }
    }
  };

  const resetAll: TransferSpeedEstimator["resetAll"] = () => {
    scopes.clear();
  };

  return {
    recordObservation,
    recordRtt,
    shouldUseImagePreview,
    getSnapshot,
    resetEnvironment,
    resetAll,
  };
}

export const sharedTransferSpeedEstimator = createTransferSpeedEstimator();

let browserNetworkListenersInstalled = false;

/** Lazily subscribes to browser online/connection-change events to invalidate stale speed estimates. */
export function ensureBrowserNetworkResetListeners(
  estimator: TransferSpeedEstimator = sharedTransferSpeedEstimator,
): void {
  if (browserNetworkListenersInstalled) return;
  const g = globalThis as {
    readonly window?: {
      readonly addEventListener?: (type: string, listener: () => void) => void;
    };
    readonly navigator?: NavigatorWithConnection;
  };
  if (typeof g.window?.addEventListener !== "function") return;
  browserNetworkListenersInstalled = true;
  const reset = () => estimator.resetAll();
  g.window.addEventListener("online", reset);
  g.navigator?.connection?.addEventListener?.("change", reset);
}

const seenResourceTimingKeys = new Set<string>();

function isResourceTimingLike(entry: unknown): entry is PerformanceResourceTimingLike {
  if (typeof entry !== "object" || entry === null) return false;
  const candidate = entry as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.startTime === "number" &&
    typeof candidate.requestStart === "number" &&
    typeof candidate.responseStart === "number" &&
    typeof candidate.responseEnd === "number" &&
    typeof candidate.transferSize === "number" &&
    typeof candidate.encodedBodySize === "number"
  );
}

function latestResourceTimingEntry(url: string): PerformanceResourceTimingLike | null {
  const perf = globalThis.performance;
  if (typeof perf?.getEntriesByName !== "function") return null;
  const entries = perf.getEntriesByName(url, "resource");
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (isResourceTimingLike(entry)) return entry;
  }
  return null;
}

/**
 * Passively extracts a network transfer speed sample from Browser `PerformanceResourceTiming`
 * after an `<img>` (or other asset resource) loads. Strictly excludes memory/disk cache hits,
 * cross-origin opaque entries (`transferSize === 0`), 304 responses, and tiny payloads.
 */
export function observeImageResourceTiming(
  url: string | null | undefined,
  options?: {
    readonly environmentId?: string | null | undefined;
    readonly estimator?: TransferSpeedEstimator | undefined;
    readonly now?: number | undefined;
  },
): TransferObservationOutcome | null {
  if (!url) return null;
  ensureBrowserNetworkResetListeners(options?.estimator);
  const entry = latestResourceTimingEntry(url);
  if (!entry) return null;
  const dedupeKey = `${entry.name}@${entry.startTime}`;
  if (seenResourceTimingKeys.has(dedupeKey)) return null;
  if (seenResourceTimingKeys.size >= MAX_SEEN_RESOURCE_TIMING_ENTRIES) {
    const oldest = seenResourceTimingKeys.values().next().value;
    if (oldest !== undefined) seenResourceTimingKeys.delete(oldest);
  }
  seenResourceTimingKeys.add(dedupeKey);

  const estimator = options?.estimator ?? sharedTransferSpeedEstimator;
  if (
    entry.deliveryType === "cache" ||
    entry.responseStatus === 304 ||
    entry.transferSize === 0 ||
    entry.responseStart <= 0 ||
    entry.responseEnd < entry.responseStart
  ) {
    return { accepted: false, reason: "cache" };
  }

  const wireBytes = entry.encodedBodySize > 0 ? entry.encodedBodySize : 0;
  const bodyTransferMs = entry.responseEnd - entry.responseStart;
  const ttfbMs =
    entry.requestStart > 0 && entry.responseStart > entry.requestStart
      ? entry.responseStart - entry.requestStart
      : undefined;

  return estimator.recordObservation({
    url,
    environmentId: options?.environmentId,
    wireBytes,
    bodyTransferMs,
    ...(ttfbMs !== undefined ? { ttfbMs } : {}),
    wireBytesExact: true,
    confirmedNetwork: true,
    includesServerWork: hasServerWorkQueryParam(url),
    source: "resource-timing",
    now: options?.now,
  });
}

/**
 * Passively records a transfer observation from a completed `fetch()` response body read.
 * Uses `bodyCompletedAt - headersReceivedAt` to exclude RTT and server processing time,
 * and avoids using decompressed byte lengths when `Content-Encoding` is compressed.
 */
export function observeFetchResponseTransfer(input: {
  readonly url: string;
  readonly response: Pick<Response, "ok" | "status" | "headers">;
  readonly bodyBytesRead: number;
  readonly headersReceivedAt: number;
  readonly bodyCompletedAt: number;
  readonly requestStartedAt?: number | undefined;
  readonly environmentId?: string | null | undefined;
  readonly confirmedNetwork?: boolean | undefined;
  readonly source?: string | undefined;
  readonly estimator?: TransferSpeedEstimator | undefined;
  readonly now?: number | undefined;
}): TransferObservationOutcome | null {
  ensureBrowserNetworkResetListeners(input.estimator);
  const estimator = input.estimator ?? sharedTransferSpeedEstimator;
  if (!input.response.ok || input.response.status === 304 || input.response.status === 0) {
    return null;
  }

  const contentEncoding =
    input.response.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  const compressed = contentEncoding.length > 0 && contentEncoding !== "identity";
  const contentLengthHeader = Number(input.response.headers.get("content-length"));
  const headerLength =
    Number.isSafeInteger(contentLengthHeader) && contentLengthHeader > 0
      ? contentLengthHeader
      : undefined;

  // Prefer Browser ResourceTiming when available for exact encoded wire bytes and cache detection.
  const timingEntry = latestResourceTimingEntry(input.url);
  if (timingEntry !== null) {
    if (
      timingEntry.transferSize === 0 ||
      timingEntry.deliveryType === "cache" ||
      timingEntry.responseStatus === 304
    ) {
      return { accepted: false, reason: "cache" };
    }
    if (
      timingEntry.encodedBodySize > 0 &&
      timingEntry.responseStart > 0 &&
      timingEntry.responseEnd >= timingEntry.responseStart
    ) {
      const includesServerWork =
        input.response.headers.get("x-t3-image-preview") === "1" ||
        input.response.headers.get("x-t3-pdf-preview") === "page" ||
        hasServerWorkQueryParam(input.url);
      return estimator.recordObservation({
        url: input.url,
        environmentId: input.environmentId,
        wireBytes: timingEntry.encodedBodySize,
        bodyTransferMs: timingEntry.responseEnd - timingEntry.responseStart,
        ttfbMs:
          timingEntry.requestStart > 0 && timingEntry.responseStart > timingEntry.requestStart
            ? timingEntry.responseStart - timingEntry.requestStart
            : undefined,
        compressed,
        wireBytesExact: true,
        confirmedNetwork: true,
        includesServerWork,
        source: input.source ?? "fetch-resource-timing",
        now: input.now,
      });
    }
  }

  let wireBytes: number;
  let wireBytesExact: boolean;
  if (compressed) {
    // Only trust Content-Length for compressed responses when it is strictly consistent with
    // wire compression (positive integer, and smaller than decoded bytes if decoded bytes known).
    if (
      headerLength !== undefined &&
      (input.bodyBytesRead === 0 || headerLength < input.bodyBytesRead)
    ) {
      wireBytes = headerLength;
      wireBytesExact = true;
    } else {
      wireBytes = input.bodyBytesRead;
      wireBytesExact = false;
    }
  } else {
    wireBytes = input.bodyBytesRead > 0 ? input.bodyBytesRead : (headerLength ?? 0);
    wireBytesExact = true;
  }

  const bodyTransferMs = Math.max(0, input.bodyCompletedAt - input.headersReceivedAt);
  if (
    wireBytesExact &&
    wireBytes >= MIN_TRANSFER_SPEED_SAMPLE_BYTES &&
    wireBytes < JS_FETCH_BUFFERED_STALL_MAX_BYTES &&
    bodyTransferMs < JS_FETCH_BUFFERED_STALL_MIN_MS
  ) {
    return { accepted: false, reason: "buffered-body-stall" };
  }
  const ttfbMs =
    input.requestStartedAt !== undefined && input.headersReceivedAt >= input.requestStartedAt
      ? input.headersReceivedAt - input.requestStartedAt
      : undefined;
  const totalDurationMs =
    input.requestStartedAt !== undefined && input.bodyCompletedAt >= input.requestStartedAt
      ? input.bodyCompletedAt - input.requestStartedAt
      : undefined;
  const includesServerWork =
    input.response.headers.get("x-t3-image-preview") === "1" ||
    input.response.headers.get("x-t3-pdf-preview") === "page" ||
    hasServerWorkQueryParam(input.url);

  return estimator.recordObservation({
    url: input.url,
    environmentId: input.environmentId,
    wireBytes,
    bodyTransferMs,
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    ...(ttfbMs !== undefined ? { ttfbMs } : {}),
    compressed,
    wireBytesExact,
    confirmedNetwork: input.confirmedNetwork,
    includesServerWork,
    source: input.source ?? "fetch-body",
    now: input.now,
  });
}

export function resetTransferSpeedEnvironment(environmentId: string): void {
  sharedTransferSpeedEstimator.resetEnvironment(environmentId);
}

export function resetAllTransferSpeedScopes(): void {
  sharedTransferSpeedEstimator.resetAll();
}
