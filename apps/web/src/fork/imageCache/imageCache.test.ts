import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { createHeldImageUrls } from "./heldImageUrls";
import { createImageCache, type ImageStore } from "./imageCache";
import { imageBudget } from "./imageStore";

const environmentId = EnvironmentId.make("environment-1");

function setup(options: { readonly bytes?: number } = {}) {
  const disk = new Map<string, { readonly blob: Blob; readonly revision: string }>();
  const store: ImageStore = {
    get: async (key) => disk.get(key) ?? null,
    has: async (key) => disk.has(key),
    maxImageBytes: async () => 100,
    put: async ({ key, revision }, blob) => void disk.set(key, { blob, revision }),
    remove: async (key) => void disk.delete(key),
    clear: async () => disk.clear(),
  };
  const objectUrls = new Set<string>();
  let created = 0;
  const fetchImage = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(new Uint8Array(options.bytes ?? 10), {
        headers: { "content-type": "image/png" },
      }),
  );
  const cache = createImageCache({
    store,
    fetch: fetchImage,
    createObjectUrl: () => {
      const url = `blob:${(created += 1)}`;
      objectUrls.add(url);
      return url;
    },
    revokeObjectUrl: (url) => void objectUrls.delete(url),
  });
  const view = async (key: string, url: string) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const close = cache.subscribe(key, environmentId, () => resolve());
    cache.offerUrl(key, { url: url, revision: "" });
    if (cache.read(key)._tag === "Pending") await promise;
    return { image: cache.read(key), close };
  };
  return { cache, disk, fetchImage, objectUrls, view };
}

