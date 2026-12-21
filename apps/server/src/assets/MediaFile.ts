// oxlint-disable effecttsgo/node-builtin-import -- FileSystem does not expose no-follow
// or non-blocking open flags, and the response must keep the validated descriptor.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class MediaFileOpenError extends Schema.TaggedError<MediaFileOpenError>()("MediaFileOpenError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to open media file '${this.path}'.`;
  }
}

class MediaFileReadError extends Schema.TaggedError<MediaFileReadError>()("MediaFileReadError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read media file '${this.path}'.`;
  }
}

export interface OpenMediaFile {
  readonly handle: NodeFSP.FileHandle;
  readonly info: NodeFS.BigIntStats;
}

const realpathLikeFileSystem = (filePath: string) =>
  new Promise<string>((resolve, reject) => {
    NodeFS.realpath(filePath, (error, resolved) => (error ? reject(error) : resolve(resolved)));
  });

/** Null when the path cannot be resolved. */
export const realPathWithoutNativeResolver = (filePath: string) =>
  Effect.promise(() => realpathLikeFileSystem(filePath).catch(() => null));

export const openMediaFile = Effect.fn("openMediaFile")(function* (
  filePath: string,
  identity?: { readonly device: string; readonly inode: string },
) {
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const before = await NodeFSP.lstat(filePath, { bigint: true });
        if (!before.isFile() || before.ino === 0n) return null;
        if (
          identity &&
          (before.dev.toString() !== identity.device || before.ino.toString() !== identity.inode)
        ) {
          return null;
        }

        // Windows lacks these flags; the descriptor/path identity checks still apply.
        const handle = await NodeFSP.open(
          filePath,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0),
        );
        let accepted = false;
        try {
          const info = await handle.stat({ bigint: true });
          if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) return null;
          if (
            identity &&
            (info.dev.toString() !== identity.device || info.ino.toString() !== identity.inode)
          ) {
            return null;
          }
          // Match FileSystem.realPath's JS behavior; native realpath expands Windows 8.3 names too.
          if ((await realpathLikeFileSystem(filePath)) !== filePath) return null;
          const after = await NodeFSP.lstat(filePath, { bigint: true });
          if (!after.isFile() || info.dev !== after.dev || info.ino !== after.ino) return null;
          accepted = true;
          return { handle, info } satisfies OpenMediaFile;
        } finally {
          if (!accepted) await handle.close();
        }
      },
      catch: (cause) => new MediaFileOpenError({ path: filePath, cause }),
    }),
    (file) => (file ? Effect.promise(() => file.handle.close()) : Effect.void),
  );
});

/** Identity, size and nanosecond times, so it moves whenever the file is edited or replaced. */
export const mediaFileRevision = (info: NodeFS.BigIntStats) =>
  `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

/** Follows links, as serving the path does. Null when nothing can be read there. */
export const readFileBigIntStat = (filePath: string) =>
  Effect.promise(() =>
    NodeFSP.stat(filePath, { bigint: true }).then(
      (st) => (st.isFile() ? st : null),
      () => null,
    ),
  );

/** Follows links, as serving the path does. Null when nothing can be read there. */
export const readFileRevision = (filePath: string) =>
  Effect.map(readFileBigIntStat(filePath), (st) => (st ? mediaFileRevision(st) : null));

export const readMediaFileHeader = (filePath: string, file: OpenMediaFile, byteCount: number) =>
  Effect.tryPromise({
    try: async () => {
      const buffer = new Uint8Array(byteCount);
      const { bytesRead } = await file.handle.read(buffer, 0, byteCount, 0);
      return buffer.subarray(0, bytesRead);
    },
    catch: (cause) => new MediaFileReadError({ path: filePath, cause }),
  });

/** Reads a validated media descriptor into memory up to `maxBytes`; returns null if larger. */
export async function readBoundedMediaFile(
  file: OpenMediaFile,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const size = Number(file.info.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) return null;
  return readMediaBytes(file, 0, size);
}

export async function readMediaBytes(
  file: Pick<OpenMediaFile, "handle">,
  start: number,
  size: number,
): Promise<Uint8Array> {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.handle.read(buffer, offset, size - offset, start + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === size ? buffer : buffer.subarray(0, offset);
}

/** Opens a path read-only with non-blocking / no-follow flags when available for bounded preview reads. */
export async function openReadOnlyPreviewHandle(filePath: string): Promise<NodeFSP.FileHandle> {
  return NodeFSP.open(filePath, NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0));
}

export async function readPreviewRange(
  filePath: string,
  start: number,
  size: number,
): Promise<Uint8Array> {
  const handle = await openReadOnlyPreviewHandle(filePath);
  try {
    return await readMediaBytes({ handle }, start, size);
  } finally {
    await handle.close();
  }
}

export async function readPreviewPrefix(filePath: string, size: number): Promise<Uint8Array> {
  return readPreviewRange(filePath, 0, size);
}

export const streamMediaFile = (file: OpenMediaFile, offset: bigint, bytesToRead: bigint) => {
  const start = Number(offset);
  const end = Number(offset + bytesToRead - 1n);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  return NodeStream.fromReadable<Uint8Array>({
    evaluate: () =>
      file.handle.createReadStream({
        autoClose: false,
        start,
        end,
      }),
  });
};
