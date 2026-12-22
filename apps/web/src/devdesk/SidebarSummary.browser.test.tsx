import { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { SidebarChromeFooter } from "../components/sidebar/SidebarChrome";
import { SidebarProvider } from "../components/ui/sidebar";
import { handleChunkLoadErrors } from "../lib/chunkReloadGuard";
import { SidebarSummaryView } from "./SidebarSummary";
import type { EnvironmentSummary } from "./SidebarSummary.logic";
import { createIsolatedSlot } from "./SidebarSummarySlot";

const none = { running: 0, failed: 0, waiting: 0 };
const environment = (label: string, value: Partial<EnvironmentSummary>): EnvironmentSummary => ({
  environmentId: EnvironmentId.make(label),
  label,
  state: "live",
  empty: false,
  counts: none,
  ...value,
});

describe("DevDesk sidebar summary", () => {
  it("shows the counts, and which environments they leave out", async () => {
    const counts = { running: 3, failed: 1, waiting: 2 };
    await using screen = await render(
      <SidebarSummaryView
        summary={{
          status: "ready",
          counts,
          covered: 1,
          total: 2,
          environments: [
            environment("laptop", { counts }),
            environment("server", { state: "offline", counts: null }),
          ],
        }}
      />,
    );
    const summary = screen.getByRole("button", {
      name: "Running: 3, needs you: 2, failed: 1. Environments with live status: 1 of 2",
    });
    await expect.element(summary).toHaveTextContent("3211/2");

    await userEvent.click(summary);
    const server = page.getByRole("listitem").filter({ hasText: "server" });
    await expect.element(server).toHaveTextContent("serverOffline");
    await expect
      .element(page.getByText("Environments without live status are unknown and not counted."))
      .toBeVisible();
  });

  it("names every state that has no numbers", async () => {
    const texts = {
      checking: "Checking environments",
      "no-environments": "No environments connected",
      unavailable: "Activity unknown",
      empty: "No threads yet",
      ready: "Nothing active",
    } as const;
    const summaries = Object.keys(texts) as Array<keyof typeof texts>;
    await using screen = await render(
      summaries.map((status) => (
        <SidebarSummaryView
          key={status}
          summary={{ status, counts: none, covered: 0, total: 0, environments: [] }}
        />
      )),
    );
    expect(
      screen
        .getByRole("button")
        .elements()
        .map((button) => button.textContent),
    ).toEqual(Object.values(texts));
  });

  it("loads into the sidebar footer from the client's own state", async () => {
    await using screen = await render(
      <SidebarProvider>
        <SidebarChromeFooter isElectron={false} />
      </SidebarProvider>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Checking environments" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Settings" })).toBeVisible();
  });

  it("still opens threads, without reloading the app, when its code is missing", async () => {
    using errors = vi.spyOn(console, "error").mockImplementation(() => {});
    handleChunkLoadErrors();
    const Missing = createIsolatedSlot(async () => {
      const error = new TypeError("Failed to fetch dynamically imported module: summary.js");
      // What Vite does when a production chunk is gone.
      window.dispatchEvent(
        Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: error }),
      );
      throw error;
    });
    await using screen = await render(
      <>
        <Missing />
        <Link to="/$environmentId/$threadId" params={{ environmentId: "laptop", threadId: "a" }}>
          Thread
        </Link>
      </>,
    );
    await vi.waitFor(() => expect(errors).toHaveBeenCalled());
    expect(screen.container.textContent).toBe("Thread");
    await userEvent.click(screen.getByRole("link", { name: "Thread" }));
    expect(screen.router?.state.location.pathname).toBe("/laptop/a");
    expect(sessionStorage.getItem("t3code:chunk-load-reloaded")).toBeNull();
  });
});
