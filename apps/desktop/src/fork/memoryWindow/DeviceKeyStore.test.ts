import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import { DeviceKeyStore, layer } from "./DeviceKeyStore.ts";

/** One start of the app per call, by an account that can only read what it encrypted itself. */
const withStore = <A, E>(
  baseDir: string,
  account: string,
  use: (store: DeviceKeyStore["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(DeviceKeyStore, use).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide(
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
        Layer.provide(
          Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
            isEncryptionAvailable: Effect.succeed(true),
            selectedStorageBackend: Effect.succeedNone,
            encryptString: (value) => Effect.succeed(Buffer.from(`${account}:${btoa(value)}`)),
            decryptString: (bytes) => {
              const [owner, value = ""] = Buffer.from(bytes).toString().split(":");
              return owner === account
                ? Effect.succeed(atob(value))
                : Effect.fail(
                    new ElectronSafeStorage.ElectronSafeStorageDecryptError({ cause: "account" }),
                  );
            },
          }),
        ),
      ),
    ),
  );

it.effect("keeps the key encrypted, and drops one it can no longer decrypt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-key-test-" });

    yield* withStore(home, "me", (store) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* store.get, Option.none());
        yield* store.set("the key");
      }),
    );
    assert.notInclude(yield* fs.readFileString(`${home}/userdata/device-key`), "the key");
    assert.deepStrictEqual(
      yield* withStore(home, "me", (store) => store.get),
      Option.some("the key"),
    );
    assert.deepStrictEqual(yield* withStore(home, "reset", (store) => store.get), Option.none());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
