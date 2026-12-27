import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { type AccountPoolState } from "@t3tools/contracts/fork/accountPool";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  type ServerProviderUsageWindow,
  type UsageLimitSourceSubscription,
} from "@t3tools/contracts/providerUsageLimits";

import { mergeLimitAccountOrigins } from "./cmaUsage.ts";
import { type LimitAccountPoolTarget } from "./cmaUsage.ts";
import { redactUsageEmails } from "./cmaUsage.ts";
import { remainingPercent, type LimitAccount } from "../usageLimits.ts";

export type AccountSortMode = "idlest" | "soonestReset" | "soonestExpiry" | "fixed";

export type QuotaSeverity = "normal" | "warning" | "danger";

export interface ExpiryWarning {
  readonly expiresAt: string;
  readonly daysRemaining: number;
  readonly isSoon: boolean;
  readonly isExpired: boolean;
}

export interface MatrixQuotaPool {
  readonly id: string;
  readonly label: string | null;
  readonly fiveHour: ServerProviderUsageWindow | null;
  readonly sevenDay: ServerProviderUsageWindow | null;
  readonly fallbackWindow: ServerProviderUsageWindow | null;
  readonly nextReset: {
    readonly atMs: number;
    readonly windowId: string;
  } | null;
}

export interface AccountQuotaSummary {
  readonly pools: readonly MatrixQuotaPool[];
}

export interface PoolAvailabilityWinner {
  readonly poolId: string;
  readonly poolLabel: string | null;
  readonly account: LimitAccount;
  readonly fiveHourRemaining: number | null;
  readonly sevenDayRemaining: number | null;
}

export interface ProviderAccountGroup {
  readonly driver: ProviderDriverKind;
  readonly mode: "single" | "matrix";
  readonly accounts: readonly LimitAccount[];
  readonly idlestAccount: LimitAccount | undefined;
  readonly poolWinners: readonly PoolAvailabilityWinner[];
}

export function getAccountPoolEnvironments(accounts: readonly LimitAccount[]) {
  const environments = new Map<EnvironmentId, { label: string; hasCma: boolean }>();
  for (const account of accounts) {
    for (const target of account.poolTargets ?? []) {
      environments.set(target.environmentId, {
        label: target.environmentLabel,
        hasCma:
          target.accountKey.startsWith("cma:") ||
          environments.get(target.environmentId)?.hasCma === true,
      });
    }
  }
  return environments;
}

function getAccountPoolRow(
  target: LimitAccountPoolTarget,
  states: ReadonlyMap<EnvironmentId, { readonly state: AccountPoolState | undefined }>,
  now: number,
) {
  const state = states.get(target.environmentId)?.state;
  const entry = state?.accounts.find(({ key }) => key === target.accountKey);
  if (!state || !entry) return undefined;
  return {
    ...target,
    enabled: entry.enabled !== false,
    pinned: state.pinnedAccountKey === entry.key,
    excluded: entry.excluded === true || state.excludedAccountKeys.includes(entry.key),
    current: entry.current === true ? entry.kind : undefined,
    rateLimited:
      entry.rateLimited === true ||
      entry.windows.some(
        ({ usedPercent, resetsAt }) =>
          usedPercent >= 100 && (resetsAt === undefined || resetsAt > now),
      ),
  };
}

export type AccountPoolRow = NonNullable<ReturnType<typeof getAccountPoolRow>>;

export function getAccountPoolRows(
  account: LimitAccount,
  states: ReadonlyMap<EnvironmentId, { readonly state: AccountPoolState | undefined }>,
  now: number,
): AccountPoolRow[] {
  const rows: AccountPoolRow[] = [];
  for (const target of account.poolTargets ?? []) {
    if (
      rows.some(
        ({ environmentId, accountKey }) =>
          environmentId === target.environmentId && accountKey === target.accountKey,
      )
    )
      continue;
    const row = getAccountPoolRow(target, states, now);
    if (row) rows.push(row);
  }
  return rows;
}

export function getAccountPoolBadges(
  rows: readonly AccountPoolRow[],
  reportedCurrent: boolean | undefined,
) {
  const current =
    rows.some((row) => row.current === "cma") ||
    (reportedCurrent === true && !rows.some(({ accountKey }) => accountKey.startsWith("cma:")));
  return {
    current,
    active: !current && rows.some((row) => row.current === "instance"),
    pinned: rows.some((row) => row.pinned),
    excluded: rows.some((row) => row.excluded),
    rateLimited: rows.some((row) => row.rateLimited),
  };
}

