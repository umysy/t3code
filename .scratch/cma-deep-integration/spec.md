# Unified Account Pool & Automatic Failover (CMA Deep Integration)

Status: approved
Updated: 2026-12-02 (all Q1–Q11 design decisions settled via `$grill-with-docs`).

## Goal

Eliminate manual account switching and per-thread usage-limit interruptions across **all providers** whenever multiple accounts are available — unifying:

1. **CMA Account Pool** (multiple accounts managed by `codex-multi-auth` inside a single Codex instance), and
2. **Multi-Instance Pool** (multiple enabled `providerInstanceId` instances of the same `driverKind`, such as `antigravity_hhsgm` + `antigravity`, multiple Claude instances, or multiple Codex instances).

All while keeping the implementation **plugin-shaped inside `fork/` directories** with minimal fork hooks in official files, and **preserving the existing model picker** so the user can always pick any specific instance's model.

## Settled Design Decisions (Q1–Q11)

1. **Orchestration boundary (Q1)**: T3 orchestrates and drives `codex-multi-auth` as a local engine (keeping CMA's proxy, account store, and CLI intact) rather than rewriting OAuth/proxy logic inside T3.
2. **Failover behavior (Q2)**: When a running thread hits `usage_limit` and another eligible account in the pool has quota, T3 silently switches to that account and auto-resumes the thread — no red `failed / usage_limit` state, only a mild activity note ("Switched to `<account>` and resumed"). A thread enters `usage_limit` failure and alarm wait **only** when every eligible account in the pool is exhausted.
3. **Pool wake time / alarm semantics (Q3)**: When the entire pool is exhausted, `UsageLimitRecovery` arms its wake time to the **earliest recovery timestamp across all eligible accounts** (considering both 5h and 7d windows). If any account recovers early (e.g., user redeems a Reset Credit or adds/enables an account with quota), T3 wakes limited threads early and resumes on that account.
4. **Provider & environment scope (Q4)**: Applies to **all providers** that have 2+ accounts (both CMA pools and same-driver multi-instance pools). Each environment (PC, cloud) manages its own local pool independently; Web, Desktop, and Mobile observe and control every linked environment through existing multi-environment RPC/state sync.
5. **Selection order (Q5)**: Filter out disabled, excluded, and exhausted/rate-limited accounts; prefer available accounts with the **soonest reset time (`Sooner expiry`)** so expiring quota is used first. For CMA pools, delegate to / stay aligned with `codex-multi-auth best`.
6. **Cross-instance continuation (Q6)**:
   - Within a CMA pool, traffic switches transparently at the proxy layer; the Codex session continues in place.
   - Across `providerInstanceId` instances (e.g., Antigravity or Claude), T3 switches the thread's `modelSelection.instanceId` to the chosen backup instance and dispatches a continuation turn using T3's existing cross-instance context handoff.
7. **Concurrency singleflight & circuit breaker (Q7)**:
   - Use an environment-scoped singleflight lock per pool so simultaneous `usage_limit` hits across N concurrent threads trigger **one** coordinated switch and resume all affected threads.
   - Cap failover attempts per recovery cycle to the number of eligible accounts in the pool; once every eligible account has been tried and failed with `usage_limit`, trip the breaker immediately into pool-exhausted alarm wait (no infinite retry loops).
8. **Pool membership & manual pin (Q8)**:
   - All enabled same-driver instances and enabled CMA accounts join the rotation pool by default (zero-config).
   - Provide per-account/per-instance **Exclude from auto-rotation** toggle and a temporary **Pin** action (aligned with CMA `switch` / `unpin`). While pinned, automatic failover is disabled until unpinned.
9. **Explicit model selection & model compatibility (Q9)**:
   - Keep the chat composer's model picker untouched: users can explicitly pick any instance and any model.
   - Selecting an instance in the composer means "start on this instance first; allow automatic failover if it hits `usage_limit`" (unless pinned).
   - Cross-instance failover **only targets backup instances that support the same model slug**; never silently downgrade to a weaker model. If no backup instance supports that model, enter alarm wait.
10. **UI surface (Q10 — zero new official UI hooks)**:
    - **Usage -> Limits matrix** (existing `fork/` components on Web & Mobile): show `Active` / `Pinned` / `Excluded` / `Rate-limited` badges per row; add **Pin**, **Unpin**, and **Exclude / Include** controls in the expanded card; show CMA **Rotation proxy** status & toggle in the Codex CMA section.
    - **Composer quota strip/pill** (existing `fork/` components): automatically reflects the newly active account after failover.
    - **In-thread notice**: mild activity notice on automatic failover; no blocking modal or changes to official message bubbles.
11. **Plugin architecture & minimal fork hooks (Q11)**:
    - Server core lives under `apps/server/src/fork/accountPool/`:
      - `AccountPoolService.ts` — unified pool view, selection, pin/exclude persistence, singleflight & circuit breaker.
      - `CmaPoolAdapter.ts` — drives `codex-multi-auth` (`best`, `switch`, `unpin`, `rotation enable/disable/status`, `limits`).
      - `MultiInstancePoolAdapter.ts` — reads same-driver `providerInstanceId` snapshots, filters by model compatibility, executes instance handoff.
      - `AccountFailoverService.ts` — orchestrates failover, computes pool-earliest `wakeAt`, and triggers early wake on Reset Credit redemption / quota recovery.
    - **Minimal fork hooks in official files**:
      1. `apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts` — 1 hook before `limitRecoveryCommand` to run `tryFailoverOrComputeWakeAt` and subscribe to pool-availability invalidations.
      2. `apps/server/src/server.ts` (existing hook) — wire `AccountPoolService` into `ForkLayer.layer`.
      3. `packages/contracts/` + existing RPC/settings — minimal `fork`-namespaced RPC methods for pin/unpin/exclude/CMA proxy control.

## Implementation Phases

- **Phase 1 — Server core & CMA + Multi-Instance pool adapters**: `apps/server/src/fork/accountPool/*` + unit tests (selection, singleflight, circuit breaker, model-compatibility filter, earliest pool wake time, early wake on Reset Credit).
- **Phase 2 — `UsageLimitRecoveryWorker` hook & RPC surface**: wire the 1-line hook in `UsageLimitRecoveryWorker.ts`, expose fork RPC commands for Pin / Unpin / Exclude / CMA rotation toggle, and add integration tests.
- **Phase 3 — Web & Mobile `fork/` UI controls**: add status badges and Pin / Unpin / Exclude / CMA proxy controls inside `UsageAccountMatrixSection.tsx` (web + mobile) and i18n keys.
