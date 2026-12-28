import { expect, it, vi } from "vite-plus/test";

import {
  compareForkVersions,
  downloadProgressRatio,
  fetchForkRelease,
  formatMegabytes,
  formatTransferSpeed,
  isForkUpdateAvailable,
  parseSha256Text,
  releaseFromGithub,
  resolveReleaseSha256,
} from "./forkUpdate.logic";

const SAMPLE_SHA256 = "a".repeat(64);

it("orders fork releases numerically", () => {
  expect(compareForkVersions("0.1.12-fork.2", "0.1.12-fork.10")).toBe(-1);
  expect(compareForkVersions("0.1.12-fork.10", "0.1.13-fork.1")).toBe(-1);
});

it("selects an APK release asset along with size, digest, and sha256 sidecar", () => {
  const release = releaseFromGithub({
    tag_name: "v0.1.12-fork.2",
    assets: [
      {
        name: "T3.apk",
        browser_download_url: "https://example.test/T3.apk",
        size: 104_857_600,
        digest: `sha256:${SAMPLE_SHA256.toUpperCase()}`,
      },
      {
        name: "T3.apk.sha256",
        browser_download_url: "https://example.test/T3.apk.sha256",
      },
    ],
  });
  expect(release).toEqual({
    version: "0.1.12-fork.2",
    apkUrl: "https://example.test/T3.apk",
    apkSizeBytes: 104_857_600,
    apkSha256: SAMPLE_SHA256,
    sha256Url: "https://example.test/T3.apk.sha256",
  });
  expect(isForkUpdateAvailable("0.1.12-fork.1", release)).toBe(true);
  const preview = {
    tag_name: "fork-preview-latest",
    name: "T3 Fork Preview 0.1.15-fork.4",
    assets: [{ name: "preview.apk", browser_download_url: "https://example.test/preview.apk" }],
  };
  expect(releaseFromGithub(preview)).toBeUndefined();
  expect(releaseFromGithub(preview, "fork-preview-latest")?.version).toBe("0.1.15-fork.4");
  expect(
    releaseFromGithub({ ...preview, tag_name: "v0.1.15-fork.4" }, "fork-preview-latest"),
  ).toBeUndefined();
  // An x86_64 emulator build must not take the phone channel's arm64 APK.
  expect(releaseFromGithub(preview, "fork-preview-x86_64-latest")).toBeUndefined();
  expect(
    releaseFromGithub(
      { ...preview, tag_name: "fork-preview-x86_64-latest" },
      "fork-preview-x86_64-latest",
    )?.version,
  ).toBe("0.1.15-fork.4");
});

it("offers the newest APK when a later release holds only Windows files", async () => {
  const release = (version: string, file: string, state = {}) => ({
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    assets: [{ name: file, browser_download_url: `https://example.test/${version}/${file}` }],
    ...state,
  });
  using fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url) =>
      Response.json(
        String(url).includes("/tags/")
          ? { ...release("0", "T3.apk"), tag_name: "p", name: "T3 Fork Preview 0.1.20-fork.1" }
          : [
              release("0.1.18-fork.11", "T3.exe"),
              release("0.1.18-fork.12", "T3.apk", { draft: true }),
              release("0.1.18-fork.13", "T3.apk", { prerelease: true }),
              release("0.1.18-fork.9", "T3.apk"),
              release("0.1.18-fork.10", "T3.apk"),
            ],
      ),
    );
  expect((await fetchForkRelease("o/r"))?.version).toBe("0.1.18-fork.10");
  expect((await fetchForkRelease("o/r", "p"))?.version).toBe("0.1.20-fork.1");
  fetch.mockResolvedValue(Response.json([release("0.1.18-fork.11", "T3.exe")]));
  expect(await fetchForkRelease("o/r")).toBeUndefined();
});

it("parses SHA-256 digests from sha256sum files and GitHub asset digests", () => {
  expect(parseSha256Text(`${SAMPLE_SHA256}  T3-Code-Fork-0.1.13-fork.6.apk\n`)).toBe(SAMPLE_SHA256);
  expect(parseSha256Text(`sha256:${SAMPLE_SHA256.toUpperCase()}`)).toBe(SAMPLE_SHA256);
  expect(parseSha256Text("not-a-hash")).toBeUndefined();
});

it("resolves SHA-256 from sidecar URL when digest is absent on the asset", async () => {
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(`${SAMPLE_SHA256}  T3.apk\n`, { status: 200 }));

  expect(
    await resolveReleaseSha256({
      version: "0.1.13-fork.6",
      apkUrl: "https://example.test/T3.apk",
      sha256Url: "https://example.test/T3.apk.sha256",
    }),
  ).toBe(SAMPLE_SHA256);

  _fetch.mockResolvedValue(new Response("not found", { status: 404 }));
  await expect(
    resolveReleaseSha256({
      version: "0.1.13-fork.6",
      apkUrl: "https://example.test/T3.apk",
      sha256Url: "https://example.test/T3.apk.sha256",
    }),
  ).rejects.toThrow("checksum");
  await expect(
    resolveReleaseSha256({ version: "0.1.13-fork.6", apkUrl: "https://example.test/T3.apk" }),
  ).rejects.toThrow("checksum");
});

it("formats download progress size, speed, and clamped ratio", () => {
  expect(formatMegabytes(104_857_600)).toBe("100.0 MB");
  expect(formatTransferSpeed(3_670_016)).toBe("3.5 MB/s");
  expect(formatTransferSpeed(512_000)).toBe("500 KB/s");
  expect(formatTransferSpeed(0)).toBeUndefined();
  expect(
    downloadProgressRatio({
      downloadedBytes: 50,
      totalBytes: 100,
      bytesPerSecond: 10,
      reconnectCount: 0,
      phase: "downloading",
    }),
  ).toBe(0.5);
  expect(
    downloadProgressRatio({
      downloadedBytes: 50,
      totalBytes: 0,
      bytesPerSecond: 10,
      reconnectCount: 0,
      phase: "downloading",
    }),
  ).toBeUndefined();
});
