import { type AccountPoolState } from "@t3tools/contracts/fork/accountPool";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import { collectLimitPools, type LimitAccount } from "../usageLimits.ts";
import {
  deduplicateUsageAccounts,
  resolveUsageAccountWindow,
  getAccountPoolBadges,
  getAccountPoolEnvironments,
  getAccountPoolRows,
  getComposerQuotaSeverity,
  getExpiryWarning,
  getQuotaSeverity,
  getWeeklyWindow,
  groupAccountsByProvider,
  selectComposerFiveHourQuota,
  selectPoolAvailabilityWinners,
  sortProviderAccounts,
  quotaWindowShortLabel,
  summarizeAccountQuota,
} from "./usageAccountMatrix.ts";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");

function makeAccount(
  overrides: Partial<LimitAccount> & { readonly key: string; readonly driver?: ProviderDriverKind },
): LimitAccount {
  return {
    driver: overrides.driver ?? CODEX,
    displayName: null,
    accentColor: undefined,
    redeem: null,
    email: `${overrides.key}@example.com`,
    plan: "Plus",
    enabled: true,
    current: undefined,
    subscription: undefined,
    sourceKind: "cma",
    sourceLabel: "CMA",
    sourceError: undefined,
    environments: [],
    limits: {
      checkedAt: "2026-11-28T11:55:00.000Z",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5-hour",
          usedPercent: 30,
          windowDurationMins: 300,
          resetsAt: "2026-11-28T15:00:00.000Z",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "7-day",
          usedPercent: 40,
          windowDurationMins: 10080,
          resetsAt: "2026-12-03T12:00:00.000Z",
        },
      ],
    },
    ...overrides,
  };
}

