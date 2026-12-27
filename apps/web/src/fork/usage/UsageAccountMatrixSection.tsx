import { useClientSettings } from "../../hooks/useSettings";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { selectCmaUsageAccounts } from "@t3tools/shared/fork/cmaUsage";
import {
  type AccountPoolRow,
  type AccountSortMode,
  accountErrorMessage,
  measuredWindows,
  getAccountPoolRows,
  getExpiryWarning,
  getQuotaSeverity,
  QUOTA_READING_FRESH_MS,
  groupAccountsByProvider,
  isAccountInErrorState,
  type MatrixQuotaPool,
  type PoolAvailabilityWinner,
  type ProviderAccountGroup,
  type QuotaSeverity,
  sortProviderAccounts,
  quotaWindowShortLabel,
  summarizeAccountQuota,
} from "@t3tools/shared/fork/usageAccountMatrix";
import { formatAccountOrigins } from "@t3tools/shared/fork/cmaUsage";
import {
  type LimitAccount,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn, resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import * as Schema from "effect/Schema";
import { part, plural, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ChevronDownIcon, EyeIcon, EyeOffIcon, TicketIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { providerClients } from "../../components/settings/providerDriverMeta";
import { redactedPlaceholder } from "../../components/settings/RedactedSensitiveText";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { PaceIcon, ResetCredits, barColor } from "../../components/usage/UsageLimits";
import {
  cmaSourceReadAt,
  formatCmaBillingPeriod,
  formatCmaDate,
  shouldShowCmaRefreshHint,
} from "../cma/CmaUsage.logic";

import {
  AccountPoolActions,
  AccountPoolBadges,
  AccountPoolToolbar,
  useAccountPools,
} from "./AccountPoolControls";

const SORT_STORAGE_KEY = "t3code:fork:usage-account-sort:v1";
const EMAIL_REVEAL_STORAGE_KEY = "t3code:fork:usage-email-revealed:v1";
const SORT_MODES = ["idlest", "soonestReset", "soonestExpiry", "fixed"] as const;
const SortPreferencesSchema = Schema.Record(Schema.String, Schema.Literals(SORT_MODES));
const NO_SORT_PREFERENCES: Readonly<Record<string, AccountSortMode>> = {};

function isSortMode(value: unknown): value is AccountSortMode {
  return SORT_MODES.some((mode) => mode === value);
}

function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function providerLabel(account: Pick<LimitAccount, "driver">): string {
  return providerClients.get(account.driver)?.label ?? String(account.driver);
}

function accountPlan(account: LimitAccount): string | undefined {
  const subscription = account.subscription;
  return (
    account.plan ??
    subscription?.planDisplayName ??
    subscription?.planType ??
    subscription?.subscriptionPlan
  );
}

function accountSource(account: LimitAccount): string | null {
  return formatAccountOrigins(account);
}

/** Same hashed hue as the pooled view's chip, so an account keeps its color everywhere. */
function AccountAvatar({ account }: { readonly account: LimitAccount }) {
  const gt = useGT();
  if (!account.email) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={account.displayName ?? providerLabel(account)}
        accentColor={account.accentColor}
        indicatorBackground="var(--background)"
        className="size-5 shrink-0"
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  const hue = accountHue(account.email);
  return (
    <span
      role="img"
      aria-label={gt`Account ${{ initials: accountInitials(account.email) }}`}
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(account.email)}
    </span>
  );
}

function AccountName({
  account,
  revealed,
  onToggleReveal,
  className,
}: {
  readonly account: LimitAccount;
  readonly revealed: boolean;
  readonly onToggleReveal: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  if (account.email) {
    return (
      <button
        type="button"
        aria-label={gt`Toggle account email visibility`}
        aria-pressed={revealed}
        onClick={onToggleReveal}
        className={cn(
          "cursor-pointer truncate rounded-sm text-start text-sm font-medium text-foreground transition hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
          !revealed && "font-mono text-muted-foreground blur-xs select-none",
          className,
        )}
      >
        {revealed ? account.email : redactedPlaceholder(account.email)}
      </button>
    );
  }
  return (
    <span className={cn("truncate text-sm font-medium text-foreground", className)}>
      {account.displayName ?? account.sourceLabel ?? providerLabel(account)}
    </span>
  );
}

/** Rows are one toggle button, so the email follows the shared reveal toggle instead of nesting a button. */
function RowAccountName({
  account,
  revealed,
}: {
  readonly account: LimitAccount;
  readonly revealed: boolean;
}) {
  if (!account.email) {
    return (
      <span className="truncate text-xs font-medium text-foreground">
        {account.displayName ?? account.sourceLabel ?? providerLabel(account)}
      </span>
    );
  }
  return revealed ? (
    <span className="truncate text-xs font-medium text-foreground">{account.email}</span>
  ) : (
    <span className="truncate font-mono text-xs text-muted-foreground blur-xs select-none">
      {redactedPlaceholder(account.email)}
    </span>
  );
}

function ExpiryPill({ account, now }: { readonly account: LimitAccount; readonly now: number }) {
  const gt = useGT();
  const warning = getExpiryWarning(account.subscription, now);
  if (!warning || (!warning.isSoon && !warning.isExpired)) return null;
  const count = warning.daysRemaining;
  // Without an expiry the warning comes from the renewal date, which is not a lapse.
  const renews = !account.subscription?.expiresAt;
  if (warning.isExpired && renews) return null;
  const label = warning.isExpired
    ? gt`Expired`
    : renews
      ? count === 0
        ? gt`Renews today`
        : gt`${plural({ count: count }, { one: part`Renews in ${{ count }} day`, other: part`Renews in ${{ count }} days` })}`
      : count === 0
        ? gt`Expires today`
        : gt`${plural({ count: count }, { one: part`Expires in ${{ count }} day`, other: part`Expires in ${{ count }} days` })}`;
  return (
    <Badge size="sm" variant={warning.isExpired ? "error" : renews ? "info" : "warning"}>
      {label}
    </Badge>
  );
}

function severityFillClass(severity: QuotaSeverity): string | undefined {
  if (severity === "danger") return "bg-destructive";
  if (severity === "warning") return "bg-warning";
  return undefined;
}

function severityTextClass(severity: QuotaSeverity): string {
  if (severity === "danger") return "text-destructive-foreground";
  if (severity === "warning") return "text-warning-foreground";
  return "text-foreground";
}

function RemainingBar({
  remaining,
  color,
  size,
}: {
  readonly remaining: number;
  readonly color: string;
  readonly size: "wide" | "mini";
}) {
  const severity = getQuotaSeverity(remaining);
  const fill = severityFillClass(severity);
  return (
    <div
      aria-hidden
      className={cn(
        "relative w-full overflow-hidden rounded-full bg-muted",
        size === "wide" ? "h-2.5" : "h-1.5",
      )}
    >
      {remaining > 0 ? (
        <div
          className={cn("absolute inset-y-0 left-0 rounded-full", fill)}
          style={{ width: `${remaining}%`, ...(fill ? {} : { backgroundColor: color }) }}
        />
      ) : null}
    </div>
  );
}

function PaceLine({
  window,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m);
  const paceLabel =
    pace === "ahead"
      ? gt`Ahead of pace`
      : pace === "under"
        ? gt`Under pace`
        : pace === "on"
          ? gt`On pace`
          : null;
  const parts = [
    paceLabel,
    timeLeft === null ? null : gt`even pace ${{ timeLeft }}% left by now`,
    resetsIn,
  ].filter((part): part is string => Boolean(part));
  if (parts.length === 0) return null;
  return (
    <p className="flex items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
      {pace ? <PaceIcon pace={pace} /> : null}
      <span>{parts.join(" · ")}</span>
    </p>
  );
}

function ErrorNotice({
  account,
  onRetry,
  refreshing,
}: {
  readonly account: LimitAccount;
  readonly onRetry: (() => void) | undefined;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warning/8 px-3 py-2 text-xs text-warning-foreground dark:bg-warning/16"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 break-words">
          {accountErrorMessage(account) ?? gt`Quota data is unavailable.`}
        </span>
      </span>
      {onRetry ? (
        <Button size="xs" variant="outline" disabled={refreshing} onClick={onRetry}>
          {refreshing ? gt`Retrying…` : gt`Retry`}
        </Button>
      ) : null}
    </div>
  );
}

const READ_ONLY_RESET_INPUT = { instanceId: "" as ProviderInstanceId };

function ResetCreditsReadOnly({
  credits,
  now,
}: {
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
}) {
  const m = useMessages();
  const choices = resetCreditChoices(credits, READ_ONLY_RESET_INPUT, now, false, m);
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {choices.map((choice) => (
        <div key={choice.key} className="flex items-center gap-1.5 tabular-nums">
          <TicketIcon className="size-3.5 shrink-0" aria-hidden />
          <span>{choice.summary}</span>
        </div>
      ))}
    </div>
  );
}

function ResetCreditsBadge({
  credits,
  now,
}: {
  readonly credits: ServerProviderResetCredits | undefined;
  readonly now: number;
}) {
  const m = useMessages();
  if (!credits || credits.availableCount <= 0) return null;
  const summary = resetCreditChoices(credits, READ_ONLY_RESET_INPUT, now, false, m)[0]?.summary;
  const badge = (
    <Badge size="sm" variant="info" aria-label={summary}>
      <TicketIcon className="size-3 shrink-0" aria-hidden />
      <span className="tabular-nums">{credits.availableCount}</span>
    </Badge>
  );
  return summary ? (
    <Tooltip>
      <TooltipTrigger render={badge} />
      <TooltipPopup>{summary}</TooltipPopup>
    </Tooltip>
  ) : (
    badge
  );
}

/** Everything one account reports: identity, every window with pace, credits and subscription. */
function AccountAuditCard({
  account,
  now,
  emailsRevealed,
  onToggleEmailsRevealed,
  onRetry,
  refreshing,
  embedded = false,
  poolRows,
  poolActions,
}: {
  readonly account: LimitAccount;
  readonly poolRows: readonly AccountPoolRow[];
  readonly poolActions: ReactNode;
  readonly now: number;
  readonly emailsRevealed: boolean;
  readonly onToggleEmailsRevealed: () => void;
  readonly onRetry: (() => void) | undefined;
  readonly refreshing: boolean;
  readonly embedded?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const color = barColor(account.driver);
  const plan = accountPlan(account);
  const windows = measuredWindows(account, now);
  const errored = isAccountInErrorState(account);
  const subscription = account.subscription;
  const source = accountSource(account);
  const expiresAt = formatCmaDate(subscription?.expiresAt, timestampFormat);
  const renewsAt = formatCmaDate(subscription?.renewsAt, timestampFormat);
  const billingPeriod = formatCmaBillingPeriod(subscription?.billingPeriod);
  const subscriptionParts = [
    subscription?.active === false ? gt`Inactive` : null,
    expiresAt ? gt`Expires ${{ date: expiresAt }}` : null,
    renewsAt
      ? subscription?.willRenew === false
        ? gt`Ends ${{ date: renewsAt }}`
        : gt`Renews ${{ date: renewsAt }}`
      : null,
    billingPeriod ?? null,
  ].filter((part): part is string => Boolean(part));
  return (
    <article
      className={cn(
        "flex flex-col gap-3 rounded-lg p-4",
        embedded ? "bg-muted/40" : "border border-border/60",
      )}
    >
      <header className="flex flex-wrap items-center gap-2">
        <AccountAvatar account={account} />
        <AccountName
          account={account}
          revealed={emailsRevealed}
          onToggleReveal={onToggleEmailsRevealed}
          className="min-w-0"
        />
        {plan ? (
          <Badge size="sm" variant="secondary">
            {plan}
          </Badge>
        ) : null}
        {!embedded ? <AccountPoolBadges rows={poolRows} current={account.current} /> : null}
        {account.enabled === false ? (
          <Badge size="sm" variant="secondary">
            {gt`Disabled`}
          </Badge>
        ) : null}
        <ExpiryPill account={account} now={now} />
      </header>

      {errored ? (
        <ErrorNotice account={account} onRetry={onRetry} refreshing={refreshing} />
      ) : account.sourceError ? (
        <p role="status" className="text-xs text-warning-foreground">
          {gt`Showing the last known quota data: ${{ error: accountErrorMessage(account) ?? "" }}`}
        </p>
      ) : null}

      {windows.length > 0 ? (
        <div className="grid gap-3">
          {windows.map((window) => {
            const remaining = remainingPercent(window);
            return (
              <div key={`${window.kind}:${window.id}`} className="grid gap-1.5">
                <div className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="text-muted-foreground">{window.label}</span>
                  <span
                    className={cn(
                      "font-medium tabular-nums",
                      severityTextClass(getQuotaSeverity(remaining)),
                    )}
                  >
                    {gt`${{ remaining }}% left`}
                  </span>
                </div>
                <RemainingBar remaining={remaining} color={color} size="wide" />
                <PaceLine window={window} now={now} />
              </div>
            );
          })}
        </div>
      ) : errored ? null : (
        <p className="text-xs text-muted-foreground">{gt`No quota windows`}</p>
      )}

      {account.redeem && account.limits.resetCredits ? (
        <ResetCredits
          environmentId={account.redeem.environmentId}
          input={account.redeem.input}
          credits={account.limits.resetCredits}
          now={now}
          showWhenEmpty
        />
      ) : account.limits.resetCredits ? (
        <ResetCreditsReadOnly credits={account.limits.resetCredits} now={now} />
      ) : null}

      {poolActions}

      <footer className="flex flex-wrap gap-x-4 gap-y-1 border-t border-border/60 pt-3 text-2xs text-muted-foreground">
        {subscriptionParts.length > 0 ? <span>{subscriptionParts.join(" · ")}</span> : null}
        {source ? <span>{gt`Via ${{ source }}`}</span> : null}
        {account.limits.checkedAt && (!errored || windows.length > 0) ? (
          <span>
            {gt`Updated ${{
              time: formatUpcomingTimestamp(
                account.limits.checkedAt,
                timestampFormat,
                now,
                undefined,
                m,
              ),
            }}`}
          </span>
        ) : null}
      </footer>
    </article>
  );
}

function MiniWindow({
  column,
  window,
  color,
}: {
  readonly column: "5h" | "7d";
  readonly window: ServerProviderUsageWindow | null | undefined;
  readonly color: string;
}) {
  if (!window) {
    return <span className="text-2xs text-muted-foreground">-</span>;
  }
  const remaining = remainingPercent(window);
  const label = quotaWindowShortLabel(window);
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span
        className={cn(
          "text-2xs font-medium tabular-nums",
          severityTextClass(getQuotaSeverity(remaining)),
        )}
      >
        {label === column ? "" : `${label} `}
        {remaining}%
      </span>
      <RemainingBar remaining={remaining} color={color} size="mini" />
    </span>
  );
}

const MATRIX_COLUMNS =
  "grid-cols-[minmax(0,1fr)_4rem_4rem_1rem] sm:grid-cols-[minmax(0,1fr)_6.5rem_6.5rem_7rem_1rem]";

function formatPoolReset(
  pool: MatrixQuotaPool,
  timestampFormat: Parameters<typeof formatUpcomingTimestamp>[1],
  now: number,
  m: ReturnType<typeof useMessages>,
): string | null {
  if (!pool.nextReset) return null;
  return formatUpcomingTimestamp(
    new Date(pool.nextReset.atMs).toISOString(),
    timestampFormat,
    now,
    undefined,
    m,
  );
}

function MatrixRow({
  account,
  now,
  emailsRevealed,
  expanded,
  idlest,
  winningPoolIds,
  poolRows,
  onToggle,
  onRetry,
  refreshing,
}: {
  readonly account: LimitAccount;
  readonly now: number;
  readonly emailsRevealed: boolean;
  readonly expanded: boolean;
  readonly idlest: boolean;
  readonly winningPoolIds: ReadonlySet<string>;
  readonly poolRows: readonly AccountPoolRow[];
  readonly onToggle: () => void;
  readonly onRetry: (() => void) | undefined;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const color = barColor(account.driver);
  const plan = accountPlan(account);
  const errored = isAccountInErrorState(account);
  const summary = summarizeAccountQuota(account, now);
  const showWarningWithQuota =
    errored && summary.pools.some((pool) => pool.fiveHour || pool.sevenDay || pool.fallbackWindow);
  const errorOnly = errored && !showWarningWithQuota;
  const stale =
    now - Date.parse(account.limits.checkedAt) > QUOTA_READING_FRESH_MS || !!account.sourceError;
  const stamp = errorOnly ? null : (
    <span className="text-2xs text-muted-foreground">
      {stale ? "⚠ " : ""}
      {gt`Updated ${{ time: formatUpcomingTimestamp(account.limits.checkedAt, timestampFormat, now, undefined, m) }}`}
    </span>
  );
  const isMultiPool = summary.pools.length > 1 || summary.pools.some((pool) => pool.label !== null);
  const singlePool = summary.pools[0];
  const singleNextReset = singlePool ? formatPoolReset(singlePool, timestampFormat, now, m) : null;
  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-md pe-1",
        idlest && !expanded && "bg-success/6",
        expanded && "bg-muted/60",
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className={cn(
          "min-w-0 flex-1 cursor-pointer rounded-md px-2 py-2 text-start outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isMultiPool && !errorOnly
            ? "flex flex-col gap-1.5"
            : cn("grid items-center gap-x-3", MATRIX_COLUMNS),
        )}
      >
        {isMultiPool && !errorOnly ? (
          <>
            <span className={cn("grid w-full items-center gap-x-3", MATRIX_COLUMNS)}>
              <span className="col-span-3 flex min-w-0 flex-col gap-1 sm:col-span-4">
                <span className="flex min-w-0 items-center gap-2">
                  <AccountAvatar account={account} />
                  <RowAccountName account={account} revealed={emailsRevealed} />
                  {plan ? (
                    <Badge size="sm" variant="secondary" className="hidden md:inline-flex">
                      {plan}
                    </Badge>
                  ) : null}
                  <ExpiryPill account={account} now={now} />
                  <ResetCreditsBadge credits={account.limits.resetCredits} now={now} />
                </span>
                <span className="flex flex-wrap gap-1 empty:hidden">
                  <AccountPoolBadges rows={poolRows} current={account.current} />
                  {stamp}
                  {showWarningWithQuota ? (
                    <span className="text-2xs text-warning-foreground">
                      {accountErrorMessage(account)}
                    </span>
                  ) : null}
                </span>
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-4 text-muted-foreground transition-transform",
                  expanded && "rotate-180",
                )}
              />
            </span>
            {summary.pools.map((pool) => {
              const poolReset = formatPoolReset(pool, timestampFormat, now, m);
              const isWinner = winningPoolIds.has(pool.id);
              return (
                <span
                  key={pool.id}
                  className={cn(
                    "grid w-full items-center gap-x-3 rounded-sm py-0.5",
                    MATRIX_COLUMNS,
                    isWinner && !expanded && "bg-success/8",
                  )}
                >
                  <span className="truncate ps-7 text-2xs text-muted-foreground">
                    {pool.label ?? pool.id}
                  </span>
                  <MiniWindow
                    column="5h"
                    window={pool.fiveHour ?? pool.fallbackWindow}
                    color={color}
                  />
                  <MiniWindow column="7d" window={pool.sevenDay} color={color} />
                  <span className="hidden truncate text-2xs text-muted-foreground tabular-nums sm:block">
                    {poolReset ?? "-"}
                  </span>
                  <span />
                </span>
              );
            })}
          </>
        ) : (
          <>
            <span className="flex min-w-0 flex-col gap-1">
              <span className="flex min-w-0 items-center gap-2">
                <AccountAvatar account={account} />
                <RowAccountName account={account} revealed={emailsRevealed} />
                {plan ? (
                  <Badge size="sm" variant="secondary" className="hidden md:inline-flex">
                    {plan}
                  </Badge>
                ) : null}
                <ExpiryPill account={account} now={now} />
                <ResetCreditsBadge credits={account.limits.resetCredits} now={now} />
              </span>
              <span className="flex flex-wrap gap-1 empty:hidden">
                <AccountPoolBadges rows={poolRows} current={account.current} />
                {stamp}
                {showWarningWithQuota ? (
                  <span className="text-2xs text-warning-foreground">
                    {accountErrorMessage(account)}
                  </span>
                ) : null}
              </span>
            </span>
            {errorOnly ? (
              <span className="col-span-2 flex min-w-0 items-center gap-1.5 text-2xs text-warning-foreground sm:col-span-3">
                <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate">
                  {accountErrorMessage(account) ?? gt`Quota data is unavailable.`}
                </span>
              </span>
            ) : (
              <>
                <MiniWindow
                  column="5h"
                  window={singlePool?.fiveHour ?? singlePool?.fallbackWindow}
                  color={color}
                />
                <MiniWindow column="7d" window={singlePool?.sevenDay} color={color} />
                <span className="hidden truncate text-2xs text-muted-foreground tabular-nums sm:block">
                  {singleNextReset ?? "-"}
                </span>
              </>
            )}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-4 text-muted-foreground transition-transform",
                expanded && "rotate-180",
              )}
            />
          </>
        )}
      </button>
      {errored && onRetry ? (
        <Button size="xs" variant="outline" disabled={refreshing} onClick={onRetry}>
          {refreshing ? gt`Retrying…` : gt`Retry`}
        </Button>
      ) : null}
    </div>
  );
}

