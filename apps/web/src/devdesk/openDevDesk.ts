import type {
  ContextMenuItem,
  DevDeskOpenResult,
  DevDeskTarget,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import type { MessageResolver } from "../i18n/messages";
import { isDevDeskIncompatible, refreshDevDeskStatus } from "./devDeskStatus";

/** One checkout of a project. The name is only for people: DevDesk finds it by the identifiers. */
export interface DevDeskProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly environmentLabel?: string | null;
}

/** False in a browser, outside Windows and in a desktop app from before DevDesk. */
export const canOpenDevDesk = () => window.desktopBridge?.devdesk !== undefined;

let lastRequest = 0;

/** Opens the overview, or one project. Failures become a toast and never throw. */
export async function openDevDesk(project?: DevDeskProject): Promise<void> {
  const host = window.desktopBridge?.devdesk;
  if (host === undefined) return;
  const target: DevDeskTarget =
    project !== undefined && canLocate(project)
      ? { kind: "project", environmentId: project.environmentId, projectId: project.id }
      : { kind: "overview" };
  const request = ++lastRequest;
  const result = await host.open(target).catch((): DevDeskOpenResult => "unavailable");
  // A later click has replaced this one, and its own answer is the one that counts.
  if (request !== lastRequest) return;
  if (result === "incompatible") void refreshDevDeskStatus();
  if (result === "accepted" && (project === undefined || target.kind === "project")) return;
  const m = await getMessages();
  if (result !== "accepted") {
    toastManager.add(
      stackedThreadToast({ type: "error", ...failure(result, m), ...copy(project, m) }),
    );
  } else {
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: m(msg("The factory opened")),
        description: m(
          msg("It cannot go to the workshop of this project directly. Look for it there."),
        ),
        ...copy(project, m),
      }),
    );
  }
}

// What the launch request of DevDesk accepts.
const canLocate = (project: DevDeskProject) =>
  /^[A-Za-z0-9_-]{1,64}$/.test(project.environmentId) && /^[A-Za-z0-9._-]{1,128}$/.test(project.id);

/** Why an entry is disabled: DevDesk and this app were updated apart from each other. */
export const incompatibleHint = (m: MessageResolver) => failure("incompatible", m);

function failure(result: Exclude<DevDeskOpenResult, "accepted">, m: MessageResolver) {
  switch (result) {
    case "not-installed":
      return {
        title: m(msg("DevDesk is not installed")),
        description: m(msg("Install DevDesk on this computer and try again.")),
      };
    case "incompatible":
      return {
        title: m(msg("DevDesk and T3 Code do not match")),
        description: m(msg("Update both apps and try again.")),
      };
    case "unavailable":
      return {
        title: m(msg("DevDesk did not open")),
        description: m(msg("It closed or did not answer in time. Try again.")),
      };
  }
}

function copy(project: DevDeskProject | undefined, m: MessageResolver) {
  if (project === undefined) return {};
  const details = `${project.title}\n${project.environmentLabel ?? project.environmentId}\nenvironmentId: ${project.environmentId}\nprojectId: ${project.id}`;
  return {
    actionProps: {
      children: m(msg("Copy project details")),
      onClick: () =>
        void writeTextToClipboard(details).catch(() =>
          toastManager.add(
            // Selectable text is the way out when the clipboard refuses.
            stackedThreadToast({
              type: "error",
              title: m(msg("Could not copy")),
              description: details,
            }),
          ),
        ),
    },
  };
}

type DevDeskMenuId = `devdesk:${number}`;

/** The entry for a project menu: one item, or one for each place the project is checked out. */
export function devDeskMenuItems(
  projects: ReadonlyArray<DevDeskProject>,
  m: MessageResolver,
): Array<ContextMenuItem<DevDeskMenuId>> {
  if (!canOpenDevDesk() || projects.length === 0) return [];
  const label = m(msg("Go to the workshop"));
  // For the next menu; the sidebar keeps the answer fresh meanwhile.
  void refreshDevDeskStatus();
  if (isDevDeskIncompatible()) {
    return [{ id: "devdesk:0", label: `${label} · ${incompatibleHint(m).title}`, disabled: true }];
  }
  if (projects.length === 1) return [{ id: "devdesk:0", label }];
  return [
    {
      id: "devdesk:0",
      label,
      children: projects.map((project, index) => ({
        id: `devdesk:${index}` as const,
        label: `${project.environmentLabel ?? project.environmentId} · ${project.workspaceRoot}`,
      })),
    },
  ];
}

/** Opens the project behind a chosen menu item; false for an item that is not DevDesk's. */
export function openDevDeskMenuItem(
  projects: ReadonlyArray<DevDeskProject>,
  id: string | null,
): id is DevDeskMenuId {
  if (!id?.startsWith("devdesk:")) return false;
  const project = projects[Number(id.slice("devdesk:".length))];
  if (project !== undefined) void openDevDesk(project);
  return true;
}
