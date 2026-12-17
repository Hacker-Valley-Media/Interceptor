---
author: agent
generated_by: Claude Code
created: 2026-12-14
status: active
reviewed: false
source: interceptor-browser SKILL.md as installed with Interceptor 2.1.22, copied here word for word
---

# Command rules in full

The SKILL.md gives these in short form. This is their original wording with every detail.

## Commands

- Use compound commands (`open`, `websearch`, `read`, `act`, `inspect`) before low-level verbs.
- `act` on the same page returns what changed (text added or removed, element states, new refs) and no tree; refs from your last read still work unless it lists them as removed. `act <ref> --tree` adds the whole tree; after a navigation the tree and page text print anyway. `act <ref> --until "<text>"` waits for that text after the action.
- Wait for a condition, not a time: `wait --text "<t>"`, `--gone "<t>"`, `--url "<t>"`, `--selector <css> [--count N]`, `--gone-selector <css>` (default timeout 10 s). Do not put `sleep` or `setTimeout` inside `eval`.
- Check a result before reporting it done: `interceptor verify --text|--url|--selector …` on the page, `--file <path> [--contains <t>]` for a saved file, `--app <name> --ax-text <t>` for a native app. Each check is passed, failed, or unverifiable (exit 0, 1, 2). <!-- os:darwin -->
- Check a result before reporting it done: `interceptor verify --text|--url|--selector …` on the page, `--file <path> [--contains <t>]` for a saved file. Each check is passed, failed, or unverifiable (exit 0, 1, 2). <!-- os:win32,linux -->
- Several commands in one call: `interceptor run -` reads one command per line (no `interceptor` prefix) and `expect <verify flags>` lines, and stops at the first failure.
- Structured data comes back in one fast call: `table`, `links`, `forms`, `query <css>`, `attr <ref> <name>`. Prefer them to an `eval` scraper. `read --viewport` (also `open`, `tree`) lists only what is on screen.
- A text-mode `screenshot` writes the image under `$TMPDIR/interceptor/screenshots` and prints its `filePath`; `--data-url` (or `--json`) returns it inline.
- `websearch "<query>"` searches through the browser's configured default provider in an Interceptor-managed background tab and returns the provider page. It is not Google-specific. `find "<query>"` never navigates: it searches the current page's complete rendered-text snapshot plus accessible elements. Use `find --text-only` for passages and `find --elements-only`/`--role` for controls.
- Prefer structured reads (`read`, `tree`, `text`, `inspect`, `scene`) before screenshots. Open `references/screenshot-policy.md` before screenshot-heavy work.

## Fast path


```bash
interceptor contexts                      # 0. Browser profiles connected. More than one? Pick the lane's once:
export INTERCEPTOR_CONTEXT=<id>           #    (or pass --context <id> on every call; the flag overrides the env)
interceptor status --verbose              # 1. Daemon + extension alive per context; eval --main availability
interceptor websearch "example docs"      # 2a. Default provider → managed background results tab
interceptor open "https://example.com" --tree-format compact   # 2b. Or open a known URL → wait + compact tree + text
interceptor read                          # 3. Current state (re-read after any mutation)
interceptor act e5                        # 4. Click ref e5 (refs come from `read`)
interceptor act e7 "example user"         # 5. Type into ref e7
interceptor act e7 "query" --submit       # Type and submit the form in one call (a typed Enter never submits)
interceptor inspect                       # 6. Tree + text + network in one read
```

If your harness truncates tool results, also set `INTERCEPTOR_TREE_MAX_CHARS` / `INTERCEPTOR_TEXT_MAX_CHARS` once (defaults 50000 / 8000); a truncated tree or text ends in a marker that says how to scope or widen. A `stale element [eN]` error means the element left the DOM and nothing was clicked or typed; refs never re-bind to look-alike elements, so `read` again. A `timeout … The outcome is unknown` means the action may still land; `read` before retrying it.

Inside this repo without `interceptor` on PATH, use `./dist/interceptor ...`.

## Other surfaces

