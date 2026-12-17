# Custom fork promotion

Use three isolated T3 homes for the custom fork. The development home is for active code changes, the test home is for seeded fixtures and surface verification, and the production home is the installed user environment.

## Development

Run the fork from its worktree so the runner selects a private `.t3` home and labels the server as development.

```powershell
vp run dev --home-dir .t3
```

Do not point development or test servers at `~/.t3/userdata`. The server rejects that combination through its environment role policy.

## Test

Run the scenario stack with a separate home. Scenario startup sets `T3CODE_ENVIRONMENT_ROLE=test` and recreates the home before each run.

```powershell
vp run scenarios:prove
```

For a repeatable Usage screen, use the fixture command in the test server. On POSIX, prepend `scripts/fixtures/cma-usage` to `PATH`. On Windows, startup PATH hydration can discard that override, so create a temporary `codex-multi-auth.cmd` in the checkout root with `@echo off` and `node "%~dp0scripts\fixtures\cma-usage\cma-fixture.mjs" %*`, then remove it after the test. The fixture refuses every role other than `test` and returns three accounts, including one disabled account, both quota windows, subscription expiry, and renewal metadata. Set `T3_CMA_FIXTURE_FAIL=1` before a forced refresh, or configure `T3_CMA_FIXTURE_FAIL_FILE` and create its marker file, to verify that the last good snapshot remains visible. Remove the variable or marker file and refresh again.

```powershell
$env:T3CODE_ENVIRONMENT_ROLE = "test"
$env:PATH = "$(Resolve-Path scripts/fixtures/cma-usage);$env:PATH"
vp run dev --home-dir .t3/cma-test --no-seed --memory-limit-gb 6
```

The CMA Usage test data must cover three accounts, a disabled account, both quota windows, subscription expiry, and retention after a failed refresh. Verify the Usage page in every available client before promotion.

## Promotion

Promote a change only after the focused tests, the affected package typecheck, and the client verification pass. Keep the test home available until the result is recorded. Start the production app separately with its normal production home after the test server has stopped.

## Upstream updates

When the official T3 fork changes, update the upstream base first, replay the custom feature commits, then run the same focused checks and Usage verification. Resolve conflicts at the adapter and client boundaries before changing official core behavior. Treat any required core change as a reviewed exception and record it with the promotion.

The dev runner prevents two modes from sharing one workspace and releases the workspace lock when the runner scope ends. On Windows it also samples the development process tree every 30 seconds and stops the stack when it exceeds the configured memory limit.

## Core exceptions

- `WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT` is 100 here, not the official 80. A local Windows build counts 96 files in `win-unpacked` (server compile cache 29, server unpacked files 26, Electron 16, `@cursor/sdk` 11, other 14), so the official limit rejects it. Re-check this value after each upstream update and remove the exception if the official build stays within 80.
