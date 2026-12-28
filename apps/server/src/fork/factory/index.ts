import type { ProgressInput, ProgressSnapshot } from "@t3tools/contracts/factory";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import { progressQuery } from "./query.ts";

export function factoryProgress(sql: SqlClient.SqlClient, { runIds }: ProgressInput) {
  if (!runIds.length) return Stream.succeed<ProgressSnapshot>([]);
  let failed = false;
  const read = sql
    .unsafe<ProgressSnapshot[number]>(progressQuery, [JSON.stringify([...new Set(runIds)])])
    .pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          failed = false;
        }),
      ),
      Effect.catchCause((cause) => {
        if (failed) return Effect.succeed(null);
        failed = true;
        return Effect.as(Effect.logWarning("Cannot read Factory progress", cause), null);
      }),
    );
  return Stream.fromEffectSchedule(read, Schedule.spaced("3 seconds")).pipe(
    Stream.filter((value): value is ProgressSnapshot => value !== null),
    Stream.changesWith(
      (a, b) =>
        a.length === b.length &&
        a.every((row, i) => {
          const next = b[i];
          return (
            next !== undefined &&
            next.threadId === row.threadId &&
            next.runId === row.runId &&
            next.done === row.done &&
            next.total === row.total
          );
        }),
    ),
  );
}
