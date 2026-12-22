import type { EnvironmentId, ProjectId } from "./baseSchemas.ts";

/** Where DevDesk opens. Identifiers only: never a URL, path, command or credential. */
export type DevDeskTarget =
  | { readonly kind: "overview" }
  | {
      readonly kind: "project";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    };

/** `accepted` means that a DevDesk window holds the request, not that the project is visible. */
export type DevDeskOpenResult = "accepted" | "not-installed" | "incompatible" | "unavailable";

/** Whether the installed DevDesk can answer this app, found out without starting it. */
export type DevDeskStatus = "ready" | Exclude<DevDeskOpenResult, "accepted">;

export interface DevDeskHost {
  readonly open: (target: DevDeskTarget) => Promise<DevDeskOpenResult>;
  /** Missing in a desktop app from before this check. */
  readonly status?: () => Promise<DevDeskStatus>;
}
