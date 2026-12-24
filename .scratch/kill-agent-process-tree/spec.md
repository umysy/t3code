# Kill an agent's whole process tree when it stops

Status: done
Implemented in 8c8f99182c (2026-12-02) and b50cf2b08d (2026-12-23, Job Object), on `fork/main` and in 0.1.17-fork.2.
Target: next fork release (after 0.1.13-fork.5). Recorded 2026-11-30.

## Problem

On 2026-11-30 three orphaned processes on the cloud machine held about 70% of its 4 cores:

- `grep -rIl -i emulator|avd --include=*.md .` (started 11/23, ran 7 days)
- `grep -rli android|apk|gradle --include=*.md .` (started 11/29)
- the language-learning project's `vite --port 5179` dev server (started 11/29, no clients, idling at 37–44%)

Their parent (the agent's bash/shell) was gone. Likely cause: on Windows, ending a parent process does not end its children, so commands an agent started become orphans when the agent is interrupted or T3 restarts or updates.

## Expected behavior

1. When T3 stops, interrupts, or restarts an agent session, and when T3 itself exits or closes for an update, end the whole process tree that session started.
   - Windows: put the provider process and its descendants in one Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, or at least end the tree with `taskkill /T /F` on stop.
   - macOS/Linux: process groups (spawn detached, then `kill(-pgid)`).
2. First find out how T3 currently starts and stops provider processes, then decide which layer to change. Do not patch one provider only.
3. Add a test: start an agent command that spawns a long-running child, interrupt the session, and assert the child was ended.

## Upstream sync impact

High risk: this changes how the official server spawns and stops provider processes, an area upstream changes often. Prefer sending it upstream as a Windows bug fix (pingdotgg/t3code PR). If it must live in the fork, keep it to one hook at the shared spawn/stop point with the logic in `apps/server/src/fork/`, and add the hook to docs/fork/MAINTENANCE.md.
