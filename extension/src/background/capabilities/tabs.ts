import {
  addTabToInterceptorGroup, ensureInterceptorGroup, interceptorGroupId,
  GROUP_LABEL_RE, ensureNamedGroup, addTabToNamedGroup, labelForGroupId,
  namedGroups, hydrateNamedGroups, hasTabGroupApi, managedGroupWindows, readoptNamedGroups,
  removeTabsAndEmptiedGroups, KEPT_WINDOW_NOTE
} from "../tab-group"
import { resolveTabLifecycle, policyMayDecideReuse, setReopenFloor } from "../tab-lifecycle"
import { waitForTabLoad } from "../content-bridge"
import { rememberPriorActive } from "../switch-back"
import { setKeepalive } from "../tab-keepalive"

type ActionResult = { success: boolean; error?: string; data?: unknown; tabId?: number }

// per-group auto-target key (mirrors message-dispatch's activeTabKey).
function activeTabKey(group?: string): string {
  return group ? `activeTabId:${group}` : "activeTabId"
}

// storage.session is MV3-only (Chrome 102+); the MV2 Electron package shares
// this handler, so fall back to storage.local exactly like message-dispatch.
function sessionArea(): chrome.storage.StorageArea {
  const storage = chrome.storage as typeof chrome.storage & { session?: chrome.storage.StorageArea }
  return storage.session ?? chrome.storage.local
}

// Resolve a normal (groupable) window to birth a new tab in. Precedence:
//   1. the window that already holds the caller's own group (named label, else
//      the default group) — so chrome.tabs.group never drags the tab across
//      windows to join it;
//   2. a window that already hosts ANY managed group (the focused one first,
//      then the one holding most, then getAll order) — agent tabs stay together
//      instead of following the user's focus into a fresh window, which used to
//      scatter one new per-session group into every window the user touched;
//   3. the focused normal window, else the first normal window, else create one.
// Without an explicit windowId, chrome.tabs.create opens in whatever window
// last had focus — which may be a popup, devtools, or app window, and tabs
// there can't be grouped (chrome.tabs.group rejects with "Tabs can only be
// moved to and from normal windows"). Returns {} when chrome.windows is
// unavailable (MV2/Electron) so the caller falls back to chrome.tabs.create's
// default placement.
//
// The create-a-window branch carries the target url INTO chrome.windows.create
// and returns the window's initial tab as `createdTab`: creating an empty
// window ships a New Tab Page tab, and a subsequent tabs.create would add a
// second tab next to that orphan NTP. With the url in create, the window's one
// tab IS the requested tab.
export type NormalWindowPlacement = { windowId?: number; createdTab?: chrome.tabs.Tab }

// Grouping is tolerated-to-fail, but a caller relying on per-agent isolation
// must see when it didn't happen. -1 with the group API present = a real
// failure worth surfacing; -1 without the API (MV2/Electron) is just normal.
export function groupWarningFor(groupId: number, groupApiAvailable: boolean): string | undefined {
  if (groupId === -1 && groupApiAvailable) {
    return "tab was not added to a tab group (non-normal window or transient group failure) — per-agent group isolation is not in effect for this tab"
  }
  return undefined
}

export async function resolveNormalWindowPlacement(focusNew: boolean, url: string, group?: string): Promise<NormalWindowPlacement> {
  if (!chrome.windows || typeof chrome.windows.getAll !== "function") return {}
  try {
    const normal = await chrome.windows.getAll({ windowTypes: ["normal"] })
    const home = await managedGroupWindows(group)
    if (home.own !== undefined && normal.some(w => w.id === home.own)) return { windowId: home.own }
    const hosting = normal
      .filter(w => w.id !== undefined && home.hosting.has(w.id))
      .sort((a, b) => (home.hosting.get(b.id as number) ?? 0) - (home.hosting.get(a.id as number) ?? 0))
    const pool = hosting.length > 0 ? hosting : normal
    const existing = pool.find(w => w.focused)?.id ?? pool[0]?.id
    if (existing !== undefined) return { windowId: existing }
    if (typeof chrome.windows.create === "function") {
      const created = await chrome.windows.create({ url, focused: focusNew })
      return { windowId: created?.id, createdTab: created?.tabs?.[0] }
    }
  } catch {
    // fall through — let chrome.tabs.create pick a window
  }
  return {}
}

