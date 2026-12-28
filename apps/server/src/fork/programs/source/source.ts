import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { BackgroundCommands } from "../../BackgroundCommands.ts";
import type { ProgramId, ProgramOwner, ProgramActor } from "@t3tools/contracts/programs";
import type { WindowsAgentJob, WindowsShell } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import {
  key,
  type Observation,
  type Sample,
  type ProgramSource,
  type EndResult,
} from "../ports.ts";
import { windowsCaller } from "./caller.ts";
import type { Handle, Native, Row, Proof } from "./native.ts";

// A failed process read can still leave a usable membership list. A missing list proves nothing.
type ReadySample = Extract<Sample, { coverage: "ready" }>;
type Member = Row & { handle: Handle };
interface Command extends Proof {
  background?: BackgroundCommands;
  id: ProgramId;
  unit: string;
  session: string;
  thread: ThreadId;
  project: ProjectId;
}
interface Group {
  cmd: Command;
  members: Member[];
  valid: boolean;
}
type Jobs = () => readonly WindowsAgentJob[];
type Projects<E> = (ids: ThreadId[]) => Effect.Effect<ReadonlyMap<ThreadId, ProjectId> | null, E>;
const failed = { coverage: "failed" } as const;
const incomplete = (left: number | null): EndResult => ({ kind: "incomplete", left });
const identity = ({ pid, startTimeMs }: Row) => ({ pid, startTimeMs });
const shell = /^(powershell|pwsh|cmd|bash|sh)\.exe$/i;
const knownHelper = /^(node_repl|codex-code-mode-host|conhost)\.exe$/i;
const same = (a: Command, b: Command) =>
  a.agent === b.agent &&
  a.rootPid === b.rootPid &&
  a.unit === b.unit &&
  a.session === b.session &&
  a.mark === b.mark &&
  a.thread === b.thread &&
  a.project === b.project &&
  key(a.id) === key(b.id);
export function sum(rows: readonly Observation[], field: "memoryBytes" | "cpuPercent") {
  if (rows.length && rows.every((row) => row[field] === null)) return null;
  let total = 0;
  for (const row of rows) {
    const value = row[field];
    if (value === null) continue;
    total += value;
  }
  return field === "cpuPercent" ? Math.min(100, total) : total;
}

