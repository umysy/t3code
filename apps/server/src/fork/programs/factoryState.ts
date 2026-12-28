import { FactoryState } from "@t3tools/contracts/programs";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { iso } from "./operations.ts";

/**
 * Left behind by a server that ended soon after the factory started. Quitting T3 on Windows also ends
 * the server without notice, but then the next one has another parent. Only a server that died under
 * a T3 that goes on counts as a crash.
 */
const marker = Schema.Struct({ parent: Schema.Number, second: Schema.Boolean });
const decodeMarker = Schema.decodeUnknownEffect(Schema.fromJsonString(marker));
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(FactoryState));
export const probation = 120_000;

export const factoryState = Effect.fn("Factory.files")(function* (
  dir: string,
  parent: number = process.ppid,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const state = path.join(dir, "fork", "factory.json");
  const running = path.join(dir, "fork", "factory-running.json");
  const read = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  const write = (filePath: string, data: FactoryState | typeof marker.Type) =>
    writeFileStringAtomically({ filePath, contents: JSON.stringify(data) + "\n" }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const clear = fs.remove(running, { force: true });
  const save = (value: FactoryState) => write(state, value);
  const manual = (enabled: boolean) =>
    Effect.map(Clock.currentTimeMillis, (now): FactoryState => ({
      enabled,
      by: "user",
      since: iso(now),
      reason: "manual",
    }));
  return {
    read: Effect.flatMap(read(state), (text) =>
      text === null ? Effect.succeed(null) : decodeState(text),
    ),
    save,
    manual,
    clear,
    begin: Effect.gen(function* () {
      const text = yield* read(running);
      const previous = text === null ? null : yield* decodeMarker(text);
      const second = previous?.parent === parent;
      if (second && previous.second) return false;
      yield* write(running, { parent, second });
      return true;
    }),
  };
});
