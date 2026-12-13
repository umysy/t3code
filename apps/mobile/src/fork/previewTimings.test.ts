import { describe, expect, it } from "@effect/vitest";
import { createPreviewTimings } from "./previewTimings";

describe("preview timings", () => {
  it("keeps overlapping environments separate and excludes incomplete samples from quantiles", () => {
    let now = 0;
    const timings = createPreviewTimings(() => now);
    const a = timings.observe();
    const b = timings.observe();
    a("application-active-probe");
    b("online");
    now = 10;
    b("connected");
    now = 20;
    a("answered");
    a("network-changed");
    a("cancelled");
    a("connected");
    expect(timings.report().connections).toEqual([
      { reason: "application-active-probe", answered: 20 },
      { reason: "online", connected: 10 },
      { reason: "network-changed" },
    ]);
    expect(timings.report().summary.connected).toEqual({ total: 3, count: 1, p50: 10, p95: 10 });
  });
  it("does not count live data from an earlier turn as the unseen completion", () => {
    let now = 0;
    const timings = createPreviewTimings(() => now);
    timings.open("thread", "new-run");
    now = 10;
    timings.record("thread", "visible");
    timings.record("thread", "replyCommit", "old-run");
    timings.record("thread", "synced", "old-run");
    timings.record("thread", "synced");
    expect(timings.report().summary.synced.count).toBe(0);
    now = 40;
    timings.record("thread", "synced", "new-run");
    now = 60;
    timings.record("thread", "replyCommit", "new-run");
    expect(timings.report().threads).toEqual([
      { done: true, visible: 10, synced: 40, replyCommit: 60 },
    ]);
  });
  it("retains the last 30 opens without keys and counts each stage once", () => {
    let now = 0;
    const timings = createPreviewTimings(() => now);
    for (let i = 0; i <= 30; i++) {
      timings.open("private", "private-run");
      now += i;
      timings.record("other", "synced");
      timings.record("private", "visible");
      now += 100;
      timings.record("private", "visible");
    }
    const report = timings.report();
    expect(report.threads).toHaveLength(30);
    expect(report.summary.visible).toEqual({ total: 30, last: 30, count: 30, p50: 15, p95: 29 });
    expect(report.summary.synced).toEqual({ total: 30, count: 0 });
    expect(JSON.stringify(report)).not.toContain("private");
  });
});
