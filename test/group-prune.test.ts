// `interceptor group prune` (cli/commands/group-prune.ts): which chips it may
// delete, how it reads the browser's UI tree, and the order of the calls it
// makes. The tree fixtures are lines copied from a live `macos tree` of Chrome.
import { describe, expect, test } from "bun:test"
import {
  findDeleteConfirmation, findSavedGroupMenu, isManagedTitle, NO_VISIBLE_BROWSER, parseGroupPruneOptions, parseRunningBrowsers,
  countWindowsWithoutBar, parseSavedGroupChips, runGroupPrune, selectPrunable, unsupportedPlatformError,
  type PruneHost,
} from "../cli/commands/group-prune"
import { classify } from "../cli/mcp/tiers"
import { normalizeArgs } from "../cli/normalize"
import type { DaemonResponse } from "../cli/transport"

// A Mac with the bridge installed, and no waiting between steps. Native calls
// reach the scripted provider below through the same `send`.
const MAC: PruneHost = {
  platform: "darwin", providerFailure: async () => null, sleep: async () => {},
  native: async (send, action) => (await send(action)).result,
}
const WINDOWS: PruneHost = { ...MAC, platform: "win32" }
const LINUX: PruneHost = { ...MAC, platform: "linux" }

const BAR = [
  '                [e21641] toolbar "Saved Tab Groups"',
  '                  [e21642] button " interceptor-s-9368e975e66b4906 group - Opened"',
  '                  [e21643] button " interceptor-cf-deskhand group - Closed"',
  '                  [e21644] button " interceptor-s-4074e11fb71b108a group - Closed"',
  '                  [e21645] button " reading list group - Closed"',
  '                  [e21646] button " interceptor group - Closed"',
  '                  [e21649] button "Tab groups"',
  // The same profile's second window repeats every chip under new refs.
  '                [e21734] toolbar "Saved Tab Groups"',
  '                  [e21736] button " interceptor-cf-deskhand group - Closed"',
  '                  [e21737] button " interceptor-s-4074e11fb71b108a group - Closed"',
  '                  [e21742] button "Tab groups"',
].join("\n")

const MENU = [
  "          [e23162] menu",
  '            [e23163] menuitem "Open group"',
  '            [e23164] menuitem "Open group in new window"',
  '            [e23165] menuitem "Unpin group from bookmarks bar"',
  '            [e23166] menuitem "Delete group"',
  "            [e23167] menuitem",
  '            [e23168] menuitem "Tabs in group"',
].join("\n")

describe("reading the saved tab groups bar", () => {
  test("every chip, with its state", () => {
    const chips = parseSavedGroupChips(BAR)
    expect(chips).toHaveLength(7)
    expect(chips[0]).toEqual({ ref: "e21642", title: "interceptor-s-9368e975e66b4906", state: "open" })
    expect(chips[1]).toEqual({ ref: "e21643", title: "interceptor-cf-deskhand", state: "closed" })
  })

  test("the 'Tab groups' button and other buttons are not chips", () => {
    expect(parseSavedGroupChips('  [e1] button "Tab groups"\n  [e2] button "New Tab"')).toEqual([])
  })
})

