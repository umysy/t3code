// oxlint-disable effecttsgo/global-timers -- the timer belongs to a worker thread that every caller shares
import * as NodeWorkerThreads from "node:worker_threads";
import type { AssetImageDimensions } from "@t3tools/contracts/assets";
import { type ChatAttachment, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { readFileRevision } from "../../assets/MediaFile.ts";
import { toHostDrivePath } from "../../workspace/hostDrivePath.ts";

/** Without an answer for this long the worker is idle or stuck. Either way it goes. */
const QUIET_MS = 10_000;
/** A finished reply waits for its previews, so what is not ready by then is left out. */
const REPLY_WAIT = "1 second";
/** Each is a path and about 30 characters, so this many take well under 1 MB. */
const MAX_REMEMBERED = 1024;

type Hash = string | undefined;

let worker: NodeWorkerThreads.Worker | undefined;
let quietTimer: NodeJS.Timeout | undefined;
let lastId = 0;
const waiting = new Map<number, (hash: Hash) => void>();
const remembered = new Map<string, Promise<Hash>>();

function stop() {
  clearTimeout(quietTimer);
  void worker?.terminate();
  worker = undefined;
  for (const answer of waiting.values()) answer(undefined);
  waiting.clear();
}

function restartQuietTimer() {
  clearTimeout(quietTimer);
  quietTimer = setTimeout(stop, QUIET_MS);
  quietTimer.unref();
}

function start() {
  const started = new NodeWorkerThreads.Worker(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "../../image-preview-worker.ts"
        : "./image-preview-worker.mjs",
      import.meta.url,
    ),
  );
  const stopIfCurrent = () => {
    if (worker === started) stop();
  };
  started.unref();
  started.on("error", stopIfCurrent);
  started.on("exit", stopIfCurrent);
  started.on("message", ({ id, hash }: { readonly id: number; readonly hash: Hash }) => {
    if (worker !== started) return;
    restartQuietTimer();
    waiting.get(id)?.(hash);
    waiting.delete(id);
  });
  return started;
}

function ask(path: string) {
  return new Promise<Hash>((resolve) => {
    const id = (lastId += 1);
    waiting.set(id, resolve);
    if (waiting.size === 1) restartQuietTimer();
    worker ??= start();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread has no origin.
    worker.postMessage({ id, path });
  });
}

/** The blurred preview of an image as base64 ThumbHash. Undefined when it has none. */
const readThumbHash = Effect.fn("ImagePreview.readThumbHash")(function* (path: string) {
  // A single executable has no worker file beside it.
  if (yield* HostProcess.IsExecutable) return undefined;
  const revision = yield* readFileRevision(path);
  if (revision === null) return undefined;
  const key = `${revision} ${path}`;
  let hash = remembered.get(key);
  if (hash === undefined) {
    hash = ask(path);
    remembered.set(key, hash);
    if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!);
  }
  const answer = hash;
  return yield* Effect.promise(() => answer);
});

const thumbHashSoon = Effect.fn("ImagePreview.thumbHashSoon")(function* (path: string) {
  return yield* readThumbHash(path).pipe(
    Effect.timeoutOrElse({ duration: REPLY_WAIT, orElse: () => Effect.undefined }),
  );
});

/** Adds the preview to the size a reply records for one of its images. */
export const withThumbHash = (path: string, size: AssetImageDimensions) =>
  toHostDrivePath(path).pipe(
    Effect.flatMap(thumbHashSoon),
    Effect.map((thumbHash): AssetImageDimensions =>
      thumbHash === undefined ? size : { ...size, thumbHash },
    ),
  );

const isImage = Schema.is(ChatImageAttachment);

/** Starts on an upload while its message is still being written. */
export const prepareUpload = Effect.fn("ImagePreview.prepareUpload")(function* (path: string) {
  yield* Effect.forkDetach(readThumbHash(path));
});

export const attachmentWithThumbHash = Effect.fn("ImagePreview.attachmentWithThumbHash")(function* (
  attachment: ChatAttachment,
  uploadPath: string,
) {
  if (!isImage(attachment)) return attachment;
  const { thumbHash: _, ...image } = attachment;
  const thumbHash = yield* thumbHashSoon(uploadPath);
  return thumbHash === undefined ? image : { ...image, thumbHash };
});
