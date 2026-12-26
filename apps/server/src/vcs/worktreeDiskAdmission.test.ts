import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { checkoutBytes, makeWorktreeDiskAdmissionGate } from "./worktreeDiskAdmission.ts";

const MIB = 1024 ** 2;

const makeGate = (disk: { readonly freeMib: number; readonly databaseMib: number }) =>
  makeWorktreeDiskAdmissionGate({
    volume: async () => ({
      device: 1,
      path: "C:\\",
      availableBytes: disk.freeMib * MIB,
      blockBytes: 4096,
    }),
    databaseBytes: async () => disk.databaseMib * MIB,
  });

const checkoutOf = (mib: number) => ({
  targetPath: "C:\\worktrees\\repo",
  databasePath: "C:\\state\\statev2.sqlite",
  bytes: () => Effect.succeed(mib * MIB),
});

describe("worktreeDiskAdmission", () => {
  it("counts whole disk blocks and skips submodules", () => {
    expect(checkoutBytes("1\n4096\n-\n0\n5000\n", 4096)).toBe(4 * 4096);
  });

  it.effect("keeps room for the database, not a fixed amount", () =>
    Effect.gen(function* () {
      const small = makeGate({ freeMib: 700, databaseMib: 50 });
      expect(yield* small.withAdmission(checkoutOf(600), Effect.succeed("made"))).toBe("made");

      const large = makeGate({ freeMib: 4500, databaseMib: 4000 });
      const error = yield* Effect.flip(large.withAdmission(checkoutOf(600), Effect.void));
      expect(error.message).toContain("Storage Cleanup");
    }),
  );

  it.effect("counts a checkout that is still being written", () =>
    Effect.gen(function* () {
      const gate = makeGate({ freeMib: 1000, databaseMib: 100 });
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        gate.withAdmission(
          checkoutOf(500),
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        ),
      );
      yield* Deferred.await(started);
      const second = gate.withAdmission(checkoutOf(500), Effect.succeed("made"));
      expect((yield* Effect.flip(second)).availableBytes).toBe(500 * MIB);

      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(first);
      expect(yield* second).toBe("made");
    }),
  );
});
