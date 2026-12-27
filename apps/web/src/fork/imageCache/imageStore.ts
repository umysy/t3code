import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { ImageStore } from "./imageCache";

const BLOBS = "blobs";
const RECORDS = "records";
const TOTALS = "totals";
const BY_USE = "usedAt";
const HELD_BYTES = "bytes";

/** Like Android's Coil. Chromium gives its own cache 1% to 10%, less the more is free. */
const SHARE_OF_FREE_SPACE = 0.02;
/** Chromium's limit for one file in its own cache, so one image cannot push out all others. */
const SHARE_OF_ONE_IMAGE = 1 / 8;
/** Chromium's own choice when it cannot tell what is free, as on a page opened over plain HTTP. */
const BUDGET_WITHOUT_ESTIMATE = 80 * 1024 * 1024;

interface ImageRecord {
  readonly key: string;
  readonly environmentId: string;
  readonly revision: string;
  readonly bytes: number;
  readonly usedAt: number;
}

/**
 * How many bytes to hold at most. The estimate counts free disk space in the desktop app, a share
 * of the RAM in a memory window, and what the browser grants a site elsewhere.
 */
export function imageBudget(estimate: StorageEstimate | undefined, heldBytes: number): number {
  if (estimate?.quota === undefined || estimate.usage === undefined) return BUDGET_WITHOUT_ESTIMATE;
  const free = Math.max(0, estimate.quota - estimate.usage);
  return (free + heldBytes) * SHARE_OF_FREE_SPACE;
}

function settled(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
  });
}

function answer<A>(request: IDBRequest<A>) {
  return new Promise<A>((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result), { once: true });
    request.addEventListener("error", () => reject(request.error), { once: true });
  });
}

interface Stores {
  readonly blobs: IDBObjectStore;
  readonly records: IDBObjectStore;
  readonly totals: IDBObjectStore;
}

/**
 * Images on disk. The browser returns a stored blob as a reference to its file, so reading one
 * does not bring its bytes into this window's memory.
 */
