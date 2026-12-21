import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  antigravityCredentialFingerprint,
  makeAntigravityUsageProbe,
} from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const USER_HOME = "/t3-test-user-home";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      "instance-token",
    );
  }
  const windows = yield* HostProcess.isWindows;
  const executablePath = path.join(root, windows ? "agy.cmd" : "agy");
  yield* fs.writeFileString(
    executablePath,
    windows ? `@echo off\r\n${input.script}\r\n` : `#!/bin/sh\n${input.script}\n`,
  );
  if (!windows) yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  return yield* usage.probe;
});

describe("Antigravity usage limits", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect.each([
      { version: "1.6.1", payload: JSON.stringify(USAGE_OUTPUT) },
      {
        version: "1.5.21",
        payload: JSON.stringify(USAGE_OUTPUT)
          .replace('"weekly"', '"7d"')
          .replace('"window":"5h",', ""),
      },
    ])("reads both quota periods with recorded version $version", ({ version, payload }) =>
      Effect.gen(function* () {
        const windows = yield* HostProcess.isWindows;
        const limits = yield* probeWith({
          version,
          script: windows
            ? [
                'if not "%~1 %~2"=="usage --json" exit /b 9',
                'set /p token=<"%USERPROFILE%\\.gemini\\antigravity-cli\\antigravity-oauth-token"',
                'if not "%token%"=="instance-token" exit /b 8',
                `echo ${payload}`,
              ].join("\r\n")
            : [
                `[ "$1 $2" = "usage --json" ] || exit 9`,
                `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
                `printf '%s' ${shellQuote(payload)}`,
              ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini Models · Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reads the CLI's own sign-in from the user's home without a profile token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          signedIn: false,
          script: [
            `[ "$HOME" = ${USER_HOME} ] || { echo 'Error: Please sign in to view account usage.' >&2; exit 1; }`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const limits = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Gemini Models · 5-hour"],
          ["gemini-weekly", "Gemini Models · Weekly"],
          ["3p-5h", "Claude and GPT models · 5-hour"],
          ["3p-weekly", "Claude and GPT models · Weekly"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a failed read with stale version metadata",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "probeFailed" },
      },
      {
        name: "a known supported runtime rejecting usage",
        version: "1.6.1",
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );
    it.effect(
      "derives a stable credentialFingerprint from id_token_email for cross-environment deduplication",
      () =>
        Effect.gen(function* () {
          const first = yield* antigravityCredentialFingerprint(
            JSON.stringify({ id_token_email: "  User@Example.com " }),
          );
          const second = yield* antigravityCredentialFingerprint(
            JSON.stringify({ id_token_email: "user@example.com" }),
          );
          const other = yield* antigravityCredentialFingerprint(
            JSON.stringify({ id_token_email: "other@example.com" }),
          );
          expect(first).toBeDefined();
          expect(first).toBe(second);
          expect(first).not.toBe(other);
          expect(yield* antigravityCredentialFingerprint("not-json")).toBeUndefined();
          expect(yield* antigravityCredentialFingerprint(JSON.stringify({}))).toBeUndefined();
        }),
    );

    it.effect.each([
      {
        name: "the token file's account",
        token: JSON.stringify({ token: { access_token: "a" }, id_token_email: " person@x.com " }),
        expected: "person@x.com",
      },
      {
        name: "nothing for an API key",
        authMethod: "gemini-api-key" as const,
        token: JSON.stringify({ id_token_email: "person@x.com" }),
        expected: undefined,
      },
      { name: "nothing without a token file", token: undefined, expected: undefined },
      { name: "nothing for malformed JSON", token: "{", expected: undefined },
      {
        name: "nothing for an empty email",
        token: JSON.stringify({ id_token_email: "" }),
        expected: undefined,
      },
    ])("reports $name as the account email", ({ token, authMethod, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-email-" });
        if (token !== undefined) {
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
            token,
          );
        }
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: authMethod ?? "oauth-personal",
          environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
          executable: Effect.die("not spawned"),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );
  });
});
