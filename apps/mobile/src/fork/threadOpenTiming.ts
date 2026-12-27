import { useLayoutEffect } from "react";
import Constants from "expo-constants";
import { createPreviewTimings } from "./previewTimings";

export const previewTimings =
  Constants.expoConfig?.extra?.fork?.preview === true
    ? createPreviewTimings(() => performance.now())
    : undefined;

export function recordThreadTiming(
  key: string,
  stage: "visible" | "synced",
  completedRun?: string,
) {
  previewTimings?.record(key, stage, completedRun);
}

export function ReplyCommitMark(props: { threadKey: string; runId: string }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the terminal reply row commit in preview diagnostics
  useLayoutEffect(() => {
    previewTimings?.record(props.threadKey, "replyCommit", props.runId);
  }, [props.threadKey, props.runId]);
  return null;
}