describe("windows that hide the bookmarks bar", () => {
  const tree = '                [e3] toolbar "Saved Tab Groups"\n                  [e4] button "Tab groups"'

  test("are counted, so the run can say what it did not check", () => {
    expect(countWindowsWithoutBar(tree, 3)).toBe(2)
    expect(countWindowsWithoutBar(BAR, 2)).toBe(0)
    expect(countWindowsWithoutBar(BAR, 1)).toBe(0)
  })

  test("are named in the result's warning", async () => {
    const { send } = fakeBridge({ trees: [tree], windows: 3 })
    const r = await runGroupPrune({ dryRun: true, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(true)
    expect(r.warning).toContain("2 Google Chrome window(s) show no bookmarks bar")
  })
})

describe("which groups prune may delete", () => {
  const brands = ["interceptor"]

  test("a managed title is the brand, or the brand plus a valid label", () => {
    expect(isManagedTitle("interceptor", brands)).toBe(true)
    expect(isManagedTitle("interceptor-s-4074e11fb71b108a", brands)).toBe(true)
    expect(isManagedTitle("interceptor-", brands)).toBe(false)
    expect(isManagedTitle("interceptor-has space", brands)).toBe(false)
    expect(isManagedTitle("interceptors-x", brands)).toBe(false)
    expect(isManagedTitle("reading list", brands)).toBe(false)
    expect(isManagedTitle("acme-lane1", ["interceptor", "acme"])).toBe(true)
  })

  test("closed managed groups only, one per title", () => {
    const picked = selectPrunable(parseSavedGroupChips(BAR), brands, new Set())
    expect(picked.map((c) => c.title)).toEqual(["interceptor-cf-deskhand", "interceptor-s-4074e11fb71b108a", "interceptor"])
    expect(picked[0].ref).toBe("e21643")
  })

  test("a group that is open in a connected profile is kept", () => {
    const picked = selectPrunable(parseSavedGroupChips(BAR), brands, new Set(["interceptor-cf-deskhand"]))
    expect(picked.map((c) => c.title)).toEqual(["interceptor-s-4074e11fb71b108a", "interceptor"])
  })

  test("with labels, only those groups are taken", () => {
    const chips = parseSavedGroupChips(BAR)
    expect(selectPrunable(chips, brands, new Set(), ["cf-deskhand"]).map((c) => c.title)).toEqual(["interceptor-cf-deskhand"])
    // A label never matches the shared default group or another group's prefix.
    expect(selectPrunable(chips, brands, new Set(), ["cf"])).toEqual([])
    expect(selectPrunable(chips, brands, new Set(["interceptor-cf-deskhand"]), ["cf-deskhand"])).toEqual([])
    expect(selectPrunable(parseSavedGroupChips('  [e1] button " acme-lane1 group - Closed"'), ["interceptor", "acme"], new Set(), ["lane1"]).map((c) => c.title))
      .toEqual(["acme-lane1"])
  })

  test("a title that reads 'Opened' in any window is kept", () => {
    const tree = [
      '  [e1] button " interceptor-lane1 group - Closed"',
      '  [e2] button " interceptor-lane1 group - Opened"',
    ].join("\n")
    expect(selectPrunable(parseSavedGroupChips(tree), brands, new Set())).toEqual([])
  })
})

describe("reading the chip's context menu", () => {
  test("finds the menu and its 'Delete group' item", () => {
    expect(findSavedGroupMenu(MENU)).toEqual({ menuRef: "e23162", deleteRef: "e23166" })
  })

  test("another menu is not mistaken for it", () => {
    const appleMenu = '      [e1] menu\n        [e2] menuitem "About This Mac"\n        [e3] menuitem "Delete group"'
    expect(findSavedGroupMenu(appleMenu)).toEqual({})
  })

  test("a saved-group menu without 'Delete group' reports the menu only", () => {
    const noDelete = '  [e1] menu\n    [e2] menuitem "Open group"\n    [e3] menuitem "Close group"\n  [e4] button "Back"\n  [e5] menuitem "Delete group"'
    expect(findSavedGroupMenu(noDelete)).toEqual({ menuRef: "e1" })
  })
})

// Copied from a live Windows tree, Chrome 155, right after "Delete group" was pressed.
const CONFIRM = [
  '[e40] group "Delete tab group?"',
  '  [e41] window "Delete tab group?"',
  '            [e42] button "Delete group"',
  '            [e43] button "Cancel"',
].join("\n")

// Copied from a live macOS tree, Brave 155, right after "Delete group" was pressed.
const CONFIRM_MAC = [
  '  [e814] window "New Tab - Brave - BunAndBear"',
  '      [e2134] group "Delete Tab Group?"',
  '        [e2135] group',
  '          [e2136] group',
  '            [e2137] group',
  '              [e2138] heading "Delete Tab Group?"',
  '            [e2139] group',
  '              [e2140] scrollarea',
  '                [e2141] group',
  '                  [e2142] group',
  '                    [e2143] group',
  '                      [e2144] checkbox "Don\'t Ask Again" value="0"',
  '                [e2145] group',
  '              [e2146] group',
  '                [e2147] group',
  '                [e2148] button "Cancel"',
  '                [e2149] button "Delete Group"',
  '    [e885] button',
  '    [e2152] sheet "Delete Tab Group?"',
  '      [e2134] group "Delete Tab Group?"',
].join("\n")

describe("Chrome's delete confirmation", () => {
  test("is found with both of its buttons", () => {
    expect(findDeleteConfirmation(CONFIRM)).toEqual({ deleteRef: "e42", cancelRef: "e43" })
  })

  test("the macOS sheet, in title case, is found with both of its buttons", () => {
    expect(findDeleteConfirmation(CONFIRM_MAC)).toEqual({ deleteRef: "e2149", cancelRef: "e2148" })
  })

  test("a sheet that holds the buttons itself is the dialog", () => {
    const sheet = '[e1] sheet "Delete Tab Group?"\n  [e2] button "Cancel"\n  [e3] button "Delete Group"'
    expect(findDeleteConfirmation(sheet)).toEqual({ deleteRef: "e3", cancelRef: "e2" })
  })

  test("a button outside the dialog is not taken for one of its own", () => {
    const sibling = '[e40] window "Delete tab group?"\n  [e41] text "Delete this group?"\n[e50] window "Other"\n  [e51] button "Delete group"'
    expect(findDeleteConfirmation(sibling)).toEqual({})
  })

  test("another dialog with the same button names is not it", () => {
    const other = '[e1] window "Save password?"\n  [e2] button "Delete group"\n  [e3] button "Cancel"'
    expect(findDeleteConfirmation(other)).toEqual({})
    expect(findDeleteConfirmation(MENU)).toEqual({})
  })
})

describe("finding the browsers to prune", () => {
  // The rows a Mac answers `apps` with, copied from a live bridge.
  test("macOS rows are matched by bundle id, and hidden is read", () => {
    expect(parseRunningBrowsers(undefined)).toEqual([])
    const rows = [
      { bundleId: "com.apple.Safari", active: false, pid: 750, hidden: false, name: "Safari" },
      { bundleId: "com.google.Chrome", active: true, pid: 1579, hidden: false, name: "Google Chrome" },
      { bundleId: "com.brave.Browser", active: false, pid: 1600, hidden: true, name: "Brave Browser" },
      { bundleId: "com.microsoft.edgemac", active: true, pid: 1601, hidden: true, name: "Microsoft Edge" },
      { bundleId: "com.hnc.Discord", active: false, pid: 82539, hidden: false, name: "Discord" },
    ]
    expect(parseRunningBrowsers(rows)).toEqual([
      { name: "Google Chrome", pid: 1579, hidden: false },
      { name: "Brave Browser", pid: 1600, hidden: true },
      { name: "Microsoft Edge", pid: 1601, hidden: true },
    ])
  })

  test("an app that is only named like a browser is not one", () => {
    expect(parseRunningBrowsers([{ bundleId: "com.example.helper", pid: 5, hidden: false, name: "Chrome" }])).toEqual([])
  })

  test("the text the CLI prints for `apps` is not what the provider answers, and matches nothing", () => {
    expect(parseRunningBrowsers("[1579] Google Chrome * — com.google.Chrome")).toEqual([])
  })

  test("Windows and Linux rows are matched by process or application name", () => {
    const rows = [
      { name: "chrome.exe", pid: 10 }, { name: "msedge", pid: 11 }, { name: "Google Chrome", pid: 12 },
      { name: "chromium-browser", pid: 13 }, { name: "brave", pid: 14 },
      { name: "explorer.exe", pid: 20 }, { name: "Chrome Remote Desktop", pid: 21 }, { name: "firefox", pid: 22 },
    ]
    expect(parseRunningBrowsers(rows).map((b) => b.pid)).toEqual([10, 11, 12, 13, 14])
  })

  test("two instances of one browser stay separate", () => {
    const apps = [macApp(1579, "Google Chrome", "com.google.Chrome", true), macApp(30747, "Google Chrome", "com.google.Chrome")]
    expect(parseRunningBrowsers(apps).map((b) => [b.pid, b.hidden])).toEqual([[1579, true], [30747, false]])
  })
})

const macApp = (pid: number, name: string, bundleId: string, hidden = false) => ({ bundleId, active: false, pid, hidden, name })

// `trees` are returned in order, one per tree call; so are `frontmostPids`,
// one per frontmost call, and the last one repeats.
// A scripted provider. `namespaces` records whether an action came in under
// the neutral `desktop_` name or the macOS bridge's older `macos_` one.
function fakeBridge(opts: { trees: string[]; apps?: unknown; frontmostPid?: number; frontmostPids?: number[]; frontmost?: unknown; groups?: unknown[]; windows?: number }) {
  const calls: string[] = []
  const namespaces = new Set<string>()
  let treeIndex = 0
  let frontmostIndex = 0
  const send = async (a: { type: string; [k: string]: unknown }, _t?: number, ctx?: string): Promise<DaemonResponse> => {
    const reply = (data: unknown) => ({ id: "x", result: { success: true, data } } as DaemonResponse)
    const nativeCall = /^(macos|desktop)_(.+)$/.exec(a.type)
    if (nativeCall) namespaces.add(nativeCall[1])
    switch (nativeCall ? `macos_${nativeCall[2]}` : a.type) {
      case "contexts": return reply(opts.groups ? ["ctx1"] : [])
      case "group_list": calls.push(`group_list@${ctx}`); return reply(opts.groups ?? [])
      case "macos_apps": return reply(opts.apps ?? [macApp(1, "Google Chrome", "com.google.Chrome")])
      case "macos_frontmost": {
        if (opts.frontmostPids) return reply({ name: "x", pid: opts.frontmostPids[Math.min(frontmostIndex++, opts.frontmostPids.length - 1)] })
        return reply(opts.frontmost !== undefined ? opts.frontmost : { name: "x", pid: opts.frontmostPid ?? 999 })
      }
      case "macos_click": calls.push(`click:${a.ref}:${a.right === true ? "right" : "left"}`); return reply(undefined)
      case "macos_windows": return reply(Array.from({ length: opts.windows ?? 0 }, (_, i) => ({ windowId: i })))
      case "macos_tree": {
        if (typeof a.pid !== "number") throw new Error("macos_tree must address the browser by pid")
        calls.push(`tree:${a.filter}`)
        return reply(opts.trees[Math.min(treeIndex++, opts.trees.length - 1)])
      }
      case "macos_action": calls.push(`${a.action}:${a.ref}`); return reply(undefined)
      default: throw new Error(`unexpected action ${a.type}`)
    }
  }
  return { send, calls, namespaces }
}

const ONE_CHIP = '  [e10] button " interceptor-lane1 group - Closed"\n  [e11] button " reading list group - Closed"'
const CHIP_GONE = '  [e11] button " reading list group - Closed"'

describe("the prune run", () => {
  test("show the chip's menu, press 'Delete group', then confirm the chip is gone", async () => {
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, `${ONE_CHIP}\n${MENU}`, CHIP_GONE, CHIP_GONE] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(true)
    expect(calls).toEqual(["tree:interactive", "tree:all", "showMenu:e10", "tree:all", "press:e23166", "tree:all", "tree:interactive"])
    expect(r.data).toEqual({
      dryRun: false, deleted: 1,
      browsers: [{ app: "Google Chrome", pid: 1, found: ["interceptor-lane1"], deleted: ["interceptor-lane1"], failed: [] }],
    })
  })

  test("with a label, the run deletes that group and leaves the other closed groups", async () => {
    const two = `${ONE_CHIP}\n  [e12] button " interceptor-lane2 group - Closed"`
    const lane2Gone = ONE_CHIP
    const lane2Menu = `${two}\n${MENU}`
    const { send, calls } = fakeBridge({ trees: [two, two, lane2Menu, lane2Gone, lane2Gone] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false, labels: ["lane2"] }, send, MAC)
    expect(r.success).toBe(true)
    expect(calls.filter((c) => c.startsWith("showMenu:"))).toEqual(["showMenu:e12"])
    expect((r.data as { browsers: Array<{ found: string[]; deleted: string[] }> }).browsers[0])
      .toMatchObject({ found: ["interceptor-lane2"], deleted: ["interceptor-lane2"] })
  })

  test("Chrome's confirmation is answered with Delete group", async () => {
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, `${ONE_CHIP}\n${MENU}`, `${ONE_CHIP}\n${CONFIRM}`, CHIP_GONE, CHIP_GONE] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(true)
    expect(calls).toEqual(["tree:interactive", "tree:all", "showMenu:e10", "tree:all", "press:e23166", "tree:all", "press:e42", "tree:all", "tree:interactive"])
    expect((r.data as { deleted: number }).deleted).toBe(1)
  })

  test("the macOS sheet is answered with Delete Group, and Don't Ask Again is left alone", async () => {
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, `${ONE_CHIP}\n${MENU}`, `${ONE_CHIP}\n${CONFIRM_MAC}`, CHIP_GONE, CHIP_GONE] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(true)
    expect(calls).toEqual(["tree:interactive", "tree:all", "showMenu:e10", "tree:all", "press:e23166", "tree:all", "press:e2149", "tree:all", "tree:interactive"])
    expect((r.data as { deleted: number }).deleted).toBe(1)
  })

  test("a confirmation the run did not cause is left alone, and the run stops", async () => {
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, `${ONE_CHIP}\n${CONFIRM}`, ONE_CHIP] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(false)
    expect(r.error).toContain('"Delete tab group?" dialog is already open')
    expect(calls.some((c) => c.startsWith("press:") || c.startsWith("showMenu:"))).toBe(false)
  })

  test("a failed delete cannot authorize a confirmation", async () => {
    const { send: base, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, MENU, ONE_CHIP + "\n" + CONFIRM, ONE_CHIP] })
    const send: typeof base = async (a, t, c) => a.ref === "e23166"
      ? { id: "x", result: { success: false, error: "refused" } } : base(a, t, c)
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.error).toContain("dialog is already open")
    expect(calls.filter(c => c.startsWith("press:"))).toEqual([])
  })

  test("a dialog-free delete never authorizes an unrelated confirmation", async () => {
    const next = '  [e12] button " interceptor-lane2 group - Closed"'
    const both = ONE_CHIP + "\n" + next
    for (const intervening of [[], [both]]) {
      const { send: base, calls } = fakeBridge({ trees: [both, both, MENU, ...intervening, (intervening.length ? both : next) + "\n" + CONFIRM, next] })
      const send: typeof base = async (a, t, c) => a.ref === "e10" && calls.includes("press:e23166")
        ? { id: "x", result: { success: false, error: "menu refused" } } : base(a, t, c)
      const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
      expect(r.error).toContain("dialog is already open")
      expect(calls.filter(c => c.startsWith("press:"))).toEqual(["press:e23166"])
    }
  })

  describe("pruning across two windows", () => {
    const target = '  [e100] window "Target"\n' + ONE_CHIP.replaceAll("  [", "    [")
    const other = '  [e814] window "New Tab - Brave - BunAndBear"'
    const both = target + "\n" + other
    const menu = target + "\n" + MENU
    const opts = { dryRun: false, allowFrontmost: false, labels: ["lane1"] }
    const actions = (calls: string[]) => calls.filter(c => !c.startsWith("tree:"))

    test("a confirmation visible during the menu poll stops even the menu press", async () => {
      const { send, calls } = fakeBridge({ windows: 2, trees: [
        both, both, menu + "\n" + CONFIRM_MAC, target + "\n" + CONFIRM_MAC, both,
      ] })
      const r = await runGroupPrune(opts, send, MAC)
      expect(actions(calls)).toEqual(["showMenu:e10"])
      expect(r.error).toContain("dialog is already open")
    })

    test("a confirmation that appears in the other window after the press is left alone", async () => {
      for (const dialog of [CONFIRM_MAC, CONFIRM_MAC.replace('button "Cancel"', 'button "Close"')]) {
        const { send, calls } = fakeBridge({ windows: 2, trees: [
          both, both, menu + "\n" + other, target + "\n" + dialog, both,
        ] })
        const r = await runGroupPrune(opts, send, MAC)
        expect(actions(calls)).toEqual(["showMenu:e10", "press:e23166"])
        expect(r.error).toContain("dialog is already open")
      }
    })

    test("no Cancel for a different window even if the same chip is there", async () => {
      const cancel = other + '\n    [e12] button " interceptor-lane1 group - Closed"\n    [e20] sheet "Delete Tab Group?"\n      [e2148] button "Cancel"'
      const { send, calls } = fakeBridge({ windows: 2, trees: [
        both, both, menu + "\n" + other, target + "\n" + cancel, both,
      ] })
      const r = await runGroupPrune(opts, send, MAC)
      expect(actions(calls)).toEqual(["showMenu:e10", "press:e23166"])
      expect(r.success).toBe(false)
    })

    test("an early poll showing the dialog title alone stops the run", async () => {
      const dialog = both + '\n    [e20] sheet "Delete Tab Group?"'
      const { send, calls } = fakeBridge({ windows: 2, trees: [both, both, dialog, menu + "\n" + other, both] })
      const r = await runGroupPrune(opts, send, MAC)
      expect(actions(calls)).toEqual(["showMenu:e10"])
      expect(r.success).toBe(false)
    })

    test("an unowned confirmation cannot use a matching chip in another window", async () => {
      const { send, calls } = fakeBridge({ windows: 2, trees: [
        both, both, menu + "\n" + other, both + "\n" + CONFIRM, both,
      ] })
      const r = await runGroupPrune(opts, send, MAC)
      expect(actions(calls)).toEqual(["showMenu:e10", "press:e23166"])
      expect(r.success).toBe(false)
    })

    test("a copy of the chip in the other window cannot authorize the selected window's sheet", async () => {
      const ask = '  [e100] window "Target"\n    [e20] sheet "Delete Tab Group?"\n      [e21] button "Delete Group"'
      const copy = other + '\n    [e12] button " interceptor-lane1 group - Closed"'
      const { send, calls } = fakeBridge({ windows: 2, trees: [both, both, menu + "\n" + other, ask + "\n" + copy, copy] })
      const r = await runGroupPrune(opts, send, MAC)
      expect(actions(calls)).toEqual(["showMenu:e10", "press:e23166"])
      expect(r.success).toBe(false)
    })

    test("a missing window inventory cannot authorize a flat confirmation", async () => {
      const { send: base, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, MENU, ONE_CHIP + "\n" + CONFIRM, CHIP_GONE] })
      const send: typeof base = async (a, t, c) => a.type === "desktop_windows"
        ? { id: "x", result: { success: false, error: "no inventory" } } : base(a, t, c)
      const r = await runGroupPrune(opts, send, MAC)
      expect(actions(calls)).toEqual([])
      expect(r.success).toBe(false)
    })

    test("a menu in the other window is neither pressed nor cancelled", async () => {
      for (const items of [MENU, MENU.replace("Delete group", "Close group")]) {
        const { send, calls } = fakeBridge({ windows: 2, trees: [both, both, both + "\n" + items, both] })
        const r = await runGroupPrune(opts, send, MAC)
        expect(actions(calls)).toEqual(["showMenu:e10"])
        expect(r.success).toBe(false)
      }
    })

    test("the selected window can confirm its own delete and leave the other label alone", async () => {
      const second = other + '\n    [e12] button " interceptor-lane2 group - Closed"'
      const initial = target + "\n" + second
      const ask = target + '\n    [e20] sheet "Delete Tab Group?"\n      [e21] button "Delete Group"\n      [e22] button "Cancel"'
      const { send, calls } = fakeBridge({ windows: 2, trees: [
        initial, initial, menu + "\n" + second, ask + "\n" + second, second, second,
      ] })
      const r = await runGroupPrune(opts, send, MAC)
      expect(actions(calls)).toEqual(["showMenu:e10", "press:e23166", "press:e21"])
      expect(r.success).toBe(true)
      expect(r.data).toMatchObject({ deleted: 1, browsers: [{ deleted: ["interceptor-lane1"] }] })
    })
  })

  test("a confirmation that cannot be pressed is cancelled and reported", async () => {
    // Both attempts reach the confirmation, and both presses are refused.
    const ask = [ONE_CHIP, `${ONE_CHIP}\n${MENU}`, `${ONE_CHIP}\n${CONFIRM}`]
    const trees = [ONE_CHIP, ...ask, ...ask, ONE_CHIP, ONE_CHIP]
    const { send: base, calls } = fakeBridge({ trees })
    const send: typeof base = async (a, t, c) => a.ref === "e42" ? ({ id: "x", result: { success: false, error: "press refused" } } as DaemonResponse) : base(a, t, c)
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(false)
    expect(calls.filter((c) => c === "press:e43")).toHaveLength(2)
    expect(r.error).toContain("interceptor-lane1 not deleted: press refused")
  })

  test("--dry-run lists the groups and touches nothing", async () => {
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP] })
    const r = await runGroupPrune({ dryRun: true, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(true)
    expect(calls).toEqual(["tree:interactive"])
    expect((r.data as { browsers: Array<{ found: string[] }> }).browsers[0].found).toEqual(["interceptor-lane1"])
  })

  test("a chip that is still there after 'Delete group' is tried twice, then reported, not counted", async () => {
    const withMenu = `${ONE_CHIP}\n${MENU}`
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, withMenu, ONE_CHIP, withMenu, ONE_CHIP, ONE_CHIP] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(false)
    expect(calls.filter((c) => c === "press:e23166")).toHaveLength(2)
    expect(r.error).toContain("(0 deleted)")
    expect(r.error).toContain("interceptor-lane1 not deleted: still on the bar")
    const browser = (r.data as { browsers: Array<{ deleted: string[]; failed: Array<{ title: string; reason: string }> }> }).browsers[0]
    expect(browser.deleted).toEqual([])
    expect(browser.failed[0].title).toBe("interceptor-lane1")
    expect(browser.failed[0].reason).toContain("still on the bar")
  })

  test("a menu that was dismissed before the press is opened again", async () => {
    // First attempt: the menu never shows (three polls). Second attempt: it does.
    const withMenu = `${ONE_CHIP}\n${MENU}`
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, ONE_CHIP, ONE_CHIP, ONE_CHIP, ONE_CHIP, withMenu, CHIP_GONE, CHIP_GONE] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(true)
    expect(calls.filter((c) => c === "showMenu:e10")).toHaveLength(2)
    expect((r.data as { deleted: number }).deleted).toBe(1)
  })

  test("a menu without 'Delete group' is closed again and nothing is pressed", async () => {
    const menuNoDelete = '  [e50] menu\n    [e51] menuitem "Open group"'
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, `${ONE_CHIP}\n${menuNoDelete}`, ONE_CHIP, ONE_CHIP] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(false)
    expect(calls).toContain("cancel:e50")
    expect(calls.some((c) => c.startsWith("press:"))).toBe(false)
  })

  test("the frontmost browser is left alone unless --allow-frontmost", async () => {
    const refused = fakeBridge({ trees: [ONE_CHIP], frontmostPid: 1 })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, refused.send, MAC)
    expect(r.success).toBe(false)
    expect(r.error).toContain("Google Chrome is the frontmost app")
    expect(refused.calls).toEqual(["tree:interactive"])

    const allowed = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, `${ONE_CHIP}\n${MENU}`, CHIP_GONE, CHIP_GONE], frontmostPid: 1 })
    expect((await runGroupPrune({ dryRun: false, allowFrontmost: true }, allowed.send, MAC)).success).toBe(true)
  })

  test("a browser that comes to the front during the run stops it before the next menu", async () => {
    const two = `${ONE_CHIP}\n  [e12] button " interceptor-lane2 group - Closed"`
    const lane2Left = '  [e12] button " interceptor-lane2 group - Closed"'
    const { send, calls } = fakeBridge({
      trees: [two, two, `${two}\n${MENU}`, lane2Left, lane2Left],
      frontmostPids: [999, 1],
    })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(false)
    expect(r.error).toContain("(1 deleted)")
    expect(r.error).toContain("Google Chrome is the frontmost app")
    expect(r.error).toContain("nothing more was deleted")
    expect(calls.filter((c) => c.startsWith("showMenu:"))).toEqual(["showMenu:e10"])
    expect((r.data as { browsers: Array<{ deleted: string[] }> }).browsers[0].deleted).toEqual(["interceptor-lane1"])
  })

  test("a hidden browser is left alone", async () => {
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP], apps: [macApp(1, "Google Chrome", "com.google.Chrome", true)] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: true }, send, MAC)
    expect(r.success).toBe(false)
    expect(r.error).toContain("Google Chrome is hidden")
    expect(calls).toEqual(["tree:interactive"])
  })

  test("a menu that is already open stops the run before anything is pressed", async () => {
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, `${ONE_CHIP}\n${MENU}`, ONE_CHIP] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r.success).toBe(false)
    expect(r.error).toContain("already open")
    expect(calls.some((c) => c.startsWith("showMenu:") || c.startsWith("press:"))).toBe(false)
  })

  test("a group that is open in a connected profile is not deleted, and its brand is learned", async () => {
    const tree = '  [e10] button " acme-lane1 group - Closed"\n  [e12] button " acme-lane2 group - Closed"'
    const { send, calls } = fakeBridge({
      trees: [tree],
      groups: [{ title: "acme-lane1", label: "lane1", default: false }],
    })
    const r = await runGroupPrune({ dryRun: true, allowFrontmost: false }, send, MAC)
    expect(calls[0]).toBe("group_list@ctx1")
    expect((r.data as { browsers: Array<{ found: string[] }> }).browsers[0].found).toEqual(["acme-lane2"])
  })

  test("--app picks the browser by name, and a name that is not running is an error", async () => {
    const apps = [macApp(1, "Google Chrome", "com.google.Chrome"), macApp(2, "Brave Browser", "com.brave.Browser")]
    const one = await runGroupPrune({ dryRun: true, allowFrontmost: false, app: "brave browser" }, fakeBridge({ trees: [ONE_CHIP], apps }).send, MAC)
    expect((one.data as { browsers: Array<{ app: string }> }).browsers.map((b) => b.app)).toEqual(["Brave Browser"])
    const none = await runGroupPrune({ dryRun: true, allowFrontmost: false, app: "Arc" }, fakeBridge({ trees: [ONE_CHIP], apps }).send, MAC)
    expect(none.success).toBe(false)
    expect(none.error).toContain("'Arc'")
  })

  test("no Chromium browser running is a clean no-op", async () => {
    const { send } = fakeBridge({ trees: [], apps: [macApp(750, "Safari", "com.apple.Safari")] })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect(r).toEqual({ success: true, data: { dryRun: false, deleted: 0, browsers: [] } })
  })
})

