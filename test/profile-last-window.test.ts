import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  namedGroups,
  planProfileSurvivor,
  removeKeepingProfile,
  removeTabsAndEmptiedGroups,
  removeTabsLater,
  serializeClose,
  KEPT_WINDOW_NOTE,
  type ProfileTab,
} from "../extension/src/background/tab-group"
import { handleTabActions } from "../extension/src/background/capabilities/tabs"
import { closeWindowKeepingProfile, handleWindowActions } from "../extension/src/background/capabilities/windows"

// When a profile's last window closes, Chrome unloads the profile and its
// extensions stop: the context drops from the daemon until a person opens the
// profile again. Seen in the field after `group close` took a profile's last
// tab, and reproduced in a throwaway Chrome. No agent close may do that: when
// the closing tabs are all the profile has left, a blank tab opens first.

const LANE = 7 // named group "lane1"
const OTHER = 8 // named group "lane2"

type Tab = { id: number; groupId: number; windowId: number; windowType?: "normal" | "popup"; incognito?: boolean }

const g = globalThis as unknown as { chrome?: unknown }
let savedChrome: unknown

/** A stateful profile: create and remove change what query sees, so concurrent closes interleave for real. */
function installProfile(initial: Tab[], opts: { createThrows?: boolean; noWindowsApi?: boolean } = {}) {
  const tabs = initial.map((t) => ({ windowType: "normal" as const, ...t }))
  const log: string[] = []
  let nextId = 1000
  let nextWindow = 100
  const tick = () => new Promise((r) => setTimeout(r, 1))
  const chrome = {
    tabs: {
      query: async (q: { groupId?: number; windowId?: number; windowType?: string } = {}) => {
        await tick()
        return tabs.filter((t) => (q.groupId === undefined || t.groupId === q.groupId)
          && (q.windowId === undefined || t.windowId === q.windowId)
          && (q.windowType === undefined || t.windowType === q.windowType))
      },
      get: async (id: number) => tabs.find((t) => t.id === id) ?? Promise.reject(new Error(`No tab with id: ${id}`)),
      create: async (p: { windowId: number; active?: boolean }) => {
        await tick()
        if (opts.createThrows) throw new Error("Tabs cannot be edited right now")
        const id = nextId++
        tabs.push({ id, groupId: -1, windowId: p.windowId, windowType: "normal" })
        log.push(`create ${id} in window ${p.windowId}${p.active === false ? " (background)" : ""}`)
        return { id, windowId: p.windowId }
      },
      ungroup: async (ids: number | number[]) => {
        for (const id of [ids].flat()) { const t = tabs.find((x) => x.id === id); if (t) t.groupId = -1 }
        log.push(`ungroup ${[ids].flat().join(",")}`)
      },
      remove: async (ids: number | number[]) => {
        await tick()
        for (const id of [ids].flat()) { const i = tabs.findIndex((t) => t.id === id); if (i >= 0) tabs.splice(i, 1) }
        log.push(`remove ${[ids].flat().join(",")}`)
      },
    },
    tabGroups: {
      query: async () => [{ id: LANE, title: "interceptor-lane1", windowId: 1 }, { id: OTHER, title: "interceptor-lane2", windowId: 1 }],
      get: async (id: number) => ({ id, windowId: 1 }),
    },
    windows: opts.noWindowsApi ? undefined : {
      getAll: async () => [...new Set(tabs.map((t) => t.windowId))].map((id) => ({ id })),
      getLastFocused: async () => ({ id: 1, focused: false }),
      create: async (p: { focused?: boolean }) => {
        const windowId = nextWindow++
        const id = nextId++
        tabs.push({ id, groupId: -1, windowId, windowType: "normal" })
        log.push(`window ${windowId} with tab ${id}${p.focused === false ? " (unfocused)" : ""}`)
        return { id: windowId, tabs: [{ id }] }
      },
      remove: async (id: number) => {
        for (let i = tabs.length - 1; i >= 0; i--) if (tabs[i].windowId === id) tabs.splice(i, 1)
        log.push(`close window ${id}`)
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
  }
  ;(g as { chrome: unknown }).chrome = chrome
  return { tabs, log }
}

// Gates a test opened: each is opened after the test, so a failed check never
// leaves a close hung (and its tabs counted as going) for the tests after it.
const gates: Array<() => void> = []

/** A gate a mock call waits on, and a promise that settles once the call is waiting. */
function gate() {
  let open!: () => void
  let entered!: () => void
  const opened = new Promise<void>((r) => { open = r })
  const reached = new Promise<void>((r) => { entered = r })
  gates.push(open)
  return { open, reached, wait: async () => { entered(); await opened } }
}

beforeEach(() => {
  savedChrome = g.chrome
  namedGroups.set("lane1", LANE)
  namedGroups.set("lane2", OTHER)
})
afterEach(async () => {
  for (const open of gates.splice(0)) open()
  await new Promise((r) => setTimeout(r, 20)) // let the released closes settle
  namedGroups.delete("lane1")
  namedGroups.delete("lane2")
  ;(g as { chrome: unknown }).chrome = savedChrome
})

describe("planProfileSurvivor", () => {
  const t = (id: number, windowId = 1, extra: Partial<ProfileTab> = {}): ProfileTab => ({ id, windowId, normal: true, incognito: false, ...extra })

  test("a tab left in a normal window: nothing to do", () => {
    expect(planProfileSurvivor([t(1), t(2, 2)], new Set([1]))).toEqual({ kind: "none" })
  })
  test("the last tabs: a blank tab in their window", () => {
    expect(planProfileSurvivor([t(1, 3), t(2, 3)], new Set([1, 2]))).toEqual({ kind: "tab", windowId: 3 })
  })
  test("a popup or an incognito tab does not count as left", () => {
    expect(planProfileSurvivor([t(1), t(2, 2, { normal: false }), t(3, 4, { incognito: true })], new Set([1]))).toEqual({ kind: "tab", windowId: 1 })
  })
  test("closing the only popup with no normal window: a new window", () => {
    expect(planProfileSurvivor([t(1, 2, { normal: false })], new Set([1]))).toEqual({ kind: "window" })
  })
  test("closing one popup while another holds the profile: nothing to do", () => {
    expect(planProfileSurvivor([t(1, 2, { normal: false }), t(2, 3, { normal: false })], new Set([1]))).toEqual({ kind: "none" })
  })
  test("ids that do not exist: nothing to do", () => {
    expect(planProfileSurvivor([t(1)], new Set([9]))).toEqual({ kind: "none" })
  })
})

describe("no agent close takes the profile's last window", () => {
  test("group close of the profile's only tabs leaves a blank tab, opened first", async () => {
    const { tabs, log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: LANE, windowId: 1 }])
    const result = await handleTabActions({ type: "group_close", label: "lane1" }, 0)
    expect(result).toEqual({ success: true, data: { label: "lane1", groupId: LANE, closedTabs: 2, keptBlankTab: 1000, note: KEPT_WINDOW_NOTE } })
    expect(log).toEqual(["create 1000 in window 1 (background)", "ungroup 1,2", "remove 1,2"])
    expect(tabs.map((t) => t.id)).toEqual([1000])
  })

  test("group close with other tabs left is unchanged", async () => {
    const { log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 5, groupId: -1, windowId: 2 }])
    const result = await handleTabActions({ type: "group_close", label: "lane1" }, 0)
    expect(result).toEqual({ success: true, data: { label: "lane1", groupId: LANE, closedTabs: 1 } })
    expect(log).toEqual(["ungroup 1", "remove 1"])
  })

  test("tab close of the last tab", async () => {
    const { tabs } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }])
    const result = await handleTabActions({ type: "tab_close", tabId: 1, group: "lane1" }, 1)
    expect(result).toEqual({ success: true, data: { keptBlankTab: 1000, note: KEPT_WINDOW_NOTE } })
    expect(tabs.map((t) => t.id)).toEqual([1000])
  })

  test("two agents closing the profile's last two groups at once leave exactly one blank tab", async () => {
    const { tabs } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: OTHER, windowId: 1 }])
    const [a, b] = await Promise.all([
      handleTabActions({ type: "group_close", label: "lane1" }, 0),
      handleTabActions({ type: "group_close", label: "lane2" }, 0),
    ])
    expect(a.success && b.success).toBe(true)
    expect(tabs.map((t) => t.id)).toEqual([1000])
  })

  test("when the blank tab cannot be opened, nothing is closed", async () => {
    const { tabs } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }], { createThrows: true })
    await expect(removeTabsAndEmptiedGroups([1])).rejects.toThrow(/nothing was closed/)
    expect(tabs.map((t) => t.id)).toEqual([1])
  })

  test("an incognito window does not hold the regular profile", async () => {
    const { tabs } = installProfile([{ id: 1, groupId: -1, windowId: 1 }, { id: 2, groupId: -1, windowId: 2, incognito: true }])
    expect(await removeTabsAndEmptiedGroups([1])).toEqual({ keptBlankTab: 1000 })
    expect(tabs.map((t) => t.id).sort()).toEqual([1000, 2])
  })

  test("closing the last popup opens an unfocused normal window first", async () => {
    const { log } = installProfile([{ id: 1, groupId: -1, windowId: 4, windowType: "popup" }])
    expect(await removeTabsAndEmptiedGroups([1])).toEqual({ keptBlankTab: 1000 })
    expect(log).toEqual(["window 100 with tab 1000 (unfocused)", "remove 1"])
  })

  test("without a windows API (MV2/Electron) the close is unchanged", async () => {
    const { log } = installProfile([{ id: 1, groupId: -1, windowId: 1 }], { noWindowsApi: true })
    expect(await removeTabsAndEmptiedGroups([1])).toEqual({})
    expect(log).toEqual(["remove 1"])
  })

  test("window close of the profile's last window empties it to a blank tab", async () => {
    const { tabs, log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: -1, windowId: 1 }])
    const result = await handleWindowActions({ type: "window_close", windowId: 1 }, 0)
    expect(result).toEqual({ success: true, data: { windowId: 1, keptBlankTab: 1000, note: KEPT_WINDOW_NOTE } })
    expect(log).not.toContain("close window 1")
    expect(tabs.map((t) => t.id)).toEqual([1000])
  })

  test("window close with another normal window open closes it", async () => {
    const { log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: -1, windowId: 2 }])
    const result = await handleWindowActions({ type: "window_close", windowId: 1 }, 0)
    expect(result).toEqual({ success: true })
    expect(log).toEqual(["ungroup 1", "close window 1"])
  })

  test("a window whose tabs cannot be read is closed only when another window holds the profile", async () => {
    for (const [windows, closes] of [[[1], false], [[1, 2], true]] as const) {
      const { log } = installProfile(windows.map((windowId, i) => ({ id: i + 1, groupId: -1, windowId })))
      const chromeMock = g.chrome as { tabs: Record<string, unknown> }
      chromeMock.tabs.query = async () => { throw new Error("Tabs cannot be queried right now") }
      const result = await handleWindowActions({ type: "window_close", windowId: 1 }, 0)
      expect(result.success).toBe(closes)
      if (!closes) expect(result.error).toMatch(/not closed: .*profile's last window/)
      expect(log.includes("close window 1")).toBe(closes)
    }
  })

  test("a window whose profile check fails is still ungrouped before it closes", async () => {
    const { log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: -1, windowId: 2 }])
    const chromeMock = g.chrome as { tabs: Record<string, (q?: { windowId?: number; groupId?: number }) => Promise<unknown>> }
    const query = chromeMock.tabs.query
    // The window's own tabs and the groups read fine; the profile-wide read fails.
    chromeMock.tabs.query = async (q = {}) => {
      if (q.windowId === undefined && q.groupId === undefined) throw new Error("Tabs cannot be queried right now")
      return query(q)
    }
    const result = await handleWindowActions({ type: "window_close", windowId: 1 }, 0)
    expect(result.success).toBe(true)
    expect(log).toEqual(["ungroup 1", "close window 1"])
  })

  test("a refused window close leaves its groups alone, even when its slow read finishes later", async () => {
    const { log, tabs } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: -1, windowId: 2 }])
    const chromeMock = g.chrome as { tabs: Record<string, (q?: { windowId?: number }) => Promise<unknown>>; windows: Record<string, unknown> }
    const query = chromeMock.tabs.query
    chromeMock.tabs.query = async (q = {}) => {
      if (q.windowId === 1) await new Promise((r) => setTimeout(r, 3_100)) // past the 3 s read bound
      return query(q)
    }
    chromeMock.windows.getAll = async () => { throw new Error("windows wedged") }
    const result = await handleWindowActions({ type: "window_close", windowId: 1 }, 0)
    expect(result.success).toBe(false)
    await new Promise((r) => setTimeout(r, 200)) // the slow read finishes
    expect(log).toEqual([])
    expect(tabs.find((t) => t.id === 1)?.groupId).toBe(LANE)
  }, 10_000)

  test("a close still waiting when its wait ends is refused, never run, and later closes stay behind the running one", async () => {
    let release!: () => void
    const order: string[] = []
    const first = serializeClose(() => new Promise<string>((r) => { release = () => { order.push("first done"); r("first") } }))
    const second = serializeClose(async () => { order.push("second ran"); return "second" }, 20)
    await expect(second).rejects.toThrow(/nothing was closed: an earlier close was still running/)
    const third = serializeClose(async () => { order.push("third ran"); return "third" }, 1_000)
    try {
      await new Promise((r) => setTimeout(r, 30))
      expect(order).toEqual([])
    } finally {
      release() // a failed check must not leave the module's queue held for later tests
    }
    expect(await first).toBe("first")
    expect(await third).toBe("third")
    expect(order).toEqual(["first done", "third ran"])
  })

  test("a close that never settles holds the queue only until its run limit", async () => {
    const hung = serializeClose(() => new Promise<string>(() => {}), 1_000, 30)
    const next = serializeClose(async () => "next", 1_000, 1_000)
    await expect(hung).rejects.toThrow(/did not finish within .* s .*list the tabs before retrying/)
    expect(await next).toBe("next")
  })


  test("a close past its limit before it commits stops, so it cannot take the tab a later close kept", async () => {
    // Two tabs: closing A plans that B stays, then hangs; B's close then plans that A stays.
    const { tabs, log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: OTHER, windowId: 1 }])
    const chromeMock = g.chrome as { tabs: Record<string, (q?: { groupId?: number; windowId?: number; windowType?: string }) => Promise<unknown>> }
    const query = chromeMock.tabs.query
    const hang = gate()
    let held = false
    chromeMock.tabs.query = async (q = {}) => {
      // The first profile-wide read (A's plan) hangs past A's limit.
      const result = await query(q)
      if (!held && q.groupId === undefined && q.windowId === undefined && q.windowType === undefined) { held = true; await hang.wait() }
      return result
    }
    const first = serializeClose((turn) => removeKeepingProfile([1], turn), 1_000, 200)
    await hang.reached
    await expect(first).rejects.toThrow(/did not finish within/)
    await serializeClose((turn) => removeKeepingProfile([2], turn), 1_000, 1_000)
    hang.open()
    await new Promise((r) => setTimeout(r, 30))
    expect(log.includes("remove 1")).toBe(false)
    expect(tabs.map((t) => t.id)).toEqual([1])
  })

  test("a close past its limit after it commits finishes, and a later close counts its tabs as going", async () => {
    // A hangs in the ungroup: stopping there would leave tab 1 open outside its group.
    const { tabs, log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: OTHER, windowId: 1 }])
    const chromeMock = g.chrome as { tabs: Record<string, (ids: number | number[]) => Promise<unknown>> }
    const ungroup = chromeMock.tabs.ungroup
    const hang = gate()
    chromeMock.tabs.ungroup = async (ids) => { if ([ids].flat().includes(1)) await hang.wait(); return ungroup(ids) }
    const first = serializeClose((turn) => removeKeepingProfile([1], turn), 1_000, 200)
    await hang.reached
    await expect(first).rejects.toThrow(/did not finish within/)
    const second = await serializeClose((turn) => removeKeepingProfile([2], turn), 1_000, 1_000)
    expect(second.keptBlankTab).toBeNumber()
    hang.open()
    await new Promise((r) => setTimeout(r, 30))
    expect(log.includes("remove 1")).toBe(true)
    expect(tabs.map((t) => t.id)).toEqual([second.keptBlankTab!])
  })

  test("tabs a timed-out close is still removing count as going, so a later close keeps a blank tab", async () => {
    const { tabs, log } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: OTHER, windowId: 1 }])
    const chromeMock = g.chrome as { tabs: Record<string, (ids: number | number[]) => Promise<unknown>> }
    const remove = chromeMock.tabs.remove
    const hang = gate()
    chromeMock.tabs.remove = async (ids) => { if ([ids].flat().includes(1)) await hang.wait(); return remove(ids) }
    const first = serializeClose((turn) => removeKeepingProfile([1], turn), 1_000, 200)
    await hang.reached
    await expect(first).rejects.toThrow(/did not finish within/)
    const second = await serializeClose((turn) => removeKeepingProfile([2], turn), 1_000, 1_000)
    expect(second.keptBlankTab).toBeNumber()
    hang.open()
    await new Promise((r) => setTimeout(r, 30))
    expect(log.some((l) => l.startsWith("create"))).toBe(true)
    expect(tabs.map((t) => t.id)).toEqual([second.keptBlankTab!])
  })

  test("a window a timed-out close is still removing does not count as holding the profile", async () => {
    // Profile-wide reads fail, so both closes fall back to counting windows.
    const { tabs, log } = installProfile([{ id: 1, groupId: -1, windowId: 1 }, { id: 2, groupId: -1, windowId: 2 }])
    const chromeMock = g.chrome as { tabs: Record<string, (q?: { windowId?: number; groupId?: number }) => Promise<unknown>>; windows: Record<string, (id: number) => Promise<unknown>> }
    const query = chromeMock.tabs.query
    chromeMock.tabs.query = async (q = {}) => {
      if (q.windowId === undefined && q.groupId === undefined) throw new Error("Tabs cannot be queried right now")
      return query(q)
    }
    const removeWindow = chromeMock.windows.remove
    const hang = gate()
    chromeMock.windows.remove = async (id) => { if (id === 1) await hang.wait(); return removeWindow(id) }
    const first = serializeClose((turn) => closeWindowKeepingProfile(1, turn), 1_000, 200)
    await hang.reached
    await expect(first).rejects.toThrow(/did not finish within/)
    const second = await handleWindowActions({ type: "window_close", windowId: 2 }, 0)
    expect(second.success).toBe(false)
    expect(second.error).toMatch(/not closed: .*profile's last window/)
    hang.open()
    await new Promise((r) => setTimeout(r, 30))
    expect(log).toEqual(["close window 1"])
    expect(tabs.map((t) => t.id)).toEqual([2])
  })

  test("the step after a close runs once the tabs are gone, also when the caller stopped waiting", async () => {
    const { tabs } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: -1, windowId: 1 }])
    const chromeMock = g.chrome as { tabs: Record<string, (ids: number | number[]) => Promise<unknown>> }
    const remove = chromeMock.tabs.remove
    const hang = gate()
    chromeMock.tabs.remove = async (ids) => { await hang.wait(); return remove(ids) }
    const after: number[][] = []
    const close = removeTabsAndEmptiedGroups([1], () => { after.push(tabs.map((t) => t.id)) }, 200)
    await hang.reached
    await expect(close).rejects.toThrow(/did not finish within/)
    expect(after).toEqual([])
    hang.open()
    await new Promise((r) => setTimeout(r, 30))
    expect(after).toEqual([[2]])
  })

  test("a close nobody waits on still waits its turn in the queue", async () => {
    const { log } = installProfile([{ id: 1, groupId: -1, windowId: 1 }, { id: 2, groupId: LANE, windowId: 1 }])
    let release!: () => void
    const holding = serializeClose(() => new Promise<void>((r) => { release = r }), 1_000, 5_000)
    removeTabsLater([2], 1_000)
    await new Promise((r) => setTimeout(r, 50))
    expect(log.includes("remove 2")).toBe(false)
    release()
    await holding
    await new Promise((r) => setTimeout(r, 50))
    expect(log.includes("remove 2")).toBe(true)
  })

  test("a window close and a group close at once still leave one tab", async () => {
    const { tabs } = installProfile([{ id: 1, groupId: LANE, windowId: 1 }, { id: 2, groupId: -1, windowId: 2 }])
    await Promise.all([
      handleWindowActions({ type: "window_close", windowId: 2 }, 0),
      handleTabActions({ type: "group_close", label: "lane1" }, 0),
    ])
    expect(tabs.length).toBe(1)
  })
})
