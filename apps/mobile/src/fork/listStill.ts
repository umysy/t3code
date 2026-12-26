interface ListPosition {
  readonly scroll: number;
  readonly contentLength: number;
}

/**
 * A row that measures differently moves the list three frames later at most: one lays it out, one
 * scrolls to the new end, and one reports where that ended.
 */
const STILL_FRAMES = 4;

/** Calls `onStill` once the list stopped moving, and returns how to end the wait. */
export function whenListIsStill(
  read: () => ListPosition | undefined,
  onStill: () => void,
): () => void {
  let last: ListPosition | undefined;
  let still = 0;
  const look = () => {
    const now = read();
    const moved =
      now === undefined || now.scroll !== last?.scroll || now.contentLength !== last.contentLength;
    still = moved ? 0 : still + 1;
    // The list returns a new state each time; keep only what is compared.
    last = now && { scroll: now.scroll, contentLength: now.contentLength };
    if (still === STILL_FRAMES) onStill();
    else frame = requestAnimationFrame(look);
  };
  let frame = requestAnimationFrame(look);
  return () => cancelAnimationFrame(frame);
}
