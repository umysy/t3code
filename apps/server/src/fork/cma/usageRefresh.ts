import type { UsageLimitSourceAccount } from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

export function keepCmaReading(account:UsageLimitSourceAccount,last:UsageLimitSourceAccount){
          const prior = last.usageLimits;
          const current = account.usageLimits;
          if (
            !prior.windows.length ||
            (current.windows.length && Date.parse(current.checkedAt) >= Date.parse(prior.checkedAt))
          )
            return account;
          return {
            ...account,
            usageLimits: { ...current, checkedAt: prior.checkedAt, windows: prior.windows },
          };

}
export const makeRefreshQueue = Effect.gen(function*(){
  type RefreshRequest = {
    readonly fresh: boolean;
    readonly live: boolean;
    readonly refreshSources: Effect.Effect<void>;
    readonly refreshProviders: Effect.Effect<void>;
  };
  type RefreshState = {
    readonly running: RefreshRequest;
    readonly pending?: RefreshRequest;
  } | null;
  const refreshState = yield* Ref.make<RefreshState>(null);
  const serviceScope = yield* Effect.scope;
  const runRequestedRefresh = (request: RefreshRequest): Effect.Effect<void> =>
    Effect.all([request.refreshSources, request.refreshProviders], {
      concurrency: "unbounded",
      discard: true,
    }).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.andThen(
        Ref.modify(
          refreshState,
          (state): readonly [Option.Option<RefreshRequest>, RefreshState] => {
            if (state?.pending !== undefined) {
              return [Option.some(state.pending), { running: state.pending }];
            }
            return [Option.none(), null];
          },
        ),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: runRequestedRefresh,
        }),
      ),
    );
  const mergeRefreshRequests = (
    current: RefreshRequest,
    incoming: RefreshRequest,
  ): RefreshRequest => ({
    fresh: current.fresh || incoming.fresh,
    live: current.live || incoming.live,
    refreshSources:
      incoming.live && !current.live
        ? incoming.refreshSources
        : incoming.fresh && !current.fresh
          ? incoming.refreshSources
          : current.refreshSources,
    refreshProviders:
      incoming.fresh && !current.fresh ? incoming.refreshProviders : current.refreshProviders,
  });
  const requestRefresh = Effect.fn("UsageLimitSources.requestRefresh")(
    (input: {
      readonly fresh: boolean;
      readonly live?: boolean;
      readonly refreshSources: Effect.Effect<void>;
      readonly refreshProviders: Effect.Effect<void>;
    }) =>
      // Claim and fork together: an interrupt between them would leave `running` set forever.
      Effect.uninterruptible(
        Effect.gen(function* () {
          const request: RefreshRequest = { ...input, live: input.live === true };
          const start = yield* Ref.modify(
            refreshState,
            (state): readonly [boolean, RefreshState] => {
              if (state === null) return [true, { running: request }];
              if (state.pending === undefined) {
                const pending = mergeRefreshRequests(state.running, request);
                if (pending.fresh !== state.running.fresh || pending.live !== state.running.live) {
                  return [false, { ...state, pending }];
                }
              } else {
                const pending = mergeRefreshRequests(state.pending, request);
                if (pending.fresh !== state.pending.fresh || pending.live !== state.pending.live) {
                  return [false, { ...state, pending }];
                }
              }
              return [false, state];
            },
          );
          if (start) yield* runRequestedRefresh(request).pipe(Effect.forkIn(serviceScope));
        }),
      ),
  );


 return requestRefresh;
});
