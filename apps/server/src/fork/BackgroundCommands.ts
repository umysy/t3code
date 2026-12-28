import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import type { ProgramActor } from "@t3tools/contracts/programs";

interface Task {
  readonly kind: string;
  readonly taskId: string;
  readonly command?: string | undefined;
}

interface Notice {
  readonly thread: string;
  readonly text: string;
  readonly tasks: ReadonlySet<string>;
  readonly until: number;
}

/** How soon after a close Claude hears that a command ended. */
const NOTICE_MS = 10_000;

// Quoting for the shell and then for Windows only adds these.
const plain = (text: string) => text.replace(/["'\\\s]/g, "");

/** Claude's own wrapper, `eval '<command>' < /dev/null`, holds the whole command and nothing else. */
const runs = (line: string, command: string) =>
  line.includes("eval" + plain(command) + "</dev/null");

// One per live query. Read its authoritative roster (including foreground commands
// moved to the background) instead of maintaining a second task lifecycle.
export class BackgroundCommands {
  private notices: Notice[] = [];
  private runtime:
    | {
        roster: (thread: string) => Iterable<Task>;
        stop: (id: string) => Effect.Effect<void, Error>;
      }
    | undefined;

  private readonly enabled: () => boolean;
  private readonly now: () => number;
  constructor(now: () => number = Date.now, enabled: () => boolean = () => true) {
    this.now = now;
    this.enabled = enabled;
  }

  bind(
    roster: (thread: string) => Iterable<Task>,
    stop: (id: string) => Effect.Effect<void, Error>,
  ) {
    this.runtime = { roster, stop };
  }

  clear() {
    this.runtime = undefined;
    this.notices = [];
  }

  /**
   * Asks Claude to stop the one command that `line` runs, so that it takes the end for a stop and
   * not for a fault it has to repair. Otherwise it gives back what to call once the program was
   * ended without Claude: the next of these commands that ends says who closed it.
   */
  close(thread: string, line: string | null, actor: ProgramActor["kind"]) {
    const runtime = this.runtime;
    if (!runtime) return;
    const commands = [...runtime.roster(thread)].filter((t) => t.kind === "command");
    const text = plain(line ?? "");
    const matching = commands.filter((t) => t.command?.trim() && runs(text, t.command));
    const candidates = matching.length ? matching : commands;
    if (!candidates.length) return;
    const notify = () => {
      if (actor === "agent" || this.runtime !== runtime) return;
      this.notices.push({
        thread,
        tasks: new Set(candidates.map((t) => t.taskId)),
        until: this.now() + NOTICE_MS,
        text:
          actor === "user"
            ? "The user closed this program on purpose from the Factory of T3 Code. Leave it closed."
            : "T3 Code closed this program because the agreed time was over. Leave it closed.",
      });
    };
    const [only, ...others] = matching;
    if (!only || others.length) return Effect.succeed(notify);
    return Effect.suspend(() => runtime.stop(only.taskId)).pipe(
      Effect.interruptible,
      Effect.timeout("3 seconds"),
      Effect.asVoid,
      Effect.catchCause(() => Effect.succeed(notify)),
    );
  }

  // The SDK can remove a task from the roster before submitting its notification.
  readonly onPrompt: HookCallback = (event) => {
    if (!this.enabled() || !this.notices.length) return Promise.resolve({});
    const text =
      event.hook_event_name === "UserPromptSubmit"
        ? this.take(event.session_id, event.prompt)
        : undefined;
    return Promise.resolve(
      text
        ? {
            hookSpecificOutput: {
              hookEventName: "UserPromptSubmit" as const,
              additionalContext: text,
            },
          }
        : {},
    );
  };

  take(thread: string, prompt: string) {
    const id =
      /^\s*<task-notification>\s*<task-id>([^<]+)<\/task-id>[\s\S]*<status>failed<\/status>/.exec(
        prompt,
      )?.[1];
    this.notices = this.notices.filter((n) => n.until > this.now());
    const notice = id && this.notices.find((n) => n.thread === thread && n.tasks.has(id));
    if (!notice) return;
    this.notices = this.notices.filter((n) => n !== notice);
    return notice.text;
  }
}
