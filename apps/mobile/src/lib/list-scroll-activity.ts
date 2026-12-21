import * as Effect from "effect/Effect";

const DEFAULT_SCROLL_OWNER = {};
const activeScrollers = new Set<object>();
const idleListeners = new Set<() => void>();

export function isListScrolling(): boolean {
  return activeScrollers.size > 0;
}

export function setListScrolling(scrolling: boolean, owner: object = DEFAULT_SCROLL_OWNER): void {
  if (scrolling) {
    activeScrollers.add(owner);
    return;
  }
  if (!activeScrollers.delete(owner) || activeScrollers.size > 0) {
    return;
  }
  if (idleListeners.size === 0) return;
  const waiters = Array.from(idleListeners);
  for (const notify of waiters) {
    notify();
  }
}

export function subscribeScrollIdle(listener: () => void): () => void {
  idleListeners.add(listener);
  return () => {
    idleListeners.delete(listener);
  };
}

export const waitUntilScrollIdle: Effect.Effect<void> = Effect.suspend(() => {
  if (!isListScrolling()) return Effect.void;
  return Effect.callback<void>((resume) => {
    const unsubscribe = subscribeScrollIdle(() => {
      unsubscribe();
      resume(Effect.void);
    });
    return Effect.sync(unsubscribe);
  });
});
