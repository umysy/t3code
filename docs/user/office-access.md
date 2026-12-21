# Windows office access

Office access opens a remote environment in a temporary desktop window. On the
remote host, configure `T3CODE_OFFICE_ORIGIN` with the exact HTTPS origin used
by the office computer. Give office access its own origin so existing clients can
keep using their current route, or add your personal devices to the trusted
allowlist below. Use a private network and keep the host's plain HTTP port off
untrusted networks. Set `T3CODE_OFFICE_TOTP_SECRET` on the host to a randomly
generated 32-character Base32 key and add that same key as a time-based entry in
Google Authenticator. Use a separate key for each host.

On Windows, set `T3CODE_DESKTOP_OFFICE_ORIGIN` to the same HTTPS origin when
launching T3 Code. Enter the current six-digit code. Locking Windows, closing
T3 Code, or losing the remote connection requires a fresh code. Minimizing
keeps the session open. A used code cannot be reused, and a session lasts at
most eight hours from sign-in. Launch a separate office window for each host.

Conversations remain on the remote host. The office window's temporary profile
does not preserve a conversation cache after closing. If this computer was
previously paired in a regular profile, remove that connection and revoke its
existing authorization on the host before switching to office access.
Office access limits the client's permissions to running and reading threads
and reading files. The remote thread can still run with Full access, and tasks
already accepted by the host continue running while the office window is locked.

## Trusted devices allowlist

To let your personal computer and trusted servers connect to the office origin
using normal T3 authorization without entering an office verification code, set
`T3CODE_OFFICE_TRUSTED_ADMIN_THUMBPRINT` on the host to the DPoP key thumbprint
of your designated local personal computer. Only that designated computer can
view, add, or remove entries under **Settings → Sharing & access → Office
trusted devices**. Trusted servers bypass the office code without gaining
permission to view or change the allowlist.
