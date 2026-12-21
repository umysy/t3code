import { filePreviewResponseSize } from "@t3tools/client-runtime/file-preview";
import { sharedCrossSessionImageCache } from "@t3tools/client-runtime/image-preview-cache";
import { observeFetchResponseTransfer } from "@t3tools/client-runtime/transfer-speed";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport, PDFWorker } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import fallbackUrl from "pdfjs-dist/wasm/openjpeg_nowasm_fallback.js?url";
import { PreviewError } from "./previewFailure";

GlobalWorkerOptions.workerSrc = workerUrl;

const standardFonts = import.meta.glob<string>(
  "../../../node_modules/pdfjs-dist/standard_fonts/*",
  { query: "?url", import: "default", eager: true },
);
const cMaps = import.meta.glob<string>("../../../node_modules/pdfjs-dist/cmaps/*.bcmap", {
  query: "?url",
  import: "default",
  eager: true,
});
const wasm = import.meta.glob<string>("../../../node_modules/pdfjs-dist/wasm/*.{wasm,js}", {
  query: "?url",
  import: "default",
  eager: true,
});
export class BinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const assets = kind === "cMapUrl" ? cMaps : kind === "wasmUrl" ? wasm : standardFonts;
    const directory = kind === "cMapUrl" ? "cmaps" : kind === "wasmUrl" ? "wasm" : "standard_fonts";
    const url = assets[`../../../node_modules/pdfjs-dist/${directory}/${filename}`];
    if (!url) throw new Error(`Unsupported PDF ${directory} asset.`);
    const response = await fetch(url);
    if (!response.ok || response.headers.get("content-type")?.startsWith("text/html"))
      throw new Error(`PDF ${directory} asset unavailable.`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

export const PDF_RANGE_CHUNK_BYTES = 64 * 1024;
const PDF_CACHE_MAX_DOCS = 8;
const PDF_CACHE_MAX_BYTES = 24 * 1024 * 1024;

interface CachedRangeDocument {
  readonly totalLength: number;
  readonly initialChunk: Uint8Array;
  readonly chunks: Map<string, Uint8Array>;
  readonly etag: string | null;
  expires: number;
  cachedBytes: number;
}

const documents = new Map<string, CachedRangeDocument>();

export function clearPdfDocumentCacheForEnvironment(environmentId: string): void {
  const prefix = `${environmentId}:`;
  for (const key of documents.keys()) {
    if (key.startsWith(prefix)) documents.delete(key);
  }
}

sharedCrossSessionImageCache.registerCleanupListener((event) => {
  if (event.scope === "all") {
    documents.clear();
  } else if (event.scope === "environment" && event.environmentId) {
    clearPdfDocumentCacheForEnvironment(event.environmentId);
  }
});

/** Detects PDF `/Linearized` header marker in the first 1 KiB (ASCII). */
function isLinearizedPdfHead(initialChunk: Uint8Array): boolean {
  const limit = Math.min(initialChunk.byteLength, 1024);
  const needle = "/Linearized";
  outer: for (let i = 0; i <= limit - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (initialChunk[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

function freshUntil(response: Response) {
  const policy = response.headers.get("cache-control") ?? "";
  const seconds = Number(/(?:^|,)\s*max-age=(\d+)/i.exec(policy)?.[1]);
  if (!seconds || /no-store|no-cache|must-revalidate/i.test(policy)) return 0;
  const age = Number(response.headers.get("age") ?? 0);
  const sent = Date.parse(response.headers.get("date") ?? "");
  const now = Date.now();
  return Math.min(
    now + 300_000,
    (Number.isFinite(sent) ? Math.min(sent, now) : now) + (seconds - age) * 1000,
  );
}

function retain(src: string, entry: CachedRangeDocument) {
  documents.delete(src);
  if (entry.expires <= Date.now() || entry.cachedBytes > PDF_CACHE_MAX_BYTES) return;
  documents.set(src, entry);
  let bytes = 0;
  for (const doc of documents.values()) bytes += doc.cachedBytes;
  for (const [key, doc] of documents) {
    if (documents.size <= PDF_CACHE_MAX_DOCS && bytes <= PDF_CACHE_MAX_BYTES) break;
    documents.delete(key);
    bytes -= doc.cachedBytes;
  }
}

function unavailable() {
  return new PreviewError({ code: "document-unavailable" });
}

async function boundedBytes(response: Response, limit: number) {
  if (!response.ok || !response.body) throw unavailable();
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new PreviewError({ code: "document-too-large", sizeBytes: size });
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (chunks.length === 1) return chunks[0]!;
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function readRange(response: Response, begin: number, end: number, total: number) {
  if (
    response.status !== 206 ||
    response.headers.get("content-range") !== `bytes ${begin}-${end - 1}/${total}`
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw unavailable();
  }
  const bytes = await boundedBytes(response, end - begin);
  if (bytes.length !== end - begin) throw unavailable();
  return bytes;
}

class PdfHttpRangeTransport extends PDFDataRangeTransport {
  private aborted = false;
  private readonly src: string;
  private readonly cacheKey: string;
  private readonly signal: AbortSignal;
  private readonly options: PdfLoadOptions;
  private readonly entry: CachedRangeDocument;
  private readonly inFlightChunks = new Map<string, Promise<Uint8Array>>();
  private prefetchedTail: { readonly key: string; readonly slice: Uint8Array } | null = null;
  constructor(
    src: string,
    cacheKey: string,
    signal: AbortSignal,
    options: PdfLoadOptions,
    entry: CachedRangeDocument,
  ) {
    super(entry.totalLength, entry.initialChunk.slice());
    this.src = src;
    this.cacheKey = cacheKey;
    this.signal = signal;
    this.options = options;
    this.entry = entry;
  }

  private fetchChunk(begin: number, stop: number, priority: "high" | "low"): Promise<Uint8Array> {
    const key = `${begin}-${stop - 1}`;
    const existing = this.inFlightChunks.get(key);
    if (existing !== undefined) return existing;

    const requestStartedAt = performance.now();
    const fetchInit: RequestInit & { priority?: "high" | "low" } = {
      signal: this.signal,
      cache: this.options.cache ?? "default",
      headers: { Range: `bytes=${key}` },
      priority,
    };
    const promise = fetch(this.src, fetchInit)
      .then(async (response) => {
        const headersReceivedAt = performance.now();
        if (this.entry.etag && response.headers.get("etag") !== this.entry.etag) {
          void response.body?.cancel().catch(() => undefined);
          throw unavailable();
        }
        const slice = await readRange(response, begin, stop, this.length);
        observeFetchResponseTransfer({
          url: this.src,
          response,
          bodyBytesRead: slice.byteLength,
          requestStartedAt,
          headersReceivedAt,
          bodyCompletedAt: performance.now(),
          source: "pdf-range",
        });
        if (!this.aborted && !this.signal.aborted) {
          if (documents.get(this.cacheKey) === this.entry && !this.entry.chunks.has(key)) {
            this.entry.expires = Math.min(this.entry.expires, freshUntil(response));
            if (
              this.entry.expires > Date.now() &&
              this.entry.cachedBytes + slice.length <= PDF_CACHE_MAX_BYTES
            ) {
              this.entry.chunks.set(key, slice.slice());
              this.entry.cachedBytes += slice.length;
              retain(this.cacheKey, this.entry);
            } else documents.delete(this.cacheKey);
          }
        }
        return slice;
      })
      .finally(() => {
        if (this.inFlightChunks.get(key) === promise) {
          this.inFlightChunks.delete(key);
        }
      });

    this.inFlightChunks.set(key, promise);
    return promise;
  }

  /**
   * Non-linearized remote PDFs store their xref/trailer at EOF; start fetching the aligned tail
   * chunk at low priority in parallel with pdf.js worker boot so `requestDataRange` coalesces
   * onto it without an extra RTT, while skipping loopback where RTT is zero.
   */
  prefetchTail() {
    if (this.aborted || this.signal.aborted) return;
    if (this.length <= PDF_RANGE_CHUNK_BYTES) return;
    if (isLinearizedPdfHead(this.entry.initialChunk)) return;
    try {
      const resolvedUrl = new URL(
        this.src,
        typeof window !== "undefined" ? window.location.href : undefined,
      );
      if (isLocalLoopbackHost(resolvedUrl.hostname)) return;
    } catch {
      // Non-URL src stays eligible for remote tail prefetch.
    }
    const tailBegin = Math.floor((this.length - 1) / PDF_RANGE_CHUNK_BYTES) * PDF_RANGE_CHUNK_BYTES;
    if (tailBegin < PDF_RANGE_CHUNK_BYTES) return;
    const key = `${tailBegin}-${this.length - 1}`;
    if (this.entry.chunks.has(key) || this.inFlightChunks.has(key)) return;
    void this.fetchChunk(tailBegin, this.length, "low")
      .then((slice) => {
        if (!this.aborted && !this.signal.aborted && !this.entry.chunks.has(key)) {
          this.prefetchedTail = { key, slice };
        }
      })
      .catch(() => undefined);
  }

  override requestDataRange(begin: number, end: number) {
    if (this.aborted || this.signal.aborted) return;
    const stop = Math.min(end, this.length);
    const key = `${begin}-${stop - 1}`;
    const cached = this.entry.chunks.get(key);
    if (cached) {
      this.onDataRange(begin, cached.slice());
      return;
    }
    if (this.prefetchedTail?.key === key) {
      const slice = this.prefetchedTail.slice;
      this.prefetchedTail = null;
      this.onDataRange(begin, slice.slice());
      return;
    }
    void this.fetchChunk(begin, stop, "high")
      .then((slice) => {
        if (this.aborted || this.signal.aborted) return;
        this.onDataRange(begin, slice.slice());
      })
      .catch(() => {
        if (this.aborted || this.signal.aborted) return;
        this.aborted = true;
        if (documents.get(this.cacheKey) === this.entry) documents.delete(this.cacheKey);
        this.options.onRangeError?.();
      });
  }
  override abort() {
    this.aborted = true;
    this.prefetchedTail = null;
    this.inFlightChunks.clear();
  }
}

interface PdfLoadOptions {
  readonly cache?: RequestCache;
  /** Optional credential-free environment+revision key so chunk cache survives signed URL renewals. */
  readonly cacheKey?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly onRangeError?: () => void;
}
function isHttpPdfUrl(src: string): boolean {
  if (/^https?:/i.test(src)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return false;
  return typeof window === "undefined" || /^https?:$/i.test(window.location.protocol);
}

// Without a shared worker, pdf.js starts a worker and recompiles its 1.3 MB script for every document.
let worker: PDFWorker | undefined;

export function warmPdfWorker() {
  worker ??= new PDFWorker();
}

export type PdfSourceInput = ArrayBuffer | PDFDataRangeTransport;

export async function loadPdfSource(
  src: string,
  signal: AbortSignal,
  limit: number,
  options: PdfLoadOptions = {},
): Promise<PdfSourceInput> {
  signal.throwIfAborted();
  if (options.sizeBytes !== undefined && options.sizeBytes > limit)
    throw new PreviewError({ code: "document-too-large", sizeBytes: options.sizeBytes });
  warmPdfWorker();
  const cacheMode = options.cache ?? "default";
  const cacheKey = options.cacheKey ?? src;
  const cached = documents.get(cacheKey);
  const open = (entry: CachedRangeDocument) =>
    entry.totalLength === entry.initialChunk.length
      ? entry.initialChunk.slice().buffer
      : new PdfHttpRangeTransport(src, cacheKey, signal, options, entry);
  if (cached) {
    documents.delete(cacheKey);
    if (
      cacheMode === "default" &&
      cached.expires > Date.now() &&
      (options.sizeBytes === undefined || cached.totalLength === options.sizeBytes)
    ) {
      if (cached.totalLength > limit)
        throw new PreviewError({ code: "document-too-large", sizeBytes: cached.totalLength });
      retain(cacheKey, cached);
      return open(cached);
    }
  }
  const isHttp = isHttpPdfUrl(src);
  const request = (range: boolean) => {
    const fetchInit: RequestInit & { priority?: "high" | "low" } = {
      signal,
      cache: cacheMode,
      priority: "high",
      ...(range ? { headers: { Range: `bytes=0-${PDF_RANGE_CHUNK_BYTES - 1}` } } : {}),
    };
    return fetch(src, fetchInit).catch(() => {
      signal.throwIfAborted();
      throw unavailable();
    });
  };
  let requestStartedAt = performance.now();
  let response = await request(isHttp);
  // Older servers omit Content-Range from CORS exposed headers.
  if (isHttp && response.status === 206 && !response.headers.has("content-range")) {
    void response.body?.cancel().catch(() => undefined);
    requestStartedAt = performance.now();
    response = await request(false);
  }
  const headersReceivedAt = performance.now();
  const sizeBytes = filePreviewResponseSize(response);
  if (response.status === 413 || (sizeBytes ?? 0) > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new PreviewError({ code: "document-too-large", sizeBytes });
  }
  if (response.status === 206 && sizeBytes === undefined) {
    void response.body?.cancel().catch(() => undefined);
    throw unavailable();
  }
  const initialChunk =
    response.status === 206 && sizeBytes !== undefined
      ? await readRange(response, 0, Math.min(sizeBytes, PDF_RANGE_CHUNK_BYTES), sizeBytes)
      : await boundedBytes(response, limit);
  if (isHttp) {
    observeFetchResponseTransfer({
      url: src,
      response,
      bodyBytesRead: initialChunk.byteLength,
      requestStartedAt,
      headersReceivedAt,
      bodyCompletedAt: performance.now(),
      source: response.status === 206 ? "pdf-initial-range" : "pdf-full",
    });
  }
  signal.throwIfAborted();
  const entry: CachedRangeDocument = {
    totalLength: response.status === 206 ? sizeBytes! : initialChunk.length,
    initialChunk,
    chunks: new Map(),
    cachedBytes: initialChunk.length,
    etag: response.headers.get("etag"),
    expires: isHttp && cacheMode !== "no-store" ? freshUntil(response) : 0,
  };
  if (entry.expires > Date.now() && entry.cachedBytes <= PDF_CACHE_MAX_BYTES)
    retain(cacheKey, entry);
  if (entry.totalLength === initialChunk.length && !documents.has(cacheKey))
    return initialChunk.buffer;
  return open(entry);
}
export function openPdf(source: PdfSourceInput) {
  warmPdfWorker();
  if (source instanceof PdfHttpRangeTransport) {
    source.prefetchTail();
  }
  const base = {
    worker,
    useSystemFonts: true,
    useWorkerFetch: false,
    BinaryDataFactory,
    // PDF.js imports JavaScript decoders directly, bypassing BinaryDataFactory.
    wasmUrl: new URL(".", new URL(fallbackUrl, window.location.href)).href,
    canvasMaxAreaInBytes: 32 * 1024 * 1024,
    useWasm: true,
  };
  if (source instanceof ArrayBuffer) {
    return getDocument({
      ...base,
      data: new Uint8Array(source),
    });
  }
  return getDocument({
    ...base,
    range: source,
    rangeChunkSize: PDF_RANGE_CHUNK_BYTES,
    disableAutoFetch: true,
    disableStream: true,
  });
}
