import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";

import {
  computePoolWakeAt,
  selectAccount,
  selectProactiveSwitch,
  type AccountPoolEntry,
} from "./accountPoolSelection.ts";

const instance = (name: string, resetsAt: number, usedPercent = 25, modelSlugs = ["requested"]) =>
  ({
    kind: "instance",
    key: `instance:${name}`,
    instanceId: ProviderInstanceId.make(name),
    modelSlugs,
    windows: [{ usedPercent, resetsAt }],
  }) satisfies AccountPoolEntry;

const now = 1_000;

describe("account pool selection", () => {
  it("uses sooner expiry, then the largest usable quota for a tie", () => {
    const sooner = instance("sooner", 2_000, 80);
    const moreRemaining = instance("remaining", 2_000, 70);
    const later = instance("later", 3_000, 5);
    expect(
      selectAccount({ accounts: [later, sooner, moreRemaining], modelSlug: "requested", now }),
    ).toEqual({ action: "switch", account: moreRemaining });
  });

  it("skips disabled, excluded, exhausted, rate-limited, and tried accounts", () => {
    const available = instance("available", 4_000);
    const input = {
      accounts: [
        { ...instance("disabled", 1_100), enabled: false },
        { ...instance("excluded", 1_200), excluded: true },
        { ...instance("limited", 1_300), rateLimited: true },
        {
          ...instance("exhausted", 1_400),
          windows: [
            { usedPercent: 20, resetsAt: 1_400 },
            { usedPercent: 100, resetsAt: 2_500 },
          ],
        },
        instance("saved-exclusion", 1_500),
        instance("tried", 1_600),
        { ...available, windows: [...available.windows, { usedPercent: 100, resetsAt: now }] },
      ],
      failedAccountKeys: new Set(["instance:tried"]),
      excludedAccountKeys: new Set(["instance:saved-exclusion"]),
      modelSlug: "requested",
      now,
    };
    expect(selectAccount(input)).toMatchObject({
      action: "switch",
      account: { key: available.key },
    });
    expect(selectAccount({ ...input, pinnedAccountKey: "instance:removed" })).toMatchObject({
      action: "switch",
      account: { key: available.key },
    });
    expect(selectAccount({ ...input, pinnedAccountKey: available.key })).toEqual({
      action: "pinned",
    });
  });

  it("only fails over to an instance that offers the requested model", () => {
    const other = instance("other", 2_000, 1, ["cheaper"]);
    const compatible = instance("compatible", 3_000);
    const input = { modelSlug: "requested", now };
    expect(selectAccount({ ...input, accounts: [other, compatible] })).toEqual({
      action: "switch",
      account: compatible,
    });
    expect(selectAccount({ ...input, accounts: [other] })).toEqual({
      action: "exhausted",
      wakeAt: null,
    });
  });

  it("wakes at the first account whose exhausted windows have all reset", () => {
    const weekly = now + 5 * 24 * 60 * 60_000;
    const hourly = now + 20 * 60_000;
    const sooner = weekly - 60_000;
    const input = {
      modelSlug: "requested",
      now,
      accounts: [
        {
          ...instance("weekly", sooner, 100),
          windows: [
            { usedPercent: 30, resetsAt: hourly },
            { usedPercent: 100, resetsAt: sooner },
          ],
        },
        {
          ...instance("hourly", weekly, 100),
          windows: [
            { usedPercent: 100, resetsAt: weekly },
            { usedPercent: 100, resetsAt: hourly },
          ],
        },
        { ...instance("excluded-early", 1_100, 100), excluded: true },
        instance("unsupported-early", 1_200, 100, ["cheaper"]),
      ],
    };
    expect(selectAccount(input)).toEqual({ action: "exhausted", wakeAt: sooner });
    expect(
      computePoolWakeAt({
        ...input,
        pinnedAccountKey: "instance:weekly",
        excludedAccountKeys: new Set(["instance:weekly"]),
      }),
    ).toBe(sooner);
  });

  it("spends 5h quota first, moves on once it is used up, and returns when it resets", () => {
    const now = 1_000;
    const with5h: AccountPoolEntry = {
      kind: "cma",
      key: "cma:with-5h",
      accountRef: "1",
      windows: [
        { kind: "session", usedPercent: 20, resetsAt: now + 5 * 3_600_000 },
        { kind: "weekly", usedPercent: 40, resetsAt: now + 6 * 86_400_000 },
      ],
    };
    const weeklyOnly: AccountPoolEntry = {
      kind: "cma",
      key: "cma:weekly-only",
      accountRef: "2",
      windows: [{ kind: "weekly", usedPercent: 0, resetsAt: now + 2 * 3_600_000 }],
    };

    // Even though weeklyOnly resets sooner and has 100% left, selectAccount prefers healthy 5h.
    expect(selectAccount({ accounts: [weeklyOnly, with5h], modelSlug: "gpt", now })).toEqual({
      action: "switch",
      account: with5h,
    });

    // The 5h quota is spent to the end before weeklyOnly takes over.
    const with5hUsed = (usedPercent: number): AccountPoolEntry => ({
      ...with5h,
      windows: [
        { kind: "session", usedPercent, resetsAt: now + 3_600_000 },
        { kind: "weekly", usedPercent: 40, resetsAt: now + 6 * 86_400_000 },
      ],
    });
    const leave = (current: AccountPoolEntry) =>
      selectProactiveSwitch({
        accounts: [current, weeklyOnly],
        currentAccountKey: current.key,
        modelSlug: "gpt",
        now,
      });
    expect(leave(with5hUsed(99))).toEqual({ action: "keep" });
    expect(leave(with5hUsed(100))).toEqual({
      action: "switch",
      reason: "session_used_up",
      account: weeklyOnly,
    });

    // Once 5h recovers, proactively fail back from weeklyOnly to the 5h account.
    expect(
      selectProactiveSwitch({
        accounts: [with5h, weeklyOnly],
        currentAccountKey: weeklyOnly.key,
        modelSlug: "gpt",
        now,
      }),
    ).toEqual({ action: "switch", reason: "session_restored", account: with5h });

    // Respects manual pin (never proactively switches while pinned).
    expect(
      selectProactiveSwitch({
        accounts: [with5h, weeklyOnly],
        currentAccountKey: weeklyOnly.key,
        pinnedAccountKey: weeklyOnly.key,
        modelSlug: "gpt",
        now,
      }),
    ).toEqual({ action: "keep" });

    // Never moves between two accounts that are both used up.
    const secondUsedUp: AccountPoolEntry = {
      kind: "cma",
      key: "cma:second-used-up",
      accountRef: "3",
      windows: [
        { kind: "session", usedPercent: 100, resetsAt: now + 90_000 },
        { kind: "weekly", usedPercent: 25, resetsAt: now + 86_400_000 },
      ],
    };
    expect(
      selectProactiveSwitch({
        accounts: [with5hUsed(100), secondUsedUp],
        currentAccountKey: with5h.key,
        modelSlug: "gpt",
        now,
      }),
    ).toEqual({ action: "keep" });
  });
});
