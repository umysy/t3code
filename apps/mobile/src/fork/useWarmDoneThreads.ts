import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState } from "react";

import { isAppActive, subscribeAppState } from "../lib/appState";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "../state/atom-registry";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "../state/pending-thread-creation";
import { environmentPresentations } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { threadOutboxManager } from "../state/thread-outbox";
import { threadEnvironment, unconfirmedEnvironmentAtom } from "../state/threads";
import { noteIdlePage, recentDoneThreads } from "./doneThreads";

// Include time queued behind the idle saver in the bounded snapshot loader's six-second budget.
const WARM_WITHIN_MS = 6_000;

const readyAtom = Atom.family((id: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.connectionPhaseAtom(id)) === "connected" &&
      get(environmentShell.stateValueAtom(id)).status === "live" &&
      !get(unconfirmedEnvironmentAtom(id)),
  ),
);

async function warm(
  thread: EnvironmentThreadShell,
  pending: Map<EnvironmentThreadShell, AbortController>,
) {
  const controller = new AbortController();
  pending.set(thread, controller);
  const timer = setTimeout(() => controller.abort(), WARM_WITHIN_MS);
  await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.saveLatestPage,
    { environmentId: thread.environmentId, input: { threadId: thread.id } },
    { signal: controller.signal, reportFailure: false },
  );
  clearTimeout(timer);
  if (pending.get(thread) !== controller) return;
  pending.delete(thread);
  noteIdlePage(thread);
}

export function useWarmDoneThreads(
  visible: boolean,
  threads: readonly EnvironmentThreadShell[],
  selectedKey: string | null,
) {
  const [listed] = useState(() => Atom.make<readonly EnvironmentThreadShell[]>([]));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shares filtered rows with the page saver without rendering on connection changes
  useEffect(() => {
    if (visible) appAtomRegistry.set(listed, threads);
  }, [listed, threads, visible]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels queued and running page loads as soon as the list leaves the foreground
  useEffect(() => {
    if (!visible) return;
    const active = Atom.make(isAppActive());
    const pages = Atom.make((get) => {
      const rows = get(listed);
      if (!get(active)) return [];
      return recentDoneThreads(
        rows,
        selectedKey,
        (thread) =>
          get(readyAtom(thread.environmentId)) &&
          selectThreadCreationDetail({
            threadRef: thread,
            threadKey: scopedThreadKey(thread.environmentId, thread.id),
            queuedMessagesByThreadKey: get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
            outcomes: get(pendingThreadCreationOutcomesAtom),
          }).detailRef !== null,
      );
    });
    const pending = new Map<EnvironmentThreadShell, AbortController>();
    const update = (next: readonly EnvironmentThreadShell[]) => {
      for (const [thread, controller] of pending) {
        if (next.includes(thread)) continue;
        controller.abort();
        pending.delete(thread);
      }
      for (const thread of next) {
        if (!pending.has(thread)) void warm(thread, pending);
      }
    };
    const unsubscribe = appAtomRegistry.subscribe(pages, update, { immediate: true });
    const remove = subscribeAppState(() => appAtomRegistry.set(active, isAppActive()));
    return () => {
      remove();
      unsubscribe();
      update([]);
    };
  }, [listed, selectedKey, visible]);
}
