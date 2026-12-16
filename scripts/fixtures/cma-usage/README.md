# CMA Usage fixture

This fixture is a disposable `codex-multi-auth` command for the isolated T3 test environment. It is refused unless `T3CODE_ENVIRONMENT_ROLE=test`, so it cannot silently affect the normal user environment.

Add this directory to the test server's `PATH` before starting T3. It returns three accounts, including one disabled account, 5-hour and 7-day quota windows, and subscription expiry and renewal metadata.

To simulate a failed refresh for retention testing, set `T3_CMA_FIXTURE_FAIL=1` before the next forced refresh, or set `T3_CMA_FIXTURE_FAIL_FILE` to a marker-file path and create or remove that file while the test server is running. Remove the variable or marker file to restore the healthy snapshot.
