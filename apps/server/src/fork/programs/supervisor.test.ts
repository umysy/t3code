// oxlint-disable effecttsgo/node-builtin-import -- expect.poll reads the folder outside Effect.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { commandFixture } from "@t3tools/contracts/fork/programFixtures";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { connectionActor } from "./actors.ts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { factoryState } from "./factoryState.ts";
import { supervise } from "./supervisor.ts";
import { make, type ProgramService } from "./ProgramService.ts";
import { memoryStore, memorySource } from "./memory.ts";
import { open } from "./store/index.ts";
import type { Dependencies } from "./ports.ts";

const user = { kind: "user" } as const;
const p = { ...commandFixture, sessionId: "demo" };
const agent = { kind: "agent", threadId: ThreadId.make("agent") } as const;
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-switch-" });
  const files = yield* factoryState(dir);
  const { programs, source } = memorySource([p]);
  const deps: Dependencies = {
    store: memoryStore(),
    thread: () => Effect.succeed({ state: "idle" }),
    source,
    investigate: () => Effect.succeed(agent.threadId),
  };
  return {
    fs,
    dir,
    files,
    programs,
    deps,
    folder: path.join(dir, "fork"),
    state: path.join(dir, "fork", "factory.json"),
  };
});
const settled = (service: ProgramService["Service"]) =>
  service.subscribe.pipe(
    Stream.filter((s) => s.coverage !== "starting"),
    Stream.runHead,
  );

