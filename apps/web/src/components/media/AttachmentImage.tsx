import type { ChatImageInlinePreview, EnvironmentId } from "@t3tools/contracts";
import { buildImagePreviewUrl } from "@t3tools/client-runtime/file-preview";
import {
  buildScopedImageCacheKey,
  DEFAULT_MAX_SINGLE_ENTRY_BYTES,
  sharedCrossSessionImageCache,
} from "@t3tools/client-runtime/image-preview-cache";
import { observeImageResourceTiming } from "@t3tools/client-runtime/transfer-speed";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { useEffect, useRef, useState, type ComponentProps, type SyntheticEvent } from "react";
import { isHeicImageFile } from "../../lib/imageCompression";
import { observeIntersection } from "../../lib/observeIntersection";
import { cn } from "../../lib/utils";

type AttachmentImageProps = ComponentProps<"img"> & {
  name: string;
  mimeType?: string | undefined;
  allowLargeFile?: boolean;
  /** When set on inline thumbnails, adaptively requests a resized preview on slow links. */
  previewMaxWidth?: number | undefined;
  environmentId?: EnvironmentId | null | undefined;
  isLocalFile?: boolean | undefined;
  sizeBytes?: number | undefined;
  /** Tiny inline preview carried on authorized messages for instant first-visible render. */
  tinyPreview?: ChatImageInlinePreview | undefined;
  /** Stable credential-free resource identity for cross-session scoped caching. */
  cacheResourceKey?: string | undefined;
  cacheRevision?: string | undefined;
  /** Defer remote network fetch until near the viewport so off-screen images don't compete. */
  deferOffscreen?: boolean | undefined;
  onDecodeError?: (cause: unknown) => void;
};

// Keep import expressions outside hooks until React Compiler supports them.
const loadImageDecoder = () => import("../files/decodeImagePreview");

function extractOriginScope(url: string | undefined): string {
  if (!url) return "default";
  try {
    return new URL(url).origin;
  } catch {
    return "default";
  }
}

