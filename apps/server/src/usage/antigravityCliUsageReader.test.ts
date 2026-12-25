import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as AntigravityCliUsageReader from "./antigravityCliUsageReader.ts";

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

const makeLayer = (run: ProcessRunner.ProcessRunner["Service"]["run"]) =>
  AntigravityCliUsageReader.layer.pipe(
    Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, { run })),
  );

describe("AntigravityCliUsageReader", () => {
  it.effect("reads quota windows from agy -p /usage --output-format json", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
      const reading = yield* Effect.flatMap(
        AntigravityCliUsageReader.AntigravityCliUsageReader,
        (reader) => reader.read,
      ).pipe(
        Effect.provide(
          makeLayer((input) => {
            seen.push({ command: input.command, args: input.args });
            return Effect.succeed(
              output(
                JSON.stringify({
                  status: "SUCCESS",
                  conversation_id: "",
                  num_turns: 0,
                  command: {
                    name: "usage",
                    data: {
                      groups: [
                        {
                          name: "Gemini Models",
                          buckets: [
                            {
                              id: "gemini-5h",
                              window: "5h",
                              remaining_fraction: 0.6,
                              reset_time: "2026-12-01T23:00:00Z",
                            },
                          ],
                        },
                      ],
                    },
                  },
                }),
              ),
            );
          }),
        ),
      );
      expect(seen).toEqual([{ command: "agy", args: ["-p", "/usage", "--output-format", "json"] }]);
      expect(reading.windows).toEqual([
        {
          id: "gemini-5h",
          label: "Gemini · 5-hour",
          kind: "session",
          usedPercent: 40,
          windowDurationMins: 300,
          resetsAt: "2026-12-01T23:00:00.000Z",
        },
      ]);
    }),
  );

  it.effect("maps ENOENT spawn errors to notInstalled and non-zero exits to commandFailed", () =>
    Effect.gen(function* () {
      const notInstalled = yield* Effect.flatMap(
        AntigravityCliUsageReader.AntigravityCliUsageReader,
        (reader) => reader.read,
      ).pipe(
        Effect.flip,
        Effect.provide(
          makeLayer(() =>
            Effect.fail(
              new ProcessRunner.ProcessSpawnError({
                command: "agy",
                argumentCount: 4,
                cause: { code: "ENOENT" },
              }),
            ),
          ),
        ),
      );
      expect(notInstalled.kind).toBe("notInstalled");

      const failed = yield* Effect.flatMap(
        AntigravityCliUsageReader.AntigravityCliUsageReader,
        (reader) => reader.read,
      ).pipe(
        Effect.flip,
        Effect.provide(makeLayer(() => Effect.succeed(output("", 1, "not logged in")))),
      );
      expect(failed.kind).toBe("commandFailed");
    }),
  );
});
