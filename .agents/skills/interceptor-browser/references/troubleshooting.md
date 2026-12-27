---
author: agent
generated_by: Claude Code
created: 2026-12-14
status: active
reviewed: false
source: interceptor-browser SKILL.md as installed with Interceptor 2.1.22, moved here word for word
---

# Errors, flags and extension updates

Read this when a command errors in a way the message does not explain, or the extension acts stale after an update.

- Unknown flags are rejected (exit 1, naming the flag and command) rather than ignored, so a typo never reads as success; `screenshot --out <path>` writes that file (`--save` writes an auto-named one in the current directory). Fix the flag instead of setting `INTERCEPTOR_LAX_FLAGS=1`.
- A verb whose result is a failure prints `error: …` and exits non-zero (every browser verb, including `back`/`forward` with no history). Check `$?` in scripts; do not grep stdout for `error:` to detect failure.
- `eval --main` can recover from strict CSP by stripping the blocking header and reloading the tab. The result discloses that reload and the CLI prints a `warning:` line for it, on success and on failure; `save` shares the same recovery. Treat it as state-changing because unsaved page state is lost. Pass `--no-reload` on a page whose state matters to get the CSP error instead; task verification always refuses the reload.
- CSS-selector verbs (`query`, `exists`, `count`, `click --selector`, `wait`, `table`, `attr`, `style`, `rect`, `screenshot --selector`) search open and closed shadow roots after the light DOM, so a control inside a web component is reachable by selector; light-DOM matches keep their order and `--nth` its meaning.
- If the extension behaves stale after a package update, run `interceptor reload --context <id>`: an unpacked copy picks up the installed files; a Chrome Web Store copy only asks the store for an update and keeps its version until the store publishes the new one. `interceptor contexts --verbose` shows which copy (store or unpacked) and version each context runs.
- If your harness truncates tool results, also set `INTERCEPTOR_TREE_MAX_CHARS` / `INTERCEPTOR_TEXT_MAX_CHARS` once (defaults 50000 / 8000); a truncated tree or text ends in a marker that says how to scope or widen. A `stale element [eN]` error means the element left the DOM and nothing was clicked or typed; refs never re-bind to look-alike elements, so `read` again. A `timeout … The outcome is unknown` means the action may still land; `read` before retrying it.
- Default to plain text output. Use `--json` only when piping into scripts or when a downstream tool needs a machine-readable contract.
- If multiple browser profiles are connected, run `interceptor contexts` and pass `--context <id>`. The person can save a default once with `interceptor contexts default <name>`; it is used only when a command names no context and several are connected.
- **A context that is gone (`context '<id>' not found`) means its browser profile closed. Run `interceptor contexts open <id>` and continue in that context once it is back. Never switch to another context, profile or browser, and never sign in somewhere else to continue: each context is its own signed-in account.** It opens a browser window that can come to the front: say so to the user first, and ask before reopening a profile they closed on purpose. If `contexts open` says the context did not connect, stop, run `interceptor diagnose extension`, and tell the user; do not run it again. `app:`, `cdp:` and `ios:` contexts are not browser profiles: never pass them to `contexts open`; reconnect them with the command that attached them.
- Safari is the exception: `context 'safari' not found` usually means its worker is asleep between commands, not that a profile closed. Re-issue the command; if it keeps failing, read `references/safari.md`. Never run `contexts open safari`. <!-- os:darwin -->
