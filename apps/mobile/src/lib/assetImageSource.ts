import { buildScopedImageCacheKey } from "@t3tools/client-runtime/image-preview-cache";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { ImageSource } from "expo-image";

/**
 * Signed URLs change on each mint and reconnect, so a URL-keyed cache misses every time.
 * Content that cannot change caches under its scoped identity (environment, account, resource,
 * revision, variant), and host files under the revision the server read. Anything else stays
 * keyed by URL. Credentials and signed tokens never enter the cache key.
 */
export function assetImageCacheKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
  fileRevision?: string,
  options?: {
    readonly variant?: string | undefined;
    readonly accountScope?: string | null | undefined;
  },
): string | undefined {
  const variant = options?.variant ?? "orig";
  switch (resource._tag) {
    case "attachment":
      return buildScopedImageCacheKey({
        environmentId,
        accountScope: options?.accountScope,
        resourceKey: `attachment:${resource.attachmentId}`,
        variant,
      });
    case SOURCE_CONTROL_MEDIA_ASSET: {
      const media = sourceControlClients.mediaUrl(resource.url);
      return media?.immutable
        ? buildScopedImageCacheKey({
            environmentId,
            accountScope: options?.accountScope,
            resourceKey: `media:${media.fetchUrl}`,
            variant,
          })
        : undefined;
    }
    case "media-file":
    case "workspace-file":
    case "draft-workspace-file":
      return fileRevision === undefined
        ? undefined
        : buildScopedImageCacheKey({
            environmentId,
            accountScope: options?.accountScope,
            resourceKey: `file:${JSON.stringify([
              resource._tag === "draft-workspace-file" ? resource.cwd : resource.threadId,
              resource.path,
            ])}`,
            revision: fileRevision,
            variant,
          });
    // A tool can replace the image at its index, and nothing cheap identifies its bytes.
    default:
      return undefined;
  }
}

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
  options?: {
    readonly variant?: string | undefined;
    readonly accountScope?: string | null | undefined;
  },
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision, options);
  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}
