import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as Preferences from "./accountPoolPreferences.ts";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claude");

it.layer(NodeServices.layer)("account pool preferences", (it) => {
  it.effect("persists each driver's preferences across fresh layers and concurrent writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-account-pool-" });
      const save = Effect.gen(function* () {
        const preferences = yield* Preferences.AccountPoolPreferences;
        expect(yield* preferences.get(codex)).toEqual({ excludedAccountKeys: [] });
        yield* Effect.all(
          [
            preferences.update(codex, () => ({
              pinnedAccountKey: "cma:personal",
              excludedAccountKeys: ["cma:work"],
            })),
            preferences.update(claude, () => ({ excludedAccountKeys: ["instance:backup"] })),
          ],
          { concurrency: "unbounded" },
        );
      });
      yield* save.pipe(Effect.provide(Preferences.layer(stateDir)));

      const reload = Effect.gen(function* () {
        const preferences = yield* Preferences.AccountPoolPreferences;
        return yield* Effect.all({
          codex: preferences.get(codex),
          claude: preferences.get(claude),
        });
      });
      const expected = {
        codex: { pinnedAccountKey: "cma:personal", excludedAccountKeys: ["cma:work"] },
        claude: { excludedAccountKeys: ["instance:backup"] },
      };
      expect(yield* reload.pipe(Effect.provide(Preferences.layer(stateDir)))).toEqual(expected);
      const raw = yield* fs.readFileString(path.join(stateDir, "fork", "account-pool.json"));
      expect(raw).toContain('"pinnedAccountKey":"cma:personal"');
    }),
  );
});
