// oxlint-disable effecttsgo/node-builtin-import -- Test uses temp files to verify prewarm and claim cache aliasing.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { CHAT_IMAGE_TINY_PREVIEW_MAX_CHARS } from "@t3tools/contracts";
import { afterAll, describe, expect, it, vi } from "@effect/vitest";

import {
  aliasImagePreviewCacheForFile,
  clearImagePreviewCacheForTesting,
  createTinyImagePreview,
  decodeJpeg,
  decodePng,
  drainImagePreviewPrewarmsForTesting,
  encodeJpeg,
  encodePng,
  getImagePreviewSchedulerStatsForTesting,
  hasPendingPrewarmForFile,
  getOrCreateImagePreview,
  parseImagePreviewRequest,
  prewarmImagePreviews,
  shutdownImagePreviewWorkersForTesting,
  TINY_PREVIEW_MAX_CHARS,
  transformImagePreviewBytes,
} from "./imagePreview.ts";

function makeGradientRgba(width: number, height: number, withAlpha: boolean): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      rgba[i] = Math.floor((x / width) * 255);
      rgba[i + 1] = Math.floor((y / height) * 255);
      rgba[i + 2] = ((x * 7 + y * 13) ^ (x >>> 2)) & 0xff;
      rgba[i + 3] = withAlpha && x < width / 4 ? 128 : 255;
    }
  }
  return rgba;
}

