import { assert, it } from "@effect/vitest";
import type { DesktopMemoryWindow } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { layer, loadOrCreateProofKey } from "./dpop";

it.effect("keeps its key when the desktop app opens a window with empty storage", () =>
  Effect.gen(function* () {
    let kept: string | null = null;
    const memoryWindow: DesktopMemoryWindow = {
      active: true,
      eraseFailed: false,
      setHosts: async () => undefined,
      getDeviceKey: async () => kept,
      setDeviceKey: async (key) => {
        kept = key;
      },
    };
    vi.stubGlobal("window", { desktopBridge: { memoryWindow } });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

    // Without IndexedDB, only the desktop app can bring the key back.
    const first = yield* loadOrCreateProofKey();
    const second = yield* loadOrCreateProofKey();
    assert.deepStrictEqual(second.publicJwk, first.publicJwk);

    const signature = yield* second.sign(new TextEncoder().encode("proof"));
    const verifier = yield* Effect.promise(() =>
      crypto.subtle.importKey(
        "jwk",
        first.publicJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      ),
    );
    assert.isTrue(
      yield* Effect.promise(() =>
        crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          verifier,
          new Uint8Array(signature),
          new TextEncoder().encode("proof"),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
