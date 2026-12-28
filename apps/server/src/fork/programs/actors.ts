import { LINK_CLIENT_NAME_PREFIX } from "../../peer/PeerLinks.ts";
import type { McpClientCaller } from "../../mcp/McpInvocationContext.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { MCP_APPROVAL_SUBJECT_PREFIX } from "../../persistence/AuthPairingLinks.ts";

export function connectionActor(
  session: Pick<AuthenticatedSession, "subject" | "scopes" | "sessionDeviceType">,
) {
  const { sessionDeviceType } = session;
  return (sessionDeviceType === "desktop" ||
    sessionDeviceType === "mobile" ||
    sessionDeviceType === "tablet") &&
    session.subject &&
    session.subject !== "mcp-client" &&
    !session.subject.startsWith(MCP_APPROVAL_SUBJECT_PREFIX) &&
    session.scopes.includes(AuthOrchestrationOperateScope)
    ? { kind: "user" as const }
    : null;
}
function linkedLabel(name: string) {
  return name.startsWith(LINK_CLIENT_NAME_PREFIX)
    ? name.slice(LINK_CLIENT_NAME_PREFIX.length)
    : name;
}
export function toolActor(scope: {
  readonly thread: { readonly threadId: ThreadId } | undefined;
  readonly client:
    | Partial<Pick<McpClientCaller, "linked" | "label" | "senderThread" | "sessionId">>
    | undefined;
}) {
  if (scope.client?.linked) {
    const sender = scope.client.senderThread;
    const link = scope.client.sessionId;
    if (!sender || !link) return null;
    const { environmentId, threadId, title } = sender;
    const label = linkedLabel(scope.client.label ?? "");
    return {
      kind: "agent" as const,
      threadId,
      remote: {
        link,
        environmentId,
        label: label || environmentId,
        title: Array.from(title.trim()).slice(0, 100).join(""),
      },
    };
  }
  return scope.thread ? { kind: "agent" as const, threadId: scope.thread.threadId } : null;
}