export interface ComposerFiveHourQuota {
  readonly driver: ProviderDriverKind;
  readonly accountKey: string;
  readonly accountLabel: string;
  readonly windowKind: ServerProviderUsageWindow["kind"];
  readonly windowLabel: string;
  readonly remainingPercent: number;
  readonly resetsAt: string | undefined;
  readonly severity: QuotaSeverity;
  readonly idlestAccount:
    | {
        readonly accountKey: string;
        readonly label: string;
        readonly remainingPercent: number;
      }
    | undefined;
}

/**
 * Drivers whose accounts the Limits page shows as the account matrix. Cursor reports monthly
 * spend windows with their own labels and explanations, so it keeps the pooled window view.
 */
export function usesAccountMatrix(driver: ProviderDriverKind): boolean {
  return driver !== "cursor";
}

/** How long a quota reading counts as current. Codex Multi-Auth reads no account again sooner. */
export const QUOTA_READING_FRESH_MS = 5 * 60_000;

const MS_PER_DAY = 86_400_000;
const EXPIRY_WARNING_DAYS = 7;

export function getQuotaSeverity(remainingPct: number): QuotaSeverity {
  if (remainingPct < 10) return "danger";
  if (remainingPct < 30) return "warning";
  return "normal";
}

export function getComposerQuotaSeverity(remainingPct: number): QuotaSeverity {
  if (remainingPct < 5) return "danger";
  if (remainingPct < 20) return "warning";
  return "normal";
}

export function isAccountInErrorState(account: LimitAccount): boolean {
  if (account.limits.unavailable !== undefined) return true;
  return account.limits.windows.length === 0 && Boolean(account.sourceError);
}

export function accountErrorMessage(account: LimitAccount): string | undefined {
  const message =
    account.limits.unavailable?.message ||
    account.sourceError ||
    account.limits.unavailable?.reason;
  return message ? redactUsageEmails(message) : undefined;
}

const ANTIGRAVITY_POOL_ORDER = [
  "3p",
  "gemini",
  "gemini-argon",
  "gemini-carbon",
  "claude",
  "gpt",
] as const;

function antigravityWindowPool(window: ServerProviderUsageWindow): {
  readonly id: string;
  readonly label: string;
} {
  const id = window.id.toLowerCase();
  if (id === "3p" || id.startsWith("3p-")) {
    return { id: "3p", label: "Claude & GPT (shared)" };
  }
  if (id === "gemini-argon" || id.startsWith("gemini-argon-")) {
    return { id: "gemini-argon", label: "Gemini Argon" };
  }
  if (id === "gemini-carbon" || id.startsWith("gemini-carbon-")) {
    return { id: "gemini-carbon", label: "Gemini Carbon" };
  }
  if (id === "gemini" || id.startsWith("gemini-")) {
    return { id: "gemini", label: "Gemini" };
  }
  if (id === "claude" || id.startsWith("claude-")) {
    return { id: "claude", label: "Claude" };
  }
  if (id === "gpt" || id.startsWith("gpt-")) {
    return { id: "gpt", label: "GPT" };
  }
  return { id: window.id, label: window.label };
}

function selectFiveHourWindow(
  windows: readonly ServerProviderUsageWindow[],
): ServerProviderUsageWindow | null {
  return (
    windows.find((w) => w.kind === "session") ??
    windows.find(
      (w) => w.kind !== "weekly" && w.kind !== "monthly" && w.windowDurationMins === 300,
    ) ??
    null
  );
}

function selectSevenDayWindow(
  windows: readonly ServerProviderUsageWindow[],
  fiveHour: ServerProviderUsageWindow | null,
): ServerProviderUsageWindow | null {
  return (
    windows.find((w) => w.kind === "weekly" && !w.modelIds?.length && w.id !== fiveHour?.id) ??
    windows.find((w) => w.kind === "weekly" && w.id !== fiveHour?.id) ??
    windows.find(
      (w) =>
        w.kind !== "session" &&
        w.kind !== "monthly" &&
        w.id !== fiveHour?.id &&
        w.windowDurationMins === 10_080,
    ) ??
    null
  );
}

