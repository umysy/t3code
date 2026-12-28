# CLI reference (`t3`)

The `t3` command runs and manages T3 Code servers, background services, remote access, threads, workflows, and diagnostics. Run `t3 --help` or `t3 <command> --help` for full flags.

See [Install T3 Code](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx t3@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `t3 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `t3 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `t3 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `t3 up`                  | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `t3 connect`             | Manage T3 Connect (`t3 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `t3 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `t3 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `t3 update [version]` | Update `t3` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `t3 install`          | Install this version as the `t3` command. To install the background service, run `t3 service install`.                                              |
| `t3 uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t3/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `t3 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `t3 project`  | Manage projects on the host (e.g. `t3 project add <path> --track <folder>`).                                                                                                                                                                     |
| `t3 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                           |

## Factory programs (Windows)

Use the Factory page to keep or close programs, decide requests and turn the factory on or off. In a terminal you can list programs and read their history. Run the commands on the computer running T3 Code. Use `--base-dir <path>` to select its profile.

- `t3 program list` shows pending requests first, then programs by state, with their `pid@startTimeMs`, name, project and thread, age, memory and listening status. Decide requests on the Factory page. Use `--all` to expand the summary of programs needed by agents.
- `t3 program log [program] [--limit n] [--before seq]` shows the newest actions first (20 by default, 1–100 per page). For example, `t3 program log 4220 --limit 5` looks for a running program first, then searches the log. If several match, use a full id such as `4220@1798455600000`. Pass the last sequence number to `--before` for older entries.

If T3 cannot start, run `t3 program off` in your own Windows terminal outside an agent job. This saves the setting only when no server is running for that profile. Once T3 starts, use the switch on the Factory page to turn the factory back on.

Turning the factory off leaves programs running and preserves the log, keeps and requests. T3 stops inspecting programs and holding sessions for them. On restart, an expired keep with an agreed close gets the same fresh ten minutes of observed idle time as after a server restart. If T3 turns the factory off, the page shows when and why. It stays off until you turn it on.

### Agent commands

For `keep` and `close`, T3 must verify the calling thread in a dedicated Windows agent job. The CLI is read-only in shared jobs and outside agent jobs, so agents can use `t3_program_keep` and `t3_program_close` with their thread credential instead.

- `t3 program close 4220@1798455600000 --reason "Tests finished"` closes the agent's own program immediately. For another thread it sends a request. A successful request exits with status 0. The agent must wait for your decision on the Factory page.
- `t3 program keep 4220@1798455600000 --for 2h --purpose "Design review"` keeps a program for `30m`, `2h` or `1d`. T3 asks when the time is up. An agent can add `--close-after` to propose automatic closing. Only you can agree on the Factory page.

For `keep` and `close`, copy the full `pid@startTimeMs` from `t3 program list`. A pid can be reused. If you enter only the pid, T3 shows the matching full id from the current list and leaves the program unchanged. With `--json`, a server reply contains `actor` and `result`. Refusals exit with status 1. If no reply arrives, check `t3 program list` before retrying.

### Linked computers and output

`list`, `log`, `keep` and `close` accept `--computer <name|id>`, for example `t3 program list --computer Workshop`. The local server matches the whole name without regard to case. If several match or none do, choose an id from the printed candidates. Omit the flag to work locally. With the flag, text starts with the computer name and id, and JSON includes `computer: { environmentId, label }`.

The link needs full access. Remote changes also require a full-access thread in default interaction mode that can use this computer's links. An agent can keep a remote program, but closing always sends a request. The destination records the sending computer and thread. If a reply is lost, check `t3 program list --computer <id>` before retrying.

Add `--json` for one document on stdout. The list returns the full `ProgramSnapshot` including protected programs. The log returns a `ProgramLogResult` with an `entries` array. Both include `projectNames` and `threadNames` keyed by id where titles are available. Unknown measurements are `null`. A positive `unreadSessions` means the list is incomplete. A stopped server, unsupported platform or failed read prints an error to stderr and exits with status 1.

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 environment` | Name this environment on every device (`t3 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `t3 auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `t3 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `t3 policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                               |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `t3 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `t3 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `t3 browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `t3 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `t3 triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
| `t3 feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
