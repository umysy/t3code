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
      <button onClick={() => setHidden(["factory"])}>Hide</button>
    </SidebarProvider>
  );
}
it("opens Factory from the sidebar and returns to the main view", async () => {
  removeLocalStorageItem("t3code.hiddenNavigationEntries");
  await using screen = await render(<Sidebar />);
  await screen.getByRole("button", { name: "Factory" }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/factory"));
  await expect.element(screen.getByRole("heading", { name: "Factory" })).toBeVisible();
  await screen.getByRole("button", { name: "Back" }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/"));
});
it("keeps Factory in the palette when hidden from the sidebar", async () => {
  try {
    await using screen = await render(
      <CommandPalette>
        <Sidebar />
      </CommandPalette>,
    );
    await screen.getByRole("button", { name: "Hide" }).click();
    await expect.element(screen.getByRole("button", { name: "Factory" })).not.toBeInTheDocument();
    openCommandPalette({ query: "Open factory" });
    await page.getByRole("option", { name: /Open factory/ }).click();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/factory"));
    await expect.element(screen.getByRole("heading", { name: "Factory" })).toBeVisible();
  } finally {
    removeLocalStorageItem("t3code.hiddenNavigationEntries");
  }
});