function SortSelect({
  value,
  onChange,
}: {
  readonly value: AccountSortMode;
  readonly onChange: (mode: AccountSortMode) => void;
}) {
  const gt = useGT();
  const labels: Record<AccountSortMode, string> = {
    idlest: gt`Most available`,
    soonestReset: gt`Soonest reset`,
    soonestExpiry: gt`Soonest expiry`,
    fixed: gt`Fixed order`,
  };
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (isSortMode(next)) onChange(next);
      }}
    >
      <SelectTrigger aria-label={gt`Sort accounts`} size="xs" className="w-36 min-w-0">
        <SelectValue>{labels[value]}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {SORT_MODES.map((mode) => (
          <SelectItem key={mode} value={mode}>
            {labels[mode]}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function IdlestSummary({
  winners,
  emailsRevealed,
  onToggleEmailsRevealed,
}: {
  readonly winners: readonly PoolAvailabilityWinner[];
  readonly emailsRevealed: boolean;
  readonly onToggleEmailsRevealed: () => void;
}) {
  const gt = useGT();
  if (winners.length === 0) return null;
  const label7d = gt`7d`;
  return (
    <>
      {winners.map((winner) => (
        <Badge key={winner.poolId} size="sm" variant="success" className="max-w-full">
          <span>
            {winner.poolLabel
              ? `${gt`Most available:`} ${winner.poolLabel} ·`
              : gt`Most available:`}
          </span>
          <AccountName
            account={winner.account}
            revealed={emailsRevealed}
            onToggleReveal={onToggleEmailsRevealed}
            className="min-w-0 text-xs text-success-foreground"
          />
          {winner.fiveHourRemaining !== null ? (
            <span className="tabular-nums">
              {gt`(5h ${{ remaining: winner.fiveHourRemaining }}%)`}
              {winner.sevenDayRemaining !== null
                ? ` · ${label7d} ${winner.sevenDayRemaining}%`
                : ""}
            </span>
          ) : winner.sevenDayRemaining !== null ? (
            <span className="tabular-nums">
              {gt`(7d ${{ remaining: winner.sevenDayRemaining }}%)`}
            </span>
          ) : null}
        </Badge>
      ))}
    </>
  );
}

function GroupHeading({ group }: { readonly group: ProviderAccountGroup }) {
  const label = providerLabel(group);
  return (
    <span className="flex items-center gap-2 text-sm font-medium text-foreground">
      <ProviderInstanceIcon
        driverKind={group.driver}
        displayName={label}
        indicatorBackground="var(--background)"
        className="size-5"
        iconClassName="size-4 text-foreground/80"
      />
      {label}
    </span>
  );
}

function MatrixGroup({
  group,
  now,
  emailsRevealed,
  onToggleEmailsRevealed,
  sortMode,
  onSortModeChange,
  initialExpandedAccountKey,
  onRetry,
  refreshing,
}: {
  readonly group: ProviderAccountGroup;
  readonly now: number;
  readonly emailsRevealed: boolean;
  readonly onToggleEmailsRevealed: () => void;
  readonly sortMode: AccountSortMode;
  readonly onSortModeChange: (mode: AccountSortMode) => void;
  readonly initialExpandedAccountKey: string | undefined;
  readonly onRetry: (() => void) | undefined;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const matchedDeepLinkKey = group.accounts.some(
    (account) => account.key === initialExpandedAccountKey,
  )
    ? (initialExpandedAccountKey ?? null)
    : null;
  const [expandedKey, setExpandedKey] = useState<string | null>(() => matchedDeepLinkKey);
  const [prevDeepLinkKey, setPrevDeepLinkKey] = useState<string | null>(() => matchedDeepLinkKey);
  if (matchedDeepLinkKey !== prevDeepLinkKey) {
    setPrevDeepLinkKey(matchedDeepLinkKey);
    if (matchedDeepLinkKey !== null) {
      setExpandedKey(matchedDeepLinkKey);
    }
  }
  const deepLinkedRef = useRef<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the account a composer link opened into view when deep-linked
  useEffect(() => {
    if (matchedDeepLinkKey !== null) {
      deepLinkedRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [matchedDeepLinkKey]);
  const accounts = sortProviderAccounts(group.accounts, sortMode, now);
  const pools = useAccountPools(group.accounts, group.driver, refreshing);
  const quotaPools = accounts.flatMap((account) => summarizeAccountQuota(account, now).pools);
  const columnHeaders = (
    <div
      aria-hidden
      className={cn(
        "grid gap-x-3 px-2 text-3xs font-medium tracking-wide text-muted-foreground uppercase",
        MATRIX_COLUMNS,
        "me-1",
      )}
    >
      <span>{gt`Account`}</span>
      <span>{quotaPools.some((pool) => pool.fiveHour) ? gt`5h` : null}</span>
      <span>{quotaPools.some((pool) => pool.sevenDay) ? gt`7d` : null}</span>
      <span className="hidden sm:block">{gt`Next reset`}</span>
      <span />
    </div>
  );
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <GroupHeading group={group} />
          <Badge size="sm" variant="secondary">
            {gt`${plural({ count: group.accounts.length }, { one: part`${{ count: group.accounts.length }} account`, other: part`${{ count: group.accounts.length }} accounts` })}`}
          </Badge>
          {group.poolWinners.length > 0 ? (
            <IdlestSummary
              winners={group.poolWinners}
              emailsRevealed={emailsRevealed}
              onToggleEmailsRevealed={onToggleEmailsRevealed}
            />
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {group.accounts.some((account) => Boolean(account.email)) ? (
            <Button
              size="icon-xs"
              variant="outline"
              aria-label={gt`Toggle account email visibility`}
              aria-pressed={emailsRevealed}
              onClick={onToggleEmailsRevealed}
            >
              {emailsRevealed ? (
                <EyeOffIcon className="size-3.5" aria-hidden />
              ) : (
                <EyeIcon className="size-3.5" aria-hidden />
              )}
            </Button>
          ) : null}
          <SortSelect value={sortMode} onChange={onSortModeChange} />
        </div>
      </div>
      <AccountPoolToolbar pools={pools} driverKind={group.driver} />
      <div className="flex flex-col gap-0.5 rounded-lg border border-border/60 p-1.5">
        {columnHeaders}
        {accounts.map((account) => {
          const expanded = expandedKey === account.key;
          const winningPoolIds = new Set(
            group.poolWinners
              .filter((winner) => winner.account.key === account.key)
              .map((winner) => winner.poolId),
          );
          const poolRows = getAccountPoolRows(account, pools, now);
          return (
            <div
              key={account.key}
              ref={account.key === initialExpandedAccountKey ? deepLinkedRef : undefined}
              className="flex flex-col gap-1"
            >
              <MatrixRow
                account={account}
                now={now}
                emailsRevealed={emailsRevealed}
                expanded={expanded}
                idlest={group.poolWinners.length <= 1 && winningPoolIds.size > 0}
                winningPoolIds={winningPoolIds}
                poolRows={poolRows}
                onToggle={() => setExpandedKey(expanded ? null : account.key)}
                onRetry={onRetry}
                refreshing={refreshing}
              />
              {expanded ? (
                <AccountAuditCard
                  account={account}
                  now={now}
                  emailsRevealed={emailsRevealed}
                  onToggleEmailsRevealed={onToggleEmailsRevealed}
                  onRetry={onRetry}
                  refreshing={refreshing}
                  poolRows={poolRows}
                  poolActions={
                    <AccountPoolActions rows={poolRows} pools={pools} driverKind={group.driver} />
                  }
                  embedded
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function SingleAccountGroup({
  group,
  now,
  emailsRevealed,
  onToggleEmailsRevealed,
  onRetry,
  refreshing,
}: {
  readonly group: ProviderAccountGroup;
  readonly now: number;
  readonly emailsRevealed: boolean;
  readonly onToggleEmailsRevealed: () => void;
  readonly onRetry: (() => void) | undefined;
  readonly refreshing: boolean;
}) {
  const pools = useAccountPools(group.accounts, group.driver, refreshing);
  const [account] = group.accounts;
  if (!account) return null;
  const poolRows = getAccountPoolRows(account, pools, now);
  return (
    <section className="flex flex-col gap-3">
      <GroupHeading group={group} />
      <AccountPoolToolbar pools={pools} driverKind={group.driver} />
      <AccountAuditCard
        account={account}
        poolRows={poolRows}
        poolActions={<AccountPoolActions rows={poolRows} pools={pools} driverKind={group.driver} />}
        now={now}
        emailsRevealed={emailsRevealed}
        onToggleEmailsRevealed={onToggleEmailsRevealed}
        onRetry={onRetry}
        refreshing={refreshing}
      />
    </section>
  );
}

/** CMA serves cached reads, so say so when a manual refresh came back unchanged. */
function useCmaRefreshHint(accounts: readonly LimitAccount[], refreshing: boolean): boolean {
  const sourceReadAt = cmaSourceReadAt(selectCmaUsageAccounts(accounts));
  const previousReadAt = useRef<string | undefined>(undefined);
  const hintReadAt = useRef<string | undefined>(undefined);
  const [showHint, setShowHint] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the completed manual refresh result while this section is mounted
  useEffect(() => {
    if (refreshing) {
      if (previousReadAt.current === undefined) previousReadAt.current = sourceReadAt;
      return;
    }
    if (previousReadAt.current !== undefined) {
      const show = shouldShowCmaRefreshHint(previousReadAt.current, sourceReadAt, true);
      setShowHint(show);
      hintReadAt.current = show ? sourceReadAt : undefined;
      previousReadAt.current = undefined;
    } else if (showHint && hintReadAt.current !== sourceReadAt) {
      setShowHint(false);
      hintReadAt.current = undefined;
    }
  }, [refreshing, sourceReadAt, showHint]);
  return showHint;
}

export function UsageAccountMatrixSection({
  accounts,
  now,
  initialExpandedAccountKey,
  onRetry,
  refreshing = false,
}: {
  readonly accounts: readonly LimitAccount[];
  readonly now: number;
  readonly initialExpandedAccountKey?: string | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly refreshing?: boolean;
}) {
  const gt = useGT();
  const [sortPreferences, setSortPreferences] = useLocalStorage(
    SORT_STORAGE_KEY,
    NO_SORT_PREFERENCES,
    SortPreferencesSchema,
  );
  const [savedReveal, setEmailsRevealed] = useLocalStorage(
    EMAIL_REVEAL_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const emailsRevealed = !useClientSettings().broadcastMode && savedReveal;
  const toggleEmailsRevealed = () => setEmailsRevealed((previous) => !previous);
  const showCmaHint = useCmaRefreshHint(accounts, refreshing);
  const groups = groupAccountsByProvider(accounts, now);
  if (groups.length === 0) return null;
  return (
    <div className="flex flex-col gap-8">
      {showCmaHint ? (
        <p role="status" className="text-xs text-muted-foreground">
          {gt`CMA can read account data at most once a minute`}
        </p>
      ) : null}
      {groups.map((group) =>
        group.mode === "single" ? (
          <SingleAccountGroup
            key={group.driver}
            group={group}
            now={now}
            emailsRevealed={emailsRevealed}
            onToggleEmailsRevealed={toggleEmailsRevealed}
            onRetry={onRetry}
            refreshing={refreshing}
          />
        ) : (
          <MatrixGroup
            key={group.driver}
            group={group}
            now={now}
            emailsRevealed={emailsRevealed}
            onToggleEmailsRevealed={toggleEmailsRevealed}
            sortMode={sortPreferences[group.driver] ?? "idlest"}
            onSortModeChange={(mode) =>
              setSortPreferences((previous) => ({ ...previous, [group.driver]: mode }))
            }
            initialExpandedAccountKey={initialExpandedAccountKey}
            onRetry={onRetry}
            refreshing={refreshing}
          />
        ),
      )}
    </div>
  );
}
