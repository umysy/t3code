import { Image } from "expo-image";
import type { ReactNode } from "react";
import { StyleSheet } from "react-native";

/** Fills its frame with the image's blurred preview, or shows `children` when it has none. */
export function ImagePreview(props: {
  readonly thumbHash: string | undefined;
  readonly children: ReactNode;
}) {
  return props.thumbHash === undefined ? (
    props.children
  ) : (
    <Image
      source={{ thumbhash: props.thumbHash }}
      contentFit="cover"
      accessible={false}
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
    />
  );
}
