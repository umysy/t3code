import { describe, expect, it } from "vite-plus/test";

import type { WorkspaceState } from "../../state/workspaceModel";
import { workspaceConnectionStatusPresentation } from "./workspace-connection-status";

function workspaceState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    isLoadingConnections: false,
    hasConnections: true,
    hasLoadedShellSnapshot: true,
    hasPendingShellSnapshot: false,
    hasSyncingConnectedEnvironment: false,
    hasReadyEnvironment: true,
    hasConnectingEnvironment: false,
    connectingEnvironments: [],
    connectionState: "connected",
    connectionError: null,
    shellSnapshotError: null,
    networkStatus: "online",
    ...overrides,
  };
}

describe("workspace connection status", () => {
  it.each([
    ["reconnecting", "Could not reach sleeping laptop"],
    ["error", "Could not reach sleeping laptop"],
  ] as const)(
    "keeps the brand while a secondary environment is %s (%s)",
    (connectionState, connectionError) => {
      const state = workspaceState({
        hasConnectingEnvironment: connectionState !== "error",
        hasPendingShellSnapshot: true,
        connectionError,
        connectingEnvironments:
          connectionState === "error"
            ? []
            : [
                {
                  environmentId: "environment-2" as never,
                  environmentLabel: "Sleeping laptop",
                  displayUrl: "",
                  isRelayManaged: false,
                  isEnabled: true,
                  connectionState,
                  connectionError,
                  connectionErrorTraceId: null,
                },
              ],
      });

      expect(workspaceConnectionStatusPresentation(state)).toBeNull();
    },
  );

  it("shows connected shell catch-up even while a secondary environment is unreachable", () => {
    const state = workspaceState({
      hasSyncingConnectedEnvironment: true,
      hasPendingShellSnapshot: true,
      hasConnectingEnvironment: true,
      connectionError: "Could not reach sleeping laptop",
      connectingEnvironments: [
        {
          environmentId: "environment-2" as never,
          environmentLabel: "Sleeping laptop",
          displayUrl: "",
          isRelayManaged: false,
          isEnabled: true,
          connectionState: "reconnecting",
          connectionError: "Could not reach sleeping laptop",
          connectionErrorTraceId: null,
        },
      ],
    });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "Syncing threads...",
      showsProgress: true,
    });
  });

  it("shows a selected environment's reconnecting state even when another environment is connected", () => {
    const primaryEnv = {
      environmentId: "environment-1" as never,
      environmentLabel: "Studio Mac",
      displayUrl: "",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "connected" as const,
      connectionError: null,
      connectionErrorTraceId: null,
    };
    const reconnectingEnv = {
      environmentId: "environment-2" as never,
      environmentLabel: "Sleeping laptop",
      displayUrl: "",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "reconnecting" as const,
      connectionError: null,
      connectionErrorTraceId: null,
    };
    const state = workspaceState({
      hasReadyEnvironment: true,
      hasConnectingEnvironment: true,
      connectingEnvironments: [reconnectingEnv],
    });

    // Selecting the reconnecting environment surfaces its reconnecting status.
    expect(
      workspaceConnectionStatusPresentation(state, undefined, {
        environments: [primaryEnv, reconnectingEnv],
        selectedEnvironmentId: reconnectingEnv.environmentId,
      }),
    ).toEqual({
      label: "Reconnecting to Sleeping laptop",
      showsProgress: true,
    });

    // Selecting the connected environment keeps the brand clean.
    expect(
      workspaceConnectionStatusPresentation(state, undefined, {
        environments: [primaryEnv, reconnectingEnv],
        selectedEnvironmentId: primaryEnv.environmentId,
      }),
    ).toBeNull();
  });
});
