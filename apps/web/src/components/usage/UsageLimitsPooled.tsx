import {
  CHATGPT_USAGE_URL,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { T, useGT, useMessages } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { AlertTriangleIcon, ChevronRightIcon, ExternalLinkIcon, TicketIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  formatFullTimestamp,
  formatUpcomingTimestamp,
  parseTimestampDate,
} from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";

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

function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt("Account {initials}", { initials: accountInitials(email) })}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function CmaValue({ value }: { readonly value: string | boolean | undefined }) {
  const gt = useGT();
  if (value === undefined) return <span className="text-muted-foreground">{gt("Unknown")}</span>;
  if (typeof value === "boolean") return value ? gt("Yes") : gt("No");
  return value;
}

// Subscription dates are calendar days, so unlike reset times they must never collapse to time-only.
function formatCmaDate(
  isoDate: string | undefined,
  timestampFormat: TimestampFormat,
): string | undefined {
  return isoDate && parseTimestampDate(isoDate)
    ? formatFullTimestamp(isoDate, timestampFormat)
    : undefined;
}

function CmaRow({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function CmaAccountCard({
  account,
  now,
}: {
  readonly account: LimitAccount;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const subscription = account.subscription;
  const plan =
    account.plan ??
    subscription?.planDisplayName ??
    subscription?.planType ??
    subscription?.subscriptionPlan;
  const status = account.sourceError
    ? gt("Stale")
    : account.limits.unavailable
      ? gt("Unavailable")
      : null;
  return (
    <article className="flex flex-col gap-3 rounded-xl border border-border/60 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-medium text-foreground">
            {account.displayName ?? account.key.split(":").at(-1) ?? account.key}
          </h3>
          {account.email ? (
            <RedactedSensitiveText
              value={account.email}
              ariaLabel={gt("Toggle account email visibility")}
              revealTooltip={gt("Click to reveal email")}
              hideTooltip={gt("Click to hide email")}
              className="mt-0.5"
            />
          ) : null}
          <p className="mt-0.5 text-2xs text-muted-foreground">{account.key}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-2xs">
          <span className="rounded-full border px-2 py-0.5">
            {account.enabled ? gt("Enabled") : gt("Disabled")}
          </span>
          {account.current !== undefined ? (
            <span className="rounded-full border px-2 py-0.5">
              {account.current ? gt("Current") : gt("Not current")}
            </span>
          ) : null}
          {status ? (
            <span className="rounded-full border border-warning/50 px-2 py-0.5 text-warning">
              {status}
            </span>
          ) : null}
        </div>
      </div>
      {account.sourceError ? (
        <p role="status" className="text-xs text-warning-foreground">
          {account.sourceError}
        </p>
      ) : null}

      <div className="grid gap-x-6 gap-y-1 text-xs md:grid-cols-2">
        <CmaRow label={gt("Plan", { $context: "subscription plan" })}>
          <CmaValue value={plan} />
        </CmaRow>
        <CmaRow label={gt("Observed")}>
          {formatUpcomingTimestamp(account.limits.checkedAt, timestampFormat, now, undefined, m)}
        </CmaRow>
        {account.limits.windows.map((window) => (
          <CmaRow key={window.id} label={window.label}>
            <span>{gt("{remaining}% left", { remaining: remainingPercent(window) })}</span>
            {window.resetsAt ? (
              <span className="text-muted-foreground">
                {gt(" · resets {time}", {
                  time: formatUpcomingTimestamp(
                    window.resetsAt,
                    timestampFormat,
                    now,
                    undefined,
                    m,
                  ),
                })}
              </span>
            ) : null}
          </CmaRow>
        ))}
      </div>

      <div className="grid gap-x-6 gap-y-1 border-t border-border/60 pt-3 text-xs md:grid-cols-2">
        <CmaRow label={gt("Subscription status")}>
          {subscription?.active === undefined ? (
            <CmaValue value={undefined} />
          ) : subscription.active ? (
            gt("Active")
          ) : (
            gt("Inactive")
          )}
        </CmaRow>
        <CmaRow label={gt("Subscription expiry")}>
          <CmaValue value={formatCmaDate(subscription?.expiresAt, timestampFormat)} />
        </CmaRow>
        <CmaRow label={gt("Renewal time")}>
          <CmaValue value={formatCmaDate(subscription?.renewsAt, timestampFormat)} />
        </CmaRow>
        <CmaRow label={gt("Renewal status")}>
          {subscription?.willRenew === undefined ? (
            <CmaValue value={undefined} />
          ) : subscription.willRenew ? (
            gt("Renews")
          ) : (
            gt("Does not renew")
          )}
        </CmaRow>
        <CmaRow label={gt("Billing period")}>
          <CmaValue value={subscription?.billingPeriod} />
        </CmaRow>
      </div>
    </article>
  );
}

function CmaAccountsSection({
  accounts,
  now,
  view,
  collapsed = false,
  onToggle,
  nested = false,
}: {
  readonly accounts: readonly LimitAccount[];
  readonly now: number;
  readonly view: CmaUsageView;
  readonly collapsed?: boolean;
  readonly onToggle?: () => void;
  readonly nested?: boolean;
}) {
  const gt = useGT();
  const cmaAccounts = accounts.filter((account) => account.sourceKind === "cma");
  if (cmaAccounts.length === 0) return null;
  const body =
    view === "chart" ? (
      <CmaAccountsChart accounts={cmaAccounts} now={now} />
    ) : (
      <div className="grid gap-3">
        {cmaAccounts.map((account) => (
          <CmaAccountCard key={account.key} account={account} now={now} />
        ))}
      </div>
    );
  if (!onToggle) {
    return (
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-foreground">{gt("CMA accounts")}</h2>
        {body}
      </section>
    );
  }
  return (
    <section
      className={cn(
        "overflow-hidden rounded-xl border border-border/60",
        nested ? "bg-background/60" : "bg-card/40",
      )}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-start transition-colors hover:bg-muted/40"
      >
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <ChevronRightIcon
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              !collapsed && "rotate-90",
            )}
            aria-hidden="true"
          />
          <span>{gt("CMA accounts")}</span>
          <span className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] font-normal text-muted-foreground tabular-nums">
            {cmaAccounts.length}
          </span>
        </span>
      </button>
      {!collapsed ? <div className="border-t border-border/60 p-4">{body}</div> : null}
    </section>
  );
}

