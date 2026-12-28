import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  commandFixture,
  logFixture,
  snapshotFixture,
} from "@t3tools/contracts/fork/programFixtures";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../../../config.ts";
import { key, type Entry, type Observation } from "../ports.ts";
import { make, open, restore } from "./index.ts";

const entry: Entry = logFixture.entries[0]!;
const investigator = ThreadId.make("inspector");
const keep = {
  purpose: "Integration tests",
  until: snapshotFixture.sampledAt,
  by: "user",
  afterwards: "ask",
} as const;
const request = snapshotFixture.requests[0]!;
const observation = { ...commandFixture, sessionId: "session" };
const temp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "program-store-" });
});
it.layer(NodeServices.layer)("program history", (it) => {
  it.effect("recovers an intent committed by a child killed with its WAL open", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      const script = `
      import {open} from "./src/fork/programs/store/index.ts";
      import {logFixture} from "@t3tools/contracts/fork/programFixtures";
      import * as Effect from "effect/Effect";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as fs from "node:fs";
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const store=yield* open(process.argv[1]);
        yield* store.begin(logFixture.entries[0],"crashed");
        fs.writeSync(1,"committed");
        process.kill(process.pid,"SIGKILL");
      })).pipe(Effect.provide(NodeServices.layer)));
    `;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ["--input-type=module", "-e", script, dir], {
          windowsHide: true,
        }),
      );
      const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
      yield* Effect.ignore(child.exitCode);
      expect(output).toBe("committed");
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(path.join(dir, "fork", "programs.sqlite-wal"))).toBe(true);
      const s = yield* open(dir);
      expect((yield* s.log({})).entries[0]?.action).toEqual({
        kind: "close",
        reason: "crashed",
        result: { kind: "incomplete", left: null },
      });
    }),
  );
  it.effect("counts interrupted automatic closes across restarts", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      for (let attempt = 0; attempt < 3; attempt++)
        yield* Effect.scoped(
          Effect.gen(function* () {
            const s = yield* open(dir);
            if (!attempt)
              yield* s.write({
                entry: {
                  ...entry,
                  action: { kind: "kept", keep: { ...keep, afterwards: "close" } },
                },
              });
            else expect((yield* s.read).retries.get(key(entry.program))?.attempts).toBe(attempt);
            yield* s.begin(entry, "Agreed keep expired");
          }),
        );
      const s = yield* open(dir);
      expect((yield* s.read).keeps.size).toBe(0);
      expect((yield* s.log({})).entries[0]?.action).toMatchObject({
        kind: "close",
        reason: expect.stringContaining("stopped"),
      });
    }),
  );
  it.effect("rolls back the entire batch and keeps the last committed memory view", () =>
    Effect.gen(function* () {
      const s = yield* open(yield* temp);
      const before = yield* s.read;
      const kept = { entry: { ...entry, action: { kind: "kept", keep } } } as const;
      yield* s.write();
      const error = yield* Effect.flip(s.write(kept, { entry, intent: "missing" }));
      expect(error.cause).toBeInstanceOf(Error);
      expect(JSON.stringify(error)).not.toContain("cause");
      expect(yield* s.read).toBe(before);
      expect((yield* s.log({})).entries).toHaveLength(0);
      yield* s.write({ entry }, kept);
      expect((yield* s.read).keeps.size).toBe(1);
      expect(before.keeps.size).toBe(0);
      expect((yield* s.log({})).entries.map((e) => e.seq)).toEqual([2, 1]);
    }),
  );
  it.effect("keeps decisions ahead of newer observations and reads past a broken row", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* open(dir, 3);
          yield* s.write(
            { entry: { ...entry, action: { kind: "request-declined", request: "r" } } },
            { entry },
            { entry },
            { entry },
            { entry },
          );
          expect((yield* s.log({})).entries.map((e) => e.seq)).toEqual([5, 4, 1]);
        }),
      );
      const path = yield* Path.Path;
      const db = new NodeSqlite.DatabaseSync(path.join(dir, "fork", "programs.sqlite"));
      try {
        db.exec("UPDATE history SET data='broken' WHERE seq=4");
      } finally {
        db.close();
      }
      const s = yield* open(dir);
      expect((yield* s.log({})).entries.map((e) => e.seq)).toEqual([5, 1]);
    }),
  );
  it.effect("shares one scoped writer between service and investigator", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      yield* Layer.build(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const a = yield* make;
            const b = yield* make;
            expect(a).toBe(b);
            yield* a.write({ entry });
            expect((yield* b.log({})).entries).toHaveLength(1);
          }),
        ).pipe(Layer.provide(ServerConfig.layerTest(dir, dir))),
      );
    }),
  );
  it.effect("restores records, active identities and only unfinished attempts exactly once", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* open(dir);
          yield* s.write({ entry: { ...entry, action: { kind: "kept", keep } } });
          yield* s.write({
            entry: {
              ...entry,
              action: {
                kind: "close",
                reason: request.reason,
                result: { kind: "asked", request: request.id },
              },
            },
            request,
          });
          yield* s.write({
            entry: { ...entry, action: { kind: "investigation", threadId: investigator } },
            investigation: observation,
          });
          const intent = yield* s.begin(entry, "first");
          yield* s.write({
            entry: {
              ...entry,
              action: { kind: "close", reason: "first", result: { kind: "incomplete", left: 1 } },
            },
            intent,
          });
          yield* s.begin(entry, "last");
          expect((yield* s.log({})).entries).toHaveLength(4);
        }),
      );
      for (let i = 0; i < 2; i++)
        yield* Effect.scoped(
          Effect.gen(function* () {
            const s = yield* open(dir);
            const records = yield* s.read;
            expect(records.keeps.get(key(entry.program))).toEqual(keep);
            expect(records.requests.get(request.id)).toEqual(request);
            expect(records.investigations.get(investigator)?.id).toEqual(entry.program);
            expect((yield* s.previous).map((p) => p.program)).toEqual([entry.program]);
            const log = yield* s.log({});
            expect(log.entries).toHaveLength(5);
            expect(log.entries[0]?.action).toEqual({
              kind: "close",
              reason: "last",
              result: { kind: "incomplete", left: null },
            });
          }),
        );
      const s = yield* open(dir);
      yield* s.write({ entry: { ...entry, action: { kind: "ended" } } });
      expect(yield* s.previous).toEqual([]);
      const records = yield* s.read;
      expect(records.requests.size + records.keeps.size).toBe(0);
      expect(records.investigations.size).toBe(1);
    }),
  );
  it.effect("serializes concurrent writes, filters both indexes and pages exclusively", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      const s = yield* open(dir);
      const other = { ...entry.program, pid: 123 };
      const projectId = ProjectId.make("other");
      const owner = { kind: "command" as const, agent: "codex", threadId: investigator, projectId };
      yield* Effect.all(
        [s.write({ entry }), s.write({ entry: { ...entry, program: other, owner } })],
        { concurrency: "unbounded" },
      );
      yield* s.write({ entry: { ...entry, owner } });
      expect((yield* s.log({})).entries.map((e) => e.seq)).toEqual([3, 2, 1]);
      expect((yield* s.log({ projectId })).entries).toHaveLength(2);
      expect((yield* s.log({ pid: other.pid })).entries.map((e) => e.program)).toEqual([other]);
      expect(
        (yield* s.log({ program: entry.program, projectId })).entries.map((e) => e.seq),
      ).toEqual([3]);
      expect(
        (yield* s.log({ before: 3, program: entry.program })).entries.map((e) => e.seq),
      ).toEqual([1]);
      const second = yield* open(dir);
      expect((yield* Effect.flip(second.begin(entry, "stop"))).code).toBe("failed");
      expect((yield* s.log({})).entries).toHaveLength(3);
    }),
  );
  it.effect("expires investigation pins only after exit and retention", () =>
    Effect.gen(function* () {
      const s = yield* open(yield* temp, 2);
      yield* s.write(
        { entry },
        {
          entry: { ...entry, action: { kind: "investigation", threadId: investigator } },
          investigation: observation,
        },
      );
      const other = { ...entry, program: { ...entry.program, pid: 15 } };
      yield* TestClock.adjust("91 days");
      yield* s.write({ entry: other });
      expect((yield* s.read).investigations.size).toBe(1);
      yield* s.write({ entry: { ...entry, action: { kind: "ended" } } });
      expect((yield* s.read).investigations.size).toBe(1);
      yield* TestClock.adjust("91 days");
      yield* s.write({ entry: other });
      expect((yield* s.read).investigations.size).toBe(0);
    }),
  );
  it.effect("keeps the newest 1000 rows per pinned program outside the unpinned limits", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      const s = yield* open(dir, 2);
      const other = { ...entry, program: { ...entry.program, pid: 7200 } };
      yield* s.write({ entry });
      yield* s.write({ entry: { ...entry, action: { kind: "kept", keep } } });
      for (let i = 0; i < 3; i++) yield* s.write({ entry: other });
      expect((yield* s.log({})).entries).toHaveLength(4);
      yield* TestClock.adjust("91 days");
      yield* s.write({ entry: other });
      expect((yield* s.log({})).entries).toHaveLength(3);
      const kept = { entry: { ...entry, action: { kind: "kept", keep } } } as const;
      const oldest = (yield* s.log({})).entries[0]!.seq + 1;
      yield* s.write(...Array.from({ length: 1000 }, () => kept), {
        entry: { ...other, action: kept.entry.action },
      });
      expect((yield* s.log({ program: entry.program, before: oldest })).entries).toEqual([]);
      expect(
        (yield* s.log({ program: entry.program, before: oldest + 1 })).entries.map((e) => e.seq),
      ).toEqual([oldest]);
      expect((yield* s.log({ program: other.program })).entries).toHaveLength(2);
      expect((yield* s.read).keeps.get(key(entry.program))).toEqual(keep);
      expect((yield* s.previous).some((e) => e.program.pid === entry.program.pid)).toBe(true);
      yield* s.write(
        { entry: { ...entry, action: { kind: "ended" } } },
        { entry: { ...other, action: { kind: "ended" } } },
      );
      expect((yield* s.log({})).entries).toHaveLength(2);
    }),
  );
  it.effect.each(["damaged", "newer"])("preserves a %s file before starting empty", (kind) =>
    Effect.gen(function* () {
      const dir = yield* temp;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join(dir, "fork");
      yield* fs.makeDirectory(folder);
      const file = path.join(folder, "programs.sqlite");
      if (kind === "damaged") yield* fs.writeFileString(file, "this is not sqlite");
      else {
        const db = new NodeSqlite.DatabaseSync(file);
        db.exec("PRAGMA user_version=100");
        db.close();
      }
      const original = yield* fs.readFile(file);
      const s = yield* open(dir);
      expect((yield* s.log({})).entries).toEqual([]);
      yield* s.write({ entry });
      const backup = (yield* fs.readDirectory(folder)).find((f) => f.endsWith(".invalid"));
      expect(yield* fs.readFile(path.join(folder, backup!))).toEqual(original);
    }),
  );
});

it.layer(NodeServices.layer)("restart reconciliation", (it) => {
  it.effect("recognizes survivors and logs exits even if another process reused the pid", () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      const gone = { ...entry.program, pid: 42 };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* open(dir);
          yield* store.write({ entry });
          yield* store.write({ entry: { ...entry, program: gone } });
        }),
      );
      const store = yield* open(dir);
      const previous = new Map<string, Observation>();
      const replacement = { ...observation, id: { ...gone, startTimeMs: gone.startTimeMs + 1000 } };
      const sample = { coverage: "ready", programs: [observation, replacement] } as const;
      yield* restore(store, sample, entry.at, previous);
      expect([...previous.keys()]).toEqual([key(entry.program)]);
      expect((yield* store.log({ program: gone })).entries.map((e) => e.action.kind)).toEqual([
        "ended",
        "observed",
      ]);
      expect((yield* store.log({ program: entry.program })).entries).toHaveLength(1);
    }),
  );
});
