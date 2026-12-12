import Constants from "expo-constants";

const preview = Constants.expoConfig?.extra?.fork?.preview === true;
let current: { key: string; start: number; visible?: number; synced?: number } | undefined;

export function startThreadTiming(key: string) {
  if (preview) current = { key, start: performance.now() };
}

export function recordThreadTiming(key: string, stage: "visible" | "synced") {
  if (!current || current.key !== key || current[stage] !== undefined) return;
  current[stage] = Math.round(performance.now() - current.start);
}

export function lastThreadTiming() {
  if (!current) return undefined;
  return { visible: current.visible, synced: current.synced };
}
