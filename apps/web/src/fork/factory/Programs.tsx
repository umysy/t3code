import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  Program,
  ProgramId,
  ProgramKeepInput,
  ProgramKeep,
  ProgramCloseInput,
  ProgramDecideResult,
  ProgramDecideInput,
  ProgramInvestigateInput,
  ProgramInvestigateResult,
  ProgramLogResult,
  ProgramSnapshot,
  ProgramAction,
} from "@t3tools/contracts/programs";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import {
  formatCompactRelativeElapsed,
  relativeTimeElapsedMs,
} from "@t3tools/client-runtime/relative-time";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Usage, bytes } from "./Usage";
import { useWhileShown } from "./visibility";

type Context = {
  environmentId: EnvironmentId;
  projects: ReadonlyMap<ProjectId, string>;
  threads: ReadonlyMap<ThreadId, string>;
};
export interface Actions {
  keep: (input: ProgramKeepInput) => Promise<ProgramKeep>;
  close: (input: ProgramCloseInput) => Promise<ProgramDecideResult>;
  decide: (input: ProgramDecideInput) => Promise<ProgramDecideResult>;
  investigate: (input: ProgramInvestigateInput) => Promise<ProgramInvestigateResult>;
}
type Log = ProgramLogResult["entries"] | "starting" | "failed";
/** The entries of one program, read again for as long as they are on the page. */
type LogReader = (program: ProgramId, show: (log: Log) => ReactNode) => ReactNode;
async function unwrap<A>(promise: Promise<AtomCommandResult<A, unknown>>) {
  const result = await promise;
  if (result._tag === "Failure") throw Cause.squash(result.cause);
  return result.value;
}
function LiveLog({
  environmentId,
  program,
  show,
}: {
  environmentId: EnvironmentId;
  program: ProgramId;
  show: (log: Log) => ReactNode;
}) {
  const log = useWhileShown(serverEnvironment.programsLog({ environmentId, input: { program } }));
  return show(typeof log === "string" ? log : log.entries);
}
export function LivePrograms(props: Context) {
  const { environmentId } = props;
  const snapshot = useWhileShown(serverEnvironment.programsLive({ environmentId, input: {} }));
  const keep = useAtomCommand(serverEnvironment.programsKeep);
  const close = useAtomCommand(serverEnvironment.programsClose);
  const decide = useAtomCommand(serverEnvironment.programsDecide);
  const investigate = useAtomCommand(serverEnvironment.programsInvestigate);
  return (
    <Programs
      {...props}
      snapshot={snapshot}
      actions={{
        keep: (input) => unwrap(keep({ environmentId, input })),
        close: (input) => unwrap(close({ environmentId, input })),
        decide: (input) => unwrap(decide({ environmentId, input })),
        investigate: (input) => unwrap(investigate({ environmentId, input })),
      }}
      renderLog={(program, show) => (
        <LiveLog key={keyOf(program)} environmentId={environmentId} program={program} show={show} />
      )}
    />
  );
}
const keyOf = (id: ProgramId) => id.pid + "-" + id.startTimeMs;
const quiet = (p: Program) => p.state === "protected" || p.owner.kind !== "command";
function KeepForm({
  submit,
  cancel,
}: {
  submit: (purpose: string, minutes: number, afterwards: "ask" | "close") => void;
  cancel: () => void;
}) {
  const [purpose, setPurpose] = useState("");
  const [minutes, setMinutes] = useState("60");
  const [auto, setAuto] = useState(false);
  return (
    <form
      className="mt-2 grid gap-2 rounded-lg bg-muted/50 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit(purpose.trim(), Number(minutes), auto ? "close" : "ask");
      }}
    >
      <label>
        <T>Purpose</T>
        <Input
          required
          maxLength={200}
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
        />
      </label>
      <label>
        <T>Minutes</T>
        <Input
          type="number"
          required
          min={1}
          max={10080}
          value={minutes}
          onChange={(e) => setMinutes(e.target.value)}
        />
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
        <T>Close afterwards if idle</T>
      </label>
      {!auto && (
        <p>
          <T>T3 will ask you again.</T>
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="compact" disabled={!purpose.trim()}>
          <T>Save</T>
        </Button>
        <Button type="button" variant="outline" size="compact" onClick={cancel}>
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}

export function Programs({
  environmentId,
  projects,
  threads,
  snapshot,
  actions,
  renderLog,
}: Context & {
  snapshot: ProgramSnapshot | "starting" | "failed" | "offline";
  actions: Actions;
  renderLog: LogReader;
}) {
  const gt = useGT(),
    locale = useLocale();
  const resolve = useMessages();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [opened, setOpened] = useState({ active: false, protected: false });
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<ReactNode>(null);
  const [history, setHistory] = useState<{ id: ProgramId; name: string } | null>(null);
  const date = (s: string) =>
    new Date(s).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  const unknown = gt`Unknown`;
  const status = typeof snapshot === "string" ? snapshot : snapshot.coverage;
  if (typeof snapshot === "string" || snapshot.coverage !== "ready") {
    return (
      <p role="status" className="text-muted-foreground">
        {status === "offline"
          ? gt`This computer is offline.`
          : status === "failed"
            ? gt`Could not read computer usage.`
            : status === "unsupported"
              ? gt`This computer cannot report program usage.`
              : gt`Checking computer usage…`}
      </p>
    );
  }
  const thread = (id: ThreadId) => (
    <Link
      className="hover:underline"
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams({ environmentId, threadId: id })}
    >
      {threads.get(id) ?? id}
    </Link>
  );
  // The shell around a command says nothing when the command itself runs.
  const names = (p: Program) => {
    const own = p.names.filter(
      (name) => !/^(conhost|cmd|bash|sh|powershell|pwsh)\.exe$/i.test(name),
    );
    return (own.length ? own : p.names).join(", ") || unknown;
  };
  const states = {
    "left-open": gt`Left open`,
    "in-use": gt`In use`,
    kept: gt`Kept open`,
    "closing-soon": gt`Closing soon`,
    protected: gt`Required by the agent`,
    unknown: gt`Thread activity unknown`,
  };
  function outcome(result: ProgramDecideResult) {
    switch (result.kind) {
      case "declined":
        return gt`Request declined.`;
      case "closed":
        return gt`Program closed.`;
      case "already-ended":
        return gt`Already stopped.`;
      case "asked":
        return gt`Waiting for approval.`;
      case "incomplete":
        return result.left === null
          ? gt`Could not confirm that all processes stopped.`
          : gt`Some processes are still running (${result.left}).`;
      case "refused":
        switch (result.why) {
          case "protected":
            return gt`Cannot close a protected program.`;
          case "in-use":
            return gt`Still in use. Left open.`;
          case "kept-by-user":
            return gt`You chose to keep this open.`;
          case "unknown":
            return gt`Could not check whether it is safe to close.`;
        }
    }
  }
  function terms(k: ProgramKeep) {
    const deadline = date(k.until);
    return (
      <>
        {k.purpose} ·{" "}
        {k.afterwards === "ask"
          ? gt`Ask again after ${deadline}`
          : k.by === "agent"
            ? gt`Proposed close after ${deadline}`
            : gt`Close when idle after ${deadline}`}
      </>
    );
  }
  function describe(a: ProgramAction) {
    switch (a.kind) {
      case "observed":
        return gt`First seen`;
      case "left-open":
        return states["left-open"];
      case "ended":
        return gt`Stopped on its own`;
      case "kept":
        return terms(a.keep);
      case "close":
        return (
          <>
            {a.reason} · {outcome(a.result)}
          </>
        );
      case "request-declined":
        return gt`Request declined.`;
      case "explained":
        return (
          <>
            <p className="font-medium">
              <T>Cause</T>
            </p>
            <p className="whitespace-pre-line">{a.cause}</p>
            <p className="mt-1 font-medium">
              <T>What to do</T>
            </p>
            <p className="whitespace-pre-line">{a.fix}</p>
          </>
        );
      case "investigation":
        return a.threadId ? (
          <>
            {gt`Investigation started`} · {thread(a.threadId)}
          </>
        ) : (
          gt`Investigation could not start.`
        );
    }
  }
  async function run(name: string, job: () => Promise<ReactNode>) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await job();
      if (result)
        setMessage(
          <>
            {name} · {result}
          </>,
        );
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      setMessage(
        code === "request-over"
          ? gt`This request has expired or was already handled.`
          : code === "not-found"
            ? gt`Program no longer found.`
            : code === "not-allowed"
              ? gt`This action is not allowed.`
              : gt`Could not complete the action. Check the connection and try again.`,
      );
    } finally {
      setBusy(false);
    }
  }
  const programs = snapshot.programs;
  const rank = {
    "left-open": 0,
    "closing-soon": 1,
    kept: 2,
    unknown: 3,
    "in-use": 4,
    protected: 5,
  };
  const bySize = (a: Program, b: Program) => (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1);
  const main = programs
    .filter((p) => !quiet(p) && p.state !== "in-use")
    .sort((a, b) => rank[a.state] - rank[b.state]);
  const folded = {
    active: programs.filter((p) => !quiet(p) && p.state === "in-use").sort(bySize),
    protected: programs.filter(quiet).sort(bySize),
  };
  const sampled = Date.parse(snapshot.sampledAt);
  const historyPanel = history && (
    <div className="rounded-lg border p-3 text-xs wrap-anywhere text-foreground">
      <div className="flex items-center justify-between">
        <strong>{history.name}</strong>
        <Button size="compact" variant="ghost" onClick={() => setHistory(null)}>
          <T>Hide history</T>
        </Button>
      </div>
      {renderLog(history.id, (entries) =>
        entries === "starting" ? null : entries === "failed" ? (
          gt`Could not complete the action. Check the connection and try again.`
        ) : !entries.length ? (
          <T>No history yet.</T>
        ) : (
          <ol className="ml-1 border-l">
            {entries.map((entry) => (
              <li
                className="relative mt-3 pl-3 before:absolute before:top-1 before:-left-1 before:size-2 before:rounded-full before:bg-muted-foreground"
                key={entry.seq}
              >
                <p className="text-muted-foreground">
                  {date(entry.at)} ·{" "}
                  {entry.actor.kind === "user"
                    ? gt`You`
                    : entry.actor.kind === "t3"
                      ? "T3"
                      : thread(entry.actor.threadId)}
                </p>
                {describe(entry.action)}
              </li>
            ))}
          </ol>
        ),
      )}
    </div>
  );
  function programRow(p: Program, compact: boolean) {
    const id = keyOf(p.id),
      name = names(p),
      owner = p.owner,
      k = p.keep;
    const project = owner.kind !== "unresolved" && owner.projectId;
    const source = owner.kind !== "unresolved" && owner.threadId;
    const projectName = project ? (projects.get(project) ?? project) : null;
    const title = source ? (threads.get(source) ?? source) : null;
    const time = p.since ?? p.startedAt;
    const elapsed = relativeTimeElapsedMs(time, sampled);
    const duration = elapsed === null ? null : formatCompactRelativeElapsed(elapsed, resolve);
    const label = owner.kind === "unresolved" ? gt`Owner unknown` : states[p.state];
    const proposal = k?.by === "agent" && k.afterwards === "close" && Date.parse(k.until) > sampled;
    const needsConfirmation =
      p.state === "in-use" ||
      p.state === "kept" ||
      p.listening === true ||
      !!(k && Date.parse(k.until) > sampled);
    const save = (input: ProgramKeepInput) =>
      run(name, async () => {
        const kept = await actions.keep(input);
        setEditing(null);
        return terms(kept);
      });
    const close = () =>
      run(name, async () => {
        const result = await actions.close({ program: p.id, reason: gt`Closed from Factory` });
        setConfirm(null);
        return outcome(result);
      });
    const size = (
      <span className="shrink-0 text-muted-foreground tabular-nums">
        {bytes(p.memoryBytes, unknown)}
      </span>
    );
    if (compact && expanded !== id)
      return (
        <button
          key={id}
          type="button"
          aria-expanded={false}
          onClick={() => setExpanded(id)}
          className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 py-1.5 text-left text-muted-foreground hover:text-foreground"
        >
          <span className="truncate">
            {[
              title,
              name,
              projectName,
              owner.kind === "unresolved" ? label : null,
              p.listening ? gt`Listening` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {size}
        </button>
      );
    return (
      <div key={id} className="space-y-1.5 py-3 text-muted-foreground">
        <div className="flex items-baseline justify-between gap-2">
          <span className="font-medium text-foreground">{source ? thread(source) : name}</span>
          {size}
        </div>
        <p>{[source ? name : null, projectName, owner.agent].filter(Boolean).join(" · ")}</p>
        <p>
          {/* oxlint-disable-next-line t3code/no-native-title-tooltip -- Preserve the requested exact timestamp on the relative time. */}
          <time dateTime={time} title={new Date(time).toLocaleString(locale)}>
            {p.state === "left-open" && p.since && elapsed && duration ? (
              gt`Left open for ${duration}`
            ) : (
              <>
                {label}
                {duration && " · " + duration}
              </>
            )}
          </time>
          {p.listening && <> · {gt`Listening`}</>}
        </p>
        {k && <p>{terms(k)}</p>}
        {!quiet(p) && (
          <div className="flex flex-wrap gap-1.5 text-foreground">
            {proposal && (
              <Button
                size="compact"
                onClick={() =>
                  void save({ program: p.id, agreeUntil: k.until, purpose: k.purpose })
                }
              >
                <T>Agree to close later</T>
              </Button>
            )}
            <Button
              variant="outline"
              size="compact"
              onClick={() => {
                setConfirm(null);
                setEditing(id);
              }}
            >
              <T>Keep</T>
            </Button>
            <Button
              variant="outline"
              size="compact"
              onClick={() => {
                setEditing(null);
                if (needsConfirmation) setConfirm(id);
                else void close();
              }}
            >
              <T>Close</T>
            </Button>
            <Button
              variant="ghost"
              size="compact"
              onClick={() =>
                void run(name, async () => {
                  await actions.investigate({ program: p.id });
                  // The answer appears there as soon as it is written.
                  setHistory({ id: p.id, name });
                  return null;
                })
              }
            >
              <T>Ask AI to investigate</T>
            </Button>
          </div>
        )}
        {!quiet(p) && confirm === id && (
          <div className="space-y-2 rounded-lg bg-muted/50 p-2 text-foreground">
            <p>{gt`Close ${name}? Anyone using it may be disconnected.`}</p>
            <div className="flex gap-2">
              <Button size="compact" onClick={() => void close()}>
                <T>Close now</T>
              </Button>
              <Button size="compact" variant="outline" onClick={() => setConfirm(null)}>
                <T>Cancel</T>
              </Button>
            </div>
          </div>
        )}
        {!quiet(p) && editing === id && (
          <KeepForm
            cancel={() => setEditing(null)}
            submit={(purpose, minutes, afterwards) =>
              void save({ program: p.id, purpose, minutes, afterwards })
            }
          />
        )}
        <div className="flex gap-3">
          <button
            className="cursor-pointer hover:text-foreground hover:underline"
            onClick={() => setHistory({ id: p.id, name })}
          >
            <T>View history</T>
          </button>
          {compact && (
            <button
              className="cursor-pointer hover:text-foreground hover:underline"
              onClick={() => {
                setExpanded(null);
                setConfirm(null);
                setEditing(null);
              }}
            >
              <T>Collapse</T>
            </button>
          )}
        </div>
        {history && keyOf(history.id) === id && historyPanel}
      </div>
    );
  }
  return (
    <>
      <section className="space-y-2">
        <h3 className="font-medium">
          <T>Programs</T>
        </h3>
        {message && (
          <p role="status" className="rounded-lg bg-muted p-2 text-xs wrap-anywhere">
            {message}
          </p>
        )}
        <div className="max-h-[52dvh] overflow-y-auto">
          <fieldset className="min-w-0 divide-y text-xs wrap-anywhere" disabled={busy}>
            {snapshot.requests.map((r) => {
              const target = programs.find((p) => keyOf(p.id) === keyOf(r.program));
              if (!target || quiet(target)) return null;
              const name = names(target);
              const requestedThread =
                target.owner.kind === "command" ? target.owner.threadId : null;
              return (
                <div key={r.id} className="space-y-1.5 py-2">
                  <p className="font-medium">
                    {requestedThread && <>{thread(requestedThread)} · </>}
                    {gt`Close ${name}?`}{" "}
                    <span className="text-muted-foreground">
                      {" "}
                      ·{" "}
                      {target.owner.kind === "command" &&
                        (projects.get(target.owner.projectId) ?? target.owner.projectId)}
                    </span>
                  </p>
                  <p className="text-muted-foreground">
                    {thread(r.requestedBy)} · {r.reason}
                  </p>
                  <div className="flex gap-2">
                    {[true, false].map((approve) => (
                      <Button
                        key={String(approve)}
                        size="compact"
                        variant={approve ? "default" : "outline"}
                        onClick={() =>
                          void run(name, async () =>
                            outcome(await actions.decide({ request: r.id, approve })),
                          )
                        }
                      >
                        {approve ? gt`Approve` : gt`Decline`}
                      </Button>
                    ))}
                  </div>
                </div>
              );
            })}
            {snapshot.unreadSessions > 0 && (
              <p
                role="status"
                className="py-2 text-muted-foreground"
              >{gt`Sessions that could not be read: ${snapshot.unreadSessions}`}</p>
            )}
            {!snapshot.unreadSessions && !programs.length && (
              <p className="py-2 text-muted-foreground">
                <T>No programs running.</T>
              </p>
            )}
            {main.map((p) => programRow(p, false))}
            {(["active", "protected"] as const).map((group) => {
              const list = folded[group];
              if (!list.length) return null;
              const sum = list.reduce((n, p) => n + (p.memoryBytes ?? 0), 0);
              const partial =
                snapshot.unreadSessions > 0 || list.some((p) => p.memoryBytes === null);
              const size = bytes(sum, unknown);
              const count = list.length;
              return (
                <div key={group}>
                  <button
                    type="button"
                    aria-expanded={opened[group]}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 py-2.5 text-left font-medium hover:bg-muted/40"
                    onClick={() => setOpened({ ...opened, [group]: !opened[group] })}
                  >
                    <span>
                      {opened[group] ? "▾ " : "▸ "}
                      {group === "active" ? gt`In use (${count})` : gt`Needed by agents (${count})`}
                    </span>
                    <span className="font-normal text-muted-foreground tabular-nums">
                      {partial
                        ? list.every((p) => p.memoryBytes === null)
                          ? unknown
                          : gt`At least ${size}`
                        : size}
                    </span>
                  </button>
                  {opened[group] && list.map((p) => programRow(p, true))}
                </div>
              );
            })}
          </fieldset>
        </div>

        {history && !programs.some((p) => keyOf(p.id) === keyOf(history.id)) && historyPanel}
      </section>
      <Usage snapshot={snapshot} projects={projects} />
    </>
  );
}
