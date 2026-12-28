import * as Fn from "effect/Function";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { useState, useSyncExternalStore } from "react";
import { useEnvironmentQuerySelector } from "../../state/query";

export function subscribeVisibility(refresh: () => void) {
  document.addEventListener("visibilitychange", refresh);
  return () => document.removeEventListener("visibilitychange", refresh);
}
export const visible = () => !document.hidden;

/** Listens only while the page is shown, and keeps what was last seen, with all that is open on it. */
export function useWhileShown<A, E, F extends string = never>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  classify?: (cause: import("effect/Cause").Cause<E>) => F,
) {
  const shown = useSyncExternalStore(subscribeVisibility, visible);
  const query = useEnvironmentQuerySelector(
    shown ? atom : null,
    Fn.identity<AsyncResult.AsyncResult<A, E>>,
  );
  const [last, setLast] = useState<{ value: A | F | "starting" | "failed" }>({ value: "starting" });
  const current =
    query._tag === "Failure"
      ? (classify?.(query.cause) ?? "failed")
      : AsyncResult.getOrElse(query, () => null);
  if (shown && current !== null && current !== last.value) setLast({ value: current });
  return last.value;
}
