---
author: agent
generated_by: Codex
created: 2026-11-18
status: active
reviewed: false
source: Interceptor tab lifecycle implementation and browser CLI contract
---

# Job-scoped browser tabs

Give the job and its cleanup step the same live, group-capable context and unique label. Before opening a tab, verify the label is free. This Bash example uses Bun and jq.

```bash
set -o pipefail
export INTERCEPTOR_CONTEXT="${JOB_BROWSER_CONTEXT:?set the browser context for this job}"
INTERCEPTOR_GROUP="job-$(bun -e 'console.log(crypto.randomUUID().replaceAll("-", "").slice(0, 28))')" || exit 1
export INTERCEPTOR_GROUP
group_absent() {
  interceptor --json group list | jq -es --arg g "$INTERCEPTOR_GROUP" \
    'length == 1 and (.[0] | .success == true and (.data | type == "array") and all(.data[]; .label != $g))'
}
group_absent || exit 1
```

In the job owner's finalization hook or CI cleanup step, wait for the browser-using child processes to exit. Then close the group's tabs and verify the result with the same environment.

```bash
interceptor group close "$INTERCEPTOR_GROUP" || true
group_absent
```

Preserve the job's exit status if it failed. Report cleanup failures and fail an otherwise successful job if cleanup cannot be verified. If the job created no tabs or the idle sweep already closed them, confirm that the label and the recorded tab IDs are gone in the original context.

By default, ten idle minutes make a group eligible for cleanup. The guarded sweep keeps pinned, audible, focused active and last-window tabs. A trusted input or change, a successful Interceptor edit, or a page-assigned `window.onbeforeunload` property also protects a tab. An edit stays recorded for that document's lifetime, including after undo. A listener registered only with `addEventListener("beforeunload", ...)` is invisible to the sweep. A quiet job can reach its idle limit before the child exits.

## A group the idle timer closed

If the idle timer closed a named group you were still using, the next read in that group reopens its last page in a background tab and says so in a `warning:` line. An input (click, type, keys) stops instead and asks you to read first, because refs from before the closure are gone. A group you closed yourself with `interceptor group close` stays closed.

## Session groups, other agents' groups, and tab reuse

(Moved here word for word from the 2.1.22 SKILL.md.)

- Browser commands operate inside managed Interceptor tab groups. Do not use `--any-tab` unless the user explicitly authorizes acting outside those groups.
- Supported agent shells get a soft per-session group automatically, labeled `s-<hash16>`, so bare commands reuse one tab per session and the idle sweeper has a cleanup unit. `INTERCEPTOR_SESSION_ID` is the harness-neutral contract; Interceptor also detects verified Maestro, Claude Code, and Codex session variables. Open your own page first (`interceptor open <url>`). While your session group is empty, input (click, type, keys, eval, navigate, tab close) refuses instead of landing on the tab the user is viewing; a read may answer from that tab with a `warning:` line, or refuse when other agents' groups are open. Pass `--any-tab` only when the user asked you to act on their tab. A browser without tab groups keeps the old fallback. `--shared-group` (or empty `INTERCEPTOR_GROUP=`) explicitly uses Interceptor's shared default group; it does not remove managed grouping. **Concurrent lanes often share one host session id**, so give each lane a unique `--group lane-<n>` or `INTERCEPTOR_SESSION_ID`. Explicit `--group <label>` and non-empty `INTERCEPTOR_GROUP` provide hard isolation by default: resolution stays within that group and cross-group targets are rejected unless `--any-tab` is explicitly authorized. `interceptor group list` shows the automatic label and marks yours `"own": true`. Every other `s-` group belongs to another agent that may still be working: leave it alone, even when asked to clean up; Interceptor closes it after it sits unused. Close another agent's group only when the user names that group.
- Close your group with `interceptor group close` (no label closes your own) when the job is done, unless the person asked to see the page or keep it open: then leave it open and say so. Closing your tabs, group or window is always safe: when they are the profile's last tabs, Interceptor leaves a blank tab open (`keptBlankTab` in the result) so the profile and its context stay. By default, the idle sweep may close it after ten minutes without tab activity in the group. In a `run` batch, `group close` can be the last line. A batch that changes the page (a click, typed text, keys, a select, an upload) does not end with `group close`: read what the change produced first, then close in your next call. The extension auto-closes groups after 10 minutes without tab activity by default; metadata polls such as `status` and `group list` do not keep a group alive. The timeout is configurable in the extension popup and is crash safety, not a substitute for cleanup.
- In a named group, including an automatic session group, `open` navigates the group's most-recent tab by default (address-bar semantics; the reused tab stays in the background unless you add `--activate`). Pass `--no-reuse` when you need to keep the current page and open another, for example before comparing two pages or fanning out. `tab new` creates by default; explicit `--reuse` navigates the group's most-recent tab. Shared-default `open` creates by default.
- A successful close in one selected profile reports its result. For partial, uncertain or multi-profile cleanup, check `interceptor group list --context <id>` in each affected profile. Verify absence only when that profile answers successfully.
