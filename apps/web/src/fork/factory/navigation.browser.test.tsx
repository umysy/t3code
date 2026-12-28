import { useLocation } from "@tanstack/react-router";
import { Suspense } from "react";
import { Route } from "../../routes/_chat.factory";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { CommandPalette } from "../../components/CommandPalette";
import { openCommandPalette } from "../../commandPaletteBus";
import { SidebarChromeFooter } from "../../components/sidebar/SidebarChrome";
import { SidebarProvider } from "../../components/ui/sidebar";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";

const HIDDEN_KEY = "t3code:hidden-navigation-entries:v1";

function Sidebar() {
  const active = useLocation({ select: (location) => location.pathname === "/factory" });
  const Page = Route.options.component;
  const [, setHidden] = useHiddenNavigationEntries();
  return (
    <SidebarProvider>
      {active && Page ? (
        <Suspense>
          <Page />
        </Suspense>
      ) : null}
      <SidebarChromeFooter isElectron={false} />
      <button onClick={() => setHidden(["factory"])}>Hide factory</button>
      <button onClick={() => setHidden(["usage"])}>Hide usage</button>
    </SidebarProvider>
  );
}
it("opens Factory from the sidebar and returns to the main view", async () => {
  removeLocalStorageItem(HIDDEN_KEY);
  await using screen = await render(<Sidebar />);
  await screen.getByRole("button", { name: "Factory", exact: true }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/factory"));
  await expect.element(screen.getByRole("heading", { name: "Factory", exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Back" }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/"));
});
it("stands after Usage and whatever follows it, and moves up when Usage is hidden", async () => {
  removeLocalStorageItem(HIDDEN_KEY);
  const names = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-sidebar="menu-item"] button')].map((button) =>
      button.getAttribute("aria-label"),
    );
  try {
    await using screen = await render(<Sidebar />);
    await expect
      .element(screen.getByRole("button", { name: "Factory", exact: true }))
      .toBeVisible();
    expect(names(screen.container)).toContain("Usage");
    expect(names(screen.container).at(-1)).toBe("Factory");
    await screen.getByRole("button", { name: "Hide usage" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Usage", exact: true }))
      .not.toBeInTheDocument();
    expect(names(screen.container).at(-1)).toBe("Factory");
  } finally {
    removeLocalStorageItem(HIDDEN_KEY);
  }
});
it("keeps Factory in the palette when hidden from the sidebar", async () => {
  try {
    await using screen = await render(
      <CommandPalette>
        <Sidebar />
      </CommandPalette>,
    );
    await screen.getByRole("button", { name: "Hide factory" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Factory", exact: true }))
      .not.toBeInTheDocument();
    openCommandPalette({ query: "Open factory" });
    await page.getByRole("option", { name: /Open factory/ }).click();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/factory"));
    await expect
      .element(screen.getByRole("heading", { name: "Factory", exact: true }))
      .toBeVisible();
  } finally {
    removeLocalStorageItem(HIDDEN_KEY);
  }
});
