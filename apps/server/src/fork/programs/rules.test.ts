import { ProjectId, ThreadId, type ProgramOwner } from "@t3tools/contracts/programs";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { closeRight, nextStep, programState, type LeftOpenFacts } from "./rules.ts";

const MINUTE = 60_000;
const now = Date.parse("2026-12-28T12:00:00.000Z");
const at = (minutes: number) => now + minutes * MINUTE;
const iso = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(at(minutes)));
const mine = ThreadId.make("mine");
const owned: ProgramOwner = {
  kind: "thread",
  threadId: mine,
  projectId: ProjectId.make("project"),
  agent: "claude",
};
const foreign: ProgramOwner = { kind: "folder", projectId: ProjectId.make("project") };
const facts = (change: Partial<LeftOpenFacts> = {}): LeftOpenFacts => ({
  owner: owned,
  threadBusy: false,
  keep: null,
  remindedAt: at(-60),
  lastActiveAt: at(-60),
  ...change,
});

describe("programState", () => {
  it("is left open once the thread stopped and nobody keeps it", () => {
    expect(programState(facts(), now)).toBe("left-open");
    expect(programState(facts({ threadBusy: true }), now)).toBe("in-use");
    expect(programState(facts({ keep: { purpose: "tests", until: iso(1) } }), now)).toBe("kept");
    expect(programState(facts({ keep: { purpose: "tests", until: iso(-1) } }), now)).toBe(
      "left-open",
    );
  });
});

describe("nextStep", () => {
  it("reminds first and closes after a quiet time", () => {
    expect(nextStep(facts({ remindedAt: null }), "ok", now)).toBe("remind");
    expect(nextStep(facts({ remindedAt: at(-29) }), "ok", now)).toBe("nothing");
    expect(nextStep(facts({ remindedAt: at(-30) }), "ok", now)).toBe("close");
  });

  it("waits less when memory is short, but never skips the reminder", () => {
    const recent = facts({ remindedAt: at(-6), lastActiveAt: at(-6) });
    expect(nextStep(recent, "ok", now)).toBe("nothing");
    expect(nextStep(recent, "tight", now)).toBe("close");
    expect(nextStep(facts({ remindedAt: null }), "critical", now)).toBe("remind");
  });

  it("leaves alone what is active, unknown, busy, kept or foreign", () => {
    for (const change of [
      { lastActiveAt: at(0) },
      { lastActiveAt: null },
      { threadBusy: true },
      { keep: { purpose: "preview for the user", until: iso(10) } },
      { owner: foreign },
    ]) {
      expect(nextStep(facts(change), "critical", now)).toBe("nothing");
    }
  });
});

describe("closeRight", () => {
  it("lets an agent close its own, and asks the user for another thread's", () => {
    expect(closeRight({ kind: "agent", threadId: mine }, owned)).toBe("close");
    expect(closeRight({ kind: "agent", threadId: ThreadId.make("other") }, owned)).toBe("ask");
    expect(closeRight({ kind: "user" }, owned)).toBe("close");
  });

  it("closes nothing that T3 did not start, whoever asks", () => {
    expect(closeRight({ kind: "user" }, foreign)).toBe("refuse");
    expect(closeRight({ kind: "agent", threadId: mine }, foreign)).toBe("refuse");
    expect(closeRight({ kind: "t3" }, foreign)).toBe("refuse");
  });
});
