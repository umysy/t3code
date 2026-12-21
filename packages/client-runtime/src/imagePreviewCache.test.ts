import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildScopedImageCacheKey,
  nearbyMediaRows,
  createCrossSessionImageCache,
  createDirectionalMediaPrefetcher,
} from "./imagePreviewCache.ts";

describe("imagePreviewCache", () => {
  it("isolates cache keys by environment, account, resource, revision, and variant without credentials", () => {
    const k1 = buildScopedImageCacheKey({
      environmentId: "env-a",
      accountScope: "acct-1",
      resourceKey: "attachment:att-1",
      revision: "rev-1",
      variant: "w640",
    });
    const k2 = buildScopedImageCacheKey({
      environmentId: "env-b",
      accountScope: "acct-1",
      resourceKey: "attachment:att-1",
      revision: "rev-1",
      variant: "w640",
    });
    const k3 = buildScopedImageCacheKey({
      environmentId: "env-a",
      accountScope: "acct-2",
      resourceKey: "attachment:att-1",
      revision: "rev-1",
      variant: "w640",
    });
    const k4 = buildScopedImageCacheKey({
      environmentId: "env-a",
      accountScope: "acct-1",
      resourceKey: "attachment:att-1",
      revision: "rev-2",
      variant: "w640",
    });
    expect(new Set([k1, k2, k3, k4]).size).toBe(4);
    expect(k1).not.toContain("token");
  });

  it("deduplicates concurrent authorized fetches, caches hits, and purges on environment/account/resource clear", async () => {
    const cache = createCrossSessionImageCache({ useBrowserCacheStorage: false });
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    let fetchCount = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      fetchCount += 1;
      await gate;
      return new Response(bytes, { status: 200, headers: { "Content-Type": "image/jpeg" } });
    }) as unknown as typeof fetch;

    const keyEnvA = buildScopedImageCacheKey({
      environmentId: "env-a",
      accountScope: "acct-1",
      resourceKey: "attachment:att-1",
      revision: "rev-1",
      variant: "w640",
    });
    const keyEnvB = buildScopedImageCacheKey({
      environmentId: "env-b",
      accountScope: "acct-2",
      resourceKey: "attachment:att-2",
      revision: "rev-1",
      variant: "w640",
    });

    const p1 = cache.fetchAndCache({
      key: keyEnvA,
      signedUrl: "https://remote.test/api/assets/tok/a.png?preview=1",
      fetchImpl,
    });
    const p2 = cache.fetchAndCache({
      key: keyEnvA,
      signedUrl: "https://remote.test/api/assets/tok/a.png?preview=1",
      fetchImpl,
    });
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchCount).toBe(1);
    expect(r1?.fromCache).toBe(false);
    expect(r2?.fromCache).toBe(false);

    // Repeat view hits cache without invoking fetch.
    const r3 = await cache.fetchAndCache({
      key: keyEnvA,
      signedUrl: "https://remote.test/api/assets/tok2/a.png?preview=1",
      fetchImpl,
    });
    expect(fetchCount).toBe(1);
    expect(r3?.fromCache).toBe(true);
    expect(r3?.bytes).toEqual(bytes);

    await cache.put(keyEnvB, { bytes, mimeType: "image/png" });
    expect(cache.stats().entries).toBe(2);

    // Clearing env-a purges only env-a, leaving env-b intact.
    const events: string[] = [];
    cache.registerCleanupListener((ev) => {
      events.push(`${ev.scope}:${ev.environmentId ?? ev.accountScope ?? ""}`);
    });
    await cache.clearEnvironment("env-a");
    expect(await cache.get(keyEnvA)).toBeNull();
    expect(await cache.get(keyEnvB)).not.toBeNull();

    // Clearing account acct-2 purges env-b's entry.
    await cache.clearAccount("acct-2");
    expect(await cache.get(keyEnvB)).toBeNull();
    expect(events).toEqual(["environment:env-a", "account:acct-2"]);
  });

  it("does not buffer a response too large to cache or persist a no-store image", async () => {
    const cache = createCrossSessionImageCache({
      useBrowserCacheStorage: false,
      maxSingleEntryBytes: 4,
    });
    for (const headers of [{ "Content-Length": "5" }, { "Cache-Control": "private, no-store" }]) {
      const response = new Response(new Uint8Array([1, 2, 3]), { headers });
      const read = vi.spyOn(response, "arrayBuffer");
      const result = await cache.fetchAndCache({
        key: "test",
        signedUrl: "https://remote.test/image",
        fetchImpl: async () => response,
      });
      expect(read).not.toHaveBeenCalled();
      expect(result).toBeNull();
      expect(cache.peekMemory("test")).toBeNull();
    }
  });

  it("inspects only neighboring rows even for a very large visible range", () => {
    expect([...nearbyMediaRows(100000, 20, 99995, 2)]).toEqual([18, 19, 99996, 99997]);
    expect([...nearbyMediaRows(12, 1, 10, 2)]).toEqual([0, 11]);
  });

  it("prefetches bounded items in scroll direction, deduplicates, and cancels out-of-window fetches", async () => {
    const prefetcher = createDirectionalMediaPrefetcher({
      maxAhead: 2,
      maxBehind: 1,
      maxConcurrency: 2,
    });
    const items = Array.from({ length: 10 }, (_, index) => ({
      key: `img-${index}`,
      index,
    }));
    const started: string[] = [];
    const aborted: string[] = [];
    const pendingResolvers = new Map<string, () => void>();

    const prefetch = (item: { readonly key: string }, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        started.push(item.key);
        signal.addEventListener(
          "abort",
          () => {
            aborted.push(item.key);
            resolve();
          },
          { once: true },
        );
        pendingResolvers.set(item.key, resolve);
      });

    // Initial idle viewport [3..4] warms 5, 6 (ahead) and 2 (behind), capped by concurrency=2.
    prefetcher.updateViewport({
      items,
      firstVisibleIndex: 3,
      lastVisibleIndex: 4,
      prefetch,
    });
    expect(started).toEqual(["img-5", "img-6"]);

    // Scroll UP to [1..2]: img-5 and img-6 leave window and are cancelled; img-0 is scheduled.
    const up = prefetcher.updateViewport({
      items,
      firstVisibleIndex: 1,
      lastVisibleIndex: 2,
      prefetch,
    });
    expect(up.direction).toBe("up");
    expect(up.cancelledKeys).toEqual(["img-5", "img-6"]);
    expect(aborted).toEqual(["img-5", "img-6"]);
    expect(up.scheduledKeys).toEqual(["img-0"]);

    // Complete img-0; repeating viewport does not re-fetch completed img-0.
    pendingResolvers.get("img-0")?.();
    await Promise.resolve();
    const again = prefetcher.updateViewport({
      items,
      firstVisibleIndex: 1,
      lastVisibleIndex: 2,
      prefetch,
    });
    expect(again.scheduledKeys).not.toContain("img-0");

    prefetcher.cancelAll();
  });

  it("returns fetched bytes immediately without blocking on slow browser CacheStorage persistence", async () => {
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putFinished = false;
    const backing = new Map<string, Response>();
    const origCaches = (globalThis as { caches?: unknown }).caches;
    (globalThis as { caches?: unknown }).caches = {
      open: async () => ({
        match: async (u: string) => backing.get(u)?.clone(),
        put: async (u: string, r: Response) => {
          await putGate;
          backing.set(u, r.clone());
          putFinished = true;
        },
        delete: async (u: string) => backing.delete(u),
        keys: async () => [...backing.keys()].map((url) => ({ url })),
      }),
      delete: async () => {
        backing.clear();
        return true;
      },
    };
    try {
      const cache = createCrossSessionImageCache({ useBrowserCacheStorage: true });
      const bytes = new Uint8Array([9, 8, 7, 6]);
      const result = await cache.fetchAndCache({
        key: "v1|env:e1|acct:a1|res:att:1|rev:immutable|var:w640",
        signedUrl: "https://remote.test/api/assets/tok/photo.jpg",
        priority: "foreground",
        fetchImpl: async () =>
          new Response(bytes, {
            status: 200,
            headers: {
              "Content-Type": "image/jpeg",
              "Content-Length": String(bytes.byteLength),
              "Cache-Control": "private, max-age=3600",
            },
          }),
      });
      // Must resolve immediately before CacheStorage.put completes.
      expect(result?.bytes).toEqual(bytes);
      expect(putFinished).toBe(false);
      releasePut();
      await putGate;
    } finally {
      (globalThis as { caches?: unknown }).caches = origCaches;
    }
  });

  it("pauses speculative directional prefetch while foreground visible loads are active", async () => {
    let foregroundBusy = true;
    const prefetcher = createDirectionalMediaPrefetcher({
      maxAhead: 2,
      maxBehind: 0,
      maxConcurrency: 1,
      isForegroundBusy: () => foregroundBusy,
    });
    const items = [
      { key: "img-0", index: 0 },
      { key: "img-1", index: 1 },
      { key: "img-2", index: 2 },
    ];
    const started: string[] = [];
    const prefetch = async (item: { readonly key: string }) => {
      started.push(item.key);
    };

    prefetcher.updateViewport({
      items,
      firstVisibleIndex: 0,
      lastVisibleIndex: 0,
      prefetch,
    });
    // Nothing starts while visible foreground loads are still active.
    expect(started).toEqual([]);

    foregroundBusy = false;
    prefetcher.resume();
    expect(started).toEqual(["img-1"]);
    await vi.waitFor(() => expect(started).toEqual(["img-1", "img-2"]));
    prefetcher.cancelAll();
  });
});
