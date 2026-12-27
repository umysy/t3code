import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProgramError } from "@t3tools/contracts/programs";
import * as Effect from "effect/Effect";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import * as Programs from "../ProgramService.ts";
import { ProgramToolkit } from "../toolkit.ts";
import { toolActor } from "../actors.ts";
const failure = (error: ProgramError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
const actions = Effect.gen(function* () {
  const actor = toolActor(yield* Invocation.McpInvocationContext);
  return (yield* Programs.ProgramService).bind(actor);
});
const options = { linkedCallers: { refused: "change programs on this machine" } } as const;
export const layer = Access.toLayer(ProgramToolkit, {
  t3_program_list: Access.reads(() =>
    Programs.ProgramService.pipe(Effect.flatMap((s) => s.snapshot)),
  ),
  t3_program_log: Access.reads((input) =>
    Programs.ProgramService.pipe(
      Effect.flatMap((s) => s.log(input)),
      Effect.mapError(failure),
    ),
  ),
  t3_program_keep: Access.writes(
    (input) =>
      actions.pipe(
        Effect.flatMap((a) => a.keep(input)),
        Effect.mapError(failure),
      ),
    options,
  ),
  t3_program_close: Access.writes(
    (input) =>
      actions.pipe(
        Effect.flatMap((a) => a.close(input)),
        Effect.mapError(failure),
      ),
    options,
  ),
  t3_program_explain: Access.writes(
    (input) =>
      actions.pipe(
        Effect.flatMap((a) => a.explain(input)),
        Effect.mapError(failure),
      ),
    options,
  ),
});
