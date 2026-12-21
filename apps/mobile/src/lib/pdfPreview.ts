import { buildPdfPagePreviewUrl } from "@t3tools/client-runtime/file-preview";
import { observeFetchResponseTransfer } from "@t3tools/client-runtime/transfer-speed";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { File, FileMode } from "expo-file-system";
import { fetch } from "expo/fetch";
import { msg } from "gt-react-native";

import {
  downloadAttachmentForPreview,
  writeGeneratedAttachmentFile,
  type AttachmentPreviewFile,
} from "./attachmentDownload";
import { m } from "../i18n/messages";
import { isPdfPreviewUri, pdfInitialPage, pdfLinkUrl } from "./pdfPreviewUrl";

export { isPdfPreviewUri, pdfInitialPage, pdfLinkUrl };

const MAX_CACHED_PDF_PREVIEWS = 8;
const PDF_PREVIEW_CACHE_TTL_MS = 15 * 60_000;
const MAX_FAST_PREVIEW_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_FAST_PREVIEW_FULL_BYTES = 2 * 1024 * 1024;

export interface PdfPreviewCacheIdentity {
  readonly environmentId: EnvironmentId;
  readonly resourceKey: string;
  /** Server-reported revision for mutable host files; required unless `immutable` is true. */
  readonly fileRevision?: string | null;
  /** True only for content-addressed immutable resources (e.g. uploaded attachments). */
  readonly immutable?: boolean;
}

interface CachedPdfEntry {
  readonly file: AttachmentPreviewFile;
  readonly identity?: PdfPreviewCacheIdentity;
  activeRefs: number;
  cachedAt: number;
  evicted: boolean;
}

interface InFlightPdfDownload {
  readonly promise: Promise<CachedPdfEntry | null>;
  readonly controller: AbortController;
  readonly environmentId?: EnvironmentId;
  waiters: number;
  superseded: boolean;
}

const pdfPreviewCache = new Map<string, CachedPdfEntry>();
const inFlightPdfDownloads = new Map<string, InFlightPdfDownload>();
interface PdfCacheScope {
  removed: boolean;
}
const scopes = new Map<EnvironmentId, PdfCacheScope>();
function cacheScope(identity?: PdfPreviewCacheIdentity | null) {
  if (!identity) return undefined;
  let scope = scopes.get(identity.environmentId);
  if (!scope) {
    scope = { removed: false };
    scopes.set(identity.environmentId, scope);
  }
  return scope;
}

export function pdfPreviewCacheIdentityForResource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  fileRevision?: string | null,
): PdfPreviewCacheIdentity | null {
  switch (resource._tag) {
    case "attachment":
      return {
        environmentId,
        resourceKey: `attachment:${resource.attachmentId}`,
        immutable: true,
      };
    case "media-file":
      return fileRevision
        ? {
            environmentId,
            resourceKey: JSON.stringify([resource._tag, resource.threadId, resource.path]),
            fileRevision,
          }
        : null;
    case "workspace-file":
      return fileRevision
        ? {
            environmentId,
            resourceKey: JSON.stringify([resource._tag, resource.threadId, resource.path]),
            fileRevision,
          }
        : null;
    case "draft-workspace-file":
      return fileRevision
        ? {
            environmentId,
            resourceKey: JSON.stringify([resource._tag, resource.cwd, resource.path]),
            fileRevision,
          }
        : null;
    default:
      return null;
  }
}

function isCacheableIdentity(
  identity: PdfPreviewCacheIdentity | null | undefined,
): identity is PdfPreviewCacheIdentity {
  if (!identity) return false;
  return (
    identity.immutable === true ||
    (typeof identity.fileRevision === "string" && identity.fileRevision.length > 0)
  );
}

function matchesSameResource(
  left: PdfPreviewCacheIdentity | undefined,
  right: PdfPreviewCacheIdentity,
): boolean {
  return (
    left !== undefined &&
    left.environmentId === right.environmentId &&
    left.resourceKey === right.resourceKey
  );
}

