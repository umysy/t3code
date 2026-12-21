import type { EnvironmentId } from "@t3tools/contracts";
import { buildImagePreviewUrl } from "@t3tools/client-runtime/file-preview";
import {
  buildScopedImageCacheKey,
  DEFAULT_MAX_SINGLE_ENTRY_BYTES,
  nearbyMediaRows,
  createDirectionalMediaPrefetcher,
  sharedCrossSessionImageCache,
  type DirectionalMediaPrefetcher,
} from "@t3tools/client-runtime/image-preview-cache";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { peekReusableAssetUrl } from "../../assets/assetUrls";
import { isImageAttachment } from "../../types";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

interface TimelineImagePrefetchTarget {
  readonly key: string;
  readonly index: number;
  readonly signedUrl: string;
}

function originScope(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "default";
  }
}

function isLoopbackBaseUrl(url: string): boolean {
  try {
    return isLocalLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export interface TimelineImagePrefetcher extends DirectionalMediaPrefetcher {
  readonly dispose: () => void;
}

export function createTimelineImagePrefetcher(): TimelineImagePrefetcher {
  const prefetcher = createDirectionalMediaPrefetcher({
    maxAhead: 3,
    maxBehind: 1,
    maxConcurrency: 1,
    idleDelayMs: 100,
    isForegroundBusy: () => sharedCrossSessionImageCache.activeForegroundCount() > 0,
  });
  const unsubscribe = sharedCrossSessionImageCache.subscribeForegroundIdle(() => {
    prefetcher.resume();
  });
  return {
    ...prefetcher,
    dispose: () => {
      unsubscribe();
      prefetcher.cancelAll();
    },
  };
}

/**
 * Prefetches at most a few upcoming already-authorized remote timeline images in the current scroll
 * direction into the scoped cross-session cache once scrolling settles and no foreground visible
 * images are loading, cancelling obsolete fetches when direction flips.
 */
export function prefetchTimelineImagesForRange(input: {
  readonly prefetcher: DirectionalMediaPrefetcher;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly firstVisibleIndex: number;
  readonly lastVisibleIndex: number;
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string | null;
  readonly isLocalHost: boolean;
}): void {
  const {
    prefetcher,
    rows,
    firstVisibleIndex,
    lastVisibleIndex,
    environmentId,
    httpBaseUrl,
    isLocalHost,
  } = input;
  // Local/Electron-local images stream directly from localhost through <img> without JS cache overhead.
  if (httpBaseUrl === null || isLocalHost || isLoopbackBaseUrl(httpBaseUrl)) {
    return;
  }

  const targets: TimelineImagePrefetchTarget[] = [];
  const targetByKey = new Map<string, TimelineImagePrefetchTarget>();

  for (const rowIndex of nearbyMediaRows(rows.length, firstVisibleIndex, lastVisibleIndex)) {
    const row = rows[rowIndex];
    if (!row || row.kind !== "message" || row.message.role !== "user") continue;
    for (const attachment of row.message.attachments ?? []) {
      if (!isImageAttachment(attachment)) continue;
      if (attachment.previewUrl?.startsWith("blob:")) continue;
      const signed =
        attachment.previewUrl &&
        (attachment.previewUrl.startsWith("http://") ||
          attachment.previewUrl.startsWith("https://"))
          ? attachment.previewUrl
          : peekReusableAssetUrl(
              environmentId,
              {
                _tag: "attachment",
                attachmentId: attachment.id,
                fileName: attachment.name,
                mimeType: attachment.mimeType,
              },
              httpBaseUrl,
            );
      if (!signed) continue;
      const chosenUrl = buildImagePreviewUrl(signed, {
        maxWidth: 640,
        name: attachment.name,
        mimeType: attachment.mimeType,
        environmentId,
        sizeBytes: attachment.sizeBytes,
      });
      const usingPreview = chosenUrl !== signed;
      if (!usingPreview && attachment.sizeBytes > DEFAULT_MAX_SINGLE_ENTRY_BYTES) continue;
      const cacheKey = buildScopedImageCacheKey({
        environmentId,
        accountScope: originScope(chosenUrl),
        resourceKey: `attachment:${attachment.id}`,
        variant: usingPreview ? "w640" : "orig",
      });
      if (targetByKey.has(cacheKey)) continue;
      const target: TimelineImagePrefetchTarget = {
        key: cacheKey,
        index: rowIndex,
        signedUrl: chosenUrl,
      };
      targets.push(target);
      targetByKey.set(cacheKey, target);
    }
  }

  prefetcher.updateViewport({
    items: targets,
    firstVisibleIndex,
    lastVisibleIndex,
    prefetch: async (item, signal) => {
      const target = targetByKey.get(item.key);
      if (!target) return;
      await sharedCrossSessionImageCache.fetchAndCache({
        key: target.key,
        signedUrl: target.signedUrl,
        signal,
        environmentId,
        priority: "prefetch",
        createObjectUrl: false,
      });
    },
  });
}
