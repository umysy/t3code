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
