// Header rules: every site by default (unchanged), one host with --domain, and never a read over MCP.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { parseNetworkCommand } from "../cli/commands/network"
import { normalizeArgsSplit } from "../cli/normalize"
import { classify } from "../cli/mcp/tiers"
import { handleHeaderActions } from "../extension/src/background/capabilities/headers"
import { needsTab } from "../extension/src/background/no-tab-actions"
import { TAB_FREE_ACTIONS } from "../extension/src/background/read-actions"

type Rule = { id: number; priority: number; condition: Record<string, unknown>; action: { requestHeaders: Array<{ header: string; operation: string; value?: string }> } }
type Update = { removeRuleIds?: number[]; addRules?: Rule[] }
// A stand-in for the browser's rule store: removals first, then additions, as the real one does.
let store: Map<number, Rule>
let updates: Update[]
let original: unknown
let reject: Error | undefined
let noListing = false
beforeEach(() => {
  store = new Map(); updates = []; reject = undefined; noListing = false
  original = (globalThis as { chrome?: unknown }).chrome
  ;(globalThis as { chrome: unknown }).chrome = { declarativeNetRequest: {
    updateDynamicRules: async (u: Update) => {
      if (reject) throw reject
      updates.push(u)
      for (const id of u.removeRuleIds ?? []) store.delete(id)
      for (const r of u.addRules ?? []) { if (store.has(r.id)) throw new Error(`Rule with id ${r.id} does not have a unique ID.`); store.set(r.id, r) }
    },
    getDynamicRules: async () => { if (noListing) throw new Error("getDynamicRules is not a function"); return [...store.values()] },
  } }
})
afterEach(() => { (globalThis as { chrome?: unknown }).chrome = original })
const set = (header: string, value: string) => ({ operation: "set", header, value })
const scoped = (domain: unknown, ...rules: unknown[]) => handleHeaderActions({ type: "headers_modify_scoped", domain, rules }, 1)
const global = (...rules: unknown[]) => handleHeaderActions({ type: "headers_modify", rules }, 1)
const hostsOf = () => [...store.values()].map(r => `${(r.condition.requestDomains as string[] | undefined)?.[0] ?? "*"}:${r.action.requestHeaders[0].header}=${r.action.requestHeaders[0].value ?? "(removed)"}`).sort()

describe("CLI", () => {
  test("add, remove and clear without --domain send exactly what they always sent", () => {
    expect(parseNetworkCommand(["headers", "add", "X-Test", "1"])).toEqual({ type: "headers_modify", rules: [{ operation: "set", header: "X-Test", value: "1" }] })
    expect(parseNetworkCommand(["headers", "remove", "X-Test"])).toEqual({ type: "headers_modify", rules: [{ operation: "remove", header: "X-Test" }] })
    expect(parseNetworkCommand(["headers", "clear"])).toEqual({ type: "headers_modify", rules: [] })
    // Also when words are missing: the browser answered those before, and still does.
    expect(parseNetworkCommand(["headers", "add", "X-Test"])).toEqual({ type: "headers_modify", rules: [{ operation: "set", header: "X-Test", value: undefined }] })
    expect(parseNetworkCommand(["headers", "remove"])).toEqual({ type: "headers_modify", rules: [{ operation: "remove", header: undefined }] })
  })
  test("--domain makes a different action, so an older extension cannot mistake it for a rule on every site", () => {
    const n = normalizeArgsSplit(["headers", "add", "X-Test", "1", "--domain", "API.Example.com"])
    expect(parseNetworkCommand(n.argv)).toEqual({ type: "headers_modify_scoped", domain: "api.example.com", rules: [{ operation: "set", header: "X-Test", value: "1" }] })
    expect(parseNetworkCommand(["headers", "add", "--domain", "a.test", "X-Test", "1"])).toMatchObject({ type: "headers_modify_scoped", domain: "a.test", rules: [{ header: "X-Test", value: "1" }] })
    expect(parseNetworkCommand(["headers", "remove", "Cookie", "--domain", "127.0.0.1"])).toEqual({ type: "headers_modify_scoped", domain: "127.0.0.1", rules: [{ operation: "remove", header: "Cookie" }] })
  })
  test("a URL, a port, a path or nothing is not a host", () => {
    for (const bad of ["https://example.com", "example.com:8080", "example.com/x", "*", "", "-x.com", "a..test", ".a.test", "a.test.", "a.-b.test"]) {
      expect(() => parseNetworkCommand(["headers", "add", "X", "1", "--domain", bad])).toThrow("host name")
    }
    expect(() => parseNetworkCommand(["headers", "add", "X", "1", "--domain"])).toThrow("host name")
  })
  test("a scoped rule with words missing or left over is refused, not half-read", () => {
    for (const argv of [
      ["headers", "add", "X-Test", "--domain", "a.test"],
      ["headers", "add", "--domain", "a.test"],
      ["headers", "add", "X-Test", "1", "2", "--domain", "a.test"],
      ["headers", "remove", "--domain", "a.test"],
      ["headers", "remove", "X-Test", "extra", "--domain", "a.test"],
      // A flag is never the header's value or name.
      ["headers", "add", "X-Test", "--reload", "--domain", "a.test"],
      ["headers", "add", "X-Test", "--domain", "a.test", "--reload"],
      ["headers", "remove", "--reload", "--domain", "a.test"],
    ]) expect(() => parseNetworkCommand(argv)).toThrow("usage: interceptor headers")
  })
  test("clear takes no --domain: it would still clear every rule", () => {
    expect(() => parseNetworkCommand(["headers", "clear", "--domain", "a.test"])).toThrow("removes every header rule and takes no --domain")
  })
})