function selectNextReset(
  windows: readonly ServerProviderUsageWindow[],
  nowMs: number,
): MatrixQuotaPool["nextReset"] {
  let soonest: MatrixQuotaPool["nextReset"] = null;
  for (const w of windows) {
    if (!w.resetsAt) continue;
    const atMs = Date.parse(w.resetsAt);
    if (!Number.isFinite(atMs) || atMs <= nowMs) continue;
    if (soonest === null || atMs < soonest.atMs) {
      soonest = { atMs, windowId: w.id };
    }
  }
  return soonest;
}

export function measuredWindows(account: LimitAccount, nowMs: number) {
  return account.limits.windows.filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > nowMs);
}

export function summarizeAccountQuota(account: LimitAccount, nowMs: number): AccountQuotaSummary {
  const windows = measuredWindows(account, nowMs);
  if (account.driver === "antigravity" && windows.length > 0) {
    const grouped = new Map<
      string,
      { readonly label: string; readonly windows: ServerProviderUsageWindow[] }
    >();
    for (const w of windows) {
      const pool = antigravityWindowPool(w);
      const existing = grouped.get(pool.id);
      if (existing) {
        existing.windows.push(w);
      } else {
        grouped.set(pool.id, { label: pool.label, windows: [w] });
      }
    }
    const orderedIds = [...grouped.keys()].sort((left, right) => {
      const leftRank = ANTIGRAVITY_POOL_ORDER.indexOf(
        left as (typeof ANTIGRAVITY_POOL_ORDER)[number],
      );
      const rightRank = ANTIGRAVITY_POOL_ORDER.indexOf(
        right as (typeof ANTIGRAVITY_POOL_ORDER)[number],
      );
      if (leftRank >= 0 && rightRank >= 0) return leftRank - rightRank;
      if (leftRank >= 0) return -1;
      if (rightRank >= 0) return 1;
      return 0;
    });
    return {
      pools: orderedIds.map((id) => {
        const entry = grouped.get(id)!;
        const fiveHour = selectFiveHourWindow(entry.windows);
        const sevenDay = selectSevenDayWindow(entry.windows, fiveHour);
        const fallbackWindow =
          fiveHour === null && sevenDay === null ? (entry.windows[0] ?? null) : null;
        return {
          id,
          label: entry.label,
          fiveHour,
          sevenDay,
          fallbackWindow,
          nextReset: selectNextReset(entry.windows, nowMs),
        };
      }),
    };
  }
  const fiveHour = selectFiveHourWindow(windows);
  const sevenDay = selectSevenDayWindow(windows, fiveHour);
  const fallbackWindow = fiveHour === null && sevenDay === null ? (windows[0] ?? null) : null;
  return {
    pools: [
      {
        id: "default",
        label: null,
        fiveHour,
        sevenDay,
        fallbackWindow,
        nextReset: selectNextReset(windows, nowMs),
      },
    ],
  };
}

export function getWeeklyWindow(account: LimitAccount): ServerProviderUsageWindow | undefined {
  return summarizeAccountQuota(account, 0).pools[0]?.sevenDay ?? undefined;
}

function getSoonestResetMs(account: LimitAccount, nowMs: number): number | undefined {
  return selectNextReset(account.limits.windows, nowMs)?.atMs;
}

export function getExpiryWarning(
  subscription: UsageLimitSourceSubscription | undefined,
  nowMs: number,
): ExpiryWarning | undefined {
  const target = subscription?.expiresAt ?? subscription?.renewsAt;
  if (!target) return undefined;
  const targetMs = Date.parse(target);
  if (!Number.isFinite(targetMs)) return undefined;
  const diffMs = targetMs - nowMs;
  const daysRemaining = Math.ceil(diffMs / MS_PER_DAY);
  return {
    expiresAt: target,
    daysRemaining,
    isSoon: daysRemaining >= 0 && daysRemaining <= EXPIRY_WARNING_DAYS,
    isExpired: diffMs < 0,
  };
}

function rawRemainingPercent(window: ServerProviderUsageWindow): number {
  return Math.max(0, Math.min(100, 100 - (window.usedPercent ?? 0)));
}

interface PoolRankMetrics {
  readonly tier: number;
  readonly bottleneck: number;
  readonly fiveHour: number;
  readonly sevenDay: number;
  readonly nextResetMs: number;
}

