import type { LegendListRef } from "@legendapp/list/react";
import type { AssetResource } from "@t3tools/contracts/assets";
import { type RefObject, useEffect, useEffectEvent } from "react";

import { resolveAssetUrl } from "../../assets/assetUrls";
import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import { assetEnvironment } from "../../state/assets";
import { useLockedHost } from "../verificationCode/state";
import { useFilesystemReadAccess } from "../../state/filesystem";
import { usePreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { imagesNear, type ImagesNearTarget } from "./imagesNear";
import { isLocalUrl, savedImageKey, savedImageRevision, savedImages } from "./savedImages";

type ListState = ReturnType<LegendListRef["getState"]>;

/**
 * Saves the images just outside the visible messages, so scrolling to them finds them loaded.
 * Keyed by thread: another one starts over.
 */
export function FetchImagesAhead({
  rows,
  listRef,
  viewport,
  target,
}: {
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly viewport: HTMLElement | null;
  readonly target: ImagesNearTarget;
}) {
  const { environmentId } = target;
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const mint = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    reportDefect: false,
  });
  const locked = useLockedHost(environmentId);
  const enabled =
    locked === null && savedImages !== null && httpBaseUrl !== null && !isLocalUrl(httpBaseUrl);

  const source = async (resource: AssetResource) => {
    const result = await mint({ environmentId, input: { resource } });
    if (result._tag === "Failure" || httpBaseUrl === null) return null;
    const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
    const revision = savedImageRevision(resource, result.value.fileRevision);
    return url === null || revision === null || isLocalUrl(url) ? null : { url, revision };
  };

  const fetchNear = useEffectEvent((list: ListState, pixelsPerMs: number) => {
    if (!enabled || savedImages === null || document.visibilityState !== "visible") return;
    // The next look is a screen from here, and what comes into view then must have loaded.
    const reach = list.scrollLength + pixelsPerMs * savedImages.loadMs(environmentId);
    savedImages.fetchAhead(
      imagesNear(rows, list, reach, target).flatMap((resource) => {
        const key = savedImageKey(environmentId, resource);
        if (key === null || (resource._tag !== "attachment" && !canReadFiles)) return [];
        return [{ key, environmentId, source: () => source(resource) }];
      }),
    );
  });

  const hasRows = rows.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the scroll position of the timeline's viewport
  useEffect(() => {
    if (!enabled || !viewport || !hasRows) return;
    let looked: { readonly scroll: number; readonly at: number } | undefined;
    let pixelsPerMs = 0;
    const look = () => {
      const list = listRef.current?.getState?.();
      if (!list || list.scrollLength === 0) return;
      const at = performance.now();
      if (looked) {
        const moved = Math.abs(list.scroll - looked.scroll);
        if (moved < list.scrollLength) return;
        pixelsPerMs = (pixelsPerMs + moved / Math.max(at - looked.at, 1)) / 2;
      }
      looked = { scroll: list.scroll, at };
      fetchNear(list, pixelsPerMs);
    };
    const frame = requestAnimationFrame(look);
    viewport.addEventListener("scroll", look, { passive: true, capture: true });
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", look, { capture: true });
      savedImages?.release();
    };
  }, [enabled, viewport, hasRows, listRef]);
  return null;
}
