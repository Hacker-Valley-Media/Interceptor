import { afterEach, expect, test } from "bun:test"
import { installScreenshotCorsRule as acquire, uninstallScreenshotCorsRule as release } from "../extension/src/background/capabilities/screenshot-cors"
import { pruneClosedTab, pruneSessionRulesForClosedTabs, withSessionRules } from "../extension/src/background/session-rules"

type Rule = chrome.declarativeNetRequest.Rule
const fixed = 920000
const adjacent = 910000
const saved = Object.getOwnPropertyDescriptor(globalThis, "chrome")
afterEach(() => {
  if (saved) Object.defineProperty(globalThis, "chrome", saved)
  else Reflect.deleteProperty(globalThis, "chrome")
})

function fake(open: number[]) {
  const rules = new Map<number, Rule>()
  let beforeWrite: (() => Promise<void>) | undefined
  const api = {
    async getSessionRules() { return structuredClone([...rules.values()]) },
    async updateSessionRules({removeRuleIds = [], addRules = []}: {removeRuleIds?: number[], addRules?: Rule[]}) {
      await beforeWrite?.()
      const next = new Map(rules)
      for (const id of [...removeRuleIds, ...addRules.map(r => r.id)]) {
        if (!Number.isInteger(id) || id < 1 || id > 2147483647) throw Error("Invalid type: expected integer, found number.")
      }
      for (const id of removeRuleIds) next.delete(id)
      for (const rule of addRules) {
        if (next.has(rule.id) || !rule.condition.tabIds?.length) throw Error("invalid session rule")
        next.set(rule.id, structuredClone(rule))
      }
      rules.clear()
      for (const [id, rule] of next) rules.set(id, rule)
    }
  }
  Object.defineProperty(globalThis, "chrome", {configurable: true, value: {
    declarativeNetRequest: api, tabs: {query: async () => open.map(id => ({id})), get: async (id: number) => ({id})}
  }})
  return {rules, api, setHook(hook?: () => Promise<void>) { beforeWrite = hook }}
}

test("upper-range IDs share the reserved slot and release independently", async () => {
  const a = 2146582000, b = 2147483647
  const f = fake([a,b])
  try {
    await Promise.all([acquire(a), acquire(b)])
    expect([...f.rules.keys()]).toEqual([fixed])
    expect(new Set(f.rules.get(fixed)?.condition.tabIds)).toEqual(new Set([a,b]))
    await release(a)
    expect(f.rules.get(fixed)?.condition.tabIds).toEqual([b])
  } finally { await Promise.allSettled([release(a), release(b)]) }
  expect(f.rules.size).toBe(0)
})

test("same-tab caller waits until the first write finishes", async () => {
  const a = 101
  const f = fake([a])
  const entered = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>()
  f.setHook(async () => {entered.resolve(); await unblock.promise})
  const first = acquire(a)
  await entered.promise
  let ready = false
  const second = acquire(a).then(() => {ready = true})
  try {
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ready).toBe(false)
    unblock.resolve()
    await Promise.all([first, second])
    await release(a)
    expect(f.rules.get(fixed)?.condition.tabIds).toEqual([a])
  } finally {
    unblock.resolve()
    await Promise.allSettled([first, second])
    await Promise.allSettled([release(a), release(a)])
  }
})

test("a close, another rule writer and a delayed release cannot bring a closed member back", async () => {
  const a = 201, b = 202, c = 203
  const f = fake([a,b,c])
  try {
    await Promise.all([acquire(a), acquire(b)])
    const other = {id: adjacent, priority: 1, action: {type: "block"}, condition: {tabIds: [a,b], requestDomains: ["unused.invalid"]}} as Rule
    await Promise.all([withSessionRules(() => f.api.updateSessionRules({addRules: [other]})), pruneClosedTab(a), acquire(c), release(a)])
    expect(f.rules.get(adjacent)?.condition.tabIds).toEqual([b])
    expect(new Set(f.rules.get(fixed)?.condition.tabIds)).toEqual(new Set([b,c]))
  } finally { await Promise.allSettled([release(a), release(b), release(c)]) }
})

test("new-worker cleanup removes only owned abandoned capture rules, even on still-open tabs", async () => {
  const f = fake([301,302,303,304])
  await acquire(301)
  const [template] = await f.api.getSessionRules()
  await release(301)
  const legacy = {...template, id: fixed + 301, condition: {...template.condition, tabIds: [301]}}
  const orphan = {...template, id: fixed, condition: {...template.condition, tabIds: [302]}}
  const overlap = {...template, id: fixed + 303, action: {type: "block"}, condition: {tabIds: [303], requestDomains: ["unused.invalid"]}} as Rule
  const unrelated = {...overlap, id: adjacent, condition: {...overlap.condition, tabIds: [304]}}
  await f.api.updateSessionRules({addRules: [legacy, orphan, overlap, unrelated]})
  await pruneSessionRulesForClosedTabs()
  expect([...f.rules.keys()].sort()).toEqual([adjacent, overlap.id])
})

test("Safari: no screenshot CORS rule is written, captures still proceed", () => {
  // The Safari flag is module state for the life of the worker, so it is
  // checked in its own process instead of leaking into the other tests here.
  const script = `
    let calls = 0
    globalThis.chrome = { declarativeNetRequest: {
      getSessionRules: async () => { calls++; return [] },
      updateSessionRules: async () => { calls++ },
    } }
    const rules = await import(${JSON.stringify(import.meta.dir + "/../extension/src/background/session-rules.ts")})
    const cors = await import(${JSON.stringify(import.meta.dir + "/../extension/src/background/capabilities/screenshot-cors.ts")})
    rules.disableTabScopedSessionRules()
    await cors.installScreenshotCorsRule(2146582000)
    await cors.installScreenshotCorsRule(7)
    await cors.uninstallScreenshotCorsRule(7)
    await cors.uninstallScreenshotCorsRule(2146582000)
    console.log(JSON.stringify({ calls, supported: rules.tabScopedSessionRulesSupported() }))
  `
  const run = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
  expect(run.stderr.toString()).toBe("")
  expect(JSON.parse(run.stdout.toString().trim())).toEqual({ calls: 0, supported: false })
})
