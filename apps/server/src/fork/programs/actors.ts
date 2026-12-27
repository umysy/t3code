import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { MCP_APPROVAL_SUBJECT_PREFIX } from "../../persistence/AuthPairingLinks.ts";

export function connectionActor(session: Pick<AuthenticatedSession, "subject" | "scopes">) {
  return session.subject &&
    session.subject !== "mcp-client" &&
    !session.subject.startsWith(MCP_APPROVAL_SUBJECT_PREFIX) &&
    session.scopes.includes(AuthOrchestrationOperateScope)
    ? { kind: "user" as const }
    : null;
}
export function toolActor(scope: {
  readonly thread: { readonly threadId: ThreadId } | undefined;
  readonly client: { readonly linked?: boolean | undefined } | undefined;
}) {
  return scope.thread && !scope.client?.linked
    ? { kind: "agent" as const, threadId: scope.thread.threadId }
    : null;
}
