import { describe, expect, test } from "bun:test"
import { buildIosAutomationAction, buildIosClickAction } from "../cli/commands/ios"
import { validateIosAutomation } from "../shared/ios-automation"
import { IosManager } from "../daemon/ios/manager"
import { RunnerChannel } from "../daemon/ios/channel"
import { formatWdaTree, IosRefRegistry, findInTree } from "../daemon/ios/tree"
import { classify, gate, parseAllow } from "../cli/mcp/tiers"

const target = { bundleId: "com.example.fixture", identifier: "covered", label: "Covered", type: 9 }

function harness(native = true) {
  const manager = new IosManager({ emit() {}, wsPort: 0 }) as any
  manager.canonicalContextId = () => "ios:test"
  const calls: unknown[] = []
  const channel = new RunnerChannel({ send() {} }) as any
  channel.rawOp = async (...args: unknown[]) => { calls.push(args); return { via: "native" } }
  channel.tap = async (...args: unknown[]) => { calls.push(["tap", ...args]) }
  channel.sendKeys = async (...args: unknown[]) => { calls.push(["keys", ...args]) }
  const registry = new IosRefRegistry()
  registry.register({ type: "Button", label: "Covered", enabled: true, frame: { x: 10, y: 20, width: 80, height: 40 }, target: native ? target : undefined })
  manager.contexts.set("ios:test", { channel, registry })
  return { manager, registry, channel, calls, run: (a: Record<string, unknown>) => manager.executeVerb("ios:test", a) }
}

describe("native iOS command contract", () => {
  test("find still reaches a target past the legacy tree count and output limit", async () => {
    const { channel, run } = harness()
    channel.source = async () => ({ type: "Application", children: [
      { type: "StaticText", label: "x".repeat(41000) }, { type: "Button", label: "General" },
    ] })
    const tree = await run({ type: "ios_tree" })
    expect(tree.data.count).toBe(2)
    expect(tree.data.tree).not.toContain("General")
    const found = await run({ type: "ios_find", label: "General" })
    expect(found.data[0].ref).toBe("e3")
  })

  test("device open adds HTTPS to bare hosts and preserves absolute deep links", () => {
    const open = (url: string) => buildIosAutomationAction(["ios", "device", "open", url]).value
    for (const host of ["example.com", "news.example.com:8443/a?q=1", "127.0.0.1:3000", "hackervalley.com", "bücher.de", "[::1]:8080", "example.com.", "[::ffff:192.0.2.1]"]) {
      expect(open(host)).toBe("https://" + host)
    }
    for (const url of ["http://example.com", "myapp://page", "mailto:test@example.com"]) expect(open(url)).toBe(url)
    for (const invalid of ["not a url", "example", "/foo.txt", "user@example.com", "bad..host", "bad.-host", "a.com:99999"]) {
      expect(() => open(invalid)).toThrow("https://example.com")
    }
  })
  test("units and negative coordinates survive CLI parsing", () => {
    expect(buildIosAutomationAction(["ios", "device", "location", "12.5", "-45.25", "--on", "ipad"])).toMatchObject({ op: "device", lat: 12.5, lon: -45.25 })
    expect(buildIosAutomationAction(["ios", "element", "e1", "rotate", "-1.57", "--velocity", "0.75"])).toMatchObject({ value: -1.57, velocity: 0.75 })
    expect(buildIosAutomationAction(["ios", "key", "a", "--modifiers", "command,shift"])).toMatchObject({ key: "a", modifiers: ["command", "shift"] })
  })
  test("malformed, out-of-range, incomplete, and excess arguments fail before dispatch", () => {
    for (const args of [
      ["device", "location", "NaN", "10"], ["device", "location", "91", "0"], ["device", "location", "0"],
      ["device", "open", "example..com"], ["device", "appearance", "purple"], ["device", "orientation", "sideways"],
      ["element", "e1", "slider", "1.01"], ["element", "e1", "pinch", "0"], ["element", "e1", "rotate", "Infinity"],
      ["element", "e1", "swipe", "north"], ["element", "e1", "swipe", "up", "--velocity", "-1"],
      ["key", "hello"], ["key", "a", "--modifiers", "admin"], ["key", "a", "--modifiers"],
      ["capabilities", "extra"], ["audit", "--typo", "x"], ["voiceover", "status", "enable"],
      ["authorization", "reset", "com.example.app", "invented"],
    ]) expect(() => buildIosAutomationAction(["ios", ...args]), args.join(" ")).toThrow()
  })
  test("the daemon also rejects untrusted payloads", async () => {
    const { run, calls } = harness()
    for (const action of [{ op: "invented" }, { op: "element", ref: "e1", action: "slider", value: NaN }, { op: "device", action: "location", lat: 0, lon: 181 }]) {
      expect((await run({ type: "ios_automation", ...action })).success).toBe(false)
    }
    expect(calls).toEqual([])
    expect(validateIosAutomation({ op: "device", action: "location", value: "clear" })).toBeUndefined()
  })
  test("explicit native element action uses only the registry target", async () => {
    const { run, calls } = harness()
    expect((await run({ type: "ios_automation", op: "element", action: "slider", ref: "e1", value: 0.42, target: { bundleId: "attacker" } })).success).toBe(true)
    expect(calls).toEqual([["element", { action: "slider", ref: "e1", value: 0.42, target }]])
    expect((await run({ type: "ios_automation", op: "element", action: "tap", ref: "e99" })).success).toBe(false)
    expect(calls).toHaveLength(1)
  })
})

