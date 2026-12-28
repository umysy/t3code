import { useAtomValue } from "@effect/atom-react";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Atom from "effect/reactivity/Atom";
import * as Equal from "effect/Equal";
import { useStableCallback } from "../../hooks/useStableCallback";
import { bytes, quiet, programGroups } from "@t3tools/client-runtime/state/factory";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { needsCloseConfirmation } from "@t3tools/contracts/programs";
import type {
  Program,
  ProgramRequest,
  ProgramId,
  ProgramKeepInput,
  ProgramKeep,
  ProgramCloseInput,
  ProgramCloseReply,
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
import { part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import { memo, useSyncExternalStore, useState, type ReactNode } from "react";
import { Switch } from "../../components/ui/switch";
import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import { Usage } from "./Usage";
import { useWhileShown, subscribeVisibility, visible } from "./visibility";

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
  switchFactory?: (enabled: boolean) => Promise<void>;
  keep: (input: ProgramKeepInput) => Promise<ProgramKeep>;
  close: (input: ProgramCloseInput) => Promise<ProgramCloseReply>;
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
export function LivePrograms(props: Context & { block?: Block }) {
  const { environmentId } = props;
  const canSwitch = useAtomValue(serverEnvironment.programsSwitch.permissionAtom(environmentId));
  const switchFactory = useAtomCommand(serverEnvironment.programsSwitch);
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
        ...(canSwitch
          ? {
              switchFactory: (enabled: boolean) =>
                unwrap(switchFactory({ environmentId, input: { enabled } })),
            }
          : {}),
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
function SubscribedPrograms(props: PanelProps & { block?: Block }) {
  const snapshot = useWhileShown(
    serverEnvironment.programsLive({ environmentId: props.environmentId, input: {} }),
    (cause) => (isUnknownRequestTag(cause) ? ("old" as const) : ("failed" as const)),
  );
  const { block } = props;
  if (!block) return <Programs {...props} snapshot={snapshot} />;
  return <ComputerPanel {...props} block={block} snapshot={snapshot} />;
}
type Run = (name: string, job: () => Promise<ReactNode>) => Promise<void>;
type RowProps = PanelProps & {
  p: Program;
  requests: readonly ProgramRequest[];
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
  requests,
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
  const { keep, close: closeProgram, investigate, decide } = actions;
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
  const needsConfirmation = needsCloseConfirmation(p, keepActive);
  const save = (input: ProgramKeepInput) =>
    keep &&
    run(name, async () => {
      const kept = await keep(input);
      setEditing(null);
      return terms(kept);
    });
  const close = (confirmed: boolean) =>
    closeProgram &&
    run(name, async () => {
      const result = await closeProgram({ program: p.id, confirmed });
      if (result.kind === "confirm") {
        setConfirm(id);
        return null;
      }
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
              {duration && p.state !== "kept" && " · " + duration}
            </>
          )}
        </time>
        {p.listening && <> · {gt`Listening`}</>}
      </p>
      {k && <p>{terms(k)}</p>}
      {requests.map((r) => (
        <CloseRequest key={r.id} {...{ r, name, threads, environmentId, run, decide }} />
      ))}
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
          {closeProgram && !requests.length && (
            <Button
              variant="outline"
              size="compact"
              onClick={() => {
                setEditing(null);
                if (needsConfirmation || confirm) setConfirm(id);
                else void close(false);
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
      {!quiet(p) && closeProgram && confirm && !requests.length && (
        <div className="space-y-2 rounded-lg bg-muted/50 p-2 text-foreground">
          <p>{gt`Close ${name}? Anyone using it may be disconnected.`}</p>
          <div className="flex gap-2">
            <Button size="compact" onClick={() => void close(true)}>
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
/** Stands in the row of its program, where approving it takes the place of closing. */
function CloseRequest({
  r,
  name,
  threads,
  environmentId,
  run,
  decide,
}: Pick<PanelProps, "threads" | "environmentId"> & {
  r: ProgramRequest;
  name: string;
  run: Run;
  decide: Actions["decide"] | undefined;
}) {
  const gt = useGT();
  const { outcome } = useProgramCopy();
  return (
    <div className="space-y-1.5 rounded-lg bg-muted/50 p-2 text-foreground">
      <p>
        <span className="font-medium text-warning-foreground">{gt`Close request`}</span> ·{" "}
        {threadLink(environmentId, threads, r.requestedBy, r.remote)}
      </p>
      <p className="text-muted-foreground">{r.reason}</p>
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
}
type ProgramsProps = PanelProps & { snapshot: Sample; embedded?: boolean; collapsed?: boolean };
export function Programs(props: ProgramsProps) {
  const { snapshot, actions, embedded = false, collapsed } = props;
  const off = typeof snapshot !== "string" && snapshot.coverage === "off";
  return (
    <>
      {off ? (
        !collapsed && <FactoryOff snapshot={snapshot} embedded={embedded} />
      ) : (
        <ProgramBody {...props} />
      )}
      {!collapsed && typeof snapshot !== "string" && (snapshot.factory || off) && (
        <FactorySwitch enabled={!off} change={actions.switchFactory} />
      )}
    </>
  );
}
function ProgramBody({
  environmentId,
  projects,
  threads,
  snapshot,
  actions,
  renderLog,
  embedded = false,
  collapsed = false,
}: ProgramsProps) {
  const gt = useGT();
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
  if (collapsed) return null;
  if (typeof snapshot === "string" || snapshot.coverage !== "ready")
    return <Unavailable status={typeof snapshot === "string" ? snapshot : snapshot.coverage} />;
  const programs = snapshot.programs;
  const groups = programGroups(programs);
  const asked = new Map<string, ProgramRequest[]>();
  for (const r of snapshot.requests) {
    const id = keyOf(r.program);
    if (requested(r, programs)) asked.set(id, [...(asked.get(id) ?? []), r]);
  }
  const pending = (p: Program) =>
    asked.has(keyOf(p.id)) ||
    (p.state === "in-use" && !quiet(p) && confirm === keyOf(p.id) && expanded !== confirm);
  // What waits for the user comes first, also when its own thread still works.
  const main = [...programs.filter(pending), ...groups.main.filter((p) => !pending(p))];
  const folded = { ...groups.folded, active: groups.folded.active.filter((p) => !pending(p)) };
  const sampled = Date.parse(snapshot.sampledAt);
  function programRow(p: Program, compact: boolean) {
    const id = keyOf(p.id);
    const detail = !compact || expanded === id;
    return (
      <ProgramRow
        key={id}
        {...{
          p,
          requests: asked.get(id) ?? [],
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
        {!embedded && (
          <h3 className="font-medium">
            <T>Programs</T>
          </h3>
        )}
        {message && (
          <p role="status" className="rounded-lg bg-muted p-2 text-xs wrap-anywhere">
            {message}
          </p>
        )}
        <div className="max-h-[52dvh] overflow-y-auto">
          <fieldset className="min-w-0 divide-y text-xs wrap-anywhere" disabled={busy}>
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
              const size = memoryLabel(list, snapshot.unreadSessions, gt);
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
                    <span className="font-normal text-muted-foreground tabular-nums">{size}</span>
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
      <Usage heading={!embedded} snapshot={snapshot} projects={projects} />
    </>
  );
}

type Sample = ProgramSnapshot | "starting" | "failed" | "offline" | "old";
type Computer = Context & { name: string; connection: "live" | "offline" | "connecting" };
type Block = {
  name: string;
  initial: boolean | undefined;
  choice: boolean | undefined;
  toggle: (open: boolean) => void;
};

/** The program of a request that is put to the user, if there still is one. */
function requested(request: ProgramRequest, programs: readonly Program[]) {
  const target = programs.find((p) => keyOf(p.id) === keyOf(request.program));
  return target && !quiet(target) ? target : null;
}

function needs(snapshot: ProgramSnapshot) {
  const requests = snapshot.requests.filter((r) => requested(r, snapshot.programs)).length;
  const left = snapshot.programs.filter((p) => p.state === "left-open").length;
  const soon = snapshot.programs.filter((p) => p.state === "closing-soon").length;
  return { requests, left, soon, waiting: requests + left + soon > 0 };
}

/** How many requests wait for the user on all computers. */
export const waitingRequests = Atom.family((ids: readonly EnvironmentId[]) =>
  Atom.make((get) => {
    let count = 0;
    for (const environmentId of ids) {
      const sample = get(serverEnvironment.programsLive({ environmentId, input: {} }));
      if (sample._tag === "Success" && sample.value.coverage === "ready")
        count += needs(sample.value).requests;
    }
    return count;
  }).pipe(Atom.setIdleTTL(0)),
);

// Subscribe only until each computer supplies its first readable sample.
// Subsequent samples update that computer alone.
const firstSamples = Atom.family((ids: readonly EnvironmentId[]) =>
  Atom.make((get) => {
    const results = new Map<EnvironmentId, boolean>();
    for (const environmentId of ids) {
      const sample = get(serverEnvironment.programsLive({ environmentId, input: {} }));
      if (
        sample._tag === "Success" &&
        (sample.value.coverage === "ready" || sample.value.coverage === "off")
      )
        results.set(environmentId, needs(sample.value).waiting);
    }
    return results;
  }).pipe(Atom.setIdleTTL(0)),
);

export function Computers({
  computers,
  primary,
}: {
  computers: Computer[];
  primary: EnvironmentId | null;
}) {
  const [initial, setInitial] = useState(new Map<EnvironmentId, boolean>());
  const [choices, setChoices] = useState(new Map<EnvironmentId, boolean>());
  const shown = useSyncExternalStore(subscribeVisibility, visible);
  const samples = useAtomValue(
    firstSamples(
      shown && computers.length > 1
        ? computers
            .filter((c) => c.connection === "live" && !initial.has(c.environmentId))
            .map((c) => c.environmentId)
        : [],
    ),
  );
  if (samples.size) {
    // Decided once for each computer, so that a later one never folds what is open.
    const known = new Map([...initial, ...samples]);
    if (primary && samples.has(primary) && ![...known.values()].some(Boolean))
      known.set(primary, true);
    setInitial(known);
  }
  const single = computers[0];
  if (computers.length === 1 && single)
    return single.connection === "live" ? (
      <LivePrograms key={single.environmentId} {...single} />
    ) : null;
  return (
    <div className="space-y-2.5">
      {[...computers]
        .sort(
          (a, b) =>
            Number(b.environmentId === primary) - Number(a.environmentId === primary) ||
            a.name.localeCompare(b.name),
        )
        .map(({ name, connection, ...context }) => {
          const id = context.environmentId;
          return (
            <section key={id} className="overflow-hidden rounded-lg border">
              {connection === "live" ? (
                <LivePrograms
                  {...context}
                  block={{
                    name,
                    initial: initial.get(id),
                    choice: choices.get(id),
                    toggle: (value) => setChoices((prev) => new Map(prev).set(id, value)),
                  }}
                />
              ) : (
                <Unavailable name={name} status={connection} />
              )}
            </section>
          );
        })}
    </div>
  );
}

function Unavailable({
  status,
  name,
}: {
  status: ProgramSnapshot["coverage"] | "offline" | "connecting" | "old";
  name?: string;
}) {
  const gt = useGT();
  const disconnected = status === "offline" || status === "connecting";
  const description = disconnected
    ? name === undefined
      ? gt`This computer is offline.`
      : gt`Its programs appear once it is connected.`
    : status === "old"
      ? gt`Update T3 on this computer to see its programs.`
      : status === "failed"
        ? gt`Could not read computer usage.`
        : status === "unsupported"
          ? gt`This computer cannot report program usage.`
          : gt`Checking computer usage…`;
  if (name === undefined)
    return (
      <span role="status" className="text-muted-foreground">
        {description}
      </span>
    );
  return (
    <div role="status" className="py-2.5 ps-8 pe-3 text-xs text-muted-foreground">
      <div className="mb-0.5 flex items-baseline justify-between gap-2">
        <bdi className="truncate text-sm font-semibold text-foreground">{name}</bdi>
        {disconnected && (
          <span>
            {status === "offline"
              ? gt`Offline`
              : gt({ context: "computer connection in Factory" })`Connecting…`}
          </span>
        )}
      </div>
      {description}
    </div>
  );
}

function memoryLabel(list: readonly Program[], unread: number, gt: ReturnType<typeof useGT>) {
  const unknown = gt`Unknown`;
  const partial = unread > 0 || list.some((p) => p.memoryBytes === null);
  if (partial && list.every((p) => p.memoryBytes === null)) return unknown;
  const size = bytes(
    list.reduce((n, p) => n + (p.memoryBytes ?? 0), 0),
    unknown,
  );
  return partial ? gt`At least ${size}` : size;
}

function ComputerPanel({
  block,
  snapshot,
  ...props
}: PanelProps & { block: Block; snapshot: Sample }) {
  const gt = useGT();
  if (
    typeof snapshot === "string" ||
    (snapshot.coverage !== "ready" && snapshot.coverage !== "off" && !snapshot.factory)
  )
    return (
      <Unavailable
        name={block.name}
        status={typeof snapshot === "string" ? snapshot : snapshot.coverage}
      />
    );
  const off = snapshot.coverage === "off";
  const { requests, left, soon, waiting } = needs(snapshot);
  const open = block.choice ?? block.initial ?? waiting;
  const count = snapshot.programs.length;
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => block.toggle(!open)}
        className="grid w-full cursor-pointer grid-cols-[14px_minmax(0,1fr)_auto] items-baseline gap-x-1.5 gap-y-0.5 px-3 py-2.5 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span aria-hidden>{open ? "▾" : "▸"}</span>
        <bdi className="truncate font-semibold">{block.name}</bdi>
        {snapshot.coverage === "ready" && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {memoryLabel(snapshot.programs, snapshot.unreadSessions, gt)}
          </span>
        )}
        <span className="col-span-2 col-start-2 text-xs text-muted-foreground">
          {off ? (
            <OffLabel automatic={snapshot.factory?.by === "t3"} />
          ) : snapshot.coverage !== "ready" ? (
            <Unavailable status={snapshot.coverage} />
          ) : (
            <>
              {requests > 0 && (
                <span className="font-medium text-warning-foreground">{gt`${{ requests }} waiting for your decision`}</span>
              )}
              {left > 0 && (
                <>
                  {requests > 0 && " · "}
                  <span className="font-medium text-foreground">{gt`${{ left }} left open`}</span>
                </>
              )}
              {soon > 0 && (
                <>
                  {requests + left > 0 && " · "}
                  {gt`${{ soon }} closing soon`}
                </>
              )}
              {snapshot.unreadSessions > 0 ? (
                <>
                  {waiting && " · "}
                  {gt`Sessions that could not be read: ${snapshot.unreadSessions}`}
                </>
              ) : (
                !waiting && (
                  <>
                    {gt`Nothing needs you`} ·{" "}
                    {gt`${plural({ count }, { one: part`${{ count }} program`, other: part`${{ count }} programs` })}`}
                  </>
                )
              )}
            </>
          )}
        </span>
      </button>
      <div hidden={!open} className="space-y-2 border-t px-3 pb-2">
        <Programs {...props} embedded collapsed={!open} snapshot={snapshot} />
      </div>
    </>
  );
}

function OffLabel({ automatic }: { automatic: boolean }) {
  const gt = useGT();
  return automatic ? (
    <span className="font-medium text-warning-foreground">{gt`Turned itself off`}</span>
  ) : (
    gt({ context: "Factory on this computer" })`Off`
  );
}
function FactoryOff({ snapshot, embedded }: { snapshot: ProgramSnapshot; embedded: boolean }) {
  const gt = useGT();
  const locale = useLocale();
  const automatic = snapshot.factory?.by === "t3";
  const time = new Date(snapshot.factory?.since ?? snapshot.sampledAt).toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
  const reason = snapshot.factory?.reason;
  const message = !automatic
    ? gt`T3 runs without the factory here. Agents cannot see or close programs.`
    : reason === "sampling"
      ? gt`It could not read programs for a minute, so T3 turned it off at ${time}.`
      : reason === "crashes"
        ? gt`T3 stopped twice just after the factory started, so it turned the factory off at ${time}.`
        : reason === "state"
          ? gt`T3 could not read the factory settings, so it turned the factory off at ${time}.`
          : gt`The factory could not start, so T3 turned it off at ${time}.`;
  return (
    <div className="space-y-2 pt-2 text-xs text-muted-foreground">
      {!embedded && <OffLabel automatic={automatic} />}
      <p>{message}</p>
    </div>
  );
}
function FactorySwitch({
  enabled,
  change,
}: {
  enabled: boolean;
  change: Actions["switchFactory"];
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!change) return null;
  const label = gt`Run the factory on this computer`;
  return (
    <div className="space-y-2 border-t pt-2 text-xs text-foreground">
      {failed && (
        <p
          role="status"
          className="rounded-lg bg-muted p-2 text-xs wrap-anywhere"
        >{gt`Could not complete the action. Check the connection and try again.`}</p>
      )}
      <div className="flex items-center justify-between gap-2">
        {label}
        <Switch
          aria-label={label}
          checked={enabled}
          disabled={pending}
          onCheckedChange={async (value) => {
            setPending(true);
            setFailed(false);
            try {
              await change(value);
            } catch {
              setFailed(true);
            } finally {
              setPending(false);
            }
          }}
        />
      </div>
    </div>
  );
}