If the target is **outside the page** - a native dialog, browser chrome (URL bar, profile picker), Save/Open file picker, OS notification, or any non-browser macOS app - load `interceptor-macos` instead. <!-- os:darwin -->
If the target is **outside the page** - a native dialog, browser chrome (address bar, profile picker), Save/Open file picker, OS notification, or any other app - load `interceptor-desktop` instead. <!-- os:win32,linux -->

If the target is an **Electron / Chromium desktop app's web contents** (Slack, VS Code, Notion, Descript, etc.), use the CDP/app reference from `interceptor-macos`: `references/cdp-app.md`. <!-- os:darwin -->
If the target is an **Electron / Chromium desktop app's web contents** (Slack, VS Code, Notion, Descript, etc.), use `interceptor desktop cdp` from `interceptor-desktop`. <!-- os:win32,linux -->

If the task is **breadth research** — "investigate / go deep on / find everything about X" across many sources — load `interceptor-research`, which layers a planner loop, source ledger, and verification pass on top of this surface.

## Do not default to troubleshooting

- User wants a browser task completed → run Interceptor commands.
- User wants Interceptor fixed, installed, or explained → that's a separate task; ask before diving into repo state.
- Inside the Interceptor repo, use this skill for live browser validation, not as the primary source of repo-development instructions.

## Workflows

Each workflow is a complete self-contained "you are doing X" procedure. Open the file when the task matches.

| Workflow | When to invoke |
|---|---|
| [`workflows/verify-deploy.md`](../workflows/verify-deploy.md) | "Verify the deploy", "check that X works on the page", reproducing a bug before touching code |
| [`workflows/read-and-extract.md`](../workflows/read-and-extract.md) | Compound page read + SPA state extraction — pull a specific value off a page |
| [`workflows/drive-rich-editor.md`](../workflows/drive-rich-editor.md) | Canva, Google Docs, Google Slides, design-tool layer manipulation — anything where DOM refs aren't enough |
| [`workflows/rich-editor-workflows.md`](../workflows/rich-editor-workflows.md) | Canva shape insertion, Docs table build+fill, Slides table insert — what works natively vs the `eval --main` last mile |
| [`workflows/task-state.md`](../workflows/task-state.md) | Durable task checkpoints, scoped lessons, compact resume and fresh browser completion checks |
| [`workflows/google-docs-fill-empty-table-cells.md`](../workflows/google-docs-fill-empty-table-cells.md) | Fill empty Docs table cells with the value above (canvas caret + per-char typing + Tab) |
| [`workflows/canva-custom-size-creation.md`](../workflows/canva-custom-size-creation.md) | Create a custom-size Canva design from home (normalized semantic replay) + monitor launch/handoff pattern |
| [`workflows/cook-in-canvas.md`](../workflows/cook-in-canvas.md) | Draw effects/markers directly through a page's own `CanvasRenderingContext2D` (Docs/Excalidraw), pixel-verified |
| [`workflows/cook-on-top-of-pages.md`](../workflows/cook-on-top-of-pages.md) | "Cook" a live page in-place — banners, HUDs, overlays that track real DOM, full-screen takeovers, over the real session |
| [`workflows/override-xhr.md`](../workflows/override-xhr.md) | Mutate a request before it hits the server — change params, force a status, throttle |
| [`workflows/capture-page-communication.md`](../workflows/capture-page-communication.md) | Capture WebSocket, Beacon, and BroadcastChannel activity without CDP |
| [`workflows/record-and-replay.md`](../workflows/record-and-replay.md) | Learn a real user flow, export a replay plan, run it back |
| [`workflows/screenshot-for-vlm.md`](../workflows/screenshot-for-vlm.md) | Take a screenshot the model will actually understand — VLM-budgeted, WebP, on-disk |
| [`workflows/multi-page-compare.md`](../workflows/multi-page-compare.md) | Compare facts across multiple pages (e.g. "who designed Python vs JavaScript") — sequential `open --text-only` per page |

## Completion

A browser job is complete only when:

- every claim about page state comes from a re-read (`read`/`inspect`) taken *after* the last mutation, not from the action's success alone;
- artifacts you produced (screenshots, saved files, captured payloads) are named by absolute path in the report;
- close your group unless asked to leave it open. For partial, uncertain or multi-profile cleanup, check `interceptor group list --context <id>` in each affected profile.

