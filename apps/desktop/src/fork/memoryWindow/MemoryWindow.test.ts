import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { MemoryWindow, layerWithSessions } from "./MemoryWindow.ts";

type RequestFilter = (
  details: { readonly url: string },
  answer: (response: { readonly cancel?: boolean }) => void,
) => void;

function fakeSession(name: string) {
  let filter: RequestFilter | undefined;
  const erased = vi.fn(async () => undefined);
  const session = {
    closeAllConnections: async () => undefined,
    clearStorageData: erased,
    clearCache: async () => undefined,
    clearCodeCaches: async () => undefined,
    getUserAgent: () => "app",
    setUserAgent: () => undefined,
    webRequest: { onBeforeRequest: (_urls: unknown, next: RequestFilter) => (filter = next) },
  };
  return {
    name,
    erased,
    session: session as unknown as Electron.Session,
    reaches: (url: string) => {
      let reached: boolean | undefined;
      filter?.({ url }, ({ cancel }) => (reached = cancel !== true));
      return reached;
    },
  };
}

/** One start of the app per call, on the same home directory. */
const withApp = <A, E>(
  baseDir: string,
  use: (app: {
    readonly memoryWindow: MemoryWindow;
    readonly disk: ReturnType<typeof fakeSession>;
    readonly inMemory: ReadonlyArray<ReturnType<typeof fakeSession>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.suspend(() => {
    const disk = fakeSession("disk");
    const inMemory: Array<ReturnType<typeof fakeSession>> = [];
    const layer = layerWithSessions({
      defaultSession: disk.session,
      fromPartition: (partition) => {
        assert.isFalse(partition.startsWith("persist:"));
        assert.notInclude(
          inMemory.map(({ name }) => name),
          partition,
        );
        const next = fakeSession(partition);
        inMemory.push(next);
        return next.session;
      },
    });
    return Effect.flatMap(MemoryWindow, (memoryWindow) =>
      use({ memoryWindow, disk, inMemory }),
    ).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(
      DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: baseDir,
        platform: "win32",
        processArch: "x64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(Layer.provide(DesktopConfig.layerTest({ T3CODE_HOME: baseDir }))),
    ),
  );

const inTemporaryHome = <A, E, R>(use: (baseDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* use(yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-window-test-" }));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const fakeWindow = (url: string) => {
  const destroy = vi.fn();
  const window = { isDestroyed: () => false, destroy, webContents: { getURL: () => url } };
  return { destroy, window: Option.some(window as unknown as Electron.BrowserWindow) };
};

const wanted = { known: ["server", "home"], required: ["server"], notRequired: [] };

describe("MemoryWindow", () => {
  it.effect(
    "moves off the disk for the first machine that wants a code, and back after the last",
    () =>
      inTemporaryHome((home) =>
        Effect.gen(function* () {
          yield* withApp(home, ({ memoryWindow, disk }) =>
            Effect.gen(function* () {
              assert.isUndefined(yield* memoryWindow.openSession);
              yield* memoryWindow.keepAppearance({
                "t3code:theme": "dark",
                "t3code:composer-drafts:v1": "a draft",
              });
              assert.isTrue(yield* memoryWindow.setHosts(wanted));
              assert.strictEqual(disk.erased.mock.calls.length, 0);
            }),
          );
          yield* withApp(home, ({ memoryWindow, disk, inMemory }) =>
            Effect.gen(function* () {
              assert.strictEqual(yield* memoryWindow.openSession, inMemory[0]?.session);
              assert.strictEqual(disk.erased.mock.calls.length, 1);
              assert.deepStrictEqual(memoryWindow.appearance(), { "t3code:theme": "dark" });
              // Nobody heard from the server yet, so it still counts.
              assert.isTrue(
                yield* memoryWindow.setHosts({ ...wanted, required: [], notRequired: ["home"] }),
              );
              yield* memoryWindow.openSession;
              assert.strictEqual(disk.erased.mock.calls.length, 1);
              assert.isFalse(yield* memoryWindow.setHosts({ ...wanted, known: [], required: [] }));
              assert.isTrue(memoryWindow.isActive());
              assert.isUndefined(yield* memoryWindow.openSession);
            }),
          );
          // The ordinary window wrote to the disk again.
          yield* withApp(home, ({ memoryWindow, disk }) =>
            Effect.gen(function* () {
              yield* memoryWindow.setHosts(wanted);
              yield* memoryWindow.openSession;
              assert.strictEqual(disk.erased.mock.calls.length, 1);
            }),
          );
        }),
      ),
  );

  it.effect("says when the disk could not be erased, until a later window managed to", () =>
    inTemporaryHome((home) =>
      withApp(home, ({ memoryWindow, disk }) =>
        Effect.gen(function* () {
          yield* memoryWindow.setHosts(wanted);
          disk.erased.mockRejectedValueOnce(new Error("in use"));
          yield* memoryWindow.openSession;
          assert.isTrue(memoryWindow.isActive());
          assert.isTrue(memoryWindow.eraseFailed());
          yield* memoryWindow.openSession;
          assert.isFalse(memoryWindow.eraseFailed());
        }),
      ),
    ),
  );

  it.effect("stays off the disk when it cannot read which machines want a code", () =>
    inTemporaryHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
        yield* fs.writeFileString(`${home}/userdata/memory-window.json`, "{");
        yield* withApp(home, ({ memoryWindow, inMemory }) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* memoryWindow.openSession, inMemory[0]?.session);
          }),
        );
      }),
    ),
  );

  it.effect("drops everything when the person leaves, and shows the same thread on return", () =>
    inTemporaryHome((home) =>
      withApp(home, ({ memoryWindow, inMemory }) =>
        Effect.gen(function* () {
          yield* memoryWindow.setHosts(wanted);
          yield* memoryWindow.openSession;
          const preview = fakeSession("preview");
          memoryWindow.forgetWithWindow(preview.session);
          assert.strictEqual(memoryWindow.startUrl("t3code://app/"), "t3code://app/");
          assert.isTrue(inMemory[0]?.reaches("https://server.example/api"));

          const old = fakeWindow("t3code://app/?secret=1#/server/thread-1?search=words");
          const opening = yield* Deferred.make<void>();
          memoryWindow.leave(new Set(["127.0.0.1:3773"]));
          yield* memoryWindow.replaceWindow(
            old.window,
            Effect.gen(function* () {
              assert.strictEqual(old.destroy.mock.calls.length, 1);
              assert.isTrue(memoryWindow.isChangingWindows());
              yield* memoryWindow.openSession;
              yield* Deferred.succeed(opening, undefined);
            }),
          );
          yield* Deferred.await(opening);
          assert.isFalse(memoryWindow.isChangingWindows());
          assert.strictEqual(inMemory[0]?.erased.mock.calls.length, 1);
          assert.strictEqual(preview.erased.mock.calls.length, 1);
          assert.strictEqual(inMemory[1]?.erased.mock.calls.length, 0);

          const reached = () =>
            [
              "https://server.example/api",
              "wss://server.example/ws",
              "http://127.0.0.1:45000/tunnel",
              "ws://127.0.0.1:3773/ws",
            ].map((url) => inMemory[1]?.reaches(url));
          assert.deepStrictEqual(reached(), [false, false, false, true]);
          assert.isTrue(Option.isNone(yield* memoryWindow.untilBack.pipe(Effect.timeoutOption(0))));
          yield* memoryWindow.back;
          yield* memoryWindow.untilBack;
          assert.deepStrictEqual(reached(), [true, true, true, true]);
          assert.strictEqual(
            memoryWindow.startUrl("t3code://app/"),
            "t3code://app/#/server/thread-1",
          );
        }),
      ),
    ),
  );

  it.effect("erases what the preview browser captured, but nothing from before", () =>
    inTemporaryHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const captures = `${home}/userdata/browser-artifacts`;
        const capture = Effect.fnUntraced(function* (name: string, hour: number) {
          const at = Date.UTC(2026, 0, 1, hour) / 1000;
          yield* fs.makeDirectory(captures, { recursive: true });
          yield* fs.writeFileString(`${captures}/${name}`, "pixels");
          yield* fs.utimes(`${captures}/${name}`, at, at);
        });
        yield* TestClock.setTime(Date.UTC(2026, 0, 1, 12));
        yield* capture("before.png", 11);
        yield* withApp(home, ({ memoryWindow }) =>
          Effect.gen(function* () {
            yield* memoryWindow.setHosts(wanted);
            yield* memoryWindow.openSession;
            yield* capture("locked.png", 13);
            yield* memoryWindow.replaceWindow(Option.none(), memoryWindow.openSession);
            assert.deepStrictEqual(yield* fs.readDirectory(captures), ["before.png"]);
            yield* capture("quit.png", 13);
          }),
        );
        assert.deepStrictEqual(yield* fs.readDirectory(captures), ["before.png"]);
        yield* withApp(home, ({ memoryWindow }) =>
          Effect.gen(function* () {
            yield* memoryWindow.setHosts({ ...wanted, required: [], notRequired: ["server"] });
            yield* memoryWindow.openSession;
            yield* capture("ordinary.png", 14);
            yield* memoryWindow.openSession;
          }),
        );
        assert.deepStrictEqual(yield* fs.readDirectory(captures), ["before.png", "ordinary.png"]);
      }),
    ),
  );

  it.effect.each(["#/draft/words", "#/settings/connections", "#/linked/a/b", ""])(
    "does not return to %s",
    (page) =>
      inTemporaryHome((home) =>
        withApp(home, ({ memoryWindow }) =>
          Effect.gen(function* () {
            yield* memoryWindow.replaceWindow(
              fakeWindow(`t3code://app/${page}`).window,
              Effect.void,
            );
            assert.strictEqual(memoryWindow.startUrl("t3code://app/"), "t3code://app/");
          }),
        ),
      ),
  );
});
