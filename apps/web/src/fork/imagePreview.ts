import { thumbHashDataUrl } from "@t3tools/client-runtime/fork/imagePreview";
import type { CSSProperties } from "react";

/** Draws the image's blurred preview behind the frame that waits for it. */
export function withImagePreview(
  style: CSSProperties | undefined,
  thumbHash: string | undefined,
): CSSProperties | undefined {
  const url = thumbHashDataUrl(thumbHash);
  return url === undefined
    ? style
    : {
        ...style,
        backgroundImage: `url(${url})`,
        backgroundPosition: "center",
        backgroundRepeat: "no-repeat",
        backgroundSize: "cover",
        // On the baseline the frame would be a few pixels taller than the image, so text would jump.
        verticalAlign: "top",
      };
}
