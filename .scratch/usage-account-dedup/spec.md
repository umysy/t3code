# Show each real account once in Usage

Status: done
Implemented in 36f1ba46d2 (2026-12-01), on `fork/main` and in 0.1.17-fork.2.
Target: next fork release (after 0.1.13-fork.5). Recorded 2026-11-30. Do together with `.scratch/cma-redeem-reset-credits/spec.md`.

## Problem

Usage → Limits → Codex showed "4 accounts" on 2026-11-30, but there are only two real accounts (the qq.com one and the gmail.com one); each appeared twice. Screenshots were in the user's chat. It happens on both surfaces:

- Mobile (connected to the cloud machine and the PC).
- PC desktop, "All environments" view: four rows, qq.com twice (both "Plus" with ticket badge "2", 5h 0% / 7d 69%) and gmail.com twice (both "Plus", 100% / 100%). All four rows use the e-mail initials chip, not a provider icon, which in `AccountAvatar` means none has `redeem`, so they look like CMA source rows rather than native provider rows. That suggests the pairs are the cloud CMA and the PC CMA each reporting the same accounts.

## Likely cause (verify first)

`collectLimitAccounts` in `packages/shared/src/usageLimits.ts` deliberately never merges CMA accounts (`resolved = null` for `source.kind === "cma"`, "CMA's stable account id is the identity even when two managed accounts share an email"). A CMA source on a local endpoint is also keyed per environment (`hubIdentity` → `${environmentId}:${source.id}`). So the same login appears once per place that reports it:

- the cloud environment's native Codex provider (logged in through CMA, so it reports the active CMA account), and
- each environment's CMA source (cloud, and the PC if its CMA has the same account).

Confirm which pairs they are with real server configs before changing anything. The PC desktop screenshot points mainly at the second cause (one CMA source per environment).

## Expected behavior

1. One row per real account. Merge CMA accounts with each other across environments, and with native provider accounts, by driver + email + ChatGPT account/workspace id. Keep two rows only when the same email really is two accounts (different workspace ids).
2. The merged row shows the freshest reading, and its details list where it was seen (for example "Cloud · CMA, PC · CMA, Cloud · Codex").
3. Redemption on a merged row uses a path that works: CMA's `resets redeem` when CMA manages the account, otherwise the native provider.
4. Web and mobile both read accounts through `packages/shared`, so the fix lands once there, in the fork-owned `packages/shared/src/fork/usageAccountMatrix.ts` (see below). Test the duplicate cases above beside it.

## Upstream sync impact

Low risk if done in the fork's own `packages/shared/src/fork/usageAccountMatrix.ts` (post-process the account list there). Avoid rewriting the official `collectLimitAccounts`; at most adjust the existing CMA hook line in `usageLimits.ts`.
