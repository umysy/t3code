import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { type RefObject, useEffect, useSyncExternalStore } from "react";

import { useFilesystemReadAccess } from "~/state/filesystem";
import { useLockedHost } from "../verificationCode/state";
import { heldImageUrls } from "./heldImageUrls";
import { createImageCache, type ImageCache } from "./imageCache";
import { createImageStore } from "./imageStore";

const inBrowser = typeof window !== "undefined" && typeof indexedDB !== "undefined";

const start = (): ImageCache | null => {
  if (!inBrowser) return null;
  const cache = createImageCache({
    store: createImageStore({
      name: "t3code:images",
      // Missing on a page opened over plain HTTP.
      estimate: async () => navigator.storage?.estimate(),
    }),
    fetch: (url, init) => fetch(url, init),
    createObjectUrl: (blob) => URL.createObjectURL(blob),
    revokeObjectUrl: heldImageUrls.revoke,
  });
  window.addEventListener(
    "error",
    ({ target }) => {
      if (target instanceof HTMLImageElement && target.src.startsWith("blob:")) {
        cache.handleFailedSrc(target.src);
      }
    },
    // Load errors of images do not bubble.
    true,
  );
  return cache;
};

export const savedImages = start();

/** What identifies an image. Its signed URL does not: every mint signs a new one. */
export function savedImageKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
): string | null {
  switch (resource._tag) {
    case "attachment":
      return JSON.stringify([environmentId, resource.attachmentId]);
    case "media-file":
    case "workspace-file":
      return JSON.stringify([environmentId, resource.threadId, resource.path]);
    default:
      return null;
  }
}

/** Deletes the images of a deleted thread. The host starts an attachment's id with its thread's. */
export async function clearThreadImages(environmentId: EnvironmentId, threadId: ThreadId) {
  const attachmentPrefix = `${threadId.toLowerCase().replace(/[^a-z0-9_]+/gu, "-")}-`;
  await savedImages?.clear(environmentId, (key) => {
    const [, owner, path] = JSON.parse(key) as ReadonlyArray<string>;
    return path === undefined ? owner?.startsWith(attachmentPrefix) === true : owner === threadId;
  });
}

/** An attachment never changes. A file on the host does, so without a revision it is not saved. */
export const savedImageRevision = (
  resource: AssetResource,
  fileRevision: string | undefined,
): string | null => (resource._tag === "attachment" ? "" : (fileRevision ?? null));

/** Reading this computer's own server is as fast as reading the cache. */
export const isLocalUrl = (url: string): boolean => {
  const host = URL.parse(url)?.hostname;
  return host !== undefined && isLoopbackHost(host);
};

interface ShownImage {
  readonly key: string | null;
  /** Null until the environment answered; an earlier saved version shows meanwhile. */
  readonly url: string | null;
  readonly revision: string | null;
}

const isOnScreen = (element: HTMLElement): boolean => {
  const { top, bottom, height } = element.getBoundingClientRect();
  return height > 0 && bottom > 0 && top < window.innerHeight;
};

const shownSrc = ({ key, url, revision }: ShownImage): string | null => {
  if (savedImages === null || key === null) return url;
  if (url !== null && (revision === null || isLocalUrl(url))) return url;
  const image = savedImages.read(key);
  return image._tag === "Saved" ? image.src : image._tag === "Direct" ? url : null;
};

/** The saved copy of each image, or its URL when it is not one to save; null while it loads. */
function useSavedImages(
  environmentId: EnvironmentId,
  images: ReadonlyArray<ShownImage>,
  frame?: RefObject<HTMLElement | null>,
): ReadonlyArray<string | null> {
  const allowed = useLockedHost(environmentId) === null;
  const imagesKey = JSON.stringify(images.map(({ key, url, revision }) => [key, url, revision]));
  const keysKey = JSON.stringify(images.map(({ key }) => key));
  const srcs = useSyncExternalStore(
    (listener) => {
      if (!allowed) return () => {};
      const releases = (JSON.parse(keysKey) as ReadonlyArray<string | null>).map((key) =>
        key === null
          ? undefined
          : savedImages?.subscribe(
              key,
              environmentId,
              listener,
              frame && (() => frame.current !== null && isOnScreen(frame.current)),
            ),
      );
      return () => {
        for (const release of releases) release?.();
      };
    },
    // A string, so an unchanged result does not render again.
    () => JSON.stringify(allowed ? images.map(shownSrc) : images.map(() => null)),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the image cache, which lives outside React, where to download from
  useEffect(() => {
    if (!allowed) return;
    for (const [key, url, revision] of JSON.parse(imagesKey) as ReadonlyArray<
      readonly [string | null, string | null, string | null]
    >) {
      if (key === null || url === null || revision === null || isLocalUrl(url)) continue;
      savedImages?.offerUrl(key, { url, revision });
    }
  }, [allowed, imagesKey]);
  return JSON.parse(srcs) as ReadonlyArray<string | null>;
}

export function useSavedImageUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
  urls: ReadonlyArray<string | null>,
): ReadonlyArray<string | null> {
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  return useSavedImages(
    environmentId,
    resources.map((resource, index) => ({
      key: canReadFiles || resource._tag === "attachment" ? savedImageKey(environmentId, resource) : null,
      url: urls[index] ?? null,
      revision: savedImageRevision(resource, undefined),
    })),
  );
}

export function useSavedImageUrl(
  environmentId: EnvironmentId,
  resource: AssetResource | null,
  url: string | null,
  fileRevision: string | undefined,
  /** Where the image will show, so that those on screen load first. */
  frame: RefObject<HTMLElement | null>,
): string | null {
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const image =
    resource === null || (!canReadFiles && resource._tag !== "attachment")
      ? { key: null, url, revision: null }
      : {
          key: savedImageKey(environmentId, resource),
          url,
          revision: savedImageRevision(resource, fileRevision),
        };
  return useSavedImages(environmentId, [image], frame)[0] ?? null;
}
