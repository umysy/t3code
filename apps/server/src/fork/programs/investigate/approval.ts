import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as SecureRandom from "effect/crypto/SecureRandom";

const PREFIX = "thread:program-investigation:";
/** Reading, and the answer on the page. The user agreed to these by asking for the investigation. */
const TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_read",
  "t3_program_list",
  "t3_program_log",
  "t3_program_explain",
]);

export const investigationThreadId = () => ThreadId.make(PREFIX + SecureRandom.uuidV4Unsafe());

/** Whether an investigation may run one of T3's own tools without asking. Commands still ask. */
export const agreedInInvestigation = (
  thread: Pick<OrchestrationV2AppThread, "id" | "createdBy" | "creationSource">,
  tool: string,
) =>
  thread.id.startsWith(PREFIX) &&
  thread.createdBy === "user" &&
  thread.creationSource === "server" &&
  TOOLS.has(tool);
