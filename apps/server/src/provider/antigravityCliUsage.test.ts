import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  parseAntigravityCliUsage,
  probeAntigravityCliProfileUsage,
} from "./antigravityCliUsage.ts";

const output = (data: unknown, metadata = {}) =>
  JSON.stringify({
    status: "SUCCESS",
    conversation_id: "",
    num_turns: 0,
    command: { name: "usage", data },
    ...metadata,
  });

const groups = [
  {
    name: "Gemini Models",
    buckets: [
      {
        id: "gemini-5h",
        window: "5h",
        remaining_fraction: 0.75,
        reset_time: "2026-12-01T23:00:00Z",
      },
      {
        id: "gemini-weekly",
        window: "weekly",
        remaining_fraction: 0,
        reset_time: "1970-01-01T00:00:00Z",
      },
      { id: "gemini-disabled", window: "weekly", remaining_fraction: 1, disabled: true },
    ],
  },
  {
    name: "Claude and GPT models",
    buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1 }],
  },
];

describe("parseAntigravityCliUsage", () => {
  it("maps valid quota groups, including exhausted buckets and missing resets", () => {
    expect(parseAntigravityCliUsage(output({ groups }))).toEqual([
      {
        id: "gemini-5h",
        label: "Gemini · 5-hour",
        kind: "session",
        usedPercent: 25,
        windowDurationMins: 300,
        resetsAt: "2026-12-01T23:00:00.000Z",
      },
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        kind: "weekly",
        usedPercent: 100,
        windowDurationMins: 10080,
      },
      {
        id: "3p-weekly",
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      },
    ]);
  });

  it("does not treat a model turn, another command, or malformed output as quota", () => {
    for (const stdout of [
      output({ groups }, { num_turns: 1 }),
      output({ groups }, { conversation_id: "unexpected-conversation" }),
      output({ groups }, { command: { name: "credits", data: { groups } } }),
      output({ groups: null }),
      "Authentication required",
    ]) {
      expect(parseAntigravityCliUsage(stdout)).toBeUndefined();
    }
  });

  it("does not present missing or out-of-range fractions as available quota", () => {
    expect(
      parseAntigravityCliUsage(
        output({
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "missing", window: "5h" },
                { id: "invalid", window: "weekly", remaining_fraction: 1.2 },
              ],
            },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it.effect("probes an isolated sandbox copy of antigravity-oauth-token and cleans it up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "agy-profile-" });
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "agy-temp-" });
      const acpDir = path.join(profileDirectory, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), '{"token":{}}');

      let seenEnv: NodeJS.ProcessEnv | undefined;
      let tokenCopied = false;
      const windows = yield* probeAntigravityCliProfileUsage({
        executablePath: "/mock/agy",
        profileDirectory,
        tempRoot,
        baseEnv: {},
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.gen(function* () {
              seenEnv = input.env;
              const copiedPath = path.join(
                input.env?.USERPROFILE ?? "",
                ".gemini",
                "antigravity-cli",
                "antigravity-oauth-token",
              );
              tokenCopied = yield* fs.exists(copiedPath).pipe(Effect.orDie);
              return {
                stdout: output({ groups }),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              } satisfies ProcessRunner.ProcessRunOutput;
            }),
        }),
      );

      expect(tokenCopied).toBe(true);
      expect(seenEnv?.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
      expect(seenEnv?.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
      expect(windows?.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-weekly"]);
      expect(yield* fs.exists(seenEnv?.USERPROFILE ?? "")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
