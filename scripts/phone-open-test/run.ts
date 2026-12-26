#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect, effecttsgo/process-env-in-effect -- temporary test on a CI runner.
/** Opens conversations in the app before and after a change, and checks that the email choice is kept. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { toHome, waitForRow, type CaseContext } from "../metrics/mobile/cases.ts";
import { APP_ID, DeviceError } from "../mobile-behavior/device.ts";
import { reachableHost, startSession, type Session } from "../mobile-behavior/session.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const CHANGED = [
  "apps/mobile/src/features/threads/ThreadFeed.tsx",
  "apps/mobile/src/fork/usage/UsageAccountMatrixSection.tsx",
  "apps/mobile/src/persistence/mobile-preferences.ts",
];
const { values } = NodeUtil.parseArgs({
  options: { order: { type: "string" }, out: { type: "string" }, part: { type: "string" } },
});
const OUT = NodePath.resolve(values.out ?? "phone-open");
const ORDER = (values.order ?? "old,new").split(",") as Array<"old" | "new">;
/** Long after the slowest known correction (one second), so a late move is still seen. */
const WATCH_MS = 3_000;

const shell = (command: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, [...args], { cwd: REPO_ROOT, encoding: "utf8" });

interface Sample {
  readonly at: number;
  readonly ready: boolean;
  readonly scroll?: number;
  readonly viewport?: number;
  readonly content?: number;
  readonly fromEnd?: number;
  readonly rows?: Record<string, number>;
}
interface Watch {
  readonly touchAt: number | null;
  readonly shownAt: number | null;
  readonly samples: ReadonlyArray<Sample>;
}

/** How far the rows on screen moved after the conversation was shown. */
function movement(watch: Watch) {
  const shownAt = watch.shownAt ?? 0;
  const samples = watch.samples.filter((sample) => sample.ready && sample.rows);
  let largestStep = 0;
  let steps = 0;
  let lastMoveMs = 0;
  let lost = 0;
  let total = 0;
  for (let index = 1; index < samples.length; index++) {
    const before = samples[index - 1]!.rows!;
    const after = samples[index]!.rows!;
    const viewport = samples[index]!.viewport ?? 0;
    const moves = Object.keys(before)
      .filter((id) => id in after && before[id]! < viewport)
      .map((id) => after[id]! - before[id]!);
    if (moves.length === 0) {
      if (Object.keys(before).length > 0) lost += 1;
      continue;
    }
    // The lowest shared row is the one being read at the end of a conversation.
    const moved = moves.at(-1)!;
    // Positions are rounded, so one point is not a move.
    if (Math.abs(moved) <= 1) continue;
    steps += 1;
    total += moved;
    largestStep = Math.max(largestStep, Math.abs(moved));
    lastMoveMs = Math.round(samples[index]!.at - shownAt);
  }
  return {
    openMs:
      watch.touchAt === null || watch.shownAt === null
        ? null
        : Math.round(watch.shownAt - watch.touchAt),
    frames: samples.length,
    fromEndAtShown: samples[0]?.fromEnd ?? null,
    fromEndAtEnd: samples.at(-1)?.fromEnd ?? null,
    contentGrowth: (samples.at(-1)?.content ?? 0) - (samples[0]?.content ?? 0),
    steps,
    largestStep,
    total,
    lost,
    lastMoveMs,
  };
}

const append = (file: string, value: unknown) =>
  NodeFS.appendFileSync(NodePath.join(OUT, file), `${JSON.stringify(value)}\n`);

