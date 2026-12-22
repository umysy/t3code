# Mobile thread detail cache consistency

## Background

The mobile home screen reads lightweight thread shells. The thread detail screen reads a full thread projection with messages, turn items, attachments, and runtime details.

The home screen can show a thread as `Done`, while opening the same thread shows a synchronization or reconnecting state. Detail state is created on demand, its live atom currently has no idle retention, and reopening a thread creates a fresh detail subscription. A local snapshot may exist, but the UI still exposes the catch-up as a blocking state.

## Goal

Make mobile thread details offline-first and lifecycle-aware.

- Render a valid local detail snapshot before waiting for the network.
- Revalidate and catch up in the background when the snapshot is stale.
- Resume from the last confirmed sequence instead of downloading the full thread again.
- Reuse the existing `EnvironmentSupervisor`. Opening a detail view must not create a second environment connection.
- Retain only a bounded number of recently used or recently completed detail states for a bounded TTL.
- Keep the last valid snapshot visible when synchronization fails and expose a stale/retry state.
- Prevent stale detail data from overriding a shell state that has already confirmed the thread is done.
- Make reconnecting status visible for the environment that owns the selected thread.

## Required behavior

1. If a local detail snapshot exists, render it immediately without waiting for a network response.
2. If the snapshot is within its freshness window, do not show a blocking synchronization state on entry.
3. If the snapshot is stale, keep rendering it while performing background catch-up.
4. Use `afterSequence` or the equivalent last-confirmed cursor for incremental catch-up.
5. Only use a full snapshot load when there is no usable cache or the cursor cannot be resumed.
6. Reuse one environment supervisor for all pages and detail subscriptions in that environment.
7. Do not create duplicate detail subscriptions for the same environment and thread key.
8. Any recently retained detail state must have an explicit maximum count and TTL.
9. Release one-shot catch-up resources after the synchronized marker arrives.
10. If catch-up fails, keep the last valid snapshot visible, mark it stale, and offer retry.
11. If the shell says a thread is done while the cached detail still says it is active, use the shell's terminal activity state until detail catches up.
12. The home surface must not hide a selected environment's reconnecting state merely because another environment is connected.
13. Leaving a detail view must release its subscription, timers, listeners, and temporary work after the configured retention policy expires.

## State vocabulary

Use distinct states for `cached`, `live`, `synchronizing`, `reconnecting`, `stale`, `offline`, and `deleted`. The UI must distinguish background refresh from an unavailable conversation.

## Scope and constraints

- Preserve the shell/detail separation.
- Preserve the existing EnvironmentSupervisor and permission boundaries.
- Do not keep full detail subscriptions alive for every thread.
- Do not solve this with periodic polling.
- Do not hide synchronization indicators when doing so would hide a real data or connection failure.
- Keep retention bounded to avoid CPU, memory, socket, and timer growth on mobile.

## Acceptance criteria

- A cached thread is readable immediately when opened.
- Reopening a thread with no new events does not download its full history again.
- The same thread cannot have duplicate active detail subscriptions.
- Reconnect uses the last confirmed sequence.
- A failed reconnect leaves the last valid conversation readable and marked stale.
- A shell `Done` state cannot be replaced by a stale cached `Working` state in the detail UI.
- A reconnecting environment is identifiable when multiple environments are configured.
- Retained detail states have observable count and TTL limits and are released after expiry.

## Tests

Extend the lowest-level existing tests where possible.

- Client-runtime detail cache and sequence resume tests.
- Mobile detail prefetch and retention tests.
- Shell-ahead-of-detail presentation tests.
- Reconnect failure with stale snapshot tests.
- Duplicate subscription prevention tests.
- Multi-environment reconnect visibility tests.

Tests must assert state transitions, event counts, cursors, and cleanup. Do not use sleeps, polling loops, or wall-clock duration assertions.

## Non-goals

- Do not change server-side thread completion semantics.
- Do not bypass authentication or authorization.
- Do not add a permanent subscription for every thread.
- Do not add a polling loop.
