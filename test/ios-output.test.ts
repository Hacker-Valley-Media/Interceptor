import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

// Isolate the transport mock from other tests sharing Bun's module cache.
function ios(args: string[], data: unknown, jsonMode = false) {
  const transport = JSON.stringify(resolve("cli/transport.ts"))
  const cli = JSON.stringify(resolve("cli/commands/ios.ts"))
  const p = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test"
    const real = await import(${transport})
    mock.module(${transport}, () => ({ ...real, sendCommand: async action => {
      console.error(JSON.stringify(action))
      if (action.type === "ios_eval" && action.script === "document.title") return { result: { success: false, error: "ReferenceError. ios eval runs in the helper (Interceptor.*), outside the web page." } }
      if (action.type === "ios_tree") {
        const { formatWdaTree, IosRefRegistry } = await import(${JSON.stringify(resolve("daemon/ios/tree.ts"))})
        const registry = new IosRefRegistry()
        const tree = formatWdaTree(${JSON.stringify(data)}, registry, { filter: action.filter ?? (action.all ? "full" : "all") })
        return { result: { success: true, data: { tree, count: registry.all().length } } }
      }
      return { result: { success: true, data: ${JSON.stringify(data)} } }
    }}))
    const { runIosCommand } = await import(${cli})
    await runIosCommand(${JSON.stringify(["ios", ...args])}, { jsonMode: ${jsonMode} })
  `], { cwd: process.platform === "darwin" ? "/System" : process.cwd() })
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
}

test("raw --ws carries the CLI deadline through the iOS runner queue only for iOS", () => {
  const p = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test"
    import { RunnerChannel } from "./daemon/ios/channel"
    import { withIosCaller } from "./daemon/ios/deadline"
    mock.module("./cli/daemon-spawn", () => ({ ensureDaemon() {}, startDaemon() {} }))
    globalThis.WebSocket = class {
      constructor() { queueMicrotask(() => this.onopen()) }
      send(msg) {
        const { action } = JSON.parse(msg)
        if (action.type === "click") {
          console.log(JSON.stringify(action))
          this.onmessage({ data: "{}" })
          return
        }
        const runner = new RunnerChannel({ send(frame) {
          console.log(JSON.stringify({ action, ...JSON.parse(frame), now: Date.now() }))
        } })
        withIosCaller(action.deadlineMs, undefined, () => runner.status(), action.monotonicDeadlineMs)
      }
      close() { this.onclose() }
    }
    const { sendCommandWs } = await import("./cli/transport")
    await sendCommandWs({ type: "click" }, 1, "browser")
    process.argv = [process.execPath, "cli/index.ts", "raw", JSON.stringify({
      type: "ios_eval", script: "1", deadlineMs: 1e15, monotonicDeadlineMs: 1e15
    }), "--context", "ios:fixture", "--ws"]
    await import("./cli/index")
  `], { env: { ...process.env, INTERCEPTOR_TIMEOUT: "100" }, timeout: 4000 })
  expect(p.exitCode).toBe(1)
  const [browser, frame] = p.stdout.toString().trim().split("\n").map(line => JSON.parse(line))
  expect(browser.deadlineMs).toBeUndefined()
  expect(browser.monotonicDeadlineMs).toBeUndefined()
  expect(frame.action.deadlineMs - frame.now).toBeLessThanOrEqual(100)
  if (process.platform === "darwin") expect(frame.action.monotonicDeadlineMs).toBeLessThan(1e15)
  else expect(frame.action.monotonicDeadlineMs).toBeUndefined()
  expect(frame.budgetMs).toBeGreaterThan(0)
  expect(frame.expiresAfterRegistrationMs).toBeLessThan(250)
  expect(p.stderr.toString()).toMatch(/ios status.*outcome is unknown/)
})

test("tree preserves JSON, --all selects full, and read alone prints visible text", () => {
  const root = { type: "Application", children: [{ type: "Group" }, { type: "Button", label: "Save" }] }
  for (const filter of [undefined, "all", "interactive", "full", "visible", "--all"]) {
    const args = !filter ? [] : filter === "--all" ? ["--all"] : ["--filter", filter]
    const { code, out, err } = ios(["tree", ...args], root)
    expect(code, err).toBe(0)
    expect(JSON.parse(err).all).toBe(filter === "--all")
    expect(JSON.parse(err).filter).toBe(filter === "--all" ? undefined : filter)
    const data = JSON.parse(out)
    const full = filter === "--all" || filter === "full"
    expect(data.tree.includes("[e2] group")).toBe(full)
    const ref = full || filter === "visible" ? "e3" : filter === "interactive" ? "e1" : "e2"
    expect(data.tree).toContain(`[${ref}] button "Save"`)
    expect(data.count).toBe(full ? 3 : filter === "interactive" ? 1 : 2)
  }
  expect(JSON.parse(ios(["tree"], root, true).out)).toEqual(JSON.parse(ios(["tree"], root).out))
  const visible = JSON.parse(ios(["tree", "--filter", "visible"], root, true).out)
  expect(ios(["read"], root).out).toBe(visible.tree + "\ncount: 2\n")
  expect(JSON.parse(ios(["read"], root, true).out)).toEqual(visible)
})

