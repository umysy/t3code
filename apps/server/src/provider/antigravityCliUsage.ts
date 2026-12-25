import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";

const QuotaBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});

const UsageResponse = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  num_turns: Schema.Literal(0),
  conversation_id: Schema.Literal(""),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          buckets: Schema.optional(Schema.Array(QuotaBucket)),
        }),
      ),
    }),
  }),
});

const decodeUsageResponse = Schema.decodeUnknownOption(Schema.fromJsonString(UsageResponse));

const quotaFamily = (id: string, group: string) =>
  id.startsWith("gemini-argon-") || id.startsWith("gemini-carbon-")
    ? group
    : id.startsWith("gemini-")
      ? "Gemini"
      : id.startsWith("3p-")
        ? "Claude & GPT (shared)"
        : group;

export function parseAntigravityCliUsage(
  stdout: string,
): ReadonlyArray<ServerProviderUsageWindow> | undefined {
  const decoded = decodeUsageResponse(stdout.trim());
  if (Option.isNone(decoded)) return undefined;

  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const group of decoded.value.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const id = bucket.id.trim();
      const remaining = bucket.remaining_fraction;
      if (!id || bucket.disabled || remaining === undefined || !(remaining >= 0 && remaining <= 1))
        continue;

      const family = quotaFamily(id, group.name.trim() || id);
      const kind =
        bucket.window === "5h" ? "session" : bucket.window === "weekly" ? "weekly" : "other";
      const label =
        kind === "session"
          ? "5-hour"
          : kind === "weekly"
            ? "Weekly"
            : bucket.name?.trim() || "Quota";
      const reset = Date.parse(bucket.reset_time ?? "");
      windows.set(id, {
        id,
        label: `${family} · ${label}`,
        kind,
        usedPercent: (1 - remaining) * 100,
        ...(kind === "session" ? { windowDurationMins: 300 } : {}),
        ...(kind === "weekly" ? { windowDurationMins: 10080 } : {}),
        // Full buckets can report the Unix epoch instead of a reset.
        ...(Number.isFinite(reset) && reset > 0
          ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset)) }
          : {}),
      });
    }
  }
  return [...windows.values()];
}

const CLI_PROFILE_FILES = ["antigravity-oauth-token", "settings.json", "installation_id"] as const;

// Serialize agy CLI quota probes across instances so PyInstaller never unpacks 1 GB concurrently.
const cliUsageProbeLock = Semaphore.makeUnsafe(1);

/**
 * Runs `agy -p /usage --output-format json` in an ephemeral sandbox populated with one
 * T3 Antigravity instance's isolated `antigravity-oauth-token` (mapped from `antigravity-acp`
 * into `.gemini/antigravity-cli`, which standalone `agy -p /usage` reads).
 */
export const probeAntigravityCliProfileUsage = Effect.fn("probeAntigravityCliProfileUsage")(
  function* (input: {
    readonly executablePath: string;
    readonly profileDirectory: string;
    readonly tempRoot?: string | undefined;
    readonly baseEnv: NodeJS.ProcessEnv;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const processRunner = yield* ProcessRunner.ProcessRunner;

    const acpDir = path.join(input.profileDirectory, "antigravity-acp");
    const tokenSource = path.join(acpDir, "antigravity-oauth-token");
    if (!(yield* fs.exists(tokenSource))) return undefined;

    return yield* cliUsageProbeLock.withPermits(1)(
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          if (input.tempRoot) {
            yield* fs.makeDirectory(input.tempRoot, { recursive: true });
          }
          return yield* fs.makeTempDirectory({
            ...(input.tempRoot ? { directory: input.tempRoot } : {}),
            prefix: "agy-usage-",
          });
        }),
        (sandbox) =>
          Effect.gen(function* () {
            const sandboxHome = path.join(sandbox, "home");
            const geminiDir = path.join(sandboxHome, ".gemini");
            const cliDir = path.join(geminiDir, "antigravity-cli");
            const sandboxTmp = path.join(sandbox, "tmp");
            yield* fs.makeDirectory(cliDir, { recursive: true });
            yield* fs.makeDirectory(sandboxTmp, { recursive: true });

            for (const fileName of CLI_PROFILE_FILES) {
              const source = path.join(acpDir, fileName);
              if (yield* fs.exists(source)) {
                yield* fs.copyFile(source, path.join(cliDir, fileName));
              }
            }

            const result = yield* processRunner.run({
              command: input.executablePath,
              args: ["-p", "/usage", "--output-format", "json"],
              env: {
                ...input.baseEnv,
                USERPROFILE: sandboxHome,
                HOME: sandboxHome,
                GEMINI_HOME: geminiDir,
                SSH_CONNECTION: input.baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
                AGY_ACP_FORCE_FILE_STORAGE: "1",
                AGY_CLI_DISABLE_AUTO_UPDATE: "1",
                ...(platform === "win32"
                  ? { TEMP: sandboxTmp, TMP: sandboxTmp }
                  : { TMPDIR: sandboxTmp }),
              },
              timeout: "25 seconds",
            });
            if (result.timedOut || result.code !== 0) return undefined;
            return parseAntigravityCliUsage(result.stdout);
          }),
        (sandbox) => fs.remove(sandbox, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  },
);