const open = Effect.fn("open")(function* (
  session: Session,
  version: string,
  phase: string,
  thread: { readonly id: ThreadId; readonly title: string },
) {
  const { device } = session;
  const ctx = { device } as CaseContext;
  yield* toHome(ctx);
  const row = yield* waitForRow(ctx, thread.title);
  yield* device.evaluate("__t3Behavior.openWatchStart()");
  let recorder: NodeChildProcess.ChildProcess | null = null;
  if (phase === "video") {
    recorder = NodeChildProcess.spawn("adb", [
      "shell",
      "screenrecord",
      "--time-limit",
      "10",
      "--size",
      "720x1560",
      "/sdcard/open.mp4",
    ]);
    yield* Effect.sleep("1500 millis");
  }
  yield* device.press(row);
  let shown = false;
  for (let attempt = 0; attempt < 80 && !shown; attempt++) {
    const peek = JSON.parse(String(yield* device.evaluate("__t3Behavior.openWatchPeek()"))) as {
      shownFor: number | null;
    };
    shown = peek.shownFor !== null && peek.shownFor > WATCH_MS;
    if (!shown) yield* Effect.sleep("300 millis");
  }
  const watch = JSON.parse(String(yield* device.evaluate("__t3Behavior.openWatchStop()"))) as Watch;
  const result = {
    version,
    order: ORDER.join(">"),
    phase,
    thread: thread.title,
    shown,
    ...movement(watch),
  };
  append("openings.jsonl", result);
  append("samples.jsonl", { version, phase, thread: thread.title, watch });
  yield* Console.log(JSON.stringify(result));
  if (recorder) {
    const done = recorder;
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          if (done.exitCode !== null) resolve();
          else done.once("exit", () => resolve());
        }),
    );
    const file = NodePath.join(OUT, version, `${thread.title.replaceAll(/\W+/g, "-")}.mp4`);
    yield* Effect.sync(() => shell("adb", ["pull", "/sdcard/open.mp4", file]));
  }
});

const emails = Effect.fn("emails")(function* (session: Session, version: string) {
  const { device } = session;
  const steps: Record<string, unknown> = { version };
  const look = Effect.fn("emails.look")(function* (step: string) {
    yield* toHome({ device } as CaseContext);
    yield* device.press('role=button label="Usage"');
    let label: string | undefined;
    let full = false;
    for (let attempt = 0; attempt < 30 && !label; attempt++) {
      yield* Effect.sleep("1 second");
      const labels = (yield* device.nodes).flatMap((node) => (node.label ? [node.label] : []));
      label = labels.find((text) => /^(Reveal|Hide) account email$/.test(text));
      full = labels.some((text) => text.includes("alice.sample@example.test"));
      if (!label && attempt === 29)
        NodeFS.writeFileSync(NodePath.join(OUT, version, `email-${step}.txt`), labels.join("\n"));
    }
    yield* device
      .run(["screenshot", NodePath.join(OUT, version, `email-${step}.png`)])
      .pipe(Effect.ignore);
    steps[step] = { button: label ?? null, fullEmailOnScreen: full };
    return label;
  });
  const toggle = Effect.gen(function* () {
    const node = (yield* device.nodes).find((entry) =>
      /^(Reveal|Hide) account email$/.test(entry.label ?? ""),
    ) as { readonly ref?: string; readonly label?: string } | undefined;
    if (!node) return yield* new DeviceError({ message: "No email button on screen." });
    yield* device.press(node.ref ? `@${node.ref}` : `label="${node.label}"`);
    yield* Effect.sleep("2 seconds");
  });
  yield* look("1-start");
  yield* toggle;
  yield* look("2-after-reveal");
  yield* session.relaunch;
  yield* look("3-after-restart");
  yield* toggle;
  yield* look("4-after-second-tap");
  yield* session.relaunch;
  yield* look("5-after-second-restart");
  append("emails.jsonl", steps);
  yield* Console.log(JSON.stringify(steps));
});