describe("on Windows and Linux", () => {
  const ROWS = [{ name: "chrome.exe", pid: 4321 }, { name: "explorer.exe", pid: 8 }]
  const deleted = () => [ONE_CHIP, ONE_CHIP, `${ONE_CHIP}\n${MENU}`, CHIP_GONE, CHIP_GONE]

  for (const host of [WINDOWS, LINUX]) {
    test(`${host.platform}: with two browser windows and refs that change on every read, the group is still deleted`, async () => {
      const two = (first: string, second: string, rest: string) => `[${first}] window "Target"\n` + rest + `\n[${second}] window "Other"`
      const { send, calls } = fakeBridge({ windows: 2, trees: [
        two("e100", "e900", ONE_CHIP), two("e100", "e900", ONE_CHIP), two("e101", "e901", ONE_CHIP + "\n" + MENU),
        two("e102", "e902", ONE_CHIP + "\n" + CONFIRM), two("e103", "e903", CHIP_GONE), two("e104", "e904", CHIP_GONE),
      ] })
      const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, host)
      expect(calls.filter(c => c.startsWith("press:"))).toEqual(["press:e23166", "press:e42"])
      expect(r.success).toBe(true)
    })

    test(`${host.platform}: changing refs in a single window keep the original confirmation flow`, async () => {
      const chip = '[e100] window "Target"\n' + ONE_CHIP
      const menu = chip.replace("e100", "e101") + "\n" + MENU
      const ask = chip.replace("e100", "e102") + "\n" + CONFIRM
      const { send, calls } = fakeBridge({ windows: 1, trees: [chip, chip, menu, ask, CHIP_GONE, CHIP_GONE] })
      const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, host)
      expect(calls.filter(c => c.startsWith("press:"))).toEqual(["press:e23166", "press:e42"])
      expect(r.success).toBe(true)
    })

    test(`${host.platform}: the same run through the desktop provider, with a background right-click for the menu`, async () => {
      const { send, calls, namespaces } = fakeBridge({ trees: deleted(), apps: ROWS, frontmost: { pid: 8 } })
      const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, host)
      expect(r.success).toBe(true)
      expect([...namespaces]).toEqual(["desktop"])
      expect(calls).toEqual(["tree:interactive", "tree:all", "click:e10:right", "tree:all", "press:e23166", "tree:all", "tree:interactive"])
      expect((r.data as { deleted: number; browsers: Array<{ app: string; pid: number }> }).browsers[0]).toMatchObject({ app: "chrome.exe", pid: 4321 })
    })
  }

  // The bridge's older `macos_action` answers a failed accessibility action
  // with a real click at the element; the neutral name never does.
  test("macOS uses the neutral names too, and keeps the accessibility menu action", async () => {
    const { send, calls, namespaces } = fakeBridge({ trees: deleted() })
    await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, MAC)
    expect([...namespaces]).toEqual(["desktop"])
    expect(calls).toContain("showMenu:e10")
    expect(calls.some((c) => c.startsWith("click:"))).toBe(false)
  })

  test("the frontmost browser is left alone, whether the host answers with one window or a list", async () => {
    for (const frontmost of [{ pid: 4321 }, [{ pid: 4321 }]]) {
      const { send, calls } = fakeBridge({ trees: [ONE_CHIP], apps: ROWS, frontmost })
      const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, LINUX)
      expect(r.error).toContain("chrome.exe is the frontmost app")
      expect(calls).toEqual(["tree:interactive"])
    }
  })

  // Observed on Hyprland: Chromium was running and the Linux provider's `apps`
  // listed only xdg-desktop-portal-gtk, quickshell and udiskie.
  test("a provider that lists no browser says the groups were not checked", async () => {
    for (const host of [WINDOWS, LINUX]) {
      const { send } = fakeBridge({ trees: [], apps: [{ name: "quickshell", pid: 678 }, { name: "udiskie", pid: 674 }] })
      const r = await runGroupPrune({ dryRun: true, allowFrontmost: false }, send, host)
      expect(r.success).toBe(true)
      expect(r.warning).toBe(NO_VISIBLE_BROWSER)
    }
  })

  test("no foreground window at all does not stop the run", async () => {
    const { send } = fakeBridge({ trees: deleted(), apps: ROWS, frontmost: null })
    expect((await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, WINDOWS)).success).toBe(true)
  })

  test("a menu with no 'Delete group' is not cancelled by reference off macOS", async () => {
    const menuNoDelete = '  [e50] menu\n    [e51] menuitem "Open group"'
    const { send, calls } = fakeBridge({ trees: [ONE_CHIP, ONE_CHIP, `${ONE_CHIP}\n${menuNoDelete}`], apps: ROWS, frontmost: null })
    const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, WINDOWS)
    expect(r.success).toBe(false)
    expect(calls.some((c) => c.startsWith("cancel:") || c.startsWith("press:"))).toBe(false)
    expect(r.error).toContain("already open")
  })

  test("refs are opaque: the Windows and Linux provider's long refs are read", () => {
    const ref = "e000000000000000000000000000001791866400000000000000000042"
    expect(parseSavedGroupChips(`  [${ref}] button " interceptor-lane1 group - Closed"`)[0].ref).toBe(ref)
  })
})

