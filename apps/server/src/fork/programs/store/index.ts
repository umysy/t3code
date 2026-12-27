import * as NodeSqlite from "node:sqlite";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/programs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../../../config.ts";
import {
  key,
  type Change,
  type Entry,
  type ProgramStore,
  type Records,
  type Sample,
  type Observation,
} from "../ports.ts";

const observation = Schema.Struct({
  id: P.ProgramId,
  owner: P.ProgramOwner,
  names: P.Program.fields.names,
  processes: P.Program.fields.processes,
  cpuPercent: P.Program.fields.cpuPercent,
  memoryBytes: P.Program.fields.memoryBytes,
  startedAt: P.Program.fields.startedAt,
  listening: P.Program.fields.listening,
  sessionId: Schema.String,
});
const decodeObservation = Schema.decodeUnknownSync(Schema.fromJsonString(observation));
const decodeKeep = Schema.decodeUnknownSync(Schema.fromJsonString(P.ProgramKeep));
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(P.ProgramRequest));
const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(P.ProgramLogEntry));
const encodeObservation = Schema.encodeSync(Schema.fromJsonString(observation));
const encodeEntry = Schema.encodeSync(Schema.fromJsonString(P.ProgramLogEntry));
const unavailable = () =>
  new P.ProgramError({
    code: "failed",
    message: "Program history unavailable. No close can start without a durable record.",
  });
const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: unavailable });
export interface History extends ProgramStore {
  readonly previous: Effect.Effect<readonly Entry[], P.ProgramError>;
}

const schema = `
CREATE TABLE history(seq INTEGER PRIMARY KEY AUTOINCREMENT, program TEXT NOT NULL,
 project TEXT, at INTEGER NOT NULL, data TEXT NOT NULL, deliberate INTEGER NOT NULL);
CREATE INDEX by_program ON history(program,seq);
CREATE INDEX by_project ON history(project,seq);
CREATE INDEX by_time ON history(at);
CREATE TABLE active(program TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE intents(id TEXT PRIMARY KEY, program TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE pins(kind TEXT NOT NULL, id TEXT NOT NULL, program TEXT NOT NULL,
 data TEXT NOT NULL, PRIMARY KEY(kind,id));
CREATE INDEX pinned ON pins(program);
CREATE INDEX priority ON history(deliberate DESC,seq DESC,program);
PRAGMA user_version=2;`;

