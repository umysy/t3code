import {
  type DesktopBridge,
  type DevDeskOpenResult,
  type DevDeskStatus,
  type DevDeskTarget,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { mSource as messages } from "gt-react";
import type { ComponentProps, ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { SidebarProjectScopeMenu } from "../components/sidebar/SidebarProjectScopeMenu";
import { SidebarProvider } from "../components/ui/sidebar";
import { ToastProvider } from "../components/ui/toast";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { DevDeskProjectButton } from "./DevDeskProjectButton";
import { devDeskMenuItems, openDevDesk, openDevDeskMenuItem } from "./openDevDesk";
import { refreshDevDeskStatus } from "./devDeskStatus";
import { SidebarSummaryView } from "./SidebarSummary";

const summary = {
  status: "empty",
  counts: { running: 0, failed: 0, waiting: 0 },
  covered: 1,
  total: 1,
  environments: [],
} as const;
const project = (environment: string, id = "0b2c") => ({
  environmentId: EnvironmentId.make(environment),
  id: ProjectId.make(id),
  title: "Alpha",
  workspaceRoot: `/work/${environment}`,
  environmentLabel: `Label ${environment}`,
});

const row = (...memberProjects: ReadonlyArray<ReturnType<typeof project>>) => ({
  displayName: "Alpha",
  memberProjects,
});

/** The selector shows the actions of the row that it highlights. */
const HighlightedRow = (props: ComponentProps<typeof DevDeskProjectButton>) => (
  <div data-highlighted="">
    <DevDeskProjectButton {...props} />
  </div>
);

type Menu = ReadonlyArray<{ readonly id: string; readonly label: string }>;

/** A desktop app with DevDesk support, until the test ends. */
function desktop(answer: () => Promise<DevDeskOpenResult> = async () => "accepted") {
  const bridge = {
    answer,
    status: "ready" as DevDeskStatus,
    opened: [] as Array<DevDeskTarget>,
    menus: [] as Array<Menu>,
    places: [] as Array<{ readonly position: { x: number; y: number }; readonly source: string }>,
    chosen: null as string | null,
    [Symbol.dispose]: () => void Reflect.deleteProperty(window, "desktopBridge"),
  };
  window.desktopBridge = {
    devdesk: {
      open: (target: DevDeskTarget) => {
        bridge.opened.push(target);
        return bridge.answer();
      },
      status: async () => bridge.status,
    },
    getClientPlatform: () => "win32",
    showContextMenu: async (items: Menu, position: { x: number; y: number }, source: string) => {
      bridge.menus.push(items);
      bridge.places.push({ position, source });
      return bridge.chosen;
    },
  } as unknown as DesktopBridge;
  return bridge;
}

const app = (children: ReactNode) => (
  <ToastProvider timeout={0}>
    {children}
    <Link to="/$environmentId/$threadId" params={{ environmentId: "laptop", threadId: "a" }}>
      Thread
    </Link>
  </ToastProvider>
);

describe("opening DevDesk from T3", () => {
  it("opens the overview from the activity popover and keeps the page", async () => {
    using bridge = desktop();
    await using screen = await render(app(<SidebarSummaryView summary={summary} />), {
      router: "/laptop/draft",
    });
    await userEvent.click(screen.getByRole("button", { name: /No threads yet/ }));
    await userEvent.click(page.getByRole("button", { name: "Open the factory" }));
    expect(bridge.opened).toEqual([{ kind: "overview" }]);
    await expect.element(page.getByText("Activity", { exact: true })).not.toBeInTheDocument();
    expect(screen.router?.state.location.pathname).toBe("/laptop/draft");
  });

  it("opens the project of one environment by its identifiers", async () => {
    using bridge = desktop();
    const onOpen = vi.fn();
    await using screen = await render(
      app(<HighlightedRow project={row(project("server"))} onOpen={onOpen} />),
    );
    await userEvent.click(screen.getByTitle("Go to the workshop of Alpha"));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(bridge.menus).toEqual([]);
    expect(bridge.opened).toEqual([
      { kind: "project", environmentId: "server", projectId: "0b2c" },
    ]);
  });

  it("asks which checkout when a row stands for several", async () => {
    using bridge = desktop();
    bridge.chosen = "devdesk:1";
    await using screen = await render(
      app(
        <HighlightedRow
          project={row(project("laptop"), project("server", "9f"))}
          onOpen={() => {}}
        />,
      ),
    );
    await userEvent.click(screen.getByTitle("Go to the workshop of Alpha"));
    await expect
      .poll(() => bridge.opened)
      .toEqual([{ kind: "project", environmentId: "server", projectId: "9f" }]);
    expect(bridge.menus[0]?.map(({ label }) => label)).toEqual([
      "Label laptop · /work/laptop",
      "Label server · /work/server",
    ]);
  });

  it("is within reach of keyboard and screen reader in the project selector", async () => {
    using bridge = desktop();
    bridge.chosen = "devdesk:1";
    const group = (name: string, ...members: ReadonlyArray<ReturnType<typeof project>>) =>
      ({
        ...members[0]!,
        projectKey: name,
        displayName: name,
        memberProjects: members,
        pinned: false,
      }) as unknown as SidebarProjectSnapshot;
    const choose = vi.fn();
    await using screen = await render(
      app(
        <SidebarProvider>
          <SidebarProjectScopeMenu
            environments={[]}
            excludedEnvironmentIds={new Set()}
            onChangeEnvironmentFilter={() => {}}
            scopeGroups={[
              group("Alpha", project("laptop")),
              group("Beta", project("laptop", "b1"), project("server", "b2")),
            ]}
            scopedProjectGroups={[]}
            projectScopeKeys={[]}
            showProjectEnvironments={false}
            primaryEnvironmentId={null}
            environmentMachineById={new Map()}
            keybindings={[]}
            onSetProjectScopeKeys={choose}
            onToggleProjectScopeKey={choose}
            onOpenProjectSettings={choose}
            onOpenAddProject={choose}
          />
        </SidebarProvider>,
      ),
    );
    const selector = screen.getByLabelText("Projects", { exact: true });
    const search = page.getByRole("combobox", { name: "Search projects" });
    const openAt = async (name: string) => {
      await userEvent.click(selector);
      await expect.element(search).toHaveFocus();
      await userEvent.keyboard(name);
      await expect
        .element(page.getByRole("option", { name: new RegExp(`^${name}`) }))
        .toHaveAttribute("data-highlighted");
      await userEvent.keyboard("{Tab}");
      const entry = page.getByRole("button", { name: `Go to the workshop of ${name}` });
      await expect.element(entry).toHaveFocus();
      await expect.element(entry).toBeVisible();
    };
    await openAt("Alpha");
    await userEvent.keyboard("{Enter}");
    await expect
      .poll(() => bridge.opened)
      .toEqual([{ kind: "project", environmentId: "laptop", projectId: "0b2c" }]);
    await expect.element(search).not.toBeInTheDocument();
    // A row that stands for two checkouts asks, at the button and not in the corner of the window.
    await openAt("Beta");
    await userEvent.keyboard(" ");
    await expect
      .poll(() => bridge.opened.at(-1))
      .toEqual({ kind: "project", environmentId: "server", projectId: "b2" });
    expect(bridge.places).toEqual([
      { position: { x: expect.any(Number), y: expect.any(Number) }, source: "keyboard" },
    ]);
    expect(bridge.places[0]!.position.x).toBeGreaterThan(0);
    expect(choose).not.toHaveBeenCalled();
  });

  it("adds its own items to a project menu and ignores the others", async () => {
    using bridge = desktop();
    const projects = [project("laptop"), project("server", "9f")];
    expect(devDeskMenuItems([projects[0]!], messages)).toEqual([
      { id: "devdesk:0", label: "Go to the workshop" },
    ]);
    expect(devDeskMenuItems(projects, messages)[0]?.children).toHaveLength(2);
    expect(openDevDeskMenuItem(projects, "copy-path")).toBe(false);
    expect(openDevDeskMenuItem(projects, null)).toBe(false);
    expect(bridge.opened).toEqual([]);
    expect(openDevDeskMenuItem(projects, "devdesk:1")).toBe(true);
    expect(bridge.opened).toEqual([{ kind: "project", environmentId: "server", projectId: "9f" }]);
  });

  it.each([
    ["not-installed", "DevDesk is not installed"],
    ["incompatible", "DevDesk and T3 Code do not match"],
    ["unavailable", "DevDesk did not open"],
    ["a broken bridge", "DevDesk did not open"],
  ])("says why after %s, offers the project details, and T3 goes on", async (result, title) => {
    using _bridge = desktop(async () => {
      if (result === "a broken bridge") throw new Error("no handler");
      return result as DevDeskOpenResult;
    });
    const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await using screen = await render(app(null));
    await openDevDesk(project("server"));
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Copy project details" }));
    expect(copied).toHaveBeenCalledWith(
      "Alpha\nLabel server\nenvironmentId: server\nprojectId: 0b2c",
    );
    copied.mockRestore();
    await userEvent.click(screen.getByRole("link", { name: "Thread" }));
    expect(screen.router?.state.location.pathname).toBe("/laptop/a");
  });

  it("opens the overview, and says so, for a project DevDesk cannot be pointed at", async () => {
    using bridge = desktop();
    await using _screen = await render(app(null));
    await openDevDesk(project("server", "a b"));
    expect(bridge.opened).toEqual([{ kind: "overview" }]);
    await expect.element(page.getByText("The factory opened")).toBeVisible();
  });

  it("disables every entry, and says why, until DevDesk matches again", async () => {
    using bridge = desktop();
    bridge.status = "incompatible";
    const onOpen = vi.fn();
    await using screen = await render(
      app(
        <>
          <SidebarSummaryView summary={summary} />
          <HighlightedRow project={row(project("server"))} onOpen={onOpen} />
        </>,
      ),
    );
    const entry = screen.getByTitle(/^DevDesk and T3 Code do not match/);
    await expect.element(entry).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(entry, { force: true });
    expect(onOpen).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /No threads yet/ }));
    await expect.element(page.getByRole("button", { name: "Open the factory" })).toBeDisabled();
    await expect
      .element(page.getByText(/^DevDesk and T3 Code do not match. Update both apps/))
      .toBeVisible();
    const items = [project("laptop"), project("server")];
    for (const projects of [items, items.slice(1)]) {
      expect(devDeskMenuItems(projects, messages)).toEqual([
        {
          id: "devdesk:0",
          label: "Go to the workshop · DevDesk and T3 Code do not match",
          disabled: true,
        },
      ]);
    }
    expect(bridge.opened).toEqual([]);

    // The user comes back from installing a version that matches.
    bridge.status = "ready";
    window.dispatchEvent(new Event("focus"));
    await userEvent.click(page.getByRole("button", { name: "Open the factory" }));
    expect(bridge.opened).toEqual([{ kind: "overview" }]);
    await userEvent.click(screen.getByTitle("Go to the workshop of Alpha"));
    expect(bridge.opened).toHaveLength(2);
  });

  it("keeps the entry for a DevDesk that is missing, because a click explains it", async () => {
    using bridge = desktop();
    bridge.status = "not-installed";
    await refreshDevDeskStatus();
    expect(devDeskMenuItems([project("server")], messages)).toEqual([
      { id: "devdesk:0", label: "Go to the workshop" },
    ]);
  });

  it("reports only the last of several clicks", async () => {
    using bridge = desktop();
    await using _screen = await render(app(null));
    let fail = (_: DevDeskOpenResult) => {};
    bridge.answer = () => new Promise((resolve) => (fail = resolve));
    const slow = openDevDesk(project("laptop"));
    bridge.answer = async () => "accepted";
    await openDevDesk(project("server"));
    fail("not-installed");
    await slow;
    await expect
      .element(page.getByText("DevDesk is not installed", { exact: true }))
      .not.toBeInTheDocument();
  });

  it("offers nothing in a browser", async () => {
    await using screen = await render(
      app(
        <>
          <SidebarSummaryView summary={summary} />
          <HighlightedRow project={row(project("server"))} onOpen={() => {}} />
        </>,
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: /No threads yet/ }));
    await expect.element(page.getByText("Activity", { exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "Open the factory" }).elements()).toEqual([]);
    expect(screen.getByTitle("Go to the workshop of Alpha").elements()).toEqual([]);
    expect(devDeskMenuItems([project("server")], messages)).toEqual([]);
  });
});