describe("where the UI cannot be driven", () => {
  test("an install without the native provider is told why, and nothing else is sent", async () => {
    const send = async (): Promise<DaemonResponse> => { throw new Error("must not be called") }
    for (const host of [MAC, WINDOWS, LINUX]) {
      const r = await runGroupPrune({ dryRun: true, allowFrontmost: false }, send, { ...host, providerFailure: async () => "run:\n  interceptor upgrade --full" })
      expect(r.success).toBe(false)
      expect(r.error).toContain("run: interceptor upgrade --full")
      expect(r.error).toContain("Delete group")
    }
  })

  test("a platform with no desktop provider is refused with the manual path, and nothing is sent", async () => {
    let sent = 0
    const send = async (): Promise<DaemonResponse> => { sent += 1; throw new Error("must not be called") }
    for (const platform of ["freebsd", "aix"]) {
      const r = await runGroupPrune({ dryRun: false, allowFrontmost: false }, send, { ...MAC, platform })
      expect(r.success).toBe(false)
      expect(r.error).toBe(unsupportedPlatformError(platform))
      expect(r.error).toContain("Delete group")
    }
    expect(sent).toBe(0)
  })
})

describe("the command line", () => {
  test("flags", () => {
    expect(parseGroupPruneOptions(["group", "prune"])).toEqual({ dryRun: false, allowFrontmost: false })
    expect(parseGroupPruneOptions(["group", "prune", "--dry-run", "--app", "Brave Browser", "--brand", "acme", "--allow-frontmost"]))
      .toEqual({ dryRun: true, allowFrontmost: true, app: "Brave Browser", brand: "acme" })
  })

  test("labels", () => {
    expect(parseGroupPruneOptions(["group", "prune", "lane1", "s-4074e11fb71b108a", "--dry-run"]))
      .toEqual({ dryRun: true, allowFrontmost: false, labels: ["lane1", "s-4074e11fb71b108a"] })
  })

  test("a bad label or a flag without its value is a usage error", () => {
    expect(parseGroupPruneOptions(["group", "prune", "has space"])).toHaveProperty("error")
    expect(parseGroupPruneOptions(["group", "prune", "bad!"])).toHaveProperty("error")
    expect(parseGroupPruneOptions(["group", "prune", "--app"])).toHaveProperty("error")
    expect(parseGroupPruneOptions(["group", "prune", "--older-than", "7"])).toHaveProperty("error")
  })

  test("the strict flag inventory accepts prune's flags", () => {
    expect(() => normalizeArgs(["group", "prune", "--dry-run", "--allow-frontmost", "--app", "Google Chrome", "--brand", "acme"])).not.toThrow()
  })

  test("prune is destructive over MCP; list and close keep their tiers", () => {
    expect(classify("browser", "group", ["prune"]).tier).toBe("destructive")
    expect(classify("browser", "group", ["close", "lane1"]).tier).toBe(classify("browser", "group", ["close", "x"]).tier)
    expect(classify("browser", "group", ["close", "lane1"]).tier).not.toBe("destructive")
  })
})
