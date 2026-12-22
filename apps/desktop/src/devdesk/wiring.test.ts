// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- The preload reads the platform, and the main process a real record.
// oxlint-disable t3code/no-mock-soup-in-tests -- Electron and the program are the two ends of the way; everything between them is real.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import type { DesktopBridge } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { it } from "@effect/vitest";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => unknown>(),
  exposed: {} as Record<string, unknown>,
  page: null as unknown,
}));
const spawn = vi.hoisted(() => vi.fn());

// Both sides of the real IPC: what the preload invokes is what the main process has registered.
vi.mock("electron", () => ({
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  contextBridge: {
    exposeInMainWorld: (name: string, api: unknown) => void (electron.exposed[name] = api),
  },
  ipcRenderer: {
    invoke: async (channel: string, raw: unknown) => {
      // The preload also reports other things of its page, which this window does not have.
      if (!channel.startsWith("desktop:devdesk-")) return undefined;
      const handler = electron.handlers.get(channel);
      if (handler === undefined) throw new Error(`No handler registered for '${channel}'`);
      return handler({ sender: electron.page }, raw === undefined ? raw : structuredClone(raw));
    },
    sendSync: () => null,
    on: () => {},
    removeListener: () => {},
  },
  webFrame: {},
  webUtils: {},
}));
vi.mock("@clerk/electron/preload", () => ({ exposeClerkBridge: () => {} }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn,
}));
// What the page draws with is not part of the way to DevDesk.
vi.mock("../../../web/src/components/ui/toast.tsx", () => ({}));
vi.mock("../../../web/src/hooks/useCopyToClipboard.ts", () => ({}));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import * as LoopbackTunnel from "../preview/LoopbackTunnel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";

/** The page's own module. Its types stay out of this package. */
interface Page {
  readonly devDeskMenuItems: (
    projects: ReadonlyArray<object>,
    m: (text: string) => string,
  ) => ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly openDevDeskMenuItem: (projects: ReadonlyArray<object>, id: string) => boolean;
}
const pageModule = NodeURL.pathToFileURL(
  NodePath.resolve(import.meta.dirname, "../../../web/src/devdesk/openDevDesk.ts"),
).href;

let directory: string;
beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devdesk-wiring-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

it.effect.runIf(process.platform === "win32")(
  "leads from the project menu through preload and IPC to the installed program",
  () =>
    Effect.gen(function* () {
      const program = NodePath.join(directory, "devdesk-desktop.exe");
      NodeFS.writeFileSync(program, "");
      NodeFS.mkdirSync(NodePath.join(directory, "DevDesk"));
      NodeFS.writeFileSync(
        NodePath.join(directory, "DevDesk", "install.json"),
        JSON.stringify({ version: 1, program, launch: { min: 1, max: 1 } }),
      );
      const stdout = new NodeStream.PassThrough();
      spawn.mockReturnValue(
        Object.assign(new NodeEvents.EventEmitter(), { pid: 1, stdout, unref: () => {} }),
      );
      electron.page = Object.assign(new NodeEvents.EventEmitter(), { isDestroyed: () => false });

      // The main process registers everything it has, as at its start.
      const quiet = new Proxy({}, { get: () => () => Effect.void });
      const ipc = DesktopIpc.make(
        {
          handle: (channel, listener) => void electron.handlers.set(channel, listener as never),
          removeHandler: (channel) => void electron.handlers.delete(channel),
          on: () => {},
          removeAllListeners: () => {},
        },
        () => Effect.succeed(true),
      );
      const services = Context.make(DesktopIpc.DesktopIpc, ipc).pipe(
        Context.add(DesktopEnvironment.DesktopEnvironment, { platform: "win32" } as never),
        Context.add(DesktopManagedPolicy.DesktopManagedPolicy, {
          read: Effect.succeed(null),
        } as never),
        Context.add(ElectronApp.ElectronApp, quiet as never),
        Context.add(ElectronWindow.ElectronWindow, quiet as never),
        Context.add(LoopbackTunnel.LoopbackTunnel, quiet as never),
        Context.add(PreviewManager.PreviewManager, quiet as never),
        Context.add(DesktopShellEnvironment.DesktopShellEnvironment, quiet as never),
        Context.add(HostProcess.Environment, { LOCALAPPDATA: directory }),
      );
      // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- The handlers of the other channels never run here, so their services stay out.
      const install = installDesktopIpcHandlers() as Effect.Effect<void, never, Scope.Scope>;
      yield* install.pipe(Effect.provideContext(services));

      yield* Effect.promise(async () => {
        const target = Object.assign(new EventTarget(), {
          documentElement: { style: {} },
          fullscreenElement: null,
        });
        vi.stubGlobal("window", target);
        vi.stubGlobal("document", target);
        vi.stubGlobal("__T3CODE_BUILD_CONNECT_CONFIG__", null);
        await import("../preload.ts");
        const { desktopBridge } = electron.exposed as { desktopBridge: DesktopBridge };
        Object.assign(target, { desktopBridge });
        await expect(desktopBridge.devdesk?.status?.()).resolves.toBe("ready");

        const { devDeskMenuItems, openDevDeskMenuItem } = (await import(
          /* @vite-ignore */ pageModule
        )) as Page;
        const projects = [
          { environmentId: "env-1", id: "alpha", title: "Alpha", workspaceRoot: "C:\\alpha" },
        ];
        const [entry] = devDeskMenuItems(projects, (text) => text);
        expect(openDevDeskMenuItem(projects, entry!.id)).toBe(true);
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
        const request = {
          version: 1,
          target: { kind: "project", environmentId: "env-1", projectId: "alpha" },
        };
        expect(spawn.mock.calls[0]?.slice(0, 2)).toEqual([
          program,
          ["--open", JSON.stringify(request)],
        ]);
        stdout.end('{"version":1,"result":"accepted"}\n');
      });
    }),
);
