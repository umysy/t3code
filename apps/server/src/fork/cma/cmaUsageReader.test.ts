import { describe, expect, it } from "@effect/vitest";
import * as NodePath from "node:path";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import * as CmaUsageReader from "./cmaUsageReader.ts";
import { cmaProcessEnvironment, resolveCmaDirectory } from "./cmaEnvironment.ts";

const output = (stdout: string, code = 0, stderr = "") =>
  ({
    stdout,
    stderr,
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  }) satisfies ProcessRunner.ProcessRunOutput;

const readerWith = (
  status: string,
  subscription = JSON.stringify({ accounts: [] }),
  limits: ProcessRunner.ProcessRunOutput | string = JSON.stringify({ accounts: [] }),
  resets: ProcessRunner.ProcessRunOutput | string = "",
) =>
  CmaUsageReader.layer.pipe(
    Layer.provide(
      Layer.succeed(ProcessRunner.ProcessRunner, {
        run: (input: ProcessRunner.ProcessRunInput) => {
          if (input.args.includes("limits")) {
            return Effect.succeed(typeof limits === "string" ? output(limits) : limits);
          }
          if (input.args.includes("resets")) {
            return Effect.succeed(typeof resets === "string" ? output(resets) : resets);
          }
          if (input.args.includes("subscription")) {
            return Effect.succeed(output(subscription));
          }
          return Effect.succeed(output(status));
        },
      }),
    ),
  );

