import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../../persistence/Migrations.ts";
import { factoryProgress } from "./index.ts";
import { progressQuery } from "./query.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("Factory progress", (it) => {
  it.effect(
    "reads only requested active runs, follows a later reporter, and omits stale lists",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 55 });
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
 VALUES ('old','t',1,'x','completed','x','{}'),('now','t',2,'x','running','x','{}'),('hidden','h',1,'x','running','x','{}')`;
        const payload = JSON.stringify({ steps: [{ status: "completed" }, { status: "pending" }] });
        yield* sql`INSERT INTO orchestration_v2_projection_plans(plan_id,thread_id,run_id,node_id,kind,status,payload_json)
 VALUES('one','t','old','n','todo_list','active',${payload}),('two','h','hidden','m','todo_list','active',${payload})`;
        const read = () =>
          Stream.runCollect(
            Stream.take(
              factoryProgress(sql, { runIds: [RunId.make("old"), RunId.make("now")] }),
              1,
            ),
          );
        assert.deepStrictEqual(yield* read(), [[]]);
        yield* sql`UPDATE orchestration_v2_projection_plans SET payload_json=json_set(payload_json,'$.reportedByRunId','now') WHERE plan_id='one'`;
        assert.deepStrictEqual(yield* read(), [
          [{ threadId: ThreadId.make("t"), runId: RunId.make("now"), done: 1, total: 2 }],
        ]);
        yield* sql`UPDATE orchestration_v2_projection_plans SET status='superseded'`;
        assert.deepStrictEqual(yield* read(), [[]]);
        yield* sql`INSERT INTO orchestration_v2_projection_plans(plan_id,thread_id,run_id,node_id,kind,status,payload_json)
          VALUES ('aaa','t','now','n','todo_list','active',${payload}),
          ('zzz','t','now','n','todo_list','active','{"steps":[{"status":"pending"}]}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
          VALUES ('new','t','now',2,'todo_list','active','x','{"planId":"aaa"}'),
          ('first','t','now',1,'todo_list','active','x','{"planId":"zzz"}')`;
        assert.deepStrictEqual(yield* read(), [
          [{ threadId: ThreadId.make("t"), runId: RunId.make("now"), done: 1, total: 2 }],
        ]);
        // A broken read must not publish a fabricated empty list. Keep polling for recovery.
        yield* sql`ALTER TABLE orchestration_v2_projection_plans RENAME TO unavailable_plans`;
        const pending = yield* Effect.forkChild(read());
        yield* TestClock.adjust("1 second");
        yield* sql`ALTER TABLE unavailable_plans RENAME TO orchestration_v2_projection_plans`;
        yield* TestClock.adjust("3 seconds");
        assert.deepStrictEqual(yield* Fiber.join(pending), [
          [{ threadId: ThreadId.make("t"), runId: RunId.make("now"), done: 1, total: 2 }],
        ]);
        const plan = yield* sql.unsafe<{ detail: string }>("EXPLAIN QUERY PLAN " + progressQuery, [
          '["now"]',
        ]);
        assert.isTrue(plan.some((r) => r.detail.includes("plans_run_idx")));
        assert.isFalse(plan.some((r) => /^SCAN (p|r|owner|i)\b/.test(r.detail)));
      }),
  );
});