Report what failed or was skipped as prominently as what worked. Never report only the happy fields.


## Intro (2.1.22 wording)

Agent-operator skill for the Browser surface of Interceptor. Use the `interceptor` CLI (no prefix) to drive a live Chrome, Brave, or Safari session: pages, network, scene graph, monitor, screenshots. For native macOS apps load `interceptor-macos` instead. <!-- os:darwin -->
Agent-operator skill for the Browser surface of Interceptor. Use the `interceptor` CLI (no prefix) to drive a live Chrome, Brave, or Edge session: pages, network, scene graph, monitor, screenshots. For native apps load `interceptor-desktop` instead. <!-- os:win32 -->
Agent-operator skill for the Browser surface of Interceptor. Use the `interceptor` CLI (no prefix) to drive a live Chrome or Brave session: pages, network, scene graph, monitor, screenshots. For native apps load `interceptor-desktop` instead. <!-- os:linux -->

This installed skill is self-contained. Source checkouts also have `AGENTS.md`, but packaged users may only have the skill directory below `/Library/Application Support/Interceptor/skills`. <!-- os:darwin -->
This installed skill is self-contained. Source checkouts also have `AGENTS.md`, but packaged users may only have the `skills` folder in the Interceptor install folder (`%LOCALAPPDATA%\Programs\Interceptor\skills`). <!-- os:win32 -->
This installed skill is self-contained. Source checkouts also have `AGENTS.md`, but packaged users may only have the skill directory below `~/.local/share/interceptor/skills`. <!-- os:linux -->

Assume the person is using this browser and this Mac while you work. Never change the tab showing in a window they are using, never focus a window, and never bring the browser forward to make your own work easier or to test something. Stop at the first rung that works: <!-- os:darwin -->
Assume the person is using this browser and this computer while you work. Never change the tab showing in a window they are using, never focus a window, and never bring the browser forward to make your own work easier or to test something. Stop at the first rung that works: <!-- os:win32,linux -->

## References table (2.1.22 wording)

| File | Topic |
|---|---|
| [`references/browser-and-network.md`](browser-and-network.md) | Command selection, SPA extraction, request overrides, SSE capture, page-world `eval --main` cautions |
| [`references/page-communication-capture.md`](page-communication-capture.md) | P1 WebSocket, Beacon, and BroadcastChannel capture mechanics, commands, event shapes, and limits |
| [`references/rich-editors.md`](rich-editors.md) | Overview: Canva, Google Docs, Google Slides behavior, canvas-rendered editor input, WebGL camera apps, blob export capture (deep mechanics in the four `references/canvas-*`/`webgl-*`/`blob-*` files below) |
| [`references/canvas-rendered-editor-input.md`](canvas-rendered-editor-input.md) | Deep mechanic: caret / typing / key-nav inside canvas-rendered editors (Docs/Slides/Sheets) via dispatched events + iframe-window `KeyboardEvent`. The `eval --main` + `__interceptor_trust`/`userActivation` foundation lives here. |
| [`references/canvas-camera-overlays.md`](canvas-camera-overlays.md) | Deep mechanic: pan/zoom a WebGL map viewer + lat/lng DOM overlays (Web Mercator), URL-watcher pattern, CSS-filter restyle |
| [`references/webgl-camera-control.md`](webgl-camera-control.md) | Deep mechanic: generic, app-agnostic WebGL camera control + overlay anchoring |
| [`references/blob-export-capture.md`](blob-export-capture.md) | Deep mechanic: capture a webapp's client-side export bytes (PNG/PDF/SVG) with no Save dialog |
| [`references/monitor-and-replay.md`](monitor-and-replay.md) | Monitor session behavior, replay-plan generation, cross-tab/focus-follow notes |
| [`references/command-catalog.md`](command-catalog.md) | Full browser command surface with flags and examples |
| [`references/tab-lifecycle.md`](tab-lifecycle.md) | Idle-tab protection and closing a job's group on completion |
| [`references/screenshot-policy.md`](screenshot-policy.md) | VLM-aware screenshot budget table; agent-default recipe |
