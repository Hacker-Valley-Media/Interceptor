// This child owns its home, staging, state and fake Xcode processes.
import { mock } from "bun:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import { join } from "node:path"

const [root, scenario] = process.argv.slice(2)
const realOs = { ...os }
mock.module("node:os", () => ({ ...realOs, homedir: () => root }))
const sim = "11111111-1111-4111-8111-111111111111"
const override = join(root, "override")
const deviceStage = join(root, ".interceptor/ios/runner")
function products(dir: string, sdk: string) {
  const app = join(dir, "Debug-" + sdk, "Fixture-Runner.app")
  mkdirSync(app, { recursive: true })
  writeFileSync(join(app, "Info.plist"), "fixture")
  writeFileSync(join(dir, `Fixture_${sdk}1.0-arm64.xctestrun`), sdk)
  return app
}
function fingerprint(dir: string): string {
  const hash = createHash("sha256")
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
    const path = join(dir, ent.name)
    hash.update(ent.name).update(ent.isDirectory() ? fingerprint(path) : readFileSync(path))
  }
  return hash.digest("hex")
}
const app = products(deviceStage, "iphoneos")
for (const name of [".source-sha256", ".setup-built", "InterceptorRunner-interceptor.xctestrun"]) writeFileSync(join(deviceStage,name), name)
products(override,"iphoneos")
if (scenario === "setup" || scenario === "mixed" || scenario === "wrong-platform") {
  products(override, "iphonesimulator")
  writeFileSync(join(override, "Fixture_iphonesimulator1.0-arm64.xctestrun"), "override simulator")
}
const original = fingerprint(deviceStage)
const commands: string[][] = []
const runner = "com.interceptor.InterceptorRunner.xctrunner"
const sync = (args: string[]) => {
  commands.push(args)
  let stdout = "", stderr = ""
  if (args.includes("build-for-testing")) {
    const dir = args[args.indexOf("-derivedDataPath") + 1]
    products(join(dir, "Build/Products"), "iphonesimulator")
  } else if (args.includes("-extract")) {
    stdout = args.includes("CFBundleIdentifier") ? runner : scenario === "wrong-platform" ? "iPhoneOS" : "iPhoneSimulator"
  } else if (args.includes("-dvvv")) {
    stderr = "Identifier=fixture\nTeamIdentifier=not set\n"
  }
  return { success: true, exitCode: 0, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) }
}
const proc = (args: string[]) => {
  const r = sync(args)
  return { exited: Promise.resolve(0), exitCode: 0, stdout: new Response(r.stdout).body, stderr: new Response(r.stderr).body, kill() {} }
}
Bun.spawnSync = sync as typeof Bun.spawnSync
Bun.spawn = proc as unknown as typeof Bun.spawn
const tools = await import("../../daemon/ios/tools")
if (scenario === "adhoc") {
  assert.throws(() => tools.inspectRunnerIdentity(app, { expectedTeamId:"FIXTURE" }), /runner signing team is missing/)
  process.exit(0)
}

let prepared = "", launched: string[] = []
let installerCalls = 0
const deviceResult = { dir: deviceStage, appPath: app, xctestrunPath: "", bundleId: "com.example.fixture", teamId: "FIXTURE", kind: "paid" as const, expiresAt: Date.now()+86400000 }
let deviceBuildArgs: unknown[]
const realTools = { ...tools }
mock.module("../../daemon/ios/tools", () => ({
  ...realTools,
  listSimulators: async () => scenario === "device" ? [] : [{ udid: sim, name: "fixture", state: "Booted" }],
  listPhysicalDevices: async () => {
    assert.equal(scenario, "device", "unexpected physical-device discovery")
    return [{ udid: sim, name: "fixture", paired: true, developerMode: true }]
  },
  ...(scenario === "device" ? { buildRunnerWithXcode: async (...args: unknown[]) => { deviceBuildArgs = args; return deviceResult } } : {}),
  installRunnerApp: async () => { installerCalls++; return { ok:true, bundleId: deviceResult.bundleId } },
  prepareXctestrunWithEnv: (p: string, _env: unknown, id: string) => {
    assert.equal(id,runner)
    prepared = p
    return p
  },
  spawnLongLived: (_cmd: string, args: string[]) => {
    launched = args
    return { exited: new Promise(() => {}), kill() {} }
  },
}))
const { IosManager } = await import("../../daemon/ios/manager")
const state = await import("../../daemon/ios/state")
const manager = new IosManager({ emit() {}, wsPort:0 }) as any
const kind = scenario === "device" ? "device" : "simulator"
const descriptor = { kind, udid: sim, contextId: "ios:" + sim, name: "fixture" }
manager.resolveDialBack = async () => ({url:"ws://127.0.0.1:1",host:"127.0.0.1",via:"loopback"})
manager.dialBackUnreachable = async () => undefined
manager.awaitRunner = async () => ({})
manager.runnerLaunchEnv = () => ({})
state.setAppleAccount({ teamId:"OLD", kind:"paid" })
const beforeAccount = state.getAppleAccount()

