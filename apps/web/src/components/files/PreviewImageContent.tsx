import type { EnvironmentId } from "@t3tools/contracts";
import { buildImagePreviewUrl } from "@t3tools/client-runtime/file-preview";
import { observeImageResourceTiming } from "@t3tools/client-runtime/transfer-speed";
import { useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MaximizeIcon, MinusIcon, PlusIcon, ScanIcon } from "lucide-react";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { observeResize } from "~/lib/observeResize";
import { AttachmentImage } from "../media/AttachmentImage";
import { cancelDetachedImage } from "../media/cancelDetachedImage";
import { FileSurfaceAction, FileSurfaceFailure } from "./fileSurfaceChrome";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { previewErrorText } from "./previewFailureMessages";

export default function PreviewImageContent(props: {
  readonly src: string;
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly sizeBytes?: number | undefined;
  readonly onError?: ((message: string) => void) | undefined;
  readonly isLocalFile?: boolean | undefined;
}) {
  const gt = useGT();
  const sizeFormat = new Intl.NumberFormat(useFormattingLocale());
  const [error, setError] = useState<string | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway || props.src.startsWith("blob:");
  const resolvePreviewCandidate = () =>
    props.isLocalFile === true
      ? props.src
      : buildImagePreviewUrl(props.src, {
          maxWidth: 1280,
          name: props.name,
          mimeType: props.mimeType,
          environmentId: props.environmentId,
          sizeBytes: props.sizeBytes,
        });
  // Freeze the chosen variant per src so passive speed updates on load never re-fetch this image.
  const [previewChoice, setPreviewChoice] = useState(() => ({
    src: props.src,
    isLocalFile: props.isLocalFile === true,
    candidate: resolvePreviewCandidate(),
  }));
  if (
    previewChoice.src !== props.src ||
    previewChoice.isLocalFile !== (props.isLocalFile === true)
  ) {
    setPreviewChoice({
      src: props.src,
      isLocalFile: props.isLocalFile === true,
      candidate: resolvePreviewCandidate(),
    });
  }
  const previewCandidate = previewChoice.candidate;
  const hasPreviewVariant = previewCandidate !== props.src;
  const [fullLoadedForSrc, setFullLoadedForSrc] = useState<string | null>(null);
  const [previewFailedForSrc, setPreviewFailedForSrc] = useState<string | null>(null);
  const usePreview =
    hasPreviewVariant && fullLoadedForSrc !== props.src && previewFailedForSrc !== props.src;
  const displaySrc = usePreview ? previewCandidate : props.src;
  const [expanded, setExpanded] = useState(false);
  const [natural, setNatural] = useState({ width: 0, height: 0, src: props.src });
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  // Load the full-resolution original only on demand (e.g. zoom >= 100%); clicking the image
  // opens ExpandedImageDialog with props.src, and Save/Copy always use props.src.
  // Avoiding an unconditional background full download prevents double downloads on slow links.
  const shouldLoadFull = usePreview && viewport !== null && zoom !== null && zoom >= 1;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the full-resolution image off-screen when zoomed in and cancels on unmount
  useEffect(() => {
    if (!shouldLoadFull) return;
    let cancelled = false;
    const loader = new Image();
    loader.onload = () => {
      observeImageResourceTiming(loader.currentSrc || props.src, {
        environmentId: props.environmentId,
      });
      if (!cancelled) setFullLoadedForSrc(props.src);
    };
    loader.src = props.src;
    return () => {
      cancelled = true;
      loader.onload = null;
      cancelDetachedImage(loader);
    };
  }, [shouldLoadFull, props.src, props.environmentId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the image viewport before paint and observe resizes to keep fit-to-view scaling accurate.
  useLayoutEffect(() => {
    if (error) return;
    const node = ref.current;
    if (!node) return;
    // clientWidth rounds a fractional pane size up, and an image fitted to it overflows the pane.
    // The computed size keeps the fraction; it reads "auto" while an ancestor is display:none.
    const update = () => {
      const size = getComputedStyle(node);
      setViewport({
        width: Math.floor(Number.parseFloat(size.width) || 0),
        height: Math.floor(Number.parseFloat(size.height) || 0),
      });
    };
    update();
    return observeResize(node, update);
  }, [error]);
  const fit =
    natural.width && viewport
      ? Math.min(
          1,
          Math.max(1, viewport.width - 32) / natural.width,
          Math.max(1, viewport.height - 32) / natural.height,
        )
      : 1;
  const scale = zoom ?? fit;
  const changeZoom = (factor: number) => setZoom(Math.max(0.05, Math.min(8, scale * factor)));
  if (error)
    return (
      <FileSurfaceFailure
        message={error}
        downloadSize={{ src: props.src, sizeBytes: downloadTooLarge?.sizeBytes }}
        onLoadAnyway={
          downloadTooLarge && !allowLargeFile
            ? () => {
                setError(null);
                setDownloadTooLarge(null);
                setLoadAnyway(true);
              }
            : undefined
        }
      />
    );
  return (
    <>
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {natural.width
            ? `${sizeFormat.format(natural.width)} × ${sizeFormat.format(natural.height)}`
            : gt`Loading image…`}
        </span>
        <div className="flex items-center gap-1">
          <FileSurfaceAction
            label={gt`Zoom out`}
            disabled={!natural.width || scale <= 0.05}
            onPress={() => changeZoom(1 / 1.25)}
          >
            <MinusIcon className="size-3.5" />
          </FileSurfaceAction>
          <span className="min-w-10 text-center tabular-nums">{Math.round(scale * 100)}%</span>
          <FileSurfaceAction
            label={gt`Zoom in`}
            disabled={!natural.width || scale >= 8}
            onPress={() => changeZoom(1.25)}
          >
            <PlusIcon className="size-3.5" />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Fit image`}
            pressed={zoom === null}
            onPress={() => setZoom(null)}
          >
            <ScanIcon className="size-3.5" />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Actual image size`}
            pressed={zoom === 1}
            onPress={() => setZoom(1)}
          >
            <MaximizeIcon className="size-3.5" />
          </FileSurfaceAction>
        </div>
      </div>
      <div ref={ref} className="min-h-0 flex-1 overflow-auto">
        <div
          className="flex min-h-full min-w-full items-center justify-center p-4"
          style={{
            width: natural.width ? natural.width * scale + 32 : undefined,
            height: natural.height ? natural.height * scale + 32 : undefined,
          }}
        >
          <button
            type="button"
            aria-label={gt`Zoom ${{ name: props.name }}`}
            className="shrink-0 cursor-zoom-in"
            onClick={() => setExpanded(true)}
          >
            <AttachmentImage
              ref={cancelDetachedImage}
              environmentId={props.environmentId}
              name={props.name}
              mimeType={props.mimeType}
              isLocalFile={props.isLocalFile}
              // Wait for viewport layout so a render discarded by Suspense before commit never
              // leaks an uncanceled image fetch; the 0x0 box prevents painting before fit scale.
              src={viewport ? displaySrc : undefined}
              allowLargeFile={allowLargeFile}
              alt={props.name}
              className="block max-w-none"
              // A cached image has its natural size before onLoad runs, so it stays at 0x0 until the
              // fit scale is known instead of painting at full size for a frame.
              style={
                natural.width && viewport
                  ? { width: natural.width * scale, height: natural.height * scale }
                  : { width: 0, height: 0 }
              }
              onLoad={(event) => {
                setNatural({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                  src: props.src,
                });
              }}
              onError={() => {
                if (usePreview) {
                  setPreviewFailedForSrc(props.src);
                  return;
                }
                const message = gt`Unable to load image.`;
                setError(message);
                props.onError?.(message);
              }}
              onDecodeError={(cause) => {
                const tooLarge = previewDownloadFailure(cause);
                const message = previewErrorText(cause, gt`Unable to load image.`);
                setDownloadTooLarge(tooLarge);
                setError(message);
                if (!tooLarge) props.onError?.(message);
              }}
            />
          </button>
        </div>
      </div>
      {expanded ? (
        <ExpandedImageDialog
          preview={{
            images: [
              {
                src: natural.src,
                name: props.name,
                ...(props.mimeType ? { mimeType: props.mimeType } : {}),
                actionsSource: {
                  kind: "image",
                  name: props.name,
                  src: props.src,
                  copyImageSrc: natural.src,
                },
              },
            ],
            index: 0,
          }}
          onClose={() => setExpanded(false)}
        />
      ) : null}
    </>
  );
}
