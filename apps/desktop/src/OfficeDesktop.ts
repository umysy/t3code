import type { BrowserWindow } from "electron";

type OfficeHost = Pick<
  typeof import("electron"),
  "app" | "dialog" | "powerMonitor" | "BrowserWindow" | "session"
>;

const configureWindow = (
  origin: string,
  partition: string,
  onInvalidated: () => void,
  { BrowserWindow, session }: OfficeHost,
) => {
  const storage = session.fromPartition(partition, { cache: false });
  const window = new BrowserWindow({
    title: "T3 Code",
    width: 1280,
    height: 840,
    webPreferences: {
      session: storage,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
    },
  });

  const allowNavigation = (event: Electron.Event, destination: string) => {
    if (URL.parse(destination)?.origin !== origin) event.preventDefault();
  };
  window.webContents.on("will-navigate", allowNavigation);
  window.webContents.on("will-redirect", allowNavigation);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  storage.setPermissionRequestHandler((_contents, _permission, acknowledge) => acknowledge(false));
  storage.on("will-download", (event) => event.preventDefault());

  const statusUrl = new URL("/api/auth/session", origin).href;
  let closed = false;
  let check: NodeJS.Timeout | undefined;
  let signedIn = false;
  let loaded = false;
  const scheduleCheck = () => {
    // oxlint-disable-next-line effecttsgo/global-timers -- The temporary window owns this timer outside the desktop Effect runtime.
    check = setTimeout(() => void checkSession(), 1_000);
  };
  async function checkSession() {
    const wasSignedIn = signedIn;
    try {
      const response = await storage.fetch(statusUrl, {
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      });
      const state: unknown = response.ok ? await response.json() : null;
      const officeMode =
        typeof state === "object" &&
        state !== null &&
        "auth" in state &&
        typeof state.auth === "object" &&
        state.auth !== null &&
        "officeSessionRequired" in state.auth &&
        state.auth.officeSessionRequired === true;
      if (closed) return;
      if (!officeMode) {
        if (loaded) {
          onInvalidated();
          return;
        }
        window.setTitle("T3 Code (waiting for a protected office server)");
      } else {
        const authenticated = "authenticated" in state && state.authenticated === true;
        if (!authenticated && wasSignedIn) {
          onInvalidated();
          return;
        }
        if (authenticated) signedIn = true;
        if (!loaded) {
          loaded = true;
          void window.loadURL(origin).catch(() => {
            loaded = false;
          });
        }
      }
    } catch {
      if (wasSignedIn && !closed) {
        onInvalidated();
        return;
      }
    }
    if (!closed) scheduleCheck();
  }

  const loginUrl = new URL("/api/auth/browser-session", origin).href;
  storage.webRequest.onCompleted((details) => {
    if (
      details.url === loginUrl &&
      details.method === "POST" &&
      details.statusCode >= 200 &&
      details.statusCode < 300
    ) {
      signedIn = true;
    }
  });
  window.once("closed", () => {
    closed = true;
    clearTimeout(check);
    storage.webRequest.onCompleted(null);
    void storage.closeAllConnections().catch(() => undefined);
    void storage.clearStorageData().catch(() => undefined);
  });
  void checkSession();
  return window;
};

export async function runOfficeDesktop(
  setting: string,
  platform: NodeJS.Platform,
  host: OfficeHost,
): Promise<void> {
  const { app, dialog, powerMonitor } = host;
  const url = URL.parse(setting);
  if (
    platform !== "win32" ||
    url?.protocol !== "https:" ||
    url.href !== new URL("/", url.origin).href ||
    url.username ||
    url.password
  ) {
    await app.whenReady();
    dialog.showErrorBox("T3 Code", "Office mode requires Windows and a trusted HTTPS origin.");
    app.exit(1);
    return;
  }

  let window: BrowserWindow | undefined;
  let locked = false;
  let replacing = false;
  let nextPartition = 0;
  const hideWindow = () => {
    const current = window;
    window = undefined;
    current?.destroy();
  };
  const showWindow = () => {
    if (locked || window !== undefined) return;
    const next = configureWindow(
      url.origin,
      "office-" + nextPartition++,
      () => {
        replacing = true;
        hideWindow();
        showWindow();
        replacing = false;
      },
      host,
    );
    window = next;
    next.once("closed", () => {
      if (window === next) window = undefined;
    });
  };

  await app.whenReady();
  app.on("window-all-closed", () => {
    if (!locked && !replacing && window === undefined) app.quit();
  });
  powerMonitor.on("lock-screen", () => {
    locked = true;
    hideWindow();
  });
  powerMonitor.on("unlock-screen", () => {
    locked = false;
    showWindow();
  });
  locked = powerMonitor.getSystemIdleState(1) === "locked";
  showWindow();
}