export async function handleTabActions(
  action: { type: string; [key: string]: unknown },
  tabId: number
): Promise<ActionResult> {
  switch (action.type) {
    case "tab_create": {
      const targetUrl = (action.url as string) || "about:blank"
      const group = typeof action.group === "string" && action.group.length > 0
        ? action.group
        : undefined
      if (group && !GROUP_LABEL_RE.test(group)) {
        return { success: false, error: `invalid group label '${group}' — must match [A-Za-z0-9_-]{1,32}` }
      }
      // When `reuse` is set, navigate the most recently created tab inside
      // the caller's group (the named group when action.group is set, the
      // default Interceptor group otherwise) instead of opening a new one.
      // Long-running automations would otherwise leave a dead tab behind on
      // every call (dora-cc#5). Group-scoping the candidate query is what
      // keeps one agent's --reuse from hijacking another agent's tab
      // (per-agent isolation). Falls back to creating a new tab if the group is empty
      // or the candidate tab disappeared between query and update.
      //
      // Policy default: `open` marks reuse-undecided calls with
      // `reusePolicy` and the resolved tabLifecycle policy decides — but ONLY
      // for named groups. In the shared default group "most recent tab" can be
      // a sibling agent's, so the policy never engages there; explicit --reuse
      // (action.reuse === true) still works everywhere, --no-reuse
      // (action.reuse === false) blocks both paths.
      let reuseWanted = action.reuse === true
      if (!reuseWanted && policyMayDecideReuse(action)) {
        try {
          reuseWanted = (await resolveTabLifecycle()).policy.reuse
        } catch {
          reuseWanted = false
        }
      }
      if (reuseWanted) {
        const groupId = group ? await ensureNamedGroup(group) : await ensureInterceptorGroup()
        if (groupId !== -1) {
          const groupTabs = await chrome.tabs.query({ groupId })
          if (groupTabs.length > 0) {
            const sorted = groupTabs
              .filter(t => typeof t.id === "number")
              .sort((a, b) => (b.id as number) - (a.id as number))
            const candidate = sorted[0]
            if (candidate?.id !== undefined) {
              try {
                // Reuse path: preserve the candidate tab's current
                // active/inactive state by default — navigating a background
                // tab keeps it in the background, a foreground tab stays
                // foreground. Only pass `active: true` when the caller
                // explicitly asked for activation via `action.active`, so
                // `interceptor open <url> --reuse --activate` foregrounds
                // the reused tab on demand without disturbing the user's
                // focus on every routine reuse call.
                const reuseActivate = (action.active as boolean | undefined) === true
                // `websearch` needs a managed destination before the browser's
                // provider API navigates it. In prepare-only mode, reuse the
                // candidate in place rather than blanking it first; activation
                // remains the same explicit opt-in as ordinary tab creation.
                let updated: chrome.tabs.Tab | undefined = candidate
                if (action.prepareOnly === true) {
                  updated = reuseActivate
                    ? await chrome.tabs.update(candidate.id, { active: true })
                    : await chrome.tabs.get(candidate.id)
                } else {
                  const updateProps: chrome.tabs.UpdateProperties = { url: targetUrl }
                  if (reuseActivate) updateProps.active = true
                  updated = await chrome.tabs.update(candidate.id, updateProps)
                  await waitForTabLoad(candidate.id)
                }
                // Pin the reused tab as the auto-target for subsequent commands.
                // Mirrors the new-tab path below: every successful tab_create
                // — whether new or reused — must update the (per-group)
                // activeTabId so a fresh CLI invocation (no --tab) routes here
                // instead of a stale id or the user's foreground tab.
                await sessionArea().set({ [activeTabKey(group)]: candidate.id })
                return {
                  success: true,
                  data: { tabId: candidate.id, url: updated?.url ?? targetUrl, windowId: updated?.windowId ?? candidate.windowId, groupId, group, reused: true }
                }
              } catch {
                // Tab vanished between query and update — fall through to create.
              }
            }
          }
        }
      }
      // Background-by-default: chrome.tabs.create defaults `active` to true,
      // which steals focus from the user's current tab. Interceptor's surface
      // contract is background-first (mirrors the macOS surface: `open
      // --activate` is the explicit opt-in). Callers pass `action.active:
      // true` only when the new tab is genuinely meant to be foregrounded.
      const shouldActivate = (action.active as boolean | undefined) === true
      // Pin creation to a normal window so the tab is groupable, homing on the
      // window that already holds the caller's group / any managed group (see
      // resolveNormalWindowPlacement). When a window had to be created, its
      // initial tab already carries the url — creating another would leave an
      // orphan NTP tab. Empty placement → chrome.tabs.create's default.
      const placement = await resolveNormalWindowPlacement(shouldActivate, targetUrl, group)
      const newTab = placement.createdTab ?? await chrome.tabs.create({
        url: targetUrl,
        active: shouldActivate,
        ...(placement.windowId !== undefined ? { windowId: placement.windowId } : {})
      })
      if (newTab.id) {
        const groupId = group
          ? await addTabToNamedGroup(newTab.id, group, action.groupColor)
          : await addTabToInterceptorGroup(newTab.id)
        // Chrome may deactivate a newly-created active tab while moving it
        // into a tab group. Reassert the caller's explicit activation only
        // after group placement completes. This changes the active tab inside
        // the existing browser window but does not focus the browser window.
        if (shouldActivate) await chrome.tabs.update(newTab.id, { active: true })
        // Pin the newly-created tab as the auto-target for subsequent commands
        // so a fresh CLI invocation (no --tab) routes to this tab instead of a
        // stale activeTabId or whatever Chrome reports as "active in currentWindow"
        // (which may be the user's foreground tab, not the one we just opened).
        await sessionArea().set({ [activeTabKey(group)]: newTab.id })
        const data: Record<string, unknown> = { tabId: newTab.id, url: newTab.url, windowId: newTab.windowId, groupId, group, reused: false }
        const groupWarning = groupWarningFor(groupId, hasTabGroupApi())
        if (groupWarning) data.groupWarning = groupWarning
        return { success: true, data }
      }
      return { success: true, data: { tabId: newTab.id, url: newTab.url, reused: false } }
    }

    case "tab_close": {
      const closedId = (action.tabId as number) || tabId
      // A managed group's last tab takes the group with it (issue #301); the
      // profile's last tab leaves a blank one so the profile stays open.
      const { keptBlankTab } = await removeTabsAndEmptiedGroups([closedId])
      // If the closed tab was the auto-target, clear it so the next call
      // re-resolves via chrome.tabs.query rather than targeting a dead tab.
      // Checks the caller's per-group key too.
      const keys = ["activeTabId", typeof action.group === "string" ? activeTabKey(action.group) : null]
        .filter((k): k is string => !!k)
      const stored = await sessionArea().get(keys) as Record<string, number | undefined>
      for (const key of keys) {
        if (stored[key] === closedId) await sessionArea().remove(key)
      }
      return keptBlankTab === undefined ? { success: true } : { success: true, data: { keptBlankTab, note: KEPT_WINDOW_NOTE } }
    }

    case "tab_switch": {
      // No auto-target write here: the dispatcher's post-gate persist already
      // stored the switch target under the caller's (per-group or global) key;
      // a handler-side global write would clobber the ungrouped key on
      // grouped switches.
      const switchId = action.tabId as number
      // Remember what the window was showing so the caller can put it back
      // (`tab switch <prior>` passes the group gate once).
      await rememberPriorActive(switchId, typeof action.group === "string" ? action.group : undefined)
      await chrome.tabs.update(switchId, { active: true })
      return { success: true }
    }

    case "tab_keepalive": {
      // The dispatcher already resolved and gated the explicit target.
      return setKeepalive(tabId, action.enabled !== false)
    }

    case "tab_list": {
      const tabs = await chrome.tabs.query({})
      await ensureInterceptorGroup()
      // Hydrate the named-group registry so labelForGroupId can attribute tabs.
      await hydrateNamedGroups()
      const namedIds = new Set(namedGroups.values())
      const tabData = tabs.map(t => ({
        id: t.id, url: t.url, title: t.title, active: t.active,
        windowId: t.windowId, muted: t.mutedInfo?.muted, pinned: t.pinned,
        groupId: t.groupId,
        // managed = default group OR any named group; `group` names the owner.
        managed: (interceptorGroupId !== null && t.groupId === interceptorGroupId) || namedIds.has(t.groupId),
        group: labelForGroupId(t.groupId)
      }))
      return { success: true, data: tabData }
    }

    case "group_list": {
      if (!chrome.tabGroups || typeof chrome.tabGroups.query !== "function") {
        return { success: true, data: [] }
      }
      await ensureInterceptorGroup()
      await hydrateNamedGroups()
      const live = await chrome.tabGroups.query({}).catch(() => []) // windowless profile → no groups (issue #162)
      await readoptNamedGroups(live)
      const data = await Promise.all(live.map(async g => {
        const groupTabs = await chrome.tabs.query({ groupId: g.id })
        return {
          groupId: g.id,
          title: g.title,
          color: g.color,
          tabCount: groupTabs.length,
          label: labelForGroupId(g.id),
          default: interceptorGroupId !== null && g.id === interceptorGroupId,
          managed: (interceptorGroupId !== null && g.id === interceptorGroupId) || labelForGroupId(g.id) !== null
        }
      }))
      return { success: true, data }
    }

    case "group_close": {
      const label = action.label as string | undefined
      if (!label || !GROUP_LABEL_RE.test(label)) {
        return { success: false, error: `group_close requires a valid label (got '${label ?? ""}')` }
      }
      // The agent closed it on purpose: an earlier idle-sweep closure must not bring it back.
      await setReopenFloor(label)
      const groupId = await ensureNamedGroup(label)
      if (groupId === -1) {
        return { success: false, error: `group '${label}' not found` }
      }
      const groupTabs = await chrome.tabs.query({ groupId })
      const ids = groupTabs.map(t => t.id).filter((id): id is number => typeof id === "number")
      // Atomic: ONE tabs.remove over exactly this group's tab ids. The tabs are
      // ungrouped first so Chrome deletes the group instead of keeping it as a
      // closed saved group (issue #301), and the tabGroups.onRemoved listener
      // purges the registry entry + per-group auto-target. Nothing outside this
      // id list is touched (issue #124's "3a" isolation guarantee).
      // When these are the profile's last tabs, a blank tab stays so the
      // profile (and this context) does not close with them.
      const { keptBlankTab } = ids.length > 0 ? await removeTabsAndEmptiedGroups(ids) : {}
      const kept = keptBlankTab === undefined ? {} : { keptBlankTab, note: KEPT_WINDOW_NOTE }
      return { success: true, data: { label, groupId, closedTabs: ids.length, ...kept } }
    }

    case "tab_duplicate": {
      const dup = await chrome.tabs.duplicate(tabId)
      return { success: true, data: { tabId: dup?.id } }
    }

    case "tab_reload":
      await chrome.tabs.reload(tabId, { bypassCache: !!action.bypassCache })
      await waitForTabLoad(tabId)
      return { success: true }

    case "tab_mute":
      await chrome.tabs.update(tabId, { muted: !!(action.muted ?? true) })
      return { success: true }

    case "tab_pin":
      await chrome.tabs.update(tabId, { pinned: !!(action.pinned ?? true) })
      return { success: true }

    case "tab_zoom_get": {
      const zoom = await chrome.tabs.getZoom(tabId)
      return { success: true, data: { zoom } }
    }

    case "tab_zoom_set":
      await chrome.tabs.setZoom(tabId, action.zoom as number)
      return { success: true }

    case "tab_group": {
      const groupId = await chrome.tabs.group({
        tabIds: tabId,
        groupId: action.groupId as number | undefined
      })
      if (action.title || action.color) {
        await chrome.tabGroups.update(groupId, {
          title: action.title as string | undefined,
          color: action.color as chrome.tabGroups.UpdateProperties["color"]
        })
      }
      return { success: true, data: { groupId } }
    }

    case "tab_ungroup":
      await chrome.tabs.ungroup(tabId)
      return { success: true }

    case "tab_move":
      await chrome.tabs.move(tabId, {
        windowId: action.windowId as number | undefined,
        index: (action.index as number) ?? -1
      })
      return { success: true }

    case "tab_discard":
      await chrome.tabs.discard(tabId)
      return { success: true }
  }
  return { success: false, error: `unknown tab action: ${action.type}` }
}