describe("image cache", () => {
  it("keeps the images of an open preview until it closes", () => {
    const revoked: Array<string> = [];
    const urls = createHeldImageUrls((url) => void revoked.push(url));
    urls.hold(["blob:shown"]);
    urls.revoke("blob:shown");
    urls.revoke("blob:other");
    expect(revoked).toEqual(["blob:other"]);
    urls.hold([]);
    expect(revoked).toEqual(["blob:other", "blob:shown"]);
  });

  it("downloads an image once, whatever its URL is later", async () => {
    const { disk, fetchImage, view } = setup();
    const first = await view("a", "https://host/1");
    expect(first.image._tag).toBe("Saved");
    first.close();
    expect((await view("a", "https://host/2")).image).toEqual(first.image);
    expect(disk.has("a")).toBe(true);
    expect(fetchImage).toHaveBeenCalledTimes(1);
  });

  it("shows the saved version of a file until the environment has a newer one", async () => {
    const { cache, disk, fetchImage, objectUrls } = setup();
    disk.set("a", { blob: new Blob(["old"]), revision: "1" });
    let changed = Promise.withResolvers<void>();
    cache.subscribe("a", environmentId, () => changed.resolve());
    await changed.promise;
    const old = cache.read("a");
    expect(old._tag).toBe("Saved");

    cache.offerUrl("a", { url: "https://host/1", revision: "1" });
    expect(fetchImage).not.toHaveBeenCalled();

    changed = Promise.withResolvers<void>();
    cache.offerUrl("a", { url: "https://host/2", revision: "2" });
    expect(cache.read("a")).toBe(old);
    await changed.promise;
    expect(cache.read("a")).not.toEqual(old);
    expect(disk.get("a")?.revision).toBe("2");
    expect(objectUrls.size).toBe(1);
  });

  it("keeps an image that left the screen as its file on disk, until the thread closes", async () => {
    const { cache, objectUrls, view } = setup();
    const { image, close } = await view("a", "https://host/a");
    close();
    await vi.waitFor(() => expect(cache.read("a")).not.toEqual(image));
    expect(cache.read("a")._tag).toBe("Saved");
    expect(objectUrls.size).toBe(1);
    cache.release();
    expect(objectUrls.size).toBe(0);
  });

  it("downloads the image on screen before others that are ready earlier", async () => {
    const { cache, fetchImage } = setup();
    const loaded = Promise.withResolvers<void>();
    const offScreen = ["a", "b", "c"];
    for (const key of offScreen)
      cache.subscribe(
        key,
        environmentId,
        () => {},
        () => false,
      );
    cache.subscribe("seen", environmentId, loaded.resolve, () => true);
    for (const key of [...offScreen, "seen"]) {
      cache.offerUrl(key, { url: `https://host/${key}`, revision: "" });
    }
    await loaded.promise;
    expect(fetchImage.mock.calls[0]?.[0]).toBe("https://host/seen");
    await vi.waitFor(() => expect(fetchImage).toHaveBeenCalledTimes(4));
  });

  it("interrupts an image ahead for one on screen, and gets it afterwards", async () => {
    const { cache, disk, fetchImage, view } = setup();
    const started = Promise.withResolvers<void>();
    fetchImage.mockImplementationOnce((_url, init) => {
      started.resolve();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    });
    const source = async () => ({ url: "https://host/ahead", revision: "" });
    cache.fetchAhead([{ key: "ahead", environmentId, source }]);
    await started.promise;
    expect((await view("shown", "https://host/shown")).image._tag).toBe("Saved");
    await vi.waitFor(() => expect([...disk.keys()]).toEqual(["shown", "ahead"]));
  });

  it("shows an image that scrolls into view just after its download ahead was interrupted", async () => {
    const { cache, fetchImage, view } = setup();
    const started = Promise.withResolvers<void>();
    const end = Promise.withResolvers<Response>();
    fetchImage.mockImplementationOnce(() => {
      started.resolve();
      return end.promise;
    });
    const source = async () => ({ url: "https://host/a", revision: "" });
    cache.fetchAhead([{ key: "a", environmentId, source }]);
    await started.promise;
    await view("shown", "https://host/shown");
    const image = view("a", "https://host/a");
    await vi.waitFor(() => expect(fetchImage).toHaveBeenCalledTimes(3));
    end.reject(new Error("aborted"));
    expect((await image).image._tag).toBe("Saved");
  });

  it("loads an image it cannot keep from its URL", async () => {
    const { disk, view } = setup({ bytes: 101 });
    expect((await view("a", "https://host/a")).image._tag).toBe("Direct");
    expect(disk.size).toBe(0);
  });

  it("does not save or start images ahead of a thread that was deleted", async () => {
    const { cache, disk, fetchImage } = setup();
    const started = Promise.withResolvers<void>();
    const end = Promise.withResolvers<Response>();
    fetchImage.mockImplementationOnce(() => {
      started.resolve();
      return end.promise;
    });
    const ahead = ["deleted-1", "deleted-2", "deleted-3", "kept"].map((key) => ({
      key,
      environmentId,
      source: async () => ({ url: `https://host/${key}`, revision: "" }),
    }));
    cache.fetchAhead([ahead[0]!]);
    await started.promise;
    await cache.clear(environmentId, (key) => key.startsWith("deleted"));
    end.resolve(new Response(new Uint8Array(10), { headers: { "content-type": "image/png" } }));
    cache.fetchAhead([ahead[3]!]);
    await vi.waitFor(() => expect([...disk.keys()]).toEqual(["kept"]));
    expect(fetchImage).toHaveBeenCalledTimes(2);
  });

  it("does not save a download that finishes after its environment was removed", async () => {
    const { cache, disk, fetchImage } = setup();
    const { promise, resolve } = Promise.withResolvers<Response>();
    const { promise: asked, resolve: ask } = Promise.withResolvers<void>();
    fetchImage.mockImplementationOnce(() => {
      ask();
      return promise;
    });
    cache.subscribe("a", environmentId, () => {});
    cache.offerUrl("a", { url: "https://host/a", revision: "" });
    await asked;
    await cache.clear(environmentId);
    resolve(new Response(new Uint8Array(10), { headers: { "content-type": "image/png" } }));
    // A second image goes through the same steps, so the first has settled once it shows.
    const { promise: shown, resolve: show } = Promise.withResolvers<void>();
    cache.subscribe("b", environmentId, () => show());
    cache.offerUrl("b", { url: "https://host/b", revision: "" });
    await shown;
    expect([...disk.keys()]).toEqual(["b"]);
  });

  it("does not load a broken image from disk again", async () => {
    const { cache, disk, view } = setup();
    const { image } = await view("a", "https://host/a");
    if (image._tag !== "Saved") throw new Error("The image was not saved");
    cache.handleFailedSrc(image.src);
    expect(cache.read("a")._tag).toBe("Direct");
    expect(disk.has("a")).toBe(false);
  });
});

it("scales with the free space, whatever is held already", () => {
  const empty = imageBudget({ quota: 100_000, usage: 0 }, 0);
  expect(imageBudget({ quota: 100_000, usage: 1_000 }, 1_000)).toBe(empty);
  expect(imageBudget({ quota: 200_000, usage: 0 }, 0)).toBe(2 * empty);
  expect(imageBudget({ quota: 100_000, usage: 100_000 }, 0)).toBe(0);
});
