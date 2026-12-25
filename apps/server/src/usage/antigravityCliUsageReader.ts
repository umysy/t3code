import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { parseAntigravityCliUsage } from "../provider/antigravityCliUsage.ts";

export interface AntigravityCliUsageReading {
  readonly checkedAt: string;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
}

export type AntigravityCliProbeFailureKind =
  | "notInstalled"
  | "commandFailed"
  | "timedOut"
  | "invalidJson";

export class AntigravityCliProbeFailure extends Schema.TaggedError<AntigravityCliProbeFailure>()(
  "AntigravityCliProbeFailure",
  {
    kind: Schema.Literals(["notInstalled", "commandFailed", "timedOut", "invalidJson"]),
  },
) {
  override get message(): string {
    switch (this.kind) {
      case "notInstalled":
        return "agy CLI is not installed.";
      case "timedOut":
        return "agy /usage timed out.";
      case "invalidJson":
        return "agy /usage returned invalid JSON.";
      case "commandFailed":
        return "agy /usage failed.";
    }
  }
}

export class AntigravityCliUsageReader extends Context.Service<
  AntigravityCliUsageReader,
  {
    readonly read: Effect.Effect<AntigravityCliUsageReading, AntigravityCliProbeFailure>;
  }
>()("t3/usage/antigravityCliUsageReader") {}

const failureKind = (error: ProcessRunner.ProcessRunError): AntigravityCliProbeFailureKind => {
  if (error._tag === "ProcessTimeoutError") return "timedOut";
  if (error._tag === "ProcessSpawnError") {
    const cause = error.cause as { readonly code?: unknown };
    if (cause?.code === "ENOENT") return "notInstalled";
  }
  return "commandFailed";
};

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;

  const read = Effect.fn("AntigravityCliUsageReader.read")(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const result = yield* processRunner
      .run({
        command: "agy",
        args: ["-p", "/usage", "--output-format", "json"],
        timeout: "15 seconds",
      })
      .pipe(
        Effect.mapError((error) => new AntigravityCliProbeFailure({ kind: failureKind(error) })),
      );
    if (result.timedOut) {
      return yield* new AntigravityCliProbeFailure({ kind: "timedOut" });
    }
    if (result.code !== 0) {
      return yield* new AntigravityCliProbeFailure({ kind: "commandFailed" });
    }
    const windows = parseAntigravityCliUsage(result.stdout);
    if (windows === undefined) {
      return yield* new AntigravityCliProbeFailure({ kind: "invalidJson" });
    }
    return { checkedAt, windows } satisfies AntigravityCliUsageReading;
  });

  return { read: read() } satisfies AntigravityCliUsageReader["Service"];
});

export const layer = Layer.effect(AntigravityCliUsageReader, make);
