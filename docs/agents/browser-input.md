---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Input Layer Priority (browser)

| Layer | Use For | Avoid For |
|---|---|---|
| **Synthetic** (`act`, `click`, `type`, `keys`, dispatched events via `eval --main` with `event.__interceptor_trust = true`) | DEFAULT for all browser content. Rich-editor typing, canvas pan/zoom/click, design-tool layer select, form fills, button clicks. | Native macOS apps; OS-mediated dialogs that escape the page. |
| **`--os`** (CGEvent) | ESCALATION ONLY when synthetic is proven not enough — sites with anti-automation that checks beyond `event.isTrusted`, IME composition, OS dialogs. | Default browser interaction — the pre-load `userActivation` override already satisfies the activation gate. |
| **`interceptor macos`** | Native macOS apps. Browser chrome (URL bar, menu, Save/Open dialog). System notifications. Cross-app workflows. | Content inside a browser page — synthetic layer instead. |
| **`eval --main`** (with `__interceptor_trust` marker on dispatched events) | Canvas-rendered surfaces (Docs/Slides/Sheets cell input, WebGL pan/zoom, design-tool exports), monkey-patching for protocol sniffing. | Tasks a built-in compound command already covers — prefer named commands first. |

Trusted OS input (`--trusted`/`--os` and explicit `scene click --os`) is **delivery-gated, not focus-moving**. A synthetic click with no observed DOM change returns a warning and sends no trusted click; `--trusted` sends one. When the tab's window is OS-focused the event goes through the HID tap. When it is not, a full install delivers `click`, `type`, and `keys` to that window in the background: the frontmost app and the cursor do not change. A tab that is not showing (not the active tab of its window, or in a minimized window) gets a background window of its own: nothing is sent until it is there, and it goes back afterward. Safari has no tab groups, so there the tab must be showing in a window that is not minimized. Interceptor never sends input a second time for you. The result ends `the page received it`, fails with `the page reported none of it` (read the page before sending again), or is the plain delivery line when the page cannot answer. A pointer path (`os_move`) and a browser-only install refuse with a `hint`; there stay on synthetic input. Do not `tab switch` in a window the user is working in, and do not `window focus`.

The historical reflex of "site checks `isTrusted` → use `--os`" is no longer correct on most sites. `userActivation.isActive` reads `true` once Interceptor has acted in that frame (any input action, a bridged click, an event tagged `__interceptor_trust`, or `eval --main`); before that the page reads the browser's own value, so a page Interceptor has not touched cannot tell; dispatched events tagged with `__interceptor_trust` read `isTrusted: true` in `addEventListener` listeners that name `isTrusted` in their own source (they get a view of the event, so this is what page JS sees, not what the browser believes; a check inside a framework wrapper and `on*` handler properties still read false). Synthetic `click` and `act` carry the tag. Try synthetic first.

- `eN` and framed refs like `e2_7` are short-lived. They survive transient layout flicker (CSS transitions, scroll, an ancestor briefly toggling `display`) but **not** navigation, rerender that recreates the node, or removal. If `act <ref>` returns "stale element," the element was removed from the DOM and nothing was clicked or typed — re-run `read` or `find` for a fresh ref. A ref is never re-bound to another element with the same label; `find "<name>"` is the verb for search.

Deep mechanic notes (the `userActivation` override + `__interceptor_trust` marker, canvas-rendered editor input, blob export capture): [`.agents/skills/interceptor-browser/references/rich-editors.md`](../../.agents/skills/interceptor-browser/references/rich-editors.md).
