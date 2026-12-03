import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import * as Cma from "./cmaPoolAdapter.ts";

const output = (stdout: string, code = 0, stderr = "") =>
  ({
    stdout,
    stderr,
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  }) satisfies ProcessRunner.ProcessRunOutput;

const adapterWith = (run: ProcessRunner.ProcessRunner["Service"]["run"]) =>
  Cma.layer.pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(HostProcess.Platform, "linux"),
      ),
    ),
  );

it.effect("decodes the effective rotation setting and the 1-based best account", () =>
  Effect.gen(function* () {
    const cma = yield* Cma.CmaPoolAdapter;
    expect(yield* cma.readRotationStatus()).toEqual({ enabled: true });
    expect(yield* cma.selectBestAccount()).toEqual({ accountIndex: 2, reason: "quota available" });
  }).pipe(
    Effect.provide(
      adapterWith(({ args }) =>
        Effect.succeed(
          args.join(" ") === "rotation status"
            ? output("\x1b[32mRuntime rotation proxy: enabled\x1b[0m\nStored setting: disabled")
            : output("wrapper notice", 0, '{"accountIndex":2,"reason":"quota available"}'),
        ),
      ),
    ),
  ),
);

it.effect("reports missing CLI, nonzero exit, malformed output, and invalid account refs", () =>
  Effect.gen(function* () {
    const cma = yield* Cma.CmaPoolAdapter;
    expect(yield* Effect.flip(cma.readRotationStatus())).toMatchObject({
      _tag: "CmaPoolError",
      operation: "rotation",
      reason: "notInstalled",
    });
    expect(yield* Effect.flip(cma.setRotationEnabled(false))).toMatchObject({
      reason: "commandFailed",
    });
    expect(yield* Effect.flip(cma.selectBestAccount())).toMatchObject({ reason: "invalidOutput" });
    expect(yield* Effect.flip(cma.pinAccount("1&other"))).toMatchObject({ reason: "invalidRef" });
  }).pipe(
    Effect.provide(
      adapterWith(({ command, args }) => {
        if (args.join(" ") === "rotation status") {
          return Effect.fail(
            new ProcessRunner.ProcessSpawnError({
              command,
              argumentCount: args.length,
              cause: { code: "ENOENT" },
            }),
          );
        }
        return Effect.succeed(
          args.join(" ") === "rotation disable" ? output("", 1) : output('{"accountIndex":0}'),
        );
      }),
    ),
  ),
);
