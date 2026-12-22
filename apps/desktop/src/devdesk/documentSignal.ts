export type Renderer = Pick<Electron.WebContents, "on" | "removeListener" | "isDestroyed">;
const documents = new WeakMap<Renderer, AbortSignal>();

/** Aborts when the page that asked is reloaded, closed or gone: nobody waits for the answer then. */
export function documentSignal(renderer: Renderer | undefined): AbortSignal {
  if (renderer === undefined) return new AbortController().signal;
  const existing = documents.get(renderer);
  if (existing !== undefined) return existing;
  if (renderer.isDestroyed()) return AbortSignal.abort();
  const controller = new AbortController();
  const end = () => {
    documents.delete(renderer);
    renderer.removeListener("did-navigate", end);
    renderer.removeListener("render-process-gone", end);
    renderer.removeListener("destroyed", end);
    controller.abort();
  };
  renderer.on("did-navigate", end);
  renderer.on("render-process-gone", end);
  renderer.on("destroyed", end);
  documents.set(renderer, controller.signal);
  return controller.signal;
}