export type CmaUsageView = "text" | "chart";

function CmaAccountsChart({
  accounts,
  now,
}: {
  readonly accounts: readonly LimitAccount[];
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (
    <div className="grid gap-3" aria-label={gt("CMA quota chart")}>
      {accounts.map((account) => {
        const subscription = account.subscription;
        const plan =
          account.plan ??
          subscription?.planDisplayName ??
          subscription?.planType ??
          subscription?.subscriptionPlan;
        const status = account.sourceError
          ? gt("Stale")
          : account.limits.unavailable
            ? gt("Unavailable")
            : null;
        return (
          <article key={account.key} className="rounded-xl border border-border/60 p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-medium text-foreground">
                  {account.displayName ?? account.key.split(":").at(-1) ?? account.key}
                </h3>
                <p className="mt-0.5 text-2xs text-muted-foreground">{account.key}</p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-2xs">
                <span className="rounded-full border px-2 py-0.5">
                  {account.enabled ? gt("Enabled") : gt("Disabled")}
                </span>
                {account.current !== undefined ? (
                  <span className="rounded-full border px-2 py-0.5">
                    {account.current ? gt("Current") : gt("Not current")}
                  </span>
                ) : null}
                {status ? (
                  <span className="rounded-full border border-warning/50 px-2 py-0.5 text-warning">
                    {status}
                  </span>
                ) : null}
              </div>
            </div>
            {account.sourceError ? (
              <p role="status" className="mt-2 text-xs text-warning-foreground">
                {account.sourceError}
              </p>
            ) : null}
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-2xs text-muted-foreground">
              <span>
                {gt("Plan", { $context: "subscription plan" })}: {plan ?? gt("Unknown")}
              </span>
              <span>
                {gt("Expires", { $context: "subscription expiry" })}:{" "}
                {formatCmaDate(subscription?.expiresAt, timestampFormat) ?? gt("Unknown")}
              </span>
            </div>
            <div className="mt-4 grid gap-3">
              {account.limits.windows.length === 0 ? (
                <p className="text-xs text-muted-foreground">{gt("No quota windows")}</p>
              ) : (
                account.limits.windows.map((window) => {
                  const remaining = remainingPercent(window);
                  return (
                    <div key={window.id} className="grid gap-1.5">
                      <div className="flex items-baseline justify-between gap-3 text-xs">
                        <span className="text-muted-foreground">{window.label}</span>
                        <span className="font-medium tabular-nums text-foreground">
                          {gt("{remaining}% left", { remaining })}
                        </span>
                      </div>
                      <div className="h-2 overflow-hidden rounded-full bg-muted">
                        <div
                          className={
                            remaining <= 10
                              ? "h-full rounded-full bg-error"
                              : remaining <= 30
                                ? "h-full rounded-full bg-warning"
                                : "h-full rounded-full bg-foreground"
                          }
                          style={{ width: `${remaining}%` }}
                        />
                      </div>
                      {window.resetsAt ? (
                        <span className="text-2xs text-muted-foreground">
                          {gt("Resets {time}", {
                            time: formatUpcomingTimestamp(
                              window.resetsAt,
                              timestampFormat,
                              now,
                              undefined,
                              m,
                            ),
                          })}
                        </span>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}

function SegmentPopover({
  account,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt("Toggle account email visibility")}
            revealTooltip={gt("Click to reveal email")}
            hideTooltip={gt("Click to hide email")}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt("Plan", { $context: "subscription plan" })}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt("Signed in")
                : gt("Via", { $context: "signed in through a source" })
            }
          >
            {where}
          </Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label={gt("Left", { $context: "remaining usage" })}>{remaining}%</Row>
        {window.resetsAt ? (
          <Row label={gt("Resets", { $context: "when the usage window resets" })}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt("Even pace")}>{gt("{timeLeft}% left by now", { timeLeft })}</Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt("Restores", { $context: "a reset credit restores part of the pool" })}>
            {gt("+{percent}% of pool", { percent: reset.restoresPercent })}
          </Row>
        ) : null}
      </div>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt("Using…") : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  return account.redeem ? (
    <RedeemableSegment account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentTriggers account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTriggers>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  const gt = useGT();
  return (
    <>
      <SegmentTriggers redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busy || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function SegmentTriggers({
  account,
  window,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  index,
  showAccountName,
}: SegmentPayload & {
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, reset, redeem };
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [segmentRef, paceMark] = usePaceMark(timeLeft);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const segmentLabel = [
    gt("{name}: {remaining}% left", {
      name:
        account.displayName ?? (account.email ? accountInitials(account.email) : account.driver),
      remaining,
    }),
    resetsIn,
    timeLeft === null ? null : gt("{timeLeft}% of the window left", { timeLeft }),
    credits
      ? gt(
          "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
          { count: credits },
        )
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            ref={segmentRef}
            type="button"
            style={{ gridColumn: index, gridRow: 1, ...paceMark?.gappedTrack }}
            aria-label={segmentLabel}
            className="relative h-5 min-w-0 cursor-pointer rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @2xl/pool:h-8"
          />
        }
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          {/* Clipped inside the rounded clip so the bar's own corners keep their antialiasing. */}
          <div className="absolute inset-0" style={paceMark?.gap}>
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-md opacity-35"
              style={{ width: `${remaining}%`, backgroundColor: color }}
            />
            {remaining < 100 && reset && refillPercent > 0 ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-20"
                style={{
                  width: `${Math.min(100 - remaining, refillPercent)}%`,
                  // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
                  backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
                  backgroundSize: "7px 7px",
                }}
              />
            ) : null}
          </div>
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
        <span
          aria-hidden
          className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-md text-3xs leading-none font-semibold text-foreground/80 tabular-nums @2xl/pool:hidden"
        >
          {index}
        </span>
        <div className="relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @2xl/pool:flex">
          {showAccountName ? (
            <AccountName
              account={account}
              className="min-w-0 truncate font-medium text-foreground"
            />
          ) : null}
          {/* A single-account bar repeats the headline percentage. */}
          {showAccountName ? (
            <span className="shrink-0 font-semibold text-foreground tabular-nums">
              {remaining}%
            </span>
          ) : null}
          {resetsIn || credits ? (
            <span className="ms-auto flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums">
              {refillIn ?? ""}
              {credits ? (
                <>
                  {resetsIn ? (
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                  ) : null}
                  <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
                    <TicketIcon className="size-3" aria-hidden />
                    {credits}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </div>
      </PopoverTrigger>
      <LegendRow payload={payload} color={color} now={now} index={index} />
    </>
  );
}

function LegendRow({
  payload,
  color,
  now,
  index,
}: {
  readonly payload: SegmentPayload;
  readonly color: string;
  readonly now: number;
  readonly index: number;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const { account, window } = payload;
  const remaining = remainingPercent(window);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      style={{ gridColumn: "1 / -1", gridRow: index + 1 }}
      render={<Button variant="ghost" size="compact" />}
      className="min-w-0 @2xl/pool:hidden"
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
        <span
          aria-hidden
          className="absolute inset-0 rounded-sm opacity-35"
          style={{ backgroundColor: color }}
        />
        <span className="sr-only">{`${gt("Segment")} `}</span>
        <span className="relative">{index}</span>
      </span>
      <AccountName account={account} className="min-w-0 truncate font-medium text-foreground" />
      <span className="shrink-0 font-semibold text-foreground tabular-nums">{remaining}%</span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        {resetsIn ?? ""}
        {credits ? (
          <>
            {resetsIn ? <span aria-hidden>·</span> : null}
            <span
              aria-hidden
              className="inline-flex items-center gap-0.5 font-semibold text-foreground"
            >
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
            <span className="sr-only">
              {gt(
                "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
                { count: credits },
              )}
            </span>
          </>
        ) : null}
      </span>
    </PopoverTrigger>
  );
}

function PoolBar({
  pool,
  color,
  now,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  const gt = useGT();
  return (
    <div className="@container/pool min-w-0">
      <div
        className="grid gap-x-1 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${pool.columns.length}, minmax(0, 1fr))` }}
      >
        {pool.columns.map((member, position) =>
          member.window ? (
            <PoolSegment
              key={member.account.key}
              account={member.account}
              window={member.window}
              reset={restores.get(member.account.key)}
              refillPercent={member.refillPercent}
              color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
              now={now}
              index={position + 1}
              showAccountName={pool.columns.length > 1}
            />
          ) : pool.kind === "monthly" && member.account.limits.zeroSpendCap ? (
            <div
              key={member.account.key}
              style={{ gridColumn: position + 1, gridRow: 1 }}
              className="flex h-5 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-dashed border-border text-3xs whitespace-nowrap text-muted-foreground @2xl/pool:h-8 @2xl/pool:justify-start @2xl/pool:px-2 @2xl/pool:text-xs"
            >
              <AccountName
                account={member.account}
                className="hidden min-w-0 truncate @2xl/pool:inline-flex"
              />
              {gt("$0 cap")}
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}

function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
}) {
  const nextRefill = pool.resets.find((reset) => reset.restoresPercent > 0);
  return (
    <div className="grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        {label !== null ? (
          <span className="text-sm font-medium text-foreground">{label ?? pool.label}</span>
        ) : null}
        <span className="flex items-baseline gap-2">
          <span className="text-3xl font-semibold text-foreground tabular-nums">
            {pool.remainingPercent}%
          </span>
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <span>
              <T context="remaining usage percentage">left</T>
            </span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </span>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs font-medium text-foreground tabular-nums">
            ↻ +{nextRefill.restoresPercent}%
          </span>
        ) : null}
      </div>
      <PoolBar pool={pool} color={color} now={now} />
      {description ? (
        <p className="text-xs text-muted-foreground md:col-span-2">{description}</p>
      ) : null}
    </div>
  );
}

const COLLAPSED_PROVIDERS_STORAGE_KEY = "t3.usage.limits.collapsedProviders.v1";

function readCollapsedProviders(): ReadonlySet<string> {
  try {
    const raw = globalThis.localStorage?.getItem(COLLAPSED_PROVIDERS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((entry): entry is string => typeof entry === "string"));
  } catch {
    return new Set();
  }
}

function writeCollapsedProviders(keys: ReadonlySet<string>) {
  try {
    globalThis.localStorage?.setItem(COLLAPSED_PROVIDERS_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // Ignore storage errors in restricted browsing contexts.
  }
}

function PoolSection({
  pool,
  now,
  collapsed,
  onToggle,
  children,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly children?: ReactNode;
}) {
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const m = useMessages();
  return (
    <section className="overflow-hidden rounded-xl border border-border/60 bg-card/30">
      <h2 className="m-0">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={onToggle}
          className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-start transition-colors hover:bg-muted/40"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <ChevronRightIcon
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform",
                !collapsed && "rotate-90",
              )}
              aria-hidden="true"
            />
            <ProviderInstanceIcon
              driverKind={pool.driver}
              displayName={label}
              indicatorBackground="var(--background)"
              className="size-5"
              iconClassName="size-4 text-foreground/80"
            />
            <span>{label}</span>
            {pool.accounts.length > 1 ? (
              <span className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] font-normal text-muted-foreground tabular-nums">
                {pool.accounts.length}
              </span>
            ) : null}
          </span>
          {collapsed ? (
            <span className="flex flex-wrap items-center justify-end gap-1.5">
              {windows.map((window) => {
                const details =
                  pool.driver === "cursor"
                    ? cursorUsageWindowDetails(window.id, pool, m)
                    : undefined;
                const windowLabel = details?.label ?? window.label;
                return (
                  <span
                    key={`${window.kind}:${window.id}`}
                    className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] font-normal text-muted-foreground tabular-nums"
                  >
                    <span>{windowLabel}</span>
                    <strong
                      className={cn(
                        "font-semibold",
                        window.remainingPercent <= 20 ? "text-amber-500" : "text-foreground",
                      )}
                    >
                      {window.remainingPercent}%
                    </strong>
                  </span>
                );
              })}
            </span>
          ) : null}
        </button>
      </h2>
      {!collapsed ? (
        <div className="flex flex-col gap-3 border-t border-border/60 p-4">
          {windows.map((window) => {
            const details =
              pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
            return (
              <PoolWindowCard
                key={`${window.kind}:${window.id}`}
                pool={window}
                color={color}
                now={now}
                label={details?.label}
                description={details?.description}
              />
            );
          })}
          {children}
        </div>
      ) : null}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
  cmaView = "text",
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly cmaView?: CmaUsageView;
}) {
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(readCollapsedProviders);
  const accounts = collectLimitAccounts(presentations);
  const cmaAccounts = accounts.filter((account) => account.sourceKind === "cma");
  const pools = collectLimitPools(accounts, now);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);

  const hasCodexPool = pools.some((pool) => pool.driver === "codex");
  const standaloneCma = !hasCodexPool && cmaAccounts.length > 0;
  const sectionKeys = [
    ...(standaloneCma ? ["cma"] : []),
    ...pools.map((pool) => String(pool.driver)),
  ];
  const singleSection = sectionKeys.length <= 1;
  const isSectionCollapsed = (key: string) => !singleSection && collapsedKeys.has(key);
  const toggleKey = (key: string) => {
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedProviders(next);
      return next;
    });
  };
  const allExpanded = sectionKeys.every((key) => !collapsedKeys.has(key));
  const toggleAll = () => {
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (allExpanded) {
        for (const key of sectionKeys) next.add(key);
      } else {
        for (const key of sectionKeys) next.delete(key);
      }
      writeCollapsedProviders(next);
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-5">
      {sectionKeys.length >= 2 ? (
        <div className="flex justify-end">
          <Button size="xs" variant="outline" onClick={toggleAll}>
            {allExpanded ? gt("Collapse all") : gt("Expand all")}
          </Button>
        </div>
      ) : null}
      {standaloneCma ? (
        <CmaAccountsSection
          accounts={cmaAccounts}
          now={now}
          view={cmaView}
          collapsed={isSectionCollapsed("cma")}
          onToggle={() => toggleKey("cma")}
        />
      ) : null}
      {cmaAccounts.length === 0 &&
      pools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {pools.map((pool) => (
          <Fragment key={pool.driver}>
            <PoolSection
              pool={pool}
              now={now}
              collapsed={isSectionCollapsed(String(pool.driver))}
              onToggle={() => toggleKey(String(pool.driver))}
            >
              {pool.driver === "codex" && cmaAccounts.length > 0 ? (
                <CmaAccountsSection
                  accounts={cmaAccounts}
                  now={now}
                  view={cmaView}
                  nested
                  collapsed={collapsedKeys.has("cma")}
                  onToggle={() => toggleKey("cma")}
                />
              ) : null}
            </PoolSection>
          </Fragment>
        ))}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              now={now}
            />
          ) : null
        }
      </Popover>
      {externalLinks.map((link) => (
        <section
          key={link.url}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              {link.url === CHATGPT_USAGE_URL ? (
                <p className="text-xs text-muted-foreground">
                  <T>View usage in ChatGPT with your connected account.</T>
                </p>
              ) : link.message ? (
                <p className="max-w-xl text-xs text-muted-foreground">{link.message}</p>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            {gt("Manage usage")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
