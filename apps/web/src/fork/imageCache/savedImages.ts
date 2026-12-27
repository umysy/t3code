import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isLoopbackHost } from "@t3tools/shared/preview";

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
