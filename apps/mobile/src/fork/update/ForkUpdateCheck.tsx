import * as Application from "expo-application";
import Constants from "expo-constants";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Modal, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { SettingsRow } from "../../features/settings/components/SettingsRow";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  cancelForkApkDownload,
  downloadForkApk,
  installForkApk,
  isInAppApkUpdaterAvailable,
} from "./forkApkUpdater";
import {
  downloadProgressRatio,
  fetchForkRelease,
  formatMegabytes,
  formatTransferSpeed,
  isForkUpdateAvailable,
  type ForkDownloadProgress,
  type ForkRelease,
} from "./forkUpdate.logic";

const previewTag: string | undefined = Constants.expoConfig?.extra?.fork?.previewTag;
const repository = Constants.expoConfig?.extra?.fork?.updateRepository;
// The installed APK's versionName; the bundled JS config can carry a different version.
const currentVersion = () => Application.nativeApplicationVersion ?? "0.0.0";

type UpdaterState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "downloading";
      readonly release: ForkRelease;
      readonly progress: ForkDownloadProgress;
    }
  | {
      readonly kind: "ready";
      readonly release: ForkRelease;
      readonly filePath: string;
      readonly needsPermission: boolean;
    }
  | {
      readonly kind: "error";
      readonly release: ForkRelease;
      readonly message: string;
    };

let updaterState: UpdaterState = { kind: "idle" };
const updaterListeners = new Set<() => void>();

function setUpdaterState(next: UpdaterState): void {
  updaterState = next;
  for (const listener of updaterListeners) listener();
}

function subscribeUpdaterState(listener: () => void): () => void {
  updaterListeners.add(listener);
  return () => {
    updaterListeners.delete(listener);
  };
}

function getUpdaterState(): UpdaterState {
  return updaterState;
}

let activeDownload: AbortController | undefined;

