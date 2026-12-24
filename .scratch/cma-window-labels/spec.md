# CMA account shows two "7-day" windows

Status: done
Implemented in 8c8f99182c (2026-12-02), on `fork/main` and in 0.1.17-fork.2.
Target: next fork release (after 0.1.13-fork.5). Recorded 2026-11-30. Noticed in the same PC screenshot as `.scratch/usage-email-reveal/spec.md`.

## Problem

The gmail.com account's expanded panel shows two "7-day" bars, both "100% left", and its row shows a "5H 100%" value it does not have.

## Cause

`codex-multi-auth status --json` reports that account as `primary: { usedPercent: 0, windowMinutes: 10080 }` and `secondary: { usedPercent: 0, windowMinutes: 0 }`. The reader labels both by minutes or slot, and maps `primary` to the session (5h) kind regardless of its length, so a weekly-only account gets a fake 5h column and a second, empty "7-day" window.

## Expected behavior

1. Drop a window whose `windowMinutes` is 0.
2. Pick the window kind from its length (300 → 5h session, 10080 → weekly), not from the primary/secondary slot.
3. Show "—" in the 5H column when an account has no 5h window.
4. Add these cases to the CMA reader's existing tests.

## Upstream sync impact

None: only `apps/server/src/fork/cma/` and its tests.
