import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { UsageAccountMatrixSection } from "./UsageAccountMatrixSection";

const checkedAt = "2026-10-25T16:00:00.000Z";
const codex = ProviderDriverKind.make("codex");

function cmaAccounts() {
  return collectLimitAccounts(
    new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("cma"),
                kind: "cma" as const,
                label: "CMA",
                checkedAt,
                accounts: [
                  {
                    id: "work-account",
                    driver: codex,
                    email: "work@example.com",
                    enabled: true,
                    current: true,
                    subscription: { expiresAt: "2026-10-25T16:30:00.000Z" },
                    usageLimits: {
                      checkedAt,
                      windows: [
                        {
                          id: "primary",
                          kind: "session" as const,
                          label: "5-hour",
                          usedPercent: 25,
                          resetsAt: "2026-10-25T20:00:00.000Z",
                        },
                      ],
                    },
                  },
                  {
                    id: "broken-account",
                    driver: codex,
                    email: "broken@example.com",
                    enabled: true,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "probeFailed" as const, message: "Token expired" },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]),
  );
}

describe("UsageAccountMatrixSection", () => {
  it("expands the deep-linked account and retries failed accounts", async () => {
    const accounts = cmaAccounts();
    const work = accounts.find((account) => account.email === "work@example.com");
    const onRetry = vi.fn();
    await using screen = await render(
      <UsageAccountMatrixSection
        accounts={accounts}
        now={Date.parse(checkedAt)}
        initialExpandedAccountKey={work?.key}
        onRetry={onRetry}
      />,
    );

    await expect.element(screen.getByText("2 accounts")).toBeVisible();
    // An expiry on the same day as `now` must still show its date, not just a time.
    await expect.element(screen.getByText(/Expires .*2026/)).toBeVisible();
    await expect.element(screen.getByText("Token expired")).toBeVisible();
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("keeps measured quota and warning visible together without exposing email", async () => {
    const accounts = cmaAccounts().map((a) =>
      a.limits.unavailable
        ? {
            ...a,
            limits: {
              ...a.limits,
              unavailable: { ...a.limits.unavailable, message: "Cooling down broken@example.com" },
              windows: [
                { id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent: 17 },
              ],
            },
          }
        : a,
    );
    await using screen = await render(
      <UsageAccountMatrixSection accounts={accounts} now={Date.parse(checkedAt)} />,
    );
    const row = screen.getByRole("button", { name: /Cooling down/ });
    await expect.element(row.getByText("83%")).toBeVisible();
    await expect.element(row.getByText(/Updated/)).toBeVisible();
    await expect.element(row.getByText("Cooling down •••", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/broken@example\.com/)).not.toBeInTheDocument();
  });
  it("marks old measurements without requiring the user to expand the account", async () => {
    const accounts = cmaAccounts();
    await using screen = await render(
      <UsageAccountMatrixSection accounts={accounts} now={Date.parse(checkedAt) + 360000} />,
    );
    await expect.element(screen.getByText(/⚠ .*Updated/)).toBeVisible();
    await screen.rerender(
      <UsageAccountMatrixSection accounts={accounts} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText(/⚠ .*Updated/)).not.toBeInTheDocument();
  });
  it("reveals and hides all account emails together across header, rows, and expanded card", async () => {
    window.localStorage.removeItem("t3code:fork:usage-email-revealed:v1");
    const accounts = cmaAccounts();
    const work = accounts.find((account) => account.email === "work@example.com");
    await using screen = await render(
      <UsageAccountMatrixSection
        accounts={accounts}
        now={Date.parse(checkedAt)}
        initialExpandedAccountKey={work?.key}
      />,
    );

    await expect.element(screen.getByText("work@example.com")).not.toBeInTheDocument();
    await expect.element(screen.getByText("broken@example.com")).not.toBeInTheDocument();

    // Clicking any toggle button (header eye or blurred email) reveals every email consistently.
    await screen.getByRole("button", { name: "Toggle account email visibility" }).first().click();

    await expect.element(screen.getByText("work@example.com").first()).toBeVisible();
    await expect.element(screen.getByText("broken@example.com")).toBeVisible();
    expect(window.localStorage.getItem("t3code:fork:usage-email-revealed:v1")).toBe("true");
  });
});
