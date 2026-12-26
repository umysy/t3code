import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { SYSTEM_RESUME_CHANNEL } from "../../ipc/channels.ts";
import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as Channels from "./channels.ts";
import { DeviceKeyStore } from "./DeviceKeyStore.ts";
import { MemoryWindow } from "./MemoryWindow.ts";
import { followPresence } from "./presence.ts";

const Appearance = Schema.Record(Schema.String, Schema.String);
const Hosts = Schema.Struct({
  known: Schema.Array(Schema.String),
  required: Schema.Array(Schema.String),
  notRequired: Schema.Array(Schema.String),
});

/** Answers the app window, and replaces it when Windows locks or the computer sleeps. */
const install = Effect.gen(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const memoryWindow = yield* MemoryWindow;
  const deviceKeys = yield* DeviceKeyStore;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const backends = yield* DesktopBackendPool.DesktopBackendPool;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  /** The T3 servers this app runs itself, as host:port. */
  const ownServers = backends.list.pipe(
    Effect.flatMap(Effect.forEach(({ currentConfig }) => currentConfig)),
    Effect.map(
      (configs) =>
        new Set(
          configs.flatMap(Option.match({ onNone: () => [], onSome: (c) => [c.httpBaseUrl.host] })),
        ),
    ),
  );

  const replaceWindow = electronWindow.main.pipe(
    Effect.flatMap((window) => memoryWindow.replaceWindow(window, desktopWindow.ensureMain)),
    Effect.catch((error) => Effect.logError("Could not open the window again", error)),
  );

  yield* ipc.handleSync(
    DesktopIpc.makeSyncIpcMethod({
      channel: Channels.START_CHANNEL,
      result: Schema.Struct({
        active: Schema.Boolean,
        eraseFailed: Schema.Boolean,
        appearance: Appearance,
      }),
      handler: () =>
        Effect.sync(() => ({
          active: memoryWindow.isActive(),
          eraseFailed: memoryWindow.eraseFailed(),
          appearance: memoryWindow.appearance(),
        })),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.KEEP_APPEARANCE_CHANNEL,
      payload: Appearance,
      result: Schema.Void,
      handler: memoryWindow.keepAppearance,
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SET_HOSTS_CHANNEL,
      payload: Hosts,
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.memoryWindow.setHosts")(function* (hosts) {
        const needed = yield* memoryWindow.setHosts(hosts);
        // The window that asked goes away, so it cannot wait for the answer.
        if (needed && !memoryWindow.isActive() && !memoryWindow.isChangingWindows()) {
          runFork(replaceWindow);
        }
      }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GET_DEVICE_KEY_CHANNEL,
      payload: Schema.Void,
      result: Schema.NullOr(Schema.String),
      handler: () => Effect.map(deviceKeys.get, Option.getOrNull),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.SET_DEVICE_KEY_CHANNEL,
      payload: Schema.String,
      result: Schema.Void,
      handler: deviceKeys.set,
    }),
  );

  yield* followPresence({
    powerMonitor,
    onOpenedAgain: (listener) => electronApp.on("second-instance", listener),
    leave: Effect.gen(function* () {
      if (!memoryWindow.isActive()) return;
      memoryWindow.leave(yield* ownServers);
      yield* replaceWindow;
    }),
    back: Effect.gen(function* () {
      yield* memoryWindow.back;
      // The hidden window reached nobody. This makes it try again now instead of after a delay.
      const window = yield* electronWindow.main;
      if (Option.isSome(window)) window.value.webContents.send(SYSTEM_RESUME_CHANNEL);
    }),
  });
}).pipe(Effect.withSpan("desktop.memoryWindow.install"));

export const layer = Layer.effectDiscard(install);
