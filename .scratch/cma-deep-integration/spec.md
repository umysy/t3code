# Make CMA a first-class part of T3 instead of an external tool

Status: done
Implemented in 589d95f461 (2026-12-03, `apps/server/src/fork/accountPool/`), on `fork/main` and in 0.1.17-fork.2. The text below is the original request.
Recorded 2026-12-01. Design it with the user in a grill-with-docs session (grilling plus domain-modeling) before any implementation.

## The user's request

"能够让CMA彻底融合到T3里面, 现在自动轮转账号还是要我手动, 而且就算能自动轮转, T3里面也没办法真正的使用这个方法, 还是当做外部的功能, 就比如说闹钟功能, 以及t3的各个对话都会报限制"

In short:

1. Switching to another account when one runs out is still manual for the user.
2. Even where CMA rotates by itself, T3 does not know about it. CMA stays an outside tool that T3 cannot really use.
3. Examples: the alarm feature, and every T3 thread reporting the usage limit on its own.

## What exists today (checked 2026-12-01)

- The fork's CMA code is a usage reader (`apps/server/src/fork/cma/cmaUsageReader.ts` on `fork/main`): it shows accounts and limits.
- CMA has its own runtime rotation proxy. On the cloud machine `codex-multi-auth rotation status` reported it enabled, with two accounts. Whether T3's Codex sessions actually go through it, and why the user still has to switch by hand, is not checked.
- "Alarm" most likely means the official usage-limit recovery ("Snooze until reset" / auto resume): `apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts`, with `UsageLimitRecoveryBanner.tsx` on web and `UsageLimitRecoveryCard.tsx` on mobile. It works per thread from that thread's reported reset time, so it would wait even when another CMA account has quota. This reading needs the user's confirmation.

## Questions for the grilling session

- What should happen when the active account hits its limit: switch silently, switch and say so, or ask?
- Should threads that already failed on the limit continue by themselves after a switch? All of them, or only some?
- The alarm should wait for which time: this account's reset, or the earliest moment any account is usable?
- When is a limit error shown at all, and once per thread or once for the whole environment?
- Does T3 drive CMA's rotation, or only observe it? What about Claude and other providers, and about the PC and cloud each having their own CMA?
- What does "manual" mean today for the user: which steps do they perform, and on which machine?

## Decided: which account runs (owner, 2026-12-03 and 2026-12-26)

- Accounts with a 5-hour quota are used first. Once that quota is used up, T3 moves to another account, and it returns when the 5-hour quota resets.
- The first version left an account at 95% used. Nobody asked for that number, and it wasted the rest, so an account is now used until its limit. A thread that hits the limit continues on the next account through account failover.

## Related

`.scratch/cma-redeem-reset-credits/spec.md`, `.scratch/usage-account-dedup/spec.md`, `.scratch/cma-window-labels/spec.md`.

## Upstream sync impact

Probably the highest of the planned CMA work: limit recovery and provider sessions are official code. The design should keep CMA logic in fork directories and add as few hooks as possible; see `.scratch/fork-upstream-sync-check/spec.md`.
