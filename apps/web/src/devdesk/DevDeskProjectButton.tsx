import { useGT, useMessages } from "gt-react";
import { PanelsTopLeftIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { Button } from "../components/ui/button";
import { contextMenuSourceOf } from "../contextMenuSource";
import { readLocalApi } from "../localApi";
import { useDevDeskIncompatible } from "./devDeskStatus";
import {
  canOpenDevDesk,
  devDeskMenuItems,
  incompatibleHint,
  openDevDesk,
  openDevDeskMenuItem,
  type DevDeskProject,
} from "./openDevDesk";

/**
 * Opens the workshop of a project row, and asks which checkout when the row stands for several.
 * Unlike the actions beside it, which have a key of their own, Tab leads here from the search field.
 */
export function DevDeskProjectButton(props: {
  /** Null for a row that stands for no project. */
  readonly project: {
    readonly displayName: string;
    readonly memberProjects: ReadonlyArray<DevDeskProject>;
  } | null;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const incompatible = useDevDeskIncompatible();
  if (props.project === null || !canOpenDevDesk()) return null;
  const { displayName: name, memberProjects: projects } = props.project;
  const hint = incompatible ? incompatibleHint(messages) : null;
  const open = (event: MouseEvent<HTMLElement>) => {
    // The row behind the button must not take the click.
    event.preventDefault();
    event.stopPropagation();
    if (incompatible) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const source = contextMenuSourceOf(event);
    const position =
      source === "keyboard"
        ? { x: bounds.left, y: bounds.bottom }
        : { x: event.clientX, y: event.clientY };
    props.onOpen();
    if (projects.length <= 1) {
      if (projects[0] !== undefined) void openDevDesk(projects[0]);
      return;
    }
    const items = devDeskMenuItems(projects, messages)[0]?.children ?? [];
    void readLocalApi()
      ?.contextMenu.show(items, position, source)
      .then((id) => openDevDeskMenuItem(projects, id))
      .catch(() => undefined);
  };
  const label =
    hint === null
      ? gt`Go to the workshop of ${{ project: name }}`
      : `${hint.title}. ${hint.description}`;
  return (
    // Shown like the settings action beside it, and next to it at the end of the row.
    <span className="ml-auto flex shrink-0 pointer-fine:invisible pointer-fine:focus-within:visible pointer-fine:in-data-highlighted:visible [&+*]:ml-0!">
      <Button
        size="icon-xs"
        variant="ghost-muted"
        // Not `disabled`, which would also hide the reason.
        aria-disabled={incompatible}
        aria-label={label}
        title={label}
        onPointerDown={(event) => event.stopPropagation()}
        // The popup would hand the focus back to its search field.
        onFocus={(event) => event.stopPropagation()}
        // The list would take Enter and Space for its highlighted row.
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
        onClick={open}
      >
        <PanelsTopLeftIcon className="size-3.5" />
      </Button>
    </span>
  );
}
