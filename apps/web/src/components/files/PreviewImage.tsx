import type { EnvironmentId } from "@t3tools/contracts";
import PreviewImageContent from "./PreviewImageContent";

export function PreviewImage(props: {
  readonly src: string;
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly sizeBytes?: number | undefined;
  readonly onError?: ((message: string) => void) | undefined;
  readonly isLocalFile?: boolean | undefined;
}) {
  return <PreviewImageContent {...props} />;
}
