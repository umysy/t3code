#!/usr/bin/env bash

set -euo pipefail

usage() {
  echo "Usage: $0 <server-port> <base-dir> <mobile-origin> <agent-device-command> <target-args...>" >&2
  exit 2
}

[[ $# -ge 5 ]] || usage

server_port="$1"
base_dir="$2"
mobile_origin="$3"
agent_device_command="$4"
shift 4

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

if ! pairing_output="$({
  T3CODE_PORT="$server_port" node apps/server/src/bin.ts auth pairing create \
    --base-dir "$base_dir" \
    --base-url "$mobile_origin" \
    --ttl 15m \
    --label "agent-mobile"
} 2>&1)"; then
  echo "Could not mint a mobile pairing credential." >&2
  exit 1
fi

pairing_url="$(printf '%s\n' "$pairing_output" | sed -n 's/^Pair URL: //p' | tail -n 1)"
if [[ -z "$pairing_url" ]]; then
  echo "Could not parse the mobile pairing URL." >&2
  exit 1
fi

deep_link="$(PAIRING_URL="$pairing_url" node - <<'NODE'
const query = new URLSearchParams({
  pairingUrl: process.env.PAIRING_URL,
  autoConnect: "1",
});
process.stdout.write(`t3code-dev://connections/new?${query}`);
NODE
)"

open_pairing_route() {
  if [[ "${agent_device_command##*[\\/]}" != agent-device.cmd ]] || ! command -v cygpath >/dev/null; then
    "$agent_device_command" "$@"
    return
  fi

  local command_path
  command_path="$(cygpath -aw -- "$agent_device_command")" || return
  MSYS2_ARG_CONV_EXCL='*' node - "$command_path" "$@" <<'NODE'
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.some((arg) => /["\r\n]/.test(arg))) process.exit(2);
const env = { ...process.env };
// Quoted environment expansions preserve URL percent escapes and ampersands across cmd.exe.
const quoted = args.map((arg, index) => {
  const name = `T3_PAIR_ARG_${index}`;
  env[name] = arg;
  return `"%${name}%"`;
});
const result = spawnSync(process.env.ComSpec ?? "cmd.exe", [
  "/d", "/v:off", "/s", "/c", `"${quoted.join(" ")}"`,
], { env, stdio: "inherit", windowsVerbatimArguments: true });
process.exitCode = result.status ?? 1;
NODE
}

launch_status=0
open_pairing_route open com.t3tools.t3code.dev "$deep_link" "$@" \
  >/dev/null 2>&1 || launch_status=$?
if (( launch_status != 0 )); then
  echo "AgentDevice exited with status $launch_status. Check the Device panel for the pairing result." >&2
  exit 1
fi

echo "Opened the existing Add Environment route with a fresh pairing credential."
