import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  Program,
  ProgramAction,
  ProgramRequest,
  ProgramKeep,
  ProgramDecideResult,
  ProgramId,
  ProgramLogResult,
} from "@t3tools/contracts/programs";
import { textDirection } from "@t3tools/shared/textDirection";
import { Link } from "@tanstack/react-router";
import { T, useGT, useLocale } from "gt-react";
import { memo, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { buildThreadRouteParams } from "../../threadRoutes";

export type Log = ProgramLogResult["entries"] | "starting" | "failed";
/** The entries of one program, read again for as long as they are on the page. */
export type LogReader = (program: ProgramId, show: (log: Log) => ReactNode) => ReactNode;

export function KeepForm({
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
        <Checkbox checked={auto} onCheckedChange={setAuto} />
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

export function threadLink(
  environmentId: EnvironmentId,
  threads: ReadonlyMap<ThreadId, string>,
  id: ThreadId,
  remote?: ProgramRequest["remote"],
) {
  if (remote)
    return (
      <>
        <bdi>
          {Array.from(remote.label || remote.environmentId)
            .slice(0, 100)
            .join("")}
        </bdi>{" "}
        ·{" "}
        <bdi>
          {Array.from(remote.title.trim() || id)
            .slice(0, 100)
            .join("")}
        </bdi>
      </>
    );
  const title = threads.get(id) ?? id;
  return (
    <bdi dir={textDirection(title)}>
      <Link
        className="hover:underline"
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams({ environmentId, threadId: id })}
      >
        {title}
      </Link>
    </bdi>
  );
}
export function useProgramCopy() {
  const gt = useGT(),
    locale = useLocale();
  const date = (s: string) =>
    new Date(s).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  const unknown = gt`Unknown`;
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
  return { date, unknown, names, states, outcome, terms };
}
export type HistoryTarget = { id: ProgramId; name: string };
export const History = memo(function History({
  history,
  setHistory,
  renderLog,
  environmentId,
  threads,
}: {
  history: HistoryTarget;
  setHistory: (h: HistoryTarget | null) => void;
  renderLog: LogReader;
  environmentId: EnvironmentId;
  threads: ReadonlyMap<ThreadId, string>;
}) {
  const gt = useGT();
  const { date, states, terms, outcome } = useProgramCopy();
  const thread = (id: ThreadId) => threadLink(environmentId, threads, id);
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
  return (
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
                      : threadLink(
                          environmentId,
                          threads,
                          entry.actor.threadId,
                          entry.actor.remote,
                        )}
                </p>
                {describe(entry.action)}
              </li>
            ))}
          </ol>
        ),
      )}
    </div>
  );
});
