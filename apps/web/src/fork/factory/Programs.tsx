import { useAtomValue } from "@effect/atom-react";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Equal from "effect/Equal";
import { useStableCallback } from "../../hooks/useStableCallback";
import { bytes, quiet, programGroups } from "@t3tools/client-runtime/state/factory";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  Program,
  ProgramRequest,
  ProgramId,
  ProgramKeepInput,
  ProgramKeep,
  ProgramCloseInput,
  ProgramDecideResult,
  ProgramDecideInput,
  ProgramInvestigateInput,
  ProgramInvestigateResult,
  ProgramSnapshot,
} from "@t3tools/contracts/programs";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import {
  formatCompactRelativeElapsed,
  relativeTimeElapsedMs,
} from "@t3tools/client-runtime/relative-time";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { memo, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { Usage } from "./Usage";
import { useWhileShown } from "./visibility";

import {
  type HistoryTarget,
  type Log,
  type LogReader,
  KeepForm,
  threadLink,
  useProgramCopy,
  History,
} from "./ProgramDetails";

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
  const canKeep = useAtomValue(serverEnvironment.programsKeep.permissionAtom(environmentId));
  const canClose = useAtomValue(serverEnvironment.programsClose.permissionAtom(environmentId));
  const canDecide = useAtomValue(serverEnvironment.programsDecide.permissionAtom(environmentId));
  const canInvestigate = useAtomValue(
    serverEnvironment.programsInvestigate.permissionAtom(environmentId),
  );
  const keep = useAtomCommand(serverEnvironment.programsKeep);
  const close = useAtomCommand(serverEnvironment.programsClose);
  const decide = useAtomCommand(serverEnvironment.programsDecide);
  const investigate = useAtomCommand(serverEnvironment.programsInvestigate);
  return (
    <SubscribedPrograms
      {...props}
      actions={{
        ...(canKeep ? { keep: (input) => unwrap(keep({ environmentId, input })) } : {}),
        ...(canClose ? { close: (input) => unwrap(close({ environmentId, input })) } : {}),
        ...(canDecide ? { decide: (input) => unwrap(decide({ environmentId, input })) } : {}),
        ...(canInvestigate
          ? { investigate: (input) => unwrap(investigate({ environmentId, input })) }
          : {}),
      }}
      renderLog={(program, show) => (
        <LiveLog key={keyOf(program)} environmentId={environmentId} program={program} show={show} />
      )}
    />
  );
}
const keyOf = (id: ProgramId) => id.pid + "-" + id.startTimeMs;
type PanelProps = Context & { actions: Partial<Actions>; renderLog: LogReader };
function SubscribedPrograms(props: PanelProps) {
  const snapshot = useWhileShown(
    serverEnvironment.programsLive({ environmentId: props.environmentId, input: {} }),
  );
  return <Programs {...props} snapshot={snapshot} />;
}
type Run = (name: string, job: () => Promise<ReactNode>) => Promise<void>;
type RowProps = PanelProps & {
  p: Program;
  compact: boolean;
  expanded: boolean;
  editing: boolean;
  confirm: boolean;
  elapsed: number | null;
  keepActive: boolean;
  setExpanded: (id: string | null) => void;
  setConfirm: (id: string | null) => void;
  setEditing: (id: string | null) => void;
  setHistory: (h: HistoryTarget | null) => void;
  history: HistoryTarget | null;
  run: Run;
};
// RPC snapshots allocate fresh objects. Compare the displayed fields and callbacks
// by value so a new sample alone does not render every open row.
const ProgramRow = memo(function ProgramRow({
  p,
  compact,
  expanded,
  editing,
  confirm,
  elapsed,
  keepActive,
  setExpanded,
  setConfirm,
  setEditing,
  setHistory,
  history,
  run,
  actions,
  projects,
  threads,
  environmentId,
  renderLog,
}: RowProps) {
  const gt = useGT(),
    locale = useLocale(),
    resolve = useMessages();
  const { names, states, terms, outcome, unknown } = useProgramCopy();
  const { keep, close: closeProgram, investigate } = actions;
  const id = keyOf(p.id),
    name = names(p),
    owner = p.owner,
    k = p.keep;
  const project = owner.kind !== "unresolved" && owner.projectId;
  const source = owner.kind !== "unresolved" && owner.threadId;
  const projectName = project ? (projects.get(project) ?? project) : null;
  const title = source ? (threads.get(source) ?? source) : null;
  const time = p.since ?? p.startedAt;

  const duration = elapsed === null ? null : formatCompactRelativeElapsed(elapsed, resolve);
  const label = owner.kind === "unresolved" ? gt`Owner unknown` : states[p.state];
  const proposal = k?.by === "agent" && k.afterwards === "close" && keepActive;
  const needsConfirmation =
    p.state === "in-use" || p.state === "kept" || p.listening === true || !!(k && keepActive);
  const save = (input: ProgramKeepInput) =>
    keep &&
    run(name, async () => {
      const kept = await keep(input);
      setEditing(null);
      return terms(kept);
    });
  const close = () =>
    closeProgram &&
    run(name, async () => {
      const result = await closeProgram({ program: p.id });
      setConfirm(null);
      return outcome(result);
    });
  const size = (
    <span className="shrink-0 text-muted-foreground tabular-nums">
      {bytes(p.memoryBytes, unknown)}
    </span>
  );
  if (compact && !expanded)
    return (
      <button
        type="button"
        aria-expanded={false}
        onClick={() => setExpanded(id)}
        className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 py-1.5 text-left text-muted-foreground hover:text-foreground"
      >
        <span className="truncate">
          {title && (
            <>
              <bdi dir={textDirection(title)}>{title}</bdi>
              {" · "}
            </>
          )}
          {[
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
    <div className="space-y-1.5 py-3 text-muted-foreground">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">
          {source ? threadLink(environmentId, threads, source) : name}
        </span>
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
          {keep && proposal && (
            <Button
              size="compact"
              onClick={() => void save({ program: p.id, agreeUntil: k.until, purpose: k.purpose })}
            >
              <T>Agree to close later</T>
            </Button>
          )}
          {keep && (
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
          )}
          {closeProgram && (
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
          )}
          {investigate && (
            <Button
              variant="ghost"
              size="compact"
              onClick={() =>
                void run(name, async () => {
                  await investigate({ program: p.id });
                  // The answer appears there as soon as it is written.
                  setHistory({ id: p.id, name });
                  return null;
                })
              }
            >
              <T>Ask AI to investigate</T>
            </Button>
          )}
        </div>
      )}
      {!quiet(p) && closeProgram && confirm && (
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
      {!quiet(p) && keep && editing && (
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
      {history && <History {...{ history, setHistory, renderLog, threads, environmentId }} />}
    </div>
  );
}, Equal.equals);
const Request = memo(function Request({
  r,
  target,
  projects,
  threads,
  environmentId,
  run,
  decide,
}: Context & {
  r: ProgramRequest;
  target: Program;
  run: Run;
  decide: Actions["decide"] | undefined;
}) {
  const gt = useGT();
  const { names, outcome } = useProgramCopy();
  const thread = (id: ThreadId) => threadLink(environmentId, threads, id);
  const name = names(target);
  const requestedThread = target.owner.kind === "command" ? target.owner.threadId : null;
  return (
    <div className="space-y-1.5 py-2">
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
      {decide && (
        <div className="flex gap-2">
          {[true, false].map((approve) => (
            <Button
              key={String(approve)}
              size="compact"
              variant={approve ? "default" : "outline"}
              onClick={() =>
                void run(name, async () => outcome(await decide({ request: r.id, approve })))
              }
            >
              {approve ? gt`Approve` : gt`Decline`}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}, Equal.equals);
export function Programs({
  environmentId,
  projects,
  threads,
  snapshot,
  actions,
  renderLog,
}: PanelProps & { snapshot: ProgramSnapshot | "starting" | "failed" | "offline" }) {
  const gt = useGT();
  const unknown = gt`Unknown`;
  const [confirm, setConfirm] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [opened, setOpened] = useState({ active: false, protected: false });
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<ReactNode>(null);
  const [history, setHistory] = useState<HistoryTarget | null>(null);
  // What an action answered soon stops being true of the list below it.
  const show = (answer: ReactNode) => {
    setMessage(answer);
    setTimeout(() => setMessage((now) => (now === answer ? null : now)), 15_000);
  };
  const run = useStableCallback(async (name: string, job: () => Promise<ReactNode>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await job();
      if (result)
        show(
          <>
            {name} · {result}
          </>,
        );
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      show(
        code === "request-over"
          ? gt`This request has expired or was already handled.`
          : code === "not-found"
            ? gt`Program no longer found.`
            : code === "not-allowed"
              ? gt`This action is not allowed.`
              : gt`Could not complete the action. Check the connection and try again.`,
      );
    }
    setBusy(false);
  });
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
  const programs = snapshot.programs;
  const { main, folded } = programGroups(programs);
  const sampled = Date.parse(snapshot.sampledAt);
  function programRow(p: Program, compact: boolean) {
    const id = keyOf(p.id);
    const detail = !compact || expanded === id;
    return (
      <ProgramRow
        key={id}
        {...{
          p,
          compact,
          actions,
          projects,
          threads,
          environmentId,
          renderLog,
          run,
          setEditing,
          setConfirm,
          setHistory,
          setExpanded,
        }}
        expanded={expanded === id}
        confirm={confirm === id}
        editing={editing === id}
        history={history && keyOf(history.id) === id ? history : null}
        elapsed={detail ? relativeTimeElapsedMs(p.since ?? p.startedAt, sampled) : null}
        keepActive={!!p.keep && Date.parse(p.keep.until) > sampled}
      />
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
              return (
                <Request
                  key={r.id}
                  {...{ r, target, projects, threads, environmentId, run }}
                  decide={actions.decide}
                />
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

        {history && !programs.some((p) => keyOf(p.id) === keyOf(history.id)) && (
          <History {...{ history, setHistory, renderLog, threads, environmentId }} />
        )}
      </section>
      <Usage snapshot={snapshot} projects={projects} />
    </>
  );
}
