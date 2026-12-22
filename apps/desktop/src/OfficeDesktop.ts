import { app, BrowserWindow, dialog, powerMonitor, session } from "electron";

const configureWindow = (origin: string, partition: string, onInvalidated: () => void) => {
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
  const maxConsecutiveTransportFailures = 3;
  let closed = false;
  let check: NodeJS.Timeout | undefined;
  let signedIn = false;
  let loaded = false;
  let consecutiveTransportFailures = 0;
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
      if (closed) return;
      if (!response.ok) {
        if (wasSignedIn && ++consecutiveTransportFailures >= maxConsecutiveTransportFailures) {
          onInvalidated();
          return;
        }
        scheduleCheck();
        return;
      }
      consecutiveTransportFailures = 0;
      const state: unknown = await response.json();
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
        if (++consecutiveTransportFailures >= maxConsecutiveTransportFailures) {
          onInvalidated();
          return;
        }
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

export async function runOfficeDesktop(setting: string, platform: NodeJS.Platform): Promise<void> {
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
  let suspended = false;
  let replacing = false;
  let nextPartition = 0;
  const hideWindow = () => {
    const current = window;
    window = undefined;
    current?.destroy();
  };
  const showWindow = () => {
    if (locked || suspended || window !== undefined) return;
    const next = configureWindow(url.origin, "office-" + nextPartition++, () => {
      replacing = true;
      hideWindow();
      showWindow();
      replacing = false;
    });
    window = next;
    next.once("closed", () => {
      if (window === next) window = undefined;
    });
  };

  await app.whenReady();
  app.on("window-all-closed", () => {
    if (!locked && !suspended && !replacing && window === undefined) app.quit();
  });
  powerMonitor.on("lock-screen", () => {
    locked = true;
    hideWindow();
  });
  powerMonitor.on("unlock-screen", () => {
    locked = false;
    showWindow();
  });
  powerMonitor.on("suspend", () => {
    suspended = true;
    hideWindow();
  });
  powerMonitor.on("resume", () => {
    suspended = false;
    locked = powerMonitor.getSystemIdleState(1) === "locked";
    showWindow();
  });
  locked = powerMonitor.getSystemIdleState(1) === "locked";
  showWindow();
}