export function createImageStore(options: {
  readonly name: string;
  readonly estimate: () => Promise<StorageEstimate | undefined>;
}): ImageStore {
  const openedAt = Date.now();
  let database: Promise<IDBDatabase> | undefined;

  const open = () =>
    (database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(options.name, 1);
      request.addEventListener("upgradeneeded", () => {
        request.result.createObjectStore(BLOBS);
        request.result.createObjectStore(TOTALS);
        request.result
          .createObjectStore(RECORDS, { keyPath: "key" })
          .createIndex(BY_USE, "usedAt" satisfies keyof ImageRecord);
      });
      request.addEventListener("success", () => {
        const db = request.result;
        db.addEventListener("close", () => (database = undefined));
        db.addEventListener("versionchange", () => {
          database = undefined;
          db.close();
        });
        resolve(db);
      });
      request.addEventListener("error", () => {
        database = undefined;
        reject(request.error);
      });
    }));

  const write = async (change: (stores: Stores) => Promise<void> | void) => {
    const transaction = (await open()).transaction([BLOBS, RECORDS, TOTALS], "readwrite");
    const done = settled(transaction);
    await Promise.all([
      done,
      change({
        blobs: transaction.objectStore(BLOBS),
        records: transaction.objectStore(RECORDS),
        totals: transaction.objectStore(TOTALS),
      }),
    ]);
  };

  const heldBytes = async (totals: IDBObjectStore) =>
    (await answer<number | undefined>(totals.get(HELD_BYTES))) ?? 0;

  const readHeldBytes = async () =>
    heldBytes((await open()).transaction(TOTALS, "readonly").objectStore(TOTALS));

  const budget = async () => {
    const [estimate, held] = await Promise.all([
      options.estimate().catch(() => undefined),
      readHeldBytes(),
    ]);
    return imageBudget(estimate, held);
  };

  /** Deletes images, the ones unseen for longest first, until `isDone`; answers what is held. */
  const drop = async (
    { blobs, records }: Stores,
    from: number,
    isDone: (held: number) => boolean,
    matches: (record: ImageRecord) => boolean = () => true,
  ) => {
    let held = from;
    const request = records.index(BY_USE).openCursor();
    let cursor = await answer(request);
    while (cursor !== null && !isDone(held)) {
      const record: ImageRecord = cursor.value;
      if (matches(record)) {
        blobs.delete(record.key);
        cursor.delete();
        held -= record.bytes;
      }
      const next = answer(request);
      cursor.continue();
      cursor = await next;
    }
    return held;
  };

  const dropUntil = (limit: number) =>
    write(async (stores) => {
      const held = await drop(stores, await heldBytes(stores.totals), (bytes) => bytes <= limit);
      stores.totals.put(held, HELD_BYTES);
    });

  const remove = (key: string) =>
    write(async ({ blobs, records, totals }) => {
      const [record, held] = await Promise.all([
        answer<ImageRecord | undefined>(records.get(key)),
        heldBytes(totals),
      ]);
      blobs.delete(key);
      records.delete(key);
      totals.put(held - (record?.bytes ?? 0), HELD_BYTES);
    });

  // Opened now, so the first images shown do not wait for it. The disk may have filled up since.
  const trim = async () => {
    const limit = await budget();
    if ((await readHeldBytes()) > limit) await dropUntil(limit);
  };
  trim().catch(() => {});

  return {
    get: async (key) => {
      const transaction = (await open()).transaction([BLOBS, RECORDS], "readonly");
      const [blob, record] = await Promise.all([
        answer<Blob | undefined>(transaction.objectStore(BLOBS).get(key)),
        answer<ImageRecord | undefined>(transaction.objectStore(RECORDS).get(key)),
      ]);
      if (blob === undefined || record === undefined) return null;
      try {
        // The record can outlive its file, for example after a disk cleanup tool ran.
        await blob.slice(0, 1).arrayBuffer();
      } catch {
        await remove(key);
        return null;
      }
      // Once per window is enough to order what to delete, and spares the disk on every view.
      if (record.usedAt < openedAt) {
        void write(async ({ records }) => {
          const current = await answer<ImageRecord | undefined>(records.get(key));
          if (current) records.put({ ...current, usedAt: Date.now() });
        }).catch(() => {});
      }
      return { blob, revision: record.revision };
    },
    has: async (key) => {
      const transaction = (await open()).transaction(RECORDS, "readonly");
      return (await answer(transaction.objectStore(RECORDS).count(key))) > 0;
    },
    maxImageBytes: async () => (await budget()) * SHARE_OF_ONE_IMAGE,
    put: async ({ key, environmentId, revision }, blob) => {
      const limit = await budget();
      try {
        await write(async (stores) => {
          const [replaced, held] = await Promise.all([
            answer<ImageRecord | undefined>(stores.records.get(key)),
            heldBytes(stores.totals),
          ]);
          stores.blobs.put(blob, key);
          stores.records.put({
            key,
            environmentId,
            revision,
            bytes: blob.size,
            usedAt: Date.now(),
          } satisfies ImageRecord);
          const left = await drop(
            stores,
            held - (replaced?.bytes ?? 0) + blob.size,
            (bytes) => bytes <= limit,
          );
          stores.totals.put(left, HELD_BYTES);
        });
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error;
        // The disk is fuller than reported: give back half.
        await dropUntil((await readHeldBytes()) / 2);
      }
    },
    remove,
    clear: (environmentId: EnvironmentId, isImage = () => true) =>
      write(async (stores) => {
        const held = await drop(
          stores,
          await heldBytes(stores.totals),
          () => false,
          (record) => record.environmentId === environmentId && isImage(record.key),
        );
        stores.totals.put(held, HELD_BYTES);
      }),
  };
}
