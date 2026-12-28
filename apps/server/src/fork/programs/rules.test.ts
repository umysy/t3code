import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProgramKeep, ProgramOwner } from "@t3tools/contracts/programs";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  closesAt,
  decideClose,
  holdsSession,
  mayKeep,
  programState,
  type ProgramFacts,
} from "./rules.ts";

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
const shared: ProgramOwner = { kind: "agent", agent: "codex", threadId: null, projectId: null };
const unresolved: ProgramOwner = { kind: "unresolved", agent: "codex" };
const keep = (minutes: number, change: Partial<ProgramKeep> = {}): ProgramKeep => ({
  purpose: "tests",
  until: DateTime.formatIso(DateTime.makeUnsafe(at(minutes))),
  by: "user",
  afterwards: "close",
  ...change,
});
const facts = (change: Partial<ProgramFacts> = {}): ProgramFacts => ({
  owner,
  thread: "idle",
  idleSince: at(-60),
  keep: keep(-60),
  closing: false,
  ...change,
});
const t3 = { kind: "t3" } as const;
const user = { kind: "user" } as const;
const agent = { kind: "agent", threadId: mine } as const;
const other = { kind: "agent", threadId: ThreadId.make("other") } as const;
const threads = ["busy", "idle", "unknown"] as const;

describe("what T3 closes by itself", () => {
  it("is a program whose agreed time is over", () => {
    expect(programState(facts(), now)).toBe("closing-soon");
    expect(decideClose(t3, facts(), now)).toBe("close");
  });

  it("is nothing that nobody agreed to close, however long it is idle", () => {
    for (const change of [{ keep: null }, { keep: keep(-60, { afterwards: "ask" }) }]) {
      expect(programState(facts(change), now)).toBe("left-open");
      expect(decideClose(t3, facts(change), now)).toEqual({ refused: "in-use" });
    }
  });

  it("is nothing on the word of an agent, which cannot know who else uses it", () => {
    const proposed = facts({ keep: keep(-60, { by: "agent" }) });
    expect(programState(proposed, now)).toBe("left-open");
    expect(decideClose(t3, proposed, now)).toEqual({ refused: "in-use" });
    expect(holdsSession(proposed, now)).toBe(false);
  });

  it("is nothing that is busy, kept, unknown or not a command of one thread", () => {
    for (const change of [
      { thread: "busy" as const },
      { thread: "unknown" as const },
      { idleSince: null },
      { keep: keep(1) },
      { owner: unresolved },
      { owner: shared },
    ]) {
      expect(closesAt(facts(change), now)).toBeNull();
      expect(decideClose(t3, facts(change), now)).not.toBe("close");
    }
  });

  it("gets its full grace after the time is over and after its thread worked again", () => {
    expect(closesAt(facts({ keep: keep(-1) }), now)).toBe(at(9));
    expect(closesAt(facts({ idleSince: at(-2) }), now)).toBe(at(8));
    expect(decideClose(t3, facts({ idleSince: at(-2) }), now)).not.toBe("close");
  });
});

describe("who may close", () => {
  it("lets the user and the thread that started it, also while it works, and asks for others", () => {
    expect(decideClose(user, facts(), now)).toBe("close");
    expect(decideClose(agent, facts({ thread: "busy" }), now)).toBe("close");
    expect(decideClose(other, facts(), now)).toBe("ask");
    expect(decideClose(agent, facts({ thread: "unknown" }), now)).toEqual({ refused: "unknown" });
  });

  it("only asks for a linked thread, regardless of work or keep status", () => {
    const linked = {
      ...agent,
      remote: {
        link: "desk",
        environmentId: EnvironmentId.make("away"),
        label: "Desk",
        title: "Build",
      },
    };
    for (const thread of threads) {
      expect(decideClose(linked, facts({ thread }), now)).toBe("ask");
      expect(decideClose(linked, facts({ thread, keep: keep(5) }), now)).toBe("ask");
    }
    expect(decideClose(linked, facts({ owner: unresolved }), now)).toEqual({
      refused: "protected",
    });
  });

  it("holds what the user keeps against every agent and T3, whatever the thread does", () => {
    for (const thread of threads) {
      const kept = facts({ thread, keep: keep(5, { by: "user" }) });
      for (const actor of [agent, other, t3]) {
        expect(decideClose(actor, kept, now)).toEqual({ refused: "kept-by-user" });
        expect(mayKeep(actor, kept, now)).toBe(false);
      }
      expect(decideClose(user, kept, now)).toBe("close");
      expect(mayKeep(user, kept, now)).toBe(true);
    }
  });

  it("closes and keeps nothing but commands of one thread, whoever asks", () => {
    for (const protectedOwner of [shared, unresolved]) {
      const its = facts({ owner: protectedOwner });
      for (const actor of [user, agent, t3]) {
        expect(decideClose(actor, its, now)).toEqual({ refused: "protected" });
        expect(mayKeep(actor, its, now)).toBe(false);
      }
    }
  });

  it("lets an agent keep its own programs only", () => {
    expect(mayKeep(agent, facts(), now)).toBe(true);
    expect(mayKeep(other, facts(), now)).toBe(false);
  });
});

describe("holdsSession", () => {
  it("covers the keep, the grace, what is due and a close in progress", () => {
    for (const change of [
      { keep: keep(300) },
      { keep: keep(300), thread: "busy" as const },
      { keep: keep(-1) },
      { keep: keep(-60) },
      { keep: null, closing: true },
      { thread: "unknown" as const, closing: true },
    ]) {
      expect(holdsSession(facts(change), now)).toBe(true);
    }
  });

  it("holds nothing without a promise, and nothing for a protected program", () => {
    expect(holdsSession(facts({ keep: null }), now)).toBe(false);
    expect(holdsSession(facts({ keep: keep(300), owner: shared }), now)).toBe(false);
  });
});
