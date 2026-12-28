import * as Schema from "effect/Schema";
import { NonNegativeInt, RunId, ThreadId } from "./baseSchemas.ts";

export const ProgressInput = Schema.Struct({
  runIds: Schema.Array(RunId).check(Schema.isMaxLength(1000)),
});
export type ProgressInput = typeof ProgressInput.Type;

export const ProgressSnapshot = Schema.Array(
  Schema.Struct({
    threadId: ThreadId,
    runId: RunId,
    done: NonNegativeInt,
    total: NonNegativeInt,
  }),
);
export type ProgressSnapshot = typeof ProgressSnapshot.Type;
