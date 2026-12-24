import type * as Electron from "electron";

type Handler = (request: Request) => Promise<Response>;

let app: { readonly scheme: string; readonly handler: Handler } | undefined;

/** Electron registers a scheme per session, so a window with a session of its own needs it again. */
export function rememberAppProtocol(scheme: string, handler: Handler): Handler {
  app = { scheme, handler };
  return handler;
}

export function serveAppIn(session: Electron.Session): void {
  if (app !== undefined) session.protocol.handle(app.scheme, app.handler);
}