describe("CMA usage reader", () => {
  it("maps the optional T3 CMA directory to the child process without overriding an explicit CMA directory", () => {
    expect(
      cmaProcessEnvironment({
        T3CODE_CMA_DIR: "C:/t3/server-cma",
        PATH: "test",
      }),
    ).toMatchObject({
      T3CODE_CMA_DIR: "C:/t3/server-cma",
      CODEX_MULTI_AUTH_DIR: "C:/t3/server-cma",
    });
    expect(
      cmaProcessEnvironment({
        T3CODE_CMA_DIR: "C:/t3/server-cma",
        CODEX_MULTI_AUTH_DIR: "C:/explicit",
      }),
    ).toMatchObject({ CODEX_MULTI_AUTH_DIR: "C:/explicit" });
    expect(resolveCmaDirectory({ T3CODE_HOME: "C:/t3/server" })).toBe(
      NodePath.join("C:/t3/server", "codex-multi-auth"),
    );
  });

  it("keeps sign-in and cooldown markers even if cached percentages show room", () => {
    const accounts = CmaUsageReader.normalizeCmaUsage(
      {
        accounts: [
          "token-invalid — re-login needed",
          "cooldown:auth-failure",
          "rate-limited",
          "current",
        ].map((marker, index) => ({
          id: String(index),
          markers: [marker],
          quota: { updatedAt: 1700000000000, primary: { usedPercent: 5, windowMinutes: 300 } },
        })),
      },
      { accounts: [] },
      "2023-11-14T22:13:20.000Z",
    );
    expect(accounts.map((account) => Boolean(account.error))).toEqual([true, true, true, false]);
  });
  it("normalizes every account and both quota windows", () => {
    const status = {
      accounts: [
        {
          id: "acct-a",
          email: "a@example.test",
          enabled: true,
          current: true,
          quota: {
            updatedAt: 1_700_000_000_000,
            primary: { usedPercent: 12, windowMinutes: 420, resetAtMs: 1_700_025_200_000 },
            secondary: { usedPercent: 34, windowMinutes: 10_080, resetAtMs: 1_700_604_800_000 },
          },
        },
        { id: "acct-b", enabled: false, quota: { updatedAt: 1_700_000_001_000, primary: null } },
        { id: "acct-c", enabled: true, quota: { primary: { usedPercent: 99 } } },
      ],
    };
    const subscription = {
      accounts: [
        {
          id: "acct-a",
          planType: "plus",
          planDisplayName: "ChatGPT Plus",
          billingPeriod: "monthly",
          active: true,
          expiresAt: "2026-01-02T03:04:05.000Z",
          renewsAt: "2026-01-02T03:04:05.000Z",
          willRenew: true,
        },
      ],
    };
    const accounts = CmaUsageReader.normalizeCmaUsage(
      status,
      subscription,
      "2023-11-14T22:13:20.000Z",
    );
    expect(accounts).toHaveLength(3);
    expect(accounts[0]).toMatchObject({
      id: "acct-a",
      email: "a@example.test",
      enabled: true,
      current: true,
      plan: "ChatGPT Plus",
      subscription: {
        planType: "plus",
        planDisplayName: "ChatGPT Plus",
        billingPeriod: "monthly",
        active: true,
        expiresAt: "2026-01-02T03:04:05.000Z",
        renewsAt: "2026-01-02T03:04:05.000Z",
        willRenew: true,
      },
      quota: {
        checkedAt: "2023-11-14T22:13:20.000Z",
        windows: [
          {
            id: "primary",
            label: "7-hour",
            usedPercent: 12,
            windowMinutes: 420,
            resetsAt: "2023-11-15T05:13:20.000Z",
          },
          {
            id: "secondary",
            label: "7-day",
            usedPercent: 34,
            windowMinutes: 10080,
            resetsAt: "2023-11-21T22:13:20.000Z",
          },
        ],
      },
    });
    expect(accounts[1]).toMatchObject({ id: "acct-b", enabled: false, quota: { windows: [] } });
    expect(accounts[2]).toMatchObject({
      id: "acct-c",
      quota: { windows: [{ id: "primary", usedPercent: 99, label: "5-hour" }] },
    });
  });

  it("drops zero-length quota windows and keeps weekly-only primary windows", () => {
    const accounts = CmaUsageReader.normalizeCmaUsage(
      {
        accounts: [
          {
            id: "acct-a",
            quota: {
              primary: { usedPercent: 100, windowMinutes: 10_080 },
              secondary: { usedPercent: 0, windowMinutes: 0 },
            },
          },
        ],
      },
      { accounts: [] },
      "2023-11-14T22:13:20.000Z",
    );
    expect(accounts[0]?.quota.windows).toEqual([
      { id: "primary", label: "7-day", usedPercent: 100, windowMinutes: 10_080 },
    ]);
  });

  it.effect("reports a typed failure without command output", () =>
    Effect.gen(function* () {
      const reader = yield* CmaUsageReader.CmaUsageReader;
      const error = yield* reader.read.pipe(Effect.flip);
      expect(error._tag).toBe("CmaProbeFailure");
      expect(error.kind).toBe("invalidJson");
      expect(error.message).not.toContain("secret");
    }).pipe(Effect.provide(readerWith('{"accounts": [} secret-token'))),
  );

  it.effect("falls back to JSON written to stderr", () =>
    Effect.gen(function* () {
      const reader = yield* CmaUsageReader.CmaUsageReader;
      const accounts = yield* reader.read;
      expect(accounts[0]?.id).toBe("acct-a");
    }).pipe(
      Effect.provide(
        CmaUsageReader.layer.pipe(
          Layer.provide(
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (input: ProcessRunner.ProcessRunInput) =>
                Effect.succeed(
                  input.args.includes("status")
                    ? output("not-json", 0, JSON.stringify({ accounts: [{ id: "acct-a" }] }))
                    : output(JSON.stringify({ accounts: [] })),
                ),
            }),
          ),
        ),
      ),
    ),
  );

  it("extracts the first JSON document from CLI output", () => {
    expect(
      CmaUsageReader.decodeCmaJson('{"accounts":[{"id":"acct-a"}]}\nwarning: {not-json}\n'),
    ).toEqual({ accounts: [{ id: "acct-a" }] });
  });

  it("strips terminal control bytes around the JSON document", () => {
    expect(
      CmaUsageReader.decodeCmaJson(
        '\u001b[?25l\u0000{"accounts":[{"id":"acct-a"}]}\u0000\u001b[?25h',
      ),
    ).toEqual({ accounts: [{ id: "acct-a" }] });
  });

  it("reports malformed quota windows as typed status probe failures", () => {
    for (const quota of [
      { primary: "not-an-object" },
      { primary: { usedPercent: 101 } },
      { primary: { usedPercent: 10, windowMinutes: -1 } },
    ]) {
      expect(() =>
        CmaUsageReader.normalizeCmaUsage(
          { accounts: [{ id: "acct-a", quota }] },
          { accounts: [] },
          "2026-11-21T00:00:00.000Z",
        ),
      ).toThrowError(
        expect.objectContaining({
          _tag: "CmaProbeFailure",
          command: "status",
          kind: "invalidJson",
        }),
      );
    }
  });

  it("leaves subscription expiry unknown when CMA omits it", () => {
    const accounts = CmaUsageReader.normalizeCmaUsage(
      {
        accounts: [
          {
            id: "acct-a",
            quota: {
              primary: { usedPercent: 12, resetAtMs: 1_800_000_000_000 },
            },
          },
        ],
      },
      { accounts: [{ id: "acct-a", planDisplayName: "ChatGPT Plus", renewsAt: "2026-12-01" }] },
      "2026-11-21T00:00:00.000Z",
    );

    expect(accounts[0]?.subscription).toEqual({
      planDisplayName: "ChatGPT Plus",
      renewsAt: "2026-12-01T00:00:00.000Z",
    });
    expect(accounts[0]?.subscription?.expiresAt).toBeUndefined();
    expect(accounts[0]?.quota.windows[0]?.resetsAt).toBe("2027-01-15T08:00:00.000Z");
  });

  it("uses CMA's reported window duration for the quota label", () => {
    const accounts = CmaUsageReader.normalizeCmaUsage(
      { accounts: [{ id: "acct-a", quota: { primary: { usedPercent: 12, windowMinutes: 300 } } }] },
      { accounts: [] },
      "2026-11-21T00:00:00.000Z",
    );

    expect(accounts[0]?.quota.windows[0]?.label).toBe("5-hour");
    expect(accounts[0]?.quota.checkedAt).not.toBe("2026-11-21T00:00:00.000Z");
  });

  it("accepts CMA status rows with an empty quota window and derives identity from labels", () => {
    const accounts = CmaUsageReader.normalizeCmaUsage(
      {
        accounts: [
          {
            label: "Account 1 (Token account [id:89bbe3], person@example.com, id:89bbe3)",
            enabled: true,
            current: true,
            subscription: { planType: "plus", planLabel: "Plus" },
            quota: {
              updatedAt: 1_700_000_000_000,
              primary: {},
              secondary: { usedPercent: 35, windowMinutes: 10_080, resetAtMs: 1_700_604_800_000 },
            },
          },
        ],
      },
      {
        accounts: [
          {
            index: 0,
            label: "Account 1 (Token account [id:89bbe3], pe***@***.com, id:89bbe3)",
            planType: "plus",
            planDisplayName: "Plus",
            expiresAt: "2026-12-19T20:36:56+00:00",
          },
        ],
      },
      "2023-11-14T22:13:20.000Z",
    );

    expect(accounts[0]).toMatchObject({
      id: "89bbe3",
      email: "person@example.com",
      plan: "Plus",
      subscription: {
        planDisplayName: "Plus",
        expiresAt: "2026-12-19T20:36:56.000Z",
      },
      quota: {
        windows: [
          {
            id: "secondary",
            usedPercent: 35,
            windowMinutes: 10_080,
          },
        ],
      },
    });
  });

  it.effect("prefers refreshed limits --json --refresh quota over stale status cache", () =>
    Effect.gen(function* () {
      const invokedArgs: Array<ReadonlyArray<string>> = [];
      const layer = CmaUsageReader.layer.pipe(
        Layer.provide(
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input: ProcessRunner.ProcessRunInput) => {
              invokedArgs.push(input.args);
              if (input.args.includes("forecast")) {
                return Effect.succeed(
                  output(JSON.stringify({ liveProbe: true, probeErrors: ["private detail"] })),
                );
              }
              if (input.args.includes("limits")) {
                return Effect.succeed(
                  output(
                    JSON.stringify({
                      mode: "live",
                      accounts: [
                        {
                          index: 0,
                          label: "Account 1 (Token account [id:89bbe3], pe***@***.com, id:89bbe3)",
                          enabled: true,
                          current: true,
                          quota: {
                            updatedAt: 1_700_005_000_000,
                            primary: {
                              usedPercent: 4,
                              windowMinutes: 300,
                              resetAtMs: null,
                            },
                            secondary: {
                              usedPercent: 95,
                              windowMinutes: 10_080,
                              resetAtMs: 1_700_609_800_000,
                            },
                          },
                        },
                      ],
                    }),
                  ),
                );
              }
              if (input.args.includes("subscription")) {
                return Effect.succeed(
                  output(
                    JSON.stringify({
                      accounts: [
                        {
                          index: 0,
                          label: "Account 1 (Token account [id:89bbe3], pe***@***.com, id:89bbe3)",
                          planType: "plus",
                          planDisplayName: "Plus",
                        },
                      ],
                    }),
                  ),
                );
              }
              return Effect.succeed(
                output(
                  JSON.stringify({
                    accounts: [
                      {
                        label:
                          "Account 1 (Token account [id:89bbe3], person@example.com, id:89bbe3)",
                        enabled: true,
                        current: true,
                        quota: {
                          updatedAt: 1_700_000_000_000,
                          primary: {},
                          secondary: {
                            usedPercent: 75,
                            windowMinutes: 10_080,
                            resetAtMs: 1_700_604_800_000,
                          },
                        },
                      },
                    ],
                  }),
                ),
              );
            },
          }),
        ),
      );
      const reader = yield* CmaUsageReader.CmaUsageReader.pipe(Effect.provide(layer));
      const stages: number[] = [];
      const accounts = yield* reader.readProgress(false, (rows) =>
        Effect.sync(() => {
          stages.push(rows[0]?.quota.windows[0]?.usedPercent ?? -1);
          expect(invokedArgs.some((args) => args.includes("resets"))).toBe(false);
        }),
      );
      expect(stages).toEqual([75, 4]);
      yield* reader.read;
      expect(invokedArgs.filter((args) => args.includes("subscription"))).toHaveLength(1);
      expect(invokedArgs.filter((args) => args.includes("resets"))).toHaveLength(1);
      expect(invokedArgs.filter((args) => args.includes("limits"))).toHaveLength(2);
      yield* TestClock.setTime(1_700_000_001_000);
      const recent = yield* reader.read;
      expect(recent[0]?.quota.windows[0]?.usedPercent).toBe(75);
      expect(invokedArgs.filter((args) => args.includes("limits"))).toHaveLength(2);
      expect(invokedArgs.some((args) => args.includes("forecast"))).toBe(false);
      const failedLive = yield* reader.readProgress(true, () => Effect.void).pipe(Effect.flip);
      expect(failedLive.command).toBe("forecast");
      expect(failedLive.message).not.toContain("private detail");
      yield* reader.readProgress(true, () => Effect.void);
      expect(
        invokedArgs.filter((args) => args.includes("forecast") && args.includes("--live")),
      ).toHaveLength(1);
      yield* TestClock.adjust("5 minutes");
      yield* reader.read;
      expect(invokedArgs.filter((args) => args.includes("limits"))).toHaveLength(3);
      expect(
        invokedArgs.some((args) => args.includes("limits") && args.includes("--refresh")),
      ).toBe(true);
      expect(accounts[0]).toMatchObject({
        id: "89bbe3",
        email: "person@example.com",
        plan: "Plus",
        quota: {
          checkedAt: "2023-11-14T23:36:40.000Z",
          windows: [
            { id: "primary", label: "5-hour", usedPercent: 4, windowMinutes: 300 },
            { id: "secondary", label: "7-day", usedPercent: 95, windowMinutes: 10_080 },
          ],
        },
      });
    }),
  );

  it.effect("falls back to status cache when limits --json --refresh fails", () =>
    Effect.gen(function* () {
      const reader = yield* CmaUsageReader.CmaUsageReader;
      const accounts = yield* reader.read;
      expect(accounts[0]).toMatchObject({
        id: "acct-a",
        quota: {
          checkedAt: "2023-11-14T22:13:20.000Z",
          windows: [{ id: "secondary", label: "7-day", usedPercent: 75, windowMinutes: 10_080 }],
        },
      });
    }).pipe(
      Effect.provide(
        readerWith(
          JSON.stringify({
            accounts: [
              {
                id: "acct-a",
                quota: {
                  updatedAt: 1_700_000_000_000,
                  secondary: { usedPercent: 75, windowMinutes: 10_080 },
                },
              },
            ],
          }),
          JSON.stringify({ accounts: [] }),
          output("", 1, "unknown command: limits"),
        ),
      ),
    ),
  );

  it.effect("reads reset credits from resets list --refresh and falls back to status count", () =>
    Effect.gen(function* () {
      const reader = yield* CmaUsageReader.CmaUsageReader;
      const accounts = yield* reader.read;
      expect(accounts[0]?.workspaceId).toBe("89bbe3");
      expect(accounts[0]?.resetCredits).toEqual({
        availableCount: 2,
        nextExpiresAt: "2026-12-13T05:28:43.000Z",
        nextCreditId: CmaUsageReader.CMA_NEXT_RESET_CREDIT_ID,
        options: [
          {
            creditId: CmaUsageReader.CMA_NEXT_RESET_CREDIT_ID,
            label: "Full reset (Weekly + 5 hr)",
            description: "Clears the current rate-limit windows.",
            availableCount: 2,
            expiresAt: "2026-12-13T05:28:43.000Z",
          },
        ],
      });
      expect(accounts[1]?.resetCredits).toEqual({
        availableCount: 1,
        nextCreditId: CmaUsageReader.CMA_NEXT_RESET_CREDIT_ID,
      });
    }).pipe(
      Effect.provide(
        readerWith(
          JSON.stringify({
            accounts: [
              {
                index: 0,
                label: "Account 1 (Token account [id:89bbe3], person@example.com, id:89bbe3)",
                resetCreditsAvailable: 1,
                quota: { updatedAt: 1_700_000_000_000 },
              },
              {
                index: 1,
                id: "acct-b",
                resetCreditsAvailable: 1,
                quota: { updatedAt: 1_700_000_000_000 },
              },
            ],
          }),
          JSON.stringify({ accounts: [] }),
          JSON.stringify({ accounts: [] }),
          [
            "Refreshing reset-credit availability...",
            "Account 1 (person@example.com): 2 reset credits (checked 0s ago)",
            "   - credit #1: expires 2026-12-26T14:01:04.000Z (Full reset (Weekly + 5 hr))",
            "   - credit #2: expires 2026-12-13T05:28:43.000Z (Full reset (Weekly + 5 hr))",
          ].join("\n"),
        ),
      ),
    ),
  );

  it("parses all CMA reset-credit redemption outcomes", () => {
    expect(CmaUsageReader.parseCmaRedeemOutcome("Account 1: reset. Usage was re-read.")).toBe(
      "reset",
    );
    expect(
      CmaUsageReader.parseCmaRedeemOutcome("Account 2: nothingToReset. Usage was re-read."),
    ).toBe("nothingToReset");
    expect(CmaUsageReader.parseCmaRedeemOutcome("Account 1: noCredit. Usage was re-read.")).toBe(
      "noCredit",
    );
    expect(
      CmaUsageReader.parseCmaRedeemOutcome("Account 1: alreadyRedeemed. Usage was re-read."),
    ).toBe("alreadyRedeemed");
    expect(CmaUsageReader.parseCmaRedeemOutcome("unexpected output")).toBeUndefined();
  });

  it.effect("redeems a CMA reset credit by resolving the current account number", () => {
    const calls: Array<readonly string[]> = [];
    const statusJson = JSON.stringify({
      accounts: [
        {
          index: 0,
          label: "Account 1 (Token account [id:89bbe3], first@example.com, id:89bbe3)",
          enabled: true,
        },
        {
          index: 1,
          label: "Account 2 (Token account [id:3dce8d], second@example.com, id:3dce8d)",
          enabled: true,
        },
      ],
    });
    return Effect.gen(function* () {
      const reader = yield* CmaUsageReader.CmaUsageReader;
      const result = yield* reader.redeemResetCredit("3dce8d");
      expect(result).toEqual({ outcome: "reset" });
      expect(calls.some((args) => args.includes("redeem") && args.includes("2"))).toBe(true);
    }).pipe(
      Effect.provide(
        CmaUsageReader.layer.pipe(
          Layer.provide(
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (input: ProcessRunner.ProcessRunInput) => {
                calls.push(input.args);
                if (input.args.includes("resets") && input.args.includes("redeem")) {
                  return Effect.succeed(output("Account 2: reset. Usage was re-read."));
                }
                return Effect.succeed(output(statusJson));
              },
            }),
          ),
        ),
      ),
    );
  });

  it.effect(
    "translates missing accounts and CMA redeem CLI failures into UsageLimitSourceError",
    () =>
      Effect.gen(function* () {
        const reader = yield* CmaUsageReader.CmaUsageReader;
        const missing = yield* reader.redeemResetCredit("missing-id").pipe(Effect.flip);
        expect(missing._tag).toBe("UsageLimitSourceError");
        expect(missing.detail).toContain("missing");

        const disabled = yield* reader.redeemResetCredit("disabled-id").pipe(Effect.flip);
        expect(disabled._tag).toBe("UsageLimitSourceError");
        expect(disabled.detail).toContain("disabled");

        const failed = yield* reader.redeemResetCredit("89bbe3").pipe(Effect.flip);
        expect(failed._tag).toBe("UsageLimitSourceError");
        expect(failed.detail).toContain("No reset credit was redeemed.");
      }).pipe(
        Effect.provide(
          CmaUsageReader.layer.pipe(
            Layer.provide(
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: (input: ProcessRunner.ProcessRunInput) => {
                  if (input.args.includes("resets") && input.args.includes("redeem")) {
                    return Effect.succeed(
                      output(
                        "",
                        1,
                        "No reset credit was redeemed. Availability could not be confirmed.",
                      ),
                    );
                  }
                  return Effect.succeed(
                    output(
                      JSON.stringify({
                        accounts: [
                          {
                            index: 0,
                            label:
                              "Account 1 (Token account [id:89bbe3], a@example.com, id:89bbe3)",
                            enabled: true,
                          },
                          {
                            index: 1,
                            id: "disabled-id",
                            enabled: false,
                          },
                        ],
                      }),
                    ),
                  );
                },
              }),
            ),
          ),
        ),
      ),
  );
});