async function startInAppUpdate(release: ForkRelease): Promise<void> {
  if (!isInAppApkUpdaterAvailable()) {
    void tryOpenExternalUrl(release.apkUrl);
    return;
  }
  if (activeDownload) return;
  const controller = new AbortController();
  activeDownload = controller;
  setUpdaterState({
    kind: "downloading",
    release,
    progress: {
      downloadedBytes: 0,
      totalBytes: release.apkSizeBytes ?? 0,
      bytesPerSecond: 0,
      reconnectCount: 0,
      phase: "downloading",
    },
  });
  try {
    const result = await downloadForkApk(
      release,
      (progress) => {
        if (
          !controller.signal.aborted &&
          updaterState.kind === "downloading" &&
          updaterState.release.version === release.version
        ) {
          setUpdaterState({ kind: "downloading", release, progress });
        }
      },
      controller.signal,
    );
    if (controller.signal.aborted) return;
    const installResult = await installForkApk(result.filePath);
    if (controller.signal.aborted) return;
    setUpdaterState({
      kind: "ready",
      release,
      filePath: result.filePath,
      needsPermission: installResult === "needsPermission",
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    const message = error instanceof Error ? error.message : "Could not download update.";
    if (message.toLowerCase().includes("cancel")) {
      setUpdaterState({ kind: "idle" });
      return;
    }
    setUpdaterState({ kind: "error", release, message });
  } finally {
    if (activeDownload === controller) activeDownload = undefined;
  }
}

async function triggerInstall(release: ForkRelease, filePath: string): Promise<void> {
  try {
    const installResult = await installForkApk(filePath);
    setUpdaterState({
      kind: "ready",
      release,
      filePath,
      needsPermission: installResult === "needsPermission",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not launch installer.";
    setUpdaterState({ kind: "error", release, message });
  }
}

function showForkUpdate(gt: ReturnType<typeof useGT>, release: ForkRelease): void {
  Dialog.confirm({
    title: gt`T3 Code Fork ${{ version: release.version }} is available`,
    message: gt`Download the latest fork release?`,
    confirmText: gt`Download`,
    cancelText: gt`Later`,
    onConfirm: () => void startInAppUpdate(release),
  });
}

function ForkUpdateModal() {
  const gt = useGT();
  const state = useSyncExternalStore(subscribeUpdaterState, getUpdaterState, getUpdaterState);
  if (state.kind === "idle") return null;

  const progress = state.kind === "downloading" ? state.progress : undefined;
  const ratio = progress ? downloadProgressRatio(progress) : undefined;
  const speed = progress ? formatTransferSpeed(progress.bytesPerSecond) : undefined;
  const progressLine = progress
    ? progress.phase === "verifying"
      ? gt`Verifying APK checksum…`
      : [
          progress.totalBytes > 0
            ? `${formatMegabytes(progress.downloadedBytes)} / ${formatMegabytes(progress.totalBytes)}`
            : formatMegabytes(progress.downloadedBytes),
          speed,
          progress.reconnectCount > 0
            ? gt`reconnected ${{ count: progress.reconnectCount }}×`
            : undefined,
        ]
          .filter((part): part is string => Boolean(part))
          .join(" · ")
    : undefined;

  return (
    <Modal
      transparent
      animationType="fade"
      visible
      onRequestClose={() => {
        if (state.kind !== "downloading") setUpdaterState({ kind: "idle" });
      }}
    >
      <View className="flex-1 items-center justify-center bg-black/50 px-6">
        <View className="w-full max-w-sm gap-4 rounded-2xl bg-grouped-card p-5">
          <Text className="text-base font-t3-semibold text-foreground">
            {state.kind === "downloading"
              ? gt`Updating to ${{ version: state.release.version }}`
              : state.kind === "ready"
                ? gt`Update ${{ version: state.release.version }} ready`
                : gt`Update failed`}
          </Text>

          {state.kind === "downloading" && progress ? (
            <View className="gap-2">
              <View className="h-2 w-full overflow-hidden rounded-full bg-subtle">
                <View
                  className="h-full rounded-full bg-accent"
                  style={{ width: `${Math.round((ratio ?? 0) * 100)}%` }}
                />
              </View>
              {progressLine ? (
                <Text className="text-xs tabular-nums text-foreground-muted">{progressLine}</Text>
              ) : null}
            </View>
          ) : null}

          {state.kind === "ready" ? (
            <Text className="text-sm text-foreground-muted">
              {state.needsPermission
                ? gt`Allow installing apps from T3 Code Fork in Android settings, then tap Install.`
                : gt`APK verified. Tap Install if the system installer did not open.`}
            </Text>
          ) : null}

          {state.kind === "error" ? (
            <Text className="text-sm text-danger-foreground">{state.message}</Text>
          ) : null}

          <View className="flex-row justify-end gap-2">
            {state.kind === "downloading" ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  activeDownload?.abort();
                  cancelForkApkDownload();
                  setUpdaterState({ kind: "idle" });
                }}
                className="min-h-10 justify-center rounded-full bg-subtle px-4 active:opacity-60"
              >
                <Text className="text-sm font-t3-medium text-foreground">{gt`Cancel`}</Text>
              </Pressable>
            ) : null}

            {state.kind === "ready" ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setUpdaterState({ kind: "idle" })}
                  className="min-h-10 justify-center rounded-full bg-subtle px-4 active:opacity-60"
                >
                  <Text className="text-sm font-t3-medium text-foreground">{gt`Later`}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void triggerInstall(state.release, state.filePath)}
                  className="min-h-10 justify-center rounded-full bg-accent px-4 active:opacity-60"
                >
                  <Text className="text-sm font-t3-medium text-accent-foreground">
                    {gt`Install`}
                  </Text>
                </Pressable>
              </>
            ) : null}

            {state.kind === "error" ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setUpdaterState({ kind: "idle" })}
                  className="min-h-10 justify-center rounded-full bg-subtle px-3 active:opacity-60"
                >
                  <Text className="text-sm font-t3-medium text-foreground">{gt`Close`}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const url = state.release.apkUrl;
                    setUpdaterState({ kind: "idle" });
                    void tryOpenExternalUrl(url);
                  }}
                  className="min-h-10 justify-center rounded-full bg-subtle px-3 active:opacity-60"
                >
                  <Text className="text-sm font-t3-medium text-foreground">{gt`Browser`}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void startInAppUpdate(state.release)}
                  className="min-h-10 justify-center rounded-full bg-accent px-4 active:opacity-60"
                >
                  <Text className="text-sm font-t3-medium text-accent-foreground">{gt`Retry`}</Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}

export function ForkUpdateRow() {
  const gt = useGT();
  const [status, setStatus] = useState<"idle" | "checking" | "current" | "failed">("idle");
  return (
    <SettingsRow
      icon="arrow.down.circle"
      label={gt`Check for updates`}
      value={
        status === "checking"
          ? gt`Checking…`
          : status === "current"
            ? gt`Up to date`
            : status === "failed"
              ? gt`Could not check for updates`
              : undefined
      }
      valuePosition="below"
      disabled={status === "checking"}
      onPress={() => {
        if (!repository) return;
        setStatus("checking");
        void fetchForkRelease(repository, previewTag).then((release) => {
          if (!release) return setStatus("failed");
          if (isForkUpdateAvailable(currentVersion(), release)) {
            setStatus("idle");
            showForkUpdate(gt, release);
          } else {
            setStatus("current");
          }
        });
      }}
    />
  );
}

export function ForkUpdateLaunchCheck() {
  const gt = useGT();
  const checked = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks the external GitHub release once when the app mounts
  useEffect(() => {
    // gt changes with the language; check only once per launch.
    if (!repository || checked.current) return;
    checked.current = true;
    void fetchForkRelease(repository, previewTag).then((release) => {
      if (release && isForkUpdateAvailable(currentVersion(), release)) showForkUpdate(gt, release);
    });
  }, [gt]);
  return <ForkUpdateModal />;
}
