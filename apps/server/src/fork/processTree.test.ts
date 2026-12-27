// oxlint-disable effecttsgo/node-builtin-import -- the test needs a process that the spawn worker does not own.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as SpawnWorker from "../process/SpawnWorker.ts";
import {
  WindowsSpawnTree,
  assignWindowsProcessToJob,
  closeWindowsJobBroker,
  killWindowsProcessTreeSync,
  parseWindowsChildPids,
  reapWindowsDirectChildren,
  systemTime,
  terminateWindowsJob,
} from "./processTree.ts";

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killIfAlive = (pid: number): boolean => {
  const survived = isPidAlive(pid);
  if (survived) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  return survived;
};

describe("fork Windows process tree cleanup", () => {
  it("retains an unassigned tree until the fallback actually succeeds", () => {
    const scanned: number[] = [];
    const make = () => new WindowsSpawnTree(({ pid }) => scanned.push(pid));
    const tree = make();
    expect(tree.stop()).toBe(false);
    expect(tree.needsFallback).toBe(true);
    tree.fallbackFinished(false);
    tree.exited(10, () => {});
    tree.exited(10, () => {});
    expect(scanned).toEqual([10]);

    for (const killed of [true, false]) {
      const pending = make();
      expect(pending.stop()).toBe(false);
      pending.exited(killed ? 20 : 30, () => {});
      pending.fallbackFinished(killed);
    }
    expect(scanned).toEqual([10, 30]);
  });

  it("parses valid descendant PIDs while excluding parent and self", () => {
    expect(
      parseWindowsChildPids(
        `\n 1234 \r\n 5678 \n 1234 \n 1 \n 0 \n not-a-pid \n 9999 \n ${process.pid}\n`,
        9999,
      ),
    ).toEqual([1234, 5678]);
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "reaps a detached grandchild when its Windows SpawnWorker.layer pool closes",
    () =>
      Effect.gen(function* () {
        const poolScope = yield* Scope.make();
        const layer = SpawnWorker.layer.pipe(Layer.provide(NodeServices.layer));
        const services = yield* Layer.buildWithScope(layer, poolScope);
        const spawner = services.mapUnsafe.get(
          ChildProcessSpawner.ChildProcessSpawner.key,
        ) as ChildProcessSpawner.ChildProcessSpawner["Service"];

        const childScope = yield* Scope.make();
        const child = yield* spawner
          .spawn(
            ChildProcess.make(
              process.execPath,
              [
                "-e",
                "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});process.stdout.write(String(c.pid));process.stdin.resume()",
              ],
              { stdout: "pipe", stderr: "pipe" },
            ),
          )
          .pipe(Scope.provide(childScope));

        const grandchildPid = Number(
          yield* child.stdout.pipe(Stream.decodeText(), Stream.take(1), Stream.mkString),
        );
        expect(grandchildPid).toBeGreaterThan(1);
        expect(isPidAlive(grandchildPid)).toBe(true);

        // Closing the pool scope without explicitly killing the child first simulates server shutdown.
        yield* Scope.close(poolScope, Exit.void);
        yield* Scope.close(childScope, Exit.void);

        expect(killIfAlive(grandchildPid)).toBe(false);
      }),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "reaps a detached grandchild after its Windows parent exits on its own",
    () =>
      Effect.gen(function* () {
        const startedAt = systemTime();
        const cli = SpawnWorker.spawnPiped(
          process.execPath,
          [
            "-e",
            "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});process.stdout.write(String(c.pid),()=>process.exit(0));",
          ],
          {},
        );
        const pidPromise = new Promise<number>((resolve) => {
          cli.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
        });
        const exitPromise = new Promise<void>((resolve) => {
          cli.once("exit", () => resolve());
        });

        const grandchildPid = yield* Effect.promise(() => pidPromise);
        yield* Effect.promise(() => exitPromise);
        expect(grandchildPid).toBeGreaterThan(1);

        const parent = { pid: cli.pid ?? 0, startedAt, endedAt: systemTime() };
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              reapWindowsDirectChildren(parent, killWindowsProcessTreeSync, resolve);
            }),
        );

        expect(killIfAlive(grandchildPid)).toBe(false);
      }),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "spares a process whose Windows parent had the same process id at another time",
    () =>
      Effect.promise(async () => {
        const startedAt = systemTime();
        const orphan = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1e3)"], {
          stdio: "ignore",
        });
        try {
          const endedAt = await new Promise<number>((resolve) => {
            orphan.once("spawn", () => resolve(systemTime()));
          });
          const reap = (from: number, to: number) =>
            new Promise<ReadonlyArray<number>>((resolve) => {
              const reaped: Array<number> = [];
              reapWindowsDirectChildren(
                { pid: process.pid, startedAt: from, endedAt: to },
                (child) => void reaped.push(child),
                () => resolve(reaped),
              );
            });
          const [before, during, after] = await Promise.all([
            reap(0, startedAt - 1_000),
            reap(startedAt - 1_000, endedAt + 1_000),
            reap(endedAt + 1_000, endedAt + 2_000),
          ]);
          expect(before).not.toContain(orphan.pid);
          expect(during).toContain(orphan.pid);
          expect(after).not.toContain(orphan.pid);
        } finally {
          orphan.kill();
        }
      }),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "terminates a detached great-grandchild via Windows Job Object after intermediate parents exit",
    () =>
      Effect.gen(function* () {
        const jobId = "test-job-grandchild";
        // Spawn root paused on stdin so the test assigns it to the Job Object before it forks.
        const root = SpawnWorker.spawnPiped(
          process.execPath,
          [
            "-e",
            "process.stdin.once('data',()=>{const cp=require('child_process');const mid=cp.spawn(process.execPath,['-e',\"const g=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});process.stdout.write(String(g.pid),()=>process.exit(0));\"],{stdio:['ignore','pipe','ignore']});mid.stdout.once('data',(d)=>{process.stdout.write(String(d).trim());});});process.stdin.resume();",
          ],
          {},
        );
        const rootPid = yield* Effect.promise(
          () =>
            new Promise<number>((resolve) => {
              if (root.pid) resolve(root.pid);
              else root.once("spawn", () => resolve(root.pid ?? 0));
            }),
        );
        expect(rootPid).toBeGreaterThan(1);
        const assigned = yield* Effect.promise(
          () =>
            new Promise<boolean>((resolve) => {
              assignWindowsProcessToJob(jobId, rootPid, resolve);
            }),
        );
        expect(assigned).toBe(true);
        root.stdin.write("go\n");
        const grandchildPid = yield* Effect.promise(
          () =>
            new Promise<number>((resolve) => {
              root.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
            }),
        );
        expect(grandchildPid).toBeGreaterThan(1);
        expect(isPidAlive(grandchildPid)).toBe(true);

        // Terminate the job and verify both root and surviving grandchild are reaped.
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              terminateWindowsJob(jobId, resolve);
            }),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (root.exitCode !== null || root.signalCode !== null) resolve();
              else root.once("exit", () => resolve());
            }),
        );
        closeWindowsJobBroker();
        expect(killIfAlive(grandchildPid)).toBe(false);
      }),
  );
});
