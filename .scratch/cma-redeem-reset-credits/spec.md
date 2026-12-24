# Use CMA reset credits from the Usage view

Status: done
Implemented in 36f1ba46d2 (2026-12-01), on `fork/main` and in 0.1.17-fork.2.
Target: next fork release (after 0.1.13-fork.5). Recorded 2026-11-30.

## Problem

The user can see reset credits in Usage but cannot use them. Official T3 Code offers a "use" button for reset credits, and the user remembers being able to click it.

## What is known

- Official redemption exists for Codex/Claude provider accounts (`apps/server/src/provider/resetCreditCoordinator.ts`) and for CLIProxy sources (`UsageLimitSources.consumeResetCredit` → `cliproxyApi.consume`). The web shows the button only when an account has `redeem` set and `limits.resetCredits.availableCount > 0` (`apps/web/src/components/usage/UsageLimitsPooled.tsx`, `RedeemableSegment`), and disables it without the providers-manage scope.
- The fork's CMA source (`apps/server/src/usage/cmaUsageReader.ts`, `cmaAccount` in `UsageLimitSources.ts`) does not carry reset credits or a redeem target, so CMA accounts can never show the button.
- CMA already supports this: `codex-multi-auth status --json` reports `resetCreditsAvailable` per account, `codex-multi-auth resets list [--refresh]` lists credits with expiry and kind (for example "Full reset (Weekly + 5 hr)"), and `codex-multi-auth resets redeem <account-number>` redeems one.

## Where the user sees it

Mobile Usage → Limits → Codex account rows (2026-11-30 screenshot): the qq.com account shows a ticket badge "2" with no way to use it. On `fork/main` the CMA reader already passes `availableCount` from `resetCreditsAvailable`, but no `nextCreditId`, so `redeem` stays null. Do this together with `.scratch/usage-account-dedup/spec.md`, which merges the duplicate rows.

## Expected behavior

1. CMA accounts show available reset credits (count, earliest expiry, what they restore).
2. A "use" action redeems one credit through `codex-multi-auth resets redeem <n>`, with the same confirm dialog and permission check as official redemption, then refreshes the CMA reading.
3. Keep it a service method on the server (agents and MCP can reach it), with the CLI call behind the CMA reader.
4. Test the CMA JSON-to-credits mapping and the redeem command's success and failure translation.

## Upstream sync impact

Low risk: put the logic in `apps/server/src/fork/cma/`, `apps/web/src/fork/`, `apps/mobile/src/fork/`. Route redemption through the existing `UsageLimitSourceExtension` hook in `UsageLimitSources.ts` rather than a new branch there. Only touch contracts if the redeem input truly needs a new shape, and record any new hook in docs/fork/MAINTENANCE.md.
