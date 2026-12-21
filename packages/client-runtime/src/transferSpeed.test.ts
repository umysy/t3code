import { describe, expect, it, vi } from "vite-plus/test";
import {
  createTransferSpeedEstimator,
  MIN_BENEFICIAL_PREVIEW_SOURCE_BYTES,
  MIN_TRANSFER_SPEED_SAMPLE_BYTES,
  observeFetchResponseTransfer,
  observeImageResourceTiming,
  TRANSFER_SPEED_TTL_MS,
} from "./transferSpeed.ts";

describe("createTransferSpeedEstimator", () => {
  const envAUrl = "https://env-a.example.test/api/assets/tok/photo.png";
  const envBUrl = "https://env-b.example.test/api/assets/tok/photo.png";
  const sharedRelayUrl = "https://relay.example.test/api/assets/tok/photo.png";

  it("starts unknown with original-first strategy unless an explicit slow network hint is present", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    expect(estimator.getSnapshot(envAUrl, "env-a").mode).toBe("unknown");
    expect(estimator.shouldUseImagePreview({ url: envAUrl, environmentId: "env-a" })).toBe(false);

    const slowHintEstimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => true });
    expect(slowHintEstimator.shouldUseImagePreview({ url: envAUrl, environmentId: "env-a" })).toBe(
      true,
    );
    // Small images never use preview even with a slow hint.
    expect(
      slowHintEstimator.shouldUseImagePreview({
        url: envAUrl,
        environmentId: "env-a",
        sizeBytes: MIN_BENEFICIAL_PREVIEW_SOURCE_BYTES - 1,
      }),
    ).toBe(false);
    // Real high-speed observation overrides the initial navigator.connection slow hint.
    slowHintEstimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 12.7,
      confirmedNetwork: true,
      now: 1_000,
    });
    expect(
      slowHintEstimator.shouldUseImagePreview({
        url: envAUrl,
        environmentId: "env-a",
        now: 1_100,
      }),
    ).toBe(false);
  });

  it("learns high vs low speed from body transfer duration (excluding RTT and server work)", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    // High-speed link: 1.59 MB body in 12.7 ms (~1000 Mbps) even though total TTFB+work was 560 ms
    const fastAccepted = estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 12.72,
      ttfbMs: 560,
      totalDurationMs: 572.72,
      confirmedNetwork: true,
      includesServerWork: true,
      now: 1_000,
    });
    expect(fastAccepted.accepted).toBe(true);
    expect(estimator.getSnapshot(envAUrl, "env-a", 1_000).mode).toBe("original");
    expect(
      estimator.shouldUseImagePreview({
        url: envAUrl,
        environmentId: "env-a",
        sizeBytes: 1_590_000,
        now: 1_000,
      }),
    ).toBe(false);

    // Low-speed link on another environment: 1.59 MB body in 424 ms (~30 Mbps)
    const slowAccepted = estimator.recordObservation({
      url: envBUrl,
      environmentId: "env-b",
      wireBytes: 1_590_000,
      bodyTransferMs: 424,
      ttfbMs: 60,
      totalDurationMs: 484,
      confirmedNetwork: true,
      now: 1_000,
    });
    expect(slowAccepted.accepted).toBe(true);
    expect(estimator.getSnapshot(envBUrl, "env-b", 1_000).mode).toBe("preview");
    expect(
      estimator.shouldUseImagePreview({
        url: envBUrl,
        environmentId: "env-b",
        sizeBytes: 1_590_000,
        now: 1_000,
      }),
    ).toBe(true);
    // Low-speed link skips preview when a known small file has no benefit.
    expect(
      estimator.shouldUseImagePreview({
        url: envBUrl,
        environmentId: "env-b",
        sizeBytes: 96 * 1024,
        now: 1_000,
      }),
    ).toBe(false);
  });

  it("rejects cache hits, tiny samples, compressed unknown wire sizes, server-work total timings, and localhost", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    expect(
      estimator.recordObservation({
        url: "http://127.0.0.1:3773/api/assets/tok/photo.png",
        wireBytes: 2_000_000,
        bodyTransferMs: 10,
        confirmedNetwork: true,
      }),
    ).toMatchObject({ accepted: false, reason: "local-or-invalid-url" });

    expect(
      estimator.recordObservation({
        url: envAUrl,
        environmentId: "env-a",
        wireBytes: 2_000_000,
        bodyTransferMs: 1,
        fromCache: true,
      }),
    ).toMatchObject({ accepted: false, reason: "cache" });

    expect(
      estimator.recordObservation({
        url: envAUrl,
        environmentId: "env-a",
        wireBytes: MIN_TRANSFER_SPEED_SAMPLE_BYTES - 1,
        bodyTransferMs: 20,
        confirmedNetwork: true,
      }),
    ).toMatchObject({ accepted: false, reason: "too-small" });

    expect(
      estimator.recordObservation({
        url: envAUrl,
        environmentId: "env-a",
        wireBytes: 600_000,
        bodyTransferMs: 10,
        compressed: true,
        wireBytesExact: false,
        confirmedNetwork: true,
      }),
    ).toMatchObject({ accepted: false, reason: "compressed-size-unknown" });

    expect(
      estimator.recordObservation({
        url: envAUrl,
        environmentId: "env-a",
        wireBytes: 500_000,
        totalDurationMs: 600,
        includesServerWork: true,
      }),
    ).toMatchObject({ accepted: false, reason: "server-work-included" });

    // Unconfirmed instant load (<3ms total) is treated as suspected memory/disk cache.
    expect(
      estimator.recordObservation({
        url: envAUrl,
        environmentId: "env-a",
        wireBytes: 500_000,
        bodyTransferMs: 0.2,
        totalDurationMs: 0.5,
        confirmedNetwork: false,
      }),
    ).toMatchObject({ accepted: false, reason: "suspected-cache" });

    expect(estimator.getSnapshot(envAUrl, "env-a").mode).toBe("unknown");
  });

  it("isolates estimates per environment even when sharing a relay origin", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    estimator.recordObservation({
      url: sharedRelayUrl,
      environmentId: "env-fast",
      wireBytes: 1_590_000,
      bodyTransferMs: 13,
      confirmedNetwork: true,
      now: 1_000,
    });
    estimator.recordObservation({
      url: sharedRelayUrl,
      environmentId: "env-slow",
      wireBytes: 1_590_000,
      bodyTransferMs: 424,
      confirmedNetwork: true,
      now: 1_000,
    });

    expect(
      estimator.shouldUseImagePreview({
        url: sharedRelayUrl,
        environmentId: "env-fast",
        now: 1_000,
      }),
    ).toBe(false);
    expect(
      estimator.shouldUseImagePreview({
        url: sharedRelayUrl,
        environmentId: "env-slow",
        now: 1_000,
      }),
    ).toBe(true);

    // Resetting one environment leaves the other intact.
    estimator.resetEnvironment("env-fast");
    expect(estimator.getSnapshot(sharedRelayUrl, "env-fast", 1_000).mode).toBe("unknown");
    expect(estimator.getSnapshot(sharedRelayUrl, "env-slow", 1_000).mode).toBe("preview");
  });

  it("debounces transient blips and adapts cleanly when the same environment changes speed", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    // Start fast (1000 Mbps)
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 13,
      confirmedNetwork: true,
      now: 1_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 1_000).mode).toBe("original");

    // One slow blip should NOT flap mode.
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 424,
      confirmedNetwork: true,
      now: 2_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 2_000).mode).toBe("original");

    // Recovery resets pending counter.
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 13,
      confirmedNetwork: true,
      now: 3_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 3_000).mode).toBe("original");

    // Sustained drop to 30 Mbps (2 confirming samples) switches to preview.
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 424,
      confirmedNetwork: true,
      now: 4_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 4_000).mode).toBe("original");
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 424,
      confirmedNetwork: true,
      now: 5_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 5_000).mode).toBe("preview");

    // Sustained speedup back to 1000 Mbps using 75 KB preview images switches back to original.
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 75_000,
      bodyTransferMs: 0.6,
      confirmedNetwork: true,
      now: 6_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 6_000).mode).toBe("preview");
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 75_000,
      bodyTransferMs: 0.6,
      confirmedNetwork: true,
      now: 7_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 7_000).mode).toBe("original");
  });

  it("expires stale estimates after TTL and subtracts observed minRttMs for total-duration downloads", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    // Seed baseline RTT = 60 ms
    estimator.recordRtt({ url: envAUrl, environmentId: "env-a", rttMs: 60, now: 1_000 });
    // 6 MB PDF download in 108 ms total (60 ms RTT + 48 ms transfer = 1000 Mbps)
    const fastDl = estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 6_000_000,
      totalDurationMs: 108,
      now: 1_200,
    });
    expect(fastDl.accepted).toBe(true);
    expect(estimator.getSnapshot(envAUrl, "env-a", 1_200).mode).toBe("original");

    // After TTL elapses, estimate expires back to unknown.
    const expiredAt = 1_200 + TRANSFER_SPEED_TTL_MS + 1;
    expect(estimator.getSnapshot(envAUrl, "env-a", expiredAt).mode).toBe("unknown");
  });

  it("holds current mode inside the 45-65 Mbps hysteresis band without flapping", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    // Start in preview mode (30 Mbps)
    estimator.recordObservation({
      url: envAUrl,
      environmentId: "env-a",
      wireBytes: 1_590_000,
      bodyTransferMs: 424,
      confirmedNetwork: true,
      now: 1_000,
    });
    expect(estimator.getSnapshot(envAUrl, "env-a", 1_000).mode).toBe("preview");

    // Repeated 55 Mbps samples (inside 45-65 Mbps hysteresis band) stay in preview.
    for (let i = 0; i < 4; i++) {
      estimator.recordObservation({
        url: envAUrl,
        environmentId: "env-a",
        wireBytes: 1_375_000,
        bodyTransferMs: 200, // 55 Mbps
        confirmedNetwork: true,
        now: 2_000 + i * 1_000,
      });
      expect(estimator.getSnapshot(envAUrl, "env-a", 2_000 + i * 1_000).mode).toBe("preview");
    }
  });

  it("observeFetchResponseTransfer excludes RTT/server work and rejects compressed responses with unknown wire length", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    // Compressed response WITHOUT Content-Length must NOT use inflated decoded bytes
    const compressedUnknown = observeFetchResponseTransfer({
      url: envAUrl,
      environmentId: "env-a",
      response: {
        ok: true,
        status: 200,
        headers: new Headers({ "content-encoding": "gzip" }),
      },
      bodyBytesRead: 600_000,
      requestStartedAt: 100,
      headersReceivedAt: 160,
      bodyCompletedAt: 170,
      confirmedNetwork: true,
      estimator,
      now: 1_000,
    });
    expect(compressedUnknown).toMatchObject({ accepted: false, reason: "compressed-size-unknown" });

    // Compressed response WITH accurate wire Content-Length (>= 48 KiB) uses wire bytes, not decoded length
    const compressedExact = observeFetchResponseTransfer({
      url: envAUrl,
      environmentId: "env-a",
      response: {
        ok: true,
        status: 200,
        headers: new Headers({ "content-encoding": "gzip", "content-length": "100000" }),
      },
      bodyBytesRead: 1_000_000,
      requestStartedAt: 100,
      headersReceivedAt: 160,
      bodyCompletedAt: 186.67, // 26.67 ms for 100 KB = ~30 Mbps (if decoded 1MB were used it'd look like 300 Mbps!)
      confirmedNetwork: true,
      estimator,
      now: 1_100,
    });
    expect(compressedExact?.accepted).toBe(true);
    expect(estimator.getSnapshot(envAUrl, "env-a", 1_100).mode).toBe("preview");

    // Uncompressed preview image with 500 ms server transcode TTFB but 0.6 ms body transfer -> ~1000 Mbps!
    const fastPreview = observeFetchResponseTransfer({
      url: envBUrl,
      environmentId: "env-b",
      response: {
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "image/jpeg",
          "content-length": "75000",
          "x-t3-image-preview": "1",
        }),
      },
      bodyBytesRead: 75_000,
      requestStartedAt: 100,
      headersReceivedAt: 660, // 60ms RTT + 500ms server work excluded!
      bodyCompletedAt: 660.6, // 0.6ms pure wire transfer!
      confirmedNetwork: true,
      estimator,
      now: 1_200,
    });
    expect(fastPreview?.accepted).toBe(true);
    expect(estimator.getSnapshot(envBUrl, "env-b", 1_200).mode).toBe("original");

    // Pre-buffered small body (<128 KiB read in <0.3 ms after stalled JS fetch headers) is rejected.
    const stalledRead = observeFetchResponseTransfer({
      url: envAUrl,
      environmentId: "env-a",
      response: {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/jpeg", "content-length": "75000" }),
      },
      bodyBytesRead: 75_000,
      requestStartedAt: 100,
      headersReceivedAt: 420,
      bodyCompletedAt: 420.1,
      confirmedNetwork: true,
      estimator,
      now: 1_300,
    });
    expect(stalledRead).toMatchObject({ accepted: false, reason: "buffered-body-stall" });
    expect(estimator.getSnapshot(envAUrl, "env-a", 1_300).mode).toBe("preview");
  });

  it("observeImageResourceTiming records network entries, rejects cache hits, and deduplicates repeat onLoad", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    const cacheUrl = "https://env-a.example.test/api/assets/tok/cached.png";
    const netUrl = "https://env-a.example.test/api/assets/tok/net.png";
    using _spy = vi.spyOn(performance, "getEntriesByName").mockImplementation((name) => {
      if (name === cacheUrl) {
        return [
          {
            name: cacheUrl,
            startTime: 10,
            requestStart: 10,
            responseStart: 11,
            responseEnd: 11.2,
            transferSize: 0,
            encodedBodySize: 1_590_000,
            deliveryType: "",
          } as unknown as PerformanceEntry,
        ];
      }
      if (name === netUrl) {
        return [
          {
            name: netUrl,
            startTime: 50,
            requestStart: 50,
            responseStart: 610, // 560ms RTT+server work excluded
            responseEnd: 622.7, // 12.7ms body transfer -> ~1000 Mbps
            transferSize: 1_590_400,
            encodedBodySize: 1_590_000,
            responseStatus: 200,
          } as unknown as PerformanceEntry,
        ];
      }
      return [];
    });

    expect(
      observeFetchResponseTransfer({
        url: cacheUrl,
        environmentId: "env-a",
        estimator,
        response: new Response(null),
        bodyBytesRead: 1_590_000,
        requestStartedAt: 10,
        headersReceivedAt: 11,
        bodyCompletedAt: 18,
      }),
    ).toMatchObject({ accepted: false, reason: "cache" });
    expect(
      observeImageResourceTiming(cacheUrl, { environmentId: "env-a", estimator, now: 1_000 }),
    ).toMatchObject({ accepted: false, reason: "cache" });
    expect(estimator.getSnapshot(cacheUrl, "env-a", 1_000).mode).toBe("unknown");

    const first = observeImageResourceTiming(netUrl, {
      environmentId: "env-a",
      estimator,
      now: 1_100,
    });
    expect(first?.accepted).toBe(true);
    expect(estimator.getSnapshot(netUrl, "env-a", 1_100).mode).toBe("original");
    expect(estimator.getSnapshot(netUrl, "env-a", 1_100).sampleCount).toBe(1);

    // Same startTime entry is deduplicated on remount/repeat onLoad.
    expect(
      observeImageResourceTiming(netUrl, { environmentId: "env-a", estimator, now: 1_200 }),
    ).toBeNull();
    expect(estimator.getSnapshot(netUrl, "env-a", 1_200).sampleCount).toBe(1);
  });
});
