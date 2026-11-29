---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Recovery: macOS Bridge, Daemon, AX Tree, and Electron CDP

## Recovery Reflexes

- AX tree came back truncated with a trailing `… (stopped: …)` line → that is the traversal budget, not an error. Widen with `interceptor macos tree --max-nodes N` / `--max-ms N`, or scope tighter with `--app` / `--depth`. Large trees (e.g. Finder with the desktop) intentionally return a bounded partial instead of hanging.
- `interceptor macos text` on a password / secure field returns `•••` → secure fields are always redacted. That is correct behavior; do not retry expecting the value.
- Native control failed → `interceptor macos trust` to check permissions.
- `interceptor macos click X,Y --app <name>` answers `has no on-screen window under (X, Y)` or `window N is not on screen` → nothing was delivered. The window is minimized, the app is hidden, or the point is outside the app's windows. `interceptor macos windows --app <name>` lists frames and window ids; pass `--window <id>` when another window of the same app covers the point.
- `macos cdp app attach` says `inspector port N is held by …` → another app owns that port and nothing was signaled. Quit the target app, relaunch it with `open -g -a "<App>" --args --inspect=<free port>`, then attach with `--inspect-port <free port>`.
- A verb on an `app:` context answers `not available on Electron Path 0` → `eval`, `save`, and `screenshot` need Path A (`macos cdp launch` then `macos cdp connect`); reads, finds, clicks, and typing work on Path 0.
- `interceptor macos *` hangs or returns stale results → confirm exactly one bridge owns the socket `interceptor status` prints (`$TMPDIR/interceptor-bridge.sock`, the current user's temp dir; releases before 0.26 used `/tmp/interceptor-bridge.sock`); a leftover duplicate install can shadow the current one. Otherwise see install routes in repository scripts.
- `has no GUI login on this Mac, so launchd has no gui/<uid> session` (from `interceptor macos *` or the `status` bridge hint) → the CLI is running as an account that is not logged in at the screen (an ssh session, or a service account). The bridge is a LaunchAgent and exists only inside that account's GUI session; `launchctl bootstrap` cannot help because the domain does not exist. Run the CLI as the user the message names as owning the screen, or log this account in at the screen.
- `daemon pid N (…) holds port P but belongs to another user` → a second macOS account's daemon from a release before per-user ports (1.0.3) owns that port. Each account now has its own runtime files (`$TMPDIR/interceptor.{sock,pid,lock}`) and port pair (uid 501 keeps 19221/19222). Log that account out or reinstall Interceptor (the installer stops every account's daemon), then retry; do not try to unlink files under `/tmp`.
- `macos fs search` answered `partial: true` → the Spotlight deadline cut a pass; narrow `--scope` or `--kinds`, or raise `--timeout-ms`.
