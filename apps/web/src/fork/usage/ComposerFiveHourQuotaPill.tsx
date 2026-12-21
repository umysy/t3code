import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import {
  type QuotaSeverity,
  selectComposerFiveHourQuota,
} from "@t3tools/shared/fork/usageAccountMatrix";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { useGT, useMessages } from "gt-react";
import { memo } from "react";

import { ComposerControl } from "../../components/chat/ComposerControl";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { usePrimarySettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { formatUpcomingTimestamp } from "../../timestampFormat";

/** The composer is often on screen while streaming, so never show a full email here. */
function maskEmail(label: string): string {
  const at = label.indexOf("@");
  return at > 0 ? `${label[0]}•••${label.slice(at)}` : label;
}

function severityClass(severity: QuotaSeverity): string | undefined {
  if (severity === "danger") return "text-destructive-foreground";
  if (severity === "warning") return "text-warning-foreground";
  return undefined;
}

/** Opens the active account on Usage → Limits. */
export const ComposerFiveHourQuotaPill = memo(function ComposerFiveHourQuotaPill({
  driver,
  environmentId,
  instanceId,
  model,
}: {
  readonly driver: ProviderDriverKind;
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly model?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = Date.now();
  const quota = selectComposerFiveHourQuota(
    collectLimitAccounts(presentations),
    driver,
    environmentId,
    now,
    { instanceId, model },
  );
  if (!quota) return null;
  const weekly = quota.weeklyRemainingPercent;
  const weeklyLabel = weekly === undefined ? "" : ` · ${gt`7d`} ${weekly}%`;
  const resetsAt = quota.resetsAt
    ? formatUpcomingTimestamp(quota.resetsAt, timestampFormat, now, undefined, m)
    : null;
  const idlest =
    quota.idlestAccount && quota.idlestAccount.accountKey !== quota.accountKey
      ? quota.idlestAccount
      : undefined;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            data-composer-fork-leading
            size="xs"
            className={severityClass(quota.severity)}
            aria-label={`${quota.windowLabel} · ${gt`${{ remaining: quota.remainingPercent }}% left`}${weeklyLabel}`}
            onClick={() => void navigate({ to: "/usage", search: { account: quota.accountKey } })}
          />
        }
      >
        <span data-composer-control-label className="tabular-nums">
          {driver === "antigravity" && quota.windowKind === "session" ? "↻ " : null}
          {quota.windowKind === "session"
            ? gt`5h ${{ remaining: quota.remainingPercent }}%`
            : `${quota.windowLabel} ${quota.remainingPercent}%`}
          {weeklyLabel}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex flex-col gap-0.5 text-xs">
          <span className="font-medium">{maskEmail(quota.accountLabel)}</span>
          <span className="tabular-nums">
            {weekly !== undefined ? `${quota.windowLabel} · ` : null}
            {resetsAt
              ? gt`${{ remaining: quota.remainingPercent }}% left · resets ${{ time: resetsAt }}`
              : gt`${{ remaining: quota.remainingPercent }}% left`}
          </span>
          {idlest ? (
            <span className="text-muted-foreground tabular-nums">
              {`${maskEmail(idlest.label)} · ${quota.windowLabel} ${idlest.remainingPercent}%`}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
});
