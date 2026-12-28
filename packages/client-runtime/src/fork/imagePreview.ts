import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import { thumbHashToDataURL } from "thumbhash";

/** The blurred preview a server sent with an image, as a small PNG data URL. */
export function thumbHashDataUrl(thumbHash: string | undefined): string | undefined {
  if (thumbHash === undefined) return;
  try {
    return thumbHashToDataURL(Result.getOrThrow(Base64.decode(thumbHash)));
  } catch {
    // Another server version may send a hash this one cannot read.
    return;
  }
}
