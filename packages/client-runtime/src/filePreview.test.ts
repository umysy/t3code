import { describe, expect, it } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import {
  buildImagePreviewUrl,
  buildPdfPagePreviewUrl,
  createFilePreviewTextCache,
  readFilePreviewResponse,
  shouldRequestTextPreviewRange,
} from "./filePreview.ts";
import { createTransferSpeedEstimator } from "./transferSpeed.ts";

describe("readFilePreviewResponse", () => {
  it("supports native AbortSignal implementations without throwIfAborted", async () => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "throwIfAborted", { value: undefined });
    await expect(readFilePreviewResponse(new Response("native text"), signal)).resolves.toEqual({
      text: "native text",
      truncated: false,
    });
  });

  it("stops consuming an unbounded response and cancels its stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal);
    expect(result.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("emits an initial progressive head chunk before the full stream completes", async () => {
    const encoder = new TextEncoder();
    const partials: Array<{ text: string; truncated: boolean }> = [];
    const chunks = [encoder.encode("a".repeat(2048)), encoder.encode("b".repeat(4096))];
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[index++];
        if (next) controller.enqueue(next);
        else controller.close();
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal, {
      partialThresholdBytes: 1024,
      onPartial: (partial) => partials.push(partial),
    });
    expect(partials).toEqual([{ text: "a".repeat(2048), truncated: true }]);
    expect(result).toEqual({
      text: `${"a".repeat(2048)}${"b".repeat(4096)}`,
      truncated: false,
    });
  });
});

describe("createFilePreviewTextCache", () => {
  it("evicts least recently used entries and clears by environment prefix", () => {
    const cache = createFilePreviewTextCache({ maxEntries: 2, maxChars: 100 });
    cache.set("env-1:a", { text: "alpha", truncated: false });
    cache.set("env-1:b", { text: "beta", truncated: false });
    expect(cache.get("env-1:a")?.text).toBe("alpha");
    cache.set("env-2:c", { text: "gamma", truncated: false });
    expect(cache.get("env-1:b")).toBeUndefined();
    expect(cache.get("env-1:a")?.text).toBe("alpha");
    cache.clearByPrefix("env-1:");
    expect(cache.get("env-1:a")).toBeUndefined();
    expect(cache.get("env-2:c")?.text).toBe("gamma");
  });
});

describe("preview URL helpers", () => {
  it("selects image preview URLs adaptively by observed transfer speed while respecting local bypass and formats", () => {
    const estimator = createTransferSpeedEstimator({ readSlowNetworkHint: () => false });
    for (const host of ["localhost:3030", "127.0.0.1", "[::1]:3030"]) {
      const local = `http://${host}/api/assets/tok.sig/photo.png?file-revision=rev1`;
      expect(buildImagePreviewUrl(local, { estimator, mode: "preview" })).toBe(local);
      expect(shouldRequestTextPreviewRange(600_000, local)).toBe(true);
    }
    const url = "https://host.test/api/assets/tok.sig/photo.png?file-revision=rev1";
    expect(shouldRequestTextPreviewRange(600_000, url)).toBe(false);
    // Unknown speed defaults to original-first (no cold transcode penalty).
    expect(buildImagePreviewUrl(url, { maxWidth: 960, quality: 80, estimator })).toBe(url);
    // Explicit preview mode still appends query parameters and preserves revision.
    expect(
      buildImagePreviewUrl(url, { maxWidth: 960, quality: 80, mode: "preview", estimator }),
    ).toBe(
      "https://host.test/api/assets/tok.sig/photo.png?file-revision=rev1&preview=1&w=960&q=80",
    );
    // Learned low speed (~30 Mbps) selects preview automatically.
    estimator.recordObservation({
      url,
      environmentId: "env-slow",
      wireBytes: 1_590_000,
      bodyTransferMs: 424,
      confirmedNetwork: true,
      now: 1_000,
    });
    expect(
      buildImagePreviewUrl(url, {
        maxWidth: 960,
        quality: 80,
        environmentId: "env-slow",
        estimator,
        now: 1_100,
      }),
    ).toBe(
      "https://host.test/api/assets/tok.sig/photo.png?file-revision=rev1&preview=1&w=960&q=80",
    );
    // Learned high speed (~1000 Mbps) on a different environment selects original automatically.
    estimator.recordObservation({
      url,
      environmentId: "env-fast",
      wireBytes: 1_590_000,
      bodyTransferMs: 13,
      confirmedNetwork: true,
      now: 1_000,
    });
    expect(
      buildImagePreviewUrl(url, {
        maxWidth: 960,
        quality: 80,
        environmentId: "env-fast",
        estimator,
        now: 1_100,
      }),
    ).toBe(url);
    expect(
      buildImagePreviewUrl("https://host.test/api/assets/tok.sig/icon.svg", {
        maxWidth: 960,
        mode: "preview",
        estimator,
      }),
    ).toBe("https://host.test/api/assets/tok.sig/icon.svg");
    expect(
      buildImagePreviewUrl("https://host.test/api/assets/tok.sig/anim.gif", {
        maxWidth: 960,
        mode: "preview",
        estimator,
      }),
    ).toBe("https://host.test/api/assets/tok.sig/anim.gif");
    expect(
      buildImagePreviewUrl("blob:https://host.test/123", {
        maxWidth: 960,
        mode: "preview",
        estimator,
      }),
    ).toBe("blob:https://host.test/123");
  });

  it("builds single-page PDF preview URLs only for signed HTTP assets", () => {
    expect(
      buildPdfPagePreviewUrl(
        "https://host.test/api/assets/tok.sig/report.pdf?file-revision=r1#page=3",
        {
          page: 3,
          previewOnly: true,
        },
      ),
    ).toBe(
      "https://host.test/api/assets/tok.sig/report.pdf?file-revision=r1&pdf-page=3&preview-only=1",
    );
    expect(buildPdfPagePreviewUrl("file:///local/report.pdf")).toBeNull();
    expect(buildPdfPagePreviewUrl("https://other.test/report.pdf")).toBeNull();
  });

  it("uses ranges for local transfers and caps large remote text previews", () => {
    expect(
      shouldRequestTextPreviewRange(600_000, "https://localhost.example.org/api/assets/a/b.txt"),
    ).toBe(false);
    expect(shouldRequestTextPreviewRange(0)).toBe(false);
    expect(shouldRequestTextPreviewRange(600_000)).toBe(false);
    expect(shouldRequestTextPreviewRange(FILE_TEXT_PREVIEW_MAX_BYTES)).toBe(false);
    expect(shouldRequestTextPreviewRange(FILE_TEXT_PREVIEW_MAX_BYTES + 1)).toBe(true);
  });
});