test("apps matches 2.1.31 developer records byte for byte with and without --json", () => {
  const apps = [{ name: "App", bundleIdentifier: "com.example", version: "2", bundleVersion: "73", builtByDeveloper: true }]
  for (const json of [false, true]) {
    const { code, out, err } = ios(["apps"], apps, json)
    expect(code, err).toBe(0)
    expect(out).toBe(JSON.stringify(apps, null, json ? 0 : 2) + "\n")
    expect(JSON.parse(err).all).toBeFalsy()
  }
})

test("apps --all prints name and bundle ID per line or full records with --json", () => {
  const apps = [
    { name: "Settings", bundleIdentifier: "com.apple.Preferences", version: "1", builtByDeveloper: false },
    { name: "Chrome", bundleIdentifier: "com.google.chrome.ios", bundleVersion: "73" },
  ]
  for (const json of [false, true]) {
    const { code, out, err } = ios(["apps", "--all"], apps, json)
    expect(code, err).toBe(0)
    expect(JSON.parse(err)).toEqual({ type: "ios_apps", all: true })
    expect(out).toBe(json ? JSON.stringify(apps) + "\n" : "Settings\tcom.apple.Preferences\nChrome\tcom.google.chrome.ios\n")
  }
})

test("apps help distinguishes the developer list from bundle ID lookup", () => {
  for (const args of [["apps", "--help"], ["help"]]) {
    const { out } = ios(args, { devices: ["fixture"] })
    expect(out).toContain("built on this Mac")
    expect(out).toMatch(/apps\s+--all.*bundle ID/)
  }
})

test("screenshot honors --out with spaces from a read-only current directory", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "ios-screen-"))
  try {
    const path = resolve(dir, "test image.jpg")
    const data = { dataUrl: "data:image/jpeg;base64,YWJj", format: "jpeg" }
    const result = ios(["screenshot", "--out", path], data, true)
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out).filePath).toBe(path)
    expect(readFileSync(path, "utf8")).toBe("abc")
    expect(JSON.parse(result.err).format).toBeUndefined()
    const png = ios(["screenshot", "--out", resolve(dir, "screen.PNG")], { dataUrl: "data:image/png;base64,YWJj", format: "png" })
    expect(png.code).toBe(0)
    expect(JSON.parse(png.err).format).toBe("png")
    expect(ios(["screenshot", "--out"], data).code).toBe(1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a successful eval can intentionally log a handled exception", () => {
  const failure = ios(["eval", "document.title"], null)
  expect(failure.code).toBe(1)
  expect(failure.err).toMatch(/ReferenceError.*helper.*Interceptor\.\*.*web page/)
  const data = { result: null, logs: ["JS exception: handled"] }
  const result = ios(["eval", 'Interceptor.log("JS exception: handled"); null'], data, true)
  expect(result.code).toBe(0)
  expect(JSON.parse(result.out)).toEqual(data)
  expect(ios(["eval", "null"], { result: null, logs: [] }).code).toBe(0)
})

test("transport starts the iOS deadline with its timer after deferred startup", () => {
  const p = Bun.spawnSync([process.execPath, "-e", `
    import { deferDaemonStartup, sendCommand, pickTimeoutForAction } from "./cli/transport"
    let now = 100
    Date.now = () => now
    deferDaemonStartup(async () => { now += 1250 })
    Bun.connect = async ({ socket }) => {
      const fake = { write(frame) {
        const { action } = JSON.parse(frame.subarray(4).toString())
        console.log(JSON.stringify({ deadline: action.deadlineMs, expected: now + pickTimeoutForAction(action),
          monotonic: action.monotonicDeadlineMs, timeout: pickTimeoutForAction(action) }))
        return frame.length
      } }
      socket.open(fake)
      socket.error(fake, Error("fixture"))
    }
    await sendCommand({ type: "ios_click", ref: "e2" }).catch(() => {})
  `])
  expect(p.exitCode, p.stderr.toString()).toBe(0)
  const result = JSON.parse(p.stdout.toString())
  expect(result.deadline).toBe(result.expected)
  if (process.platform === "darwin") {
    const { dlopen, FFIType } = require("bun:ffi")
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { clock_gettime_nsec_np: { args: [FFIType.i32], returns: FFIType.u64 } })
    const remaining = result.monotonic - Number(symbols.clock_gettime_nsec_np(6)) / 1e6
    expect(remaining).toBeGreaterThan(0)
    expect(remaining).toBeLessThanOrEqual(result.timeout)
  }
})
