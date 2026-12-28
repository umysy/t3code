import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WindowsAgentJob } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import type { CliCaller, CliPeer, Sample } from "../ports.ts";
import type { Native } from "./native.ts";

const lost = { kind: "unknown", why: "process" } as const;
const unread = { kind: "unknown", why: "sessions" } as const;

export function windowsCaller(
  native: Native,
  jobs: () => readonly WindowsAgentJob[],
  sample: Effect.Effect<Sample>,
  command: (pid: number, created: bigint) => ThreadId | null,
) {
  return Effect.fn("Programs.windowsCaller")(
    function* (peer: CliPeer): Effect.fn.Return<CliCaller> {
      const pid = native.peerPid(peer);
      if (!pid) return lost;
      const handle = native.acquire(pid, false);
      if (!handle) return lost;
      return yield* Effect.gen(function* (): Effect.gen.Return<CliCaller> {
        const created = handle.times()?.created;
        if (!created || !handle.matchesPid(pid) || !handle.alive()) return lost;
        const membership = () => {
          const all = jobs();
          if (all.some((j) => !j.pids)) return null;
          return all.filter((j) => j.pids?.includes(pid));
        };
        const before = membership();
        if (!before) return unread;
        if (!before.length) return { kind: "unknown", why: "outside-job" };
        const result = yield* sample;
        const after = membership();
        if (
          result.coverage !== "ready" ||
          result.unread?.size ||
          !after ||
          before.length !== after.length ||
          before[0]?.unit !== after[0]?.unit
        )
          return unread;
        if (native.peerPid(peer) !== pid || handle.times()?.created !== created || !handle.alive())
          return lost;
        // In a shared job even a direct shell can change its thread marks before the first sample.
        const threadId = after.length === 1 && !after[0]?.shared && command(pid, created);
        if (!threadId) return { kind: "unknown", why: "thread" };
        return { kind: "agent", threadId };
      }).pipe(Effect.ensuring(Effect.sync(handle.close)));
    },
    Effect.catchCause(() => Effect.succeed(lost)),
  );
}
