import { sharedTransferSpeedEstimator } from "@t3tools/client-runtime/transfer-speed";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMemo } from "react";

export function useImageTransfer(uri: string | null, environmentId?: EnvironmentId | null) {
  return useMemo(() => createTransferObserver(uri, environmentId), [uri, environmentId]);
}

function createTransferObserver(uri: string | null, environmentId?: EnvironmentId | null) {
  let first: { loaded: number; at: number } | undefined;
  let last: { loaded: number; at: number } | undefined;
  const reset = () => {
    first = undefined;
    last = undefined;
  };
  return {
    reset,
    onProgress({ loaded }: { loaded: number }) {
      if (!uri || loaded <= 0) return;
      if (last && loaded < last.loaded) reset();
      if (last?.loaded === loaded) return;
      last = { loaded, at: performance.now() };
      first ??= last;
    },
    onLoad({ cacheType }: { cacheType: string }) {
      // Time between byte counters excludes signing, server conversion and native image decode.
      if (uri && cacheType === "none" && first && last && last.at - first.at >= 1) {
        sharedTransferSpeedEstimator.recordObservation({
          url: uri,
          environmentId,
          wireBytes: last.loaded - first.loaded,
          bodyTransferMs: last.at - first.at,
          confirmedNetwork: true,
          source: "expo-image-progress",
        });
      }
      reset();
    },
  };
}