function isCacheableRemoteHttpUrl(url: string | undefined): url is string {
  if (url === undefined || (!url.startsWith("http://") && !url.startsWith("https://"))) {
    return false;
  }
  try {
    return !isLocalLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function AttachmentImage({
  name,
  mimeType,
  allowLargeFile = false,
  previewMaxWidth,
  environmentId,
  isLocalFile,
  sizeBytes,
  tinyPreview,
  cacheResourceKey,
  cacheRevision,
  deferOffscreen = false,
  onDecodeError,
  src,
  onLoad,
  onError,
  className,
  style,
  ...props
}: AttachmentImageProps) {
  const [previewFailedSrc, setPreviewFailedSrc] = useState<string | null>(null);
  const resolvePreviewCandidate = () =>
    previewMaxWidth === undefined || isLocalFile === true || !src
      ? src
      : buildImagePreviewUrl(src, {
          maxWidth: previewMaxWidth,
          name,
          mimeType,
          environmentId,
          sizeBytes,
        });
  const [previewChoice, setPreviewChoice] = useState(() => ({
    src,
    previewMaxWidth,
    isLocalFile: isLocalFile === true,
    candidate: resolvePreviewCandidate(),
  }));
  if (
    previewChoice.src !== src ||
    previewChoice.previewMaxWidth !== previewMaxWidth ||
    previewChoice.isLocalFile !== (isLocalFile === true)
  ) {
    setPreviewChoice({
      src,
      previewMaxWidth,
      isLocalFile: isLocalFile === true,
      candidate: resolvePreviewCandidate(),
    });
  }
  const previewCandidate = previewChoice.candidate;
  const usingPreview =
    src !== undefined &&
    previewCandidate !== undefined &&
    previewCandidate !== src &&
    previewFailedSrc !== src;
  const resolvedSrc = usingPreview ? previewCandidate : src;

  const fallback =
    isHeicImageFile({ name, type: mimeType ?? "" }) ||
    /\.tiff?$/i.test(name) ||
    /^image\/tiff$/i.test(mimeType ?? "");
  const skipCache =
    fallback ||
    isLocalFile === true ||
    (!usingPreview && sizeBytes !== undefined && sizeBytes > DEFAULT_MAX_SINGLE_ENTRY_BYTES);
  const scopedCacheKey =
    !skipCache && cacheResourceKey && environmentId && isCacheableRemoteHttpUrl(resolvedSrc)
      ? buildScopedImageCacheKey({
          environmentId,
          accountScope: extractOriginScope(resolvedSrc),
          resourceKey: cacheResourceKey,
          revision: cacheRevision,
          variant: usingPreview && previewMaxWidth !== undefined ? `w${previewMaxWidth}` : "orig",
        })
      : null;

  const syncCachedUrl =
    scopedCacheKey !== null ? sharedCrossSessionImageCache.peekObjectUrl(scopedCacheKey) : null;
  const [resolvedCacheEntry, setResolvedCacheEntry] = useState<{
    readonly key: string;
    readonly url: string | null;
    readonly directFallback: boolean;
  } | null>(null);

  const [inViewport, setInViewport] = useState(
    () => !deferOffscreen || syncCachedUrl !== null || typeof IntersectionObserver === "undefined",
  );
  if ((!deferOffscreen || syncCachedUrl !== null) && !inViewport) {
    setInViewport(true);
  }

  const observeVisibility = (node: HTMLSpanElement | null) => {
    if (!node || !deferOffscreen || inViewport) return;
    return observeIntersection(
      node,
      (entry) => {
        if (entry.isIntersecting) setInViewport(true);
      },
      { rootMargin: "300px" },
    );
  };

  // Fetch through the deduplicated cross-session cache once in view; fall back to direct <img> on error.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes browser Cache Storage / deduplicated fetch into an object URL and cancels on unmount or key change.
  useEffect(() => {
    if (
      !inViewport ||
      scopedCacheKey === null ||
      !isCacheableRemoteHttpUrl(resolvedSrc) ||
      syncCachedUrl !== null
    ) {
      return;
    }
    const controller = new AbortController();
    void sharedCrossSessionImageCache
      .fetchAndCache({
        key: scopedCacheKey,
        signedUrl: resolvedSrc,
        signal: controller.signal,
        environmentId,
        priority: "foreground",
        createObjectUrl: true,
      })
      .then((result) => {
        if (controller.signal.aborted) return;
        setResolvedCacheEntry({
          key: scopedCacheKey,
          url: result?.objectUrl ?? null,
          directFallback: result?.objectUrl === undefined,
        });
      });
    return () => controller.abort();
  }, [inViewport, scopedCacheKey, resolvedSrc, syncCachedUrl, environmentId]);

  const cachedUrlForKey =
    resolvedCacheEntry?.key === scopedCacheKey && resolvedCacheEntry.directFallback
      ? null
      : (syncCachedUrl ??
        (resolvedCacheEntry?.key === scopedCacheKey ? resolvedCacheEntry.url : null));
  const directFallbackForKey =
    scopedCacheKey === null ||
    (resolvedCacheEntry?.key === scopedCacheKey && resolvedCacheEntry.directFallback);

  const activeSrc = !inViewport
    ? undefined
    : cachedUrlForKey !== null
      ? cachedUrlForKey
      : directFallbackForKey
        ? resolvedSrc
        : undefined;

  const [crispLoadedFor, setCrispLoadedFor] = useState<string | null>(null);
  const isCrispLoaded = activeSrc !== undefined && crispLoadedFor === activeSrc;

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (activeSrc !== undefined) {
      setCrispLoadedFor(activeSrc);
    }
    if (cachedUrlForKey === null) {
      observeImageResourceTiming(event.currentTarget.currentSrc || resolvedSrc, {
        environmentId,
      });
    }
    onLoad?.(event);
  };
  const handleError = (event: SyntheticEvent<HTMLImageElement>) => {
    if (cachedUrlForKey !== null && scopedCacheKey !== null) {
      setResolvedCacheEntry({ key: scopedCacheKey, url: null, directFallback: true });
      return;
    }
    if (usingPreview && src !== undefined) {
      setPreviewFailedSrc(src);
      return;
    }
    onError?.(event);
  };

  if (fallback) {
    return (
      <DecodedImage
        key={JSON.stringify([src, allowLargeFile])}
        {...props}
        className={className}
        style={style}
        src={src}
        name={name}
        mimeType={mimeType}
        allowLargeFile={allowLargeFile}
        onLoad={handleLoad}
        onError={onError}
        {...(onDecodeError ? { onDecodeError } : {})}
      />
    );
  }

  // Keep the bare <img> structure when neither tiny preview nor off-screen gating is needed
  // so refs (e.g. cancelDetachedImage) and existing DOM layouts remain unchanged.
  if (tinyPreview === undefined && !deferOffscreen) {
    return (
      <img
        {...props}
        className={className}
        style={style}
        src={activeSrc}
        onLoad={handleLoad}
        onError={handleError}
      />
    );
  }

  const showTinyBackdrop = tinyPreview !== undefined && !isCrispLoaded;
  const aspectStyle =
    tinyPreview !== undefined && style?.aspectRatio === undefined
      ? { ...style, aspectRatio: `${tinyPreview.width} / ${tinyPreview.height}` }
      : style;

  return (
    <span
      ref={observeVisibility}
      className={cn("relative block overflow-hidden", className)}
      style={aspectStyle}
    >
      {showTinyBackdrop ? (
        <img
          src={tinyPreview.dataUrl}
          alt=""
          aria-hidden="true"
          decoding="sync"
          data-tiny-preview="true"
          className="pointer-events-none block size-full scale-[1.03] object-cover blur-sm"
        />
      ) : null}
      {activeSrc !== undefined ? (
        <img
          {...props}
          src={activeSrc}
          onLoad={handleLoad}
          onError={handleError}
          className={cn(
            "block size-full",
            className,
            showTinyBackdrop && "absolute inset-0 opacity-0",
          )}
        />
      ) : null}
    </span>
  );
}

type DecodeAttempt = { readonly controller: AbortController; objectUrl?: string };

function DecodedImage({
  name,
  mimeType,
  src,
  onError,
  allowLargeFile,
  onDecodeError,
  ...props
}: AttachmentImageProps) {
  const [previewUrl, setPreviewUrl] = useState<string>();
  // One decode per mount; the parent keys this component by src.
  const decodeRef = useRef<DecodeAttempt | null>(null);

  // The browser cannot show HEIC or TIFF itself, so its load error starts the decode.
  const decode = (event: SyntheticEvent<HTMLImageElement>) => {
    if (decodeRef.current !== null || !src) return onError?.(event);
    const attempt: DecodeAttempt = { controller: new AbortController() };
    decodeRef.current = attempt;
    const { signal } = attempt.controller;
    void loadImageDecoder()
      .then(async ({ decodeImagePreview }) => {
        if (signal.aborted) return;
        const blob = await decodeImagePreview(
          src,
          /\.hei[cf]$/i.test(name) || /^image\/hei[cf]$/i.test(mimeType ?? ""),
          signal,
          allowLargeFile,
        );
        if (signal.aborted) return;
        attempt.objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(attempt.objectUrl);
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return;
        if (onDecodeError) onDecodeError(cause);
        else onError?.(event);
      });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the async decode and its blob URL live as long as this component
  useEffect(
    () => () => {
      const attempt = decodeRef.current;
      if (attempt === null) return;
      attempt.controller.abort();
      if (attempt.objectUrl) URL.revokeObjectURL(attempt.objectUrl);
    },
    [],
  );

  return <img {...props} src={previewUrl ?? src} onError={decode} />;
}
