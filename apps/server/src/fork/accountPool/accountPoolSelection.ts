import type { ProviderInstanceId, ServerProviderUsageWindow } from "@t3tools/contracts";

interface QuotaWindow {
  readonly kind?: ServerProviderUsageWindow["kind"];
  readonly usedPercent: number;
  readonly resetsAt?: number;
}

const NEAR_EXHAUSTED_SESSION_USED_PERCENT = 95;

interface AccountPoolEntryFields {
  readonly label?: string;
  readonly enabled?: boolean;
  readonly current?: boolean;
  readonly excluded?: boolean;
  readonly rateLimited?: boolean;
  readonly windows: ReadonlyArray<QuotaWindow>;
}

export type AccountPoolEntry = AccountPoolEntryFields &
  (
    | { readonly kind: "cma"; readonly key: `cma:${string}`; readonly accountRef: string }
    | {
        readonly kind: "instance";
        readonly key: `instance:${string}`;
        readonly instanceId: ProviderInstanceId;
        readonly modelSlugs: ReadonlyArray<string>;
      }
  );

interface PoolSelectionInput {
  readonly accounts: ReadonlyArray<AccountPoolEntry>;
  readonly modelSlug: string;
  readonly now: number;
  readonly pinnedAccountKey?: string;
  readonly excludedAccountKeys?: ReadonlySet<string>;
  readonly failedAccountKeys?: ReadonlySet<string>;
}

const supportsModel = (account: AccountPoolEntry, modelSlug: string) =>
  account.kind === "cma" || account.modelSlugs.includes(modelSlug);

const isMember = (input: PoolSelectionInput, account: AccountPoolEntry) =>
  account.enabled !== false &&
  account.excluded !== true &&
  !input.excludedAccountKeys?.has(account.key) &&
  supportsModel(account, input.modelSlug);

const upcomingReset = (resetsAt: number | undefined, now: number) =>
  resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt > now
    ? resetsAt
    : Number.POSITIVE_INFINITY;

const earliestReset = (account: AccountPoolEntry, now: number) =>
  account.windows.reduce(
    (earliest, { resetsAt }) => Math.min(earliest, upcomingReset(resetsAt, now)),
    Number.POSITIVE_INFINITY,
  );

const presentPin = (input: PoolSelectionInput) =>
  input.accounts.find(({ key }) => key === input.pinnedAccountKey);

const firstUsableAt = (input: PoolSelectionInput, account: AccountPoolEntry) => {
  const blockedWindows = account.windows.filter(
    ({ usedPercent, resetsAt }) =>
      (account.rateLimited || usedPercent >= 100) &&
      (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt > input.now),
  );
  if (blockedWindows.length > 0) {
    return Math.max(...blockedWindows.map(({ resetsAt }) => upcomingReset(resetsAt, input.now)));
  }
  // A failure can arrive before the provider reports which window is exhausted.
  return account.rateLimited || input.failedAccountKeys?.has(account.key)
    ? earliestReset(account, input.now)
    : Number.POSITIVE_INFINITY;
};

export const computePoolWakeAt = (input: PoolSelectionInput): number | null => {
  let wakeAt = Number.POSITIVE_INFINITY;
  const pin = presentPin(input);
  for (const account of input.accounts) {
    const eligible =
      pin === undefined
        ? isMember(input, account)
        : account.key === pin.key &&
          account.enabled !== false &&
          supportsModel(account, input.modelSlug);
    if (!eligible) continue;
    wakeAt = Math.min(wakeAt, firstUsableAt(input, account));
  }
  return Number.isFinite(wakeAt) ? wakeAt : null;
};

const activeWindowsOf = (account: AccountPoolEntry, now: number) =>
  account.windows.filter(({ resetsAt }) => resetsAt === undefined || resetsAt > now);

const hasHealthySessionQuota = (account: AccountPoolEntry, now: number) => {
  const active = activeWindowsOf(account, now);
  if (active.some(({ usedPercent }) => usedPercent >= 100)) return false;
  return active.some(
    ({ kind, usedPercent }) =>
      kind === "session" && usedPercent < NEAR_EXHAUSTED_SESSION_USED_PERCENT,
  );
};

const isNearExhaustedSession = (account: AccountPoolEntry, now: number) =>
  activeWindowsOf(account, now).some(
    ({ kind, usedPercent }) =>
      kind === "session" && usedPercent >= NEAR_EXHAUSTED_SESSION_USED_PERCENT,
  );

export const selectAccount = (input: PoolSelectionInput) => {
  if (presentPin(input)) return { action: "pinned" } as const;

  let best:
    | { account: AccountPoolEntry; tier: number; reset: number; remaining: number }
    | undefined;
  for (const account of input.accounts) {
    if (
      !isMember(input, account) ||
      account.rateLimited ||
      input.failedAccountKeys?.has(account.key)
    ) {
      continue;
    }
    const activeWindows = activeWindowsOf(account, input.now);
    const remaining = activeWindows.reduce(
      (quota, { usedPercent }) => Math.min(quota, 100 - usedPercent),
      activeWindows.length === 0 ? Number.NEGATIVE_INFINITY : 100,
    );
    if (activeWindows.length > 0 && remaining <= 0) continue;

    // Tier 0: accounts with a healthy 5h (session) window; Tier 1: weekly-only or near-exhausted 5h.
    const tier = hasHealthySessionQuota(account, input.now) ? 0 : 1;
    const reset = earliestReset(account, input.now);
    if (
      !best ||
      tier < best.tier ||
      (tier === best.tier &&
        (reset < best.reset || (reset === best.reset && remaining > best.remaining)))
    ) {
      best = { account, tier, remaining, reset };
    }
  }

  return best
    ? ({ action: "switch", account: best.account } as const)
    : ({ action: "exhausted", wakeAt: computePoolWakeAt(input) } as const);
};

export const selectProactiveSwitch = (
  input: PoolSelectionInput & { readonly currentAccountKey: AccountPoolEntry["key"] },
) => {
  if (presentPin(input)) return { action: "keep" } as const;
  const current = input.accounts.find(({ key }) => key === input.currentAccountKey);
  if (!current) return { action: "keep" } as const;

  // Case 1: Current 5h account is nearly exhausted (<= 5% left) -> proactively switch away
  // to an account that is not itself near-exhausted on 5h (avoiding A <-> B oscillation).
  if (isNearExhaustedSession(current, input.now)) {
    const failed = new Set(input.failedAccountKeys);
    failed.add(current.key);
    for (const account of input.accounts) {
      if (isNearExhaustedSession(account, input.now)) {
        failed.add(account.key);
      }
    }
    const next = selectAccount({ ...input, failedAccountKeys: failed });
    if (next.action === "switch" && next.account.key !== current.key) {
      return { action: "switch", reason: "near_exhausted", account: next.account } as const;
    }
    return { action: "keep" } as const;
  }

  // Case 2: Currently on a weekly-only (non-5h) account, and a 5h account has healthy quota -> fail back.
  if (!hasHealthySessionQuota(current, input.now)) {
    const next = selectAccount(input);
    if (
      next.action === "switch" &&
      next.account.key !== current.key &&
      hasHealthySessionQuota(next.account, input.now)
    ) {
      return { action: "switch", reason: "session_restored", account: next.account } as const;
    }
  }

  return { action: "keep" } as const;
};
