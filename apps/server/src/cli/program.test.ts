import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  commandFixture,
  logFixture,
  snapshotFixture,
} from "@t3tools/contracts/fork/programFixtures";
import type * as P from "@t3tools/contracts/programs";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestConsole from "effect/testing/TestConsole";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProgramPrompt, recoveryTerminal } from "./program.ts";
import { runCliWith } from "../binCli.ts";

const titles = {
  projectNames: { "factory-project": "Studio" },
  threadNames: { builder: "Build\n\u001bpreview", reviewer: "Review" },
};
const setup = Effect.fn("test.program")(function* (running = true) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "program-cli-" });
  if (running)
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3773,
      }),
    });
  const replies: P.ProgramCliReply[] = [];
  const calls: unknown[] = [];
  const data: { snapshot: P.ProgramSnapshot; pages: P.ProgramLogResult[] } = {
    snapshot: snapshotFixture,
    pages: [],
  };
  const http = HttpClient.make((request) => {
    expect(request.headers.authorization).toBeTruthy();
    if (request.url.endsWith("/api/programs"))
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ ...data.snapshot, ...titles })),
      );

    if (request.body._tag === "Uint8Array")
      calls.push(JSON.parse(new TextDecoder().decode(request.body.body)));
    if (request.url.endsWith("/computer")) {
      const { target, command } = calls.at(-1) as {
        target: { nameOrId?: string };
        command: P.ProgramCommand;
      };
      const computer = { environmentId: "box", label: "Workshop" };
      const response =
        target.nameOrId === "missing"
          ? { error: "Choose an id:", candidates: [computer] }
          : target.nameOrId === "expired"
            ? { error: "Workshop expired", candidates: [] }
            : {
                computer,
                document: {
                  kind: command.kind,
                  value:
                    command.kind === "snapshot"
                      ? { ...data.snapshot, ...titles }
                      : command.kind === "log"
                        ? { ...data.pages.shift(), ...titles }
                        : replies.shift(),
                },
              };
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(response)));
    }
    if (request.url.endsWith("/switch"))
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json("ok")));
    if (request.url.endsWith("/manage"))
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json(replies.shift() ?? {})),
      );
    expect(request.url).toMatch(/\/api\/programs\/log$/);
    const page = data.pages.shift();
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json(page ? { ...page, ...titles } : {})),
    );
  });
  const run = (...args: string[]) =>
    runCliWith(["program", ...args, "--base-dir", baseDir]).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
  const fail = (...args: string[]) =>
    Effect.gen(function* () {
      const previous = process.exitCode;
      try {
        process.exitCode = undefined;
        yield* run(...args);
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previous;
      }
    });
  return { run, fail, data, calls, replies, baseDir };
});
const layer = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
);
it.effect(
  "lists requests first, preserves incomplete coverage and unknowns, and prints one JSON snapshot",
  () =>
    Effect.gen(function* () {
      const { data, run } = yield* setup();
      data.snapshot = {
        ...snapshotFixture,
        unreadSessions: 2,
        programs: [{ ...commandFixture, state: "unknown" }, ...snapshotFixture.programs],
      };
      yield* run("list");
      const text = String((yield* TestConsole.logLines)[0]);
      expect(text).toMatch(
        /^Waiting for your decision \(1\)[\s\S]*Review asks to close: Finished testing[\s\S]*Factory page/,
      );
      expect(text).toContain("2 sessions could not be read.");
      expect(text).toContain("Studio · Build  preview");
      expect(text).toMatch(
        /Left open \(1\)[\s\S]*Unknown \(1\)[\s\S]*Needed by agents: 1 program, memory unknown. Show them with --all./,
      );
      expect(text).not.toContain("codex.exe");
      yield* run("list", "--all");
      expect((yield* TestConsole.logLines)[1]).toContain("codex.exe");
      yield* run("list", "--json");
      const lines = yield* TestConsole.logLines;
      expect(lines).toHaveLength(3);
      expect(JSON.parse(String(lines[2]))).toEqual({ ...data.snapshot, ...titles });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "uses the live identity first, preserves it in the next command and filters JSON by sequence",
  () =>
    Effect.gen(function* () {
      const { run, data, calls } = yield* setup();
      const program = commandFixture.id;
      const entry = logFixture.entries[0]!;
      data.pages = [
        {
          entries: [
            {
              ...entry,
              names: ["cmd.exe", "node.exe", "conhost.exe"],
              seq: 2,
              action: { kind: "close", reason: "finished", result: { kind: "closed" } },
            },
            entry,
          ],
        },
        logFixture,
      ];
      yield* run("log", "4201", "--limit", "1");
      const text = String((yield* TestConsole.logLines)[0]);
      expect(text).toContain(
        "2026-12-28 12:00:00 UTC  4201@" +
          program.startTimeMs +
          '  node.exe  t3  close  "finished" Closed.',
      );
      expect(text).toContain(
        "t3 program log 4201@" + program.startTimeMs + " --before 2 --limit 1",
      );
      yield* run("log", "4201@" + program.startTimeMs, "--before", "2", "--json");
      expect(calls).toEqual([{ program }, { program, before: 2 }]);
      expect(JSON.parse(String((yield* TestConsole.logLines)[1]))).toEqual({
        ...logFixture,
        ...titles,
      });
    }).pipe(Effect.provide(layer)),
);

it.effect("checks older pages for pid reuse and accepts the exact identity", () =>
  Effect.gen(function* () {
    const { run, fail, data, calls } = yield* setup();
    data.snapshot = { ...snapshotFixture, programs: [], requests: [] };
    const entry = logFixture.entries[0]!;
    const old = { pid: 4201, startTimeMs: 123 };
    data.pages = [
      { entries: [{ ...entry, seq: 2 }] },
      { entries: [{ ...entry, program: old }] },
      { entries: [] },
      { entries: [] },
    ];
    yield* fail("log", "4201");
    expect((yield* TestConsole.errorLines)[0]).toContain(
      "4201@" + entry.program.startTimeMs + ", 4201@123",
    );
    yield* run("log", "4201@123");
    expect(calls).toEqual([
      { pid: 4201 },
      { pid: 4201, before: 2 },
      { pid: 4201, before: 1 },
      { program: old },
    ]);
    expect(yield* TestConsole.logLines).toEqual(["No matching records."]);
    for (const command of ["close", "keep"]) {
      data.pages = [{ entries: [entry, { ...entry, program: old }] }, { entries: [] }];
      yield* fail(
        command,
        "4201",
        ...(command === "close" ? ["--yes"] : ["--for", "30m", "--purpose", "demo"]),
      );
      expect((yield* TestConsole.errorLines).at(-1)).toContain("4201@123");
      expect(calls.slice(-2)).toEqual([{ pid: 4201 }, { pid: 4201, before: entry.seq }]);
    }
    data.pages = [logFixture, { entries: [] }, logFixture];
    yield* run("log", "4201");
    expect(calls.at(-1)).toEqual({ program: entry.program });
    expect((yield* TestConsole.logLines).at(-1)).toContain("observed");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "distinguishes a stopped server, unsupported platform, failed reads and an empty snapshot",
  () =>
    Effect.gen(function* () {
      const stopped = yield* setup(false);
      yield* stopped.fail("list", "--json");
      const { run, fail, data } = yield* setup();
      for (const coverage of ["unsupported", "failed", "ready"] as const) {
        data.snapshot = { ...snapshotFixture, coverage, programs: [], requests: [] };
        if (coverage === "ready") yield* run("list");
        else yield* fail("list", "--json");
      }
      yield* fail("log", "--json");
      expect(yield* TestConsole.errorLines).toEqual([
        expect.stringContaining("not running"),
        expect.stringContaining("Windows"),
        expect.stringContaining("Could not read"),
        expect.stringContaining("Could not read"),
      ]);
      data.snapshot = { ...data.snapshot, unreadSessions: 1 };
      yield* run("list");
      expect(yield* TestConsole.logLines).toEqual([
        "No programs left by agents.",
        "1 session could not be read.",
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "asks only on a user challenge, preserves identity, declines safely and exits 1 without a terminal",
  () =>
    Effect.gen(function* () {
      const { run, fail, replies, calls, data } = yield* setup();
      const program = { ...commandFixture, names: ["bash.exe", "conhost.exe", "node.exe"] };
      data.snapshot = { ...snapshotFixture, programs: [program] };
      yield* run("list");
      expect((yield* TestConsole.logLines)[0]).toContain("node.exe");
      expect((yield* TestConsole.logLines)[0]).not.toContain("bash.exe");
      const actor = { kind: "user" } as const;
      const confirm = { actor, result: { kind: "confirm", program } } as const;
      replies.push(confirm, confirm, confirm, { actor, result: { kind: "closed" } });
      yield* fail("close", "4201").pipe(Effect.provideService(ProgramPrompt, null));
      yield* fail("close", "4201").pipe(
        Effect.provideService(ProgramPrompt, () => Effect.succeed(false)),
      );
      expect(calls).toHaveLength(2);
      expect(yield* TestConsole.errorLines).toEqual([
        expect.stringContaining("--yes"),
        expect.stringContaining("Cancelled"),
      ]);
      yield* run("close", "4201").pipe(
        Effect.provideService(ProgramPrompt, (text) => {
          expect(text).toContain('node.exe (4201) from "Build');
          expect(text).toContain("listening on a port");
          return Effect.succeed(true);
        }),
      );
      expect(calls.slice(-2)).toEqual(
        [false, true].map((yes) => ({ kind: "close", program: program.id, yes })),
      );
      expect((yield* TestConsole.logLines).at(-1)).toBe("Closed. It used 128.0 MiB.");
    }).pipe(Effect.provide(layer)),
);

it.effect("reports requests, proposals, typed refusals and missing replies without retry", () =>
  Effect.gen(function* () {
    const { run, fail, replies, calls } = yield* setup();
    const actor = { kind: "user" } as const;
    const agent = { kind: "agent", threadId: ThreadId.make("builder") } as const;
    const denied = { actor, result: { kind: "refused", why: "protected" } } as const;
    replies.push(
      { actor: agent, result: { kind: "asked", request: "id" } },
      {
        actor: agent,
        result: {
          kind: "kept",
          keep: {
            purpose: "demo",
            until: snapshotFixture.sampledAt,
            by: "agent",
            afterwards: "close",
          },
        },
      },
      denied,
      { actor, result: { kind: "page-only" } },
      { actor: { kind: "unknown", why: "thread" }, result: { kind: "read-only" } },
    );
    yield* run("close", "4201", "--reason", "done");
    yield* run("keep", "4201", "--purpose", "demo", "--for", "2h", "--close-after");
    expect(calls).toEqual([
      { kind: "close", program: commandFixture.id, reason: "done", yes: false },
      {
        kind: "keep",
        program: commandFixture.id,
        purpose: "demo",
        minutes: 120,
        afterwards: "close",
      },
    ]);
    yield* fail("close", "4201", "--yes", "--json");
    yield* fail("keep", "4201", "--purpose", "demo", "--for", "1d", "--close-after");
    yield* fail("close", "4201");
    yield* fail("close", "4201", "--yes");
    expect(calls).toHaveLength(6);
    const lines = yield* TestConsole.logLines;
    expect(lines[0]).toBe("Asked the user. Leave it running and wait for their decision.");
    expect(lines[1]).toContain("proposed");
    expect(JSON.parse(String(lines[2]))).toEqual(denied);
    expect(yield* TestConsole.errorLines).toEqual([
      expect.stringContaining("Protected"),
      expect.stringContaining("Factory page"),
      expect.stringContaining("one thread"),
      expect.stringContaining("Outcome unknown. Check t3 program list"),
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "pins the chosen computer through pagination and confirmation and names it in every output",
  () =>
    Effect.gen(function* () {
      const { run, fail, calls, replies, data } = yield* setup();
      const computer = { environmentId: "box", label: "Workshop" };
      const actor = { kind: "user" } as const;
      const flag = ["--computer", "WORKSHOP"];
      yield* run("list", ...flag);
      expect((yield* TestConsole.logLines)[0]).toBe("Computer Workshop  box");
      yield* run("list", ...flag, "--json");
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual({
        computer,
        ...snapshotFixture,
        ...titles,
      });
      data.pages.push(
        {
          ...logFixture,
          entries: [
            {
              ...logFixture.entries[0]!,
              actor: {
                kind: "user",
                remote: { environmentId: EnvironmentId.make("from"), label: "admin-pc" },
              },
            },
          ],
        },
        logFixture,
      );
      yield* run("log", ...flag);
      expect((yield* TestConsole.logLines).at(-1)).toContain("user (admin-pc)");
      yield* run("log", ...flag, "--json", "--before", "7");
      expect(calls.at(-1)).toEqual({
        target: { id: "box" },
        command: { kind: "log", input: { before: 7 } },
      });
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual({
        computer,
        ...logFixture,
        ...titles,
      });
      replies.push(
        {
          actor,
          result: {
            kind: "kept",
            keep: {
              by: "user",
              purpose: "test",
              until: snapshotFixture.sampledAt,
              afterwards: "ask",
            },
          },
        },
        { actor, result: { kind: "confirm", program: commandFixture } },
        { actor, result: { kind: "closed" } },
      );
      yield* run("keep", "4201", ...flag, "--purpose", "test", "--for", "30m", "--json");
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toMatchObject({
        computer,
        result: { kind: "kept" },
      });
      yield* run("close", "4201", ...flag, "--json").pipe(
        Effect.provideService(ProgramPrompt, (text) => {
          expect(text).toContain('on "Workshop"');
          return Effect.succeed(true);
        }),
      );
      expect(calls.slice(-2)).toEqual(
        [false, true].map((yes) => ({
          target: { id: "box" },
          command: { kind: "manage", input: { kind: "close", program: commandFixture.id, yes } },
        })),
      );
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual({
        computer,
        actor,
        result: { kind: "closed" },
      });
      yield* fail("list", "--computer", "missing");
      yield* fail("close", "4201", "--computer", "expired");
      expect(yield* TestConsole.errorLines).toEqual([
        expect.stringContaining("Workshop  box"),
        expect.stringContaining("Workshop expired"),
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("allows only local recovery off without a server and requires a server for on", () =>
  Effect.gen(function* () {
    const { run, fail, baseDir } = yield* setup(false);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = path.join(baseDir, "userdata", "fork", "factory.json");
    yield* fail("on");
    yield* fail("off").pipe(Effect.provideService(recoveryTerminal, () => false));
    yield* fail("off").pipe(
      Effect.provideService(HostProcess.Environment, { T3CODE_THREAD_ID: "agent" }),
    );
    expect(yield* fs.exists(state)).toBe(false);
    yield* run("off");
    expect(JSON.parse(yield* fs.readFileString(state))).toMatchObject({
      enabled: false,
      by: "user",
    });
  }).pipe(
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provideService(recoveryTerminal, () => true),
    Effect.provide(layer),
  ),
);
it.effect("sends local switch commands and explains the off state", () =>
  Effect.gen(function* () {
    const { run, fail, calls, data } = yield* setup();
    yield* run("off");
    data.snapshot = { ...snapshotFixture, coverage: "off" };
    yield* fail("log");
    yield* run("on");
    expect(calls).toEqual([{ enabled: false }, { enabled: true }]);
    expect((yield* TestConsole.errorLines).join(" ")).toContain(
      "The factory is off on this computer.",
    );
  }).pipe(Effect.provide(layer)),
);
