---
author: agent
generated_by: Claude Code
created: 2026-12-14
status: active
reviewed: false
source: interceptor-browser SKILL.md as installed with Interceptor 2.1.22, moved here word for word
---

# Background work, hidden pages and trusted input

Read this when a page will not render in a hidden tab, needs a real paint, or needs trusted (OS-level) input. The person is using this browser and this Mac while you work: never change the tab showing in a window they are using, never focus a window, and never bring the browser forward to make your own work easier or to test something. <!-- os:darwin -->
Read this when a page will not render in a hidden tab, needs a real paint, or needs trusted (OS-level) input. The person is using this browser and this computer while you work: never change the tab showing in a window they are using, never focus a window, and never bring the browser forward to make your own work easier or to test something. <!-- os:win32,linux -->

## The ladder in full

1. **Plain background verbs.** `open`, `read`, `act`, `click`, `type`, `screenshot`, `net`, and the rest run on a hidden tab.
2. **`interceptor tab keepalive <id>`** when a page will not render while hidden (it reads visible and runs its animation frames).
3. **Your own window** when the page needs a real paint (video playback, a virtualized grid that measures itself): `interceptor window new [url]` opens a background window and moves your tab group into it, and `interceptor window new --tab <id>` does the same around a tab you already have. The tab showing there paints like a foreground tab even when the window is fully covered. `tab switch` changes only that window, but a tab switched in while the window is covered stays hidden: use `window new --tab <id>` for it. <!-- os:darwin -->
3. **Your own window** when the page needs a real paint (video playback, a virtualized grid that measures itself): `interceptor window new [url]` opens a background window and moves your tab group into it, and `interceptor tab switch <id>` there changes only that window. Read the page again to confirm it rendered; a covered window painting in the background is measured on the Mac only. <!-- os:win32,linux -->
4. **Trusted input without focus.** `interceptor act <ref> --trusted` (also `click`, `type`, `keys`) reaches any tab on a full install. `act` prints what changed on the page; `click` prints only whether the page reported the input. A tab that is not showing gets a background window of its own for the input and goes back where it was, and the result says whether the page reported it. No `tab switch` in the user's window, no `window focus`. <!-- os:darwin -->

`tab switch` in a window the user is working in and `window focus` are last resorts. Say so first, do one fast batch, and put the previous tab back.

## Hidden pages

- A page that will not render while hidden (empty grid, "Loading" that never resolves, an app that pauses on `document.hidden`): run `interceptor tab keepalive <id>`, then `read` again. The page reads as visible and its animation frames run; the user's view is untouched. Limits: IntersectionObserver and ResizeObserver callbacks still wait for a real paint, and background timers stay at Chromium's rate (about once per second after 10 s). When keepalive is not enough (a video that stays stalled, a virtualized grid with zero rows), put the page in your own window with `interceptor window new <url>`; do not `tab switch` in the user's window. Measured: a YouTube video stalled in a hidden tab even with keepalive and played within 3 s in its own background window; a virtualized options grid rendered 0 rows hidden and 16 in its own window; a Google Doc painted with keepalive alone. <!-- os:darwin -->
- A page that will not render while hidden (empty grid, "Loading" that never resolves, an app that pauses on `document.hidden`): run `interceptor tab keepalive <id>`, then `read` again. The page reads as visible and its animation frames run; the user's view is untouched. Limits: IntersectionObserver and ResizeObserver callbacks still wait for a real paint, and background timers stay at Chromium's rate (about once per second after 10 s). When keepalive is not enough (a video that stays stalled, a virtualized grid with zero rows), put the page in your own window with `interceptor window new <url>`; do not `tab switch` in the user's window. Check that it rendered with `read`; the measurements behind this are from the Mac. <!-- os:win32,linux -->

## Tabs and windows

- `interceptor open <url>`, `interceptor tab new <url>`, and `interceptor window new [url]` create background tabs and windows by default. Only `open --activate`, `tab new --activate`, `window new --activate`, `tab switch <id>`, and `window focus <id>` intentionally move browser focus. New tabs are created in the window that already holds Interceptor groups (the caller's own group's window first), not the window the user is focused on; the `tab new`/`open` result carries `windowId`.
- `interceptor window new [url]` gives your tab group its own background window: the new tab is the one showing there, and the group's other tabs move with it, so later `open` calls land in that window too. A `groupWarning` in the result means you are on the shared default group, which does not move; pass `--group <label>`.
- New transfers made with `window new --group my-group` avoid the browser crash. Groups already moved between windows by 2.1.11, or moved by dragging the whole group, can still crash when closed. Save your work and record the URLs, restart the browser, then restore the session or reopen the URLs in a fresh named group. Use `window new --group my-group` for later moves. Updating the extension alone does not clear the old browser state.

## Trusted input

- `--trusted` (or `--os`) refuses before sending anything when the operation is not available, and says why. Read `interceptor capabilities` when it refuses, or when you must know before planning several steps: `data.osInput` reports availability, foreground/background support and refusal reasons for click, key, type and move. The legacy `layers.os_input` flag requires click, key and type; it can be true while move is unavailable. <!-- os:darwin -->
- Before choosing `--trusted` (or `--os`), read `interceptor capabilities`. `data.osInput` reports availability, foreground/background support and refusal reasons for click, key, type and move. The legacy `layers.os_input` flag requires click, key and type; it can be true while move is unavailable. <!-- os:win32,linux -->
- With an older daemon, preserve legacy trusted dispatch and report that per-operation support was not provided. <!-- os:darwin -->
- A synthetic click with no observed DOM change returns a warning and sends no trusted click. Use `--trusted` (or `--os`) when one native click is required.
- With an older daemon, native browser input reports unavailable until the matching current Full package is installed. <!-- os:win32,linux -->
- Trusted browser input uses the Full native provider in a qualified graphical session. Windows click, key and type require an active tab in a visible, non-minimized foreground window. Clicks also check the input point; key and type do not check occlusion. Bring the window forward and remove any obstruction only when authorized, or use synthetic input. Read the page before any retry after possibly delivered input. <!-- os:win32 -->
- Browser OS input is unavailable in 2.1.12 because native browser window identity was not qualified in the tested desktop session. Click, key and type report unavailable and refuse before delivery. Use synthetic input. <!-- os:linux -->
- A trusted click does not need the tab brought on screen for the user. `interceptor act <ref> --trusted` (or `click <ref> --trusted`) is delivered to the tab's window in the background, and a tab that is not showing is moved to a background window of its own and back. `act` prints the page's changes; `click` ends `the page received it`, or fails with `the page reported none of it`. When the output does not show the state you wanted, read the page before sending anything again, because Interceptor never sends input twice for you. If it did not change, the usual cause is that the person is using the browser right then, so fall back to synthetic `click` or try again later. A tab navigated or switched to in a covered window can also miss input: run `interceptor window new --tab <id>`, then send it again. A ref inside an iframe (`e<frame>_<n>`) works the same way. If a `tab switch` in the user's window ever was the only way, `tab switch <prior>` back to the tab that was showing is allowed even though it is unmanaged. <!-- os:darwin -->