class Damaged extends Schema.TaggedError<Damaged>()("Damaged", {}) {}
const isDamaged = Schema.is(Damaged);
function transaction<A>(db: NodeSqlite.DatabaseSync, run: () => A) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function initialize(db: NodeSqlite.DatabaseSync, now: number, limit: number): History {
  db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE");
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version !== 0 && version !== 1 && version !== 2) throw new Damaged();
  if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") throw unavailable();
  db.exec("PRAGMA synchronous=NORMAL");
  if (version === 1)
    transaction(db, () =>
      db.exec(`
    ALTER TABLE history ADD COLUMN deliberate INTEGER NOT NULL DEFAULT 0;
    UPDATE history SET deliberate=1 WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.action.kind') NOT IN ('observed','left-open','ended') ELSE 0 END;
    CREATE INDEX priority ON history(deliberate DESC,seq DESC,program);
    PRAGMA user_version=2;`),
    );
  if (version === 0) {
    if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) throw new Damaged();
    transaction(db, () => db.exec(schema));
  }
  const read = (): Records => {
    const keeps = new Map<string, P.ProgramKeep>();
    const requests = new Map<string, P.ProgramRequest>();
    const investigations = new Map<ThreadId, typeof observation.Type>();
    for (const row of db.prepare("SELECT kind,id,program,data FROM pins").all()) {
      const id = String(row.id);
      if (row.kind === "keep" && id === row.program) keeps.set(id, decodeKeep(row.data));
      else if (row.kind === "request") {
        const r = decodeRequest(row.data);
        if (r.id !== id || key(r.program) !== row.program) throw new Damaged();
        requests.set(id, r);
      } else if (row.kind === "investigation") {
        const p = decodeObservation(row.data);
        if (key(p.id) !== row.program) throw new Damaged();
        investigations.set(ThreadId.make(id), p);
      } else throw new Damaged();
    }
    return { keeps, requests, investigations };
  };
  const previous = () =>
    db
      .prepare("SELECT program,data FROM active")
      .all()
      .map((row) => {
        const entry = decodeEntry(row.data);
        if (key(entry.program) !== row.program) throw new Damaged();
        return entry;
      });
  const insert = db.prepare(
    "INSERT INTO history(program,project,at,data,deliberate) VALUES(?,?,?,?,?)",
  );
  const append = (entry: Entry, time: number) => {
    const { program, owner, action } = entry;
    const data = encodeEntry({ ...entry, seq: 0 });
    const deliberate =
      action.kind !== "observed" && action.kind !== "left-open" && action.kind !== "ended";
    insert.run(
      key(program),
      owner.kind === "unresolved" ? null : owner.projectId,
      time,
      data,
      Number(deliberate),
    );
    return data;
  };
  // Pinned programs don't consume the 10,000 unpinned slots. Within 90 days, decisions come first.
  const prune = (time: number) => {
    db.prepare(`DELETE FROM history WHERE at < ? AND NOT EXISTS
      (SELECT 1 FROM pins WHERE pins.program=history.program)`).run(time - 90 * 86400000);
    if (Number(db.prepare("SELECT count(*) AS n FROM history").get()?.n) <= limit) return;
    db.prepare(`DELETE FROM history WHERE seq IN (
      SELECT seq FROM history WHERE NOT EXISTS (SELECT 1 FROM pins WHERE pins.program=history.program)
      ORDER BY deliberate DESC, seq DESC LIMIT -1 OFFSET ?)`).run(limit);
  };
  let records = transaction(db, () => {
    try {
      const initial = read();
      previous();
      const intents = db.prepare("SELECT program,data FROM intents").all();
      for (const row of intents) {
        const entry = decodeEntry(row.data);
        if (key(entry.program) !== row.program || entry.action.kind !== "close")
          throw new Damaged();
        append(entry, now);
      }
      if (intents.length) db.exec("DELETE FROM intents");
      prune(now);
      return initial;
    } catch (error) {
      if (error instanceof Error && !("errcode" in error)) throw new Damaged();
      throw error;
    }
  });
  let pending = 0;
  const change = <A>(run: (time: number) => A) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((time) => attempt(() => transaction(db, () => run(time)))),
    );
  const forget = (id: string) =>
    db.prepare("DELETE FROM pins WHERE kind='request' AND id=?").run(id);
  const removeActive = db.prepare("DELETE FROM active WHERE program=?");
  const unpin = db.prepare("DELETE FROM pins WHERE program=? AND kind!='investigation'");
  const activate = db.prepare("INSERT OR REPLACE INTO active VALUES(?,?)");
  const pin = db.prepare("INSERT OR REPLACE INTO pins VALUES(?,?,?,?)");
  const apply = (
    { entry, request, removeRequest, investigation, intent }: Change,
    time: number,
  ) => {
    const { action, program } = entry;
    const k = key(program);
    if (
      intent !== undefined &&
      (action.kind !== "close" ||
        db.prepare("DELETE FROM intents WHERE id=? AND program=?").run(intent, k).changes !== 1)
    )
      throw unavailable();
    const data = append(entry, time);
    const ended =
      action.kind === "ended" ||
      (action.kind === "close" &&
        (action.result.kind === "closed" || action.result.kind === "already-ended"));
    let dirty = false;
    if (ended) {
      removeActive.run(k);
      dirty = unpin.run(k).changes !== 0;
    } else if (action.kind !== "explained" && action.kind !== "investigation")
      activate.run(k, data);
    if (action.kind === "kept") pin.run("keep", k, k, JSON.stringify(action.keep));
    if (request) pin.run("request", request.id, k, JSON.stringify(request));
    if (removeRequest) forget(removeRequest);
    if (investigation && action.kind === "investigation" && action.threadId)
      pin.run("investigation", action.threadId, k, encodeObservation(investigation));
    return dirty || action.kind === "kept" || !!request || !!removeRequest || !!investigation;
  };
  const commit = (changes: readonly Change[], forgetId?: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((time) =>
        attempt(() => {
          const count = pending + changes.length;
          const due = count >= Math.min(256, Math.max(1, Math.floor(limit / 4)));
          // Stage the new view in the transaction. Publish only after COMMIT, without a yield.
          records = transaction(db, () => {
            let dirty = false;
            for (const item of changes) if (apply(item, time)) dirty = true;
            if (forgetId) dirty = forget(forgetId).changes !== 0 || dirty;
            if (due) prune(time);
            return dirty ? read() : records;
          });
          pending = due ? 0 : count;
        }),
      ),
    );
  return {
    previous: attempt(previous),
    read: Effect.sync(() => records),
    begin: (entry, reason) =>
      change(() => {
        const id = SecureRandom.uuidV4Unsafe();
        const data = encodeEntry({
          ...entry,
          seq: 0,
          action: { kind: "close", reason, result: { kind: "incomplete", left: null } },
        });
        db.prepare("INSERT INTO intents VALUES(?,?,?)").run(id, key(entry.program), data);
        return id;
      }),
    write: (...changes) => (changes.length === 0 ? Effect.void : commit(changes)),
    forgetRequest: (id) => commit([], id),
    log: (input) =>
      attempt(() => {
        const where: string[] = [];
        const args: (string | number)[] = [];
        if (input.program) {
          where.push("program=?");
          args.push(key(input.program));
        }
        if (input.projectId) {
          where.push("project=?");
          args.push(input.projectId);
        }
        if (input.before !== undefined) {
          where.push("seq<?");
          args.push(input.before);
        }
        const entries: P.ProgramLogEntry[] = [];
        let cursor: number | undefined;
        while (entries.length < 100) {
          const terms = cursor === undefined ? where : [...where, "seq<?"];
          const filter = terms.length ? " WHERE " + terms.join(" AND ") : "";
          const rows = db
            .prepare("SELECT seq,data FROM history" + filter + " ORDER BY seq DESC LIMIT 100")
            .all(...(cursor === undefined ? args : [...args, cursor]));
          for (const row of rows) {
            try {
              entries.push({ ...decodeEntry(row.data), seq: Number(row.seq) });
            } catch {
              continue;
            }
            if (entries.length === 100) break;
          }
          if (rows.length < 100) break;
          cursor = Number(rows.at(-1)!.seq);
        }
        return { entries };
      }),
  };
}

