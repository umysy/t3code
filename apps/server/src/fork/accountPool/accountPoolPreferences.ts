import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const Preferences = Schema.Struct({
  pinnedAccountKey: Schema.optionalKey(Schema.String),
  excludedAccountKeys: Schema.Array(Schema.String),
});
type Preferences = typeof Preferences.Type;
const PreferencesFile = Schema.fromJsonString(Schema.Record(ProviderDriverKind, Preferences));
const decodeFile = Schema.decodeUnknownEffect(PreferencesFile);
const encodeFile = Schema.encodeEffect(PreferencesFile);
const emptyPreferences: Preferences = { excludedAccountKeys: [] };

const forDriver = (all: typeof PreferencesFile.Type, driverKind: ProviderDriverKind) =>
  Object.hasOwn(all, driverKind) ? (all[driverKind] ?? emptyPreferences) : emptyPreferences;

export class AccountPoolPreferencesError extends Schema.TaggedError<AccountPoolPreferencesError>()(
  "AccountPoolPreferencesError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Failed to read or write account pool preferences.";
  }
}

export class AccountPoolPreferences extends Context.Service<
  AccountPoolPreferences,
  {
    readonly get: (
      driverKind: ProviderDriverKind,
    ) => Effect.Effect<Preferences, AccountPoolPreferencesError>;
    readonly update: (
      driverKind: ProviderDriverKind,
      update: (preferences: Preferences) => Preferences,
    ) => Effect.Effect<void, AccountPoolPreferencesError>;
  }
>()("t3/fork/accountPool/accountPoolPreferences") {}

const make = Effect.fn("AccountPoolPreferences.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "fork", "account-pool.json");
  const writes = yield* Semaphore.make(1);

  const read = fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeFile),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed<typeof PreferencesFile.Type>({}),
    ),
  );

  const get = Effect.fn("AccountPoolPreferences.get")(
    function* (driverKind: ProviderDriverKind) {
      const all = yield* read;
      return forDriver(all, driverKind);
    },
    Effect.mapError((cause) => new AccountPoolPreferencesError({ cause })),
  );

  const update = Effect.fn("AccountPoolPreferences.update")(
    function* (driverKind: ProviderDriverKind, change: (preferences: Preferences) => Preferences) {
      const all = yield* read;
      const contents = yield* encodeFile({
        ...all,
        [driverKind]: change(forDriver(all, driverKind)),
      });
      yield* writeFileStringAtomically({ filePath, contents: `${contents}\n` }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    },
    writes.withPermit,
    Effect.mapError((cause) => new AccountPoolPreferencesError({ cause })),
  );

  return AccountPoolPreferences.of({ get, update });
});

export const layer = (stateDir: string) => Layer.effect(AccountPoolPreferences, make(stateDir));
