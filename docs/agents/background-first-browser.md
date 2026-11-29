---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Background First: Browser Surface Details

**Browser surface:** `interceptor open <url>`, `interceptor tab new <url>`, and `interceptor window new [url]` create tabs and windows in the background by default. The user's currently-active tab stays active. When any window already holds Interceptor tab groups, new tabs are created there (the caller's own group's window first) rather than in the window the user is focused on; a new window is created only when the profile has no normal window. The only verbs that move the active tab or focused window are: `open --activate`, `tab new --activate`, `window new --activate`, `tab switch <id>`, `window focus <id>`, and `sessions restore <id> --activate`. A page that will not render while hidden is not a reason to switch tabs in the user's window: `interceptor tab keepalive <id>` makes it read as visible and run its animation frames in place, and a page that needs a real paint (video playback, a virtualized grid) goes in your own window with `interceptor window new <url>`. `window new` moves your named or session tab group into the new window; on the shared default group the result carries a `groupWarning` and the tab has no window of its own. If a `tab switch` in the user's window ever was the only way, `tab switch` back to the tab that was showing is allowed once even though that tab is unmanaged. Plain `sessions restore <id>` reopens the closed page as a background tab in your group; it does not bring back history or form state, and `--activate` is the browser's own full restore. The reuse path (`open --reuse`) preserves the reused tab's current focus state — call `open --reuse --activate` to also foreground it. Every other browser verb (`click`, `type`, `read`, `tree`, `text`, `inspect`, `screenshot`, `net`, `cookies`, `scroll`, etc.) operates on the target tab without disturbing the user's active tab.

One disclosed exception: when the default DOM-render screenshot fails outright on a heavy page, it auto-falls-back to the pixel path, which transiently borrows tab focus and scrolls the page (both restored; the result's `fallback` note says so). Pass `--no-fallback` when even a transient borrow is unacceptable — you get the DOM-render error instead. When you rely on per-agent tab isolation, treat a `groupWarning` field in a `tab new`/`open` result as a real signal: the tab was created but could not be grouped, so it is not isolated.

- A text-mode `screenshot` is a file under `$TMPDIR/interceptor/screenshots` (the result carries `filePath`); `--data-url` or `--json` returns the image inline.

Safari's browser context is `safari`. Use `interceptor --context safari <verb>` for page content; use `interceptor macos` only for Safari's native chrome, menus, dialogs, or native fallback capabilities.

Full contract + verb inventory + worked examples + pitfalls: [`.agents/skills/interceptor-macos/references/background-first.md`](../../.agents/skills/interceptor-macos/references/background-first.md).
