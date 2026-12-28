import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { ProgramActor } from "@t3tools/contracts/programs";

interface Task {
  readonly kind: string;
  readonly taskId: string;
}

interface Notice {
  readonly thread: string;
  readonly text: string;
  readonly tasks: ReadonlySet<string>;
  readonly until: number;
}

/** How soon after a close Claude hears that a command ended. */
const NOTICE_MS = 10_000;

// One per live query. Read its authoritative roster (including foreground commands
// moved to the background) instead of maintaining a second task lifecycle.
export class BackgroundCommands {
  private notices: Notice[] = [];
  private roster: ((thread: string) => Iterable<Task>) | undefined;
  private readonly enabled: () => boolean;
  private readonly now: () => number;
  constructor(now: () => number = Date.now, enabled: () => boolean = () => true) {
    this.now = now;
    this.enabled = enabled;
  }

  bind(roster: (thread: string) => Iterable<Task>) {
    this.roster = roster;
  }

  clear() {
    this.roster = undefined;
    this.notices = [];
  }

  close(thread: string, actor: ProgramActor["kind"]) {
    if (actor === "agent" || !this.roster) return;
    const tasks = new Set<string>();
    for (const task of this.roster(thread)) if (task.kind === "command") tasks.add(task.taskId);
    if (!tasks.size) return;
    this.notices.push({
      thread,
      tasks,
      until: this.now() + NOTICE_MS,
      text:
        actor === "user"
          ? "The user closed this program on purpose from the Factory of T3 Code. Leave it closed."
          : "T3 Code closed this program because the agreed time was over. Leave it closed.",
    });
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
