# Windows office access

Office access opens a remote environment in a temporary desktop window. On the
remote host, configure `T3CODE_OFFICE_ORIGIN` with the exact HTTPS origin used
by the office computer. Use a private network and keep the host's plain HTTP
port off untrusted networks. Set `T3CODE_OFFICE_TOTP_SECRET` on the host to a
randomly generated 32-character Base32 key and add that same key as a time-based
entry in Google Authenticator. Use a separate key for each host.

Once `T3CODE_OFFICE_ORIGIN` is configured on a host, **every route (including
loopback `Host: localhost` / `127.0.0.1`, alternate Host headers, and T3
Connect) enforces office policy by default**. Only devices on the trusted
allowlist below (and the designated admin thumbprint on allowlist management
paths) can connect without an office verification code.

If you explicitly want loopback requests (`127.0.0.1` / `localhost`) to bypass
office policy on a personal PC whose server port is strictly loopback-only and
not reachable from untrusted networks, set
`T3CODE_OFFICE_ALLOW_LOOPBACK_BYPASS=true` (off by default; note this check
uses the HTTP `Host` header, so never enable it on a port exposed externally).

On Windows, set `T3CODE_DESKTOP_OFFICE_ORIGIN` to the same HTTPS origin when
launching T3 Code. Enter the current six-digit code (a one-step clock skew
window is tolerated). Locking Windows, putting Windows to sleep, closing T3
Code, or losing the remote connection requires a fresh code. Minimizing keeps
the session open. A used code cannot be reused, and a session lasts at most
eight hours from sign-in. Launch a separate office window for each host.

Conversations remain on the remote host. The office window's temporary profile
does not preserve a conversation cache after closing. If this computer was
previously paired in a regular profile, remove that connection and revoke its
existing authorization on the host before switching to office access.
Office access limits the client's permissions to running and reading threads
and reading files. The remote thread can still run with Full access, and tasks
already accepted by the host continue running while the office window is locked.

## Trusted devices allowlist

To let your personal computer and trusted servers connect using normal T3
authorization without entering an office verification code, configure
`T3CODE_OFFICE_TRUSTED_ADMIN_THUMBPRINT` on the host to the 43-character
base64url DPoP key thumbprint (`proof_key_thumbprint` in `auth_sessions` /
`auth_connect_devices`) of your designated local personal computer.

1. Pair your designated personal computer with the host before enabling office
   mode (or temporarily enable `T3CODE_OFFICE_ALLOW_LOOPBACK_BYPASS=true` on a
   loopback-only port) and copy its 43-character `proof_key_thumbprint`.
2. Set `T3CODE_OFFICE_TRUSTED_ADMIN_THUMBPRINT` on the host and restart it.
3. Open **Settings → Sharing & access → Office trusted devices** from that
   designated personal computer to add your personal computer and any trusted
   servers.

Only that designated computer can view, add, or remove entries. Trusted servers
bypass the office code without gaining permission to view or change the
allowlist.

On your **personal PC itself**, if you also want to manage its own allowlist
from the local T3 desktop window (`127.0.0.1`, which uses a browser session
cookie without a DPoP thumbprint), set `T3CODE_OFFICE_ALLOW_LOCAL_ADMIN=true`
(and `T3CODE_OFFICE_ALLOW_LOOPBACK_BYPASS=true` if the local desktop window
also needs to sign in without a DPoP thumbprint) on the personal PC's
loopback-only server. Do **not** set these flags on remote servers.

> **Note on Full Access:** Office mode restricts the office client's HTTP/RPC
> permissions and protects sessions after lock/exit/disconnect, but while an
> unlocked office session is actively running a Full Access agent on the remote
> host, the agent itself runs with the host OS user's filesystem permissions.
