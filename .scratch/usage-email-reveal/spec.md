# Reveal account e-mails consistently in Usage

Status: done
Implemented in 8c8f99182c (2026-12-02), on `fork/main` and in 0.1.17-fork.2.
Target: next fork release (after 0.1.13-fork.5). Recorded 2026-11-30.

## Problem

On the PC desktop app, in Usage → Limits → Codex, the user expanded an account and clicked its blurred e-mail. The e-mail showed in the expanded panel, but the same e-mail stayed blurred in its row and in the "Most available: …" header. It feels broken: one place says "shown" while two others say "hidden".

## Cause

In `apps/web/src/fork/usage/UsageAccountMatrixSection.tsx`:

- `RowAccountName` always blurs (rows are one toggle button, so it cannot nest the reveal button).
- `AccountName` (expanded panel) and the header summary each use their own `RedactedSensitiveText`, and each instance keeps its own local `useState`.

So revealing in one place cannot reach the others.

Mobile (`apps/mobile/src/fork/usage/UsageAccountMatrixSection.tsx`) does not blur e-mails at all, so the two clients also disagree.

## Expected behavior

1. One reveal state for the whole Usage limits view. Hidden by default.
2. An eye button in the Codex section header (next to the sort menu) toggles it. Clicking any blurred e-mail flips the same state.
3. When shown, every e-mail is shown: rows, the "Most available" header, and expanded panels. When hidden, every one is blurred.
4. Remember the choice per device (local storage), not on the server: it is a viewing preference.
5. Decide for mobile: either keep plain text (phone screens are private) or add the same toggle. Record the decision either way.
6. Keep `RedactedSensitiveText` for other settings screens unchanged unless they also need the shared state.

## Upstream sync impact

None: only fork-owned files (`apps/web/src/fork/usage/`, `apps/mobile/src/fork/usage/`). Leave the official `RedactedSensitiveText` alone, or wrap it in a fork component.
