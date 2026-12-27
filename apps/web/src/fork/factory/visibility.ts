import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { useState, useSyncExternalStore } from "react";
import { useEnvironmentQuery } from "../../state/query";

export function subscribeVisibility(refresh: () => void) {
  document.addEventListener("visibilitychange", refresh);
  return () => document.removeEventListener("visibilitychange", refresh);
}
export const visible = () => !document.hidden;

/** Listens only while the page is shown, and keeps what was last seen, with all that is open on it. */
export function useWhileShown<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const shown = useSyncExternalStore(subscribeVisibility, visible);
  const query = useEnvironmentQuery(shown ? atom : null);
  const [last, setLast] = useState<{ value: A | "starting" | "failed" }>({ value: "starting" });
  const current = query.error ? "failed" : query.data;
  if (shown && current !== null && current !== last.value) setLast({ value: current });
  return last.value;
}
