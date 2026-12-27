import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** One image and the version of it: `revision` changes when a file on the host does. */
export interface ImageVersion {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly revision: string;
}

export interface ImageStore {
  readonly get: (key: string) => Promise<{ readonly blob: Blob; readonly revision: string } | null>;
  readonly has: (key: string) => Promise<boolean>;
  readonly put: (version: ImageVersion, blob: Blob) => Promise<void>;
  readonly maxImageBytes: () => Promise<number>;
  readonly remove: (key: string) => Promise<void>;
  readonly clear: (
    environmentId: EnvironmentId,
    isImage?: (key: string) => boolean,
  ) => Promise<void>;
}

export type SavedImage =
  /** On its way from the disk or the environment. */
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Saved"; readonly src: string }
  /** Not kept here: load it from the environment, as without this cache. */
  | { readonly _tag: "Direct" };

const PENDING: SavedImage = { _tag: "Pending" };
const DIRECT: SavedImage = { _tag: "Direct" };

/** Browsers open no more connections to one HTTP/1.1 host. */
const MAX_CONNECTIONS = 6;

const IMAGE_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
]);

export interface ImageSource {
  readonly url: string;
  readonly revision: string;
}

interface Entry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  /** Each place that shows the image, with whether it is on screen now, if it can tell. */
  readonly listeners: Map<() => void, (() => boolean) | undefined>;
  image: SavedImage;
  /** The version in `image`, when saved. */
  savedRevision: string | null;
  /** Whether `image` refers to the file on disk instead of holding the bytes in memory. */
  onDisk: boolean;
  /** The current version and its URL, once the environment answered. */
  current: ImageSource | null;
  /** The disk answered, whether or not it has the image. */
  lookedUp: boolean;
}

interface ImageAhead {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly source: () => Promise<ImageSource | null>;
}

interface Download {
  readonly version: ImageVersion;
  readonly blob: Promise<Blob | null>;
  /** Its image was deleted meanwhile, so it must not come back. */
  cleared: boolean;
}

interface RunningAhead {
  readonly image: ImageAhead;
  readonly controller: AbortController;
  /** Its image was deleted, so it does not get another turn. */
  cleared: boolean;
}

/** How long recent images took: until the first byte, and from there to the last. */
interface Link {
  readonly latencyMs: number;
  readonly transferMs: number;
}

export interface ImageCacheOptions {
  readonly store: ImageStore;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly createObjectUrl: (blob: Blob) => string;
  readonly revokeObjectUrl: (url: string) => void;
}

export type ImageCache = ReturnType<typeof createImageCache>;

