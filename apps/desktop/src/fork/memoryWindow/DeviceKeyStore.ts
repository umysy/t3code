import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class DeviceKeyStoreError extends Schema.TaggedError<DeviceKeyStoreError>()(
  "DeviceKeyStoreError",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} this device's key.`;
  }
}

/** The key every pairing of this app is bound to. A window's own storage may not outlive it. */
export class DeviceKeyStore extends Context.Service<
  DeviceKeyStore,
  {
    readonly get: Effect.Effect<Option.Option<string>, DeviceKeyStoreError>;
    readonly set: (key: string) => Effect.Effect<void, DeviceKeyStoreError>;
  }
>()("@t3tools/desktop/fork/memoryWindow/DeviceKeyStore") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(environment.stateDir, "device-key");
  const failed = (operation: DeviceKeyStoreError["operation"]) =>
    Effect.mapError((cause: unknown) => new DeviceKeyStoreError({ operation, cause }));

  return DeviceKeyStore.of({
    get: Effect.gen(function* () {
      const encrypted = yield* fs.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
      );
      if (Option.isNone(encrypted)) return Option.none();
      const bytes = yield* Effect.fromResult(Base64.decode(encrypted.value));
      return yield* safeStorage.decryptString(bytes).pipe(
        Effect.asSome,
        // Lost for good, like the pairings next to it. A new key lets the person pair again.
        Effect.catchTags({
          ElectronSafeStorageDecryptError: (error) =>
            Effect.logWarning("Could not decrypt this device's key", error).pipe(
              Effect.as(Option.none<string>()),
            ),
        }),
      );
    }).pipe(failed("read"), Effect.withSpan("desktop.deviceKeyStore.get")),
    set: Effect.fn("desktop.deviceKeyStore.set")(
      function* (key) {
        const contents = Base64.encode(yield* safeStorage.encryptString(key));
        yield* writeFileStringAtomically({ filePath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      },
      (effect) => effect.pipe(failed("write")),
    ),
  });
});

export const layer = Layer.effect(DeviceKeyStore, make);
