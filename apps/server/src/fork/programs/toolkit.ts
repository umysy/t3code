import * as P from "@t3tools/contracts/programs";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { factoryActive } from "./evidence.ts";
import * as Programs from "./ProgramService.ts";

/** What the agent reads. The page gets the typed results of the same operations. */
const Answer = Schema.Struct({ text: Schema.String });
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    Invocation.McpInvocationContext,
    Threads.ThreadManagementService,
    Programs.ProgramService,
  ],
};
const read = { ...shared, dependencies: [...shared.dependencies, Environment.ServerEnvironment] };
const visible = () => factoryActive() || Invocation.linkedCallersOnly();
const target = { environmentId: OrchestratorMcpEnvironmentTarget };
export const ProgramToolkit = Toolkit.make(
  Tool.make("t3_program_cli", {
    ...shared,
    description: "Run a verified program CLI command over a full-access link.",
    parameters: Schema.Struct({ command: P.ProgramCommand }),
    success: Schema.Struct({ document: P.ProgramDocument }),
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, Invocation.linkedCallersOnly),
  Tool.make("t3_program_list", {
    ...read,
    description:
      "Check what your thread left running. Close finished commands and register anything that must stay. Also reads a linked computer.",
    parameters: Schema.Struct(target),
    success: Answer,
  })
    .annotate(McpSchema.EnabledWhen, visible)
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_program_log", {
    ...read,
    description: "Look up who started, kept or closed a program, why and with what result.",
    parameters: Schema.Struct({ ...P.ProgramLogInput.fields, ...target }),
    success: Answer,
  })
    .annotate(McpSchema.EnabledWhen, visible)
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_program_keep", {
    ...shared,
    description:
      "Register a command your thread still needs, with a purpose and deadline. Automatic closing requires user agreement.",
    parameters: Schema.Struct({ ...P.ProgramKeepDurationInput.fields, ...target }),
    success: Answer,
  })
    .annotate(McpSchema.EnabledWhen, visible)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_program_close", {
    ...shared,
    description:
      "Close commands you started when finished. Closing another thread's command, or one on a linked computer, requires user approval.",
    parameters: Schema.Struct({
      ...target,
      program: P.ProgramId,
      reason: P.ProgramRequest.fields.reason,
    }),
    success: Answer,
  })
    .annotate(McpSchema.EnabledWhen, visible)
    .annotate(Tool.Destructive, true),
  Tool.make("t3_program_explain", {
    ...shared,
    description:
      "Report the cause and proposed fix from the investigating thread, even after the program ends. Omit secrets and command lines.",
    parameters: P.ProgramExplainInput,
    success: Answer,
  })
    .annotate(McpSchema.EnabledWhen, visible)
    .annotate(Tool.Destructive, false),
);
