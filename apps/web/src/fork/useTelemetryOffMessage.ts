import { useGT } from "gt-react";

import {
  useLocalTelemetryTier,
  useTelemetryLockedOffMessage,
} from "../components/settings/TelemetrySettings";

export function useTelemetryOffMessage() {
  const gt = useGT();
  const lockedOff = useTelemetryLockedOffMessage();
  const tier = useLocalTelemetryTier();
  return (
    lockedOff ??
    (tier === null || tier === "off"
      ? gt`Product usage data is off by default. You can turn it on in Settings.`
      : undefined)
  );
}
