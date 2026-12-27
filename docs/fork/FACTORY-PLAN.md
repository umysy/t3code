# Factory in T3: work plan

Status: second version, on `v0.1.18-fork.1` (3830cd82b7), after a first review. Delete this file when the work is merged; what stays true moves to `MAINTENANCE.md`.

## What the user wants

Many agents work at once on many projects. The user wants to see them all in T3 itself, act when something is wrong, and stop cleaning up after agents:

1. A page of T3, not another app: each project is an office, each thread a pixel worker, with progress. A click on a worker opens its thread.
2. CPU, memory and disk per project on this computer.
3. Programs that agents left running are found and dealt with. Agents and the user use the same operations.
4. A log T3 writes: who started, kept or closed what, when, why, and what came of it.
5. "Let AI look into it": a new thread that investigates one program and reports cause and fix.

Decided by the user: T3 may close a program by itself once it is surely unused, and only programs that agents in T3 started are ever closed. Phone later. Replying and assigning from the page later (a click opens the thread).

## Principles

- **Agreed, not guessed.** T3 closes by itself only a command whose agreed time is over (`keep.afterwards = "close"`). Quiet CPU, missing connections, age and memory pressure never make a program closable. Everything else that is left open is shown, and the user closes it with one click.
- **Owned, not assumed.** Only a command that one thread's agent certainly started can be closed. Agent roots, MCP servers, shared sessions and anything unresolved are shown as protected. `ProviderSessionManager` alone ends sessions.
- **One gate.** Every close, whoever asks, goes through `decideClose` in `rules.ts`, and again right before the program is ended. Work on one program is serialized.
- **Unknown is an answer.** Unreadable is never zero, idle, ended or empty.

A cause of the user's problem is in the code already: `ProviderSessionManager.ts` keeps an idle session for as long as its agent has a listening server, without a limit (`processBound`). A forgotten dev server therefore holds the whole session's memory. Showing it, and ending it when its agreed time is over, also lets the session go.

## Contract and rules

`packages/contracts/src/programs.ts`, `apps/server/src/fork/programs/rules.ts` and its tests. They are frozen at the end of step 0.

## How the open points are settled

1. **Busy** is `busy | idle | unknown` from server-side run records (queued and held ones included), active subagents, pending requests, pending background tasks and delegated work. A read that fails is `unknown`. A schedule in the future does not count.
2. **Quiet is no reason to close.** `listening` is shown, so that the user can judge.
3. **Reminder.** The page shows a program left open at once. The agent is told in the next turn that its thread has anyway, once per episode, in one line for all its programs. No turn is started for it. The line offers `t3_program_close` and `t3_program_keep`.
4. **Agent roots** are never closed from here.
5. **Escapes.** Coverage is partial by nature. What is outside a job is not listed. Folder guesses are left out of this version.
6. **Storage** is one SQLite file, `<state dir>/fork/programs.sqlite`, with keeps, requests, investigations and the bounded log.
7. **Other systems** answer `coverage: "unsupported"`. Offices and thread navigation work everywhere.

A keep also holds its session: `ProviderSessionManager` treats a valid keep as pending work, up to its `until`.

## Ownership evidence

- A session that serves one thread: that thread. A session launched with `shared`: only by the thread id its shells carry (Codex stamps `CODEX_THREAD_ID`; `windowsShellThreads` in `CodexAdapter.ts` reads it and drops the pid, which has to stay), mapped through the adapter to a T3 thread. Missing or contradictory: `unresolved`.
- A command rather than something the agent itself needs: only by positive evidence that a shell tool started it. Codex and Claude mark the environment of their shells (`CODEX_THREAD_ID`; `CLAUDECODE` and what it sets beside it). Part B proves for each provider which mark MCP servers do not carry. A provider without such a mark has no closable commands yet. Start times decide nothing.

## Step 0: one author, reviewed and committed before the parts start

1. `AgentScope`: keep `shared` in `windowsJobs()`, tell a failed job read from an empty one, and know every root that `hold` added. A test with two roots in one job.
2. `ProgramService` complete with policy, serialization, episodes, the supervisor and actor binding, over two interfaces with in-memory fixtures:
   - `ProgramSource`: `sample` (commands with evidence, use, listening; or failed) and `end(id, revalidate)`; `projectUse`.
   - `ProgramStore`: keeps, requests, investigations, log.
3. RPCs `programs.subscribe`, `.log`, `.keep`, `.close`, `.decide`, `.investigate`; permissions, authorization, instrumentation, `ws.ts`; client-runtime atoms and commands, each bound to its environment.
4. The lifecycle hooks: thread state, the line in the next turn, the keep in `ProviderSessionManager`.
5. `/_chat/factory` as a full utility page (`mainAppLocation.ts`), sidebar entry, `navigationEntries.ts`, `SidebarNavigationSettings.tsx`, command palette, route tree, translations of all page texts, lazy page with a placeholder.
6. The registration of an agent toolkit with its tool definitions. Mutations refuse linked and unscoped callers.
7. Typed fixtures of a snapshot and a log that A, B and C all use.

## Parts, at the same time

| | A: page | B: Windows source | C: store, tools, investigation |
| --- | --- | --- | --- |
| Owns | `apps/web/src/fork/factory/` | `apps/server/src/fork/programs/source/` | `apps/server/src/fork/programs/store/`, `/tools/`, `/investigate/` |
| Builds | Offices, workers and known progress from the thread shells the sidebar already holds; the table (largest first, idle projects folded, unknown says so); program details with timeline and the buttons keep, close, decide, let AI look | Ownership evidence, grouping, CPU as share of the computer, resident memory, listening ports; ending a command through one held handle per process, after checking its creation time, member by member, never the job; folder sizes in turns, cached with their time, without following junctions | The SQLite store with one writer, intent and outcome of a close, retention, repair after a restart; tool handlers; the investigating thread with facts but no command lines; only that thread can explain, also after the program ended |
| Proves | Browser tests on the fixtures; first picture within 1 s with 30 projects and 100 threads in a warm app; no animation while hidden or with reduced motion | Real child processes: forgotten, ended by itself, reused pid, member that cannot be opened, shared session with two threads, MCP server; nothing outside is touched | A restart keeps everything; an agent cannot pose as another; a request that ran out, was declined or whose program ended; duplicate closes |

The painter comes from `F:/T3CodeProjects/DevDesk/devdesk/web/src/sprites.ts` and `floor.ts` (plain TypeScript, read only; `Factory.tsx` shows its use). It draws rooms and workers only; text, buttons and scrolling are T3's own components.

Shared checkout `F:/DevDeskWork/worktrees/t3-42`, branch `devdesk/factory`. A, B and C write in their own folders only and neither commit nor run generators. Changes to contracts, shared or official files go to the coordinator, who reviews, runs the checks and commits each part.

## Together

On a throwaway T3 home with a test agent:

1. A thread leaves a server running. The page shows it, the next turn mentions it, it survives any quiet time and pressure, and one click closes it.
2. A second one was registered with `close`: it is closed after its time and the grace (shortened for the test), and its session is let go.
3. The log tells all of it, and the other programs of the computer are the same as before.
