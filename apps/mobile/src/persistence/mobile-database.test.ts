import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import * as MobileDatabase from "./mobile-database";

describe("offline pull request cache", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;

  async function sqliteDatabase() {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA user_version = 1");
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        await run(database);
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );

  it.effect("does not publish stale or failed thread writes into the memory LRU", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const originalOpen = openDatabaseAsync.getMockImplementation();
      let holdNextRead = false;
      const readStarted = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      let failNextSave = false;

      const wrapped = {
        execAsync: async (sql: string) => {
          sqlite.exec(sql);
        },
        runAsync: async (sql: string, ...args: Array<string | number>) => {
          if (failNextSave && sql.includes("INSERT INTO client_cache")) {
            failNextSave = false;
            throw new Error("disk full");
          }
          return sqlite.prepare(sql).run(...args);
        },
        getFirstAsync: async (sql: string, ...args: Array<string | number>) => {
          const row = sqlite.prepare(sql).get(...args);
          if (holdNextRead && sql.includes("kind = 'thread'")) {
            holdNextRead = false;
            readStarted.resolve();
            await releaseRead.promise;
          }
          return row;
        },
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
          await run(wrapped);
        },
        closeAsync: async () => {
          sqlite.close();
        },
      };
      openDatabaseAsync.mockReset();
      if (originalOpen) openDatabaseAsync.mockImplementation(originalOpen);
      openDatabaseAsync.mockResolvedValueOnce(wrapped);

      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "thread", "thread-1", 1, "old");

      // Failed save must not publish uncommitted payload to the LRU.
      failNextSave = true;
      const failed = yield* Effect.exit(
        database.saveCache(environmentId, "thread", "thread-1", 1, "uncommitted"),
      );
      expect(failed._tag).toBe("Failure");
      expect(yield* database.loadCache(environmentId, "thread", "thread-1")).toEqual(
        Option.some("old"),
      );

      // Clear LRU via environment clear, then hold an overlapping read while saving "new".
      yield* database.clearEnvironmentCache(environmentId);
      yield* database.saveCache(environmentId, "thread", "thread-1", 1, "old");
      yield* database.removeCache(environmentId, "thread", "thread-1");
      sqlite
        .prepare(
          "INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at) VALUES (?, 'thread', ?, 1, 'old', 1)",
        )
        .run(environmentId, "thread-1");

      holdNextRead = true;
      const readFiber = yield* Effect.forkChild(
        database.loadCache(environmentId, "thread", "thread-1"),
      );
      yield* Effect.promise(() => readStarted.promise);
      yield* database.saveCache(environmentId, "thread", "thread-1", 1, "new");
      releaseRead.resolve();

      expect(yield* Fiber.join(readFiber)).toEqual(Option.some("old"));
      expect(yield* database.loadCache(environmentId, "thread", "thread-1")).toEqual(
        Option.some("new"),
      );
    }),
  );
});