describe("ref tap compatibility and uncertain outcomes", () => {
  test("copied refs still use native targets, malformed and stale refs are distinct", async () => {
    const { run, calls } = harness()
    expect(buildIosClickAction(["ios", "click", "[e12]"]).ref).toBe("e12")
    expect((await run({ type: "ios_click", ref: "[e1]" })).success).toBe(true)
    for (const ref of ["e1]", "[e1", "[[e1]]", '{"x":2}', "General", ["e1"]]) {
      expect((await run({ type: "ios_click", ref })).error).toMatch(/not a ref.*e12.*--x N --y N/)
    }
    expect((await run({ type: "ios_click", ref: "e20" })).error).toContain("stale")
    expect(calls).toEqual([["element", { action: "tap", target }]])
  })
  test("partial points never bypass native tap validation", async () => {
    const { run, calls } = harness()
    for (const ref of [undefined, "[e1]"]) for (const axis of ["x", "y"]) {
      expect(() => buildIosClickAction(["ios", "click", ...ref ? [ref] : [], "--" + axis, "0"])).toThrow(/--x.*--y/)
      expect((await run({ type: "ios_click", ref, [axis]: 0 })).error).toMatch(/--x.*--y/)
    }
    expect(calls).toEqual([])
    expect(classify("ios", "read", []).tier).toBe("read")
  })
  test("ref click and ref typing choose the current element, explicit coordinates stay literal", async () => {
    const { run, calls } = harness()
    expect(await run({ type: "ios_click", ref: "e1" })).toEqual({ success: true, data: { via: "native-element", ref: "e1" } })
    expect((await run({ type: "ios_type", ref: "e1", text: "hello" })).success).toBe(true)
    expect((await run({ type: "ios_click", ref: "e1", x: 1.5, y: 2.5 })).success).toBe(true)
    expect(calls).toEqual([["element", { action: "tap", target }], ["element", { action: "tap", target }], ["keys", "hello", undefined, target.bundleId], ["tap", 1.5, 2.5]])
  })
  test("a legacy tree still resolves to its frame center", async () => {
    const { run, calls } = harness(false)
    expect((await run({ type: "ios_click", ref: "e1" })).success).toBe(true)
    expect(calls).toEqual([["tap", 50, 40]])
  })
  test("ref typing rejects an explicit bundle mismatch before tapping and still checks a matching foreground app", async () => {
    const { run, calls } = harness()
    const action = { type: "ios_type", ref: "e1", text: "demo" }
    const conflict = await run({ ...action, bundleId: "com.example.other" })
    expect(conflict.success).toBe(false)
    expect(conflict.error).toContain("--bundle")
    expect(calls).toEqual([])
    expect((await run({ ...action, bundleId: target.bundleId })).success).toBe(true)
    expect(calls).toEqual([["element", { action: "tap", target }], ["keys", "demo", target.bundleId, target.bundleId]])
  })
  test("secret typing checks the ref bundle before approval and again before reading", async () => {
    const { manager, registry, calls } = harness()
    const action = { type: "ios_type", ref: "e1", secret: "fixture", bundleId: "com.example.other" }
    await expect(manager.bindTypeBundle("ios:test", action)).rejects.toThrow("--bundle")
    const beforeRead = await manager.bindTypeBundle("ios:test", { ...action, bundleId: target.bundleId })
    await beforeRead()
    registry.resolve("e1")!.target = { ...target, bundleId: "com.example.other" }
    await expect(beforeRead()).rejects.toThrow("--bundle")
    expect(calls).toEqual([])
  })
  test("only a definite unknown-op refusal permits the older-runner fallback", async () => {
    const { run, channel, calls } = harness()
    channel.rawOp = async () => { throw new Error("unknown op 'element'") }
    expect((await run({ type: "ios_click", ref: "e1" })).success).toBe(true)
    expect(calls).toEqual([["tap", 50, 40]])
    for (const error of ["timed out", "target is ambiguous", "target is not hittable", "runner disconnected"]) {
      calls.length = 0
      channel.rawOp = async () => { throw new Error(error) }
      expect((await run({ type: "ios_click", ref: "e1" })).success).toBe(false)
      expect(calls).toEqual([])
    }
  })
})

test("secure values never enter tree output, inspect registry, or find results", () => {
  const registry = new IosRefRegistry()
  const text = formatWdaTree({ type: "XCUIElementTypeSecureTextField", label: "Password", value: "do-not-leak", isSelected: true, hasFocus: true, placeholderValue: "Password", target }, registry)
  expect(text).toContain("(selected) (focused)")
  expect(JSON.stringify({ text, refs: registry.all(), matches: findInTree(registry, "do-not-leak") })).not.toContain("do-not-leak")
  expect(registry.resolve("e1")?.target).toEqual(target)
})

test("MCP permission reset fails closed, VoiceOver reads stay read-only", () => {
  expect(classify("ios", "authorization", ["reset", "com.example.app", "camera"]).tier).toBe("destructive")
  expect(classify("ios", "authorization", ["--on", "ipad", "reset"]).tier).toBe("destructive")
  expect(gate(classify("ios", "authorization", ["reset"]), parseAllow(undefined), true).allowed).toBe(false)
  for (const args of [[], ["status"], ["speech"]]) expect(classify("ios", "voiceover", args).tier).toBe("read")
  for (const args of [["enable"], ["next"], ["--on", "phone", "enable"]]) expect(classify("ios", "voiceover", args).tier).toBe("mutate")
})
