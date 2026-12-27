/** test/popup-owner.test.ts — a login popup belongs to the group of the tab that opened it. */

import { afterAll, expect, test } from "bun:test"

const saved = globalThis.chrome
afterAll(() => { globalThis.chrome = saved })

const TAB = { grouped: 1, popup: 2, nested: 3, strangers: 4, strangersPopup: 5, plainTab: 6 }
const tabs: Record<number, { id: number; windowId: number; groupId: number }> = {
  1: { id: 1, windowId: 10, groupId: 70 }, 2: { id: 2, windowId: 20, groupId: -1 }, 3: { id: 3, windowId: 21, groupId: -1 },
  4: { id: 4, windowId: 10, groupId: -1 }, 5: { id: 5, windowId: 22, groupId: -1 }, 6: { id: 6, windowId: 10, groupId: -1 },
}
let store: Record<string, unknown> = {}
let onRemoved: (id: number) => Promise<void> = async () => {}
let onOpened: (d: { tabId: number; sourceTabId: number }) => void = () => {}
globalThis.chrome = {
  tabs: { get: async (id: number) => tabs[id], query: async () => [], onRemoved: { addListener: (f: typeof onRemoved) => { onRemoved = f } } },
  windows: { get: async (id: number) => ({ type: id >= 20 ? "popup" : "normal" }) },
  tabGroups: { get: async (id: number) => ({ id, title: "interceptor-agent" }), query: async () => [], onRemoved: { addListener: () => {} } },
  webNavigation: { onCreatedNavigationTarget: { addListener: (f: typeof onOpened) => { onOpened = f } } },
  storage: { session: { get: async () => store, set: async (v: object) => { store = { ...store, ...v } }, remove: async () => {} } },
} as unknown as typeof chrome

test("a popup follows its opener's group and no other, and is forgotten when it closes", async () => {
  const groups = await import("../extension/src/background/tab-group")
  const { managedTabGateError } = await import("../extension/src/background/message-dispatch")
  groups.namedGroups.set("agent", 70)
  try {
    groups.registerTabGroupListeners()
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
