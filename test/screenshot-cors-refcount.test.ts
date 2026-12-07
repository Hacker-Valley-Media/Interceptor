/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  SCREENSHOT_CORS_RULE_ID,
  installScreenshotCorsRule,
  uninstallScreenshotCorsRule,
} from "../extension/src/background/capabilities/screenshot-cors"

// screenshot-cors refcount.
//
// One session rule (id 920_000) lists every tab with a capture in flight
// (issue #357). Two concurrent screenshots of the SAME tab share that tab's
// membership. Without refcounting, whichever finishes first removes the tab
// while the other is still fetching subresources, and that render loses
// ACAO:*. These tests check the stored rule, not call shapes: the tab joins
// once and leaves only when the last concurrent operation on it releases.

type Rule = chrome.declarativeNetRequest.Rule
type Update = { removeRuleIds?: number[]; addRules?: Rule[] }

let rules: Rule[]
let writes: number
let failNext: string | undefined
let gate: Promise<void> | undefined
let originalChrome: unknown

beforeEach(() => {
  rules = []
  writes = 0
  failNext = undefined
  gate = undefined
  originalChrome = (globalThis as { chrome?: unknown }).chrome
  ;(globalThis as { chrome: unknown }).chrome = {
    declarativeNetRequest: {
      getSessionRules: async () => structuredClone(rules),
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }: Update) => {
        await gate
        if (failNext) { const message = failNext; failNext = undefined; throw new Error(message) }
        writes++
        rules = rules.filter(rule => !removeRuleIds.includes(rule.id))
        rules.push(...structuredClone(addRules))
      },
    },
  }
})

afterEach(() => {
  ;(globalThis as { chrome?: unknown }).chrome = originalChrome
})

const members = () => rules.find(rule => rule.id === SCREENSHOT_CORS_RULE_ID)?.condition.tabIds ?? []

describe("screenshot CORS rule refcount", () => {
  test("single install/uninstall adds the tab once and removes the rule", async () => {
    await installScreenshotCorsRule(7)
    expect(rules.map(rule => rule.id)).toEqual([SCREENSHOT_CORS_RULE_ID])
    expect(members()).toEqual([7])
    await uninstallScreenshotCorsRule(7)
    expect(rules).toEqual([])
    expect(writes).toBe(2)
  })

  test("concurrent same-tab operations keep the tab until the LAST release", async () => {
    await installScreenshotCorsRule(7) // A acquires: writes
    await installScreenshotCorsRule(7) // B acquires: no second write
    expect(writes).toBe(1)

    await uninstallScreenshotCorsRule(7) // A releases: MUST NOT remove (B still needs it)
    expect(members()).toEqual([7])

    await uninstallScreenshotCorsRule(7) // B releases: last one out, removes
    expect(rules).toEqual([])
    expect(writes).toBe(2)
  })

  test("different tabs share one rule and leave it independently", async () => {
    await installScreenshotCorsRule(1)
    await installScreenshotCorsRule(2)
    expect(rules).toHaveLength(1)
    expect(members()).toEqual([1, 2])
    await uninstallScreenshotCorsRule(1) // releasing tab 1 must not affect tab 2
    expect(members()).toEqual([2])
    await uninstallScreenshotCorsRule(2)
    expect(rules).toEqual([])
  })

  test("re-acquire after full release adds the tab again", async () => {
    await installScreenshotCorsRule(3)
    await uninstallScreenshotCorsRule(3)
    await installScreenshotCorsRule(3)
    expect(members()).toEqual([3])
    await uninstallScreenshotCorsRule(3)
    expect(rules).toEqual([])
    expect(writes).toBe(4)
  })

  test("a failed install rolls back the refcount (no phantom reference)", async () => {
    failNext = "DNR quota"
    await expect(installScreenshotCorsRule(9)).rejects.toThrow("DNR quota")
    expect(rules).toEqual([])
    // Count is back to 0: the next acquire writes again, and one release removes.
    await installScreenshotCorsRule(9)
    expect(members()).toEqual([9])
    await uninstallScreenshotCorsRule(9)
    expect(rules).toEqual([])
  })

  test("a same-tab acquire waits for the first write and shares its failure", async () => {
    // A starts the write and suspends on DNR. B arrives while A is in flight:
    // it must not render before the rule exists, so it waits on A's write.
    // A's write fails: both callers get the error (install sits outside their
    // try/finally, so neither will call uninstall) and no count survives.
    let release!: () => void
    gate = new Promise<void>(resolve => { release = resolve })
    failNext = "DNR quota"
    const a = installScreenshotCorsRule(5).then(() => "ok", e => (e as Error).message)
    let bSettled = false
    const b = installScreenshotCorsRule(5).then(() => "ok", e => (e as Error).message).finally(() => { bSettled = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(bSettled).toBe(false)
    release()
    gate = undefined
    expect(await a).toBe("DNR quota")
    expect(await b).toBe("DNR quota")

    // No phantom count: a fresh acquire writes, one release removes.
    await installScreenshotCorsRule(5)
    expect(members()).toEqual([5])
    await uninstallScreenshotCorsRule(5)
    expect(rules).toEqual([])
  })

  test("a release with nothing acquired does not touch DNR", async () => {
    await uninstallScreenshotCorsRule(42)
    expect(writes).toBe(0)
  })
})
