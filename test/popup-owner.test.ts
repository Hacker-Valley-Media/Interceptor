/** test/popup-owner.test.ts — a login popup belongs to the group of the tab that opened it. */

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"

const saved = globalThis.chrome
afterAll(() => { globalThis.chrome = saved })

/** Every tab id that was closed. */
const removed: number[] = []
const TAB = { grouped: 1, popup: 2, nested: 3, strangers: 4, strangersPopup: 5, plainTab: 6 }
const atStart: Record<number, { id: number; windowId: number; groupId: number }> = {
  1: { id: 1, windowId: 10, groupId: 70 }, 2: { id: 2, windowId: 20, groupId: -1 }, 3: { id: 3, windowId: 21, groupId: -1 },
  4: { id: 4, windowId: 10, groupId: -1 }, 5: { id: 5, windowId: 22, groupId: -1 }, 6: { id: 6, windowId: 10, groupId: -1 },
}
const tabs: typeof atStart = {}
/** The groups that the browser has, by title. */
const live: { id: number; title: string }[] = []
let store: Record<string, unknown> = {}
let onRemoved: (id: number) => Promise<void> = async () => {}
let onOpened: (d: { tabId: number; sourceTabId: number }) => void = () => {}
globalThis.chrome = {
  tabs: { get: async (id: number) => tabs[id], query: async (q: { groupId?: number }) => Object.values(tabs).filter(t => t.groupId === q?.groupId && t.groupId > 70), ungroup: async () => { await onUngroup() }, remove: async (ids: number[]) => { removed.push(...[ids].flat()) }, onRemoved: { addListener: (f: typeof onRemoved) => { onRemoved = f } } },
  windows: { get: async (id: number) => ({ type: id >= 20 ? "popup" : "normal" }) },
  tabGroups: { get: async (id: number) => ({ id, title: "interceptor-agent" }), query: async () => live, onRemoved: { addListener: () => {} } },
  webNavigation: { onCreatedNavigationTarget: { addListener: (f: typeof onOpened) => { onOpened = f } } },
  storage: { session: { get: async () => store, set: async (v: object) => { store = { ...store, ...v } }, remove: async () => {} } },
} as unknown as typeof chrome
/** While a close waits for Chrome. */
let onUngroup = async () => {}

beforeAll(async () => { (await import("../extension/src/background/tab-group")).registerTabGroupListeners() })
beforeEach(async () => {
  for (const id of Object.keys(tabs)) { await onRemoved(Number(id)); delete tabs[Number(id)] }
  await Bun.sleep(5)
  Object.assign(tabs, structuredClone(atStart))
  removed.length = live.length = 0
  store = {}
  onUngroup = async () => {}
})

test("a popup follows its opener's group and no other, and is forgotten when it closes", async () => {
  const groups = await import("../extension/src/background/tab-group")
  const { managedTabGateError } = await import("../extension/src/background/message-dispatch")
  groups.namedGroups.set("agent", 70)
  try {
    expect(await managedTabGateError(TAB.popup, "agent", true)).toContain("not in group 'agent'")

    for (const [tabId, sourceTabId] of [[TAB.popup, TAB.grouped], [TAB.strangersPopup, TAB.strangers], [TAB.plainTab, TAB.grouped]] as const) onOpened({ tabId, sourceTabId })
    await Bun.sleep(5)
    onOpened({ tabId: TAB.nested, sourceTabId: TAB.popup })
    await Bun.sleep(5)

    expect(await managedTabGateError(TAB.popup, "agent", true)).toBeNull()
    expect(await managedTabGateError(TAB.popup, undefined, false)).toBeNull()
    expect(await managedTabGateError(TAB.popup, "other", true)).toContain("not in group 'other'")
    expect((await groups.popupsOf("agent")).sort()).toEqual([TAB.popup, TAB.nested])
    // The person's own popups stay theirs, and a tab in a normal window is left to Chrome's own grouping.
    expect(await managedTabGateError(TAB.strangersPopup, undefined, false)).toContain("not in the interceptor group")
    expect(await groups.popupOwner(TAB.plainTab)).toBeUndefined()

    await onRemoved(TAB.popup)
    await Bun.sleep(5)
    expect(await groups.popupOwner(TAB.popup)).toBeUndefined()
    expect(store.popupOwners).toEqual({ [TAB.nested]: "agent" })

    // Moved into a normal window by the person: no longer reachable, and `group close` leaves it alone.
    tabs[TAB.nested]!.windowId = 10
    expect(await groups.popupsOf("agent")).toEqual([])
    expect(await managedTabGateError(TAB.nested, "agent", true)).toContain("not in group 'agent'")
    expect(store.popupOwners).toEqual({})
  } finally { groups.namedGroups.delete("agent") }
})

