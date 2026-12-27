---
name: interceptor-browser
description: "Drive a signed-in Chrome / Brave / Safari session via the interceptor CLI: open/read pages, click, type, inspect DOM/text/network, automate rich browser editors and scene graphs, capture WebSocket/Beacon/BroadcastChannel traffic, record/replay flows, take VLM-budgeted screenshots, compare pages, and route to specific browser contexts with --context. Use for browser page content, tabs, forms, SPA extraction, request overrides, page communication capture, and deployment checks. Not for native macOS apps, Electron desktop app web contents, OS dialogs, browser chrome, or large scraping."
#os:win32 description: "Drive a signed-in Chrome / Brave / Edge session via the interceptor CLI: open/read pages, click, type, inspect DOM/text/network, automate rich browser editors and scene graphs, capture WebSocket/Beacon/BroadcastChannel traffic, record/replay flows, take VLM-budgeted screenshots, compare pages, and route to specific browser contexts with --context. Use for browser page content, tabs, forms, SPA extraction, request overrides, page communication capture, and deployment checks. Not for native apps, Electron desktop app web contents, OS dialogs, browser chrome, or large scraping."
#os:linux description: "Drive a signed-in Chrome / Brave session via the interceptor CLI: open/read pages, click, type, inspect DOM/text/network, automate rich browser editors and scene graphs, capture WebSocket/Beacon/BroadcastChannel traffic, record/replay flows, take VLM-budgeted screenshots, compare pages, and route to specific browser contexts with --context. Use for browser page content, tabs, forms, SPA extraction, request overrides, page communication capture, and deployment checks. Not for native apps, Electron desktop app web contents, OS dialogs, browser chrome, or large scraping."
metadata:
  short-description: Drive a real signed-in Chrome / Brave / Safari session via the interceptor CLI
#os:win32   short-description: Drive a real signed-in Chrome / Brave / Edge session via the interceptor CLI
#os:linux   short-description: Drive a real signed-in Chrome / Brave session via the interceptor CLI
---

# Interceptor Browser

Drive a live Chrome, Brave, or Safari session with the `interceptor` CLI: pages, network, scene graph, monitor, screenshots. Native macOS apps: load `interceptor-macos`. This skill is self-contained; its references and workflows sit beside this file. <!-- os:darwin -->
Drive a live Chrome, Brave, or Edge session with the `interceptor` CLI: pages, network, scene graph, monitor, screenshots. Native apps: load `interceptor-desktop`. This skill is self-contained; its references and workflows sit beside this file. <!-- os:win32 -->
Drive a live Chrome or Brave session with the `interceptor` CLI: pages, network, scene graph, monitor, screenshots. Native apps: load `interceptor-desktop`. This skill is self-contained; its references and workflows sit beside this file. <!-- os:linux -->

## Stay in the background

The person is using this browser and this Mac while you work. Never change the tab showing in their window, focus a window, or bring the browser forward. Stop at the first rung that works: <!-- os:darwin -->
The person is using this browser and this computer while you work. Never change the tab showing in their window, focus a window, or bring the browser forward. Stop at the first rung that works: <!-- os:win32,linux -->

1. Plain verbs (`open`, `read`, `act`, `click`, `type`, `screenshot`, `net`, ...) run on a hidden tab.
2. `interceptor tab keepalive <id>` when a page will not render while hidden.
3. `interceptor window new [url]` (your own background window) when it needs a real paint, such as video or a virtualized grid.
4. `interceptor act <ref> --trusted` (also `type`, `keys`) for trusted input. It needs no focus, clicks once and prints what changed; if nothing changed, read before sending it again. <!-- os:darwin -->

`tab switch` in the user's window and `window focus` are last resorts: say so first, do one fast batch, put the previous tab back. Before rungs 2-3, open `references/background-and-input.md`; for `--trusted`, open it when the command refuses or you cannot tell whether it is supported. <!-- os:darwin -->
`tab switch` in the user's window and `window focus` are last resorts: say so first, do one fast batch, put the previous tab back. Before rungs 2-3 or `--trusted`, open `references/background-and-input.md`. <!-- os:win32,linux -->

