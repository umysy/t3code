import { scopedThreadKey } from "../lib/scopedEntities";
import { previewTimings } from "./threadOpenTiming";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { useEffect } from "react";
import { AppState } from "react-native";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentThreads } from "../state/threads";

/** Longer than the navigation animation. The detail screen holds the subscription itself by then. */
const BRIDGE_NAVIGATION_MS = 1000;
/** A conversation that is not live by now has a slow connection, which warming would only load more. */
const WARM_WITHIN_MS = 6000;

export function prepareThreadOpen(thread: EnvironmentThreadShell) {
  const { environmentId, id, updatedAt } = thread;
  previewTimings?.open(
    scopedThreadKey(environmentId, id),
    hasUnseenCompletion(thread) ? thread.latestRun?.runId : undefined,
  );
  environmentThreads.noteShellUpdate(appAtomRegistry, environmentId, id, Date.parse(updatedAt));
  // Bridge the navigation animation with the same subscription the detail route will mount.
  const release = appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, id));
  setTimeout(release, BRIDGE_NAVIGATION_MS);
}

function useWarmThread(thread: EnvironmentThreadShell | undefined) {
  const environmentId = thread?.environmentId;
  const id = thread?.id;
  const updatedAt = thread?.updatedAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns a short-lived subscription to the remote thread
  useEffect(() => {
    if (!environmentId || !id || !updatedAt || AppState.currentState !== "active") return;
    environmentThreads.noteShellUpdate(appAtomRegistry, environmentId, id, Date.parse(updatedAt));
    const atom = environmentThreads.stateAtom(environmentId, id);
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      lifecycle.remove();
      unsubscribe();
    };
    const timer = setTimeout(stop, WARM_WITHIN_MS);
    const lifecycle = AppState.addEventListener("change", (state) => {
      if (state !== "active") stop();
    });
    const unsubscribe = appAtomRegistry.subscribe(
      atom,
      (state) => {
        if (
          state._tag === "Failure" ||
          (state._tag === "Success" &&
            (state.value.status === "live" || state.value.status === "deleted"))
        )
          queueMicrotask(stop);
      },
      { immediate: true },
    );
    return stop;
  }, [environmentId, id, updatedAt]);
}

export function useWarmDoneThreads(visible: boolean, threads: readonly EnvironmentThreadShell[]) {
  let first: EnvironmentThreadShell | undefined;
  let second: EnvironmentThreadShell | undefined;
  if (visible) {
    for (const thread of threads) {
      if (!hasUnseenCompletion(thread) || resolveThreadListRowStatus(thread) !== "ready") continue;
      if (!first || thread.updatedAt > first.updatedAt) {
        second = first;
        first = thread;
      } else if (!second || thread.updatedAt > second.updatedAt) {
        second = thread;
      }
    }
  }
  useWarmThread(first);
  useWarmThread(second);
}
