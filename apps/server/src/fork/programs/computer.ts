import * as P from "@t3tools/contracts/programs";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import { ProgramToolkit } from "./toolkit.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import { readThreadCaller } from "../../mcp/threadAccess.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as Programs from "./ProgramService.ts";
import type { CliPeer } from "./ports.ts";
import { linkedEnvironmentsOff } from "../../peer/PeerForwarding.ts";
/** T3 names the computer and what to do for each broken link. Only a T3 without these tools is ours to explain. */
export const readFailure = (tool: string, error: OrchestratorMcpFailure) =>
  error.message === `Tool '${tool}' not found`
    ? new OrchestratorMcpFailure({
        code: error.code,
        message: "No Factory there, so its programs are unknown. Ask the user to update T3 on it.",
      })
    : error;

export const runCommand = Effect.fn("Programs.runCommand")(function* (
  command: P.ProgramCommand,
  actor: P.ProgramCliReply["actor"] | null,
): Effect.fn.Return<P.ProgramDocument, P.ProgramError, Programs.ProgramService> {
  const service = yield* Programs.ProgramService;
  switch (command.kind) {
    case "snapshot":
      return { kind: command.kind, value: yield* service.withTitles(yield* service.snapshot) };
    case "log":
      return {
        kind: command.kind,
        value: yield* service.withTitles(yield* service.log(command.input)),
      };
    case "manage":
      return {
        kind: command.kind,
        value: yield* service.manageAs(actor ?? { kind: "unknown", why: "client" }, command.input),
      };
  }
});

const cliTool = ProgramToolkit.tools.t3_program_cli;
const problem = (error: string, candidates: readonly P.ProgramComputer[] = []) => ({
  error,
  candidates,
});
const nameOf = ({ environmentId, label }: P.ProgramComputer) => ({ environmentId, label });
export const onComputer = Effect.fn("Programs.onComputer")(
  function* (target: typeof P.ProgramTarget.Type, command: P.ProgramCommand, peer: CliPeer | null) {
    const here = nameOf(yield* (yield* Environment.ServerEnvironment).getDescriptor);
    const links = yield* PeerLinks.PeerLinks;
    const service = yield* Programs.ProgramService;
    let computer = here;
    if ("id" in target) {
      if (target.id !== here.environmentId) {
        const found = yield* links.get(target.id);
        if (found._tag === "None")
          return problem("Computer no longer linked. Check the computer id.");
        computer = nameOf(found.value);
      }
    } else if (target.nameOrId !== here.environmentId) {
      const all = [here, ...(yield* links.list).map(nameOf)];
      const exact = all.find((c) => c.environmentId === target.nameOrId);
      const matches = exact
        ? [exact]
        : all.filter((c) => c.label.toLowerCase() === target.nameOrId.toLowerCase());
      if (!matches[0]) return problem("No matching computer. Choose an id:", all);
      if (matches.length > 1) return problem("Several computers match. Choose an id:", matches);
      computer = matches[0];
    }
    const actor = command.kind === "manage" ? yield* service.identify(peer) : null;
    if (computer.environmentId === here.environmentId || actor?.kind === "unknown")
      return { computer, document: yield* runCommand(command, actor) };
    if (links.disabled !== undefined) return problem(linkedEnvironmentsOff.message);
    const thread =
      actor?.kind === "agent" ? yield* readThreadCaller(service, actor.threadId) : null;
    if (thread)
      yield* assertNotLinked(
        { caller: thread.caller, scope: { client: undefined } },
        "use this environment's links",
      );
    const tool = cliTool.name;
    const client = yield* PeerMcpClient.PeerMcpClient;
    const reply = yield* client
      .call({
        environmentId: computer.environmentId,
        tool,
        arguments: { command },
        limits: thread?.limits ?? { runtimeMode: "full-access", interactionMode: "default" },
        ...(thread
          ? {
              sender: {
                environmentId: here.environmentId,
                threadId: thread.caller.id,
                title: thread.caller.title,
              },
            }
          : {}),
        success: cliTool.successSchema,
      })
      .pipe(
        Effect.mapError((error) => readFailure(tool, error)),
        Effect.timeout("30 seconds"),
        Effect.result,
      );
    if (reply._tag === "Success") return { computer, document: reply.success.document };
    const error = reply.failure;
    const timeout = error._tag === "TimeoutError";
    const lost = timeout || error.message.includes("The call may still have run there.");
    return problem(
      command.kind === "manage" && lost
        ? "Outcome unknown. Check t3 program list --computer " +
            computer.environmentId +
            " before retrying."
        : timeout
          ? "That computer did not answer in 30 seconds. Try again later."
          : error.message,
    );
  },
  Effect.catch((error) => Effect.succeed(problem(error.message))),
);