function matchesCacheIdentity(
  left: PdfPreviewCacheIdentity | undefined,
  right: PdfPreviewCacheIdentity,
): boolean {
  if (!matchesSameResource(left, right)) return false;
  if (right.immutable === true) return left?.immutable === true;
  return (
    typeof right.fileRevision === "string" &&
    right.fileRevision.length > 0 &&
    left?.fileRevision === right.fileRevision
  );
}

function findCachedPdfEntry(
  source: string,
  cacheIdentity?: PdfPreviewCacheIdentity | null,
): readonly [string, CachedPdfEntry] | null {
  const direct = pdfPreviewCache.get(source);
  if (direct !== undefined) {
    if (
      !isCacheableIdentity(cacheIdentity) ||
      matchesCacheIdentity(direct.identity, cacheIdentity)
    ) {
      return [source, direct];
    }
    evictSpecificEntry(source, direct);
  }
  if (!isCacheableIdentity(cacheIdentity)) return null;
  for (const [key, entry] of pdfPreviewCache) {
    if (!entry.evicted && matchesCacheIdentity(entry.identity, cacheIdentity)) {
      return [key, entry];
    }
  }
  return null;
}

/** Clears in-memory PDF previews and aborts in-flight downloads owned by an environment. */
export async function clearPdfPreviewCacheForEnvironment(
  environmentId: EnvironmentId,
): Promise<void> {
  const scope = scopes.get(environmentId);
  if (scope) {
    scope.removed = true;
    scopes.delete(environmentId);
  }
  for (const [source, flight] of inFlightPdfDownloads) {
    if (flight.environmentId === environmentId) {
      inFlightPdfDownloads.delete(source);
      flight.controller.abort();
    }
  }
  for (const [source, entry] of pdfPreviewCache) {
    if (entry.identity?.environmentId === environmentId) evictSpecificEntry(source, entry);
  }
}

/** Resets only the in-memory PDF cache (used by tests to simulate an app restart). */
export function resetPdfPreviewMemoryCacheForTesting(): void {
  for (const [source, entry] of pdfPreviewCache.entries()) {
    evictSpecificEntry(source, entry);
  }
  for (const inFlight of inFlightPdfDownloads.values()) {
    inFlight.superseded = true;
    inFlight.controller.abort();
  }
  inFlightPdfDownloads.clear();
}

function disposeEntryIfUnused(entry: CachedPdfEntry) {
  if (entry.evicted && entry.activeRefs <= 0) {
    entry.file.dispose();
  }
}

function evictSpecificEntry(source: string, entry: CachedPdfEntry) {
  if (pdfPreviewCache.get(source) === entry) {
    pdfPreviewCache.delete(source);
  }
  entry.evicted = true;
  disposeEntryIfUnused(entry);
}

function prunePdfPreviewCache(now: number) {
  for (const [key, entry] of pdfPreviewCache) {
    if (entry.activeRefs <= 0 && now - entry.cachedAt > PDF_PREVIEW_CACHE_TTL_MS) {
      pdfPreviewCache.delete(key);
      entry.evicted = true;
      disposeEntryIfUnused(entry);
    }
  }
  while (pdfPreviewCache.size >= MAX_CACHED_PDF_PREVIEWS) {
    let victimKey: string | undefined;
    for (const [key, entry] of pdfPreviewCache) {
      if (entry.activeRefs <= 0) {
        victimKey = key;
        break;
      }
    }
    if (victimKey === undefined) break;
    const victim = pdfPreviewCache.get(victimKey)!;
    pdfPreviewCache.delete(victimKey);
    victim.evicted = true;
    disposeEntryIfUnused(victim);
  }
}

function createEntryLease(entry: CachedPdfEntry): AttachmentPreviewFile {
  let released = false;
  return {
    uri: entry.file.uri,
    share: entry.file.share,
    dispose: () => {
      if (released) return;
      released = true;
      entry.activeRefs -= 1;
      disposeEntryIfUnused(entry);
    },
  };
}