if (scenario === "device") {
  manager.ensureRunner = async () => ({ok:true})
  const result = await manager.handle({ type: "ios_setup", device: sim, team: "FIXTURE", project: root })
  assert.equal(result.success,true,result.error)
  assert.equal(installerCalls,1)
  assert.deepEqual(deviceBuildArgs!,[sim,{teamId:"FIXTURE",projectPath:root}])
  assert.equal(state.getInstalled(sim)?.bundleId,deviceResult.bundleId)
  assert.equal(state.getAppleAccount()?.teamId,"FIXTURE")
  assert.equal(fingerprint(deviceStage),original)
} else if (scenario === "missing" || scenario === "wrong-platform") {
  const start=Date.now()
  const result = await manager.launchRunner(descriptor,[])
  assert.equal(result.ok,false)
  assert.match(result.error, scenario === "missing" ? new RegExp("interceptor ios setup " + sim) : /invalid platform/)
  assert.equal(fingerprint(deviceStage), original)
  assert.ok(Date.now()-start<2000)
  assert.equal(launched.length,0)
} else {
  if (scenario === "setup") {
    const result = await manager.handle({ type: "ios_setup", device: sim, project: root })
    assert.equal(result.success,true,result.error)
    assert.match(result.data.note,/ready/)
    assert.ok(!state.installsExpiringBy(Number.MAX_SAFE_INTEGER).includes(sim))
    const argv = commands.find(cmd=>cmd.includes("build-for-testing"))!
    assert.ok(argv.includes("platform=iOS Simulator,id="+sim))
    assert.ok(!argv.some(a=>a.includes("DEVELOPMENT_TEAM") || a.includes("ProvisioningUpdates")))
    assert.ok(!commands.some(a=>a.includes("devicectl") || a[0]?.endsWith("/defaults")))
  } else {
    const result = await manager.launchRunner(descriptor,[])
    assert.equal(result.ok,true,result.error)
  }
  assert.equal(installerCalls,0)
  assert.equal(state.getInstalled(sim),undefined)
  assert.deepEqual(state.getAppleAccount(),beforeAccount)
  assert.equal(fingerprint(deviceStage),original)
  assert.ok(existsSync(prepared))
  assert.equal(readFileSync(prepared, "utf8"), scenario === "setup" ? "iphonesimulator" : "override simulator")
  assert.ok(launched.includes("platform=iOS Simulator,id="+sim))
  if (scenario === "setup") {
    const setupDescriptor = prepared
    const later = await manager.launchRunner(descriptor, [])
    assert.equal(later.ok, true, later.error)
    assert.equal(readFileSync(prepared, "utf8"), "override simulator")
    assert.equal(readFileSync(setupDescriptor, "utf8"), "iphonesimulator")
    // Setup can arrive while an earlier drive command is still launching the override.
    manager.contexts.clear()
    const pending = Promise.withResolvers<{ ok: boolean }>()
    manager.ensuring.set(descriptor.contextId, pending.promise.finally(() => manager.ensuring.delete(descriptor.contextId)))
    const retry = manager.ensureRunner(sim, setupDescriptor)
    pending.resolve({ ok: false })
    assert.equal((await retry).ok, true)
    assert.equal(prepared, setupDescriptor)
  }
}
