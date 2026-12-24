# Upstream sync check for the fork

Status: done
Superseded: official v0.1.17 was merged for real in e95a4e71f6 (2026-12-22).
Recorded 2026-12-01. A trial only; no branch was changed.

## Trial merge

- Fork: `origin/fork/main` at the time, based on official tag `v0.1.13`, with 42 fork commits.
- Official: `upstream/main`, 1229 commits past `v0.1.13`. No newer stable tag existed yet, so main stood in for the next release.
- Method: a temporary detached worktree, `git merge --no-commit --no-ff upstream/main`, then `git merge --abort` and the worktree removed.

## Result: 24 conflicted files, all at documented fork hooks, one hunk each

| Files                                                                                                       | Fork side                                                       | Official side                                                                    | Resolution                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 20 translation files: `apps/{web,mobile}/src/i18n/translations/{de,en,es,fr,ja,ko,pt-BR,ru,sv,zh}.json`     | Strings for fork features                                       | Strings for new official features                                                | Mechanical: take upstream, run `vp run i18n:generate`, re-add the fork strings' translations |
| `apps/web/src/components/onboarding/WelcomePage.tsx`, `apps/web/src/components/settings/SettingsPanels.tsx` | Telemetry copy: "off by default in this build"                  | Reworded the copy ("pseudonymous product usage data")                            | Keep the fork meaning on top of the new official structure                                   |
| `apps/desktop/resources/installer.nsh`                                                                      | Recognizes `T3 Code Fork`, stops lingering `$INSTDIR` processes | Added `/TIMEOUT=${POWERSHELL_TIMEOUT_MS}` to the same `nsExec::ExecToStack` line | Keep both: the official timeout plus the fork product name                                   |
| `packages/shared/src/usageLimits.ts`                                                                        | `account.enabled !== false` filter for CMA accounts             | Rewrote the same check as `unreadableHub(source)`                                | Reapply the `enabled` filter on top of `unreadableHub`                                       |

No fork-owned directory conflicted (CMA usage, environment role safety, Windows fixes, the separate Android app, the mobile update check).

## Planned features (next release) and their sync risk

Each spec under `.scratch/` has an "Upstream sync impact" section. Summary:

- No conflict risk (fork-owned files only): `usage-email-reveal`, `cma-window-labels`, `fork-android-build-speed`, `mobile-update-download-speed`.
- Low risk if built in fork directories through existing hooks: `cma-redeem-reset-credits`, `usage-account-dedup` (do it in `packages/shared/src/fork/usageAccountMatrix.ts`, not in the official `collectLimitAccounts`).
- High risk: `kill-agent-process-tree` touches official provider spawn/stop code. Prefer an upstream PR as a Windows bug fix; otherwise keep a single hook.

## Suggested follow-up (not urgent)

Move the fork telemetry copy out of `WelcomePage.tsx` and `SettingsPanels.tsx` into a fork component, so official rewording stops conflicting. Do it during the next real sync.

## Coordination note

Another conversation is working on this project. This file and the specs under `.scratch/` are new files; nothing in `docs/fork/` or tracked code was edited for this check.