it.effect("publishes an inactive service and shuts down cleanly even if opening stalls", () =>
  Effect.gen(function* () {
    const { dir, files, fs, folder } = yield* setup;
    const opening = yield* Deferred.make<void>();
    let released = false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const built = yield* Effect.forkChild(
          supervise(
            dir,
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  released = true;
                }),
              );
              yield* Deferred.succeed(opening, undefined);
              return yield* Effect.never;
            }),
          ),
        );
        yield* Deferred.await(opening);
        expect(built.pollUnsafe()).toBeDefined();
        const service = yield* Fiber.join(built);
        expect((yield* service.snapshot).coverage).toBe("starting");
        expect(yield* service.guardIdle("demo", undefined, Effect.succeed(42))).toBe(42);
        expect((yield* Effect.flip(service.log({}))).code).toBe("failed");
        const change = yield* service
          .switchFactory(user, false)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(change.pollUnsafe()).toBeUndefined();
      }),
    );
    expect(released).toBe(true);
    expect(yield* files.read).toBeNull();
    expect(yield* fs.exists((yield* Path.Path).join(folder, "factory-running.json"))).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("defaults on and a clean stop leaves no marker", () =>
  Effect.gen(function* () {
    const { files, dir, deps } = yield* setup;
    expect(yield* files.read).toBeNull();
    for (let i = 0; i < 4; i++) {
      const service = yield* Effect.scoped(supervise(dir, make(deps)).pipe(Effect.tap(settled)));
      expect((yield* service.snapshot).coverage).toBe("ready");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("turns off after two crashes in a row under one T3, however long each restart took", () =>
  Effect.gen(function* () {
    const { files, dir } = yield* setup;
    expect(yield* files.begin).toBe(true);
    yield* TestClock.adjust("10 minutes");
    expect(yield* files.begin).toBe(true);
    const service = yield* supervise(dir, Effect.die("must not start"));
    yield* settled(service);
    expect((yield* service.snapshot).factory?.reason).toBe("crashes");
    expect((yield* files.read)?.enabled).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("a development server that ends again and again keeps its factory", () =>
  Effect.gen(function* () {
    const { files, dir, deps } = yield* setup;
    yield* files.begin;
    yield* files.begin;
    const service = yield* supervise(dir, make(deps), true);
    yield* settled(service);
    expect((yield* service.snapshot).factory?.enabled).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("quitting T3 again and again soon after its start is no crash", () =>
  Effect.gen(function* () {
    const { dir } = yield* setup;
    for (const parent of [1, 2, 3, 4])
      expect(yield* (yield* factoryState(dir, parent)).begin).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("a server that ran past its first minutes starts the count again", () =>
  Effect.gen(function* () {
    const { folder, files, dir, deps } = yield* setup;
    expect(yield* files.begin).toBe(true);
    yield* settled(yield* supervise(dir, make(deps)));
    yield* TestClock.adjust("2 minutes");
    yield* Effect.promise(() =>
      expect.poll(() => NodeFS.readdirSync(folder)).not.toContain("factory-running.json"),
    );
    expect(yield* files.begin).toBe(true);
    expect(yield* files.begin).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect.each(["broken", "folder", "startup"] as const)("contains %s failure", (mode) =>
  Effect.gen(function* () {
    const { fs, dir, folder, state } = yield* setup;
    if (mode === "broken") {
      yield* fs.makeDirectory(folder);
      yield* fs.writeFileString(state, "{");
    }
    if (mode === "folder") yield* fs.writeFileString(folder, "blocked");
    let opened = 0;
    const service = yield* supervise(
      dir,
      Effect.sync(() => {
        opened++;
        throw new Error("defect");
      }),
    );
    yield* settled(service);
    expect(opened).toBe(mode === "startup" ? 1 : 0);
    expect(yield* service.snapshot).toMatchObject({ coverage: "off", factory: { by: "t3" } });
    expect((yield* Effect.flip(service.switchFactory(user, true))).code).toBe("failed");
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("opens nothing when off, bypasses the guard and rejects agents and unknown callers", () =>
  Effect.gen(function* () {
    const { dir, files, deps } = yield* setup;
    yield* files.save(yield* files.manual(false));
    let opens = 0;
    const service = yield* supervise(
      dir,
      Effect.suspend(() => {
        opens++;
        return make(deps);
      }),
    );
    yield* settled(service);
    expect(yield* service.guardIdle("demo", undefined, Effect.succeed(42))).toBe(42);
    expect(
      yield* Stream.runCollect(
        service
          .progress(() => {
            opens++;
            return Stream.succeed([]);
          })
          .pipe(Stream.take(1)),
      ),
    ).toEqual([[]]);
    expect((yield* Stream.runCollect(service.subscribe.pipe(Stream.take(1))))[0]?.coverage).toBe(
      "off",
    );
    for (const actor of [
      agent,
      null,
      connectionActor({
        subject: "desktop",
        scopes: [AuthOrchestrationOperateScope],
        sessionDeviceType: "bot",
      }),
      connectionActor({ subject: "desktop", scopes: [AuthOrchestrationOperateScope] }),
      connectionActor({
        subject: "mcp-client",
        sessionDeviceType: "unknown",
        scopes: [AuthOrchestrationOperateScope],
      }),
      connectionActor({ subject: "desktop", sessionDeviceType: "desktop", scopes: [] }),
    ])
      expect((yield* Effect.flip(service.switchFactory(actor, true))).code).toBe("not-allowed");
    expect(opens).toBe(0);
    yield* service.switchFactory(
      connectionActor({
        subject: "desktop",
        sessionDeviceType: "desktop",
        scopes: [AuthOrchestrationOperateScope],
      }),
      true,
    );
    expect(opens).toBe(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("counts failed rounds, resets on a good sample and stays off", () =>
  Effect.gen(function* () {
    const { dir, files, deps } = yield* setup;
    let good = false;
    const service = yield* supervise(
      dir,
      make({
        ...deps,
        source: {
          ...deps.source,
          sample: Effect.suspend((): Dependencies["source"]["sample"] =>
            good ? deps.source.sample : Effect.succeed({ coverage: "failed" as const }),
          ),
        },
      }),
    );
    yield* service.subscribe.pipe(Stream.runDrain, Effect.forkScoped);
    yield* settled(service);
    yield* TestClock.adjust("45 seconds");
    good = true;
    yield* TestClock.adjust("5 seconds");
    good = false;
    yield* TestClock.adjust("50 seconds");
    expect((yield* service.snapshot).coverage).toBe("failed");
    yield* TestClock.adjust("15 seconds");
    yield* service.subscribe.pipe(
      Stream.filter((s) => s.coverage === "off"),
      Stream.runHead,
    );
    expect((yield* service.snapshot).factory?.reason).toBe("sampling");
    yield* TestClock.adjust("30 seconds");
    expect((yield* files.read)?.enabled).toBe(false);
    good = true;
    yield* service.switchFactory(user, true);
    yield* TestClock.adjust("5 seconds");
    expect((yield* service.snapshot).coverage).toBe("ready");
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("samples once a minute unwatched and at once for a viewer or a reader", () =>
  Effect.gen(function* () {
    const { dir, deps } = yield* setup;
    let samples = 0;
    const sample = Effect.suspend(() => {
      samples++;
      return deps.source.sample;
    });
    const service = yield* supervise(dir, make({ ...deps, source: { ...deps.source, sample } }));
    yield* settled(service);
    const during = Effect.fnUntraced(function* (time: Duration.Input) {
      const before = samples;
      yield* TestClock.adjust(time);
      return samples - before;
    });
    yield* during("1 minute");
    expect(yield* during("5 minutes")).toBe(5);
    yield* during("30 seconds");
    const opened = yield* Clock.currentTimeMillis;
    const shown = yield* Deferred.make<void>();
    // The clock stands still, so only a sample made at once can show this time.
    const viewer = yield* service.subscribe.pipe(
      Stream.runForEach((s) =>
        Date.parse(s.sampledAt) === opened ? Deferred.succeed(shown, undefined) : Effect.void,
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(shown);
    expect(yield* during("30 seconds")).toBe(6);
    yield* Fiber.interrupt(viewer);
    yield* during("1 minute");
    expect(yield* during("5 minutes")).toBe(5);
    yield* during("30 seconds");
    const before = samples;
    yield* service.snapshot;
    yield* service.snapshot;
    expect(samples - before).toBe(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("reopens the same SQLite records with fresh idle grace after a keep expired", () =>
  Effect.gen(function* () {
    const { dir, programs, deps } = yield* setup;
    const service = yield* supervise(
      dir,
      Effect.gen(function* () {
        return yield* make({ ...deps, store: yield* open(dir) });
      }),
    );
    yield* settled(service);
    const actions = service.bind(user);
    expect(
      (yield* service.bind(agent).close({ program: p.id, confirmed: false, reason: "done" })).kind,
    ).toBe("asked");
    yield* actions.keep({ program: p.id, purpose: "demo", minutes: 1, afterwards: "close" });
    yield* service.switchFactory(user, false);
    yield* TestClock.adjust("30 minutes");
    yield* service.switchFactory(user, true);
    yield* service.refresh();
    expect((yield* service.snapshot).programs[0]?.state).toBe("closing-soon");
    expect((yield* service.snapshot).requests).toHaveLength(1);
    expect((yield* service.log({})).entries.some((e) => e.action.kind === "kept")).toBe(true);
    yield* TestClock.adjust("599 seconds");
    expect(programs.size).toBe(1);
    yield* TestClock.adjust("1 second");
    yield* service.refresh();
    expect(programs.size).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("stops without waiting or recording a late investigation", () =>
  Effect.gen(function* () {
    const { dir, deps } = yield* setup;
    const started = yield* Deferred.make<void>();
    const service = yield* supervise(
      dir,
      make({
        ...deps,
        investigate: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.as(agent.threadId),
            Effect.uninterruptible,
          ),
      }),
    );
    yield* settled(service);
    const work = yield* Effect.forkChild(
      Effect.result(service.bind(user).investigate({ program: p.id })),
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("30 seconds");
    expect(work.pollUnsafe()).toBeDefined();
    expect((yield* Fiber.join(work))._tag).toBe("Failure");
    yield* service.switchFactory(user, false);
    yield* TestClock.adjust("1 minute");
    expect((yield* deps.store.log({})).entries.some((e) => e.action.kind === "investigation")).toBe(
      false,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect.each(["sample", "close", "investigate"] as const)(
  "stops during %s before releasing resources",
  (mode) =>
    Effect.gen(function* () {
      const { dir, deps } = yield* setup;
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const wait = Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(finish));
      let released = false;
      const service = yield* supervise(
        dir,
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released = true;
            }),
          );
          return yield* make({
            ...deps,
            source: {
              ...deps.source,
              sample:
                mode === "sample" ? Effect.andThen(wait, deps.source.sample) : deps.source.sample,
              end: () => Effect.as(wait, { kind: "incomplete", left: null } as const),
            },
            investigate: () =>
              Effect.as(
                Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
                agent.threadId,
              ),
          });
        }),
      );
      if (mode !== "sample") yield* settled(service);
      const actions = service.bind(user);
      const action =
        mode === "investigate"
          ? Effect.asVoid(actions.investigate({ program: p.id }))
          : mode === "close"
            ? Effect.asVoid(actions.close({ program: p.id, confirmed: true }))
            : Effect.void;
      const work = yield* Effect.forkChild(Effect.exit(Effect.result(action)));
      yield* Deferred.await(started);
      const waiter =
        mode === "investigate"
          ? yield* Effect.forkChild(Effect.exit(Effect.result(action)))
          : undefined;
      if (waiter) yield* TestClock.adjust(1);
      const stop = yield* Effect.forkChild(service.switchFactory(user, false));
      yield* service.subscribe.pipe(
        Stream.filter((s) => s.coverage === "off"),
        Stream.runHead,
      );
      if (mode === "investigate") {
        yield* TestClock.adjust(1);
        expect(released).toBe(true);
      } else yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(stop);
      const answer = yield* Fiber.join(work);
      if (waiter) {
        for (const response of [answer, yield* Fiber.join(waiter)])
          expect(response).toMatchObject({
            _tag: "Success",
            value: { _tag: "Failure", failure: { code: "failed" } },
          });
        expect(
          (yield* deps.store.log({})).entries.some((e) => e.action.kind === "investigation"),
        ).toBe(false);
      }
      expect(released).toBe(true);
      expect((yield* service.snapshot).coverage).toBe("off");
      if (mode === "close")
        expect((yield* deps.store.log({})).entries[0]?.action.kind).toBe("close");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a connected viewer releases disk and progress work at off and resumes on the next activation",
  () =>
    Effect.gen(function* () {
      const { dir, deps } = yield* setup;
      let watchers = 0,
        queries = 0;
      const watching = yield* Deferred.make<void>();
      const querying = yield* Deferred.make<void>();
      const resumed = yield* Deferred.make<void>();
      const watchDisk = Effect.acquireRelease(
        Effect.sync(() => {
          watchers++;
          return Effect.void;
        }),
        () =>
          Effect.sync(() => {
            watchers--;
          }),
      );
      const service = yield* supervise(
        dir,
        make({ ...deps, source: { ...deps.source, watchDisk } }),
      );
      let off = false;
      yield* service.subscribe.pipe(
        Stream.runForEach((s) => {
          if (s.coverage === "off") off = true;
          return s.coverage === "ready"
            ? Deferred.succeed(off ? resumed : watching, undefined)
            : Effect.void;
        }),
        Effect.forkScoped,
      );
      yield* service
        .progress(() =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  queries++;
                }),
                () =>
                  Effect.sync(() => {
                    queries--;
                  }),
              );
              yield* Deferred.succeed(querying, undefined);
              return Stream.never;
            }),
          ),
        )
        .pipe(Stream.runDrain, Effect.forkScoped);
      yield* Deferred.await(watching);
      yield* Deferred.await(querying);
      expect([watchers, queries]).toEqual([1, 1]);
      yield* service.switchFactory(user, false);
      expect([watchers, queries]).toEqual([0, 0]);
      yield* service.switchFactory(user, true);
      yield* Deferred.await(resumed);
      expect(watchers).toBe(1);
    }).pipe(Effect.provide(NodeServices.layer)),
);
