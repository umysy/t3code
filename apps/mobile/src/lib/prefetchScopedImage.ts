import type { EnvironmentId } from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

import type { AttachmentPreviewFile } from "./attachmentDownload";

export type ScopedImagePrefetchOutcome = "cache-hit" | "prefetched" | "skipped" | "aborted";

export interface ScopedImagePrefetchDeps {
  readonly getCachePathAsync: (cacheKey: string) => Promise<string | null>;
  readonly writeToCacheAsync: (source: string, cacheKey: string) => Promise<void>;
  readonly download: (input: {
    readonly url: string;
    readonly attachment: { readonly name: string; readonly mimeType: string };
    readonly signal: AbortSignal;
    readonly environmentId?: EnvironmentId | null | undefined;
  }) => Promise<AttachmentPreviewFile | null>;
}

const defaultDeps: ScopedImagePrefetchDeps = {
  getCachePathAsync: async (cacheKey) => {
    const { Image } = await import("expo-image");
    if (typeof Image.getCachePathAsync !== "function") return null;
    return Image.getCachePathAsync(cacheKey);
  },
  writeToCacheAsync: async (source, cacheKey) => {
    const { Image } = await import("expo-image");
    if (typeof Image.writeToCacheAsync !== "function") return;
    await Image.writeToCacheAsync(source, cacheKey);
  },
  download: async (input) => {
    const { downloadAttachmentForPreview } = await import("./attachmentDownload");
    return downloadAttachmentForPreview(input);
  },
};

function isPrefetchableRemoteHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !isLocalLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Prefetches a remote image into `expo-image`'s disk cache under the exact custom `cacheKey`.
 * Skips cached keys and loopback URLs, respects `AbortSignal`, and always disposes temp files.
 */
export async function prefetchScopedImage(
  input: {
    readonly url: string;
    readonly cacheKey: string;
    readonly name: string;
    readonly mimeType: string;
    readonly environmentId?: EnvironmentId | null | undefined;
    readonly signal: AbortSignal;
  },
  deps: ScopedImagePrefetchDeps = defaultDeps,
): Promise<ScopedImagePrefetchOutcome> {
  if (input.signal.aborted) return "aborted";
  if (!input.cacheKey || !isPrefetchableRemoteHttpUrl(input.url)) return "skipped";

  const existingPath = await deps.getCachePathAsync(input.cacheKey).catch(() => null);
  if (input.signal.aborted) return "aborted";
  if (existingPath !== null) return "cache-hit";

  const downloaded = await deps
    .download({
      url: input.url,
      attachment: { name: input.name, mimeType: input.mimeType },
      signal: input.signal,
      environmentId: input.environmentId,
    })
    .catch(() => null);
  if (downloaded === null) return input.signal.aborted ? "aborted" : "skipped";

  try {
    if (input.signal.aborted) return "aborted";
    await deps.writeToCacheAsync(downloaded.uri, input.cacheKey);
    return "prefetched";
  } catch {
    return input.signal.aborted ? "aborted" : "skipped";
  } finally {
    downloaded.dispose();
  }
}
