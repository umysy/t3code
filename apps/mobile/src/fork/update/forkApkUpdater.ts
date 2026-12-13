import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

import {
  resolveReleaseSha256,
  type ForkDownloadProgress,
  type ForkRelease,
} from "./forkUpdate.logic";

export type ForkApkDownloadResult = {
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
};

export type ForkApkInstallResult = "started" | "needsPermission";

interface NativeForkApkUpdater {
  downloadApk(
    url: string,
    version: string,
    expectedSizeBytes: number | null,
    expectedSha256: string | null,
  ): Promise<ForkApkDownloadResult>;
  cancelDownload(): void;
  installApk(filePath: string): Promise<ForkApkInstallResult>;
  addListener?: (
    eventName: "onDownloadProgress",
    listener: (event: ForkDownloadProgress) => void,
  ) => { remove(): void };
}

function getNativeUpdater(): NativeForkApkUpdater | null {
  if (Platform.OS !== "android") return null;
  if (typeof requireOptionalNativeModule !== "function") return null;
  return requireOptionalNativeModule<NativeForkApkUpdater>("ForkApkUpdater");
}

export function isInAppApkUpdaterAvailable(): boolean {
  return getNativeUpdater() !== null;
}

export async function downloadForkApk(
  release: ForkRelease,
  onProgress?: (progress: ForkDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<ForkApkDownloadResult> {
  const updater = getNativeUpdater();
  if (!updater) {
    throw new Error("In-app APK updater is unavailable on this build.");
  }
  const expectedSha256 = await resolveReleaseSha256(release);
  if (signal?.aborted) throw new Error("Download cancelled.");
  const subscription =
    onProgress && typeof updater.addListener === "function"
      ? updater.addListener("onDownloadProgress", onProgress)
      : undefined;
  try {
    return await updater.downloadApk(
      release.apkUrl,
      release.version,
      release.apkSizeBytes ?? null,
      expectedSha256,
    );
  } finally {
    subscription?.remove();
  }
}

export function cancelForkApkDownload(): void {
  getNativeUpdater()?.cancelDownload();
}

export async function installForkApk(filePath: string): Promise<ForkApkInstallResult> {
  const updater = getNativeUpdater();
  if (!updater) {
    throw new Error("In-app APK updater is unavailable on this build.");
  }
  return updater.installApk(filePath);
}
