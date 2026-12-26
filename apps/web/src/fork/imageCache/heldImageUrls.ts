/** Keeps the image URLs of the open enlarged preview valid while the cache replaces its images. */
export function createHeldImageUrls(revoke: (url: string) => void) {
  let held: ReadonlySet<string> = new Set();
  const retired = new Set<string>();
  return {
    /** Replaces the URLs held before: only one preview is open at a time. */
    hold: (urls: Iterable<string>) => {
      held = new Set(urls);
      for (const url of retired) {
        if (held.has(url)) continue;
        retired.delete(url);
        revoke(url);
      }
    },
    revoke: (url: string) => {
      if (held.has(url)) retired.add(url);
      else revoke(url);
    },
  };
}

export const heldImageUrls = createHeldImageUrls((url) => URL.revokeObjectURL(url));
