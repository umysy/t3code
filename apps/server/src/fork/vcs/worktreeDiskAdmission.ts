import { GitCommandError } from "@t3tools/contracts/git";
// oxlint-disable effecttsgo/node-builtin-import -- only fs.statfs reports free space without walking a directory
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class WorktreeDiskSpaceError extends Schema.TaggedError<WorktreeDiskSpaceError>()(
  "WorktreeDiskSpaceError",
  {
    targetPath: Schema.String,
    volumePath: Schema.String,
    /** What other checkouts that are still being written have left free. */
    availableBytes: Schema.Number,
    checkoutBytes: Schema.Number,
    databaseBytes: Schema.Number,
  },
) {
  override get message(): string {
    const keep =
      this.databaseBytes === 0
        ? ""
        : ` and ${formatGiB(this.databaseBytes)} GiB must stay free for T3 Code to back up and compact its database`;
    return (
      `Not enough free disk space on "${this.volumePath}" to create a worktree: ` +
      `${formatGiB(this.availableBytes)} GiB is free, the checkout needs ${formatGiB(this.checkoutBytes)} GiB${keep}. ` +
      `Free disk space or run Storage Cleanup (Settings → Maintenance → Cleanup) and try again.`
    );
  }
}

const formatGiB = (bytes: number) => (Math.max(0, bytes) / 1024 ** 3).toFixed(2);

export interface Volume {
  /** Tells volumes apart, as `fs.stat` reports it. */
  readonly device: number;
  readonly path: string;
  readonly availableBytes: number;
  readonly blockBytes: number;
}

/** The volume that holds `targetPath`, which may not exist yet. */
export async function readVolume(targetPath: string): Promise<Volume | undefined> {
  let current = NodePath.resolve(targetPath);
  while (true) {
    try {
      const [{ dev }, stats] = await Promise.all([NodeFSP.stat(current), NodeFSP.statfs(current)]);
      return {
        device: dev,
        path: NodePath.parse(current).root,
        availableBytes: stats.bavail * stats.bsize,
        blockBytes: stats.bsize,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const parent = NodePath.dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) return undefined;
      current = parent;
    }
  }
}

/**
 * How much the database takes on `device`. A backup before an update and a compaction each write
 * it once more, so a disk filled past this could neither update T3 Code nor be cleaned up.
 */
export async function databaseBytesOn(device: number, databasePath: string): Promise<number> {
  // SQLite keeps the WAL beside the resolved file, not beside a symlink to it.
  const resolved = await NodeFSP.realpath(databasePath).catch(() => databasePath);
  const files = await Promise.all(
    [resolved, `${resolved}-wal`].map((file) => NodeFSP.stat(file).catch(() => undefined)),
  );
  return files.reduce(
    (total, file) => total + (file !== undefined && file.dev === device ? file.size : 0),
    0,
  );
}

/** Prints the size of each file in a commit or tree. Git before 2.36 refuses the format. */
export const checkoutSizeArgs = (tree: string) => [
  "ls-tree",
  "-r",
  "--full-tree",
  "--format=%(objectsize)",
  tree,
];

/** What those files take on a disk that hands out whole blocks. */
export function checkoutBytes(sizes: string, blockBytes: number): number {
  let total = 0;
  for (const line of sizes.split("\n")) {
    // A submodule has no size.
    const size = Number(line);
    if (size > 0) total += Math.ceil(size / blockBytes) * blockBytes;
  }
  return total;
}

export interface WorktreeCheckout {
  readonly targetPath: string;
  readonly databasePath: string;
  /** What the checkout will write, or 0 when that is unknown. */
  readonly bytes: (blockBytes: number) => Effect.Effect<number>;
}

/** Refuses a checkout the disk cannot hold, counting the ones that are still being written. */
export function makeWorktreeDiskAdmissionGate(
  probe: {
    readonly volume: typeof readVolume;
    readonly databaseBytes: typeof databaseBytesOn;
  } = { volume: readVolume, databaseBytes: databaseBytesOn },
) {
  const reservedByDevice = new Map<number, number>();
  const readTarget = (targetPath: string) =>
    Effect.promise(() => probe.volume(targetPath).catch(() => undefined));

  const withAdmission = Effect.fn("WorktreeDiskAdmission.withAdmission")(function* <A, E, R>(
    checkout: WorktreeCheckout,
    effect: Effect.Effect<A, E, R>,
  ) {
    const target = yield* readTarget(checkout.targetPath);
    if (target === undefined) return yield* effect;
    const { device } = target;
    const needed = yield* checkout.bytes(target.blockBytes);
    const databaseBytes = yield* Effect.promise(() =>
      probe.databaseBytes(device, checkout.databasePath),
    );
    return yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        // Read again: measuring takes seconds in a large repository, and others write meanwhile.
        const volume = (yield* readTarget(checkout.targetPath)) ?? target;
        const reserved = reservedByDevice.get(device) ?? 0;
        const availableBytes = volume.availableBytes - reserved;
        if (availableBytes < needed + databaseBytes) {
          return yield* new WorktreeDiskSpaceError({
            targetPath: checkout.targetPath,
            volumePath: volume.path,
            availableBytes,
            checkoutBytes: needed,
            databaseBytes,
          });
        }
        reservedByDevice.set(device, reserved + needed);
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          const left = (reservedByDevice.get(device) ?? 0) - needed;
          if (left > 0) reservedByDevice.set(device, left);
          else reservedByDevice.delete(device);
        }),
    );
  });

  return { withAdmission };
}

export const defaultWorktreeDiskAdmissionGate = makeWorktreeDiskAdmissionGate();

export function makeWorktreeAdmission() {
  const checkoutBytesByRepository = new Map<string, number>();
  return ({ cwd, repository, refName, sparse, targetPath, dbPath, skip, partialClone, readSizes }: {
    cwd: string;
    repository: string;
    refName: string;
    sparse: boolean;
    targetPath: string;
    dbPath: string;
    skip: boolean;
    partialClone: Effect.Effect<string | null, GitCommandError>;
    readSizes: (args: readonly string[]) => Effect.Effect<string, GitCommandError>;
  }) => {

    // A commit changes a repository's size little, so the first worktree measures for the rest.
    const measureCheckout = Effect.fnUntraced(
      function* (blockBytes: number) {
        const measured = checkoutBytesByRepository.get(repository);
        if (measured !== undefined) return measured;
        // Sparse patterns decide what is written, and a partial clone would download every file here.
        if (
          sparse ||
          (yield* partialClone) !== null
        )
          return 0;
        const sizes = yield* readSizes(checkoutSizeArgs(refName));
        const bytes = checkoutBytes(sizes, blockBytes);
        checkoutBytesByRepository.set(repository, bytes);
        return bytes;
      },
      Effect.orElseSucceed(() => 0),
    );
    const admitWorktreeCreation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      skip
        ? effect
        : defaultWorktreeDiskAdmissionGate
            .withAdmission(
              {
                targetPath: targetPath,
                databasePath: dbPath,
                bytes: measureCheckout,
              },
              effect,
            )
            .pipe(
              Effect.catchIf(
                Schema.is(WorktreeDiskSpaceError),
                (error) =>
                  new GitCommandError({
                    operation: "GitVcsDriver.createWorktree",
                    command: "git worktree add",
                    cwd: cwd,
                    detail: error.message,
                  }),
              ),
            );
    return admitWorktreeCreation;
  };
}
