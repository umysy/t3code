import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  commandFixture,
  logFixture,
  snapshotFixture,
} from "@t3tools/contracts/fork/programFixtures";
import type { ProgramLogResult, ProgramSnapshot } from "@t3tools/contracts/programs";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { SidebarProvider } from "../../components/ui/sidebar";
import { fakeTimers, render } from "../../../test/render";
import { FactoryView, watchDay } from "./FactoryPage";
import { serverEnvironment } from "../../state/server";
import { Computers, LivePrograms, Programs, waitingRequests, type Actions } from "./Programs";
import type { Worker } from "@t3tools/client-runtime/state/factory";
import { useWhileShown } from "./visibility";

const environmentId = EnvironmentId.make("local");
const names = ["Atlas", "Paper Trail", "Field Notes", "Studio", "Orbit", "Northwind"];
const groups = Array.from({ length: 30 }, (_, i) => ({
  projectKey: String(i),
  displayName: names[i] ?? "Workspace " + i,
  memberProjectRefs: [
    { environmentId, projectId: ProjectId.make(i ? "project-" + i : "factory-project") },
  ],
}));
const workers: Worker[] = Array.from({ length: 100 }, (_, i) => ({
  environmentId,
  id: ThreadId.make("thread-" + i),
  key: String(i),
  parent: i === 1 ? "0" : null,
  projectId: groups[Math.floor((i * 30) / 100)]!.memberProjectRefs[0]!.projectId,
  title: [
    "Review layout",
    "Check tests",
    "Build preview",
    "Sync changes",
    "Fix search",
    "Audit logs",
    "Ship update",
    "Read docs",
    "Export files",
    "Run checks",
  ][i % 10]!,
  pose: (["ask", "work", "work", "done", "bad", "work", "sleep", "work", "done", "work"] as const)[
    i % 10
  ]!,
  progress: i % 10 === 2 ? "3/5" : null,
}));
const keep = {
  purpose: "Preview",
  until: "2026-12-28T15:00:00.000Z",
  by: "agent",
  afterwards: "close",
} as const;
const actions = {
  keep: vi.fn<Actions["keep"]>().mockResolvedValue({ ...keep, by: "user" }),
  close: vi.fn<Actions["close"]>().mockResolvedValue({ kind: "closed" }),
  decide: vi.fn<Actions["decide"]>().mockResolvedValue({ kind: "declined" }),
  investigate: vi
    .fn<Actions["investigate"]>()
    .mockResolvedValue({ threadId: ThreadId.make("analysis") }),
};
const calm: ProgramSnapshot = { ...snapshotFixture, requests: [] };
const renderLog: Parameters<typeof Programs>[0]["renderLog"] = (_, show) =>
  show(logFixture.entries);