test("group close still closes the popups when the tab that opened them is gone, for its own session only", async () => {
  const groups = await import("../extension/src/background/tab-group")
  const { handleTabActions } = await import("../extension/src/background/capabilities/tabs")
  const dispatch = await import("../extension/src/background/message-dispatch")
  const transport = await import("../extension/src/background/transport")
  const answers: Array<Record<string, any>> = []
  class Socket {
    static CONNECTING = 0; static OPEN = 1; static last: Socket
    readyState = 1; onopen?: () => unknown; onmessage?: (e: { data: string }) => void
    constructor() { Socket.last = this }
    send(data: string) { const m = JSON.parse(data); if (m.result) answers.push(m) }
    close() {}
  }
  Object.assign(globalThis.chrome, { runtime: { id: "test", getManifest: () => ({ version: "0" }) } })
  Object.assign(globalThis.chrome.storage, { local: { get: async () => ({}), set: async () => {} } })
  transport.configureTransport({ contextId: "main", forceWebSocket: true, webSocketImpl: Socket as never })
  transport.connectWsChannel()
  await Socket.last.onopen?.()
  Socket.last.onmessage?.({ data: JSON.stringify({ type: "context_registered", contextId: "main" }) })
  const mine = "s-1111111111111111", other = "s-2222222222222222"
  const close = async (group: string) => { await dispatch.handleDaemonMessage({ id: "close", action: { type: "group_close", label: mine, group, groupSoft: true }, _viaWs: true } as never); return answers.pop()!.result }
  groups.namedGroups.set(mine, 70)
  try {
    await groups.adoptPopup(TAB.popup, TAB.grouped)
    // The opener was the group's last tab, so the group went with it.
    groups.namedGroups.delete(mine)
    expect(await close(other)).toMatchObject({ success: false, error: expect.stringContaining("belongs to another agent session") })
    expect(removed).toEqual([])
    expect(await close(mine)).toMatchObject({ success: true, data: { label: mine, closedTabs: 1 } })
    expect(removed).toEqual([TAB.popup])
    // Neither a group nor a popup: as before.
    await onRemoved(TAB.popup)
    await Bun.sleep(5)
    expect(await handleTabActions({ type: "group_close", label: mine }, 0)).toEqual({ success: false, error: `group '${mine}' not found` })
    expect(removed).toEqual([TAB.popup])
  } finally { groups.namedGroups.delete(mine); transport.resetTransportForTesting() }
})

test("group close leaves a popup that the person made a normal window while the close was waiting", async () => {
  const groups = await import("../extension/src/background/tab-group")
  const { handleTabActions } = await import("../extension/src/background/capabilities/tabs")
  live.push({ id: 71, title: "interceptor-agent" })
  tabs[TAB.grouped]!.groupId = 71
  groups.namedGroups.set("agent", 71)
  try {
    await groups.adoptPopup(TAB.popup, TAB.grouped)
    await groups.adoptPopup(TAB.nested, TAB.popup)
    onUngroup = async () => { tabs[TAB.popup]!.windowId = 10 }
    expect(await handleTabActions({ type: "group_close", label: "agent" }, 0)).toMatchObject({ success: true, data: { label: "agent", closedTabs: 2 } })
    expect(removed).toEqual([TAB.grouped, TAB.nested])
  } finally { groups.namedGroups.delete("agent") }
})

