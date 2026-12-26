# Slow APK download on the phone while Tailscale is on

Status: needs-triage
Recorded 2026-12-01. Mostly shipped in 0.1.13-fork.6 (`26ea5fd25bd`, 2026-12-02): an arm64-only APK of about 107 MB, and an updater that reconnects on a stall, resumes from the last byte, and verifies the checksum.
Left: the user has not said whether updating with Tailscale on is fast now, and the DNS guess below is untested.

## Problem

Downloading or updating the fork Android app from GitHub releases is very slow on the user's phone while Tailscale is on. With Tailscale turned off it is fast (user tested 2026-11-30). The phone does not use an exit node.

## What is known

- Tailnet (checked from the cloud machine, 2026-11-30): MagicDNS on, no global resolvers, no subnet routes on any device. The cloud machine offers itself as an exit node, but the phone does not use it. So download traffic should not go through Tailscale.
- Leading guess: Tailscale on Android takes over DNS ("Use Tailscale DNS"), so the phone may resolve GitHub's download host to a different, slower CDN server. Not verified.
- The cloud machine showed the same pattern downloading the Windows installer from GitHub: a fresh connection starts at 3–6 MB/s, then stalls at about 15 KB/s after 100+ MB. Resuming with a fresh connection each time it stalls got the file through.
- The APK holds four ABIs (about 270 MB); see `.scratch/fork-android-build-speed/spec.md`, where building arm64-v8a only would cut it to about 100 MB.

## To find out

1. On the phone, with Tailscale on, turn off "Use Tailscale DNS" and download again. Fast means DNS is the cause. (T3 mobile must then connect by 100.x IP rather than a `.ts.net` name.)
2. Read how the fork's in-app update downloads the APK (Android update dialog; it was still unverified as of 2026-11-25).

## Possible fixes to evaluate

- Smaller APK (arm64-v8a only).
- In-app updater downloads with resume: on a stall, reconnect and continue from the last byte, and verify the size and hash before installing.
- If DNS is confirmed, document the Tailscale DNS setting in the fork's user notes.

## Upstream sync impact

None: the updater lives in `apps/mobile/src/fork/update/`; notes go in `docs/fork/`.
