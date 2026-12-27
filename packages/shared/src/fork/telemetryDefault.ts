import { DEFAULT_TELEMETRY_TIER } from "@t3tools/contracts/settings";
export const isTelemetryEnabledByDefault = () => DEFAULT_TELEMETRY_TIER !== "off";
