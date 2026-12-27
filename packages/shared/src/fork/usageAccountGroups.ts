import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { LimitAccount } from "../usageLimits.ts";
import { mergeLimitAccountOrigins } from "./cmaUsage.ts";

/**
 * Drivers whose accounts the Limits page shows as the account matrix. Cursor reports monthly
 * spend windows with their own labels and explanations, so it keeps the pooled window view.
 */
export function usesAccountMatrix(driver: ProviderDriverKind): boolean {
  return driver !== "cursor";
}

export function isAccountInErrorState(account: LimitAccount): boolean {
  if (account.limits.unavailable !== undefined) return true;
  return account.limits.windows.length === 0 && Boolean(account.sourceError);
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
    reportKeys: group.map((account) => account.key),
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
  if (accounts.length <= 1 || !accounts.some((account) => account.sourceKind === "cma"))
    return accounts;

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
      // The collector already separated official identities, including workspaces with no readable quota.
      if (
        account.sourceKind !== "cma" &&
        group.members.some((member) => member.sourceKind !== "cma")
      )
        return false;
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
