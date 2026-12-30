import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import * as AccountPool from "./AccountPoolService.ts";
import type { AccountPoolEntry } from "./accountPoolSelection.ts";

const codex = ProviderDriverKind.make("codex");
const account = (accountRef: string, resetsAt: number) =>
  ({
    kind: "cma",
    key: `cma:${accountRef}`,
    accountRef,
    windows: [{ usedPercent: 25, resetsAt }],
  }) satisfies AccountPoolEntry;

const success = {
  stdout: "",
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
} satisfies ProcessRunner.ProcessRunOutput;

const withPool = Effect.fn("AccountPoolTest.withPool")(function* <A, E>(
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  test: Effect.Effect<A, E, AccountPool.AccountPoolService>,
) {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-account-pool-" });
  return yield* test.pipe(
    Effect.provide(
      AccountPool.layer(stateDir).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(ProcessRunner.ProcessRunner, { run }),
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      ),
    ),
  );
});

it.layer(NodeServices.layer)("account pool service", (it) => {
  it.effect("coalesces four concurrent rate limits into one CMA switch", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const switches: string[] = [];
      const now = yield* Clock.currentTimeMillis;
      const current = account("1", now + 2_000);
      const backup = account("2", now + 1_000);
      yield* withPool(
        ({ args }) =>
          Effect.gen(function* () {
            if (args[0] === "switch") {
              switches.push(args.join(" "));
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(finish);
            }
            return success;
          }),
        Effect.gen(function* () {
          const pool = yield* AccountPool.AccountPoolService;
          const firstInput = {
            driverKind: codex,
            accounts: [current, backup],
            currentAccountKey: current.key,
            modelSlug: "requested",
          };
          const first = yield* Effect.forkChild(pool.tryFailover(firstInput));
          yield* Deferred.await(started);
          const followers = yield* Effect.forEach(
            ["requested", "alternate", "another"],
            (modelSlug) =>
              Effect.forkChild(pool.tryFailover({ ...firstInput, modelSlug }), {
                startImmediately: true,
              }),
          );
          yield* Deferred.succeed(finish, undefined);
          for (const fiber of [first, ...followers]) {
            expect(yield* Fiber.join(fiber)).toEqual({ action: "switched", account: backup });
          }
          expect(switches).toEqual(["switch 2"]);
          // Follower on "alternate" accepted backup and must have recorded current as failed for "alternate".
          expect(
            yield* pool.tryFailover({
              ...firstInput,
              currentAccountKey: backup.key,
              modelSlug: "alternate",
            }),
          ).toEqual({ action: "exhausted", wakeAt: now + 1_000 });
        }),
      );
    }),
  );

  it.effect(
    "does not reuse a concurrent switch to an account already failed for another model and records the follower failure",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const primary = account("1", now + 30_000);
        const backupB = account("2", now + 10_000);
        const backupC = account("3", now + 20_000);
        const startedX = yield* Deferred.make<void>();
        const releaseX = yield* Deferred.make<void>();
        let gateSwitch = false;
        yield* withPool(
          ({ args }) =>
            Effect.gen(function* () {
              if (gateSwitch && args[0] === "switch" && args[1] === "2") {
                gateSwitch = false;
                yield* Deferred.succeed(startedX, undefined);
                yield* Deferred.await(releaseX);
              }
              return success;
            }),
          Effect.gen(function* () {
            const pool = yield* AccountPool.AccountPoolService;
            const accounts = [primary, backupB, backupC];
            // First fail backupB on model Y so backupB is in Y's failed set.
            expect(
              yield* pool.tryFailover({
                driverKind: codex,
                accounts,
                modelSlug: "model-y",
                currentAccountKey: backupB.key,
              }),
            ).toEqual({ action: "switched", account: backupC });

            // Now concurrently fail primary on model-x (which picks backupB) and primary on model-y.
            gateSwitch = true;
            const xFiber = yield* Effect.forkChild(
              pool.tryFailover({
                driverKind: codex,
                accounts,
                modelSlug: "model-x",
                currentAccountKey: primary.key,
              }),
            );
            yield* Deferred.await(startedX);
            const yFiber = yield* Effect.forkChild(
              pool.tryFailover({
                driverKind: codex,
                accounts,
                modelSlug: "model-y",
                currentAccountKey: primary.key,
              }),
            );
            yield* Effect.yieldNow;
            yield* Deferred.succeed(releaseX, undefined);

            expect(yield* Fiber.join(xFiber)).toEqual({ action: "switched", account: backupB });
            // model-y must NOT reuse backupB (already failed on model-y); it must pick backupC.
            expect(yield* Fiber.join(yFiber)).toEqual({ action: "switched", account: backupC });
            // And primary must now be recorded as failed for model-y, so failing backupC exhausts model-y.
            expect(
              yield* pool.tryFailover({
                driverKind: codex,
                accounts,
                modelSlug: "model-y",
                currentAccountKey: backupC.key,
              }),
            ).toEqual({ action: "exhausted", wakeAt: now + 10_000 });
          }),
        );
      }),
  );

  it.effect("only blocks failed accounts and reopens the cycle at the pool wake time", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const primary = account("1", now + 30_000);
      const first = account("2", now + 10_000);
      const second = account("3", now + 20_000);
      const switches: string[] = [];
      yield* withPool(
        ({ args }) =>
          Effect.sync(() => {
            if (args[0] === "switch") switches.push(args.join(" "));
            return success;
          }),
        Effect.gen(function* () {
          const pool = yield* AccountPool.AccountPoolService;
          const input = {
            driverKind: codex,
            accounts: [primary, first, second],
            modelSlug: "requested",
          };
          const fail = (entry: AccountPoolEntry) =>
            pool.tryFailover({ ...input, currentAccountKey: entry.key });
          expect(yield* fail(primary)).toEqual({ action: "switched", account: first });
          expect(
            yield* pool.tryFailover({
              ...input,
              currentAccountKey: first.key,
              modelSlug: "other",
            }),
          ).toEqual({ action: "switched", account: second });
          expect(
            yield* pool.tryFailover({
              ...input,
              currentAccountKey: second.key,
              modelSlug: "other",
            }),
          ).toEqual({ action: "switched", account: primary });
          expect(yield* fail(first)).toEqual({ action: "switched", account: second });
          expect(yield* fail(second)).toEqual({ action: "exhausted", wakeAt: now + 10_000 });
          expect(yield* pool.computePoolWakeAt(input)).toBe(now + 10_000);
          expect(yield* fail(second)).toEqual({ action: "exhausted", wakeAt: now + 10_000 });
          expect(switches).toEqual(["switch 2", "switch 3", "switch 1", "switch 3"]);

          yield* TestClock.adjust(10_000);
          expect(yield* fail(primary)).toEqual({ action: "switched", account: second });
        }),
      );
    }),
  );

  it.effect("blames an account only for failures from before it was replaced", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const accounts = [
        account("1", now + 40_000),
        account("2", now + 20_000),
        account("3", now + 30_000),
      ] as const;
      const [a, b, c] = accounts;
      const switches: string[] = [];
      yield* withPool(
        ({ args }) =>
          Effect.sync(() => {
            if (args[0] === "switch") switches.push(args.join(" "));
            return success;
          }),
        Effect.gen(function* () {
          const pool = yield* AccountPool.AccountPoolService;
          const fail = (run: string, current: AccountPoolEntry, failedAt: number) =>
            pool.tryFailover({
              driverKind: codex,
              accounts,
              modelSlug: "requested",
              currentAccountKey: current.key,
              failureRunId: RunId.make(run),
              failedAt,
            });
          yield* TestClock.adjust(5_000);
          expect(yield* fail("first", a, now + 1_000)).toEqual({ action: "switched", account: b });
          // The second thread also failed on A, but B is current by the time it is handled.
          expect(yield* fail("second", b, now + 2_000)).toEqual({ action: "switched", account: b });
          expect(switches).toEqual(["switch 2"]);

          yield* TestClock.adjust(5_000);
          expect(yield* fail("third", b, now + 8_000)).toEqual({ action: "switched", account: c });
          expect(yield* fail("late", c, now + 3_000)).toEqual({ action: "switched", account: c });
          expect(switches).toEqual(["switch 2", "switch 3"]);
        }),
      );
    }),
  );

  it.effect("publishes early quota restoration and immediately clears the breaker", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = account("1", now + 2_000);
      const backup = account("2", now + 1_000);
      yield* withPool(
        () => Effect.succeed(success),
        Effect.gen(function* () {
          const pool = yield* AccountPool.AccountPoolService;
          const input = {
            driverKind: codex,
            accounts: [current, backup],
            currentAccountKey: current.key,
            modelSlug: "requested",
          };
          const pull = yield* Stream.toPull(pool.poolAvailabilityChanges);
          const change = yield* Effect.forkChild(pull, { startImmediately: true });
          expect(yield* pool.tryFailover(input)).toEqual({ action: "switched", account: backup });
          expect(yield* pool.tryFailover({ ...input, currentAccountKey: backup.key })).toEqual({
            action: "exhausted",
            wakeAt: now + 1_000,
          });
          yield* pool.notifyQuotaRestored(codex);
          expect(yield* Fiber.join(change)).toEqual([{ driverKind: codex }]);
          expect(yield* pool.tryFailover(input)).toEqual({ action: "switched", account: backup });
        }).pipe(Effect.scoped),
      );
    }),
  );

  it.effect("exposes an unresolved CLI pin and clears a CLI pin without saved preferences", () => {
    const commands: string[] = [];
    let failUnpin = true;
    const before = account("1", 2_000);
    const after = account("2", 1_000);
    return withPool(
      ({ args }) =>
        Effect.sync(() => {
          commands.push(args.join(" "));
          return failUnpin && args[0] === "unpin"
            ? { ...success, code: ChildProcessSpawner.ExitCode(1) }
            : success;
        }),
      Effect.gen(function* () {
        const pool = yield* AccountPool.AccountPoolService;
        const input = {
          driverKind: codex,
          accounts: [before, after],
          currentAccountKey: before.key,
          modelSlug: "requested",
        };
        const error = yield* Effect.flip(pool.tryFailover(input));
        expect(error.message).toContain("may still be pinned");
        expect(commands).toEqual(["switch 2", "unpin", "unpin"]);
        expect(yield* pool.getPoolState(input)).toMatchObject({ pinnedAccountKey: after.key });
        expect(yield* pool.tryFailover(input)).toEqual({ action: "pinned" });

        failUnpin = false;
        yield* pool.unpinAccount({ driverKind: codex, expectedAccountKey: after.key });
        const count = commands.length;
        yield* pool.unpinAccount({ driverKind: codex });
        expect(commands.slice(count)).toEqual(["unpin"]);
        expect(yield* pool.getPoolState(input)).not.toHaveProperty("pinnedAccountKey");
      }),
    );
  });

  it.effect("honors saved pins and exclusions across CMA and instance entries", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = account("1", now + 4_000);
      const backup = account("2", now + 1_000);
      const instance = {
        kind: "instance",
        key: "instance:backup",
        instanceId: ProviderInstanceId.make("backup"),
        modelSlugs: ["requested"],
        windows: [{ usedPercent: 50, resetsAt: now + 2_000 }],
      } satisfies AccountPoolEntry;
      const commands: string[] = [];
      yield* withPool(
        ({ args }) =>
          Effect.sync(() => {
            commands.push(args.join(" "));
            return args.join(" ") === "rotation status"
              ? { ...success, stdout: "Runtime rotation proxy: enabled" }
              : success;
          }),
        Effect.gen(function* () {
          const pool = yield* AccountPool.AccountPoolService;
          const input = {
            driverKind: codex,
            accounts: [current, backup, instance],
            currentAccountKey: current.key,
            modelSlug: "requested",
          };
          const pull = yield* Stream.toPull(pool.streamChanges);
          expect(yield* pull).toEqual([undefined]);
          yield* pool.pinAccount({ driverKind: codex, account: current });
          expect(yield* pull).toEqual([undefined]);
          yield* pool.unpinAccount({ driverKind: codex, expectedAccountKey: backup.key });
          expect(yield* pool.tryFailover(input)).toEqual({ action: "pinned" });
          expect(yield* pool.tryFailover(input)).toEqual({ action: "pinned" });
          yield* TestClock.withLive(
            pool.setAccountExcluded({ driverKind: codex, accountKey: backup.key, excluded: true }),
          );
          expect(yield* pull).toEqual([undefined]);
          expect(yield* pool.getPoolState(input)).toMatchObject({
            pinnedAccountKey: current.key,
            excludedAccountKeys: [backup.key],
            cmaRotationEnabled: true,
          });
          yield* TestClock.withLive(
            pool.unpinAccount({ driverKind: codex, expectedAccountKey: current.key }),
          );
          expect(yield* pull).toEqual([undefined]);
          expect(yield* pool.tryFailover(input)).toEqual({ action: "switched", account: instance });
          expect(yield* pull).toEqual([undefined]);
          expect(
            (yield* pool.getPoolState(input)).accounts.find(({ key }) => key === instance.key),
          ).toMatchObject({ current: true });
          expect(commands).toEqual(["switch 1", "rotation status", "unpin", "rotation status"]);
        }).pipe(Effect.scoped),
      );
    }),
  );

  it.effect("moves on from used up 5h accounts and returns when 5h resets unless pinned", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const commands: string[] = [];
      yield* withPool(
        ({ args }) =>
          Effect.sync(() => {
            commands.push(args.join(" "));
            return success;
          }),
        Effect.gen(function* () {
          const pool = yield* AccountPool.AccountPoolService;
          const weeklyBackup = {
            kind: "cma",
            key: "cma:2",
            accountRef: "2",
            windows: [{ kind: "weekly", usedPercent: 30, resetsAt: now + 86_400_000 }],
          } satisfies AccountPoolEntry;
          const sessionUsedUp = {
            kind: "cma",
            key: "cma:1",
            accountRef: "1",
            windows: [
              { kind: "session", usedPercent: 100, resetsAt: now + 60_000 },
              { kind: "weekly", usedPercent: 20, resetsAt: now + 86_400_000 },
            ],
          } satisfies AccountPoolEntry;
          const sessionRestored = {
            ...sessionUsedUp,
            windows: [
              { kind: "session", usedPercent: 10, resetsAt: now + 18_000_000 },
              { kind: "weekly", usedPercent: 20, resetsAt: now + 86_400_000 },
            ],
          } satisfies AccountPoolEntry;

          // 5h used up -> switch to weekly backup.
          expect(
            yield* pool.reconcileProactiveSwitch({
              driverKind: codex,
              accounts: [sessionUsedUp, weeklyBackup],
              currentAccountKey: sessionUsedUp.key,
              modelSlug: "requested",
            }),
          ).toEqual({ action: "switched", account: weeklyBackup, reason: "session_used_up" });

          // Once 5h recovers -> proactively fail back to the 5h account.
          expect(
            yield* pool.reconcileProactiveSwitch({
              driverKind: codex,
              accounts: [sessionRestored, weeklyBackup],
              currentAccountKey: weeklyBackup.key,
              modelSlug: "requested",
            }),
          ).toEqual({
            action: "switched",
            account: sessionRestored,
            reason: "session_restored",
          });

          // Manual pin disables proactive switching.
          yield* pool.pinAccount({ driverKind: codex, account: weeklyBackup });
          expect(
            yield* pool.reconcileProactiveSwitch({
              driverKind: codex,
              accounts: [sessionRestored, weeklyBackup],
              currentAccountKey: weeklyBackup.key,
              modelSlug: "requested",
            }),
          ).toEqual({ action: "keep" });

          expect(commands).toEqual(["switch 2", "unpin", "switch 1", "unpin", "switch 2"]);
        }),
      );
    }),
  );
});
