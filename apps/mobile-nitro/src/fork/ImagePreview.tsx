import { thumbHashDataUrl } from "@t3tools/client-runtime/fork/imagePreview";
import { Image, View } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { imageLoaderFor } from "../ui/RemoteImage.tsx";

const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

/** Fills its frame with the image's blurred preview, or shows `children` when it has none. */
export function ImagePreview(props: {
  readonly thumbHash: string | undefined;
  readonly cornerRadius: number;
  readonly children?: ReactNode;
}) {
  const url = thumbHashDataUrl(props.thumbHash);
  return url === undefined ? (
    props.children
  ) : (
    <Image
      image={imageLoaderFor(url)}
      resizeMode="cover"
      isUserInteractionEnabled={false}
      layout={FILL}
      style={{ cornerRadius: props.cornerRadius }}
    />
  );
}

/**
 * Keeps the preview behind an image that is still loading. It may stay there: only images
 * without transparency have one. The image itself must not paint a background over it.
 */
export function OverImagePreview(props: {
  readonly thumbHash: string | undefined;
  readonly cornerRadius: number;
  readonly children: ReactNode;
}) {
  return props.thumbHash === undefined ? (
    props.children
  ) : (
    <View>
      <ImagePreview thumbHash={props.thumbHash} cornerRadius={props.cornerRadius} />
      {props.children}
    </View>
  );
}
