import { describe, expect, it, vi } from "@effect/vitest";

import { detailStaleFloatingStatus } from "./floating-working-status";
import {
  projectThreadContentPresentation,
  resolveThreadDetailPresentationState,
  threadSyncStatusLabel,
} from "./threadContentPresentation";

describe("thread content presentation", () => {
  it("renders cached detail while its environment reconnects", () => {
    expect(
      projectThreadContentPresentation({
        hasDetail: true,
        detailError: null,
        detailDeleted: false,
        connectionState: "reconnecting",
      }),
    ).toEqual({ kind: "ready" });
  });

  it("explains uncached detail while disconnected instead of loading forever", () => {
    expect(
      projectThreadContentPresentation({
        hasDetail: false,
        detailError: null,
        detailDeleted: false,
        connectionState: "error",
      }),
    ).toEqual({
      kind: "unavailable",
      title: "Messages not cached",
      detail: "Reconnect this environment to load the conversation.",
    });
  });

  it("distinguishes cached, live, synchronizing, reconnecting, stale, offline, and deleted states", () => {
    expect(
      resolveThreadDetailPresentationState({
        hasDetail: true,
        detailStatus: "cached",
        detailError: null,
        connectionState: "available",
      }),
    ).toBe("cached");
    expect(
      resolveThreadDetailPresentationState({
        hasDetail: true,
        detailStatus: "live",
        detailError: null,
        connectionState: "connected",
      }),
    ).toBe("live");
    expect(
      resolveThreadDetailPresentationState({
        hasDetail: true,
        detailStatus: "synchronizing",
        detailError: null,
        connectionState: "connected",
      }),
    ).toBe("synchronizing");
    expect(
      resolveThreadDetailPresentationState({
        hasDetail: true,
        detailStatus: "reconnecting",
        detailError: null,
        connectionState: "reconnecting",
      }),
    ).toBe("reconnecting");
    expect(
      resolveThreadDetailPresentationState({
        hasDetail: true,
        detailStatus: "stale",
        detailError: "Could not synchronize the thread.",
        connectionState: "connected",
      }),
    ).toBe("stale");
    expect(
      resolveThreadDetailPresentationState({
        hasDetail: true,
        detailStatus: "offline",
        detailError: null,
        connectionState: "offline",
      }),
    ).toBe("offline");
    expect(
      resolveThreadDetailPresentationState({
        hasDetail: false,
        detailStatus: "deleted",
        detailError: null,
        connectionState: "connected",
      }),
    ).toBe("deleted");
  });

  it("keeps cached snapshots non-blocking when fresh and marks failed catch-up stale with retry", () => {
    expect(threadSyncStatusLabel("live", "ready")).toBeNull();
    expect(threadSyncStatusLabel("cached", "ready")).toBeNull();
    expect(threadSyncStatusLabel("synchronizing", "ready")).toBe("Syncing messages…");
    expect(threadSyncStatusLabel("reconnecting", "ready")).toBe("Reconnecting…");
    expect(threadSyncStatusLabel("offline", "ready")).toBe("Offline");
    expect(threadSyncStatusLabel("stale", "ready")).toBe("Showing what was read before.");

    // A failed catch-up with cached data stays readable ("ready"), never unavailable.
    expect(
      projectThreadContentPresentation({
        hasDetail: true,
        detailError: "Could not synchronize the thread.",
        detailDeleted: false,
        connectionState: "error",
      }),
    ).toEqual({ kind: "ready" });

    const onRetry = vi.fn();
    const stalePill = detailStaleFloatingStatus({
      hasDetail: true,
      detailStatus: "stale",
      detailError: "Could not synchronize the thread.",
      onRetry,
    });
    expect(stalePill).toMatchObject({
      kind: "connection",
      label: "Showing what was read before.",
      action: { label: "Retry", disabled: false },
    });
    if (stalePill?.kind === "connection") {
      stalePill.action?.onPress();
    }
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
