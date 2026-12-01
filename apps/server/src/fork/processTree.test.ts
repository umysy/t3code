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
  killWindowsProcessTreeSync,
  parseWindowsChildPids,
  reapWindowsDirectChildren,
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

        const parentPid = cli.pid ?? 0;
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              reapWindowsDirectChildren(parentPid, killWindowsProcessTreeSync, resolve);
            }),
        );

        expect(killIfAlive(grandchildPid)).toBe(false);
      }),
  );
});
