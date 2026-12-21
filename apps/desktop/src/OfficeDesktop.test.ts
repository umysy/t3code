import * as NodeEvents from "node:events";
import { expect, it, vi } from "vite-plus/test";

import { runOfficeDesktop } from "./OfficeDesktop.ts";

function createOfficeHost() {
  return {
    app: Object.assign(new NodeEvents.EventEmitter(), {
      whenReady: async () => undefined,
      quit: vi.fn(),
    }),
    powerMonitor: Object.assign(new NodeEvents.EventEmitter(), {
      getSystemIdleState: () => "active",
    }),
    BrowserWindow: vi.fn(
      class extends NodeEvents.EventEmitter {
        webContents = Object.assign(new NodeEvents.EventEmitter(), {
          setWindowOpenHandler: vi.fn(),
        });
        loadURL = vi.fn(async () => undefined);
        setTitle = vi.fn();
        destroy = vi.fn(() => this.emit("closed"));
      },
    ),
    session: {
      fromPartition: vi.fn((_partition: string) => ({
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
}

it("keeps the office window on minimize and replaces its temporary profile after lock or connection loss", async () => {
  vi.useFakeTimers();
  try {
    const host = createOfficeHost();
    const { app, BrowserWindow, powerMonitor, session } = host;
    await runOfficeDesktop(
      "https://office.example.test",
      "win32",
      host as unknown as Parameters<typeof runOfficeDesktop>[2],
    );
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
    vi.mocked(secondSession!.fetch).mockRejectedValueOnce(new Error("Network disconnected"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(secondWindow?.destroy).toHaveBeenCalledOnce();
    expect(secondSession!.clearStorageData).toHaveBeenCalledOnce();
    const partitions = vi.mocked(session.fromPartition).mock.calls.map(([partition]) => partition);
    expect(partitions).toHaveLength(3);
    expect(new Set(partitions).size).toBe(3);
    expect(partitions.every((partition) => !partition.startsWith("persist:"))).toBe(true);
    vi.mocked(BrowserWindow).mock.instances[2]?.destroy();
  } finally {
    vi.useRealTimers();
  }
});