describe("usageAccountMatrix", () => {
  it("does not carry a previous session percentage past its reset", () => {
    const summary = summarizeAccountQuota(
      makeAccount({ key: "expired" }),
      Date.parse("2026-11-28T15:00:00Z"),
    );
    expect(summary.pools[0]?.fiveHour).toBeNull();
    expect(summary.pools[0]?.sevenDay).toBeTruthy();
  });
  it("groups single-account providers as single and multi-account providers as matrix", () => {
    const accounts = [
      makeAccount({ key: "codex-a", driver: CODEX }),
      makeAccount({ key: "codex-b", driver: CODEX }),
      makeAccount({ key: "claude-a", driver: CLAUDE }),
      makeAccount({
        key: "ag-unsupported",
        driver: ANTIGRAVITY,
        limits: {
          checkedAt: "2026-11-28T11:55:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported" },
        },
      }),
    ];

    const groups = groupAccountsByProvider(accounts, NOW);
    expect(groups.map((g) => [g.driver, g.mode, g.accounts.length])).toEqual([
      [CODEX, "matrix", 2],
      [CLAUDE, "single", 1],
    ]);
  });

  it("sorts healthy accounts by all 4 modes and always keeps errored accounts last", () => {
    const busy = makeAccount({
      key: "busy",
      subscription: { expiresAt: "2026-12-01T00:00:00.000Z" },
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 85,
            windowDurationMins: 300,
            resetsAt: "2026-11-28T13:00:00.000Z",
          },
        ],
      },
    });
    const idle = makeAccount({
      key: "idle",
      subscription: { expiresAt: "2026-12-20T00:00:00.000Z" },
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 10,
            windowDurationMins: 300,
            resetsAt: "2026-11-28T16:00:00.000Z",
          },
        ],
      },
    });
    const errored = makeAccount({
      key: "errored",
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed", message: "HTTP 401" },
      },
    });

    const input = [errored, busy, idle];

    expect(sortProviderAccounts(input, "idlest", NOW).map((a) => a.key)).toEqual([
      "idle",
      "busy",
      "errored",
    ]);
    expect(sortProviderAccounts(input, "soonestReset", NOW).map((a) => a.key)).toEqual([
      "busy",
      "idle",
      "errored",
    ]);
    expect(sortProviderAccounts(input, "soonestExpiry", NOW).map((a) => a.key)).toEqual([
      "busy",
      "idle",
      "errored",
    ]);
    expect(sortProviderAccounts(input, "fixed", NOW).map((a) => a.key)).toEqual([
      "busy",
      "idle",
      "errored",
    ]);
  });

  it("computes expiry warnings only when 7 days or fewer remain", () => {
    expect(getExpiryWarning({ expiresAt: "2026-12-03T12:00:00.000Z" }, NOW)).toMatchObject({
      daysRemaining: 5,
      isSoon: true,
      isExpired: false,
    });

    expect(getExpiryWarning({ expiresAt: "2026-12-20T12:00:00.000Z" }, NOW)).toMatchObject({
      daysRemaining: 22,
      isSoon: false,
      isExpired: false,
    });

    expect(getExpiryWarning({ expiresAt: "2026-11-27T12:00:00.000Z" }, NOW)).toMatchObject({
      isSoon: false,
      isExpired: true,
    });
  });

  it("computes severity thresholds for Limits bars and Composer pill", () => {
    expect(getQuotaSeverity(50)).toBe("normal");
    expect(getQuotaSeverity(25)).toBe("warning");
    expect(getQuotaSeverity(9)).toBe("danger");

    expect(getComposerQuotaSeverity(25)).toBe("normal");
    expect(getComposerQuotaSeverity(19)).toBe("warning");
    expect(getComposerQuotaSeverity(4)).toBe("danger");
  });

  it("selects active account 5h quota for composer and returns null for providers without limits", () => {
    const envA = EnvironmentId.make("env-a");
    const current = makeAccount({
      key: "current",
      current: true,
      environments: [{ environmentId: envA, label: "Local" }],
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 85,
            windowDurationMins: 300,
            resetsAt: "2026-11-28T14:00:00.000Z",
          },
        ],
      },
    });
    const backup = makeAccount({
      key: "backup",
      current: false,
      environments: [{ environmentId: envA, label: "Local" }],
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 10,
            windowDurationMins: 300,
            resetsAt: "2026-11-28T16:00:00.000Z",
          },
        ],
      },
    });

    const selected = selectComposerFiveHourQuota([backup, current], CODEX, envA, NOW);
    expect(selected).toEqual({
      driver: CODEX,
      accountKey: "current",
      accountLabel: "current@example.com",
      windowKind: "session",
      windowLabel: "5h",
      remainingPercent: 15,
      resetsAt: "2026-11-28T14:00:00.000Z",
      severity: "warning",
      idlestAccount: {
        accountKey: "backup",
        label: "backup@example.com",
        remainingPercent: 90,
      },
    });

    expect(selectComposerFiveHourQuota([backup, current], ANTIGRAVITY, envA, NOW)).toBeNull();
  });

  it.each([
    [{ kind: "session" }, "Quota"],
    [{ kind: "session", windowDurationMins: 300 }, "5h"],
    [{ kind: "session", windowDurationMins: 420 }, "7h"],
    [{ kind: "session", windowDurationMins: 1_440 }, "1d"],
    [{ kind: "weekly", windowDurationMins: 10_080 }, "7d"],
    [{ kind: "weekly", windowDurationMins: 10_020 }, "7d"],
    [{ kind: "monthly", windowDurationMins: 44_640 }, "30d"],
    [{ kind: "other" }, "Quota"],
  ] as const)("labels a %o quota window as %s", (window, label) => {
    expect(quotaWindowShortLabel({ id: "primary", label: "", usedPercent: 0, ...window })).toBe(
      label,
    );
  });

  it("selects the matching Google Antigravity instance, model bucket, and non-session fallback window", () => {
    const envA = EnvironmentId.make("env-a");
    const primaryAg = makeAccount({
      key: "env-a:antigravity",
      driver: ANTIGRAVITY,
      email: "first@gmail.com",
      sourceKind: undefined,
      sourceLabel: null,
      environments: [{ environmentId: envA, label: "Local" }],
      redeem: {
        environmentId: envA,
        input: { instanceId: ProviderInstanceId.make("antigravity") },
      },
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 30,
            windowDurationMins: 300,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude & GPT (shared) · 5-hour",
            usedPercent: 85,
            windowDurationMins: 300,
          },
        ],
      },
    });
    const secondAg = makeAccount({
      key: "env-a:antigravity_hhsgm",
      driver: ANTIGRAVITY,
      email: "second@gmail.com",
      sourceKind: undefined,
      sourceLabel: null,
      environments: [{ environmentId: envA, label: "Local" }],
      redeem: {
        environmentId: envA,
        input: { instanceId: ProviderInstanceId.make("antigravity_hhsgm") },
      },
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "gemini-quota",
            kind: "other",
            label: "Gemini · Reported quota",
            usedPercent: 20,
          },
        ],
      },
    });

    const geminiQuota = selectComposerFiveHourQuota([primaryAg, secondAg], ANTIGRAVITY, envA, NOW, {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    });
    expect(geminiQuota).toMatchObject({
      accountKey: "env-a:antigravity",
      windowKind: "session",
      windowLabel: "5h",
      remainingPercent: 70,
    });

    const claudeViaAg = selectComposerFiveHourQuota([primaryAg, secondAg], ANTIGRAVITY, envA, NOW, {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "claude-opus-5-5",
    });
    expect(claudeViaAg).toMatchObject({
      accountKey: "env-a:antigravity",
      windowKind: "session",
      windowLabel: "5h",
      remainingPercent: 15,
      severity: "warning",
    });

    expect(
      selectComposerFiveHourQuota([primaryAg], ANTIGRAVITY, envA, NOW, {
        instanceId: ProviderInstanceId.make("antigravity_hhsgm"),
        model: "gemini-4-neon",
      }),
    ).toBeNull();

    const olderAg = selectComposerFiveHourQuota([primaryAg, secondAg], ANTIGRAVITY, envA, NOW, {
      instanceId: ProviderInstanceId.make("antigravity_hhsgm"),
      model: "gemini-4-hydrogen",
    });
    expect(olderAg).toMatchObject({
      accountKey: "env-a:antigravity_hhsgm",
      windowKind: "other",
      windowLabel: "Gemini · Reported quota",
      remainingPercent: 80,
    });
  });

  it("matches Antigravity model families to official usage windows", () => {
    const envA = EnvironmentId.make("env-a");
    const account = makeAccount({
      key: "env-a:antigravity",
      driver: ANTIGRAVITY,
      current: true,
      sourceKind: undefined,
      environments: [{ environmentId: envA, label: "Local" }],
      redeem: {
        environmentId: envA,
        input: { instanceId: ProviderInstanceId.make("antigravity") },
      },
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude & GPT (shared) · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 100,
            windowDurationMins: 300,
          },
        ],
      },
    });

    expect(
      selectComposerFiveHourQuota([account], ANTIGRAVITY, envA, NOW, {
        model: "gemini-3.1-argon",
      }),
    ).toMatchObject({ remainingPercent: 0, windowLabel: "5h" });
    expect(
      selectComposerFiveHourQuota([account], ANTIGRAVITY, envA, NOW, {
        model: "claude-opus-5-5",
      }),
    ).toMatchObject({ remainingPercent: 100 });
    expect(
      selectComposerFiveHourQuota([account], ANTIGRAVITY, envA, NOW, {
        model: "gpt-5",
      }),
    ).toMatchObject({ remainingPercent: 100 });

    const geminiOnly = {
      ...account,
      limits: { ...account.limits, windows: [account.limits.windows[1]!] },
    };
    expect(
      selectComposerFiveHourQuota([geminiOnly], ANTIGRAVITY, envA, NOW, {
        model: "claude-opus-5-5",
      }),
    ).toBeNull();
  });

  it("scopes composer quotas to the thread environment and excludes disabled recommendations", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const accountA = makeAccount({
      key: "machine-a",
      current: true,
      environments: [],
      origins: [
        {
          environmentId: envA,
          environmentLabel: "Machine A",
          sourceKind: "hub",
          sourceAccountId: "machine-a",
        },
      ],
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 80 }],
      },
    });
    const accountB = makeAccount({
      key: "machine-b",
      current: false,
      environments: [],
      origins: [
        {
          environmentId: envB,
          environmentLabel: "Machine B",
          sourceKind: "hub",
          sourceAccountId: "machine-b",
        },
      ],
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 10 }],
      },
    });
    const disabled = makeAccount({
      key: "disabled-full",
      current: false,
      enabled: false,
      environments: [{ environmentId: envA, label: "Machine A" }],
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 0 }],
      },
    });

    // A non-CMA hub on machine B is still machine B's, though it lists no environments.
    const proxyB = makeAccount({
      key: "proxy-b",
      current: false,
      sourceKind: "cliproxy",
      environments: [],
      origins: [
        {
          environmentId: envB,
          environmentLabel: "Machine B",
          sourceKind: "hub",
          sourceAccountId: "proxy-b",
        },
      ],
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 0 }],
      },
    });

    const selected = selectComposerFiveHourQuota(
      [accountB, proxyB, disabled, accountA],
      CODEX,
      envA,
      NOW,
    );
    expect(selected).toMatchObject({ accountKey: "machine-a", remainingPercent: 20 });
    expect(selected?.idlestAccount).toBeUndefined();
  });

  it("merges duplicate CMA accounts across environments and native Codex into one row", () => {
    const cloudEnv = EnvironmentId.make("env-cloud");
    const pcEnv = EnvironmentId.make("env-pc");
    const cloudTarget = {
      environmentId: cloudEnv,
      environmentLabel: "Cloud",
      providerLabel: "CMA",
      accountKey: "cma:89bbe3",
    } as const;
    const pcTarget = {
      environmentId: pcEnv,
      environmentLabel: "PC",
      providerLabel: "CMA",
      accountKey: "cma:89bbe3",
    } as const;
    const nativeTarget = {
      environmentId: cloudEnv,
      environmentLabel: "Cloud",
      providerLabel: "Codex",
      accountKey: "instance:codex",
    } as const;
    const cmaSourceId = UsageLimitSourceId.make("cma");

    const cloudCma = makeAccount({
      key: "env-cloud:cma:89bbe3",
      email: "user@qq.com",
      workspaceId: "89bbe3",
      cmaAccountId: "89bbe3",
      sourceKind: "cma",
      sourceLabel: "Cloud · CMA",
      poolTargets: [cloudTarget],
      redeem: {
        environmentId: cloudEnv,
        input: { sourceId: cmaSourceId, accountId: "89bbe3", creditId: "cma-next" },
      },
      limits: {
        checkedAt: "2026-11-28T11:50:00.000Z",
        resetCredits: { availableCount: 2, nextCreditId: "cma-next" },
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 100 }],
      },
    });
    const pcCma = makeAccount({
      key: "env-pc:cma:89bbe3",
      email: "user@qq.com",
      workspaceId: "89bbe3",
      cmaAccountId: "89bbe3",
      sourceKind: "cma",
      sourceLabel: "PC · CMA",
      poolTargets: [pcTarget],
      redeem: {
        environmentId: pcEnv,
        input: { sourceId: cmaSourceId, accountId: "89bbe3", creditId: "cma-next" },
      },
      limits: {
        checkedAt: "2026-11-28T11:58:00.000Z",
        resetCredits: { availableCount: 2, nextCreditId: "cma-next" },
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 60 }],
      },
    });
    const cloudNative = makeAccount({
      key: "env-cloud:codex",
      email: "user@qq.com",
      displayName: "Codex",
      workspaceId: "410dddab-79bd-4888-b0d3-b9bda789bbe3",
      sourceKind: undefined,
      sourceLabel: null,
      poolTargets: [nativeTarget],
      environments: [{ environmentId: cloudEnv, label: "Cloud" }],
      redeem: {
        environmentId: cloudEnv,
        input: { instanceId: ProviderInstanceId.make("codex") },
      },
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 80 }],
      },
    });

    const overview = collectLimitPools([cloudNative, pcCma], NOW);
    const tapped = overview[0]!.windows[0]!;
    for (const key of [cloudNative.key, pcCma.key]) {
      const detail = resolveUsageAccountWindow(overview, key, tapped.id, tapped.kind);
      expect(detail?.account).toBe(tapped.members[0]!.account);
      expect(detail?.window.usedPercent).toBe(60);
      expect(detail?.account.limits.resetCredits).toEqual(pcCma.limits.resetCredits);
      expect(detail?.account.redeem).toEqual(pcCma.redeem);
    }

    const blocked = {
      ...cloudCma,
      limits: {
        ...cloudCma.limits,
        unavailable: { reason: "probeFailed" as const, message: "Cooling down" },
      },
    };
    const [streamed] = deduplicateUsageAccounts([blocked, cloudNative]);
    expect(streamed?.limits.windows[0]?.usedPercent).toBe(80);
    expect(streamed?.limits.unavailable?.message).toBe("Cooling down");
    const [newerBlocked] = deduplicateUsageAccounts([
      {
        ...blocked,
        limits: { ...blocked.limits, checkedAt: "2026-11-28T11:59:00.000Z" },
      },
      cloudNative,
    ]);
    expect(newerBlocked?.limits.windows[0]?.usedPercent).toBe(100);
    const measured = (account: LimitAccount, usedPercent: number) => ({
      ...account,
      limits: {
        ...account.limits,
        windows: account.limits.windows.map((window) => ({ ...window, usedPercent })),
      },
    });
    const reports = [
      measured(cloudCma, 90),
      measured(cloudNative, 90),
      measured(makeAccount({ key: "other" }), 0),
    ];
    const [pool] = collectLimitPools(reports, NOW);
    expect(pool?.windows[0]?.usedPercent).toBe(45);
    expect(pool?.accounts.flatMap((account) => account.poolTargets ?? [])).toEqual([
      cloudTarget,
      nativeTarget,
    ]);
    expect(
      collectLimitPools(
        reports.map((account) => ({ ...account, driver: ProviderDriverKind.make("cursor") })),
        NOW,
      )[0]?.accounts,
    ).toHaveLength(3);
    expect(
      collectLimitPools([cloudCma, { ...cloudNative, workspaceId: "another-workspace" }], NOW)[0]
        ?.accounts,
    ).toHaveLength(2);

    const deduped = deduplicateUsageAccounts([cloudCma, pcCma, cloudNative]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toMatchObject({
      email: "user@qq.com",
      displayName: null,
      workspaceId: "410dddab-79bd-4888-b0d3-b9bda789bbe3",
      sourceKind: "cma",
      sourceLabel: "Cloud · CMA, PC · CMA, Cloud · Codex",
      poolTargets: [cloudTarget, pcTarget, nativeTarget],
      redeem: {
        environmentId: pcEnv,
        input: { sourceId: cmaSourceId, accountId: "89bbe3", creditId: "cma-next" },
      },
      limits: {
        checkedAt: "2026-11-28T11:58:00.000Z",
        windows: [{ usedPercent: 60 }],
        resetCredits: { availableCount: 2, nextCreditId: "cma-next" },
      },
    });
  });

  it("matches pool entries within each environment and derives a single current badge", () => {
    const desk = EnvironmentId.make("desk");
    const cloud = EnvironmentId.make("cloud");
    const cma = {
      environmentId: desk,
      environmentLabel: "Desk",
      providerLabel: "CMA",
      accountKey: "cma:account",
    } as const;
    const native = {
      environmentId: cloud,
      environmentLabel: "Cloud",
      providerLabel: "Codex",
      accountKey: "instance:codex",
    } as const;
    const account = makeAccount({ key: "merged", poolTargets: [cma, native, cma] });
    const states = new Map<EnvironmentId, { state: AccountPoolState }>([
      [
        desk,
        {
          state: {
            cmaRotationEnabled: true,
            pinnedAccountKey: "cma:account",
            excludedAccountKeys: [],
            accounts: [
              {
                kind: "cma",
                key: "cma:account",
                current: true,
                windows: [{ usedPercent: 100, resetsAt: NOW + 1 }],
              },
              {
                kind: "instance",
                key: "instance:codex",
                instanceId: ProviderInstanceId.make("codex"),
                modelSlugs: [],
                rateLimited: true,
                windows: [],
              },
            ],
          },
        },
      ],
      [
        cloud,
        {
          state: {
            cmaRotationEnabled: null,
            pinnedAccountKey: "cma:account",
            excludedAccountKeys: ["instance:codex"],
            accounts: [
              {
                kind: "instance",
                key: "instance:codex",
                instanceId: ProviderInstanceId.make("codex"),
                modelSlugs: [],
                current: true,
                windows: [{ usedPercent: 100, resetsAt: NOW }],
              },
            ],
          },
        },
      ],
    ]);

    expect([...getAccountPoolEnvironments([account])]).toEqual([
      [desk, { label: "Desk", hasCma: true }],
      [cloud, { label: "Cloud", hasCma: false }],
    ]);
    const rows = getAccountPoolRows(account, states, NOW);
    expect(rows).toMatchObject([
      {
        environmentId: desk,
        accountKey: "cma:account",
        pinned: true,
        excluded: false,
        current: "cma",
        rateLimited: true,
      },
      {
        environmentId: cloud,
        accountKey: "instance:codex",
        pinned: false,
        excluded: true,
        current: "instance",
        rateLimited: false,
      },
    ]);
    expect(getAccountPoolBadges(rows, true)).toEqual({
      current: true,
      active: false,
      pinned: true,
      excluded: true,
      rateLimited: true,
    });
    const staleQuota = getAccountPoolRows(account, states, NOW + 1);
    expect(getAccountPoolBadges(staleQuota, true).rateLimited).toBe(false);
    expect(getAccountPoolBadges(rows.slice(1), undefined).active).toBe(true);
  });

  it("keeps two separate rows when the same email has two distinct workspaces", () => {
    const first = makeAccount({
      key: "env-pc:cma:89bbe3",
      email: "shared@example.com",
      workspaceId: "89bbe3",
      cmaAccountId: "89bbe3",
      sourceLabel: "PC · CMA",
    });
    const second = makeAccount({
      key: "env-pc:cma:3dce8d",
      email: "shared@example.com",
      workspaceId: "3dce8d",
      cmaAccountId: "3dce8d",
      sourceLabel: "PC · CMA",
    });
    const ambiguousNative = makeAccount({
      key: "env-cloud:codex",
      email: "shared@example.com",
      workspaceId: undefined,
      sourceKind: undefined,
      sourceLabel: null,
      environments: [{ environmentId: EnvironmentId.make("env-cloud"), label: "Cloud" }],
    });

    const deduped = deduplicateUsageAccounts([first, second, ambiguousNative]);
    expect(deduped).toHaveLength(3);

    const groups = groupAccountsByProvider([first, second], NOW);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.mode).toBe("matrix");
    expect(groups[0]?.accounts).toHaveLength(2);
  });

  it("merges a workspace-less native account when the email has only one workspace", () => {
    const cloudEnv = EnvironmentId.make("env-cloud");
    const cma = makeAccount({
      key: "env-cloud:cma:89bbe3",
      email: "solo@example.com",
      workspaceId: "89bbe3",
      cmaAccountId: "89bbe3",
      sourceLabel: "Cloud · CMA",
      limits: {
        checkedAt: "2026-11-28T11:50:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 50 }],
      },
    });
    const native = makeAccount({
      key: "env-cloud:codex",
      email: "solo@example.com",
      displayName: "Codex",
      workspaceId: undefined,
      sourceKind: undefined,
      sourceLabel: null,
      environments: [{ environmentId: cloudEnv, label: "Cloud" }],
      redeem: {
        environmentId: cloudEnv,
        input: { instanceId: ProviderInstanceId.make("codex") },
      },
      limits: {
        checkedAt: "2026-11-28T11:59:00.000Z",
        windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 20 }],
      },
    });

    const deduped = deduplicateUsageAccounts([cma, native]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.sourceLabel).toBe("Cloud · CMA, Cloud · Codex");
    expect(deduped[0]?.limits.windows[0]?.usedPercent).toBe(20);
    // CMA has no redeem on this row, so it falls back to the working native provider path.
    expect(deduped[0]?.redeem).toEqual(native.redeem);
  });

  it("summarizes Antigravity windows by pool and picks separate winners per pool", () => {
    const accountA = makeAccount({
      key: "ag-a",
      driver: ANTIGRAVITY,
      displayName: "Antigravity",
      email: undefined,
      sourceKind: undefined,
      sourceLabel: null,
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude & GPT (shared) · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 45,
            windowDurationMins: 300,
            resetsAt: "2026-11-28T12:12:00.000Z",
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT (shared) · Weekly",
            usedPercent: 80,
            windowDurationMins: 10080,
            resetsAt: "2026-12-01T05:00:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 50,
            windowDurationMins: 10080,
            resetsAt: "2026-12-04T03:00:00.000Z",
          },
        ],
      },
    });
    const accountB = makeAccount({
      key: "ag-b",
      driver: ANTIGRAVITY,
      displayName: "Antigravity_casonhou",
      email: undefined,
      sourceKind: undefined,
      sourceLabel: null,
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude & GPT (shared) · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 36,
            windowDurationMins: 300,
            resetsAt: "2026-11-28T12:59:00.000Z",
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT (shared) · Weekly",
            usedPercent: 100,
            windowDurationMins: 10080,
            resetsAt: "2026-12-01T01:00:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 45,
            windowDurationMins: 10080,
            resetsAt: "2026-12-04T08:00:00.000Z",
          },
        ],
      },
    });

    const summaryA = summarizeAccountQuota(accountA, NOW);
    expect(summaryA.pools.map((pool) => [pool.id, pool.fiveHour?.id, pool.sevenDay?.id])).toEqual([
      ["3p", "3p-5h", "3p-weekly"],
      ["gemini", "gemini-5h", "gemini-weekly"],
    ]);

    const winnersForward = selectPoolAvailabilityWinners([accountA, accountB], NOW);
    const winnersReverse = selectPoolAvailabilityWinners([accountB, accountA], NOW);
    expect(
      winnersForward.map((w) => [
        w.poolId,
        w.account.key,
        w.fiveHourRemaining,
        w.sevenDayRemaining,
      ]),
    ).toEqual([
      ["3p", "ag-a", 100, 20],
      ["gemini", "ag-b", 64, 55],
    ]);
    expect(winnersReverse.map((w) => [w.poolId, w.account.key])).toEqual([
      ["3p", "ag-a"],
      ["gemini", "ag-b"],
    ]);
  });

  it("never falls back to a session window for 7D and pairs Gemini Carbon bucket IDs", () => {
    const twoSessionsOnly = makeAccount({
      key: "two-sessions",
      driver: CODEX,
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 10,
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            kind: "session",
            label: "5-hour alt",
            usedPercent: 20,
            windowDurationMins: 300,
          },
        ],
      },
    });
    expect(getWeeklyWindow(twoSessionsOnly)).toBeUndefined();

    const carbonAccount = makeAccount({
      key: "ag-carbon",
      driver: ANTIGRAVITY,
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "gemini-carbon-5h",
            kind: "session",
            label: "Gemini Carbon · 5-hour",
            usedPercent: 25,
            windowDurationMins: 300,
          },
          {
            id: "gemini-carbon-wtu-weekly",
            kind: "weekly",
            label: "Gemini Carbon · Weekly",
            usedPercent: 30,
            windowDurationMins: 10080,
          },
        ],
      },
    });
    const summary = summarizeAccountQuota(carbonAccount, NOW);
    expect(summary.pools).toHaveLength(1);
    expect(summary.pools[0]).toMatchObject({
      id: "gemini-carbon",
      fiveHour: { id: "gemini-carbon-5h" },
      sevenDay: { id: "gemini-carbon-wtu-weekly" },
    });

    // Exhausted 100/0 ranks below healthy 60/50
    const exhaustedWeekly = makeAccount({
      key: "exhausted-weekly",
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "7-day",
            usedPercent: 100,
            windowDurationMins: 10080,
          },
        ],
      },
    });
    const balanced = makeAccount({
      key: "balanced",
      limits: {
        checkedAt: "2026-11-28T11:55:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour",
            usedPercent: 40,
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "7-day",
            usedPercent: 50,
            windowDurationMins: 10080,
          },
        ],
      },
    });
    expect(
      sortProviderAccounts([exhaustedWeekly, balanced], "idlest", NOW).map((a) => a.key),
    ).toEqual(["balanced", "exhausted-weekly"]);
    expect(selectPoolAvailabilityWinners([exhaustedWeekly], NOW)).toEqual([]);
  });
});
