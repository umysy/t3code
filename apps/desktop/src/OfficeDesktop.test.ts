import { app, BrowserWindow, powerMonitor, session } from "electron";
import { expect, it, vi } from "vite-plus/test";

import { runOfficeDesktop } from "./OfficeDesktop.ts";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    app: Object.assign(new EventEmitter(), {
      whenReady: async () => undefined,
      quit: vi.fn(),
    }),
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" }),
    BrowserWindow: vi.fn(
      class extends EventEmitter {
        webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
        loadURL = vi.fn(async () => undefined);
        setTitle = vi.fn();
        destroy = vi.fn(() => this.emit("closed"));
      },
    ),
    session: {
      fromPartition: vi.fn(() => ({
        fetch: vi.fn(async () =>
          Response.json({
            authenticated: true,
            auth: { officeSessionRequired: true },
          }),
        ),
        setPermissionRequestHandler: vi.fn(),
        on: vi.fn(),
        webRequest: { onCompleted: vi.fn() },
        closeAllConnections: vi.fn(async () => undefined),
        clearStorageData: vi.fn(async () => undefined),
      })),
    },
  };
});

it("keeps the office window on minimize and replaces its temporary profile after lock or connection loss", async () => {
  vi.useFakeTimers();
  try {
    await runOfficeDesktop("https://office.example.test", "win32");
    await vi.advanceTimersByTimeAsync(0);
    const [firstWindow] = vi.mocked(BrowserWindow).mock.instances;
    const [firstSession] = vi.mocked(session.fromPartition).mock.results;
    expect(firstWindow?.loadURL).toHaveBeenCalledWith("https://office.example.test");
    firstWindow?.emit("minimize");
    expect(firstWindow?.destroy).not.toHaveBeenCalled();

    powerMonitor.emit("lock-screen");
    expect(firstWindow?.destroy).toHaveBeenCalledOnce();
    expect(firstSession?.value.clearStorageData).toHaveBeenCalledOnce();
    app.emit("window-all-closed");
    expect(app.quit).not.toHaveBeenCalled();
    powerMonitor.emit("unlock-screen");
    await vi.advanceTimersByTimeAsync(0);

    const secondWindow = vi.mocked(BrowserWindow).mock.instances[1];
    const secondSession = vi.mocked(session.fromPartition).mock.results[1]?.value;
    expect(secondWindow?.loadURL).toHaveBeenCalledWith("https://office.example.test");

    // Suspend clears the window even if Windows resumes without locking.
    powerMonitor.emit("suspend");
    expect(secondWindow?.destroy).toHaveBeenCalledOnce();
    expect(secondSession!.clearStorageData).toHaveBeenCalledOnce();
    app.emit("window-all-closed");
    expect(app.quit).not.toHaveBeenCalled();
    powerMonitor.emit("resume");
    await vi.advanceTimersByTimeAsync(0);

    const thirdWindow = vi.mocked(BrowserWindow).mock.instances[2];
    const thirdSession = vi.mocked(session.fromPartition).mock.results[2]?.value;
    expect(thirdWindow?.loadURL).toHaveBeenCalledWith("https://office.example.test");

    // A single transient network failure does not destroy the window.
    vi.mocked(thirdSession!.fetch).mockRejectedValueOnce(new Error("Transient timeout"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(thirdWindow?.destroy).not.toHaveBeenCalled();

    // Three consecutive transport failures replace the temporary profile.
    vi.mocked(thirdSession!.fetch)
      .mockRejectedValueOnce(new Error("Network disconnected"))
      .mockRejectedValueOnce(new Error("Network disconnected"))
      .mockRejectedValueOnce(new Error("Network disconnected"));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(thirdWindow?.destroy).toHaveBeenCalledOnce();
    expect(thirdSession!.clearStorageData).toHaveBeenCalledOnce();
    const partitions = vi.mocked(session.fromPartition).mock.calls.map(([partition]) => partition);
    expect(partitions).toHaveLength(4);
    expect(new Set(partitions).size).toBe(4);
    expect(partitions.every((partition) => !partition.startsWith("persist:"))).toBe(true);
    vi.mocked(BrowserWindow).mock.instances[3]?.destroy();
  } finally {
    vi.useRealTimers();
  }
});
