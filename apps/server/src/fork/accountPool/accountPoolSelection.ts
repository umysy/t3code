import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

interface QuotaWindow {
  readonly overageAllowed?: boolean;
  readonly kind?: ServerProviderUsageWindow["kind"];
  readonly usedPercent: number;
  readonly resetsAt?: number;
}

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
    ({ usedPercent, resetsAt, overageAllowed }) =>
      (account.rateLimited || (!overageAllowed && usedPercent >= 100)) &&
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

const hasSessionQuota = (account: AccountPoolEntry, now: number) => {
  const active = activeWindowsOf(account, now);
  return (
    active.some(({ kind }) => kind === "session") &&
    active.every(({ usedPercent }) => usedPercent < 100)
  );
};

const isSessionUsedUp = (account: AccountPoolEntry, now: number) =>
  activeWindowsOf(account, now).some(
    ({ kind, usedPercent, overageAllowed }) =>
      !overageAllowed && kind === "session" && usedPercent >= 100,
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

    // The owner wants 5-hour quota spent first: what is left of it is lost at its reset.
    const tier = hasSessionQuota(account, input.now) ? 0 : 1;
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

/** Leaves an account once its 5-hour quota is used up, and returns when one has such quota again. */
export const selectProactiveSwitch = (
  input: PoolSelectionInput & { readonly currentAccountKey: AccountPoolEntry["key"] },
) => {
  if (presentPin(input)) return { action: "keep" } as const;
  const current = input.accounts.find(({ key }) => key === input.currentAccountKey);
  if (!current || hasSessionQuota(current, input.now)) return { action: "keep" } as const;

  const next = selectAccount(input);
  if (next.action !== "switch" || next.account.key === current.key) {
    return { action: "keep" } as const;
  }
  if (isSessionUsedUp(current, input.now)) {
    return { action: "switch", reason: "session_used_up", account: next.account } as const;
  }
  return hasSessionQuota(next.account, input.now)
    ? ({ action: "switch", reason: "session_restored", account: next.account } as const)
    : ({ action: "keep" } as const);
};