export function windowsSource<E>(
  native: Native,
  jobs: Jobs,
  projects: Projects<E>,
  cores: number,
  projectUse: ProgramSource["projectUse"],
) {
  let groups = new Map<string, Group>();
  let previous = new Map<number, Row>();
  const failedRoots = new Set<string>();
  const contradicted = new Map<string, Map<number, bigint>>();
  let last = 0n;
  let lastMs: number | undefined;
  function release() {
    for (const group of groups.values()) for (const m of group.members) m.handle.close();
    groups.clear();
  }
  const readJob = Effect.fn("Programs.readJob")(
    function* (job: WindowsAgentJob, opened: Set<Handle>) {
      if (!job.pids) return null;
      const members = new Map<number, Member>();
      for (const pid of job.pids) {
        const handle = native.acquire(pid, false);
        if (!handle) {
          if (job.agent === "codex" && job.roots.includes(pid)) failedRoots.add(job.unit);
          continue;
        }
        opened.add(handle);
        if (job.agent === "codex" && job.roots.includes(pid) && !handle.mark(null))
          failedRoots.add(job.unit);
        const row = handle.inspect();
        if (row && row.pid === pid && row.startTimeMs > 0) members.set(pid, { ...row, handle });
      }
      const marks = new Map<number, WindowsShell>();
      if ((job.agent === "codex" || job.agent === "claude") && job.sessionId) {
        const evidence = yield* job.shells;
        if (!evidence && job.pids.some((pid) => !job.roots.includes(pid))) return null;
        for (const m of evidence ?? []) {
          if (marks.has(m.pid) || members.get(m.pid)?.startTimeMs !== m.startTimeMs) return null;
          marks.set(m.pid, m);
        }
      }
      return { job, members, marks };
    },
    Effect.catchCause(() => Effect.succeed(null)),
  );
  const sample = Effect.gen(function* (): Effect.gen.Return<Sample> {
    const opened = new Set<Handle>();
    return yield* Effect.gen(function* (): Effect.gen.Return<Sample> {
      const ids = new Set<ThreadId>();
      const unread = new Set<string>();
      const lostThreads = new Map<string, ThreadId>();
      const unreadPids = new Map<string, Set<number> | null>();
      function unreadJob(job: WindowsAgentJob) {
        const session = job.sessionId ?? job.unit;
        unread.add(session);
        if (!job.shared && job.threadId) {
          const tid = ThreadId.make(job.threadId);
          ids.add(tid);
          lostThreads.set(session, tid);
        }
        const existing = unreadPids.get(session);
        if (!job.pids || existing === null) {
          unreadPids.set(session, null);
          return;
        }
        const pids = existing ?? new Set<number>();
        for (const pid of job.pids) pids.add(pid);
        unreadPids.set(session, pids);
      }
      const data: NonNullable<Effect.Success<ReturnType<typeof readJob>>>[] = [];
      let pending = jobs();
      const units = new Set(pending.map((j) => j.unit));
      for (const unit of failedRoots) if (!units.has(unit)) failedRoots.delete(unit);
      for (const unit of contradicted.keys()) if (!units.has(unit)) contradicted.delete(unit);
      // Take one fresh membership snapshot per round, and retry only failed jobs.
      for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
        const rows = yield* Effect.forEach(pending, (job) => readJob(job, opened));
        const fresh = new Map(jobs().map((j) => [j.unit, j]));
        const retry: WindowsAgentJob[] = [];
        for (const [index, job] of pending.entries()) {
          const current = fresh.get(job.unit);
          if (!current) continue;
          const row = rows[index];
          const live = new Set(current.pids);
          if (
            !row ||
            !current.pids ||
            job.sessionId !== current.sessionId ||
            job.agent !== current.agent ||
            job.shared !== current.shared ||
            job.threadId !== current.threadId ||
            job.pids?.some((pid) => live.has(pid) && !row.members.has(pid)) ||
            (current.pids.some((pid) => !row.members.has(pid)) && attempt === 0)
          ) {
            if (!attempt) retry.push(current);
            else unreadJob(current);
            continue;
          }
          for (const [pid, m] of row.members)
            if (!live.has(pid) || !m.handle.alive()) row.members.delete(pid);
          if (!job.shared && job.threadId) ids.add(ThreadId.make(job.threadId));
          for (const m of row.marks.values()) if (m.threadId) ids.add(ThreadId.make(m.threadId));
          data.push({ ...row, job: current });
        }
        pending = retry;
      }
      const owners = new Map<number, string>();
      for (const { job, members } of data)
        for (const pid of members.keys()) {
          const session = job.sessionId ?? job.unit;
          const other = owners.get(pid);
          if (other) {
            unread.add(session);
            unread.add(other);
          }
          owners.set(pid, session);
        }
      for (const { job } of data) if (unread.has(job.sessionId ?? job.unit)) unreadJob(job);
      const lookup = yield* Effect.result(projects([...ids]));
      if (lookup._tag === "Failure") return { ...failed, cause: lookup.failure };
      const byThread = lookup.success;
      if (!byThread) return failed;
      const now = yield* Clock.currentTimeNanos;
      const elapsed = Number(now - last) / 100;
      const measuredMs = yield* Clock.currentTimeMillis;
      const listening = owners.size ? native.listeners() : null;
      const programs: Observation[] = [];
      const next = new Map<string, Group>();
      const current = new Map<number, Row>();
      for (const { job, members, marks } of data) {
        if (unread.has(job.sessionId ?? job.unit)) continue;
        const roots = new Set(job.roots);
        const agent = job.agent;
        const sessionId = job.sessionId ?? job.unit;
        const tid = !job.shared && job.threadId ? ThreadId.make(job.threadId) : null;
        const agentOwner: ProgramOwner = {
          kind: "agent",
          agent,
          threadId: tid,
          projectId: tid ? (byThread.get(tid) ?? null) : null,
        };
        const unknown = { kind: "unresolved", agent } as const;
        function emit(id: ProgramId, rows: Member[], owner: ProgramOwner) {
          let cpuPercent: number | null = 0,
            memoryBytes: number | null = 0;
          for (const row of rows) {
            const old = previous.get(row.pid);
            const base =
              old?.created === row.created
                ? old.cpu
                : lastMs !== undefined && row.startTimeMs > lastMs
                  ? 0n
                  : null;
            if (base === null || elapsed <= 0 || row.cpu < base) cpuPercent = null;
            else if (cpuPercent !== null)
              cpuPercent += (Number(row.cpu - base) * 100) / elapsed / cores;
            if (row.memoryBytes === null) memoryBytes = null;
            else if (memoryBytes !== null) memoryBytes += row.memoryBytes;
          }
          programs.push({
            id,
            owner,
            sessionId,
            names: [...new Set(rows.map((r) => r.name))],
            processes: rows.length,
            cpuPercent: cpuPercent === null ? null : Math.min(100, cpuPercent),
            memoryBytes,
            startedAt: DateTime.formatIso(DateTime.makeUnsafe(id.startTimeMs)),
            listening: listening ? rows.some((r) => listening.has(r.pid)) : null,
          });
        }
        const prior = new Map<number, { cmd: Command; member: Member }>();
        for (const { cmd, members: old } of groups.values())
          if (
            cmd.unit === job.unit &&
            cmd.session === sessionId &&
            !old.some((m) => roots.has(m.pid) && members.get(m.pid)?.created === m.created)
          )
            for (const member of old) prior.set(member.pid, { cmd, member });
        const blocked = contradicted.get(job.unit) ?? new Map<number, bigint>();
        contradicted.set(job.unit, blocked);
        for (const [pid, birth] of blocked)
          if (members.get(pid)?.created !== birth) blocked.delete(pid);
        const cleanRoots = new Set<number>();
        if (agent === "codex")
          for (const pid of roots) {
            const root = members.get(pid);
            if (!root) continue;
            if (root.handle.alive() && root.handle.mark(null)) cleanRoots.add(pid);
            else failedRoots.add(job.unit);
          }
        const assigned = new Map<number, Command>();
        const clean = new Set<number>();
        const helpers = new Set<number>();
        for (const row of [...members.values()].sort((a, b) => Number(a.created - b.created))) {
          const { pid, ppid, created, handle, name } = row;
          if (!handle.alive()) {
            members.delete(pid);
            continue;
          }
          current.set(pid, row);
          const parent = members.get(ppid);
          const liveParent = parent && parent.created < created ? parent : undefined;
          const root = roots.has(pid);
          const candidate = marks.get(pid);
          const old = prior.get(pid);
          let cmd = old?.member.created === created ? old.cmd : undefined;
          if (!cmd && liveParent) cmd = assigned.get(ppid);
          // The held parent's exit time bounds the orphan's birth even after Windows recycles its pid.
          if (!cmd && !liveParent) {
            const lost = prior.get(ppid);
            if (lost && lost.member.created < created) {
              const exit = lost.member.handle.times()?.exit;
              if (exit && created < exit) cmd = lost.cmd;
            }
          }
          if (root) {
            if (
              (agent === "codex" && cleanRoots.has(pid)) ||
              (agent === "claude" &&
                pid === job.rootPid &&
                /^claude\.exe$/i.test(name) &&
                !job.shared)
            )
              clean.add(pid);
            emit(identity(row), [row], agentOwner);
            continue;
          }
          if (!cmd && liveParent && clean.has(ppid)) {
            if (
              agent === "codex" &&
              !candidate &&
              !/^codex\.exe$/i.test(liveParent.name) &&
              /^(node|codex|cmd)\.exe$/i.test(name) &&
              handle.mark(null)
            )
              clean.add(pid);
            if (!candidate && knownHelper.test(name)) helpers.add(pid);
          }
          // A console host orphan can outlive its launcher and serve unrelated clients.
          if (!cmd && !liveParent && /^conhost\.exe$/i.test(name)) {
            emit(identity(row), [row], agentOwner);
            continue;
          }
          // When the launching shell has already gone, only the surviving process's own proof
          // can start a group. Never infer a common command from a dead parent's PID alone.
          if (
            !cmd &&
            job.sessionId &&
            candidate?.nativeThread &&
            candidate.threadId &&
            (job.shared || candidate.threadId === tid) &&
            (agent === "codex" || agent === "claude")
          ) {
            const direct =
              liveParent &&
              clean.has(ppid) &&
              (agent === "codex"
                ? /^codex\.exe$/i.test(liveParent.name) && shell.test(name)
                : ppid === job.rootPid && /^(powershell|cmd|bash)\.exe$/i.test(name));
            const orphan =
              (!parent || parent.created > created) &&
              (agent === "claude"
                ? clean.has(job.rootPid)
                : cleanRoots.size > 0 && !failedRoots.has(job.unit));
            if ((direct || orphan) && blocked.get(pid) !== created) {
              const thread = ThreadId.make(candidate.threadId);
              const project = byThread.get(thread);
              const proof: Proof = {
                agent,
                rootPid: direct ? ppid : job.rootPid,
                thread,
                mark: candidate.nativeThread,
              };
              if (project && handle.mark(proof))
                cmd = {
                  ...proof,
                  ...("backgroundCommands" in candidate &&
                  candidate.backgroundCommands instanceof BackgroundCommands
                    ? { background: candidate.backgroundCommands }
                    : {}),
                  thread,
                  id: identity(row),
                  project,
                  session: job.sessionId,
                  unit: job.unit,
                };
            }
          }
          if (!cmd) {
            if (parent && parent.created <= created) blocked.set(pid, created);
            if (liveParent && roots.has(ppid) && !candidate && /^conhost\.exe$/i.test(name))
              helpers.add(pid);
            if (liveParent && helpers.has(ppid) && !candidate) helpers.add(pid);
            emit(identity(row), [row], clean.has(pid) || helpers.has(pid) ? agentOwner : unknown);
            continue;
          }
          assigned.set(pid, cmd);
          const id = key(cmd.id);
          const group: Group = next.get(id) ?? { cmd, members: [], valid: true };
          group.members.push(row);
          if (
            !same(group.cmd, cmd) ||
            agent !== cmd.agent ||
            blocked.get(pid) === created ||
            (agent === "codex" && (!cleanRoots.size || failedRoots.has(job.unit))) ||
            (agent === "claude" &&
              (!roots.has(cmd.rootPid) ||
                !clean.has(cmd.rootPid) ||
                /^claude\.exe$/i.test(name))) ||
            (!job.shared && tid !== cmd.thread) ||
            (pid === cmd.id.pid &&
              row.startTimeMs === cmd.id.startTimeMs &&
              liveParent !== undefined &&
              !clean.has(ppid)) ||
            candidate?.nativeThread !== cmd.mark ||
            candidate.threadId !== cmd.thread ||
            byThread.get(cmd.thread) !== cmd.project ||
            !handle.mark(cmd)
          )
            group.valid = false;
          next.set(id, group);
        }
        for (const { cmd, members: rows, valid } of next.values())
          if (cmd.unit === job.unit)
            emit(
              cmd.id,
              rows,
              valid
                ? { kind: "command", agent, threadId: cmd.thread, projectId: cmd.project }
                : unknown,
            );
      }
      if (new Set(programs.map((p) => key(p.id))).size !== programs.length) return failed;
      for (const [id, group] of groups) {
        if (unread.has(group.cmd.session)) next.set(id, group);
        else for (const m of group.members) m.handle.close();
      }
      groups = next;
      for (const group of groups.values())
        for (const row of group.members) opened.delete(row.handle);
      previous = current;
      last = now;
      lastMs = measuredMs;
      const unreadProjects = new Map<string, ProjectId>();
      for (const [session, thread] of lostThreads) {
        const project = byThread.get(thread);
        if (project) unreadProjects.set(session, project);
      }
      const result: ReadySample = {
        coverage: "ready",
        programs,
        ...(unread.size
          ? { unread, unreadPids, ...(unreadProjects.size ? { unreadProjects } : {}) }
          : {}),
      };
      return result;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const h of opened) h.close();
        }),
      ),
    );
  }).pipe(Effect.catchCause((cause) => Effect.succeed({ ...failed, cause })));
  const end = Effect.fn("Programs.windowsEnd")(
    function* (
      id: ProgramId,
      revalidate: Effect.Effect<boolean>,
      actor?: ProgramActor["kind"],
    ): Effect.fn.Return<EndResult> {
      const k = key(id);
      const expected = groups.get(k)?.cmd;
      let authorized = false;
      let notify: (() => void) | void = undefined;
      let deadline = 0;
      for (let pass = 0; pass <= 24; pass++) {
        const result = yield* sample;
        if (result.coverage !== "ready" || !expected || result.unread?.has(expected.session))
          return incomplete(null);
        const group = groups.get(k);
        if (!group)
          return previous.has(id.pid)
            ? incomplete(null)
            : { kind: authorized ? "closed" : "already-ended" };
        const late = authorized && (yield* Clock.currentTimeMillis) >= deadline;
        if (!same(group.cmd, expected) || late || (!group.valid && !authorized))
          return incomplete(group.members.length);
        const targets = new Map<Member, Handle>();
        // A program that is ending loses processes while they are read. Look again until the
        // deadline, with every proof made anew, before calling that a failure.
        const unproven = (left: number | null) => (authorized ? undefined : incomplete(left));
        const outcome = yield* Effect.gen(function* (): Effect.gen.Return<EndResult | undefined> {
          if (!group.valid) return undefined;
          for (const row of group.members) {
            if (/^conhost\.exe$/i.test(row.name)) continue;
            const h = native.acquire(row.pid, true);
            if (!h) return unproven(group.members.length);
            targets.set(row, h);
          }
          if (!targets.size) {
            if (!authorized) return incomplete(group.members.length);
            return undefined;
          }
          // A still-live handle pins the PID throughout this fresh membership query.
          function checked() {
            const job = jobs().find((j) => j.unit === expected?.unit);
            if (!job?.pids || job.sessionId !== group?.cmd.session) return false;
            for (const [row, h] of targets) {
              if (
                !h.matchesPid(row.pid) ||
                !job.pids.includes(row.pid) ||
                job.roots.includes(row.pid) ||
                h.times()?.created !== row.created ||
                !h.mark(group.cmd) ||
                !h.alive()
              )
                return false;
            }
            return true;
          }
          if (!checked()) return unproven(group.members.length);
          if (!authorized && !(yield* revalidate)) return incomplete(group.members.length);
          const latest = groups.get(k);
          if (!latest?.valid || !same(latest.cmd, expected) || !checked())
            return unproven(latest?.members.length ?? null);
          if (!authorized) {
            authorized = true;
            const root = group.members.find(
              (m) => m.pid === id.pid && m.startTimeMs === id.startTimeMs,
            );
            const handle = root && targets.get(root);
            const stop =
              actor && handle && latest.cmd.background
                ? yield* Effect.sync(() =>
                    latest.cmd.background?.close(expected.mark, handle.commandLine(), actor),
                  ).pipe(Effect.catchCause(() => Effect.undefined))
                : undefined;
            if (stop) notify = yield* stop;
            deadline = (yield* Clock.currentTimeMillis) + 2000;
            // Native stop can remove any subset of the pinned tree. Reacquire survivors.
            if (stop) return undefined;
          }
          for (const [row, h] of targets) {
            // Closing a console host can affect clients that attached from outside the job.
            if (!h.alive() || /^conhost\.exe$/i.test(row.name)) continue;
            if (h.times()?.created === row.created && h.mark(expected) && h.end()) {
              notify?.();
              notify = undefined;
            }
          }
          return undefined;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              for (const h of targets.values()) h.close();
            }),
          ),
        );
        if (outcome) return outcome;
        yield* Effect.sleep(pass === 0 ? "25 millis" : "100 millis");
      }
      return incomplete(null);
    },
    Effect.catchCause((cause) =>
      Effect.as(Effect.logWarning("Could not end program", cause), incomplete(null)),
    ),
  );
  const caller = windowsCaller(native, jobs, sample, (pid, created) => {
    for (const group of groups.values())
      if (group.valid && group.members.some((m) => m.pid === pid && m.created === created))
        return group.cmd.thread;
    return null;
  });
  return { source: { sample, end, projectUse, caller } satisfies ProgramSource, release };
}
