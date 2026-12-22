import { type ComponentType, lazy, Suspense } from "react";

import { RenderErrorBoundary } from "../components/RenderErrorBoundary";
import { preloadChunk } from "../lib/chunkReloadGuard";

/** A lazy part of DevDesk that shows nothing while it is slow, missing or broken. */
export function createIsolatedSlot(load: () => Promise<ComponentType>) {
  const Lazy = lazy(
    () =>
      new Promise<{ default: ComponentType }>((resolve, reject) => {
        // Speculative, because a required chunk that fails to load reloads the whole app.
        preloadChunk(async () => {
          try {
            resolve({ default: await load() });
          } catch (error) {
            reject(error);
            throw error;
          }
        });
      }),
  );
  return function IsolatedSlot() {
    return (
      <RenderErrorBoundary fallback={null}>
        <Suspense fallback={null}>
          <Lazy />
        </Suspense>
      </RenderErrorBoundary>
    );
  };
}

export const SidebarSummarySlot = createIsolatedSlot(() =>
  import("./SidebarSummary").then((module) => module.SidebarSummary),
);
