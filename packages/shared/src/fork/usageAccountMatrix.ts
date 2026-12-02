import {
  PROVIDER_DISPLAY_NAMES,
  type AccountPoolState,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSubscription,
} from "@t3tools/contracts";

import {
  remainingPercent,
  type LimitAccount,
  type LimitAccountPoolTarget,
} from "../usageLimits.ts";

export type AccountSortMode = "idlest" | "soonestReset" | "soonestExpiry" | "fixed";

export type QuotaSeverity = "normal" | "warning" | "danger";

export interface ExpiryWarning {
  readonly expiresAt: string;
  readonly daysRemaining: number;
  readonly isSoon: boolean;
  readonly isExpired: boolean;
}

export interface ProviderAccountGroup {
  readonly driver: ProviderDriverKind;
  readonly mode: "single" | "matrix";
  readonly accounts: readonly LimitAccount[];
  readonly idlestAccount: LimitAccount | undefined;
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
  if (account.limits.unavailable?.message) return account.limits.unavailable.message;
  if (account.sourceError) return account.sourceError;
  if (account.limits.unavailable) return account.limits.unavailable.reason;
  return undefined;
}

export function getSessionWindow(account: LimitAccount): ServerProviderUsageWindow | undefined {
  const windows = account.limits.windows;
  return (
    windows.find((w) => w.kind === "session") ?? windows.find((w) => w.windowDurationMins === 300)
  );
}

export function getWeeklyWindow(account: LimitAccount): ServerProviderUsageWindow | undefined {
  const windows = account.limits.windows;
  const session = getSessionWindow(account);
  return (
    windows.find((w) => w.kind === "weekly" && w.id !== session?.id) ??
    windows.find(
      (w) =>
        w.id !== session?.id && w.windowDurationMins !== undefined && w.windowDurationMins >= 1440,
    ) ??
    windows.find((w) => w.id !== session?.id)
  );
}

export function getSoonestResetMs(account: LimitAccount, nowMs: number): number | undefined {
  let soonest: number | undefined;
  for (const w of account.limits.windows) {
    if (!w.resetsAt) continue;
    const ms = Date.parse(w.resetsAt);
    if (!Number.isFinite(ms) || ms <= nowMs) continue;
    if (soonest === undefined || ms < soonest) soonest = ms;
  }
  return soonest;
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

function accountPrimaryRemaining(account: LimitAccount): number {
  const session = getSessionWindow(account);
  if (session) return remainingPercent(session);
  const weekly = getWeeklyWindow(account);
  if (weekly) return remainingPercent(weekly);
  return -1;
}

function accountSecondaryRemaining(account: LimitAccount): number {
  const weekly = getWeeklyWindow(account);
  return weekly ? remainingPercent(weekly) : -1;
}

function accountExpiryMs(account: LimitAccount): number | undefined {
  const target = account.subscription?.expiresAt ?? account.subscription?.renewsAt;
  if (!target) return undefined;
  const ms = Date.parse(target);
  return Number.isFinite(ms) ? ms : undefined;
}

function compareIdlest(left: LimitAccount, right: LimitAccount, nowMs: number): number {
  const primaryDiff = accountPrimaryRemaining(right) - accountPrimaryRemaining(left);
  if (primaryDiff !== 0) return primaryDiff;
  const secondaryDiff = accountSecondaryRemaining(right) - accountSecondaryRemaining(left);
  if (secondaryDiff !== 0) return secondaryDiff;
  const leftReset = getSoonestResetMs(left, nowMs) ?? Number.POSITIVE_INFINITY;
  const rightReset = getSoonestResetMs(right, nowMs) ?? Number.POSITIVE_INFINITY;
  return leftReset - rightReset;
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

  const healthy = group.filter((account) => !isAccountInErrorState(account));
  const winnerPool = healthy.length > 0 ? healthy : group;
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
    const idlestAccount =
      healthy.length > 0
        ? [...healthy].sort((left, right) => compareIdlest(left, right, nowMs))[0]
        : undefined;
    groups.push({
      driver,
      mode: driverAccounts.length === 1 ? "single" : "matrix",
      accounts: driverAccounts,
      idlestAccount,
    });
  }
  return groups;
}

function accountDisplayLabel(account: LimitAccount): string {
  return account.email ?? account.displayName ?? account.sourceLabel ?? String(account.driver);
}

function antigravityModelBucketMatches(windowId: string, model: string): boolean {
  const id = windowId.toLowerCase();
  const normalizedModel = model.toLowerCase();
  if (normalizedModel.includes("argon")) return id.startsWith("gemini-argon-");
  if (normalizedModel.includes("carbon")) return id.startsWith("gemini-carbon-");
  if (normalizedModel.startsWith("claude") || normalizedModel.startsWith("gpt")) {
    return id.startsWith("3p-") || id.startsWith("claude-") || id.startsWith("gpt-");
  }
  if (normalizedModel.startsWith("gemini")) {
    return (
      id.startsWith("gemini-") &&
      !id.startsWith("gemini-argon-") &&
      !id.startsWith("gemini-carbon-")
    );
  }
  return false;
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
      const byBucket = all.filter((window) =>
        antigravityModelBucketMatches(window.id, activeModel),
      );
      if (byBucket.length > 0) scoped = byBucket;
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

function composerWindowShortLabel(window: ServerProviderUsageWindow): string {
  if (window.kind === "session" || window.windowDurationMins === 300) return "5h";
  if (window.kind === "weekly" || window.windowDurationMins === 10_080) return "7d";
  if (window.kind === "monthly") return "30d";
  return "Quota";
}

function accountMatchesInstanceId(account: LimitAccount, instanceId: ProviderInstanceId): boolean {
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

  const deduped = deduplicateUsageAccounts(accounts);
  const matchingDriver = deduped.filter(
    (account) => account.driver === activeDriver && !isAccountInErrorState(account),
  );
  if (matchingDriver.length === 0) return null;

  const envScoped = activeEnvironmentId
    ? matchingDriver.filter(
        (account) =>
          account.environments.length === 0 ||
          account.environments.some((env) => env.environmentId === activeEnvironmentId) ||
          account.redeem?.environmentId === activeEnvironmentId,
      )
    : matchingDriver;
  const candidates = envScoped.length > 0 ? envScoped : matchingDriver;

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

  const activeEntry =
    (options?.instanceId
      ? withWindow.find((entry) => accountMatchesInstanceId(entry.account, options.instanceId!))
      : undefined) ??
    withWindow.find((entry) => entry.account.current === true) ??
    withWindow[0]!;
  const activeRemaining = remainingPercent(activeEntry.window);

  let idlestSummary: ComposerFiveHourQuota["idlestAccount"];
  if (withWindow.length > 1) {
    const idlestEntry = [...withWindow].sort(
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
    windowLabel: composerWindowShortLabel(activeEntry.window),
    remainingPercent: activeRemaining,
    resetsAt: activeEntry.window.resetsAt,
    severity: getComposerQuotaSeverity(activeRemaining),
    idlestAccount: idlestSummary,
  };
}
