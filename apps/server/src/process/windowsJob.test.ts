// oxlint-disable effecttsgo/node-builtin-import -- Windows Job Object integration test spawns real subprocesses.
import * as NodeChildProcess from "node:child_process";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { windowsKillJob } from "./windowsJob.ts";

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("windowsKillJob", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "terminates descendants on CloseHandle via KILL_ON_JOB_CLOSE and reports non-zero peak commit bytes",
    () =>
      Effect.gen(function* () {
        const parent = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            "const c=require('child_process').spawn(process.execPath,['-e','const b=Buffer.alloc(4*1024*1024,1);setInterval(()=>b[0],1e3)'],{stdio:'ignore'});process.stdout.write(String(c.pid));process.stdin.resume();",
          ],
          { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
        );
        const exitPromise = new Promise<void>((resolve) => {
          parent.once("exit", () => resolve());
        });
        const grandchildPid = yield* Effect.promise(
          () =>
            new Promise<number>((resolve) => {
              parent.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
            }),
        );

        expect(parent.pid).toBeDefined();
        expect(grandchildPid).toBeGreaterThan(1);

        const job = windowsKillJob(parent.pid!);
        expect(job).toBeDefined();

        yield* Effect.gen(function* () {
          const metrics = job!.metrics();
          expect(metrics).toBeDefined();
          expect(metrics!.peakJobCommitBytes).toBeGreaterThan(0);
          expect(metrics!.totalProcesses).toBeGreaterThanOrEqual(2);

          // Close ONLY the handle without TerminateJobObject to prove KILL_ON_JOB_CLOSE works.
          job!.release();
          yield* Effect.promise(() => exitPromise);
          expect(isPidAlive(grandchildPid)).toBe(false);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              job?.stop();
              if (isPidAlive(grandchildPid)) {
                try {
                  process.kill(grandchildPid, "SIGKILL");
                } catch {}
              }
            }),
          ),
        );
      }),
  );
});
