# Speed up the fork's Android release build

Status: done
Implemented in 26ea5fd25b (2026-12-02): arm64-v8a only, Gradle cache and ccache. On `fork/main` and in 0.1.17-fork.2.
Target: next fork release (after 0.1.13-fork.5). Recorded 2026-11-30.

## Problem

`.github/workflows/fork-release.yml` run 46428204326 (0.1.13-fork.5) took about 56 minutes. Step times:

| Job     | Step                                              | Time     |
| ------- | ------------------------------------------------- | -------- |
| android | Assemble signed APK (`./gradlew assembleRelease`) | 54.4 min |
| android | Setup dependencies                                | 0.5 min  |
| windows | Build unsigned Windows x64 installer              | 3.1 min  |
| windows | Setup dependencies                                | 1.8 min  |

Windows is fine. Android is the whole cost.

## Cause

- The log shows CMake native builds for all four ABIs: `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64` (12 `buildCMakeRelWithDebInfo` tasks each). Every native module compiles four times.
- Nothing is cached between runs: no Gradle dependency/build cache, no compiler cache, on a 4-core `ubuntu-latest` runner.
- The APK carries all four ABIs (about 270 MB), which also makes downloading it to a phone slow.

## Options

1. **arm64-v8a only + Gradle cache** (proposed): pass `-PreactNativeArchitectures=arm64-v8a` to `assembleRelease`, and add `gradle/actions/setup-gradle` pinned by SHA like the other actions. Expected roughly 15–20 min and an APK of about 100 MB. Cost: the release APK will not install on 32-bit ARM phones or x86 emulators. Dev builds for the PC emulator (`vp run mobile:install`) are a separate path and unaffected.
2. **Cache only**: keep all four ABIs and add the Gradle cache. Full compatibility, smaller gain (guess 35–45 min).
3. Possible add-on to either: compiler cache (ccache) for the CMake builds.

The user has not picked an option yet (asked 2026-11-30, chose "spec first"). Confirm before implementing.

## Verification (agreed with the user)

After changing the workflow, dispatch one test build to measure the new time and check the APK installs on the user's phone, then delete the test draft release and its tag. Do not publish it.

## Upstream sync impact

None: only `.github/workflows/fork-release.yml`, which upstream does not have.
