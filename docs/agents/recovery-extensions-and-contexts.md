---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Recovery: Extensions, Contexts, and Tab Groups

## Recovery Reflexes

- `tab close <id>` / `tab switch <id>` returns "tab `<id>` is not in the interceptor group" → the error names your **target**: that tab is unmanaged. Work on a managed tab, or get explicit user authorization for `--any-tab`.
- Contexts gone after every browser restart (they come back only when the extension is loaded again by hand) → `interceptor diagnose extension`. A leftover old-ID entry on the extension folder makes the browser skip Interceptor at each start; `--fix` restarts the browser twice to move it aside, so ask the user before running it.
- `interceptor diagnose` says `extension snapshot X ≠ CLI Y` → read the copy in the parentheses. An `unpacked` copy: `interceptor reload --context <id>` picks up the installed files. A `store` copy: the same reload only asks the Chrome Web Store for an update, and nothing changes until the store has published Y; load the unpacked copy from `/Library/Application Support/Interceptor/extension` to get ahead of the store. Both copies share one extension ID (the store's), so keep one per profile.
- `diagnose` flags a context as the pre-store development copy (id `hkjb…`) → if it is the only Interceptor in that profile (loaded from `extension-legacy`, the repair for an old-ID-only profile), keep it. Run `interceptor diagnose extension`; only when it reports Interceptor running twice, remove this copy as it says, then `interceptor contexts rename <name> --context <new id>` restores its context name (the new ID starts with empty settings).
- `context '<id>' not found` → its browser profile closed (its last window went). `interceptor contexts open <id>` opens that profile and waits until the context connects. It opens a browser window, and starts the browser if it is not running; either can come to the front, so tell the user first on every platform, and ask before reopening a profile the person closed on purpose. On macOS, when the browser comes forward with the new window, the app that was in front is put back; on Windows and Linux it is not. Two exceptions: `context 'safari' not found` is usually Safari's worker asleep between commands, so re-issue the command, and if it keeps failing check that the Safari extension is enabled; and `app:`, `cdp:` and `ios:` contexts are not browser profiles, so `contexts open` does not apply (for `app:`, see `recovery-macos-and-cdp.md`). If it reports the context did not connect, run `interceptor diagnose extension` and tell the user; do not open it again.
- `multiple extensions connected, use --context <id>` → run `interceptor contexts`, then `export INTERCEPTOR_CONTEXT=<id>` for the lane (or pass `--context <id>`).