function leaseCachedPdfEntry(source: string, entry: CachedPdfEntry): AttachmentPreviewFile {
  entry.activeRefs += 1;
  entry.cachedAt = Date.now();
  if (!entry.evicted && pdfPreviewCache.get(source) === entry) {
    pdfPreviewCache.delete(source);
    pdfPreviewCache.set(source, entry);
  }
  return createEntryLease(entry);
}

function storeCachedPdfEntry(
  source: string,
  file: AttachmentPreviewFile,
  identity?: PdfPreviewCacheIdentity | null,
): CachedPdfEntry {
  const existing = pdfPreviewCache.get(source);
  if (existing !== undefined) {
    evictSpecificEntry(source, existing);
  }
  if (identity) {
    for (const [key, entry] of pdfPreviewCache) {
      if (matchesSameResource(entry.identity, identity)) {
        evictSpecificEntry(key, entry);
      }
    }
  }
  prunePdfPreviewCache(Date.now());
  const entry: CachedPdfEntry = {
    file,
    ...(identity ? { identity } : {}),
    activeRefs: 0,
    cachedAt: Date.now(),
    evicted: false,
  };
  pdfPreviewCache.set(source, entry);
  return entry;
}

/** Discards a retained local PDF copy (and supersedes any in-flight download) so explicit retries fetch fresh bytes. */
export function evictPdfPreviewCache(uri: string, cacheIdentity?: PdfPreviewCacheIdentity | null) {
  const source = uri.split("#", 1)[0]!;
  const inFlight = inFlightPdfDownloads.get(source);
  if (inFlight !== undefined) {
    inFlight.superseded = true;
    inFlightPdfDownloads.delete(source);
  }
  const entry = pdfPreviewCache.get(source);
  if (entry) evictSpecificEntry(source, entry);
  if (cacheIdentity) {
    for (const [key, candidate] of pdfPreviewCache) {
      if (matchesSameResource(candidate.identity, cacheIdentity)) {
        evictSpecificEntry(key, candidate);
      }
    }
  }
}

function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  );
}

async function verifyPdfHeader(fileUri: string): Promise<boolean> {
  const handle = new File(fileUri).open(FileMode.ReadOnly);
  try {
    const header = await handle.readBytes(5);
    return hasPdfMagicHeader(header);
  } finally {
    handle.close();
  }
}

async function tryLeaseCachedPdf(
  source: string,
  cacheIdentity: PdfPreviewCacheIdentity | null | undefined,
  signal: AbortSignal,
): Promise<AttachmentPreviewFile | null> {
  const match = findCachedPdfEntry(source, cacheIdentity);
  if (match === null) return null;
  const [cachedKey, existing] = match;
  if (existing.evicted || Date.now() - existing.cachedAt > PDF_PREVIEW_CACHE_TTL_MS) {
    evictSpecificEntry(cachedKey, existing);
    return null;
  }
  // Hold a validation lease across the async header read so concurrent eviction/pruning
  // cannot delete the file underneath us while verification is in flight.
  existing.activeRefs += 1;
  let handedOff = false;
  try {
    const stillValid = await verifyPdfHeader(existing.file.uri).catch(() => false);
    if (signal.aborted) return null;
    if (stillValid && !existing.evicted && pdfPreviewCache.get(cachedKey) === existing) {
      existing.cachedAt = Date.now();
      pdfPreviewCache.delete(cachedKey);
      pdfPreviewCache.set(source, existing);
      handedOff = true;
      return createEntryLease(existing);
    }
    if (!stillValid) {
      evictSpecificEntry(cachedKey, existing);
    }
    return null;
  } finally {
    if (!handedOff) {
      existing.activeRefs -= 1;
      disposeEntryIfUnused(existing);
    }
  }
}

