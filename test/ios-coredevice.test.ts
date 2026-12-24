import { expect, test } from "bun:test"
import { resolve } from "node:path"

// Mock the subprocess boundary in a separate module cache, never query a real phone.
function coreDevice(script: string) {
  const p = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test"
    let fixture, code = 0, simOutput = "plist"
    const commands = []
    mock.module(${JSON.stringify(resolve("daemon/subprocess.ts"))}, () => ({
      captureSubprocess: async (args, opts) => {
        commands.push({ args, timeout: opts.timeoutMs })
        if (args.includes("listapps")) return { code, stdout: simOutput, stderr: "" }
        if (args[0] === "/usr/bin/plutil") return { code, stdout: JSON.stringify(fixture), stderr: "" }
        await Bun.write(args[args.indexOf("--json-output") + 1], JSON.stringify({ result: fixture }))
        return { code, stdout: "", stderr: "" }
      }
    }))
    const tools = await import("./daemon/ios/tools")
    ${script}
  `])
  expect(p.exitCode, p.stderr.toString()).toBe(0)
  return JSON.parse(p.stdout.toString())
}

test("CoreDevice lock state is three-valued, requests 3000 ms and handles a timeout", () => {
  const { readings, commands } = coreDevice(`
    const readings = []
    for (const passcodeRequired of [true, false, undefined, "true"]) {
      fixture = { passcodeRequired, unlockedSinceBoot: true }
      readings.push(await tools.deviceLockState("fixture"))
    }
    code = 124
    fixture = { passcodeRequired: true }
    readings.push(await tools.deviceLockState("fixture"))
    console.log(JSON.stringify({ readings, commands }))
  `)
  expect(readings).toEqual([true, false, null, null, null])
  expect(commands[0].args).toContain("lockState")
  expect(commands[0].timeout).toBe(3000)
})

test("only apps --all includes system and store apps, neither list starts a helper", () => {
  const { result, defaults, commands } = coreDevice(`
    const { IosManager } = await import("./daemon/ios/manager")
    const manager = new IosManager({ emit() {}, wsPort: 0 })
    manager.resolveDescriptor = () => ({ kind: "device", udid: "FIXTURE" })
    manager.ensureRunner = () => { throw Error("unexpected helper launch") }
    fixture = { apps: [{ name: "App", bundleIdentifier: "com.example", builtByDeveloper: true }] }
    const defaults = await manager.executeVerb("ios:fixture", { type: "ios_apps" })
    fixture = { apps: [
      { name: "Settings", bundleIdentifier: "com.apple.Preferences", version: "1", bundleVersion: "7", builtByDeveloper: false },
      { name: "Messages", bundleIdentifier: "com.apple.MobileSMS" },
      { name: "Chrome", bundleIdentifier: "com.google.chrome.ios" }
    ] }
    const result = await manager.executeVerb("ios:fixture", { type: "ios_apps", all: true })
    await tools.listDeviceApps("FIXTURE")
    console.log(JSON.stringify({ result, defaults, commands }))
  `)
  expect(commands[0].args).not.toContain("--include-all-apps")
  expect(commands[1].args).toContain("--include-all-apps")
  expect(commands[2].args).not.toContain("--include-all-apps")
  expect(defaults.data).toEqual([{ name: "App", bundleIdentifier: "com.example", builtByDeveloper: true }])
  expect(result.data).toEqual([
    { name: "Settings", bundleIdentifier: "com.apple.Preferences", version: "1", bundleVersion: "7", builtByDeveloper: false },
    { name: "Messages", bundleIdentifier: "com.apple.MobileSMS" },
    { name: "Chrome", bundleIdentifier: "com.google.chrome.ios" },
  ])
})

test("ios apps keeps a known physical phone across a transient discovery gap", () => {
  const { results, commands, scans, missing } = coreDevice(`
    const state = await import("./daemon/ios/state")
    const udid = "FIXTURE-AA"
    mock.module("./daemon/ios/state", () => ({
      ...state, knownInstalledUdids: () => [udid], aliasForUdid: () => "work",
      resolveUdid: ref => ref === "work" ? udid : ref.replace(/^ios:/, "").toUpperCase(),
    }))
    let scans = 0
    mock.module("./daemon/ios/tools", () => ({
      ...tools, listSimulators: async () => [],
      listPhysicalDevices: async () => ++scans === 1 ? [{ udid }] : [],
    }))
    const { IosManager } = await import("./daemon/ios/manager")
    const manager = new IosManager({ emit() {}, wsPort: 0 })
    manager.ensureRunner = () => { throw Error("unexpected helper launch") }
    fixture = { apps: [{ name: "App", bundleIdentifier: "com.example", builtByDeveloper: true }] }
    const results = []
    for (const ref of ["", "work", "ios:fixture-aa"]) {
      results.push(await manager.executeVerb(ref, { type: "ios_apps", all: ref === "ios:fixture-aa" }))
    }
    const missing = await manager.executeVerb("unknown", { type: "ios_apps" })
    console.log(JSON.stringify({ results, commands, scans, missing }))
  `)
  expect(scans).toBe(5)
  expect(missing.success).toBe(false)
  expect(commands).toHaveLength(3)
  for (const command of commands) expect(command.args).toContain("FIXTURE-AA")
  for (const result of results) expect(result.data).toEqual([{ name: "App", bundleIdentifier: "com.example", builtByDeveloper: true }])
})

test("simulator preserves the app dictionary and converts it only for --all without waiting for rejoin", () => {
  const { result, defaults, commands } = coreDevice(`
    const { IosManager } = await import("./daemon/ios/manager")
    const manager = new IosManager({ emit() {}, wsPort: 0 })
    manager.contexts.set("ios:fixture", { descriptor: { kind: "simulator", udid: "FIXTURE" }, grace: { settled: new Promise(() => {}) } })
    fixture = { "com.apple.Preferences": { CFBundleDisplayName: "Settings" } }
    simOutput = JSON.stringify(fixture)
    const defaults = await manager.executeVerb("ios:fixture", { type: "ios_apps" })
    simOutput = "plist"
    const result = await manager.executeVerb("ios:fixture", { type: "ios_apps", all: true })
    console.log(JSON.stringify({ result, defaults, commands }))
  `)
  expect(commands[0].args).toContain("listapps")
  expect(defaults.data).toEqual({ "com.apple.Preferences": { CFBundleDisplayName: "Settings" } })
  expect(result.data).toEqual([{ name: "Settings", bundleIdentifier: "com.apple.Preferences", CFBundleDisplayName: "Settings" }])
})
