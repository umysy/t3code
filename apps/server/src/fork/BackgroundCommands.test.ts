import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { BackgroundCommands } from "./BackgroundCommands.ts";

const line = (command: string) =>
  `"C:\\Git\\bash.exe" -c "source x.sh && { eval '${command
    .replaceAll("'", `'"'"'`)
    .replaceAll('"', '\\"')}' < /dev/null; } && pwd"`;
const ended = (id: string, status = "failed") =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>`;
const task = (taskId: string, command: string) => ({ kind: "command", taskId, command });
const setup = (...tasks: ReturnType<typeof task>[]) => {
  const time = { now: 0 };
  const commands = new BackgroundCommands(() => time.now);
  const stopped: string[] = [];
  commands.bind(
    () => tasks,
    (id) => Effect.sync(() => void stopped.push(id)),
  );
  return { commands, stopped, time };
};

it.effect("stops the one command that the program runs, however it is quoted", () =>
  Effect.gen(function* () {
    const quoted = `cd "F:/my work" && echo 'it works' && npm run dev`;
    const { commands, stopped } = setup(task("a", "npm run dev"), task("b", quoted));
    expect(yield* commands.close("thread", line(quoted), "user")!).toBeUndefined();
    expect(stopped).toEqual(["b"]);
    expect(commands.take("thread", ended("b"))).toBeUndefined();
  }),
);

it.effect("never stops a guess, and tells the command that ends next who closed it, once", () =>
  Effect.gen(function* () {
    for (const [close, tasks] of [
      ["npm start", [task("a", "npm start"), task("b", "npm start")]],
      ["npm run dev:web", [task("a", "npm run dev"), task("b", "npm test")]],
    ] as const) {
      const { commands, stopped, time } = setup(...tasks);
      const notify = yield* commands.close("thread", line(close), "user")!;
      expect(commands.take("thread", ended("b"))).toBeUndefined();
      notify?.();
      expect(stopped).toEqual([]);
      expect(commands.take("other", ended("b"))).toBeUndefined();
      expect(commands.take("thread", ended("b", "completed"))).toBeUndefined();
      expect(commands.take("thread", ended("b"))).toContain("The user closed");
      expect(commands.take("thread", ended("a"))).toBeUndefined();
      (yield* commands.close("thread", null, "t3")!)?.();
      time.now = 10_000;
      expect(commands.take("thread", ended("a"))).toBeUndefined();
    }
  }),
);

it.effect("falls back to the notice when a stop hangs, except for an agent's own close", () =>
  Effect.gen(function* () {
    const commands = new BackgroundCommands();
    const open = () =>
      commands.bind(
        () => [task("a", "npm start")],
        () => Effect.never,
      );
    const close = Effect.fnUntraced(function* (actor: "agent" | "t3") {
      const running = yield* Effect.forkChild(commands.close("thread", line("npm start"), actor)!);
      yield* TestClock.adjust("3 seconds");
      (yield* Fiber.join(running))?.();
    });
    open();
    yield* close("agent");
    expect(commands.take("thread", ended("a"))).toBeUndefined();
    yield* close("t3");
    expect(commands.take("thread", ended("a"))).toContain("agreed time");
    yield* close("t3");
    commands.clear();
    expect(commands.take("thread", ended("a"))).toBeUndefined();
    expect(commands.close("thread", line("npm start"), "user")).toBeUndefined();
  }),
);