## Commands

Know the next few steps? Send them in one call. `run -` takes one command per line (no `interceptor` prefix), runs them in order, and stops at the first failure. An `expect <verify flags>` line checks the result. Each step's output is cut at 1,500 characters except the last; `--full` prints all of it. `--keep-going` runs the remaining lines after a failure, for lines that do not depend on each other. When a batch finishes the job, end it with `group close` and pass `--full`. A batch that changes the page (a click, typed text, keys, a select, an upload) does not end with `group close`: read what the change produced first, then close in your next call.

```bash
interceptor open "https://example.com/search" --tree-format compact   # 1. see the page and its refs
interceptor run - <<'EOF'                                             # 2. then every step you already know
act e7 "turing award" --submit
expect --text "Results"
EOF
interceptor run - --context main --group compare --full --keep-going <<'EOF'  # choose your context and group
open "https://example.com/a" --text-only
open "https://example.com/b" --text-only --no-reuse
group close
EOF
```

Single commands:

```bash
interceptor open "https://example.com" --tree-format compact   # load, wait, compact tree + text
interceptor act e5                        # click ref e5 (refs come from the last read)
interceptor act e7 "query" --submit       # type and submit (a typed Enter never submits)
interceptor read                          # current state
interceptor inspect                       # tree + text + network in one read
```

- If `act` printed the fact you need, stop. `act` on the same page prints what changed and no tree; refs from your last read still work unless it lists them as removed. `--tree` adds the tree (after a navigation it prints anyway); `--until "<text>"` waits after the action. Type refs without brackets.
- Wait for a condition, never a fixed time: `wait --text|--gone|--url "<t>"`, `--selector <css> [--count N]`, `--gone-selector <css>` (10 s default). No `sleep` or `setTimeout` inside `eval`.
- One call for structured data: `table`, `links`, `forms`, `query <css>`, `attr <ref> <name>`, before any `eval` scraper. `read --viewport` lists only what is on screen.
- `find "<q>"` searches the current page and never navigates (`--text-only`, `--elements-only`, `--role`). It finds controls on a page you have not read yet. `websearch "<q>"` searches the browser's default provider (not always Google) in a background tab.
- Verify consequential actions and uncertain results before claiming success or retrying. Use `verify --text|--url|--selector ...` or `--file <path> [--contains <t>]` (passed, failed, unverifiable = exit 0, 1, 2).
- In a named group `open` navigates the group's most recent tab; `--no-reuse` keeps it and opens another (comparing pages, fanning out).
- Structured reads before screenshots; open `references/screenshot-policy.md` before screenshot-heavy work. A text-mode `screenshot` prints its `filePath`.
- Plain text output; `--json` only for scripts. Several browser profiles: `interceptor contexts`, then `--context <id>` on each call, or `INTERCEPTOR_CONTEXT=<id>` in the environment (an `export` lasts for one shell call). Safari is `--context safari`: open `references/safari.md` first. <!-- os:darwin -->
- Plain text output; `--json` only for scripts. Several browser profiles: `interceptor contexts`, then `--context <id>` on each call, or `INTERCEPTOR_CONTEXT=<id>` in the environment (an `export` lasts for one shell call). <!-- os:linux -->
- Plain text output; `--json` only for scripts. Several browser profiles: `interceptor contexts`, then `--context <id>` on each call, or `$env:INTERCEPTOR_CONTEXT = "<id>"` in the PowerShell session. <!-- os:win32 -->
- `context '<id>' not found`: never switch to another. Safari: retry. Others: `references/troubleshooting.md`. <!-- os:darwin -->
- `context '<id>' not found`: never switch to another. Read `references/troubleshooting.md`, then `contexts open <id>`. <!-- os:win32,linux -->