function poolRankMetrics(pool: MatrixQuotaPool): PoolRankMetrics {
  const h5 = pool.fiveHour ? rawRemainingPercent(pool.fiveHour) : null;
  const d7 = pool.sevenDay ? rawRemainingPercent(pool.sevenDay) : null;
  const fallback = pool.fallbackWindow ? rawRemainingPercent(pool.fallbackWindow) : null;
  const nextResetMs = pool.nextReset?.atMs ?? Number.POSITIVE_INFINITY;
  if (h5 === null && d7 === null && fallback === null) {
    return { tier: 0, bottleneck: -1, fiveHour: -1, sevenDay: -1, nextResetMs };
  }
  const exhausted =
    (h5 !== null && h5 <= 0) || (d7 !== null && d7 <= 0) || (fallback !== null && fallback <= 0);
  if (exhausted) {
    return {
      tier: 1,
      bottleneck: 0,
      fiveHour: h5 ?? -1,
      sevenDay: d7 ?? -1,
      nextResetMs,
    };
  }
  if (h5 !== null && d7 !== null) {
    return {
      tier: 3,
      bottleneck: Math.min(h5, d7),
      fiveHour: h5,
      sevenDay: d7,
      nextResetMs,
    };
  }
  const reported = h5 ?? d7 ?? fallback ?? 0;
  return {
    tier: 2,
    bottleneck: reported,
    fiveHour: h5 ?? -1,
    sevenDay: d7 ?? -1,
    nextResetMs,
  };
}

function comparePoolMetrics(
  left: PoolRankMetrics,
  right: PoolRankMetrics,
  leftKey: string,
  rightKey: string,
): number {
  if (right.tier !== left.tier) return right.tier - left.tier;
  if (right.bottleneck !== left.bottleneck) return right.bottleneck - left.bottleneck;
  if (right.fiveHour !== left.fiveHour) return right.fiveHour - left.fiveHour;
  if (right.sevenDay !== left.sevenDay) return right.sevenDay - left.sevenDay;
  if (left.nextResetMs !== right.nextResetMs) return left.nextResetMs - right.nextResetMs;
  return leftKey.localeCompare(rightKey);
}

function bestAccountPoolMetrics(account: LimitAccount, nowMs: number): PoolRankMetrics {
  const pools = summarizeAccountQuota(account, nowMs).pools;
  let best = poolRankMetrics(
    pools[0] ?? {
      id: "default",
      label: null,
      fiveHour: null,
      sevenDay: null,
      fallbackWindow: null,
      nextReset: null,
    },
  );
  for (let index = 1; index < pools.length; index += 1) {
    const candidate = poolRankMetrics(pools[index]!);
    if (comparePoolMetrics(candidate, best, account.key, account.key) < 0) {
      best = candidate;
    }
  }
  return best;
}

export function selectPoolAvailabilityWinners(
  accounts: readonly LimitAccount[],
  nowMs: number,
): readonly PoolAvailabilityWinner[] {
  const eligible = accounts.filter(
    (account) => !isAccountInErrorState(account) && account.enabled !== false,
  );
  if (eligible.length === 0) return [];

  const summaries = eligible.map((account) => ({
    account,
    summary: summarizeAccountQuota(account, nowMs),
  }));
  const poolOrder: Array<{ readonly id: string; readonly label: string | null }> = [];
  for (const { summary } of summaries) {
    for (const pool of summary.pools) {
      if (!poolOrder.some((entry) => entry.id === pool.id)) {
        poolOrder.push({ id: pool.id, label: pool.label });
      }
    }
  }

  const winners: PoolAvailabilityWinner[] = [];
  for (const { id, label } of poolOrder) {
    let best:
      | {
          readonly account: LimitAccount;
          readonly pool: MatrixQuotaPool;
          readonly metrics: PoolRankMetrics;
        }
      | undefined;
    for (const { account, summary } of summaries) {
      const pool = summary.pools.find((entry) => entry.id === id);
      if (!pool) continue;
      const metrics = poolRankMetrics(pool);
      // Exhausted (tier 1) or empty (tier 0) accounts cannot be recommended as most available.
      if (metrics.tier < 2) continue;
      if (!best || comparePoolMetrics(metrics, best.metrics, account.key, best.account.key) < 0) {
        best = { account, pool, metrics };
      }
    }
    if (best) {
      winners.push({
        poolId: id,
        poolLabel: label,
        account: best.account,
        fiveHourRemaining: best.pool.fiveHour ? remainingPercent(best.pool.fiveHour) : null,
        sevenDayRemaining: best.pool.sevenDay ? remainingPercent(best.pool.sevenDay) : null,
      });
    }
  }
  return winners;
}