const failed = Effect.fail(unavailable());
const disabled: History = {
  read: failed,
  previous: failed,
  log: () => failed,
  begin: () => failed,
  write: () => failed,
  forgetRequest: () => failed,
};
export const open = Effect.fn("ProgramStore.open")(
  function* (stateDir: string, limit = 10000) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(stateDir, "fork");
    const file = path.join(folder, "programs.sqlite");
    yield* fs.makeDirectory(folder, { recursive: true });
    const now = yield* Clock.currentTimeMillis;
    const connect = Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(file);
        try {
          return { db, store: initialize(db, now, limit) };
        } catch (error) {
          db.close();
          throw error;
        }
      },
      catch: (error) => {
        const code = error instanceof Error && "errcode" in error ? Number(error.errcode) & 255 : 0;
        return isDamaged(error) || [1, 11, 26].includes(code) ? new Damaged() : unavailable();
      },
    });
    const connection = yield* Effect.acquireRelease(
      connect.pipe(
        Effect.catchTags({
          Damaged: Effect.fn("ProgramStore.recover")(function* () {
            const backup = file + "." + SecureRandom.uuidV4Unsafe() + ".invalid";
            for (const suffix of ["-wal", "-shm", "-journal", ""]) {
              if (yield* fs.exists(file + suffix)) yield* fs.rename(file + suffix, backup + suffix);
            }
            yield* Effect.logWarning(
              "Set aside damaged or unsupported program history. Starting empty.",
              { backup },
            );
            return yield* connect;
          }),
        }),
      ),
      ({ db }) => Effect.sync(() => db.close()),
    );
    return connection.store;
  },
  Effect.catchCause(() =>
    Effect.as(Effect.logError("Cannot open program history. Closing is disabled."), disabled),
  ),
);

class Database extends Context.Service<Database, History>()("t3/fork/programs/store/Database") {}
const layer = Layer.effect(
  Database,
  ServerConfig.pipe(Effect.flatMap((config) => open(config.stateDir))),
);
export const make = Effect.gen(function* () {
  const memo = yield* Effect.serviceOption(Layer.CurrentMemoMap);
  const context = yield* Layer.buildWithMemoMap(
    layer,
    Option.getOrElse(memo, Layer.makeMemoMapUnsafe),
    yield* Effect.scope,
  );
  return Context.get(context, Database);
});

export const restore = Effect.fn("ProgramStore.restore")(function* (
  store: ProgramStore & Partial<Pick<History, "previous">>,
  sample: Extract<Sample, { coverage: "ready" }>,
  at: string,
  previous: Map<string, Observation>,
) {
  if (!store.previous) return;
  const live = new Map(sample.programs.map((p) => [key(p.id), p]));
  const ended: Change[] = [];
  for (const entry of yield* store.previous) {
    const id = key(entry.program);
    const current = live.get(id);
    if (current) previous.set(id, current);
    else if (!sample.unread?.size)
      ended.push({
        entry: { ...entry, at, actor: { kind: "t3" }, action: { kind: "ended" } },
      });
  }
  yield* store.write(...ended);
});
