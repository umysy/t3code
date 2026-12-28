# Fork releases

The fork workflows keep `umysy/t3code` aware of stable upstream releases and provide Windows and Android release paths.

## Upstream checks

`fork-upstream-check.yml` runs hourly and can also be dispatched manually. It reads the latest stable release from `pingdotgg/t3code`. For a new tag, it opens one issue in the fork with the merge, checks, build, and approval checklist. Prerelease and nightly tags are ignored.

## Cutting a release

1. Open **Fork release** under Actions and dispatch it on `fork/main` with a version such as `0.1.12-fork.1`. On any other branch its jobs are skipped.
2. Wait for the Windows x64 and Android jobs to build and upload their artifacts.
3. Review the generated draft release and publish it when the owner approves.

For a change that does not touch the phone, tick **windows_only**. The Android build is skipped and the release holds the Windows files alone. The Android app looks for the newest release that has an APK. Apps from before that lookup check only the latest release, so publish one full release and update the phones before the first Windows-only release.

The version must match `MAJOR.MINOR.PATCH-fork.N`. The `-fork.N` suffix keeps the build on electron-updater's `latest` channel while allowing normal SemVer ordering between fork releases and upstream versions.

The workflow checks out `fork/main`, installs dependencies with the shared `setup-ci-deps` action, and builds an unsigned Windows NSIS installer plus a signed Android APK. The release contains the installer, its blockmap, `latest.yml`, and `T3-Code-Fork-<version>.apk`.

The desktop auto-update feed points at `umysy/t3code`. Windows SmartScreen can warn because fork installers are unsigned.

The Android app is named **T3 Code Fork** and uses package `com.umysy.t3codefork`. Signing requires the `FORK_ANDROID_KEYSTORE_BASE64`, `FORK_ANDROID_KEYSTORE_PASSWORD`, `FORK_ANDROID_KEY_ALIAS`, and `FORK_ANDROID_KEY_PASSWORD` secrets. Back up the keystore because losing it means users must uninstall before installing a later release. The app checks the fork's newest GitHub release that has an APK from its About screen and once at launch, offering the APK when a newer fork version exists.
