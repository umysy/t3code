import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { AppText as Text } from "../components/ui/AppText";
import { ListActionRow as SettingsActionRow } from "../components/ui/ListActionRow";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { tryCopyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { previewTimings } from "./threadOpenTiming";

function formatTiming(metric: {
  count: number;
  total: number;
  last: number | undefined;
  p50: number | undefined;
  p95: number | undefined;
}) {
  const values = [
    metric.last === undefined ? null : `${metric.last} ms`,
    `${metric.count}/${metric.total}`,
  ];
  if (metric.count) values.push(`P50 ${metric.p50} ms`, `P95 ${metric.p95} ms`);
  return values.filter(Boolean).join(" · ");
}

const subscribeTimings = previewTimings?.subscribe ?? (() => () => {});
const timingRevision = previewTimings?.revision ?? (() => 0);

export function PreviewTimingSection() {
  const gt = useGT();
  useSyncExternalStore(subscribeTimings, timingRevision);
  const timing = previewTimings?.report();
  const [copiedTiming, setCopiedTiming] = useState(false);
  if (!timing || (!timing.threads.length && !timing.connections.length)) return null;
  return (
          <SettingsSection title={gt`Diagnostics`}>
            <View className="gap-2 p-4">
              {(
                [
                  [gt`First message visible`, "visible"],
                  [gt`Thread synchronized`, "synced"],
                  [gt`Done`, "replyCommit"],
                  [gt`Resume`, "answered"],
                  [gt`Reconnect`, "connected"],
                ] as const
              ).map(([label, stage]) => {
                const metric = timing.summary[stage];
                return metric.total ? (
                  <Text key={stage} className="text-sm text-foreground">
                    {label} · {formatTiming(metric)}
                  </Text>
                ) : null;
              })}
            </View>
            <SettingsActionRow
              icon={copiedTiming ? "checkmark" : "doc.on.doc"}
              label={copiedTiming ? gt`Copied` : gt`Copy`}
              onPress={() => {
                void tryCopyTextWithHaptic(JSON.stringify(previewTimings?.report()), {
                  target: "timings",
                }).then(setCopiedTiming);
              }}
            />
          </SettingsSection>
  );
}
