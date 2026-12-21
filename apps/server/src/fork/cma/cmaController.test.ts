import * as ForkLayer from "../layer.ts";
import { CmaPoolAdapter } from "../accountPool/cmaPoolAdapter.ts";
import { ServerConfig } from "../../config.ts";
import { UsageLimitSourceExtension } from "../../usage/UsageLimitSources.ts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { CmaModeInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Gate from "../../provider/ProviderInstallationGate.ts";
import { makeMode } from "./cmaMode.ts";
import { controller } from "./cmaController.ts";

it.effect("keeps startup probes separate from live CLI permissions on a native installation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    let calls = 0;
    const runtime = ForkLayer.layer.pipe(
      Layer.provideMerge(ForkLayer.layerMode),
      Layer.provide(
        Layer.merge(
          ServerConfig.layerTest(stateDir, stateDir),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.sync(() => {
                calls++;
                throw new Error("Unexpected CLI call");
              }),
            ),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const adapter = yield* CmaPoolAdapter;
      const extension = yield* UsageLimitSourceExtension;
      expect(yield* Effect.flip(adapter.readRotationStatus())).toMatchObject({
        reason: "disabled",
      });
      expect(yield* extension.read([], true)).toEqual([]);
      expect(calls).toBe(0);
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("rechecks identity, rejects stale clients, and only interrupts after confirmation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const mode = yield* makeMode(root);
    const other = yield* makeMode(root + "/other");
    let email = "first@example.invalid";
    let busy = true;
    let failClose = false;
    let closed = 0;
    let clears = 0;
    const state = SubscriptionRef.get(mode.state);
    const run = controller(mode, {
      gate: yield* Gate.ProviderInstallationGate,
      busy: Effect.sync(() => busy),
      close: Effect.suspend(() =>
        failClose
          ? Effect.fail("failed" as const)
          : Effect.sync(() => {
              closed++;
            }),
      ),
      clear: Effect.sync(() => {
        clears++;
      }),
      refresh: Effect.void,
      probe: (enabled) => Effect.sync(() => ({ email, rotation: enabled })),
    });
    const act = (action: CmaModeInput["action"]) =>
      Effect.flatMap(state, (current) => run({ action, revision: current.revision }));
    const old = yield* state;
    yield* act("preview");
    expect((yield* state).account).not.toContain(email);
    expect((yield* run({ action: "apply", revision: old.revision }).pipe(Effect.result))._tag).toBe(
      "Failure",
    );
    yield* act("apply");
    expect(yield* state).toMatchObject({ phase: "waiting", enabled: false, desired: true });
    yield* act("cancel");
    expect(closed).toBe(0);
    yield* act("preview");
    yield* act("apply");
    email = "second@example.invalid";
    yield* act("interrupt");
    expect((yield* state).error).toBe("conflict");
    expect(closed).toBe(0);
    yield* act("preview");
    yield* act("apply");
    yield* act("interrupt");
    expect(mode.enabled()).toBe(true);
    const restarted = yield* makeMode(root);
    expect(restarted.enabled()).toBe(true);
    yield* restarted.rejectStartup("unavailable");
    expect(restarted.enabled()).toBe(false);
    expect(yield* SubscriptionRef.get(restarted.state)).toMatchObject({
      phase: "failed",
      error: "unavailable",
      enabled: false,
    });
    expect(other.enabled()).toBe(false);
    expect(closed).toBe(1);
    yield* act("preview");
    yield* act("apply");
    busy = false;
    yield* SubscriptionRef.update(mode.activity, (n) => n + 1);
    yield* SubscriptionRef.changes(mode.state).pipe(
      Stream.filter((s) => s.phase === "idle"),
      Stream.runHead,
    );
    expect(mode.enabled()).toBe(false);
    expect(closed).toBe(2);
    expect(clears).toBe(2);
    failClose = true;
    yield* act("preview");
    yield* act("apply");
    expect((yield* state).phase).toBe("failed");
    expect((yield* makeMode(root)).enabled()).toBe(false);
    expect(mode.switching).toBe(false);
    expect(clears).toBe(2);
  }).pipe(TestClock.withLive, Effect.provide(Layer.merge(Gate.layer, NodeServices.layer))),
);