export function createImageCache(options: ImageCacheOptions) {
  const { store } = options;
  const entries = new Map<string, Entry>();
  // Newest request first: the reader is where the newest rows mounted.
  let waiting: Array<Entry> = [];
  let waitingAhead: Array<ImageAhead> = [];
  const runningAhead = new Map<string, RunningAhead>();
  const refusedAhead = new Set<string>();
  const downloads = new Map<string, Download>();
  const saving = new Set<Promise<void>>();
  const links = new Map<EnvironmentId, Link>();
  let active = 0;

  const measure = (environmentId: EnvironmentId, latencyMs: number, transferMs: number) => {
    const before = links.get(environmentId);
    links.set(environmentId, {
      latencyMs: before ? (before.latencyMs + latencyMs) / 2 : latencyMs,
      transferMs: before ? (before.transferMs + transferMs) / 2 : transferMs,
    });
  };

  /**
   * How many downloads keep the connection busy: while one waits for its first byte, others can
   * transfer. More would only share the bandwidth and delay the image that matters most.
   */
  const parallel = (environmentId: EnvironmentId) => {
    const link = links.get(environmentId);
    if (link === undefined) return 2;
    const fit = 1 + Math.round(link.latencyMs / Math.max(link.transferMs, 1));
    return Math.min(MAX_CONNECTIONS, fit);
  };

  const show = (entry: Entry, image: SavedImage) => {
    const before = entry.image;
    entry.image = image;
    for (const listener of entry.listeners.keys()) listener();
    if (before._tag === "Saved") options.revokeObjectUrl(before.src);
  };

  const isCurrent = (entry: Entry) =>
    entry.image._tag === "Saved" && entry.savedRevision === entry.current?.revision;

  const discard = (entry: Entry) => {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    if (entry.image._tag === "Saved") options.revokeObjectUrl(entry.image.src);
    entry.image = PENDING;
  };

  const fill = (entry: Entry, blob: Blob, revision: string, onDisk: boolean) => {
    if (entries.get(entry.key) !== entry) return;
    entry.savedRevision = revision;
    entry.onDisk = onDisk;
    show(entry, { _tag: "Saved", src: options.createObjectUrl(blob) });
    if (entry.listeners.size === 0) void leaveMemory(entry);
  };

  /** An image off screen stays ready for a scroll back, but as its file on disk. */
  const leaveMemory = async (entry: Entry) => {
    if (entry.onDisk) return;
    const saved = await store.get(entry.key).catch(() => null);
    if (entry.listeners.size > 0 || entry.onDisk || entries.get(entry.key) !== entry) return;
    if (saved === null) discard(entry);
    else fill(entry, saved.blob, saved.revision, true);
  };

  const request = async (
    url: string,
    environmentId: EnvironmentId,
    signal: AbortSignal | undefined,
  ): Promise<Blob | null> => {
    const maxBytes = await store.maxImageBytes();
    const askedAt = performance.now();
    const response = await options.fetch(url, {
      // This cache keeps the bytes; the HTTP cache would keep them a second time.
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      ...(signal ? { signal, priority: "low" as const } : {}),
    });
    const answeredAt = performance.now();
    const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (
      !response.ok ||
      !IMAGE_TYPES.has(type) ||
      Number(response.headers.get("content-length")) > maxBytes
    ) {
      await response.body?.cancel();
      return null;
    }
    const blob = await response.blob();
    measure(environmentId, answeredAt - askedAt, performance.now() - answeredAt);
    return blob.size === 0 || blob.size > maxBytes ? null : blob;
  };

  const downloadId = ({ key, revision }: ImageVersion) => JSON.stringify([key, revision]);

  const save = (version: ImageVersion, blob: Blob) => {
    const saved: Promise<void> = store
      .put(version, blob)
      .catch(() => {})
      .finally(() => saving.delete(saved));
    saving.add(saved);
  };

  /** One download per version at a time, saved to disk unless its image was cleared since. */
  const download = (version: ImageVersion, url: string, signal?: AbortSignal) => {
    const id = downloadId(version);
    const running = downloads.get(id);
    if (running) return running.blob;
    const forget = () => {
      if (downloads.get(id) === started) downloads.delete(id);
    };
    const started: Download = {
      version,
      cleared: false,
      blob: request(url, version.environmentId, signal)
        .catch(() => null)
        .then((blob) => {
          if (started.cleared || signal?.aborted) return null;
          if (blob !== null) save(version, blob);
          return blob;
        })
        .finally(forget),
    };
    downloads.set(id, started);
    // An image that scrolls into view now downloads itself instead of sharing this end.
    signal?.addEventListener("abort", forget, { once: true });
    return started.blob;
  };

  /** The images that the reader looks at and does not see yet. Rows off screen are mounted too. */
  const missingOnScreen = () =>
    new Set(
      [...entries.values()].filter(
        ({ image, listeners }) =>
          image._tag === "Pending" && [...listeners.values()].some((isOnScreen) => isOnScreen?.()),
      ),
    );

  const pump = () => {
    waiting = waiting.filter((entry) => entries.get(entry.key) === entry);
    const missing = missingOnScreen();
    while (waiting.length > 0) {
      const entry = missing.size > 0 ? waiting.findLast((one) => missing.has(one)) : waiting.at(-1);
      if (entry === undefined || active >= parallel(entry.environmentId)) return;
      waiting = waiting.filter((one) => one !== entry);
      active += 1;
      void loadShown(entry).finally(() => {
        active -= 1;
        pump();
      });
    }
    // The URL of an image on screen is on its way, and its download comes first.
    if (missing.size > 0) return;
    while (active === 0) {
      const next = waitingAhead[0];
      if (next === undefined || runningAhead.size >= parallel(next.environmentId)) return;
      waitingAhead.shift();
      if (runningAhead.has(next.key)) continue;
      const running = { image: next, controller: new AbortController(), cleared: false };
      runningAhead.set(next.key, running);
      const { signal } = running.controller;
      void loadAhead(next, signal)
        .catch(() => {})
        .finally(() => {
          runningAhead.delete(next.key);
          // It made way for an image on screen.
          if (signal.aborted && !running.cleared) waitingAhead.unshift(next);
          pump();
        });
    }
  };

  const loadAhead = async (image: ImageAhead, signal: AbortSignal) => {
    const { key, environmentId } = image;
    if (refusedAhead.has(key) || entries.has(key) || (await store.has(key))) return;
    if (signal.aborted) return;
    const source = await image.source();
    if (signal.aborted) return;
    const version = { key, environmentId, revision: source?.revision ?? "" };
    const blob = source && (await download(version, source.url, signal));
    if (blob === null && !signal.aborted) refusedAhead.add(key);
  };

  const loadShown = async (entry: Entry) => {
    const { key, environmentId, current } = entry;
    if (current === null || isCurrent(entry)) return;
    // The images ahead give the connection to this one, except those that are on screen by now.
    for (const [ahead, { controller }] of runningAhead) {
      if (!entries.has(ahead)) controller.abort();
    }
    const blob = await download({ key, environmentId, revision: current.revision }, current.url);
    // The file changed again meanwhile, and that version is queued.
    if (entry.current?.revision !== current.revision || isCurrent(entry)) return;
    if (blob !== null) fill(entry, blob, current.revision, false);
    else if (entries.get(key) === entry) show(entry, DIRECT);
  };

  const queue = (entry: Entry) => {
    if (!entry.lookedUp || entry.current === null || isCurrent(entry)) return;
    if (waiting.includes(entry)) return;
    waiting.push(entry);
    pump();
  };

  const lookUp = async (entry: Entry) => {
    const saved = await store.get(entry.key).catch(() => null);
    if (entries.get(entry.key) !== entry) return;
    entry.lookedUp = true;
    // Shown before the environment says whether the file changed since, which takes a round trip.
    if (saved !== null) fill(entry, saved.blob, saved.revision, true);
    queue(entry);
  };

  return {
    read: (key: string): SavedImage => entries.get(key)?.image ?? PENDING,

    /** Loads the image and keeps it while `listener` is subscribed. */
    subscribe: (
      key: string,
      environmentId: EnvironmentId,
      listener: () => void,
      isOnScreen?: () => boolean,
    ) => {
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = {
          key,
          environmentId,
          listeners: new Map(),
          image: PENDING,
          savedRevision: null,
          onDisk: false,
          current: null,
          lookedUp: false,
        };
        entries.set(key, entry);
        void lookUp(entry);
      }
      const subscribed = entry;
      subscribed.listeners.set(listener, isOnScreen);
      return () => {
        subscribed.listeners.delete(listener);
        if (subscribed.listeners.size > 0) return;
        if (subscribed.image._tag === "Saved") void leaveMemory(subscribed);
        else discard(subscribed);
        pump();
      };
    },

    /** The current version of a shown image and where to get it if the disk does not have it. */
    offerUrl: (key: string, source: ImageSource) => {
      const entry = entries.get(key);
      if (entry === undefined) return;
      entry.current = source;
      if (entry.image._tag !== "Direct") queue(entry);
    },

    /**
     * Saves images to disk before they are shown, in order, whenever nothing on screen is waiting.
     * Replaces the earlier ones that did not start: the reader moved on.
     */
    fetchAhead: (images: ReadonlyArray<ImageAhead>) => {
      waitingAhead = [...images];
      pump();
    },

    /** How long it takes to have an image that is not saved: signing its URL is a round trip too. */
    loadMs: (environmentId: EnvironmentId): number => {
      const link = links.get(environmentId);
      return link === undefined ? 0 : 2 * link.latencyMs + link.transferMs;
    },

    /** Ends what was kept ready for a conversation that closed. */
    release: () => {
      waitingAhead = [];
      refusedAhead.clear();
      for (const entry of entries.values()) if (entry.listeners.size === 0) discard(entry);
    },

    /** The browser could not decode what was saved, so it must not come back from disk. */
    handleFailedSrc: (src: string) => {
      for (const entry of entries.values()) {
        if (entry.image._tag !== "Saved" || entry.image.src !== src) continue;
        void store.remove(entry.key).catch(() => {});
        show(entry, DIRECT);
        return;
      }
    },

    /** Deletes the images of a removed environment, or only those that `isImage` picks. */
    clear: async (environmentId: EnvironmentId, isImage?: (key: string) => boolean) => {
      const isCleared = (image: Pick<ImageVersion, "key" | "environmentId">) =>
        image.environmentId === environmentId && (isImage?.(image.key) ?? true);
      waitingAhead = waitingAhead.filter((image) => !isCleared(image));
      for (const running of runningAhead.values()) {
        if (!isCleared(running.image)) continue;
        running.cleared = true;
        running.controller.abort();
      }
      for (const [id, download] of downloads) {
        if (!isCleared(download.version)) continue;
        download.cleared = true;
        downloads.delete(id);
      }
      for (const entry of entries.values()) if (isCleared(entry)) discard(entry);
      // One that is being written now would land on the disk after the deletion.
      await Promise.all(saving);
      await store.clear(environmentId, isImage).catch(() => {});
    },
  };
}
