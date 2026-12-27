import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { createLimitsRefresh } from "@t3tools/client-runtime/fork/usageRefresh";
function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : (JSON.parse(key) as string[]).map((id) => EnvironmentId.make(id));
}

type RefreshResult = AsyncResult.AsyncResult<void, string>;

const state = {
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
  phase: "active",
  change: undefined as ((phase: string) => void) | undefined,
  fresh: [] as Array<boolean | undefined>,
};
const { refreshEnvironmentLimits, limitsRefreshFailuresAtom, limitsAutoRefreshSetAtom } =
  createLimitsRefresh(
    "mobile",
    splitEnvironmentIds,
    {
      active: () => state.phase === "active",
      subscribe: (change) => {
        state.change = change;
        return () => {
          state.change = undefined;
        };
      },
    },
    (_registry, environmentId, fresh) => {
      state.fresh.push(fresh);
      return state.refresh(environmentId);
    },
  );
const success: RefreshResult = AsyncResult.success(undefined);
const failure: RefreshResult = AsyncResult.failure(Cause.fail("offline"));

function setup(refresh: (environmentId: string) => Promise<RefreshResult>) {
  state.fresh.length = 0;
  state.refresh = refresh;
  const registry = AtomRegistry.make();
  return {
    registry,
    failures: (ids: readonly EnvironmentId[]) => {
      const atom = limitsRefreshFailuresAtom(environmentIdsKey(ids));
      registry.mount(atom);
      return registry.get(atom);
    },
  };
}

it("retries a failed refresh and throttles only after success", async () => {
  const a = EnvironmentId.make("mobile-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([]);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([]);
  expect(state.fresh).toEqual([true, false, true]);
});

it("refreshes while visible, skips background ticks and resumes after the cooldown", async () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers({ now: 1000 });
  const id = EnvironmentId.make("visible-mobile-usage");
  const read = vi.fn(() => Promise.resolve(success));
  const { registry } = setup(read);
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.mount(limitsAutoRefreshSetAtom(environmentIdsKey([id])));
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60000);
  expect(read).toHaveBeenCalledTimes(2);
  const change = (phase: string) => {
    state.phase = phase;
    state.change?.(phase);
  };
  change("background");
  await vi.advanceTimersByTimeAsync(120000);
  expect(read).toHaveBeenCalledTimes(2);
  change("active");
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(3);
  change("background");
  change("active");
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(3);
});
