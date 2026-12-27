import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProgramKeep, ProgramOwner } from "@t3tools/contracts/programs";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { closesAt, decideClose, programState, type ProgramFacts } from "./rules.ts";

const MINUTE = 60_000;
const now = Date.parse("2026-12-28T12:00:00.000Z");
const at = (minutes: number) => now + minutes * MINUTE;
const mine = ThreadId.make("mine");
const owner: ProgramOwner = {
  kind: "command",
  threadId: mine,
  projectId: ProjectId.make("project"),
  agent: "claude",
};
const keep = (minutes: number, change: Partial<ProgramKeep> = {}): ProgramKeep => ({
  purpose: "tests",
  until: DateTime.formatIso(DateTime.makeUnsafe(at(minutes))),
  by: "agent",
  afterwards: "close",
  ...change,
});
const facts = (change: Partial<ProgramFacts> = {}): ProgramFacts => ({
  owner,
  thread: "idle",
  idleSince: at(-60),
  keep: keep(-60),
  ...change,
});
const t3 = { kind: "t3" } as const;
const user = { kind: "user" } as const;
const agent = { kind: "agent", threadId: mine } as const;
const other = { kind: "agent", threadId: ThreadId.make("other") } as const;

describe("what T3 closes by itself", () => {
  it("is a program whose agreed time is over", () => {
    expect(programState(facts(), now)).toBe("closing-soon");
    expect(decideClose(t3, facts(), "ok", now)).toBe("close");
  });

  it("is nothing that nobody agreed to close, however long it is idle or short memory is", () => {
    for (const change of [{ keep: null }, { keep: keep(-60, { afterwards: "ask" }) }]) {
      expect(programState(facts(change), now)).toBe("left-open");
      expect(closesAt(facts(change), "critical", now)).toBeNull();
      expect(decideClose(t3, facts(change), "critical", now)).toEqual({ refused: "in-use" });
    }
  });

  it("is nothing that is busy, kept, unknown or not a command of one thread", () => {
    for (const change of [
      { thread: "busy" as const },
      { thread: "unknown" as const },
      { idleSince: null },
      { keep: keep(1) },
      { owner: { kind: "unresolved", agent: "codex" } as const },
      { owner: { kind: "agent", agent: "codex", threadId: null, projectId: null } as const },
    ]) {
      expect(closesAt(facts(change), "critical", now)).toBeNull();
      expect(decideClose(t3, facts(change), "critical", now)).not.toBe("close");
    }
  });

  it("gets its full grace after the time is over and after its thread worked again", () => {
    expect(closesAt(facts({ keep: keep(-1) }), "ok", now)).toBe(at(9));
    expect(closesAt(facts({ idleSince: at(-2) }), "ok", now)).toBe(at(8));
    expect(decideClose(t3, facts({ idleSince: at(-2) }), "ok", now)).not.toBe("close");
    expect(decideClose(t3, facts({ idleSince: at(-2) }), "critical", now)).toBe("close");
  });
});

describe("who may close", () => {
  it("lets the user and the thread that started it, and asks the user for others", () => {
    expect(decideClose(user, facts(), "ok", now)).toBe("close");
    expect(decideClose(agent, facts({ thread: "busy" }), "ok", now)).toBe("close");
    expect(decideClose(other, facts(), "ok", now)).toBe("ask");
  });

  it("holds what the user keeps against every agent and T3", () => {
    const kept = facts({ keep: keep(5, { by: "user" }) });
    for (const actor of [agent, other, t3]) {
      expect(decideClose(actor, kept, "critical", now)).toEqual({ refused: "kept-by-user" });
    }
    expect(decideClose(user, kept, "ok", now)).toBe("close");
  });

  it("closes nothing but commands of one thread, whoever asks", () => {
    const shared = facts({
      owner: { kind: "agent", agent: "codex", threadId: null, projectId: null },
    });
    for (const actor of [user, agent, t3]) {
      expect(decideClose(actor, shared, "critical", now)).toEqual({ refused: "protected" });
    }
  });
});
