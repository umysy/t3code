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

The CMA Usage test data must cover three accounts, a disabled account, both quota windows, subscription expiry, and retention after a failed refresh. Verify the Usage page in every available client before promotion.

## Promotion

Promote a change only after the focused tests, the affected package typecheck, and the client verification pass. Keep the test home available until the result is recorded. Start the production app separately with its normal production home after the test server has stopped.

## Upstream updates

Follow [docs/fork/MAINTENANCE.md](../fork/MAINTENANCE.md#4-syncing-an-official-release) when syncing the fork with a new official release.

## Core exceptions

The official Windows payload limit is 90 files. Only a fork-suffixed build retains the provisional ceiling of 360. The last measurement on the Windows release runner was 154 files on v0.1.16. Count the loose files in the new package using the artifact script before deciding whether to remove the exception.

The default telemetry tier is Off. Use the official telemetry controls to opt in to Minimal or Full. Check that initial consent and later changes both work and that managed policy, environment opt-outs and the separate mobile diagnostics choices are respected.
