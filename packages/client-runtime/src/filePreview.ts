import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { msg } from "gt-i18n";
import { translatableError } from "./errors/translatable.ts";
import { decodeFilePreviewText, FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import {
  ensureBrowserNetworkResetListeners,
  observeFetchResponseTransfer,
  sharedTransferSpeedEstimator,
  type TransferSpeedEstimator,
} from "./transferSpeed.ts";

export function filePreviewResponseSize(
  response: Pick<Response, "ok" | "status" | "headers">,
): number | undefined {
  if (!response.ok) return undefined;
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") return undefined;
  const value =
    response.status === 206
      ? response.headers.get("content-range")?.split("/").at(-1)
      : response.headers.get("content-length");
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export async function readFilePreviewSize(
  src: string,
  signal: AbortSignal,
  request: (
    src: string,
    options: { method: "HEAD"; signal: AbortSignal },
  ) => Promise<Pick<Response, "ok" | "status" | "headers">> = fetch,
): Promise<number | undefined> {
  try {
    return filePreviewResponseSize(await request(src, { method: "HEAD", signal }));
  } catch {
    return undefined;
  }
}

export interface FilePreviewTextResult {
  readonly text: string;
  readonly truncated: boolean;
}

const FILE_PREVIEW_PROGRESSIVE_HEAD_BYTES = 32 * 1024;

export interface ReadFilePreviewOptions {
  /** Called once as soon as the initial head chunk arrives so callers can paint immediately. */
  readonly onPartial?: (partial: FilePreviewTextResult) => void;
  readonly partialThresholdBytes?: number;
  /** Optional transfer metadata so streamed text fetches passively update link speed. */
  readonly transferUrl?: string | undefined;
  readonly environmentId?: string | null | undefined;
  readonly requestStartedAt?: number | undefined;
  readonly estimator?: TransferSpeedEstimator | undefined;
}

function concatUint8Arrays(chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength === totalLength) return chunks[0]!;
  const bytes = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Consume only a bounded prefix, even when a host ignores the requested HTTP range. */
export async function readFilePreviewResponse(
  response: Pick<Response, "ok" | "body"> & Partial<Pick<Response, "status" | "headers" | "url">>,
  signal: AbortSignal,
  options?: ReadFilePreviewOptions,
): Promise<FilePreviewTextResult> {
  const headersReceivedAt = globalThis.performance.now();
  if (!response.ok) {
    // A streamed error body holds the connection open until GC otherwise.
    void response.body?.cancel().catch(() => undefined);
    throw translatableError(msg("The file could not be loaded. Reconnect and try again."));
  }
  if (signal.aborted) throw translatableError(msg("Preview cancelled."));
  const limit = FILE_TEXT_PREVIEW_MAX_BYTES + 1;
  const reader = response.body?.getReader();
  if (!reader)
    throw translatableError(msg("Streaming file previews are unavailable in this runtime."));
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  const partialThreshold = options?.partialThresholdBytes ?? FILE_PREVIEW_PROGRESSIVE_HEAD_BYTES;
  let emittedPartial = false;
  try {
    while (length < limit) {
      if (signal.aborted) throw translatableError(msg("Preview cancelled."));
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value.subarray(0, limit - length);
      chunks.push(chunk);
      length += chunk.length;
      if (
        !emittedPartial &&
        options?.onPartial !== undefined &&
        length >= partialThreshold &&
        length < limit
      ) {
        emittedPartial = true;
        try {
          const headBytes = concatUint8Arrays(chunks, length);
          const decoded = decodeFilePreviewText(headBytes);
          if (!signal.aborted) {
            options.onPartial({ text: decoded.text, truncated: true });
          }
        } catch {
          // Wait for full buffer if initial prefix splits a non-UTF8 or multi-byte sequence.
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel();
  }
  if (signal.aborted) throw translatableError(msg("Preview cancelled."));
  const bodyCompletedAt = globalThis.performance.now();
  const transferUrl = options?.transferUrl ?? response.url;
  if (transferUrl && response.headers && typeof response.status === "number") {
    observeFetchResponseTransfer({
      url: transferUrl,
      response: {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
      },
      bodyBytesRead: length,
      headersReceivedAt,
      bodyCompletedAt,
      requestStartedAt: options?.requestStartedAt,
      environmentId: options?.environmentId,
      source: "file-preview-stream",
      estimator: options?.estimator,
    });
  }
  const bytes = concatUint8Arrays(chunks, length);
  return decodeFilePreviewText(bytes);
}

const DEFAULT_PREVIEW_TEXT_CACHE_MAX_ENTRIES = 16;
const DEFAULT_PREVIEW_TEXT_CACHE_MAX_CHARS = 4 * 1024 * 1024;

export interface FilePreviewTextCache {
  readonly get: (key: string) => FilePreviewTextResult | undefined;
  readonly set: (key: string, value: FilePreviewTextResult) => void;
  readonly delete: (key: string) => void;
  readonly clearByPrefix: (prefix: string) => void;
  readonly clear: () => void;
}

/** Bounded in-memory LRU cache for immutable attachment / revisioned file preview text. */
export function createFilePreviewTextCache(options?: {
  readonly maxEntries?: number;
  readonly maxChars?: number;
}): FilePreviewTextCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_PREVIEW_TEXT_CACHE_MAX_ENTRIES;
  const maxChars = options?.maxChars ?? DEFAULT_PREVIEW_TEXT_CACHE_MAX_CHARS;
  const entries = new Map<string, FilePreviewTextResult>();
  let totalChars = 0;

  const evictOldest = () => {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) return;
    const oldest = entries.get(oldestKey);
    entries.delete(oldestKey);
    totalChars -= oldest?.text.length ?? 0;
  };

  return {
    get: (key) => {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set: (key, value) => {
      if (value.text.length > maxChars) return;
      const existing = entries.get(key);
      if (existing !== undefined) {
        totalChars -= existing.text.length;
        entries.delete(key);
      }
      while (entries.size >= maxEntries || totalChars + value.text.length > maxChars) {
        if (entries.size === 0) break;
        evictOldest();
      }
      entries.set(key, value);
      totalChars += value.text.length;
    },
    delete: (key) => {
      const existing = entries.get(key);
      if (existing === undefined) return;
      totalChars -= existing.text.length;
      entries.delete(key);
    },
    clearByPrefix: (prefix) => {
      for (const [key, value] of entries) {
        if (key.startsWith(prefix)) {
          totalChars -= value.text.length;
          entries.delete(key);
        }
      }
    },
    clear: () => {
      entries.clear();
      totalChars = 0;
    },
  };
}

export const sharedFilePreviewTextCache = createFilePreviewTextCache();

const ASSET_ROUTE_PREFIX = "/api/assets/";
const PREVIEWABLE_RASTER_EXTENSION = /\.(?:png|jpe?g)$/i;
const PREVIEWABLE_RASTER_MIME = /^image\/(?:png|jpe?g)$/i;
const NON_PREVIEWABLE_IMAGE_EXTENSION = /\.(?:svg|gif|hei[cf]|tiff?|ico|bmp|webp|avif)$/i;
const NON_PREVIEWABLE_IMAGE_MIME =
  /^image\/(?:svg\+xml|gif|hei[cf]|tiff|x-icon|vnd\.microsoft\.icon|bmp|webp|avif)$/i;

// A local 206 avoids compression and decompression. Remote previews benefit from a compressed 200.
export function shouldRequestTextPreviewRange(sizeBytes: number, url?: string): boolean {
  if (sizeBytes > FILE_TEXT_PREVIEW_MAX_BYTES) return true;
  if (!url) return false;
  try {
    return isLocalLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export interface BuildImagePreviewUrlOptions {
  readonly maxWidth?: number;
  readonly quality?: number;
  readonly name?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly environmentId?: string | null | undefined;
  /** Original file size in bytes when known (skips preview on low-speed links when too small to benefit). */
  readonly sizeBytes?: number | undefined;
  /** "auto" (default) chooses based on passively observed link speed; "preview"/"original" override explicitly. */
  readonly mode?: "auto" | "preview" | "original" | undefined;
  readonly estimator?: TransferSpeedEstimator | undefined;
  readonly now?: number | undefined;
}

/**
 * Builds an on-demand server-resized preview URL for signed `/api/assets/` PNG/JPEG images
 * when adaptive transfer-speed policy indicates preview is beneficial.
 * Returns the original URL untouched for localhost, non-asset URLs, animated/unsupported formats,
 * high-speed links, or when preview has no net benefit.
 */
export function buildImagePreviewUrl(url: string, options?: BuildImagePreviewUrlOptions): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    isLocalLoopbackHost(parsed.hostname) ||
    !parsed.pathname.startsWith(ASSET_ROUTE_PREFIX)
  ) {
    return url;
  }
  const normalizedMime = options?.mimeType?.split(";", 1)[0]?.trim() ?? "";
  const candidateName = options?.name ?? parsed.pathname;
  if (
    NON_PREVIEWABLE_IMAGE_MIME.test(normalizedMime) ||
    NON_PREVIEWABLE_IMAGE_EXTENSION.test(candidateName) ||
    NON_PREVIEWABLE_IMAGE_EXTENSION.test(parsed.pathname)
  ) {
    return url;
  }
  const isRaster =
    PREVIEWABLE_RASTER_MIME.test(normalizedMime) ||
    PREVIEWABLE_RASTER_EXTENSION.test(candidateName) ||
    PREVIEWABLE_RASTER_EXTENSION.test(parsed.pathname);
  if (!isRaster) return url;

  const mode = options?.mode ?? "auto";
  if (mode === "original") return url;
  if (mode === "auto") {
    const estimator = options?.estimator ?? sharedTransferSpeedEstimator;
    ensureBrowserNetworkResetListeners(estimator);
    if (
      !estimator.shouldUseImagePreview({
        url,
        environmentId: options?.environmentId,
        sizeBytes: options?.sizeBytes,
        now: options?.now,
      })
    ) {
      return url;
    }
  }

  const maxWidth = Math.max(64, Math.min(2048, Math.round(options?.maxWidth ?? 1280)));
  parsed.searchParams.set("preview", "1");
  parsed.searchParams.set("w", String(maxWidth));
  if (options?.quality !== undefined) {
    const quality = Math.max(50, Math.min(92, Math.round(options.quality)));
    parsed.searchParams.set("q", String(quality));
  }
  return parsed.toString();
}

/**
 * Builds an on-demand single-page PDF preview URL for signed `/api/assets/` PDFs.
 * Returns null for local URIs or non-asset URLs so callers keep the direct path.
 */
export function buildPdfPagePreviewUrl(
  url: string,
  options?: { readonly page?: number; readonly previewOnly?: boolean },
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.pathname.startsWith(ASSET_ROUTE_PREFIX)
  ) {
    return null;
  }
  const page =
    options?.page !== undefined && Number.isSafeInteger(options.page) && options.page > 0
      ? options.page
      : 1;
  parsed.hash = "";
  parsed.searchParams.set("pdf-page", String(page));
  if (options?.previewOnly) {
    parsed.searchParams.set("preview-only", "1");
  }
  return parsed.toString();
}
