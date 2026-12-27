# Factory in T3: work plan

Status: proposal, to be reviewed before any of it is built. Delete this file when the work is merged; what stays true moves to `MAINTENANCE.md`.

## What the user wants

Many agents work at once on many projects. The user wants to see them all in T3 itself, act when something is wrong, and stop cleaning up after agents:

1. A page of T3, not another app: each project is an office, each thread a pixel worker, with progress. A click on a worker opens its thread.
2. CPU, memory and disk per project on this computer.
3. Programs that agents left running are found, reminded about, and closed. Agents and the user use the same operations.
4. A log T3 writes: who started, kept or closed what, when, why, and what came of it.
5. "Let AI look into it": a new thread that investigates one program and reports cause and fix.

Decided by the user: T3 may close a program by itself once it is surely unused. Only programs that agents in T3 started are ever closed. Phone later. Replying and assigning from the page later (a click opens the thread).

## What exists

- Contract: `packages/contracts/src/programs.ts`. Rules with tests: `apps/server/src/fork/programs/rules.ts`.
- `AgentScope.windowsJobs()` gives agent, thread, root pid and pids of each running session. `agentCommands` in `fork/memoryPressure/pressure.ts` groups them into commands. `makePressureDetector` and `WindowsMemory` give the pressure level.
- `ProcessDiagnostics.signal` closes by pid and start time. `ResourceTelemetry` has CPU and memory. `windowsTcpListeners.ts` lists listening ports.
- `homeWidgets.ts` with its toolkit, RPCs and client atoms is the pattern for a service that both the page and agents use.
- The pixel painter and the room layout are plain TypeScript without a framework: `F:/T3CodeProjects/DevDesk/devdesk/web/src/sprites.ts` and `floor.ts` (read only). `Factory.tsx` there is SolidJS and shows how they are used.
- Branch `devdesk/hook` has a sidebar summary atom and lazy slot (`apps/web/src/devdesk/`). The launcher for the separate program in it is no longer wanted.

## Step 0: seams, one author, before the rest

Everything that touches official or shared files, so that the three parts do not meet in one file:

- RPCs `programs.subscribe`, `programs.log`, `programs.keep`, `programs.close`, `programs.investigate` in `rpc.ts`, permissions, authorization, instrumentation, `ws.ts`, and client-runtime atoms and commands.
- `ProgramService` (interface and layer), with the internal seams below, answering from an empty implementation.
- `ProgramSource`: `list` with the facts `rules.ts` needs, and `close(id)`. Part B fills it.
- `ProgramLog`: `append` and `read`. Part C fills it.
- Route `/factory`, its sidebar entry beside Usage, and its command palette entry, lazy loaded, with a placeholder. Hidden by the same setting as the other entries.
- Registration of an empty agent toolkit.

## Parts, at the same time

| | A: page | B: programs and use | C: log, tools, investigation |
| --- | --- | --- | --- |
| Owns | `apps/web/src/fork/factory/` | `apps/server/src/fork/programs/source/` | `apps/server/src/fork/programs/log/`, `apps/server/src/fork/programs/tools/`, `investigate.ts` |
| Builds | Offices, workers, progress from the thread state the sidebar already holds; the table (largest first, projects without programs folded away, unknown is not zero); program details with timeline and the buttons keep, close, let AI look | Programs with owner, state, CPU and memory; whether the thread is busy; last activity (CPU or connections); the supervisor that calls `nextStep` and acts; closing a command with its children and checking that it ended; folder sizes in the background, saved across restarts | An own SQLite file in `<state dir>/fork/`, so that official migration numbers stay free, bounded in size; tools `t3_program_list`, `_log`, `_keep`, `_close`, `_explain`; the thread that investigates, with facts but no command lines |
| Proves | Browser tests with fixed data; opening within a second with 30 projects; no animation while hidden | Tests with real child processes on Windows: a forgotten child, one that ends by itself, a reused pid, one kept, one busy | A restart keeps the log; an agent cannot name another actor; closing another thread's program becomes a question to the user |

All three build against the seams of step 0 and leave shared files alone. A needed change there goes to the coordinator.

Shared checkout `F:/DevDeskWork/worktrees/t3-42`, branch `devdesk/factory`. Authors do not commit; the coordinator reviews, runs the checks and commits each part.

## Together

One test on a throwaway T3 home: a thread leaves a server running, the page shows it, T3 reminds, it is closed after the quiet time (shortened for the test), the log tells all of it, and nothing else on the computer was touched.

## Open points for the review

1. How does T3 know that a thread is busy: running turn, subagents, queued messages, `t3_background_wait`, scheduled work, a preview the user has open?
2. Is quiet CPU and no connection enough to call a program unused? What do dev servers, databases, emulators, `adb` and MCP servers look like?
3. How is the agent reminded? A message starts a turn and costs money. Only when its thread next runs, once per turn, or at all?
4. May the agent process itself of an idle session be closed, and does the session resume afterwards? Does T3 already end idle sessions?
5. Which programs escape the job object?
6. Is an own SQLite file right, or is one append-only file enough?
7. Is the contract minimal, and is anything missing for non-Windows servers, which list no jobs?
