import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  makeWorktreeDiskAdmissionGate,
  probeVolumeAvailableSpace,
} from "./worktreeDiskAdmission.ts";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

describe("worktreeDiskAdmission", () => {
  it.live("probes the nearest existing ancestor via native fs.statfs", () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        probeVolumeAvailableSpace(`${process.cwd()}/does-not-exist-yet/nested-worktree`),
      );
      expect(result).toBeDefined();
      expect(result!.availableBytes).toBeGreaterThan(0);
    }),
  );

  it.effect("rejects creation when volume free space is below the safety floor", () =>
    Effect.gen(function* () {
      const gate = makeWorktreeDiskAdmissionGate({
        minFreeBytes: 4 * GIB,
        reservationBytes: 512 * MIB,
        probe: async () => ({
          volumeKey: "c:\\",
          volumePath: "C:\\",
          availableBytes: 3 * GIB,
        }),
      });
      let ran = false;
      const error = yield* Effect.flip(
        gate.withAdmission(
          "C:\\worktrees\\repo-a",
          Effect.sync(() => {
            ran = true;
          }),
        ),
      );
      expect(ran).toBe(false);
      expect(error._tag).toBe("WorktreeDiskSpaceError");
      expect(error.message).toContain("serverRunStorageCleanup");
      expect(gate.reservedBytesForVolume("c:\\")).toBe(0);
    }),
  );

  it.effect(
    "prevents concurrent oversell near the free-space floor and releases slots after completion",
    () =>
      Effect.gen(function* () {
        const gate = makeWorktreeDiskAdmissionGate({
          minFreeBytes: 4 * GIB,
          reservationBytes: 1 * GIB,
          probe: async () => ({
            volumeKey: "c:\\",
            volumePath: "C:\\",
            // 5.2 GiB free: enough for 1 concurrent reservation (4 + 1 = 5 GiB), not 2 (4 + 2 = 6 GiB).
            availableBytes: Math.floor(5.2 * GIB),
          }),
        });
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        const first = yield* Effect.forkChild(
          gate.withAdmission(
            "C:\\worktrees\\repo-1",
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ),
        );
        yield* Deferred.await(entered);
        expect(gate.reservedBytesForVolume("c:\\")).toBe(1 * GIB);

        // Second concurrent creation must be rejected while the first holds its reservation.
        const secondError = yield* Effect.flip(
          gate.withAdmission("C:\\worktrees\\repo-2", Effect.succeed("ok")),
        );
        expect(secondError._tag).toBe("WorktreeDiskSpaceError");
        expect(secondError.reservedBytes).toBe(1 * GIB);

        // Once the first finishes, its reservation is released and a subsequent creation succeeds.
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        expect(gate.reservedBytesForVolume("c:\\")).toBe(0);

        const third = yield* gate.withAdmission(
          "C:\\worktrees\\repo-3",
          Effect.succeed("admitted"),
        );
        expect(third).toBe("admitted");
      }),
  );

  it.effect("fails open when volume stats cannot be read", () =>
    Effect.gen(function* () {
      const gate = makeWorktreeDiskAdmissionGate({
        minFreeBytes: 4 * GIB,
        reservationBytes: 512 * MIB,
        probe: async () => undefined,
      });
      const result = yield* gate.withAdmission("C:\\worktrees\\repo-a", Effect.succeed("ok"));
      expect(result).toBe("ok");
    }),
  );
});
