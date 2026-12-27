import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  PoolRecoveryDispatch,
  UsageLimitFailoverHook,
} from "../fork/accountPool/usageLimitFailoverHook.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand, MAX_OVERDUE_ARM_MS } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const failoverHook = Option.getOrUndefined(yield* Effect.serviceOption(UsageLimitFailoverHook));
  const scope = yield* Effect.scope;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      Effect.gen(function* () {
        if (affectsLimitRecovery(event)) yield* due.invalidate;
        if (failoverHook && event.type === "run.updated" && event.payload.status === "completed") {
          yield* failoverHook
            .refreshAfterRun(event.payload.providerInstanceId)
            .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
        }
      }),
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  if (failoverHook) {
    yield* forkParked(Stream.runForEach(failoverHook.streamInvalidations, () => due.invalidate));
  }
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(failoverHook === undefined ? {} : { includePoolFailover: true }),
    });
    let acted = false;
    let poolWakeAt = Infinity;
    for (const thread of candidates) {
      const recoveryAnchor = Math.max(
        Date.parse(thread.usageLimitResetAt ?? "") || -Infinity,
        DateTime.toEpochMillis(
          thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
        ),
      );
      const canFailOver =
        thread.limitRecovery?.autoResume === true || nowMs - recoveryAnchor <= MAX_OVERDUE_ARM_MS;
      const { command, earliestWakeAt, poolDispatch } =
        failoverHook && canFailOver && !thread.refusedContinuationOfRunId
          ? yield* failoverHook.resolveCommand(
              thread,
              preferences,
              nowMs,
              limitRecoveryCommand,
              projections,
            )
          : {
              command: limitRecoveryCommand(
                thread,
                preferences.autoResumeLimitedThreads,
                nowMs,
                preferences.snoozeLimitedThreads,
              ),
              earliestWakeAt: undefined,
              poolDispatch: undefined,
            };
      poolWakeAt = Math.min(poolWakeAt, earliestWakeAt ?? Infinity);
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.provideService(PoolRecoveryDispatch, poolDispatch),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, poolWakeAt), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