const projects = new Map(
  groups.map((group) => [group.memberProjectRefs[0]!.projectId, group.displayName]),
);
const threads = new Map([
  [ThreadId.make("builder"), "Build preview"],
  [ThreadId.make("reviewer"), "Review layout"],
]);
function panel(snapshot: ProgramSnapshot | "offline" = snapshotFixture) {
  return <Programs {...{ snapshot, actions, renderLog, environmentId, projects, threads }} />;
}
function view(count: number) {
  return (
    <SidebarProvider>
      <FactoryView
        groups={groups}
        workers={workers.slice(0, count)}
        machines={new Map([[environmentId, "Local"]])}
      >
        {panel({
          ...snapshotFixture,
          sampledAt: "2026-12-28T15:00:00.000Z",
          programs: [
            commandFixture,
            ...["vite.exe", "python.exe", "codex.exe", "node.exe", "conhost.exe"].map(
              (name, i) => ({
                ...(i < 2 ? commandFixture : snapshotFixture.programs[1]!),
                state: i < 2 ? ("in-use" as const) : ("protected" as const),
                id: { ...commandFixture.id, pid: 4220 + i },
                names: [name],
                memoryBytes: [368, 146, 980, 182, 12][i]! * 1048576,
                listening: i === 0,
              }),
            ),
          ],
          projects: groups.slice(0, 5).map((g, i) => ({
            projectId: g.memberProjectRefs[0]!.projectId,
            partial: false,
            memoryBytes: 2 ** 27 * (5 - i),
            cpuPercent: [13, 8.2, 4.7, 2, 0][i]!,
            disk: {
              bytes: 2 ** 30 * (i + 1),
              measuredAt: snapshotFixture.sampledAt,
              partial: i === 2,
            },
          })),
        })}
      </FactoryView>
    </SidebarProvider>
  );
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
it("opens a worker by pointer and another by keyboard", async () => {
  await using screen = await render(view(4));
  expect(
    page
      .getByText("Review layout", { exact: true })
      .elements()
      .some((el) => el.getAttribute("dir") === "ltr"),
  ).toBe(true);
  await page.getByRole("button", { name: /Review layout/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/thread-0"));
  const worker = page.getByRole("button", { name: /Build preview.*3\/5/ });
  (worker.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/thread-2"));
});
it("shows only the chosen state, groups by state and keeps both after the page is left", async () => {
  const rooms = () =>
    page
      .getByRole("heading", { level: 4 })
      .elements()
      .map((h) => h.textContent);
  const cards = () => page.getByRole("button", { name: /Atlas|Paper Trail/ }).elements();
  localStorage.removeItem("t3code:factory:view");
  try {
    await using screen = await render(view(7));
    expect(rooms()).toEqual(["Atlas", "Paper Trail"]);
    expect(button("Computer").elements()).toHaveLength(0);
    await button("Status").click();
    expect(rooms()).toEqual(["Needs you", "Failed", "Working", "Finished", "Idle"]);
    expect(cards()).toHaveLength(7);
    await button("Working 3").click();
    expect(rooms()).toEqual(["Working"]);
    expect(cards()).toHaveLength(3);
    await screen.rerender(<div />);
    await screen.rerender(view(7));
    expect(rooms()).toEqual(["Working"]);
    await screen.rerender(view(1));
    await expect.element(page.getByText("Nobody here right now.")).toBeVisible();
  } finally {
    localStorage.removeItem("t3code:factory:view");
  }
});
it("shows a bounded remote name as plain text in requests and history despite a local thread match", async () => {
  const remote = {
    link: "laptop",
    environmentId: EnvironmentId.make("peer"),
    label: "Laptop",
    title: "<em>remote</em>" + "x".repeat(100),
  };
  const request = { ...snapshotFixture.requests[0]!, remote };
  const entry = {
    ...logFixture.entries[0]!,
    actor: { kind: "agent" as const, threadId: request.requestedBy, remote },
  };
  await using _screen = await render(
    <Programs
      {...{ actions, environmentId, projects, threads }}
      snapshot={{ ...snapshotFixture, requests: [request] }}
      renderLog={(_, show) => show([entry])}
    />,
  );
  await button("View history").click();
  const titles = page.getByText(remote.title.slice(0, 100), { exact: true }).elements();
  expect(titles).toHaveLength(2);
  expect(page.getByText("Laptop", { exact: true }).elements()).toHaveLength(2);
  for (const title of titles) expect(title.closest("a")).toBeNull();
});
it("keeps, closes, investigates, decides and accepts the exact proposal", async () => {
  await using screen = await render(panel());
  expect(button("Close").elements()).toHaveLength(0);
  for (const approve of [true, false]) {
    await button(approve ? "Approve" : "Decline").click();
    expect(actions.decide).toHaveBeenCalledWith({ request: "request", approve });
  }
  await screen.rerender(panel(calm));
  await button("Keep").click();
  await page.getByRole("textbox").fill("Preview");
  await page.getByRole("spinbutton").fill("25");
  expect(page.getByRole("checkbox").element().getAttribute("data-slot")).toBe("checkbox");
  await page.getByRole("checkbox").click();
  await button("Save").click();
  expect(actions.keep).toHaveBeenCalledWith({
    program: commandFixture.id,
    purpose: "Preview",
    minutes: 25,
    afterwards: "close",
  });
  await button("Close").click();
  await button("Close now").click();
  expect(actions.close).toHaveBeenLastCalledWith({ program: commandFixture.id, confirmed: true });
  expect(page.getByRole("status").element().textContent).toMatch(/Program closed/);
  await button("Ask AI to investigate").click();
  expect(actions.investigate).toHaveBeenCalledWith({ program: commandFixture.id });
  await button("View history").click();
  await expect.element(page.getByText(/First seen/)).toBeVisible();
  await screen.rerender(panel({ ...calm, programs: [{ ...commandFixture, state: "kept", keep }] }));
  await button("Agree to close later").click();
  expect(actions.keep).toHaveBeenLastCalledWith({
    program: commandFixture.id,
    purpose: keep.purpose,
    agreeUntil: keep.until,
  });
  actions.close
    .mockResolvedValueOnce({ kind: "incomplete", left: 2 })
    .mockResolvedValueOnce({ kind: "refused", why: "in-use" });
  await button("Close").click();
  await button("Close now").click();
  expect(page.getByRole("status").element().textContent).toMatch(/still running.*2/);
  await button("Close").click();
  await button("Close now").click();
  expect(page.getByRole("status").element().textContent).toMatch(/Still in use/);
});
it("puts a program somebody asks to close first, once, even while its thread works", async () => {
  const busy = { ...commandFixture, state: "in-use" as const };
  const left = { ...commandFixture, id: { ...commandFixture.id, pid: 4999 }, names: ["left.exe"] };
  await using screen = await render(
    panel({
      ...snapshotFixture,
      programs: [left, busy],
      requests: [
        snapshotFixture.requests[0]!,
        { ...snapshotFixture.requests[0]!, id: "second", reason: "Port is taken" },
      ],
    }),
  );
  const text = screen.container.textContent ?? "";
  expect(text.indexOf("Port is taken")).toBeLessThan(text.indexOf("left.exe"));
  expect(button("Approve").elements()).toHaveLength(2);
  expect(button("View history").elements()).toHaveLength(2);
  expect(page.getByRole("button", { name: /In use/ }).elements()).toHaveLength(0);
});
it("counts what waits on every computer that can be read", async () => {
  const live = vi
    .spyOn(serverEnvironment, "programsLive")
    .mockImplementation(({ environmentId: id }) =>
      Atom.make(
        id === "Broken"
          ? AsyncResult.failure<ProgramSnapshot>(Cause.die(new Error("lost")))
          : AsyncResult.success(id === "Calm" ? calm : snapshotFixture),
      ),
    );
  const ids = ["One", "Two", "Calm", "Broken"].map((id) => EnvironmentId.make(id));
  const Count = () => <output>{useAtomValue(waitingRequests(ids))}</output>;
  try {
    await using screen = await render(<Count />);
    expect(screen.container.querySelector("output")?.textContent).toBe("2");
  } finally {
    live.mockRestore();
  }
});
it("withdraws actions and open confirmations when operate permission is lost", async () => {
  const other = { ...commandFixture, id: { ...commandFixture.id, pid: 4999 } };
  const snapshot = { ...snapshotFixture, programs: [{ ...commandFixture, keep }, other] };
  const allowed = Atom.make(true);
  function Session() {
    const setAllowed = useAtomSet(allowed);
    return (
      <>
        <button onClick={() => setAllowed(false)}>Revoke</button>
        <LivePrograms {...{ environmentId, threads, projects }} />
      </>
    );
  }
  const permissions = [
    serverEnvironment.programsKeep,
    serverEnvironment.programsClose,
    serverEnvironment.programsInvestigate,
    serverEnvironment.programsDecide,
  ].map((command) => vi.spyOn(command, "permissionAtom").mockReturnValue(allowed));
  const live = vi
    .spyOn(serverEnvironment, "programsLive")
    .mockReturnValue(Atom.make(AsyncResult.success(snapshot)));
  try {
    await using screen = await render(<Session />);
    await button("Close").click();
    await expect.element(button("Close now")).toBeVisible();
    await screen.getByRole("button", { name: "Revoke" }).click();
    for (const label of [
      "Close now",
      "Close",
      "Keep",
      "Agree to close later",
      "Ask AI to investigate",
      "Approve",
      "Decline",
    ])
      expect(button(label).elements()).toHaveLength(0);
    await expect.element(button("View history").first()).toBeVisible();
  } finally {
    live.mockRestore();
    for (const permission of permissions) permission.mockRestore();
  }
});
it("shows the answer of an investigation without another click", async () => {
  const entry = logFixture.entries[0]!;
  const started = {
    ...entry,
    seq: 900,
    action: { kind: "investigation", threadId: ThreadId.make("analysis") },
  } as const;
  const explained = {
    ...entry,
    seq: 901,
    action: { kind: "explained", cause: "Nobody closed the preview.", fix: "Close it now." },
  } as const;
  const at = (entries: ProgramLogResult["entries"]) => (
    <Programs
      {...{ environmentId, projects, threads, actions }}
      renderLog={(_, show) => show(entries)}
      snapshot={{ ...snapshotFixture, programs: [commandFixture], requests: [] }}
    />
  );
  await using screen = await render(at([started]));
  await button("Ask AI to investigate").click();
  await expect.element(page.getByText(/Investigation started/)).toBeVisible();
  await screen.rerender(at([explained, started]));
  await expect.element(page.getByText("Nobody closed the preview.")).toBeVisible();
  await button("Hide history").click();
  await expect.element(page.getByText("Nobody closed the preview.")).not.toBeInTheDocument();
});
it("shows zero, unknown and partial sizes, and unfolds projects without programs", async () => {
  const projectId = groups[0]!.memberProjectRefs[0]!.projectId;
  await using screen = await render(
    panel({
      ...snapshotFixture,
      projects: [
        {
          projectId,
          partial: false,
          cpuPercent: null,
          memoryBytes: 0,
          disk: { bytes: 1024, partial: true, measuredAt: snapshotFixture.sampledAt },
        },
      ],
    }),
  );
  const table = screen.getByRole("table");
  expect(table.element().textContent).toContain("Unknown");
  expect(table.element().textContent).toContain("0 B");
  expect(table.element().textContent).toContain("At least 1 KiB");
  expect(table.element().textContent).not.toContain("Paper Trail");
  await screen.getByRole("button", { name: /Projects without programs/ }).click();
  expect(table.element().textContent).toContain("Paper Trail");
  await screen.getByRole("button", { name: /Projects without programs/ }).click();
  await screen.rerender(
    panel({
      ...snapshotFixture,
      unreadSessions: 1,
      projects: [
        { projectId, partial: true, cpuPercent: 0, memoryBytes: 1024, disk: null },
        {
          projectId: groups[2]!.memberProjectRefs[0]!.projectId,
          partial: false,
          cpuPercent: 2,
          memoryBytes: 2048,
          disk: null,
        },
      ],
    }),
  );
  const rows = table.element().querySelectorAll("tbody tr");
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).toBe("Field Notes2%2 KiBUnknown");
  expect(rows[1]?.textContent).toBe("AtlasAt least 0%At least 1 KiBUnknown");
});
it("distinguishes missing coverage, empty snapshots and read-only programs", async () => {
  await using screen = await render(panel("offline"));
  await expect.element(page.getByText(/is offline/)).toBeVisible();
  for (const [coverage, text] of [
    ["starting", "Checking computer usage"],
    ["failed", "Could not read"],
    ["unsupported", "cannot report"],
    ["ready", "No programs running"],
  ] as const) {
    await screen.rerender(panel({ ...snapshotFixture, coverage, programs: [], requests: [] }));
    await expect.element(page.getByText(new RegExp(text))).toBeVisible();
  }
  await screen.rerender(
    panel({
      ...calm,
      programs: [{ ...commandFixture, state: "unknown" }, snapshotFixture.programs[1]!],
    }),
  );
  await expect.element(button("Close")).toBeVisible();
  await expect.element(button("Keep")).toBeVisible();
  await expect.element(page.getByText(/Thread activity unknown/)).toBeVisible();
});
const crowded: ProgramSnapshot = {
  ...calm,
  sampledAt: "2026-12-28T15:00:00.000Z",
  programs: [
    commandFixture,
    {
      ...commandFixture,
      state: "in-use",
      names: ["vite.exe"],
      id: { ...commandFixture.id, pid: 4203 },
    },
    ...Array.from({ length: 60 }, (_, i) => ({
      ...snapshotFixture.programs[1]!,
      names: [i === 59 ? "codex.exe" : "helper-" + i + ".exe"],
      id: { ...commandFixture.id, pid: 5000 + i },
      memoryBytes: (i + 1) * 1048576,
    })),
  ],
};
it("folds 60 protected programs by total memory, sorts details and holds the disclosure across samples", async () => {
  await using screen = await render(panel(crowded));
  const group = page.getByRole("button", { name: /Needed by agents/ });
  expect(group.element().textContent).toContain("60");
  expect(group.element().textContent).toContain("1.8 GiB");
  expect(screen.container.textContent).not.toContain("helper-0.exe");
  await group.click();
  // Fresh wire objects with the same visible values should not format the timestamp again.
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  try {
    await screen.rerender(
      panel({ ...structuredClone(crowded), sampledAt: "2026-12-28T15:00:03.000Z" }),
    );
    expect(format).not.toHaveBeenCalled();
    await screen.rerender(panel({ ...crowded, sampledAt: "2026-12-28T16:00:03.000Z" }));
    expect(screen.container.textContent).toContain("Left open for 4h");
  } finally {
    format.mockRestore();
  }
  const body = screen.container.textContent ?? "";
  expect(body).toContain("helper-0.exe");
  expect(body.indexOf("codex.exe")).toBeLessThan(body.indexOf("helper-58.exe"));
  await page.getByRole("button", { name: /codex.exe/ }).click();
  expect(screen.getByRole("button", { name: "Close", exact: true }).elements()).toHaveLength(1);
});
it("opens the existing dialog on a server challenge and only confirms after Close now", async () => {
  actions.close.mockClear().mockResolvedValueOnce({ kind: "confirm", program: commandFixture });
  await using screen = await render(
    panel({
      ...snapshotFixture,
      requests: [],
      programs: [{ ...commandFixture, state: "left-open", listening: false, keep: null }],
    }),
  );
  await button("Close").click();
  expect(actions.close).toHaveBeenCalledWith({ program: commandFixture.id, confirmed: false });
  await button("Cancel").click();
  expect(actions.close).toHaveBeenCalledTimes(1);
  const busy = { ...commandFixture, state: "in-use" } as const;
  actions.close.mockResolvedValueOnce({ kind: "confirm", program: busy });
  await button("Close").click();
  await screen.rerender(panel({ ...snapshotFixture, requests: [], programs: [busy] }));
  expect(button("Close now").elements()).toHaveLength(1);
  await button("Close now").click();
  expect(actions.close).toHaveBeenLastCalledWith({ program: commandFixture.id, confirmed: true });
  await expect.element(page.getByText(/Program closed/)).toBeVisible();
});
it("asks once for an in-use command, lets users cancel, and directly closes an unkept non-listener", async () => {
  actions.close.mockClear();
  await using screen = await render(
    panel({
      ...snapshotFixture,
      requests: [],
      programs: [{ ...commandFixture, state: "in-use", listening: false }],
    }),
  );
  await page.getByRole("button", { name: /In use/ }).click();
  await page.getByRole("button", { name: /node.exe/ }).click();
  await button("Close").click();
  expect(actions.close).not.toHaveBeenCalled();
  await button("Cancel").click();
  await screen.rerender(
    panel({
      ...snapshotFixture,
      requests: [],
      programs: [{ ...commandFixture, state: "unknown", listening: null }],
    }),
  );
  await button("Close").click();
  expect(actions.close).toHaveBeenCalledTimes(1);
});
it("animates only the visible workers with two CSS frames", async () => {
  await using screen = await render(view(100));
  await vi.waitFor(() =>
    expect(screen.container.querySelectorAll("[data-onscreen]").length).toBeGreaterThan(0),
  );
  const animated = screen.container
    .getAnimations({ subtree: true })
    .filter((a) => a instanceof CSSAnimation && a.animationName === "factory-type");
  expect(animated.length).toBeGreaterThan(0);
  expect(animated.length).toBeLessThan(60);
  expect(animated.every((a) => a.playState === "paused")).toBe(true);
  const first = animated[0]!;
  const start = first.currentTime;
  await vi.waitFor(() => expect(first.currentTime).not.toBe(start), { timeout: 3000 });
});
// oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- The benchmark measures paint itself, after a committed frame.
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
it("paints 30 offices and 100 workers within a second in a warm view", async () => {
  await using screen = await render(view(0));
  const start = performance.mark("Factory start");
  await screen.rerender(view(100));
  await frame();
  await frame();
  const elapsed = performance.measure("Factory warm paint", start.name).duration;
  expect(screen.container.querySelectorAll("canvas")).toHaveLength(100);
  expect(screen.container.querySelectorAll("article")).toHaveLength(30);
  if (import.meta.env.VITE_FACTORY_BENCH === "1") expect(elapsed).toBeLessThan(1000);
});
it("leaves desks still when hidden or motion is reduced", async () => {
  const original = window.matchMedia;
  const motion = original.call(window, "(prefers-reduced-motion: reduce)");
  vi.spyOn(motion, "matches", "get").mockReturnValue(true);
  vi.spyOn(window, "matchMedia").mockImplementation((q) =>
    q.includes("reduced-motion") ? motion : original.call(window, q),
  );
  try {
    await using screen = await render(view(4));
    const paint = vi.spyOn(CanvasRenderingContext2D.prototype, "fillRect");
    const schedule = vi.spyOn(window, "setTimeout");
    const stop = watchDay(() => {});
    expect(schedule).not.toHaveBeenCalled();
    stop();
    schedule.mockRestore();
    await screen.rerender(view(4));
    expect(paint).not.toHaveBeenCalled();
    expect(screen.container.getAnimations({ subtree: true })).toHaveLength(0);
    vi.mocked(window.matchMedia).mockRestore();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const hiddenSchedule = vi.spyOn(window, "setTimeout");
    const stopHidden = watchDay(() => {});
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hiddenSchedule).not.toHaveBeenCalled();
    stopHidden();
    hiddenSchedule.mockRestore();
    await screen.rerender(view(4));
    expect(paint).not.toHaveBeenCalled();
    expect(screen.container.getAnimations({ subtree: true })).toHaveLength(0);
  } finally {
    vi.restoreAllMocks();
  }
});
it("reports partial coverage instead of an empty computer", async () => {
  await using screen = await render(
    panel({ ...snapshotFixture, unreadSessions: 2, programs: [], requests: [] }),
  );
  expect(screen.container.textContent).toContain("Sessions that could not be read: 2");
  expect(screen.container.textContent).not.toContain("No programs running.");
});
it("stops listening while hidden and keeps what is open", async () => {
  let listening = 0;
  const live = Atom.make((get) => {
    listening++;
    get.addFinalizer(() => listening--);
    return AsyncResult.success("sample");
  }).pipe(Atom.setIdleTTL(0));
  function Probe() {
    const value = useWhileShown(live);
    return (
      <>
        <output>{value}</output>
        <input aria-label="Purpose" />
      </>
    );
  }
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const turn = (away: boolean) => {
    hidden.mockReturnValue(away);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  try {
    await using screen = await render(<Probe />);
    const input = page.getByLabelText("Purpose");
    await input.fill("Half a sentence");
    expect(listening).toBe(1);
    turn(true);
    await vi.waitFor(() => expect(listening).toBe(0));
    expect(screen.container.querySelector("output")?.textContent).toBe("sample");
    turn(false);
    await vi.waitFor(() => expect(listening).toBe(1));
    await expect.element(input).toHaveValue("Half a sentence");
  } finally {
    hidden.mockRestore();
  }
});
it("lets go of an answer that the list has moved past", async () => {
  await using _screen = await render(panel(calm));
  await button("Close").first().click();
  const close = button("Close now").element() as HTMLElement;
  using _timers = fakeTimers();
  close.click();
  const answer = page.getByRole("status");
  await expect.element(answer).toBeVisible();
  vi.advanceTimersByTime(15_000);
  await expect.element(answer).not.toBeInTheDocument();
});

const computer = (name: string) => ({
  name,
  environmentId: EnvironmentId.make(name),
  connection: "live" as const,
  threads,
  projects,
});
it("keeps one computer plain and isolates offline, outdated and failed computers", async () => {
  const local = computer("Zulu");
  const idle = computer("Workstation");
  const quiet = Atom.make(AsyncResult.success({ ...snapshotFixture, requests: [], programs: [] }));
  const live = vi
    .spyOn(serverEnvironment, "programsLive")
    .mockImplementation(({ environmentId: id }) => {
      if (id === idle.environmentId) return quiet;
      if (id === "Old")
        return Atom.make(
          AsyncResult.failure<ProgramSnapshot>(
            Cause.die(new Error("Unknown request tag: programsSubscribe")),
          ),
        );
      if (id === "Broken")
        return Atom.make(AsyncResult.failure<ProgramSnapshot>(Cause.die(new Error("read failed"))));
      return Atom.make(AsyncResult.success(snapshotFixture));
    });
  try {
    await using screen = await render(
      <Computers primary={local.environmentId} computers={[local]} />,
    );
    await expect.element(page.getByText("Programs", { exact: true })).toBeVisible();
    expect(page.getByText("Zulu").elements()).toHaveLength(0);
    await screen.rerender(
      <Computers
        primary={idle.environmentId}
        computers={[
          computer("Old"),
          idle,
          { ...computer("Away"), connection: "offline" },
          local,
          computer("Broken"),
          { ...computer("Starting"), connection: "connecting" },
        ]}
      />,
    );
    await expect.element(page.getByText(/Update T3 on this computer/)).toBeVisible();
    await expect.element(page.getByText(/Could not read computer usage/)).toBeVisible();
    await expect.element(page.getByText("Offline", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Connecting…", { exact: true })).toBeVisible();
    expect(
      [...screen.container.querySelectorAll("section.border bdi.truncate")].map(
        (x) => x.textContent,
      ),
    ).toEqual(["Workstation", "Away", "Broken", "Old", "Starting", "Zulu"]);
    await expect
      .element(page.getByRole("button", { name: /Workstation/ }))
      .toHaveAttribute("aria-expanded", "false");
    await expect
      .element(page.getByRole("button", { name: /Zulu/ }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Finished testing", { exact: false })).toBeVisible();
    expect(page.getByText("Programs", { exact: true }).elements()).toHaveLength(0);
  } finally {
    live.mockRestore();
  }
});

it("routes commands and investigation history to the selected computer despite identical program IDs", async () => {
  const local = computer("Local"),
    remote = computer("Remote");
  const allowed = Atom.make(true),
    denied = Atom.make(false);
  const permissions = [serverEnvironment.programsClose, serverEnvironment.programsInvestigate].map(
    (command) =>
      vi
        .spyOn(command, "permissionAtom")
        .mockImplementation((id) => (id === remote.environmentId ? allowed : denied)),
  );
  const live = vi
    .spyOn(serverEnvironment, "programsLive")
    .mockReturnValue(Atom.make(AsyncResult.success(calm)));
  const close = vi
    .spyOn(serverEnvironment.programsClose, "run")
    .mockReturnValue(Effect.succeed({ kind: "closed" }));
  const investigate = vi
    .spyOn(serverEnvironment.programsInvestigate, "run")
    .mockReturnValue(Effect.succeed({ threadId: ThreadId.make("analysis") }));
  const log = vi
    .spyOn(serverEnvironment, "programsLog")
    .mockReturnValue(Atom.make(AsyncResult.success(logFixture)));
  try {
    await using screen = await render(
      <Computers primary={local.environmentId} computers={[remote, local]} />,
    );
    await button("Close").click();
    await button("Close now").click();
    await expect.element(page.getByText(/Program closed/)).toBeVisible();
    expect(close.mock.calls[0]?.[1]).toEqual({
      environmentId: remote.environmentId,
      input: { program: commandFixture.id, confirmed: true },
    });
    expect(
      page
        .getByText(/Program closed/)
        .element()
        .closest("section.border")?.textContent,
    ).toContain("Remote");
    await button("Ask AI to investigate").click();
    await expect.element(page.getByText(/First seen/)).toBeVisible();
    const target = { environmentId: remote.environmentId, input: { program: commandFixture.id } };
    expect(investigate.mock.calls[0]?.[1]).toEqual(target);
    expect(log).toHaveBeenCalledWith(target);
    expect(screen.container.querySelector('a[href*="Remote"][href*="builder"]')).toBeTruthy();
  } finally {
    for (const spy of [...permissions, live, close, investigate, log]) spy.mockRestore();
  }
});

it("keeps folded headers live, preserves choices and releases both streams on hide and unmount", async () => {
  const local = computer("Local"),
    remote = computer("Remote");
  const quiet: ProgramSnapshot = {
    ...snapshotFixture,
    requests: [],
    programs: [snapshotFixture.programs[1]!],
  };
  const sample = Atom.make<ProgramSnapshot>(quiet);
  const listening = new Set<string>();
  const stream = (id: string) =>
    Atom.make((get) => {
      listening.add(id);
      get.addFinalizer(() => {
        listening.delete(id);
      });
      return AsyncResult.success(id === "Remote" ? get(sample) : quiet);
    }).pipe(Atom.setIdleTTL(0));
  const a = stream("Local"),
    b = stream("Remote");
  const live = vi
    .spyOn(serverEnvironment, "programsLive")
    .mockImplementation(({ environmentId: id }) => (id === "Local" ? a : b));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  function Session() {
    const set = useAtomSet(sample);
    return (
      <>
        <button onClick={() => set(snapshotFixture)}>Request</button>
        <Computers primary={local.environmentId} computers={[remote, local]} />
      </>
    );
  }
  try {
    {
      await using screen = await render(<Session />);
      const header = page.getByRole("button", { name: /Remote/ });
      await expect
        .element(page.getByRole("button", { name: /Local/ }))
        .toHaveAttribute("aria-expanded", "true");
      await expect.element(header).toHaveAttribute("aria-expanded", "false");
      await header.click();
      await userEvent.keyboard("{Enter}");
      live.mockClear();
      await screen.getByRole("button", { name: "Request", exact: true }).click();
      await vi.waitFor(() =>
        expect(header.element().textContent).toContain("1 waiting for your decision"),
      );
      await expect.element(header).toHaveAttribute("aria-expanded", "false");
      expect(live.mock.calls.some(([target]) => target.environmentId === local.environmentId)).toBe(
        false,
      );
      expect(listening.size).toBe(2);
      for (const away of [true, false]) {
        hidden.mockReturnValue(away);
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.waitFor(() => expect(listening.size).toBe(away ? 0 : 2));
      }
      await expect.element(header).toHaveAttribute("aria-expanded", "false");
    }
    await vi.waitFor(() => expect(listening.size).toBe(0));
  } finally {
    hidden.mockRestore();
    live.mockRestore();
  }
});

it("leaves the open computer open when a later one needs the user", async () => {
  const local = computer("Local"),
    late = computer("Late");
  const quietly = Atom.make(
    AsyncResult.success({ ...snapshotFixture, requests: [], programs: [] }),
  );
  const live = vi
    .spyOn(serverEnvironment, "programsLive")
    .mockImplementation(({ environmentId: id }) =>
      id === "Local" ? quietly : Atom.make(AsyncResult.success(snapshotFixture)),
    );
  const at = (connection: "live" | "offline") => (
    <Computers primary={local.environmentId} computers={[local, { ...late, connection }]} />
  );
  try {
    await using screen = await render(at("offline"));
    const header = page.getByRole("button", { name: /Local/ });
    await expect.element(header).toHaveAttribute("aria-expanded", "true");
    await screen.rerender(at("live"));
    await expect
      .element(page.getByRole("button", { name: /^\W*Late/ }))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(header).toHaveAttribute("aria-expanded", "true");
  } finally {
    live.mockRestore();
  }
});

it("shows the switch only for a connected, supported computer and hides usage when off", async () => {
  const local = computer("Main"),
    remote = computer("Remote");
  const factory = {
    enabled: false,
    by: "user",
    reason: "manual",
    since: snapshotFixture.sampledAt,
  } as const;
  const off: ProgramSnapshot = {
    ...snapshotFixture,
    programs: [],
    projects: [],
    requests: [],
    coverage: "off",
    factory,
  };
  const allowed = vi
    .spyOn(serverEnvironment.programsSwitch, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  const live = vi
    .spyOn(serverEnvironment, "programsLive")
    .mockImplementation(({ environmentId: id }) =>
      Atom.make(AsyncResult.success(id === local.environmentId ? off : snapshotFixture)),
    );
  const run = vi.spyOn(serverEnvironment.programsSwitch, "run").mockReturnValue(Effect.void);
  try {
    await using screen = await render(
      <Computers
        primary={local.environmentId}
        computers={[local, { ...remote, connection: "offline" }]}
      />,
    );
    await expect.element(page.getByText("Off", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/T3 runs without the factory here/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("MiB");
    expect(screen.container.querySelector("table")).toBeNull();
    const toggle = page.getByRole("switch", { name: "Run the factory on this computer" });
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    expect(run.mock.calls[0]?.[1]).toEqual({
      environmentId: local.environmentId,
      input: { enabled: true },
    });
    await screen.rerender(<Computers primary={remote.environmentId} computers={[remote]} />);
    expect(toggle.elements()).toHaveLength(0);
  } finally {
    live.mockRestore();
    allowed.mockRestore();
    run.mockRestore();
  }
});
it("explains self-off and restores the switch when a change fails", async () => {
  const factory = {
    enabled: true,
    by: "user",
    since: snapshotFixture.sampledAt,
    reason: "manual",
  } as const;
  let reject!: () => void;
  const change = vi.fn(
    () =>
      new Promise<void>((_, fail) => {
        reject = () => fail(new Error("offline"));
      }),
  );
  const renderPanel = (snapshot: ProgramSnapshot) => (
    <Programs
      {...{ snapshot, environmentId, threads, projects, renderLog }}
      actions={{ switchFactory: change }}
    />
  );
  await using screen = await render(renderPanel({ ...snapshotFixture, factory }));
  const toggle = page.getByRole("switch");
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect.element(toggle).toBeDisabled();
  reject();
  await expect.element(page.getByText(/Could not complete the action/)).toBeVisible();
  await expect.element(toggle).toBeEnabled();
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  await screen.rerender(
    renderPanel({
      ...snapshotFixture,
      coverage: "off",
      factory: { ...factory, enabled: false, by: "t3", reason: "sampling" },
    }),
  );
  await expect.element(page.getByText("Turned itself off")).toBeVisible();
  await expect
    .element(page.getByText(/could not read programs for a minute.*\d+:\d+/))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("MiB");
});
