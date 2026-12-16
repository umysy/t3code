#!/usr/bin/env node

import { existsSync } from "node:fs";

const failFile = process.env.T3_CMA_FIXTURE_FAIL_FILE;

if (process.env.T3CODE_ENVIRONMENT_ROLE !== "test") {
  process.stderr.write("The CMA usage fixture is restricted to a test environment.\n");
  process.exitCode = 2;
} else if (
  process.env.T3_CMA_FIXTURE_FAIL === "1" ||
  (failFile !== undefined && existsSync(failFile))
) {
  process.stderr.write("fixture CMA refresh failed\n");
  process.exitCode = 1;
} else {
  const command = process.argv[2];
  const status = {
    accounts: [
      {
        id: "fixture-plus",
        email: "plus@example.test",
        plan: "ChatGPT Plus",
        enabled: true,
        current: true,
        quota: {
          updatedAt: Date.parse("2026-12-17T00:00:00.000Z"),
          primary: {
            usedPercent: 24,
            windowMinutes: 300,
            resetAtMs: Date.parse("2026-12-17T04:00:00.000Z"),
          },
          secondary: {
            usedPercent: 41,
            windowMinutes: 10080,
            resetAtMs: Date.parse("2026-12-22T00:00:00.000Z"),
          },
        },
      },
      {
        id: "fixture-pro",
        email: "pro@example.test",
        plan: "ChatGPT Pro",
        enabled: true,
        current: false,
        quota: {
          updatedAt: Date.parse("2026-12-17T00:00:00.000Z"),
          primary: {
            usedPercent: 68,
            windowMinutes: 300,
            resetAtMs: Date.parse("2026-12-17T03:00:00.000Z"),
          },
          secondary: {
            usedPercent: 12,
            windowMinutes: 10080,
            resetAtMs: Date.parse("2026-12-21T00:00:00.000Z"),
          },
        },
      },
      {
        id: "fixture-disabled",
        email: "disabled@example.test",
        plan: "ChatGPT Plus",
        enabled: false,
        current: false,
        quota: {
          updatedAt: Date.parse("2026-12-17T00:00:00.000Z"),
          primary: {
            usedPercent: 100,
            windowMinutes: 300,
            resetAtMs: Date.parse("2026-12-17T05:00:00.000Z"),
          },
          secondary: {
            usedPercent: 100,
            windowMinutes: 10080,
            resetAtMs: Date.parse("2026-12-24T00:00:00.000Z"),
          },
        },
      },
    ],
  };
  const subscription = {
    accounts: [
      {
        id: "fixture-plus",
        planType: "plus",
        planDisplayName: "ChatGPT Plus",
        billingPeriod: "monthly",
        active: true,
        expiresAt: "2027-01-17T00:00:00.000Z",
        renewsAt: "2027-01-17T00:00:00.000Z",
        willRenew: true,
      },
      {
        id: "fixture-pro",
        planType: "pro",
        planDisplayName: "ChatGPT Pro",
        billingPeriod: "annual",
        active: true,
        expiresAt: "2027-06-17T00:00:00.000Z",
        willRenew: false,
      },
      {
        id: "fixture-disabled",
        planType: "plus",
        planDisplayName: "ChatGPT Plus",
        billingPeriod: "monthly",
        active: false,
        expiresAt: "2026-11-30T00:00:00.000Z",
        willRenew: false,
      },
    ],
  };
  if (command === "status") process.stdout.write(`${JSON.stringify(status)}\n`);
  else if (command === "subscription") process.stdout.write(`${JSON.stringify(subscription)}\n`);
  else {
    process.stderr.write("Expected status or subscription.\n");
    process.exitCode = 2;
  }
}
