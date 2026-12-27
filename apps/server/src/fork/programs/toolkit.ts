import * as P from "@t3tools/contracts/programs";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Programs from "./ProgramService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    Invocation.McpInvocationContext,
    Threads.ThreadManagementService,
    Programs.ProgramService,
  ],
};
export const ProgramToolkit = Toolkit.make(
  Tool.make("t3_program_list", {
    ...shared,
    description:
      "List programs started by agents on this machine. Check coverage before interpreting the list.",
    success: P.ProgramSnapshot,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_program_log", {
    ...shared,
    description: "Read this machine's program history, newest first.",
    parameters: P.ProgramLogInput,
    success: P.ProgramLogResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_program_keep", {
    ...shared,
    description:
      "Keep this thread's command for a stated purpose. Closing afterwards is a proposal requiring user agreement.",
    parameters: P.ProgramKeepDurationInput,
    success: P.ProgramKeep,
  }).annotate(Tool.Destructive, false),
  Tool.make("t3_program_close", {
    ...shared,
    description:
      "Close this thread's command when no longer needed. Another thread's command requires user approval.",
    parameters: P.ProgramCloseInput,
    success: P.ProgramCloseResult,
  }).annotate(Tool.Destructive, true),
  Tool.make("t3_program_explain", {
    ...shared,
    description:
      "Report the cause and fix from the thread investigating a program. Omit secrets and command lines.",
    parameters: P.ProgramExplainInput,
    success: Schema.Struct({ ok: Schema.Literal(true) }),
  }).annotate(Tool.Destructive, false),
);