function startCoalescedDownload(
  source: string,
  cacheIdentity?: PdfPreviewCacheIdentity | null,
): InFlightPdfDownload {
  const controller = new AbortController();
  const state: InFlightPdfDownload = {
    controller,
    ...(cacheIdentity ? { environmentId: cacheIdentity.environmentId } : {}),
    waiters: 0,
    superseded: false,
    promise: Promise.resolve(null),
  };
  const promise = (async (): Promise<CachedPdfEntry | null> => {
    const downloaded = await downloadAttachmentForPreview({
      url: source,
      attachment: { name: "preview.pdf", mimeType: "application/pdf" },
      signal: controller.signal,
    });
    if (downloaded === null) return null;
    try {
      if (!(await verifyPdfHeader(downloaded.uri))) {
        throw new Error(
          m(msg("The server did not return a PDF. Check the connection and try again.")),
        );
      }
      if (controller.signal.aborted) {
        downloaded.dispose();
        return null;
      }
      if (state.superseded || !("share" in downloaded)) {
        // Superseded by an explicit retry/eviction: do not publish to cache; dispose once waiters finish.
        const ephemeral: CachedPdfEntry = {
          file: downloaded,
          activeRefs: 1,
          cachedAt: Date.now(),
          evicted: true,
        };
        return ephemeral;
      }
      const entry = storeCachedPdfEntry(source, downloaded, cacheIdentity);
      // Hold 1 transient settlement ref until all waiters acquire their own leases in the microtask turn.
      entry.activeRefs += 1;
      return entry;
    } catch (error) {
      downloaded.dispose();
      if (controller.signal.aborted) return null;
      throw error;
    }
  })().finally(() => {
    if (inFlightPdfDownloads.get(source) === state) inFlightPdfDownloads.delete(source);
  });
  (state as { promise: Promise<CachedPdfEntry | null> }).promise = promise;
  // Release the transient settlement ref after all current `.then` waiters have leased the entry.
  void promise.then(
    (entry) => {
      if (!entry) return;
      queueMicrotask(() => {
        entry.activeRefs -= 1;
        disposeEntryIfUnused(entry);
      });
    },
    () => undefined,
  );
  inFlightPdfDownloads.set(source, state);
  return state;
}

export async function preparePdfPreview(
  uri: string,
  signal: AbortSignal,
  cacheIdentity?: PdfPreviewCacheIdentity | null,
) {
  const scope = cacheScope(cacheIdentity);
  if (signal.aborted || scope?.removed) return null;
  const source = uri.split("#", 1)[0]!;
  const isLocal = /^(file|content):/.test(source);
  if (isLocal) {
    if (!(await verifyPdfHeader(source))) {
      throw new Error(
        m(msg("The server did not return a PDF. Check the connection and try again.")),
      );
    }
    if (signal.aborted || scope?.removed) return null;
    return { uri: source, dispose: () => {} };
  }

  if (pdfPreviewCache.size > 0) {
    const cachedLease = await tryLeaseCachedPdf(source, cacheIdentity, signal);
    if (signal.aborted || scope?.removed) {
      cachedLease?.dispose();
      return null;
    }
    if (cachedLease !== null) return cachedLease;
  }

  const inFlight =
    inFlightPdfDownloads.get(source) ?? startCoalescedDownload(source, cacheIdentity);
  inFlight.waiters += 1;
  let detached = false;
  const onAbort = () => {
    if (detached) return;
    detached = true;
    inFlight.waiters -= 1;
    if (inFlight.waiters <= 0) {
      inFlight.controller.abort();
      if (inFlightPdfDownloads.get(source) === inFlight) {
        inFlightPdfDownloads.delete(source);
      }
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const entry = await inFlight.promise;
    if (signal.aborted || scope?.removed || entry === null) return null;
    return leaseCachedPdfEntry(source, entry);
  } catch (error) {
    if (signal.aborted || scope?.removed) return null;
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!detached) {
      detached = true;
      inFlight.waiters -= 1;
    }
  }
}

export type PreparedPdfPreview =
  | {
      readonly kind: "full";
      readonly uri: string;
      readonly share?: AttachmentPreviewFile["share"];
      readonly dispose: () => void;
    }
  | {
      readonly kind: "page";
      readonly uri: string;
      readonly page: number;
      readonly pageCount: number;
      readonly dispose: () => void;
    };

/**
 * Prepares an Android PDF preview with fast single-page rendering (`?pdf-page=N&preview-only=1`)
 * on cold remote signed assets, falling back cleanly to the full native download when unavailable.
 */