const testVersion = Effect.fn("testVersion")(function* (version: "old" | "new") {
  const out = NodePath.join(OUT, version);
  NodeFS.mkdirSync(out, { recursive: true });
  shell("git", ["checkout", version === "old" ? process.env.OLD_SHA! : "HEAD", "--", ...CHANGED]);
  yield* Console.log(
    `=== ${version}: ${shell("git", ["status", "--short", "--", "apps/mobile/src"]).trim() || "as committed"}`,
  );
  // A fresh app, so neither version sees the other's cache or settings.
  shell("adb", ["shell", "pm", "clear", APP_ID]);
  shell("adb", ["shell", "pm", "grant", APP_ID, "android.permission.POST_NOTIFICATIONS"]);
  const session = yield* startSession({
    out,
    host: reachableHost(),
    agentDevice: NodePath.join(REPO_ROOT, "scripts/node_modules/agent-device/bin/agent-device.mjs"),
    targetArgs: [
      "--platform",
      "android",
      "--serial",
      "emulator-5554",
      "--session",
      `open-${version}`,
    ],
    deviceName: "",
    platform: "android",
    forgetOtherEnvironments: true,
    longTurns: values.part === "emails" ? 1 : 40,
    environment: {
      serverEnv: {
        T3_TEST_FAKE_CMA: "1",
        PATH: `${NodePath.join(import.meta.dirname, "bin")}:${process.env.PATH}`,
      },
      prepareWorkspace: (workspace) =>
        Effect.sync(() => {
          const fork = NodePath.resolve(workspace, "../../userdata/fork");
          NodeFS.mkdirSync(fork, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(fork, "cma-enabled.json"), "true");
        }),
    },
  });
  yield* Effect.gen(function* () {
    if (values.part === "emails") {
      yield* emails(session, version).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            append("errors.jsonl", { version, phase: "emails", error: error.message });
            yield* Console.log(`${version} emails: ${error.message}`);
          }),
        ),
      );
      return;
    }
    const threads = [
      { id: session.longThread, title: session.longTitle },
      { id: yield* session.env.longThread("Middle test thread", 18), title: "Middle test thread" },
      { id: yield* session.env.longThread("Short test thread", 5), title: "Short test thread" },
    ];
    yield* session.device.waitFor("all test threads", (state) =>
      threads.every((thread) => thread.id in state.threads),
    );
    const round = Effect.fn("round")(function* (phase: string) {
      for (const thread of threads)
        yield* open(session, version, phase, thread).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              append("errors.jsonl", {
                version,
                phase,
                thread: thread.title,
                error: error.message,
              });
              yield* Console.log(`${version} ${phase} ${thread.title}: ${error.message}`);
              yield* session.device
                .run(["screenshot", NodePath.join(out, `error-${phase}.png`)])
                .pipe(Effect.ignore);
            }),
          ),
        );
    });
    yield* round("first");
    yield* round("again");
    yield* round("again");
    yield* session.relaunch;
    yield* round("restarted");
    yield* session.relaunch;
    yield* round("restarted");
    yield* session.relaunch;
    yield* round("video");
  }).pipe(
    Effect.tapError(() =>
      session.device.run(["screenshot", NodePath.join(out, "stopped.png")]).pipe(Effect.ignore),
    ),
  );
}, Effect.scoped);

function summary() {
  const file = NodePath.join(OUT, "openings.jsonl");
  if (!NodeFS.existsSync(file)) return "No openings.";
  const rows = NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const columns = [
    "version",
    "phase",
    "thread",
    "openMs",
    "frames",
    "fromEndAtShown",
    "fromEndAtEnd",
    "contentGrowth",
    "steps",
    "largestStep",
    "total",
    "lost",
    "lastMoveMs",
  ];
  return [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${columns.map((column) => row[column]).join(" | ")} |`),
  ].join("\n");
}

NodeFS.mkdirSync(OUT, { recursive: true });
Effect.gen(function* () {
  for (const version of ORDER) {
    const result = yield* testVersion(version).pipe(Effect.result);
    if (result._tag === "Failure") {
      yield* Console.error(`${version} stopped: ${result.failure.message}`);
      process.exitCode = 1;
    }
  }
}).pipe(
  Effect.ensuring(
    Effect.sync(() => {
      if (process.env.GITHUB_STEP_SUMMARY)
        NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary()}\n`);
    }),
  ),
  Effect.provide([NodeServices.layer, NodeCrypto.layer]),
  NodeRuntime.runMain,
);
