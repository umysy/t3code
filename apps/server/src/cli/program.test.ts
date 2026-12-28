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
    expect(request.url).toMatch(/\/api\/programs\/log$/);
    if (request.body._tag === "Uint8Array")
      calls.push(JSON.parse(new TextDecoder().decode(request.body.body)));
    const page = data.pages.shift();
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json(page ? { ...page, ...titles } : {})),
    );
  });
  const run = (...args: string[]) =>
    runCliWith(["program", ...args, "--base-dir", baseDir]).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
  return { run, data, calls };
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
    const { run, data, calls } = yield* setup();
    data.snapshot = { ...snapshotFixture, programs: [], requests: [] };
    const entry = logFixture.entries[0]!;
    const old = { pid: 4201, startTimeMs: 123 };
    data.pages = [
      { entries: [{ ...entry, seq: 2 }] },
      { entries: [{ ...entry, program: old }] },
      { entries: [] },
      { entries: [] },
    ];
    yield* Effect.flip(run("log", "4201"));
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
      yield* Effect.flip(stopped.run("list", "--json"));
      const { run, data } = yield* setup();
      for (const coverage of ["unsupported", "failed", "ready"] as const) {
        data.snapshot = { ...snapshotFixture, coverage, programs: [], requests: [] };
        if (coverage === "ready") yield* run("list");
        else yield* Effect.flip(run("list", "--json"));
      }
      yield* Effect.flip(run("log", "--json"));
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
