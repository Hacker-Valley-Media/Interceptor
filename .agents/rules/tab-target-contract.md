---
paths:
  - "cli/commands/tabs.ts"
  - "extension/src/background/message-dispatch.ts"
  - "extension/src/background/resolve-tab.ts"
  - "extension/src/background/capabilities/tabs.ts"
---

# Tab-target resolution contract

These four files implement one contract. Keep the invariants; extend the two
pinning test files whenever you touch this surface.

1. **Resolution goes through `resolveWorkingTabId` only** (`resolve-tab.ts`):
   well-formed explicit `action.tabId` > `--tab` override (`msg.tabId`) >
   undefined (auto-target/active fallback). NaN never counts as explicit. Do
   not add a second resolution path — the tab handlers act on `action.tabId`
   when present, so any divergence makes the group gate validate a different
   tab than the one acted on.
2. **Exactly one auto-target persist, after the group gate.** Never add a
   pre-gate `setActiveTabId` (the active-tab fallback used to have one: a
   gate-rejected request poisoned the stored target for every following
   command). Handlers must not write the auto-target either — `tab_switch`'s
   handler-side write clobbered the ungrouped key on grouped switches.
3. **CLI ids are strict digits, taken from the first non-flag argument.**
   `tab close --json` is a valid no-arg close; `12abc` is a hard error, not a
   `parseInt` partial parse.
4. **Auto-target storage goes through the session-or-local fallback**
   (`sessionArea()` in `capabilities/tabs.ts`, inline in `message-dispatch.ts`)
   — `chrome.storage.session` is MV3-only and the MV2 Electron package shares
   these handlers.
5. **Tab creation pins to a normal window and surfaces grouping failure.**
   `tab_create` resolves placement via `resolveNormalWindowPlacement` (a
   created window carries the url — its initial tab IS the requested tab; do
   not create a second one). Grouping tolerates failure but must stay
   visible: when the group API exists and the tab still couldn't be grouped,
   the result carries `groupWarning` (`groupWarningFor`). Never downgrade
   that to a console.warn — per-agent isolation consumers key off it.

6. **Two gate exemptions.** *`tab switch` back to the user's tab:* the
   `tab_switch` handler records the window's active tab and the switching lane's group before activating the
   target, only when that tab is unmanaged (`switch-back.ts`); the dispatcher
   lets a `tab_switch` from the same group whose target is that recorded tab through the
   managed-group gate once (`consumeSwitchBack`), and skips the auto-target
   persist for that call. A managed prior is never recorded (it would overwrite
   the way back). *`dialog_collect` with the id of the arming it belongs to:* the
   page may have closed its tab after the action, so the answers are handed back
   anyway (`holdsDialogAction`). No id, another id or another action is refused,
   and that tab is not kept as the next target.

7. **`window new` moves the caller's named group, never the default one.** A
   tab group lives in one window, and adding a tab to a group that lives
   elsewhere pulls the tab back there. `window_create` calls
   `moveNamedGroupToWindow` before it groups the new tab, so a named or
   session group follows into the new window. The shared default group
   belongs to every lane and stays put; when the new tab lands in another
   window the result carries `groupWarning`. Pinned by
   `test/window-new-background.test.ts`.

Tests that pin this: `extension/src/background/resolve-tab.test.ts`, `test/tab-switch-back.test.ts`
(resolution precedence), `test/dialog-policy.test.ts` (the `dialog_collect` exemption)
and `test/tab-id-args.test.ts` (CLI arg forms). A
change that flips any invariant above must update both the tests and the
"Tab group isolation" section of `ARCHITECTURE.md`.
