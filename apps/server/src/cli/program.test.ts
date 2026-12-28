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
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { recoveryTerminal } from "./program.ts";
import { runCliWith } from "../binCli.ts";

const fullId = "4201@" + commandFixture.id.startTimeMs;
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
      expect(text).toContain("Left open (1)\n  " + fullId);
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

it.effect.each(["close", "keep"])(
  "refuses a bare pid for %s with the current identity and no history lookup",
  (command) =>
    Effect.gen(function* () {
      const { fail, calls } = yield* setup();
      yield* fail(
        command,
        "4201",
        ...(command === "close" ? ["--reason", "done"] : ["--for", "30m", "--purpose", "demo"]),
      );
      expect((yield* TestConsole.errorLines)[0]).toContain(fullId);
      expect(calls).toEqual([]);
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
    data.snapshot = snapshotFixture;
    data.pages = [logFixture];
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

it.effect("keeps an ordinary terminal read-only locally and on a linked computer", () =>
  Effect.gen(function* () {
    const { fail, replies, calls } = yield* setup();
    const denied = {
      actor: { kind: "unknown", why: "outside-job" },
      result: { kind: "read-only" },
    } as const;
    for (const flags of [[], ["--computer", "Workshop"]]) {
      replies.push(denied, denied);
      yield* fail("close", fullId, "--reason", "done", ...flags);
      yield* fail("keep", fullId, "--purpose", "demo", "--for", "2h", ...flags);
    }
    const errors = yield* TestConsole.errorLines;
    expect(errors).toHaveLength(4);
    for (const message of errors)
      expect(message).toBe("This terminal is read-only, so use the Factory page to make changes.");
    expect(calls).toHaveLength(6);
  }).pipe(Effect.provide(layer)),
);

it.effect("reports requests, proposals, typed refusals and missing replies without retry", () =>
  Effect.gen(function* () {
    const { run, fail, replies, calls } = yield* setup();
    const agent = { kind: "agent", threadId: ThreadId.make("builder") } as const;
    const denied = { actor: agent, result: { kind: "refused", why: "protected" } } as const;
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
      { actor: agent, result: { kind: "reason-required" } },
      { actor: { kind: "unknown", why: "thread" }, result: { kind: "read-only" } },
    );
    yield* run("close", fullId, "--reason", "done");
    yield* run("keep", fullId, "--purpose", "demo", "--for", "2h", "--close-after");
    expect(calls).toEqual([
      { kind: "close", program: commandFixture.id, reason: "done" },
      {
        kind: "keep",
        program: commandFixture.id,
        purpose: "demo",
        minutes: 120,
        afterwards: "close",
      },
    ]);
    yield* fail("close", fullId, "--reason", "done", "--json");
    yield* fail("close", fullId);
    yield* fail("close", fullId, "--reason", "done");
    yield* fail("close", fullId, "--reason", "done");
    expect(calls).toHaveLength(6);
    const lines = yield* TestConsole.logLines;
    expect(lines[0]).toBe("Asked the user. Leave it running and wait for their decision.");
    expect(lines[1]).toContain("proposed");
    expect(JSON.parse(String(lines[2]))).toEqual(denied);
    expect(yield* TestConsole.errorLines).toEqual([
      expect.stringContaining("Protected"),
      expect.stringContaining("--reason"),
      expect.stringMatching(/one thread.*t3_program_keep.*t3_program_close.*Factory page/),
      expect.stringContaining("Outcome unknown. Check t3 program list"),
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "pins the chosen computer through pagination and agent requests and names it in every output",
  () =>
    Effect.gen(function* () {
      const { run, fail, calls, replies, data } = yield* setup();
      const computer = { environmentId: "box", label: "Workshop" };
      const actor = {
        kind: "agent",
        threadId: ThreadId.make("builder"),
        remote: {
          link: "laptop",
          environmentId: EnvironmentId.make("from"),
          label: "Laptop",
          title: "Build",
        },
      } as const;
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
              actor,
            },
          ],
        },
        logFixture,
      );
      yield* run("log", ...flag);
      expect((yield* TestConsole.logLines).at(-1)).toContain("Laptop · Build");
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
              by: "agent",
              purpose: "test",
              until: snapshotFixture.sampledAt,
              afterwards: "ask",
            },
          },
        },
        { actor, result: { kind: "asked", request: "id" } },
      );
      yield* run("keep", fullId, ...flag, "--purpose", "test", "--for", "30m", "--json");
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toMatchObject({
        computer,
        result: { kind: "kept" },
      });
      yield* run("close", fullId, ...flag, "--reason", "done", "--json");
      expect(calls.at(-1)).toEqual({
        target: { id: "box" },
        command: {
          kind: "manage",
          input: { kind: "close", program: commandFixture.id, reason: "done" },
        },
      });
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual({
        computer,
        actor,
        result: { kind: "asked", request: "id" },
      });
      yield* fail("list", "--computer", "missing");
      yield* fail("close", fullId, "--computer", "expired");
      expect(yield* TestConsole.errorLines).toEqual([
        expect.stringContaining("Workshop  box"),
        expect.stringContaining("Workshop expired"),
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("allows only emergency off in a verified terminal without a running server", () =>
  Effect.gen(function* () {
    const { run, fail, baseDir } = yield* setup(false);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = path.join(baseDir, "userdata", "fork", "factory.json");
    yield* fail("on");
    expect((yield* TestConsole.errorLines)[0]).toContain("Factory page");
    yield* fail("off").pipe(Effect.provideService(recoveryTerminal, () => false));
    for (const name of ["T3CODE_THREAD_ID", "CLAUDECODE", "CODEX_THREAD_ID"])
      yield* fail("off").pipe(Effect.provideService(HostProcess.Environment, { [name]: "agent" }));
    yield* Effect.scoped(
      Effect.andThen(
        holdServerOwnershipLock(path.join(baseDir, "userdata", "server-runtime.json")),
        fail("off"),
      ),
    );
    expect((yield* TestConsole.errorLines).at(-1)).toContain("Factory page");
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
it.effect("directs both switches to the page while the profile is running", () =>
  Effect.gen(function* () {
    const { fail, calls, data, baseDir } = yield* setup();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const env of [{}, { CODEX_THREAD_ID: "agent" }]) {
      for (const name of ["off", "on"]) {
        yield* fail(name).pipe(Effect.provideService(HostProcess.Environment, env));
      }
    }
    expect(yield* fs.exists(path.join(baseDir, "userdata", "fork", "factory.json"))).toBe(false);
    data.snapshot = { ...snapshotFixture, coverage: "off" };
    yield* fail("log");
    expect(calls).toEqual([]);
    expect(yield* TestConsole.errorLines).toEqual([
      ...Array.from({ length: 4 }, () => expect.stringContaining("Factory page")),
      expect.stringContaining("The factory is off on this computer."),
    ]);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provideService(recoveryTerminal, () => true),
    Effect.provide(layer),
  ),
);
