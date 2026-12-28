export type ForkVersion = readonly [major: number, minor: number, patch: number, fork: number];

export type ForkRelease = {
  readonly version: string;
  readonly apkUrl: string;
  readonly apkSizeBytes?: number;
  readonly apkSha256?: string;
  readonly sha256Url?: string;
};

export type ForkDownloadPhase = "downloading" | "verifying" | "ready";

export type ForkDownloadProgress = {
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly bytesPerSecond: number;
  readonly reconnectCount: number;
  readonly phase: ForkDownloadPhase;
};

const SHA256_PATTERN = /(?:sha256:)?\b([a-f0-9]{64})\b/i;

export function parseForkVersion(value: string): ForkVersion | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)-fork\.(\d+)$/.exec(value);
  return match
    ? [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
    : undefined;
}

export function compareForkVersions(left: string, right: string): number {
  const a = parseForkVersion(left);
  const b = parseForkVersion(right);
  if (!a || !b) return 0;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index]! > b[index]! ? 1 : -1;
  }
  return 0;
}

export function parseSha256Text(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = SHA256_PATTERN.exec(value.trim());
  return match?.[1]?.toLowerCase();
}

/** `previewTag` names the rolling prerelease a Preview build updates from; omit it for production. */
export function releaseFromGithub(value: unknown, previewTag?: string): ForkRelease | undefined {
  if (!value || typeof value !== "object") return undefined;
  const release = value as { tag_name?: unknown; assets?: unknown; name?: unknown };
  if (previewTag !== undefined && release.tag_name !== previewTag) return undefined;
  const version =
    previewTag !== undefined
      ? typeof release.name === "string"
        ? release.name.replace(/^T3 Fork Preview /, "")
        : undefined
      : typeof release.tag_name === "string"
        ? release.tag_name.replace(/^v/, "")
        : undefined;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  type AssetRecord = {
    name?: unknown;
    browser_download_url?: unknown;
    size?: unknown;
    digest?: unknown;
  };
  const apk = assets.find((asset) => {
    if (!asset || typeof asset !== "object") return false;
    const item = asset as AssetRecord;
    return (
      typeof item.name === "string" &&
      item.name.endsWith(".apk") &&
      typeof item.browser_download_url === "string"
    );
  }) as
    | {
        name: string;
        browser_download_url: string;
        size?: unknown;
        digest?: unknown;
      }
    | undefined;
  if (!version || !parseForkVersion(version) || !apk) return undefined;

  const sha256Asset = assets.find((asset) => {
    if (!asset || typeof asset !== "object") return false;
    const item = asset as AssetRecord;
    return (
      typeof item.name === "string" &&
      item.name === `${apk.name}.sha256` &&
      typeof item.browser_download_url === "string"
    );
  }) as { browser_download_url: string } | undefined;

  const apkSizeBytes =
    typeof apk.size === "number" && Number.isFinite(apk.size) && apk.size > 0
      ? Math.floor(apk.size)
      : undefined;
  const apkSha256 = typeof apk.digest === "string" ? parseSha256Text(apk.digest) : undefined;

  return {
    version,
    apkUrl: apk.browser_download_url,
    ...(apkSizeBytes !== undefined ? { apkSizeBytes } : {}),
    ...(apkSha256 ? { apkSha256 } : {}),
    ...(sha256Asset ? { sha256Url: sha256Asset.browser_download_url } : {}),
  };
}

export function isForkUpdateAvailable(current: string, latest: ForkRelease | undefined): boolean {
  return latest !== undefined && compareForkVersions(latest.version, current) > 0;
}

/** Newest production release that carries an APK. A release can hold Windows files only. */
export function latestReleaseFromGithub(value: unknown): ForkRelease | undefined {
  if (!Array.isArray(value)) return undefined;
  let latest: ForkRelease | undefined;
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { draft, prerelease } = entry as { draft?: unknown; prerelease?: unknown };
    if (draft === true || prerelease === true) continue;
    const release = releaseFromGithub(entry);
    if (release && (!latest || compareForkVersions(release.version, latest.version) > 0)) {
      latest = release;
    }
  }
  return latest;
}

export async function fetchForkRelease(
  repository: string,
  previewTag?: string,
): Promise<ForkRelease | undefined> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/releases${previewTag === undefined ? "?per_page=100" : `/tags/${previewTag}`}`,
      {
        headers: { Accept: "application/vnd.github+json" },
      },
    );
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return previewTag === undefined
      ? latestReleaseFromGithub(body)
      : releaseFromGithub(body, previewTag);
  } catch {
    return undefined;
  }
}

async function fetchSidecarSha256(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url);
    return response.ok ? parseSha256Text(await response.text()) : undefined;
  } catch {
    return undefined;
  }
}

/** Rejects without a published checksum: the native download only verifies against one. */
export async function resolveReleaseSha256(release: ForkRelease): Promise<string> {
  const sha256 =
    release.apkSha256 ??
    (release.sha256Url ? await fetchSidecarSha256(release.sha256Url) : undefined);
  if (!sha256) {
    throw new Error(
      "Could not read this release's checksum, so the APK cannot be verified. Try again.",
    );
  }
  return sha256;
}

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_KB = 1024;

export function formatMegabytes(bytes: number): string {
  return `${(Math.max(0, bytes) / BYTES_PER_MB).toFixed(1)} MB`;
}

export function formatTransferSpeed(bytesPerSecond: number): string | undefined {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return undefined;
  if (bytesPerSecond >= BYTES_PER_MB) {
    return `${(bytesPerSecond / BYTES_PER_MB).toFixed(1)} MB/s`;
  }
  return `${Math.round(bytesPerSecond / BYTES_PER_KB)} KB/s`;
}

export function downloadProgressRatio(progress: ForkDownloadProgress): number | undefined {
  if (progress.totalBytes <= 0) return undefined;
  return Math.max(0, Math.min(1, progress.downloadedBytes / progress.totalBytes));
}
