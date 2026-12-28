import * as P from "@t3tools/contracts/programs";
export const nonAgentName = (actor: Exclude<P.ProgramActor, { kind: "agent" }>) =>
  actor.kind === "user" && actor.remote
    ? "user (" + JSON.stringify(actor.remote.label).slice(1, -1) + ")"
    : actor.kind;
export const time = (at: string) => at.replace("T", " ").replace(/\.\d+Z$/, " UTC");
export const size = (bytes: number | null) =>
  bytes === null
    ? "memory unknown"
    : bytes >= 1073741824
      ? (bytes / 1073741824).toFixed(1) + " GiB"
      : (bytes / 1048576).toFixed(1) + " MiB";
export const quote = (s: string, max = 100) =>
  JSON.stringify(s.length > max ? s.slice(0, max - 1) + "..." : s);
export const names = (values: readonly string[]) =>
  quote(P.programNames(values).slice(0, 3).join(", "));
export const keepText = (keep: P.ProgramKeep) =>
  `Kept by ${keep.by} until ${time(keep.until)} for ${quote(keep.purpose)}. ${keep.afterwards === "ask" ? "Ask then." : keep.by === "agent" ? "Auto-close proposed. Wait for user agreement." : "Auto-close agreed."}`;
export function closeText(result: P.ProgramCloseResult, listCommand = "t3_program_list") {
  switch (result.kind) {
    case "closed":
      return "Closed.";
    case "already-ended":
      return "Already ended.";
    case "incomplete":
      return (
        (result.left === null ? "Outcome unknown." : result.left + " still running.") +
        " Refresh " +
        listCommand +
        " before retrying."
      );
    case "asked":
      return (
        "Asked the user (" + result.request + "). Leave it running and wait for their decision."
      );
    case "refused":
      return (
        "Refused. " +
        {
          protected: "Protected program. Leave it to T3.",
          "kept-by-user": "The user needs it. Wait for the keep to expire.",
          "in-use": "Still in use. Wait for work to finish.",
          unknown: "State unknown. Refresh " + listCommand + " later.",
        }[result.why]
      );
  }
}

export function actionText(action: P.ProgramAction, listCommand?: string) {
  switch (action.kind) {
    case "close":
      return quote(action.reason) + " " + closeText(action.result, listCommand);
    case "kept":
      return keepText(action.keep);
    case "explained":
      return "Cause " + quote(action.cause, 500) + " Fix " + quote(action.fix, 500);
    case "investigation":
      return action.threadId ? "Investigation " + action.threadId : "Investigation launch failed.";
    case "request-declined":
      return "Declined " + action.request;
    default:
      return action.kind;
  }
}

export const advice = {
  "not-found": "Program gone. Refresh t3_program_list.",
  unsupported: "This server cannot inspect programs.",
  "not-allowed": "Respect existing keeps and other threads' programs. Only the user can approve.",
  "request-declined": "The user declined this request. Leave the program running.",
  "request-over": "Request over. Check t3_program_log.",
  "not-an-investigation": "Only the investigating thread can report a finding.",
  failed: "Program operation failed. Check t3_program_log before retrying.",
};