More verbs, one line each (anything else: `interceptor help <verb>`):

- `scroll up|down|top|bottom` moves the window. `scroll <ref>` brings the element into view, including inside panels. For a nested panel, replace e9 with the ref from `query`.

```bash
interceptor query "#panel #details"
interceptor scroll e9
```

- `net log [--filter <text>] [--since 30s] [--limit N]` and `net headers [--filter <text>]` read past requests. `override "<url glob>" key=value` changes matching requests (`override clear`). Only when asked, `headers add <name> <value> --domain <host>` covers that host and subdomains. Omitting the domain affects every site. Either kind stays, across browser restarts, until `headers clear`.
- `eval "<js>"` prints the value (`--main` for page globals). `info` prints title and URL.
- `act <ref> "text" --append` adds to a field; without it the field is cleared first.
- `query "<css>"` gives refs for elements the tree does not list.
- `screenshot --out <path> [--selector <css>|--region x,y,w,h]`; `save --out <abs path> "<js giving a Blob or URL>"`.
- `scene` verbs are for canvas editors: `scene profile` first. `monitor start|stop`, then `monitor export <session id> --plan`, records steps.

More detail in `references/core-rules.md`.

## Tab groups

- Commands stay inside Interceptor's managed tab groups. Never pass `--any-tab` unless the user asked you to act outside them.
- Agent shells get their own session group (`s-<hash16>`). Open your own page first: while your group is empty, input refuses rather than landing on the user's tab.
- Every other `s-` group belongs to another agent that may still be working. Leave it, even during cleanup, unless the user names it. <!-- os:darwin -->
- Every other `s-` group belongs to another agent that may still be working: leave it alone, even when asked to clean up, unless the user names it. <!-- os:win32,linux -->
- Parallel lanes from one session each need a unique `--group lane-<n>` or `INTERCEPTOR_SESSION_ID`.
- When done, `interceptor group close` closes your own group. Leave it open if asked. For partial, uncertain or multi-profile cleanup, check `group list` in the affected profiles. See `references/tab-lifecycle.md`.

## Credentials

