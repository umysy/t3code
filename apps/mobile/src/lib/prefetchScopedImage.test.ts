import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { prefetchScopedImage, type ScopedImagePrefetchDeps } from "./prefetchScopedImage";

describe("prefetchScopedImage", () => {
  it("skips download when the scoped cacheKey is already present on disk", async () => {
    const download = vi.fn();
    const writeToCacheAsync = vi.fn();
    const deps: ScopedImagePrefetchDeps = {
      getCachePathAsync: vi.fn(async () => "/cache/existing.jpg"),
      writeToCacheAsync,
      download,
    };

    const outcome = await prefetchScopedImage(
      {
        url: "https://remote.example.test/api/assets/tok/photo.png?preview=1&w=640",
        cacheKey: "v1|env:e1|acct:default|res:attachment%3Aatt-1|rev:immutable|var:p640",
        name: "photo.png",
        mimeType: "image/png",
        environmentId: EnvironmentId.make("e1"),
        signal: new AbortController().signal,
      },
      deps,
    );

    expect(outcome).toBe("cache-hit");
    expect(download).not.toHaveBeenCalled();
    expect(writeToCacheAsync).not.toHaveBeenCalled();
  });

  it("downloads and seeds ExpoImage disk cache under the exact custom cacheKey, then disposes temp file", async () => {
    const dispose = vi.fn();
    const writeToCacheAsync = vi.fn(async () => undefined);
    const deps: ScopedImagePrefetchDeps = {
      getCachePathAsync: vi.fn(async () => null),
      writeToCacheAsync,
      download: vi.fn(async () => ({
        uri: "file:///tmp/t3-attachment-downloads/123/photo.png",
        share: vi.fn(async () => undefined),
        dispose,
      })),
    };
    const cacheKey = "v1|env:e1|acct:default|res:attachment%3Aatt-1|rev:immutable|var:p640";

    const outcome = await prefetchScopedImage(
      {
        url: "https://remote.example.test/api/assets/tok/photo.png?preview=1&w=640",
        cacheKey,
        name: "photo.png",
        mimeType: "image/png",
        environmentId: EnvironmentId.make("e1"),
        signal: new AbortController().signal,
      },
      deps,
    );

    expect(outcome).toBe("prefetched");
    expect(writeToCacheAsync).toHaveBeenCalledWith(
      "file:///tmp/t3-attachment-downloads/123/photo.png",
      cacheKey,
    );
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("skips loopback URLs and respects AbortSignal without leaking temp files", async () => {
    const download = vi.fn();
    const deps: ScopedImagePrefetchDeps = {
      getCachePathAsync: vi.fn(async () => null),
      writeToCacheAsync: vi.fn(async () => undefined),
      download,
    };

    const localOutcome = await prefetchScopedImage(
      {
        url: "http://127.0.0.1:4123/api/assets/tok/photo.png",
        cacheKey: "v1|env:e1|acct:default|res:attachment%3Aatt-1|rev:immutable|var:orig",
        name: "photo.png",
        mimeType: "image/png",
        signal: new AbortController().signal,
      },
      deps,
    );
    expect(localOutcome).toBe("skipped");
    expect(download).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    const abortedOutcome = await prefetchScopedImage(
      {
        url: "https://remote.example.test/api/assets/tok/photo.png?preview=1&w=640",
        cacheKey: "v1|env:e1|acct:default|res:attachment%3Aatt-1|rev:immutable|var:p640",
        name: "photo.png",
        mimeType: "image/png",
        signal: controller.signal,
      },
      deps,
    );
    expect(abortedOutcome).toBe("aborted");
    expect(download).not.toHaveBeenCalled();
  });
});
