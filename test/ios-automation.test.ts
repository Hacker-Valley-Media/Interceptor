import { describe, expect, test } from "bun:test"
import { buildIosAutomationAction, buildIosClickAction } from "../cli/commands/ios"
import { validateIosAutomation } from "../shared/ios-automation"
import { IosManager } from "../daemon/ios/manager"
import { RunnerChannel } from "../daemon/ios/channel"
import { formatWdaTree, IosRefRegistry, findInTree } from "../daemon/ios/tree"
import { classify, gate, parseAllow } from "../cli/mcp/tiers"
import { resolveSecret, saveMeta } from "../daemon/secrets"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const target = { bundleId: "com.example.fixture", identifier: "covered", label: "Covered", type: 9 }

const CURRENT = { success: false, error: "expired before it ran; nothing was done" }
const OLD = { success: true, data: { alive: true } }

/** `helper` is the phone's answer to a ping that has already expired. */
function harness(native = true, helper: { success: boolean; error?: string } = CURRENT) {
  const manager = new IosManager({ emit() {}, wsPort: 0 }) as any
  manager.canonicalContextId = () => "ios:test"
  const calls: unknown[] = []
  const pings: unknown[] = []
  const channel = new RunnerChannel({ send(frame) {
    const { id, op, budgetMs } = JSON.parse(frame)
    pings.push({ op, budgetMs })
    queueMicrotask(() => channel.handleResponse(id, helper))
  } }) as any
  channel.rawOp = async (...args: unknown[]) => { calls.push(args); return { via: "native" } }
  channel.tap = async (...args: unknown[]) => { calls.push(["tap", ...args]) }
  channel.sendKeys = async (...args: unknown[]) => { calls.push(["keys", ...args]) }
  const registry = new IosRefRegistry()
  registry.register({ type: "Button", label: "Covered", enabled: true, frame: { x: 10, y: 20, width: 80, height: 40 }, target: native ? target : undefined })
  manager.contexts.set("ios:test", { channel, registry })
  return { manager, registry, channel, calls, pings, run: (a: Record<string, unknown>) => manager.executeVerb("ios:test", a) }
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
  test("an older helper is refused before the tap on every ref, and typing with no ref is unchanged", async () => {
    // A tree from a helper up to 2.1.8 names no app on its refs.
    for (const native of [true, false]) {
      const { manager, run, calls, pings } = harness(native, OLD)
      for (let i = 0; i < 2; i++) {
        const refused = await run({ type: "ios_type", ref: "e1", text: "hello" })
        expect(refused.success).toBe(false)
        expect(refused.error).toContain("interceptor ios setup")
      }
      for (const bundleId of [undefined, target.bundleId]) {
        await expect(manager.bindTypeBundle("ios:test", { type: "ios_type", ref: "e1", secret: "fixture", bundleId })).rejects.toThrow("interceptor ios setup")
      }
      expect(calls).toEqual([])
      expect(pings).toEqual([{ op: "ping", budgetMs: 0 }])
      expect((await run({ type: "ios_type", x: 1, y: 2, text: "point" })).success).toBe(true)
      expect((await run({ type: "ios_type", text: "focused" })).success).toBe(true)
      expect((await run({ type: "ios_keys", text: "keys" })).success).toBe(true)
      expect(calls).toEqual([["tap", 1, 2], ["keys", "point", undefined, undefined], ["keys", "focused", undefined, undefined], ["keys", "keys", undefined]])
      expect(pings).toHaveLength(1)
    }
  })
  test("a current helper still types into a ref that names no app", async () => {
    const { run, calls } = harness(false)
    expect((await run({ type: "ios_type", ref: "e1", text: "hello" })).success).toBe(true)
    expect(calls).toEqual([["tap", 50, 40], ["keys", "hello", undefined, undefined]])
  })
  test("a tree read that finishes during the helper check cannot redirect the text", async () => {
    const { run, registry, channel, calls } = harness()
    channel.checksTargets = async () => {
      registry.clear()
      registry.register({ type: "Button", label: "Other", enabled: true, frame: { x: 0, y: 0, width: 1, height: 1 }, target })
      return true
    }
    expect((await run({ type: "ios_type", ref: "e1", text: "hello" })).error).toContain("stale")
    expect(calls).toEqual([])
  })
  test("secret typing waits for a phone that is dialing back, and gives up with its caller", async () => {
    const { manager, calls } = harness()
    const ctx = manager.contexts.get("ios:test")
    const action = { type: "ios_type", ref: "e1", secret: "fixture" }
    let settle!: () => void
    const dialBack = () => { ctx.grace = { settled: new Promise<void>((resolve) => { settle = resolve }) } }
    dialBack()
    let bound = false
    const waiting = manager.bindTypeBundle("ios:test", action).then(() => { bound = true })
    await Bun.sleep(5)
    expect(bound).toBe(false)
    ctx.grace = undefined
    settle()
    await waiting
    dialBack()
    const caller = { readyState: 1 }
    const gone = manager.bindTypeBundle("ios:test", action, caller)
    await Bun.sleep(0)
    caller.readyState = 3
    settle()
    await expect(gone).rejects.toThrow("nothing was sent")
    dialBack()
    const lapsed = manager.bindTypeBundle("ios:test", action)
    await Bun.sleep(0)
    manager.contexts.delete("ios:test")
    settle()
    await expect(lapsed).rejects.toThrow("Run ios tree again")
    expect(calls).toEqual([])
  })
  test("a caller lost while the helper check is out never reaches the vault", async () => {
    const root = mkdtempSync(join(tmpdir(), "ios-caller-")), metaPath = join(root, "secrets.json")
    saveMeta({ version: 1, secrets: { fixture: { createdAt: 1, gate: "touchid", reuseSeconds: 0, targets: ["ios"], releases: 0 } } }, metaPath)
    try {
      // The check runs before the approval and again before the read. The caller leaves, or runs out of time, during one of them.
      for (const [during, how, expected] of [[0, "", 1], [1, "left", 0], [2, "left", 0], [1, "late", 0], [2, "late", 0]] as const) {
        const { manager, channel } = harness()
        const caller = { readyState: 1 }
        let checks = 0, reads = 0
        channel.checksTargets = async () => {
          if (++checks === during && how === "left") caller.readyState = 3
          else if (checks === during) await Bun.sleep(60)
          return true
        }
        const action = { type: "ios_type", ref: "e1", secret: "fixture", deadlineMs: Date.now() + (how === "late" ? 40 : 60_000) }
        const read = manager.bindTypeBundle("ios:test", action, caller).then((beforeRead: () => Promise<void>) =>
          resolveSecret({ async get() { reads++; return "synthetic" } } as any, "fixture", { kind: "ios" }, { beforeRead, metaPath, gate: async () => ({ ok: true }) }))
        if (expected) await read
        else await expect(read).rejects.toThrow("nothing was sent")
        expect([during, how, reads]).toEqual([during, how, expected])
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  test("a secret goes to the element its ref named at the first check, or nowhere", async () => {
    const root = mkdtempSync(join(tmpdir(), "ios-bound-")), metaPath = join(root, "secrets.json")
    saveMeta({ version: 1, secrets: { fixture: { createdAt: 1, gate: "touchid", reuseSeconds: 0, targets: ["ios"], releases: 0 } } }, metaPath)
    const field = { type: "Button", label: "Covered", enabled: true, frame: { x: 10, y: 20, width: 80, height: 40 }, target }
    const tap = ["element", { action: "tap", target }]
    try {
      // Another tree read finishes at one step on the way from the first check to the keys.
      for (const [step, reads, tapped] of [["approval", 0, []], ["vault read", 1, []], ["delivery", 1, []], ["tap", 1, [tap]]] as const) {
        for (const [screen, other] of Object.entries({
          "the same field, now with text and focus": { ...field, value: "x", focused: true, target: { ...target } },
          "another app": { ...field, target: { ...target, bundleId: "com.example.second" } },
          "another field in the same app": { ...field, target: { ...target, identifier: "search" } },
          "the next unnamed row": { ...field, frame: { ...field.frame, y: 60 } },
          "an unnamed field in the same place, told apart by its placeholder": { ...field, placeholder: "Message" },
          "nothing": undefined,
        })) {
          const { manager, registry, channel, calls, run } = harness()
          const reread = (at: string) => { if (at === step) { registry.clear(); if (other) registry.register(other) } }
          const action: Record<string, unknown> = { type: "ios_type", ref: "e1", secret: "fixture" }
          let vaultReads = 0
          // The same steps as the daemon: bind, approve, read, then hand the value to the typing verb.
          const deliver = async () => {
            const beforeRead = await manager.bindTypeBundle("ios:test", action)
            const { value } = await resolveSecret({ async get() { vaultReads++; reread("vault read"); return "synthetic" } } as any, "fixture", { kind: "ios" },
              { beforeRead, metaPath, gate: async () => { reread("approval"); return { ok: true } } })
            const rawOp = channel.rawOp
            channel.rawOp = async (...args: unknown[]) => { const reply = await rawOp(...args); reread("tap"); return reply }
            manager.canonicalContextId = async () => { reread("delivery"); return "ios:test" }
            return run({ ...action, text: value })
          }
          const result = await deliver().catch((error: Error) => ({ success: false, error: error.message }))
          const at = step + ": " + screen
          if (screen.startsWith("the same")) {
            expect([at, result.success, vaultReads]).toEqual([at, true, 1])
            expect(calls, at).toEqual([tap, ["keys", "synthetic", undefined, target.bundleId]])
          } else {
            expect([at, result.success, vaultReads]).toEqual([at, false, reads])
            expect(result.error, at).toContain("ios tree")
            expect(calls, at).toEqual([...tapped])
          }
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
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