export async function preparePdfFirstPagePreview(
  uri: string,
  signal: AbortSignal,
  cacheIdentity?: PdfPreviewCacheIdentity | null,
): Promise<PreparedPdfPreview | null> {
  const scope = cacheScope(cacheIdentity);
  if (signal.aborted || scope?.removed) return null;
  const source = uri.split("#", 1)[0]!;
  if (/^(file|content):/.test(source)) {
    const local = await preparePdfPreview(uri, signal, cacheIdentity);
    return local ? { kind: "full", ...local } : null;
  }

  const cachedLease = await tryLeaseCachedPdf(source, cacheIdentity, signal);
  if (signal.aborted || scope?.removed) {
    cachedLease?.dispose();
    return null;
  }
  if (cachedLease !== null) {
    return { kind: "full", ...cachedLease };
  }

  const page = pdfInitialPage(uri);
  const previewUrl = buildPdfPagePreviewUrl(source, { page, previewOnly: true });
  if (previewUrl !== null) {
    try {
      const requestStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      const response = await fetch(previewUrl, { signal });
      const headersReceivedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      const previewMode = response.headers.get("x-t3-pdf-preview");
      const contentLength = Number(response.headers.get("content-length"));
      const hasKnownLength = Number.isSafeInteger(contentLength) && contentLength > 0;

      if (
        response.status === 200 &&
        previewMode === "page" &&
        hasKnownLength &&
        contentLength <= MAX_FAST_PREVIEW_PAGE_BYTES
      ) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        observeFetchResponseTransfer({
          url: previewUrl,
          response,
          bodyBytesRead: bytes.byteLength,
          requestStartedAt,
          headersReceivedAt,
          bodyCompletedAt: typeof performance !== "undefined" ? performance.now() : Date.now(),
          source: "mobile-pdf-page-preview",
        });
        if (signal.aborted || scope?.removed) return null;
        if (bytes.byteLength === contentLength && hasPdfMagicHeader(bytes)) {
          const generated = await writeGeneratedAttachmentFile({
            bytes,
            attachment: { name: `preview-page-${page}.pdf`, mimeType: "application/pdf" },
          });
          if (signal.aborted || scope?.removed) {
            generated.dispose();
            return null;
          }
          const pageCount = Math.max(
            page,
            Number(response.headers.get("x-t3-pdf-page-count")) || 1,
          );
          return {
            kind: "page",
            uri: generated.uri,
            page,
            pageCount,
            dispose: generated.dispose,
          };
        }
      } else if (
        response.status === 200 &&
        previewMode === "full" &&
        hasKnownLength &&
        contentLength <= MAX_FAST_PREVIEW_FULL_BYTES
      ) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        observeFetchResponseTransfer({
          url: previewUrl,
          response,
          bodyBytesRead: bytes.byteLength,
          requestStartedAt,
          headersReceivedAt,
          bodyCompletedAt: typeof performance !== "undefined" ? performance.now() : Date.now(),
          source: "mobile-pdf-full-preview",
        });
        if (signal.aborted || scope?.removed) return null;
        if (bytes.byteLength === contentLength && hasPdfMagicHeader(bytes)) {
          const generated = await writeGeneratedAttachmentFile({
            bytes,
            attachment: { name: "preview.pdf", mimeType: "application/pdf" },
          });
          if (signal.aborted || scope?.removed) {
            generated.dispose();
            return null;
          }
          const entry = storeCachedPdfEntry(source, generated, cacheIdentity);
          return { kind: "full", ...leaseCachedPdfEntry(source, entry) };
        }
      } else {
        // Older server or unavailable preview (e.g. encrypted PDF): abort streaming body immediately
        // and fall through to native streaming File.downloadFileAsync.
        void response.body?.cancel().catch(() => undefined);
      }
    } catch {
      if (signal.aborted || scope?.removed) return null;
      // Fall back cleanly to full native download.
    }
  }

  if (scope?.removed) return null;
  const full = await preparePdfPreview(uri, signal, cacheIdentity);
  return full ? { kind: "full", ...full } : null;
}
