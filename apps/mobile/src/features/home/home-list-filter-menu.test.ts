import type { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { buildHomeListFilterMenuItems, homeListFilterEnvironments } from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments([
      environment("env-studio", "Studio", true),
      environment("env-laptop", "Laptop", false),
      environment("env-desk", "Desk", true),
    ]),
  ).toEqual([
    { environmentId: "env-desk", label: "Desk", connectionState: "connected" },
    { environmentId: "env-studio", label: "Studio", connectionState: "connected" },
  ]);
});

it("identifies reconnecting and offline environments in the multi-environment filter menu", () => {
  const items = buildHomeListFilterMenuItems({
    environments: [
      { environmentId: "env-desk" as EnvironmentId, label: "Desk", connectionState: "connected" },
      {
        environmentId: "env-laptop" as EnvironmentId,
        label: "Laptop",
        connectionState: "reconnecting",
      },
      {
        environmentId: "env-office" as EnvironmentId,
        label: "Office",
        connectionState: "offline",
      },
    ],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: () => {},
    onProjectChange: () => {},
  });

  const envMenu = items[0];
  expect(envMenu !== undefined && "items" in envMenu).toBe(true);
  if (envMenu === undefined || !("items" in envMenu)) return;
  expect(
    envMenu.items.map((item) => ({
      title: item.title,
      subtitle: "subtitle" in item ? item.subtitle : undefined,
    })),
  ).toEqual([
    { title: "All environments", subtitle: "Show threads from every environment" },
    { title: "Desk", subtitle: undefined },
    { title: "Laptop", subtitle: "Reconnecting…" },
    { title: "Office", subtitle: "Offline" },
  ]);
});