describe("extension: a rule for every site", () => {
  test("the same rule as before, at id 1, replacing id 1", async () => {
    expect(await global(set("X-Test", "1"))).toEqual({ success: true })
    expect(updates).toEqual([{ removeRuleIds: [1], addRules: [{
      id: 1, priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [{ header: "X-Test", operation: "set", value: "1" }] },
      condition: { urlFilter: "*", resourceTypes: ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "xmlhttprequest", "ping", "media", "websocket", "other"] },
    }] } as never])
  })
  test("clear removes the hundred header rule ids and adds nothing", async () => {
    expect(await global()).toEqual({ success: true, data: "all header rules cleared" })
    expect(updates[0].addRules).toBeUndefined()
    expect(updates[0].removeRuleIds).toEqual(Array.from({ length: 100 }, (_, i) => i + 1))
  })
})

describe("extension: a rule for one host", () => {
  test("that host only, and the answer says so", async () => {
    expect(await scoped("api.example.com", set("X-Test", "1"))).toEqual({ success: true, data: "header rule set for api.example.com and its subdomains" })
    const rule = [...store.values()][0]
    expect(rule.condition).toMatchObject({ requestDomains: ["api.example.com"] })
    expect(rule.condition).not.toHaveProperty("urlFilter")
    expect(rule.condition.resourceTypes as string[]).toContain("main_frame")
    expect(rule.priority).toBe(2)
    expect(rule.id).toBe(100)
  })
  test("host rules take ids 100 down to 51 and stop there: a rule for every site can never land on one", async () => {
    for (let i = 0; i < 50; i++) expect((await scoped(`h${i}.test`, set("X", String(i)))).success).toBe(true)
    expect([...store.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 51))
    const full = await scoped("one-more.test", set("X", "51"))
    expect(full.success).toBe(false)
    expect(full.error).toContain("50 header rules for single hosts are already set; nothing was changed")
    // Replacing one of them still works when all fifty are taken.
    expect((await scoped("h7.test", set("x", "again"))).success).toBe(true)
    // Fifty rules for every site fill ids 1 to 50 and touch none of them.
    expect((await global(...Array.from({ length: 50 }, (_, i) => set(`G-${i}`, "v")))).success).toBe(true)
    expect(store.size).toBe(100)
    expect(hostsOf().filter(h => !h.startsWith("*")).length).toBe(50)
  })
  test("an action with 51 or more rules for every site is refused while it would replace a host rule", async () => {
    await scoped("a.test", set("X-Scoped", "s"))
    const before = hostsOf()
    const r = await global(...Array.from({ length: 100 }, (_, i) => set(`G-${i}`, "v")))
    expect(r.success).toBe(false)
    expect(r.error).toContain("1 header rules for single hosts would be replaced; nothing was changed")
    expect(hostsOf()).toEqual(before)
    // When the browser cannot say which rules exist, such an action is refused too: it could not be checked.
    noListing = true
    const blind = await global(...Array.from({ length: 100 }, (_, i) => set(`G-${i}`, "v")))
    expect(blind.success).toBe(false)
    expect(blind.error).toContain("nothing was changed")
    expect(hostsOf()).toEqual(before)
    // Up to fifty rules need no check and work without a listing, as always.
    expect((await global(...Array.from({ length: 50 }, (_, i) => set(`G-${i}`, "v")))).success).toBe(true)
    noListing = false
    await global(); await scoped("a.test", set("X-Scoped", "s"))
    // Sixty rules stop at id 60 and reach no host rule (it sits at 100): as before.
    expect((await global(...Array.from({ length: 60 }, (_, i) => set(`G-${i}`, "v")))).success).toBe(true)
    expect(store.size).toBe(61)
  })
  test("a rule for a second host leaves the first one in place", async () => {
    await scoped("a.test", set("X-Test", "a"))
    await scoped("b.test", set("X-Test", "b"))
    expect(hostsOf()).toEqual(["a.test:X-Test=a", "b.test:X-Test=b"])
  })
  test("rules written at the same moment all end up set, for one host, two hosts and every site", async () => {
    const replies = await Promise.all([
      scoped("a.test", set("X-Test", "a")), scoped("b.test", set("X-Test", "b")),
      scoped("a.test", set("X-Two", "2")), global(set("X-All", "g")),
    ])
    expect(replies.map(r => [r.success, r.error])).toEqual([[true, undefined], [true, undefined], [true, undefined], [true, undefined]])
    expect(hostsOf()).toEqual(["*:X-All=g", "a.test:X-Test=a", "a.test:X-Two=2", "b.test:X-Test=b"])
  })
  test("a write that fails does not hold up the next one", async () => {
    reject = new Error("the browser said no")
    const failed = global(set("X-All", "g"))
    await expect(failed).rejects.toThrow("the browser said no")
    reject = undefined
    expect((await scoped("a.test", set("X-Test", "a"))).success).toBe(true)
  })
  test("a second header on the same host is added; the same header on the same host is replaced, whatever its case", async () => {
    await scoped("a.test", set("X-One", "1"))
    await scoped("a.test", set("X-Two", "2"))
    await scoped("a.test", set("x-one", "changed"))
    expect(hostsOf()).toEqual(["a.test:X-Two=2", "a.test:x-one=changed"])
    await scoped("a.test", { operation: "remove", header: "X-Two" })
    expect(hostsOf()).toEqual(["a.test:X-Two=(removed)", "a.test:x-one=changed"])
  })
  test("rules for every site and rules for one host do not replace each other", async () => {
    await global(set("X-Global", "g"))
    await scoped("a.test", set("X-Scoped", "s"))
    await global(set("X-Global", "g2"))
    expect(hostsOf()).toEqual(["*:X-Global=g2", "a.test:X-Scoped=s"])
    await global()
    expect(hostsOf()).toEqual([])
  })
  test("an empty scoped action changes nothing: it is not a clear", async () => {
    await global(set("X-Global", "g")); await scoped("a.test", set("X-Scoped", "s"))
    const before = hostsOf(), calls = updates.length
    for (const rules of [[], undefined, "x"]) {
      const r = await handleHeaderActions({ type: "headers_modify_scoped", domain: "a.test", rules }, 1)
      expect(r.success).toBe(false)
      expect(r.error).toContain("nothing was changed")
    }
    expect(hostsOf()).toEqual(before)
    expect(updates.length).toBe(calls)
  })
  test("no usable host, header name or value: refused, nothing set", async () => {
    for (const domain of [undefined, "", "https://x.com", "*", 5, "a..test", "a.test."]) expect((await scoped(domain, set("X", "1"))).success).toBe(false)
    expect((await scoped("a.test", { operation: "set", header: "X" })).error).toContain("needs a value")
    expect((await scoped("a.test", { operation: "set", header: " ", value: "1" })).error).toContain("needs a header name")
    expect((await scoped("a.test", { operation: "remove" })).error).toContain("needs a header name")
    expect(store.size).toBe(0)
  })
  test("a browser that cannot list or scope rules reports it and sets nothing", async () => {
    reject = new Error("requestDomains is not supported")
    const r = await scoped("x.com", set("X", "1"))
    expect(r.success).toBe(false)
    expect(r.error).toContain("no rule was set")
    reject = undefined; noListing = true
    expect((await scoped("x.com", set("X", "1"))).error).toContain("no rule was set")
    expect(store.size).toBe(0)
  })
  test("the scoped action is routed like the unscoped one", () => {
    expect(needsTab("headers_modify_scoped")).toBe(needsTab("headers_modify"))
    expect(TAB_FREE_ACTIONS.has("headers_modify_scoped")).toBe(TAB_FREE_ACTIONS.has("headers_modify"))
  })
})

describe("MCP", () => {
  test("a header rule is a change, never a read; reading captured headers still is", () => {
    for (const args of [["add", "X-Test", "1"], ["remove", "Cookie"], ["clear"], ["add", "X", "1", "--domain", "x.com"]]) {
      expect(classify("browser", "headers", args).tier).not.toBe("read")
    }
    expect(classify("browser", "net", ["headers"]).tier).toBe("read")
    expect(classify("browser", "net", ["log"]).tier).toBe("read")
  })
})
