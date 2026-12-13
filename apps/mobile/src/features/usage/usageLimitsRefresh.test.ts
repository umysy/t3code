import { EnvironmentId } from "@t3tools/contracts";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return state.phase;
    },
    addEventListener: (_event: string, listener: (phase: string) => void) => {
      state.change = listener;
      return {
        remove: () => {
          state.change = undefined;
        },
      };
    },
  },
}));

type RefreshResult = AsyncResult.AsyncResult<void, string>;

const state = vi.hoisted(() => ({
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
  phase: "active",
  change: undefined as ((phase: string) => void) | undefined,
  fresh: [] as Array<boolean | undefined>,
}));
vi.mock("../../state/server", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      refreshProviders: {
        label: "refresh providers",
        run: (
          _registry: unknown,
          input: {
            readonly environmentId: string;
            readonly input?: { readonly limitsOnly?: boolean; readonly fresh?: boolean };
          },
        ) => {
          expect(input.input?.limitsOnly).toBe(true);
          state.fresh.push(input.input?.fresh);
          return Effect.promise(() => state.refresh(input.environmentId)).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.void,
            ),
          );
        },
      },
    },
  };
});

import {
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
} from "./usageLimitsRefresh";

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