function accountExpiryMs(account: LimitAccount): number | undefined {
  const target = account.subscription?.expiresAt ?? account.subscription?.renewsAt;
  if (!target) return undefined;
  const ms = Date.parse(target);
  return Number.isFinite(ms) ? ms : undefined;
}

function compareIdlest(left: LimitAccount, right: LimitAccount, nowMs: number): number {
  return comparePoolMetrics(
    bestAccountPoolMetrics(left, nowMs),
    bestAccountPoolMetrics(right, nowMs),
    left.key,
    right.key,
  );
}

export function sortProviderAccounts(
  accounts: readonly LimitAccount[],
  mode: AccountSortMode,
  nowMs: number,
): readonly LimitAccount[] {
  const healthy: LimitAccount[] = [];
  const errored: LimitAccount[] = [];
  for (const account of accounts) {
    if (isAccountInErrorState(account)) {
      errored.push(account);
    } else {
      healthy.push(account);
    }
  }

  if (mode === "fixed") {
    return [...healthy, ...errored];
  }

  const sortedHealthy = [...healthy].sort((left, right) => {
    if (mode === "idlest") {
      return compareIdlest(left, right, nowMs);
    }
    if (mode === "soonestReset") {
      const leftMs = getSoonestResetMs(left, nowMs) ?? Number.POSITIVE_INFINITY;
      const rightMs = getSoonestResetMs(right, nowMs) ?? Number.POSITIVE_INFINITY;
      if (leftMs !== rightMs) return leftMs - rightMs;
      return compareIdlest(left, right, nowMs);
    }
    // soonestExpiry
    const leftMs = accountExpiryMs(left) ?? Number.POSITIVE_INFINITY;
    const rightMs = accountExpiryMs(right) ?? Number.POSITIVE_INFINITY;
    if (leftMs !== rightMs) return leftMs - rightMs;
    return compareIdlest(left, right, nowMs);
  });

  return [...sortedHealthy, ...errored];
}

