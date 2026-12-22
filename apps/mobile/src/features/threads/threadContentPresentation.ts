import { type EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export type ThreadDetailPresentationState =
  | "cached"
  | "live"
  | "synchronizing"
  | "reconnecting"
  | "stale"
  | "offline"
  | "deleted";

export type ThreadContentPresentation =
  | { readonly kind: "ready" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "unavailable";
      readonly title: string;
      readonly detail: string;
    };

export function resolveThreadDetailPresentationState(input: {
  readonly hasDetail: boolean;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailError: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
}): ThreadDetailPresentationState {
  if (input.detailStatus === "deleted") return "deleted";
  if (input.connectionState === "offline" || input.detailStatus === "offline") return "offline";
  if (
    input.detailStatus === "stale" ||
    (input.hasDetail && (input.detailError !== null || input.connectionState === "error"))
  ) {
    return "stale";
  }
  if (input.detailStatus === "reconnecting" || input.connectionState === "reconnecting") {
    return "reconnecting";
  }
  if (input.detailStatus === "live") return "live";
  if (input.detailStatus === "synchronizing" || input.connectionState === "connecting") {
    return "synchronizing";
  }
  if (input.hasDetail) return "cached";
  return input.connectionState === "connected" ? "synchronizing" : "stale";
}

export function projectThreadContentPresentation(input: {
  readonly hasDetail: boolean;
  readonly detailError: string | null;
  readonly detailDeleted: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly resolve?: MessageResolver;
}): ThreadContentPresentation {
  const resolve = input.resolve ?? m;
  if (input.hasDetail) {
    return { kind: "ready" };
  }
  if (input.detailDeleted) {
    return {
      kind: "unavailable",
      title: resolve(msg("Thread unavailable")),
      detail: resolve(msg("This thread was deleted or is no longer available.")),
    };
  }
  if (input.detailError !== null) {
    return {
      kind: "unavailable",
      title: resolve(msg("Could not load conversation")),
      detail: input.detailError,
    };
  }
  if (
    input.connectionState === "connected" ||
    input.connectionState === "connecting" ||
    input.connectionState === "reconnecting"
  ) {
    return { kind: "loading" };
  }
  return {
    kind: "unavailable",
    title: resolve(msg("Messages not cached")),
    detail: resolve(msg("Reconnect this environment to load the conversation.")),
  };
}

export function threadSyncStatusLabel(
  status: EnvironmentThreadStatus,
  presentation: ThreadContentPresentation["kind"],
  resolve: MessageResolver = m,
): string | null {
  switch (status) {
    case "live":
    case "cached":
    case "deleted":
      return null;
    case "reconnecting":
      return resolve(msg("Reconnecting…"));
    case "stale":
      return presentation === "ready" ? resolve(msg("Showing what was read before.")) : null;
    case "offline":
      return presentation === "ready" ? resolve(msg("Offline")) : null;
    case "synchronizing":
      if (presentation === "ready") return resolve(msg("Syncing messages…"));
      return presentation === "loading" ? resolve(msg("Loading messages…")) : null;
    case "empty":
      return presentation === "loading" ? resolve(msg("Loading messages…")) : null;
  }
}