describe("imagePreview", () => {
  it("parses and clamps preview query parameters", () => {
    expect(parseImagePreviewRequest(new URLSearchParams(""))).toBeNull();
    expect(parseImagePreviewRequest(new URLSearchParams("preview=0"))).toBeNull();
    expect(parseImagePreviewRequest(new URLSearchParams("preview=1"))).toEqual({
      maxWidth: 1280,
      quality: 80,
    });
    expect(parseImagePreviewRequest(new URLSearchParams("preview=1&w=960&q=75"))).toEqual({
      maxWidth: 960,
      quality: 75,
    });
    expect(parseImagePreviewRequest(new URLSearchParams("preview=1&w=99999&q=10"))).toEqual({
      maxWidth: 2048,
      quality: 50,
    });
  });

  it("downscales large opaque PNGs to compact decodable JPEGs", () => {
    const srcRgba = makeGradientRgba(1600, 900, false);
    const png = encodePng(srcRgba, 1600, 900);
    expect(png.byteLength).toBeGreaterThan(64 * 1024);

    const preview = transformImagePreviewBytes(png, "image/png", { maxWidth: 800, quality: 80 });
    expect(preview).not.toBeNull();
    expect(preview!.mimeType).toBe("image/jpeg");
    expect(preview!.width).toBe(800);
    expect(preview!.height).toBe(450);
    expect(preview!.originalWidth).toBe(1600);
    expect(preview!.originalHeight).toBe(900);
    expect(preview!.bytes.byteLength).toBeLessThan(png.byteLength * 0.2);

    const roundTrip = decodeJpeg(preview!.bytes);
    expect(roundTrip).not.toBeNull();
    expect(roundTrip!.width).toBe(800);
    expect(roundTrip!.height).toBe(450);
    // Spot-check gradient colors to confirm accurate FDCT/IDCT color fidelity
    const midIdx = (225 * 800 + 400) * 4;
    expect(Math.abs(roundTrip!.rgba[midIdx]! - 128)).toBeLessThan(12);
    expect(Math.abs(roundTrip!.rgba[midIdx + 1]! - 128)).toBeLessThan(12);
  });

  it("preserves transparency by emitting a downscaled PNG when alpha < 255", () => {
    const srcRgba = makeGradientRgba(1200, 800, true);
    const png = encodePng(srcRgba, 1200, 800);
    expect(png.byteLength).toBeGreaterThan(64 * 1024);

    const preview = transformImagePreviewBytes(png, "image/png", { maxWidth: 400, quality: 80 });
    expect(preview).not.toBeNull();
    expect(preview!.mimeType).toBe("image/png");
    expect(preview!.width).toBe(400);
    expect(preview!.height).toBe(267);
    expect(preview!.bytes.byteLength).toBeLessThan(png.byteLength * 0.5);

    const roundTrip = decodePng(preview!.bytes);
    expect(roundTrip).not.toBeNull();
    expect(roundTrip!.hasTransparency).toBe(true);
    expect(roundTrip!.width).toBe(400);
  });

  it("downscales large baseline JPEGs and falls back safely on EXIF-rotated JPEGs", () => {
    const srcRgba = makeGradientRgba(1600, 1200, false);
    const jpg = encodeJpeg(srcRgba, 1600, 1200, 95);
    expect(jpg.byteLength).toBeGreaterThan(64 * 1024);

    const preview = transformImagePreviewBytes(jpg, "image/jpeg", { maxWidth: 640, quality: 75 });
    expect(preview).not.toBeNull();
    expect(preview!.mimeType).toBe("image/jpeg");
    expect(preview!.width).toBe(640);
    expect(preview!.height).toBe(480);
    expect(preview!.bytes.byteLength).toBeLessThan(jpg.byteLength * 0.5);

    // Inject an APP1 EXIF segment with Orientation=6 right after SOI (FF D8).
    const exifOrientation6 = new Uint8Array([
      0xff,
      0xe1,
      0x00,
      0x22,
      0x45,
      0x78,
      0x69,
      0x66,
      0x00,
      0x00, // Exif\0\0
      0x4d,
      0x4d,
      0x00,
      0x2a,
      0x00,
      0x00,
      0x00,
      0x08, // Big-endian TIFF, IFD0 @ 8
      0x00,
      0x01, // 1 entry
      0x01,
      0x12,
      0x00,
      0x03,
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x06,
      0x00,
      0x00, // Orientation = 6
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    const rotated = new Uint8Array(2 + exifOrientation6.byteLength + jpg.byteLength - 2);
    rotated.set(jpg.subarray(0, 2), 0);
    rotated.set(exifOrientation6, 2);
    rotated.set(jpg.subarray(2), 2 + exifOrientation6.byteLength);
    expect(decodeJpeg(rotated)).toBeNull();
  });

  it("falls back cleanly on small, animated, or malformed PNG inputs", () => {
    const tiny = encodePng(makeGradientRgba(16, 16, false), 16, 16);
    expect(
      transformImagePreviewBytes(tiny, "image/png", { maxWidth: 960, quality: 80 }),
    ).toBeNull();

    const corrupt = new Uint8Array(64 * 1024);
    corrupt.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    expect(
      transformImagePreviewBytes(corrupt, "image/png", { maxWidth: 960, quality: 80 }),
    ).toBeNull();
  });

  it("caches previews by revision key and invalidates when revision changes", async () => {
    clearImagePreviewCacheForTesting();
    const png = encodePng(makeGradientRgba(1280, 720, false), 1280, 720);
    const readSource = vi.fn(async () => png);

    const first = await getOrCreateImagePreview({
      cacheKey: "file-a:rev-1",
      mimeType: "image/png",
      sourceSize: png.byteLength,
      request: { maxWidth: 640, quality: 80 },
      readSource,
    });
    const second = await getOrCreateImagePreview({
      cacheKey: "file-a:rev-1",
      mimeType: "image/png",
      sourceSize: png.byteLength,
      request: { maxWidth: 640, quality: 80 },
      readSource,
    });
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(readSource).toHaveBeenCalledTimes(1);

    const updated = await getOrCreateImagePreview({
      cacheKey: "file-a:rev-2",
      mimeType: "image/png",
      sourceSize: png.byteLength,
      request: { maxWidth: 640, quality: 80 },
      readSource,
    });
    expect(updated).not.toBeNull();
    expect(readSource).toHaveBeenCalledTimes(2);
  });

  it("generates a strict-capped tiny inline preview with original dimensions", () => {
    expect(TINY_PREVIEW_MAX_CHARS).toBe(CHAT_IMAGE_TINY_PREVIEW_MAX_CHARS);
    const srcRgba = makeGradientRgba(1920, 1080, false);
    const png = encodePng(srcRgba, 1920, 1080);

    const tiny = createTinyImagePreview(png, "image/png");
    expect(tiny).not.toBeNull();
    expect(tiny!.width).toBe(1920);
    expect(tiny!.height).toBe(1080);
    expect(tiny!.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(tiny!.dataUrl.length).toBeLessThanOrEqual(CHAT_IMAGE_TINY_PREVIEW_MAX_CHARS);

    const raw = Buffer.from(tiny!.dataUrl.slice("data:image/jpeg;base64,".length), "base64");
    const decoded = decodeJpeg(new Uint8Array(raw));
    expect(decoded).not.toBeNull();
    expect(Math.max(decoded!.width, decoded!.height)).toBeLessThanOrEqual(32);
  });

  it("prewarms multi-size previews and aliases them across pending-to-claimed file copy", async () => {
    clearImagePreviewCacheForTesting();
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-img-prewarm-"));
    try {
      const pendingPath = NodePath.join(dir, "pending-abc.png");
      const claimedPath = NodePath.join(dir, "thread-1-abc.png");
      const png = encodePng(makeGradientRgba(1600, 900, false), 1600, 900);
      await NodeFSP.writeFile(pendingPath, png);

      const tiny = await prewarmImagePreviews({ filePath: pendingPath, mimeType: "image/png" });
      expect(tiny).not.toBeNull();
      expect(tiny!.width).toBe(1600);
      expect(tiny!.height).toBe(900);

      await NodeFSP.copyFile(pendingPath, claimedPath);
      const aliasedTiny = await aliasImagePreviewCacheForFile(pendingPath, claimedPath);
      expect(aliasedTiny).toEqual(tiny);

      const claimedStat = await NodeFSP.stat(claimedPath, { bigint: true });
      const claimedRev = `${claimedStat.dev}:${claimedStat.ino}:${claimedStat.size}:${claimedStat.mtimeNs}:${claimedStat.ctimeNs}`;
      const readSource = vi.fn(async () => png);

      const hit640 = await getOrCreateImagePreview({
        cacheKey: `${claimedPath}:${claimedRev}`,
        mimeType: "image/png",
        sourceSize: png.byteLength,
        request: { maxWidth: 640, quality: 80 },
        readSource,
      });
      const hit1280 = await getOrCreateImagePreview({
        cacheKey: `${claimedPath}:${claimedRev}`,
        mimeType: "image/png",
        sourceSize: png.byteLength,
        request: { maxWidth: 1280, quality: 80 },
        readSource,
      });
      expect(hit640).not.toBeNull();
      expect(hit640!.width).toBe(640);
      expect(hit1280).not.toBeNull();
      expect(hit1280!.width).toBe(1280);
      // Both variants were served from prewarmed aliased cache without reading disk again.
      expect(readSource).not.toHaveBeenCalled();
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("caps background prewarm concurrency to 1 and lets foreground previews bypass queued prewarms", async () => {
    clearImagePreviewCacheForTesting();
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-img-prio-"));
    try {
      const png = encodePng(makeGradientRgba(1600, 900, false), 1600, 900);
      const bg1 = NodePath.join(dir, "bg1.png");
      const bg2 = NodePath.join(dir, "bg2.png");
      await Promise.all([NodeFSP.writeFile(bg1, png), NodeFSP.writeFile(bg2, png)]);

      let bg1Done = false;
      let bg2Done = false;
      const p1 = prewarmImagePreviews({ filePath: bg1, mimeType: "image/png" }).finally(() => {
        bg1Done = true;
      });
      const p2 = prewarmImagePreviews({ filePath: bg2, mimeType: "image/png" }).finally(() => {
        bg2Done = true;
      });

      let fgStartedBeforeBgFinished = false;
      let observedActiveBg = 0;
      const fg = await getOrCreateImagePreview({
        cacheKey: "fg-priority:rev-1",
        mimeType: "image/png",
        sourceSize: png.byteLength,
        request: { maxWidth: 640, quality: 80 },
        readSource: async () => {
          observedActiveBg = getImagePreviewSchedulerStatsForTesting().activeBackground;
          fgStartedBeforeBgFinished = !bg1Done || !bg2Done;
          return png;
        },
      });

      expect(fg).not.toBeNull();
      expect(observedActiveBg).toBeLessThanOrEqual(1);
      expect(fgStartedBeforeBgFinished).toBe(true);
      await Promise.all([p1, p2]);
      await drainImagePreviewPrewarmsForTesting();
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("aliases in-flight upload prewarm non-blockingly onto the claimed copy", async () => {
    clearImagePreviewCacheForTesting();
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-img-nonblock-alias-"));
    try {
      const pendingPath = NodePath.join(dir, "pending-xyz.png");
      const claimedPath = NodePath.join(dir, "thread-1-xyz.png");
      const png = encodePng(makeGradientRgba(1600, 900, false), 1600, 900);
      await NodeFSP.writeFile(pendingPath, png);
      await NodeFSP.copyFile(pendingPath, claimedPath);

      let prewarmSettled = false;
      const prewarmPromise = prewarmImagePreviews({
        filePath: pendingPath,
        mimeType: "image/png",
      }).finally(() => {
        prewarmSettled = true;
      });

      // waitMs: 0 must return immediately without stalling behind the in-flight worker decode.
      await aliasImagePreviewCacheForFile(pendingPath, claimedPath, { waitMs: 0 });
      expect(prewarmSettled).toBe(false);

      // Once the upload prewarm finishes, the claimed copy's cache keys are populated automatically.
      await drainImagePreviewPrewarmsForTesting();
      const stillPending = hasPendingPrewarmForFile(claimedPath);
      await prewarmPromise;
      expect(stillPending).toBe(false);

      const claimedStat = await NodeFSP.stat(claimedPath, { bigint: true });
      const claimedRev = `${claimedStat.dev}:${claimedStat.ino}:${claimedStat.size}:${claimedStat.mtimeNs}:${claimedStat.ctimeNs}`;
      const readSource = vi.fn(async () => png);
      const hit640 = await getOrCreateImagePreview({
        cacheKey: `${claimedPath}:${claimedRev}`,
        mimeType: "image/png",
        sourceSize: png.byteLength,
        request: { maxWidth: 640, quality: 80 },
        readSource,
      });
      expect(hit640).not.toBeNull();
      expect(hit640!.width).toBe(640);
      expect(readSource).not.toHaveBeenCalled();
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await shutdownImagePreviewWorkersForTesting();
  });
});
