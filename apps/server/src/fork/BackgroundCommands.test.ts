import { expect, it } from "@effect/vitest";
import { BackgroundCommands } from "./BackgroundCommands.ts";

const ended = (id: string, status = "failed") =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>`;

it("tells the next failed command of the right thread once, until the notice expires", () => {
  let now = 0;
  const commands = new BackgroundCommands(() => now);
  commands.bind(() => [
    { kind: "command", taskId: "a" },
    { kind: "command", taskId: "b" },
    { kind: "agent", taskId: "c" },
  ]);
  commands.close("thread", "user");
  expect(commands.take("other", ended("b"))).toBeUndefined();
  expect(commands.take("thread", ended("c"))).toBeUndefined();
  expect(commands.take("thread", ended("b", "completed"))).toBeUndefined();
  expect(commands.take("thread", ended("b"))).toContain("The user closed");
  expect(commands.take("thread", ended("a"))).toBeUndefined();
  commands.close("thread", "agent");
  expect(commands.take("thread", ended("a"))).toBeUndefined();
  commands.close("thread", "t3");
  expect(commands.take("thread", ended("a"))).toContain("agreed time");
  commands.close("thread", "t3");
  now = 10_000;
  expect(commands.take("thread", ended("a"))).toBeUndefined();
  commands.close("thread", "user");
  commands.clear();
  expect(commands.take("thread", ended("a"))).toBeUndefined();
});