function normalizedEmail(email: string | undefined): string | undefined {
  const trimmed = email?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizedWorkspaceToken(account: LimitAccount): string | undefined {
  const explicit = account.workspaceId?.trim().toLowerCase();
  if (explicit && explicit.length > 0) return explicit;
  if (account.sourceKind !== "cma") return undefined;
  const cmaId = account.cmaAccountId?.trim().toLowerCase();
  if (!cmaId || cmaId.includes("@") || /^cma-\d+$/.test(cmaId)) return undefined;
  return cmaId;
}

function isShortWorkspaceSuffix(token: string): boolean {
  return token.length >= 6 && /^[a-f0-9]+$/i.test(token);
}

function workspaceTokensMatch(left: string, right: string): boolean {
  if (left === right) return true;
  if (left.length < right.length && isShortWorkspaceSuffix(left) && right.endsWith(left)) {
    return true;
  }
  if (right.length < left.length && isShortWorkspaceSuffix(right) && left.endsWith(right)) {
    return true;
  }
  return false;
}

function checkedAtMs(account: LimitAccount): number {
  const parsed = Date.parse(account.limits.checkedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function accountSourceEntries(account: LimitAccount): readonly string[] {
  if (account.sourceLabel) {
    return account.sourceLabel
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (account.environments.length > 0) {
    const providerName =
      account.displayName ?? PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
    return account.environments.map((environment) => `${environment.label} · ${providerName}`);
  }
  return [];
}

function mergeDuplicateAccounts(group: readonly LimitAccount[]): LimitAccount {
  const [first] = group;
  if (!first || group.length === 1) return first!;

  const managed = group.filter((account) => account.sourceKind === "cma");
  const blocked =
    managed.length && managed.every(isAccountInErrorState)
      ? managed.find((account) => account.limits.unavailable)?.limits.unavailable
      : undefined;
  const healthy = group.filter((account) => !isAccountInErrorState(account));
  const measured = group.filter((account) => account.limits.windows.length > 0);
  const winnerPool = blocked && measured.length ? measured : healthy.length > 0 ? healthy : group;
  const winner = [...winnerPool].sort((left, right) => checkedAtMs(right) - checkedAtMs(left))[0]!;

  const freshestBy = <T>(
    select: (account: LimitAccount) => T | undefined,
    prefer?: (candidate: LimitAccount, current: LimitAccount) => boolean,
  ): LimitAccount | undefined => {
    let best: LimitAccount | undefined;
    for (const candidate of group) {
      if (select(candidate) === undefined) continue;
      if (!best) {
        best = candidate;
        continue;
      }
      const diff = checkedAtMs(candidate) - checkedAtMs(best);
      if (diff > 0 || (diff === 0 && prefer?.(candidate, best))) {
        best = candidate;
      }
    }
    return best;
  };

  const creditSource = freshestBy(
    (account) => account.limits.resetCredits,
    (candidate, current) =>
      Boolean(candidate.limits.resetCredits?.nextCreditId) &&
      !current.limits.resetCredits?.nextCreditId,
  );
  const cmaRedeemSource = freshestBy((account) =>
    account.sourceKind === "cma" && account.redeem ? account.redeem : undefined,
  );
  const hubRedeemSource = freshestBy((account) =>
    account.redeem && "sourceId" in account.redeem.input ? account.redeem : undefined,
  );
  const nativeRedeemSource = freshestBy((account) => account.redeem ?? undefined);
  const redeem =
    cmaRedeemSource?.redeem ??
    hubRedeemSource?.redeem ??
    nativeRedeemSource?.redeem ??
    winner.redeem;

  const planSource = freshestBy((account) => account.plan);
  const subscriptionSource = freshestBy((account) => account.subscription);
  const sourceCheckedAtSource = freshestBy((account) => account.sourceCheckedAt);

  const environments: Array<LimitAccount["environments"][number]> = [];
  for (const account of group) {
    for (const environment of account.environments) {
      if (!environments.some((seen) => seen.environmentId === environment.environmentId)) {
        environments.push(environment);
      }
    }
  }
  const origins = mergeLimitAccountOrigins(...group.map((account) => account.origins));

  const seenSources: string[] = [];
  for (const account of group) {
    for (const entry of accountSourceEntries(account)) {
      if (!seenSources.includes(entry)) seenSources.push(entry);
    }
  }

  const email = winner.email ?? group.find((account) => account.email)?.email;
  const rawDisplayName =
    winner.displayName ?? group.find((account) => account.displayName)?.displayName ?? null;
  const displayName =
    email && rawDisplayName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[first.driver]?.toLowerCase()
      ? null
      : rawDisplayName;

  const workspaceId = group
    .map((account) => account.workspaceId)
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => right.length - left.length)[0];
  const cmaAccountId = group.find((account) => account.cmaAccountId)?.cmaAccountId;
  const hasCma = group.some((account) => account.sourceKind === "cma");

  return {
    ...first,
    ...winner,
    key: first.key,
    displayName,
    email,
    plan: planSource?.plan ?? winner.plan,
    accentColor: group.find((account) => account.accentColor)?.accentColor,
    environments,
    ...(origins.length > 0 ? { origins } : {}),
    poolTargets: group.flatMap((account) => account.poolTargets ?? []),
    sourceLabel:
      seenSources.length > 0 ? seenSources.join(", ") : (winner.sourceLabel ?? first.sourceLabel),
    redeem,
    enabled: winner.enabled,
    current: group.some((account) => account.current === true)
      ? true
      : (winner.current ?? group.find((account) => account.current !== undefined)?.current),
    subscription: subscriptionSource?.subscription ?? winner.subscription,
    sourceKind: hasCma ? "cma" : winner.sourceKind,
    ...(sourceCheckedAtSource?.sourceCheckedAt
      ? { sourceCheckedAt: sourceCheckedAtSource.sourceCheckedAt }
      : {}),
    sourceError: winner.sourceError,
    ...(workspaceId ? { workspaceId } : {}),
    ...(cmaAccountId ? { cmaAccountId } : {}),
    limits: {
      ...winner.limits,
      ...(blocked ? { unavailable: blocked } : {}),
      ...(creditSource?.limits.resetCredits
        ? { resetCredits: creditSource.limits.resetCredits }
        : { resetCredits: undefined }),
    },
  };
}

/**
 * Merges duplicate reports of the same real account across environments and sources
 * (for example PC CMA, Cloud CMA, and Cloud native Codex) by driver + email + workspace id,
 * while keeping distinct workspaces under the same email as separate rows.
 */
export function deduplicateUsageAccounts(
  accounts: readonly LimitAccount[],
): readonly LimitAccount[] {
  if (accounts.length <= 1) return accounts;

  // Count distinct workspace clusters per (driver, email) so a workspace-less report only merges
  // when that email maps to a single workspace.
  const workspaceClustersByEmail = new Map<string, string[]>();
  for (const account of accounts) {
    const email = normalizedEmail(account.email);
    const workspace = normalizedWorkspaceToken(account);
    if (!email || !workspace) continue;
    const emailKey = `${account.driver}:${email}`;
    const clusters = workspaceClustersByEmail.get(emailKey) ?? [];
    if (!clusters.some((existing) => workspaceTokensMatch(existing, workspace))) {
      clusters.push(workspace);
      workspaceClustersByEmail.set(emailKey, clusters);
    }
  }

  const groups: Array<{
    readonly driver: ProviderDriverKind;
    email: string | undefined;
    workspace: string | undefined;
    readonly members: LimitAccount[];
  }> = [];

  for (const account of accounts) {
    const email = normalizedEmail(account.email);
    const workspace = normalizedWorkspaceToken(account);
    const emailKey = email ? `${account.driver}:${email}` : undefined;
    const distinctWorkspaces = emailKey ? (workspaceClustersByEmail.get(emailKey)?.length ?? 0) : 0;

    const matched = groups.find((group) => {
      if (group.driver !== account.driver) return false;
      if (email && group.email) {
        if (email !== group.email) return false;
        if (workspace && group.workspace) {
          return workspaceTokensMatch(workspace, group.workspace);
        }
        return distinctWorkspaces <= 1;
      }
      if (!email && !group.email && workspace && group.workspace) {
        return workspaceTokensMatch(workspace, group.workspace);
      }
      return false;
    });

    if (matched) {
      matched.members.push(account);
      if (!matched.email && email) matched.email = email;
      if (workspace && (!matched.workspace || workspace.length > matched.workspace.length)) {
        matched.workspace = workspace;
      }
    } else {
      groups.push({
        driver: account.driver,
        email,
        workspace,
        members: [account],
      });
    }
  }

  return groups.map((group) => mergeDuplicateAccounts(group.members));
}

export function groupAccountsByProvider(
  accounts: readonly LimitAccount[],
  nowMs: number,
): readonly ProviderAccountGroup[] {
  const deduped = deduplicateUsageAccounts(accounts);
  const byDriver = new Map<ProviderDriverKind, LimitAccount[]>();
  for (const account of deduped) {
    // Skip accounts that are purely unsupported and have no windows or errors to show.
    if (
      account.limits.unavailable?.reason === "unsupported" &&
      account.limits.windows.length === 0
    ) {
      continue;
    }
    const bucket = byDriver.get(account.driver);
    if (bucket) {
      bucket.push(account);
    } else {
      byDriver.set(account.driver, [account]);
    }
  }

  const groups: ProviderAccountGroup[] = [];
  for (const [driver, driverAccounts] of byDriver) {
    if (driverAccounts.length === 0) continue;
    const healthy = driverAccounts.filter((a) => !isAccountInErrorState(a));
    const poolWinners = selectPoolAvailabilityWinners(driverAccounts, nowMs);
    const idlestAccount =
      poolWinners[0]?.account ??
      (healthy.length > 0
        ? [...healthy].sort((left, right) => compareIdlest(left, right, nowMs))[0]
        : undefined);
    groups.push({
      driver,
      mode: driverAccounts.length === 1 ? "single" : "matrix",
      accounts: driverAccounts,
      idlestAccount,
      poolWinners,
    });
  }
  return groups;
}

function accountDisplayLabel(account: LimitAccount): string {
  return account.email ?? account.displayName ?? account.sourceLabel ?? String(account.driver);
}

export function antigravityModelBucketMatches(windowId: string, model: string): boolean {
  const id = windowId.toLowerCase();
  const normalizedModel = model.toLowerCase();
  const family = normalizedModel.match(/^(gemini|claude|gpt)-/)?.[1];
  const pool = id.match(/^(gemini|3p)-/)?.[1];
  return (
    pool === undefined || family === undefined || (pool === "gemini") === (family === "gemini")
  );
}

function selectComposerWindow(
  account: LimitAccount,
  activeModel: string | undefined,
): ServerProviderUsageWindow | undefined {
  const all = account.limits.windows;
  if (all.length === 0) return undefined;

  let scoped: readonly ServerProviderUsageWindow[] = all;
  if (activeModel) {
    const byModelId = all.filter((window) => window.modelIds?.includes(activeModel));
    if (byModelId.length > 0) {
      scoped = byModelId;
    } else if (account.driver === "antigravity") {
      // Another bucket's quota says nothing about this model, so show none rather than borrow it.
      scoped = all.filter((window) => antigravityModelBucketMatches(window.id, activeModel));
    }
  }

  return (
    scoped.find((window) => window.kind === "session") ??
    scoped.find((window) => window.windowDurationMins === 300) ??
    scoped.find((window) => window.kind === "other") ??
    scoped.find((window) => window.kind === "weekly") ??
    scoped[0]
  );
}

/** Weekly and monthly periods can drift from their nominal length, so only shorter ones use it. */
export function quotaWindowShortLabel(window: ServerProviderUsageWindow): string {
  if (window.kind === "weekly") return "7d";
  if (window.kind === "monthly") return "30d";
  const minutes = Math.round(window.windowDurationMins ?? 0);
  if (minutes > 0) {
    if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
    if (minutes % 60 === 0) return `${minutes / 60}h`;
    return `${minutes}m`;
  }
  return window.label?.trim() || "Quota";
}

function accountMatchesInstanceId(account: LimitAccount, instanceId: ProviderInstanceId): boolean {
  if (account.origins?.some((origin) => origin.instanceId === instanceId)) return true;
  if (account.redeem && "instanceId" in account.redeem.input) {
    return account.redeem.input.instanceId === instanceId;
  }
  return account.key.endsWith(`:${instanceId}`);
}

export function selectComposerFiveHourQuota(
  accounts: readonly LimitAccount[],
  activeDriver: ProviderDriverKind | undefined,
  activeEnvironmentId: EnvironmentId | undefined,
  nowMs: number,
  options?: {
    readonly instanceId?: ProviderInstanceId | undefined;
    readonly model?: string | undefined;
  },
): ComposerFiveHourQuota | null {
  if (!activeDriver) return null;

  const matchingDriver = accounts.filter(
    (account) =>
      account.driver === activeDriver &&
      account.enabled !== false &&
      !isAccountInErrorState(account),
  );
  if (matchingDriver.length === 0) return null;

  const envScoped = activeEnvironmentId
    ? matchingDriver.filter(
        (account) =>
          account.environments.some((env) => env.environmentId === activeEnvironmentId) ||
          account.origins?.some((origin) => origin.environmentId === activeEnvironmentId) ||
          account.redeem?.environmentId === activeEnvironmentId ||
          (account.environments.length === 0 && !account.origins?.length),
      )
    : matchingDriver;
  const candidates = deduplicateUsageAccounts(envScoped);

  const withWindow = candidates
    .map((account) => ({ account, window: selectComposerWindow(account, options?.model) }))
    .filter(
      (
        entry,
      ): entry is {
        readonly account: LimitAccount;
        readonly window: ServerProviderUsageWindow;
      } => entry.window !== undefined,
    );
  if (withWindow.length === 0) return null;

  const instanceId = options?.instanceId;
  const selected = instanceId
    ? withWindow.find((entry) => accountMatchesInstanceId(entry.account, instanceId))
    : undefined;
  if (!selected && instanceId && activeDriver === "antigravity") return null;
  const activeEntry =
    selected ?? withWindow.find((entry) => entry.account.current === true) ?? withWindow[0]!;
  const activeRemaining = remainingPercent(activeEntry.window);

  let idlestSummary: ComposerFiveHourQuota["idlestAccount"];
  const comparable = withWindow.filter(
    ({ window }) =>
      window.kind === activeEntry.window.kind &&
      window.windowDurationMins === activeEntry.window.windowDurationMins &&
      (window.kind !== "other" || window.id === activeEntry.window.id),
  );
  if (comparable.length > 1) {
    const idlestEntry = comparable.sort(
      (left, right) =>
        remainingPercent(right.window) - remainingPercent(left.window) ||
        compareIdlest(left.account, right.account, nowMs),
    )[0]!;
    idlestSummary = {
      accountKey: idlestEntry.account.key,
      label: accountDisplayLabel(idlestEntry.account),
      remainingPercent: remainingPercent(idlestEntry.window),
    };
  }

  return {
    driver: activeDriver,
    accountKey: activeEntry.account.key,
    accountLabel: accountDisplayLabel(activeEntry.account),
    windowKind: activeEntry.window.kind,
    windowLabel: quotaWindowShortLabel(activeEntry.window),
    remainingPercent: activeRemaining,
    resetsAt: activeEntry.window.resetsAt,
    severity: getComposerQuotaSeverity(activeRemaining),
    idlestAccount: idlestSummary,
  };
}
