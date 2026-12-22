// oxlint-disable effecttsgo/node-builtin-import -- fs.statfs provides native O(1) volume free-space inspection without recursive directory walks.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const DEFAULT_WORKTREE_MIN_FREE_BYTES = 4 * GIB;
const DEFAULT_WORKTREE_RESERVATION_BYTES = 512 * MIB;

export class WorktreeDiskSpaceError extends Schema.TaggedError<WorktreeDiskSpaceError>()(
  "WorktreeDiskSpaceError",
  {
    targetPath: Schema.String,
    volumePath: Schema.String,
    availableBytes: Schema.Number,
    reservedBytes: Schema.Number,
    requiredFreeBytes: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface DiskSpaceProbeResult {
  readonly volumeKey: string;
  readonly volumePath: string;
  readonly availableBytes: number;
}

export type DiskSpaceProbe = (targetPath: string) => Promise<DiskSpaceProbeResult | undefined>;

export interface WorktreeDiskAdmissionOptions {
  readonly minFreeBytes?: number | undefined;
  readonly reservationBytes?: number | undefined;
  readonly probe?: DiskSpaceProbe | undefined;
}

const formatGiB = (bytes: number) => (Math.max(0, bytes) / GIB).toFixed(2);

const parseEnvMiB = (name: string, fallbackBytes: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallbackBytes;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallbackBytes;
  return Math.floor(parsed * MIB);
};

/**
 * Resolves the nearest existing ancestor of `targetPath` and reads its volume's available space
 * via native `fs.statfs` (O(1), < 50 ms). Returns `undefined` when volume stats are unavailable.
 */
export const probeVolumeAvailableSpace: DiskSpaceProbe = async (targetPath) => {
  let current = NodePath.resolve(targetPath);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const stats = await NodeFSP.statfs(current);
      const blockSize = Number(stats.bsize);
      const availableBlocks = Number(stats.bavail);
      if (!Number.isFinite(blockSize) || !Number.isFinite(availableBlocks)) {
        return undefined;
      }
      const root = NodePath.parse(current).root || current;
      // oxlint-disable-next-line t3code/no-global-process-runtime -- The Promise-based probe runs outside the Effect runtime.
      const volumeKey = process.platform === "win32" ? root.toLowerCase() : root;
      return {
        volumeKey,
        volumePath: root,
        availableBytes: Math.max(0, blockSize * availableBlocks),
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return undefined;
      }
      const parent = NodePath.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
  return undefined;
};

/**
 * Tracks in-flight worktree creation reservations per volume so concurrent creations near the
 * free-space floor cannot oversell the disk.
 */
export function makeWorktreeDiskAdmissionGate(defaults?: WorktreeDiskAdmissionOptions) {
  const reservedByVolume = new Map<string, number>();

  const releaseReservation = (volumeKey: string, bytes: number) => {
    if (bytes <= 0) return;
    const current = reservedByVolume.get(volumeKey) ?? 0;
    const next = current - bytes;
    if (next <= 0) reservedByVolume.delete(volumeKey);
    else reservedByVolume.set(volumeKey, next);
  };

  const withAdmission = <A, E, R>(
    targetPath: string,
    effect: Effect.Effect<A, E, R>,
    options?: WorktreeDiskAdmissionOptions,
  ): Effect.Effect<A, E | WorktreeDiskSpaceError, R> => {
    const minFreeBytes =
      options?.minFreeBytes ??
      defaults?.minFreeBytes ??
      parseEnvMiB("T3CODE_WORKTREE_MIN_FREE_MIB", DEFAULT_WORKTREE_MIN_FREE_BYTES);
    const reservationBytes =
      options?.reservationBytes ??
      defaults?.reservationBytes ??
      parseEnvMiB("T3CODE_WORKTREE_RESERVATION_MIB", DEFAULT_WORKTREE_RESERVATION_BYTES);
    const probe = options?.probe ?? defaults?.probe ?? probeVolumeAvailableSpace;

    if (minFreeBytes <= 0 && reservationBytes <= 0) {
      return effect;
    }

    return Effect.acquireUseRelease(
      Effect.gen(function* () {
        const probed = yield* Effect.tryPromise({
          try: () => probe(targetPath),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined));

        if (probed === undefined) {
          return undefined;
        }

        const alreadyReserved = reservedByVolume.get(probed.volumeKey) ?? 0;
        const effectiveAvailable = probed.availableBytes - alreadyReserved;
        const requiredBytes = minFreeBytes + reservationBytes;
        if (effectiveAvailable < requiredBytes) {
          return yield* new WorktreeDiskSpaceError({
            targetPath,
            volumePath: probed.volumePath,
            availableBytes: probed.availableBytes,
            reservedBytes: alreadyReserved,
            requiredFreeBytes: minFreeBytes,
            detail:
              `Not enough free disk space on "${probed.volumePath}" to create a worktree ` +
              `(${formatGiB(effectiveAvailable)} GiB available` +
              `${alreadyReserved > 0 ? ` after ${formatGiB(alreadyReserved)} GiB reserved by concurrent creations` : ""}; ` +
              `requires at least ${formatGiB(requiredBytes)} GiB including the ${formatGiB(minFreeBytes)} GiB safety floor). ` +
              `Free disk space or run Storage Cleanup (Settings → Maintenance → Cleanup) and try again.`,
          });
        }

        if (reservationBytes > 0) {
          reservedByVolume.set(probed.volumeKey, alreadyReserved + reservationBytes);
        }
        return { volumeKey: probed.volumeKey, bytes: reservationBytes };
      }),
      () => effect,
      (reservation) =>
        Effect.sync(() => {
          if (reservation !== undefined) {
            releaseReservation(reservation.volumeKey, reservation.bytes);
          }
        }),
    );
  };

  return {
    withAdmission,
    reservedBytesForVolume: (volumeKey: string) => reservedByVolume.get(volumeKey) ?? 0,
  };
}

export const defaultWorktreeDiskAdmissionGate = makeWorktreeDiskAdmissionGate();
