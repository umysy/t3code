import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  LoaderCircleIcon,
  MessageCircleQuestionIcon,
  PanelsTopLeftIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../components/ui/button";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../components/ui/popover";
import { useDevDeskIncompatible } from "./devDeskStatus";
import { canOpenDevDesk, incompatibleHint, openDevDesk } from "./openDevDesk";
import type {
  EnvironmentSummary,
  SidebarSummary as Summary,
  ThreadCounts,
} from "./SidebarSummary.logic";
import { sidebarSummaryAtom } from "./SidebarSummary.state";

type GT = ReturnType<typeof useGT>;

/** What the connected environments are doing, from the state the sidebar already has. */
export function SidebarSummary() {
  return <SidebarSummaryView summary={useAtomValue(sidebarSummaryAtom)} />;
}

export function SidebarSummaryView({ summary }: { readonly summary: Summary }) {
  const gt = useGT();
  const text = statusText(gt, summary);
  const status = text ?? countsText(gt, summary.counts);
  const coverage = coverageText(gt, summary);
  const partial = summary.covered < summary.total;
  return (
    <Popover>
      <div className="flex min-w-0 shrink-0" data-devdesk-summary={summary.status}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost-muted"
              size="compact"
              className="w-full min-w-0 justify-start"
              aria-label={coverage === null ? status : `${status}. ${coverage}`}
            />
          }
        >
          {text === null ? (
            <Counts counts={summary.counts} />
          ) : (
            <>
              {summary.status === "unavailable" ? <CircleHelpIcon /> : <ActivityIcon />}
              <span className="min-w-0 truncate">{text}</span>
            </>
          )}
          {partial && summary.covered > 0 ? (
            <span className="ml-auto flex shrink-0 items-center gap-1.5 tabular-nums">
              <CircleHelpIcon />
              {`${summary.covered}/${summary.total}`}
            </span>
          ) : null}
        </PopoverTrigger>
      </div>
      <PopoverPopup side="top" align="start" padding="compact" width="sm">
        <PopoverTitle>{gt`Activity`}</PopoverTitle>
        <p className="mt-1 text-2xs text-muted-foreground">{coverage ?? status}</p>
        {partial ? (
          <p className="mt-1 text-2xs text-muted-foreground">
            <T>Environments without live status are unknown and not counted.</T>
          </p>
        ) : null}
        {summary.environments.length > 0 ? (
          <ul className="mt-2 flex flex-col gap-1.5 border-t border-border/60 pt-2 text-xs">
            {summary.environments.map((environment) => (
              <li key={environment.environmentId} className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{environment.label}</span>
                <EnvironmentState environment={environment} />
              </li>
            ))}
          </ul>
        ) : null}
        {canOpenDevDesk() ? <OpenFactoryEntry /> : null}
      </PopoverPopup>
    </Popover>
  );
}

function OpenFactoryEntry() {
  const messages = useMessages();
  const incompatible = useDevDeskIncompatible();
  const hint = incompatible ? incompatibleHint(messages) : null;
  return (
    <>
      <PopoverClose
        render={<Button variant="outline" size="compact" className="mt-2 w-full" />}
        disabled={incompatible}
        onClick={() => void openDevDesk()}
      >
        <PanelsTopLeftIcon />
        <T>Open the factory</T>
      </PopoverClose>
      {hint === null ? null : (
        <p className="mt-1 text-2xs text-muted-foreground">
          {hint.title}. {hint.description}
        </p>
      )}
    </>
  );
}

/** A sentence for a summary without numbers to show, or null. */
function statusText(gt: GT, summary: Summary): string | null {
  switch (summary.status) {
    case "checking":
      return gt`Checking environments`;
    case "no-environments":
      return gt`No environments connected`;
    case "unavailable":
      return gt`Activity unknown`;
    case "empty":
      return gt`No threads yet`;
    case "ready":
      return isIdle(summary.counts) ? gt`Nothing active` : null;
  }
}

const isIdle = (counts: ThreadCounts) =>
  counts.running === 0 && counts.failed === 0 && counts.waiting === 0;

function countsText(gt: GT, counts: ThreadCounts): string {
  return gt`Running: ${{ running: counts.running }}, needs you: ${{ waiting: counts.waiting }}, failed: ${{ failed: counts.failed }}`;
}

function coverageText(gt: GT, summary: Summary): string | null {
  if (summary.total === 0) return null;
  return gt`Environments with live status: ${{ covered: summary.covered }} of ${{ total: summary.total }}`;
}

function Counts({ counts }: { readonly counts: ThreadCounts }) {
  return (
    <span className="flex shrink-0 items-center gap-2.5 tabular-nums">
      <Count count={counts.running} className="text-info-foreground">
        <LoaderCircleIcon className="size-3.5" />
      </Count>
      <Count count={counts.waiting} className="text-warning-foreground">
        <MessageCircleQuestionIcon className="size-3.5" />
      </Count>
      <Count count={counts.failed} className="text-error-foreground">
        <CircleAlertIcon className="size-3.5" />
      </Count>
    </span>
  );
}

function Count(props: {
  readonly count: number;
  readonly className: string;
  readonly children: ReactNode;
}) {
  if (props.count === 0) return null;
  return (
    <span className={`flex items-center gap-1.5 ${props.className}`}>
      {props.children}
      {props.count}
    </span>
  );
}

function EnvironmentState({ environment }: { readonly environment: EnvironmentSummary }) {
  const gt = useGT();
  const { counts } = environment;
  if (counts !== null && !isIdle(counts)) {
    return (
      <span role="img" aria-label={countsText(gt, counts)}>
        <Counts counts={counts} />
      </span>
    );
  }
  return (
    <span className="shrink-0 text-muted-foreground">{environmentStateText(gt, environment)}</span>
  );
}

function environmentStateText(gt: GT, environment: EnvironmentSummary): string {
  switch (environment.state) {
    case "live":
      return environment.empty ? gt`No threads yet` : gt`Nothing active`;
    case "checking":
      return gt`Connecting`;
    case "reconnecting":
      return gt`Reconnecting`;
    case "offline":
      return gt`Offline`;
    case "unavailable":
      return gt`Unavailable`;
  }
}
