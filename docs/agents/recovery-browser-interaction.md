---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Recovery: Browser Interaction

## Recovery Reflexes

- Stale ref → `read` or `find` again.
- Missing iframe element → `read --include-frames`.
- Canvas page has no DOM text → `canvas status`, `canvas log`, `canvas objects`.
- Rich editor exposes no usable DOM refs → `scene profile`.
- Action did nothing → `inspect` before retrying.
- `upload` timed out or the file never attached → the site likely creates its file input lazily. `interceptor click` the upload button first, then re-run `upload`. If the control only opens a native OS panel, drive it with `interceptor macos` (⌘⇧G → absolute path → Return).
- Network behavior unclear → `inspect --net-only` or `net log --filter <term>`.
- `--trusted` failed with `the page reported none of it` → `read` the page before sending anything again: silence is not proof, because input can land in a document the check cannot hear. Send it again only after confirming the action's expected effect is absent (a sent message, a saved form, a new page), since a repeat can submit twice. If it is absent, the usual causes are the browser being the frontmost app itself (it drops a left click posted to a window that is not key; the only call that gets past it raises the window over the person's, so it is not used; typing still lands) or a tab navigated or switched to in a covered window (`interceptor window new --tab <id>`, then send it again). Otherwise use synthetic input, or try again once the person has left the browser.
- A background click, type, or keys reported delivery without `the page received it` → the page could not answer (it navigated, an iframe holds the target, or it was a ⌘ or Ctrl chord). `read` the target before sending it again. Delivery is less reliable while the person is switching apps or while another lane changes the tab showing in that window.
- `window new` answered with a `groupWarning` → you are on the shared default group, which does not move, so the tab joined it in another window and is hidden there. Pass `--group <label>` (agent shells get a session group automatically) and run it again.
- `could not locate iframe N in the page, so nothing was clicked` → the trusted click could not place a framed ref. Click by screen point: `interceptor macos click X,Y --app <browser> --window <id>` (`screen_y = frame.y + (frame.height - innerHeight) + y`, with `frame` from `interceptor macos windows`; the page's own `screenY` / `outerHeight` read wrong in an unfocused window).
- A video will not start or a virtualized grid has zero rows in a hidden tab even after `tab keepalive` → open the page with `interceptor window new <url>`, or run `interceptor window new --tab <id>` for a tab you already have; the tab showing in your own background window paints even when the window is fully covered.
- `override` changed nothing → `key=value` rewrites the query string; the response flags are `--status`, `--body`, `--delay`. An override lives in the page it was set on, so set it after the page loads.
- `timeout: no response … The outcome is unknown` → do not replay a click, type, or upload blindly; `read` the page first, then retry deliberately.
- `unknown flag '--selector' for '<verb>'` → CSS targeting belongs to `click`; run `query "<css>"` to get an `e<ref>`, then `<verb> e<ref>`.
- `eval --main` or `save` printed `warning: … the tab was reloaded with its CSP header stripped` → the page's in-memory state is gone, and the expression already ran once in the reloaded page. Read the page to check whether its effect happened before running anything again, and rebuild any state you need (an open conversation, a half-filled form) first. On a stateful page, pass `--no-reload` to later `eval --main` calls so they return the CSP error instead of reloading. `save` has no `--no-reload`: rebuild the state its blob came from before running `save` again.