Never type a password or passcode as literal text, and never ask the user to paste one into chat. Type it by name: `interceptor type <ref> --secret <name>` (Interceptor's vault) or `--browser-login <host>` (a login already saved in a Chromium browser). Open `references/credentials.md` first. <!-- os:darwin -->
Never type a password or passcode as literal text, and never ask the user to paste one into chat. Type it by name: `interceptor type <ref> --secret <name>` (Interceptor's vault). Open `references/credentials.md` first. <!-- os:win32,linux -->

## Gotchas

- `open` prints `warning: the page answered HTTP <status>` when the page answered 400 or higher, and fails with the status when Chrome shows its own error page. That is the answer; do not retry or open `net` to find it.
- Chrome cancels background confirms and prompts. Only for an authorized answer, use `act <ref> --dialog accept|dismiss` (`--dialog-text <t>` answers a prompt). Check the report and verify the result.
- `timeout ... The outcome is unknown`: the action may still land. `read` before retrying; never replay input blindly.
- `stale element [eN]`: nothing was clicked or typed. Refs never re-bind, so `read` again.
- A synthetic click with no DOM change warns and sends no trusted click; use `--trusted` when a native click is required. <!-- os:darwin -->
- A synthetic click with no DOM change warns and sends no trusted click. Windows trusted input requires an active tab in a visible foreground window. Bring it forward only when authorized. <!-- os:win32 -->
- A synthetic click with no DOM change warns and sends no trusted click. Check `interceptor capabilities` for OS input support. <!-- os:linux -->
- `eval --main` and `save` can reload a strict-CSP page and lose unsaved state. Only `eval --main` accepts `--no-reload`. After a reload warning, read the page before acting again.
- Unknown flags exit 1 and name the flag: fix the flag, do not set `INTERCEPTOR_LAX_FLAGS=1`. A failed verb prints `error: ...` and exits non-zero: check `$?`.
- Selector verbs also search shadow roots. Truncated output ends in a marker saying how to scope or widen (`INTERCEPTOR_TREE_MAX_CHARS` / `INTERCEPTOR_TEXT_MAX_CHARS`).
- Stale extension after an update: `interceptor reload --context <id>`. More in `references/troubleshooting.md`. Inside this repo without `interceptor` on PATH, use `./dist/interceptor`.

## Workflows and references

Open a file when the task matches.

| File | When |
|---|---|
| `workflows/verify-deploy.md` | Verify a deploy or reproduce a bug on a page |
| `workflows/read-and-extract.md` | Pull a specific value off a page or SPA state |
| `workflows/multi-page-compare.md` | Compare facts across several pages |
| `workflows/drive-rich-editor.md`, `workflows/rich-editor-workflows.md` | Canva, Google Docs, Slides, design tools |
| `workflows/google-docs-fill-empty-table-cells.md`, `workflows/canva-custom-size-creation.md` | Those two exact jobs |
| `workflows/cook-in-canvas.md`, `workflows/cook-on-top-of-pages.md` | Draw on a page's canvas; overlays, banners, HUDs on a live page |
| `workflows/override-xhr.md` | Change a request before it reaches the server |
| `workflows/capture-page-communication.md` | WebSocket, Beacon, BroadcastChannel capture |
| `workflows/record-and-replay.md` | Record a user flow and replay it |
| `workflows/screenshot-for-vlm.md` | A screenshot the model will read |
| `workflows/task-state.md` | Checkpoints and resume for long jobs |
| `references/background-and-input.md` | Hidden pages, own window, trusted input, the 2.1.11 window-move crash |
| `references/tab-lifecycle.md` | Session groups, other agents' groups, tab reuse, cleanup |
| `references/credentials.md`, `references/safari.md`, `references/troubleshooting.md` | Passwords, Safari, errors and updates | <!-- os:darwin -->
| `references/credentials.md`, `references/troubleshooting.md` | Passwords, errors and updates | <!-- os:win32,linux -->
| `references/core-rules.md`, `references/command-catalog.md` | Full rule wording; every command and flag |
| `references/browser-and-network.md`, `references/page-communication-capture.md` | SPA extraction, overrides, SSE, page traffic |
| `references/rich-editors.md` and its `canvas-*`, `webgl-*`, `blob-*` files | Canvas editors, WebGL cameras, export capture |
| `references/monitor-and-replay.md`, `references/screenshot-policy.md` | Monitor sessions; screenshot budgets |

## Other surfaces

- Outside the page (native dialog, browser chrome, file picker, other apps): `interceptor-macos`. <!-- os:darwin -->
- Outside the page (native dialog, browser chrome, file picker, other apps): `interceptor-desktop`. <!-- os:win32,linux -->
- Electron or Chromium desktop app web contents: `interceptor-macos`, `references/cdp-app.md`. <!-- os:darwin -->
- Electron or Chromium desktop app web contents: `interceptor desktop cdp` from `interceptor-desktop`. <!-- os:win32,linux -->
- Research across many sources: `interceptor-research`.
- Asked to fix, install, or explain Interceptor itself: a separate task. Ask before digging into repo state.

## Completion

- Every page-state claim comes from output after your last change. `act` prints what changed; `read` again only if it does not show the fact.
- Name artifacts (screenshots, saved files, payloads) by absolute path.
- Your group is closed: `interceptor group close`, as the last line of a final `run -` that only reads, or in its own call after a batch that changed the page. If the person asked to see the page or keep it open, leave it open and say so. By default, the idle sweep may close it after ten minutes without tab activity in the group.

Report what failed or was skipped as prominently as what worked.

## Version

Written for Interceptor 2.1.31. Notes for older releases live in `references/background-and-input.md`.