test("a popup that another command noticed as a normal window, while the close was looking for the group's tabs, is left too", async () => {
  const groups = await import("../extension/src/background/tab-group")
  const { handleTabActions } = await import("../extension/src/background/capabilities/tabs")
  live.push({ id: 71, title: "interceptor-agent" })
  tabs[TAB.grouped]!.groupId = 71
  groups.namedGroups.set("agent", 71)
  const api = globalThis.chrome.tabs as unknown as { query: (q: object) => Promise<unknown> }, query = api.query
  try {
    await groups.adoptPopup(TAB.popup, TAB.grouped)
    api.query = async (q) => {
      api.query = query
      tabs[TAB.popup]!.windowId = 10
      expect(await groups.popupOwner(TAB.popup)).toBeUndefined()
      return query(q)
    }
    expect(await handleTabActions({ type: "group_close", label: "agent" }, 0)).toMatchObject({ success: true, data: { closedTabs: 1 } })
    expect(removed).toEqual([TAB.grouped])
  } finally { api.query = query; groups.namedGroups.delete("agent") }
})

test("a popup that belongs to another group by the time the tabs go is left to that group", async () => {
  const groups = await import("../extension/src/background/tab-group")
  live.push({ id: 71, title: "interceptor-agent" })
  tabs[TAB.grouped]!.groupId = 71
  tabs[TAB.strangers]!.groupId = 72
  groups.namedGroups.set("agent", 71)
  groups.namedGroups.set("other", 72)
  try {
    await groups.adoptPopup(TAB.popup, TAB.strangers)
    expect(await groups.removeTabsAndEmptiedGroups([TAB.grouped], new Map([[TAB.popup, "agent"]]))).toBe(1)
    expect(removed).toEqual([TAB.grouped])
  } finally { groups.namedGroups.delete("agent"); groups.namedGroups.delete("other") }
})

test("a popup that became a normal window is closed when it is named", async () => {
  const groups = await import("../extension/src/background/tab-group")
  const { handleTabActions } = await import("../extension/src/background/capabilities/tabs")
  groups.namedGroups.set("agent", 70)
  try {
    await groups.adoptPopup(TAB.popup, TAB.grouped)
    tabs[TAB.popup]!.windowId = 10
    expect(await handleTabActions({ type: "tab_close", tabId: TAB.popup }, TAB.popup)).toMatchObject({ success: true })
    expect(removed).toEqual([TAB.popup])
  } finally { groups.namedGroups.delete("agent") }
})

test("a popup that opens right after its group got another id has its owner, and a group of the person has none", async () => {
  const groups = await import("../extension/src/background/tab-group")
  live.push({ id: 90, title: "interceptor-moved" }, { id: 91, title: "Holiday" })
  tabs[TAB.grouped]!.groupId = 90
  tabs[TAB.strangers]!.groupId = 91
  try {
    await groups.adoptPopup(TAB.popup, TAB.grouped)
    await groups.adoptPopup(TAB.strangersPopup, TAB.strangers)
    expect([await groups.popupOwner(TAB.popup), await groups.popupOwner(TAB.strangersPopup)]).toEqual(["moved", undefined])
  } finally { groups.namedGroups.delete("moved") }
})

test("two popups that open while the stored names are still being read both have their owner", async () => {
  // A worker that has just started: a copy of the module that has read nothing yet.
  const path = "../extension/src/background/tab-group?just-started", fresh = await import(path) as typeof import("../extension/src/background/tab-group")
  store = { namedTabGroups: { agent: 70 } }
  const area = globalThis.chrome.storage.session as unknown as { get: (keys?: unknown) => Promise<unknown> }, get = area.get
  area.get = async (keys) => { if ([keys].flat().includes("namedTabGroups")) await Bun.sleep(20); return store }
  try {
    await Promise.all([fresh.adoptPopup(TAB.popup, TAB.grouped), fresh.adoptPopup(TAB.nested, TAB.grouped)])
    expect([await fresh.popupOwner(TAB.popup), await fresh.popupOwner(TAB.nested)]).toEqual(["agent", "agent"])
    expect(store.popupOwners).toEqual({ [TAB.popup]: "agent", [TAB.nested]: "agent" })
  } finally { area.get = get }
})
