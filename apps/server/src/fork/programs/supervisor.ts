import type * as P from "@t3tools/contracts/programs";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ProgramService } from "./ProgramService.ts";
import { factoryState, probation } from "./factoryState.ts";
import { failure, iso } from "./operations.ts";
import { LASTING_MS } from "./rules.ts";

/** How old the shown state may be while somebody looks. */
const WATCHED_MS = 5_000;

type Service = ProgramService["Service"];
type Running = { scope: Scope.Closeable; service: Service; factory: P.FactoryState };
type Stopped = { snapshot: P.ProgramSnapshot };
// A viewer owns its stream only until the active factory stops.
const during = <A>(scope: Scope.Closeable, stream: Stream.Stream<A>) =>
  Stream.callback<A>(
    (queue) =>
      Effect.acquireRelease(
        Stream.runIntoQueue(stream, queue).pipe(Effect.forkIn(scope)),
        Fiber.interrupt,
      ),
    { bufferSize: 1, strategy: "sliding" },
  );

const close = (scope: Scope.Closeable) =>
  Scope.close(scope, Exit.void).pipe(Effect.ignoreCause({ log: true }));

export const supervise = Effect.fn("Factory.supervise")(function* <R, E>(
  dir: string,
  open: Effect.Effect<Service, E, R>,
  /** A development server ends at every saved file, which is no crash. */
  endsOften = false,
) {
  const files = yield* factoryState(dir);
  const parent = yield* Effect.scope;
  const context = yield* Effect.context<R>();
  const lock = yield* Semaphore.make(1);
  const initial = yield* files.manual(true);
  const stopped = (factory?: P.FactoryState): Stopped => ({
    snapshot: {
      sampledAt: factory?.since ?? initial.since,
      coverage: factory ? "off" : "starting",
      ...(factory && { factory }),
      unreadSessions: 0,
      programs: [],
      requests: [],
      projects: [],
    },
  });
  const current = yield* SubscriptionRef.make<Running | Stopped>(stopped());
  const get = SubscriptionRef.get(current);
  const changes = SubscriptionRef.changes(current);
  const viewers = yield* SubscriptionRef.make(0);
  const watch = Effect.acquireRelease(
    SubscriptionRef.update(viewers, (count) => count + 1),
    () => SubscriptionRef.update(viewers, (count) => count - 1),
  );
  const watched = SubscriptionRef.changes(viewers).pipe(
    Stream.filter((count) => count > 0),
    Stream.runHead,
  );
  const stop = Effect.fnUntraced(function* (state: P.FactoryState) {
    const old = yield* get;
    yield* SubscriptionRef.set(current, stopped(state));
    if ("scope" in old) yield* close(old.scope);
    else yield* files.clear.pipe(Effect.ignoreCause());
  });
  const trip = Effect.fnUntraced(function* (reason: P.FactoryState["reason"], cause?: unknown) {
    const state: P.FactoryState = {
      enabled: false,
      by: "t3",
      since: iso(yield* Clock.currentTimeMillis),
      reason,
    };
    yield* files.save(state).pipe(Effect.ignoreCause());
    yield* stop(state);
    yield* Effect.logError("Factory turned itself off", reason, cause);
  });
  const start = Effect.fnUntraced(function* (factory: P.FactoryState) {
    const scope = yield* Scope.make();
    yield* Effect.gen(function* () {
      if (endsOften) yield* files.clear;
      if (!(yield* files.begin)) return yield* trip("crashes");
      yield* Scope.addFinalizer(scope, files.clear.pipe(Effect.ignoreCause()));
      yield* files.clear.pipe(Effect.delay(probation), Effect.ignoreCause(), Effect.forkIn(scope));
      const service = yield* open.pipe(Scope.provide(scope), Effect.provide(context));
      const running = { service, scope, factory };
      yield* SubscriptionRef.set(current, running);
      let failures = 0;
      const sample = Effect.gen(function* () {
        const failed = yield* Effect.suspend(() => service.refresh()).pipe(
          Effect.andThen(service.snapshot),
          Effect.map((snapshot) => snapshot.coverage === "failed"),
          Effect.catchDefect(() => Effect.succeed(true)),
        );
        failures = failed ? failures + 1 : 0;
        if (failures >= 12) {
          // The supervisor, never the sampler being interrupted, closes the scope.
          yield* lock
            .withPermits(1)(
              Effect.gen(function* () {
                if ((yield* get) === running) yield* trip("sampling");
              }),
            )
            .pipe(Effect.forkIn(parent));
        }
      });
      yield* sample.pipe(
        Effect.andThen(Effect.sleep(WATCHED_MS)),
        // Without a viewer only the log and agreed closes need a sample. A viewer ends the wait.
        Effect.andThen(
          Effect.suspend(() =>
            failures ? Effect.void : Effect.timeoutOption(watched, LASTING_MS - WATCHED_MS),
          ),
        ),
        Effect.forever,
        Effect.forkIn(scope),
      );
    }).pipe(
      Effect.onError(() => close(scope)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : trip("startup", cause),
      ),
    );
  });
  yield* Effect.addFinalizer(() =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const old = yield* get;
        if ("scope" in old) yield* close(old.scope);
      }),
    ),
  );
  yield* files.read.pipe(
    Effect.flatMap((value) =>
      value && !value.enabled
        ? SubscriptionRef.set(current, stopped(value))
        : start(value ?? initial),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : trip("state", cause),
    ),
    lock.withPermits(1),
    // Take the lock before the first switch. Shutdown interrupts this fiber before waiting on the lock.
    Effect.forkIn(parent, { startImmediately: true }),
  );

  const use = <A, E>(
    work: (service: Service) => Effect.Effect<A, E>,
    fallback: Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(get, (active) =>
      "scope" in active
        ? Effect.suspend(() => work(active.service)).pipe(
            Effect.forkIn(active.scope),
            Effect.flatMap(Fiber.join),
            Effect.catchDefect(() => fallback),
          )
        : fallback,
    );
  const command = <A>(work: (service: Service) => Effect.Effect<A, P.ProgramError>) =>
    use(work, Effect.fail(failure("failed")));
  const unknown = { kind: "unknown", why: "client" } as const;
  const denied = { actor: unknown, result: { kind: "read-only" } } as const;
  const result: Service = {
    switchFactory: (actor, enabled) =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            if (actor?.kind !== "user") return yield* failure("not-allowed");
            const old = yield* get;
            if (enabled && "scope" in old) return;
            const state = yield* files.manual(enabled);
            if (enabled) yield* files.clear;
            yield* files.save(state);
            if (enabled) {
              yield* start(state);
              if (!("scope" in (yield* get))) return yield* failure("failed");
            } else yield* stop(state);
          }).pipe(Effect.uninterruptible),
        )
        .pipe(
          Effect.mapError((e) => (e._tag === "ProgramError" ? e : failure("failed"))),
          Effect.catchDefect(() => Effect.fail(failure("failed"))),
        ),
    snapshot: Effect.flatMap(get, (active) =>
      "scope" in active
        ? Effect.gen(function* () {
            const age =
              (yield* Clock.currentTimeMillis) -
              Date.parse((yield* active.service.snapshot).sampledAt);
            if (age > WATCHED_MS) yield* result.refresh();
            return { ...(yield* active.service.snapshot), factory: active.factory };
          })
        : Effect.succeed(active.snapshot),
    ),
    subscribe: changes.pipe(
      Stream.switchMap((active) =>
        "scope" in active
          ? during(
              active.scope,
              Stream.unwrap(Effect.as(watch, active.service.subscribe)).pipe(
                Stream.map((s) => ({ ...s, factory: active.factory })),
                Stream.catchCause(() =>
                  Stream.succeed({
                    ...stopped(active.factory).snapshot,
                    coverage: "failed" as const,
                  }),
                ),
              ),
            )
          : Stream.succeed(active.snapshot),
      ),
    ),
    progress: (read) =>
      changes.pipe(
        Stream.switchMap((active) =>
          "scope" in active
            ? during(
                active.scope,
                Stream.suspend(read).pipe(Stream.catchCause(() => Stream.succeed([]))),
              )
            : Stream.succeed([]),
        ),
      ),
    guardIdle: (session, thread, release) =>
      Effect.flatMap(get, (active) =>
        "scope" in active
          ? active.service.guardIdle(session, thread, release, (check) =>
              check.pipe(
                Effect.interruptible,
                Effect.forkIn(active.scope),
                Effect.flatMap(Fiber.await),
                Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : true)),
              ),
            )
          : release,
      ),
    identify: (peer) => use((s) => s.identify(peer), Effect.succeed(unknown)),
    manage: (peer, input) => use((s) => s.manage(peer, input), Effect.succeed(denied)),
    manageAs: (actor, input) => use((s) => s.manageAs(actor, input), Effect.succeed(denied)),
    getThreadShell: (id) => use((s) => s.getThreadShell(id), Effect.succeed(null)),
    withTitles: (value) =>
      use(
        (s) => s.withTitles(value),
        Effect.succeed({
          ...value,
          projectNames: Object.fromEntries<string>([]),
          threadNames: Object.fromEntries<string>([]),
        }),
      ),
    refresh: () => use((s) => s.refresh(), Effect.void),
    log: (input) => command((s) => s.log(input)),
    bind: (actor, launch) => ({
      keep: (input) => command((s) => s.bind(actor, launch).keep(input)),
      close: (input) => command((s) => s.bind(actor, launch).close(input)),
      decide: (input) => command((s) => s.bind(actor, launch).decide(input)),
      investigate: (input) =>
        command((s) => s.bind(actor, launch).investigate(input)).pipe(
          Effect.catchCauseIf(Cause.hasInterruptsOnly, () => Effect.fail(failure("failed"))),
        ),
      explain: (input) => command((s) => s.bind(actor, launch).explain(input)),
    }),
  };
  return result;
});
