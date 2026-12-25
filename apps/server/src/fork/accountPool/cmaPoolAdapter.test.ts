import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CmaMode, makeMode } from "../cma/cmaMode.ts";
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

it.effect(
  "blocks old clients before resolving account references or invoking CMA while disabled",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const mode = yield* makeMode(yield* fs.makeTempDirectoryScoped());
      const calls: string[] = [];
      const adapter = adapterWith(({ args }) =>
        Effect.sync(() => {
          calls.push(args.join(" "));
          return output("Runtime rotation proxy: disabled");
        }),
      ).pipe(Layer.provide(Layer.succeed(CmaMode, mode)));
      yield* Effect.gen(function* () {
        const cma = yield* Cma.CmaPoolAdapter;
        for (const op of [
          cma.pinAccount("1"),
          cma.unpinAccount(),
          cma.setRotationEnabled(true),
          cma.switchAccount("1"),
          cma.readRotationStatus().pipe(Effect.asVoid),
        ]) {
          expect(yield* Effect.flip(op)).toMatchObject({ reason: "disabled" });
        }
        expect(calls).toEqual([]);
        yield* TestClock.withLive(mode.commit(true));
        expect(yield* cma.readRotationStatus()).toEqual({ enabled: false });
        yield* TestClock.withLive(mode.commit(false));
        expect(yield* Effect.flip(cma.switchAccount("1"))).toMatchObject({ reason: "disabled" });
        expect(calls).toEqual(["rotation status"]);
      }).pipe(Effect.provide(adapter));
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("decodes the effective rotation setting", () =>
  Effect.gen(function* () {
    const cma = yield* Cma.CmaPoolAdapter;
    expect(yield* cma.readRotationStatus()).toEqual({ enabled: true });
  }).pipe(
    Effect.provide(
      adapterWith(() =>
        Effect.succeed(
          output("\x1b[32mRuntime rotation proxy: enabled\x1b[0m\nStored setting: disabled"),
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
