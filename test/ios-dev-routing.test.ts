import { describe, expect, spyOn, test } from "bun:test"
import { IOS_ACTION_TYPES, IOS_VERB_TYPES } from "../shared/ios-device"
import { IOS_WEB_ACTION_TYPES } from "../shared/ios-web"
import { IOS_SVC_ACTION_TYPES } from "../shared/ios-service"
import { IOS_DEV_ACTION_TYPES, IOS_DEV_STREAM_ACTION_TYPES } from "../shared/ios-dev"
import { IosDevServiceManager } from "../daemon/ios/dev-manager"
import { InstrumentsClient } from "../daemon/ios/instruments"
import { IosWebManager } from "../daemon/ios/web-manager"
import { IosManager } from "../daemon/ios/manager"
import { EXPIRED, remainingIosBudget } from "../daemon/ios/deadline"
import type { WebLaneDevice } from "../daemon/ios/device-services"
import { setAlias } from "../daemon/ios/state"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// Locks the routing contract: ios_dev_* is DISJOINT from the native lifecycle/verb,
// web, and service sets, so a dev action can only reach the runner via the broad
// `ios:` fallback — which daemon/index.ts tests AFTER the ios_dev check. Plus device
// resolution + stream lifecycle.

describe("ios_dev action set", () => {
  test("has the 10 normative action types", () => {
    expect(IOS_DEV_ACTION_TYPES.size).toBe(10)
    for (const t of ["ios_proc", "ios_top", "ios_spawn", "ios_kill", "ios_location", "ios_gpu", "ios_shot", "ios_backup", "ios_screen", "ios_axtree"]) {
      expect(IOS_DEV_ACTION_TYPES.has(t)).toBe(true)
    }
  })

  test("oslog + pcap are removed (temporarily disabled — not delivering on iOS 27)", () => {
    expect(IOS_DEV_ACTION_TYPES.has("ios_oslog")).toBe(false)
    expect(IOS_DEV_ACTION_TYPES.has("ios_pcap")).toBe(false)
  })

  test("is disjoint from native lifecycle, verb, web, and svc sets", () => {
    for (const t of IOS_DEV_ACTION_TYPES) {
      expect(IOS_ACTION_TYPES.has(t)).toBe(false)
      expect(IOS_VERB_TYPES.has(t)).toBe(false) // cannot hit executeVerb by type
      expect(IOS_WEB_ACTION_TYPES.has(t)).toBe(false)
      expect(IOS_SVC_ACTION_TYPES.has(t)).toBe(false)
    }
  })

  test("stream subset is contained and holds only streaming actions", () => {
    for (const t of IOS_DEV_STREAM_ACTION_TYPES) expect(IOS_DEV_ACTION_TYPES.has(t)).toBe(true)
    expect(IOS_DEV_STREAM_ACTION_TYPES.has("ios_top")).toBe(true)
    expect(IOS_DEV_STREAM_ACTION_TYPES.has("ios_gpu")).toBe(true)
    expect(IOS_DEV_STREAM_ACTION_TYPES.has("ios_proc")).toBe(false)
  })
})

const oneDevice = async (): Promise<WebLaneDevice[]> => [{ udid: "U1", contextId: "ios:u1", paired: true, transport: "USB" }]

describe("IosDevServiceManager", () => {
  test("nested screenshots keep the socket and both deadlines, including the Instruments fallback", async () => {
    const open = spyOn(InstrumentsClient, "open").mockRejectedValue(new Error("offline"))
    const runner = new IosManager({ emit() {}, wsPort: 0 })
    const budgets: (number | undefined)[] = []
    const socket = { readyState: 1 }
    const capture = (ctx: string) => runner.executeVerb(ctx, { type: "ios_screenshot" })
    const web = new IosWebManager({ discover: oneDevice, nativeLane: {
      isAvailable: () => true, screenshot: capture, tap: capture, type: capture, keys: capture, tree: capture,
    } })
    const dev = new IosDevServiceManager({ discover: oneDevice, runnerVerb: capture })
    const dispatch = spyOn(runner as any, "canonicalContextId").mockImplementation(async () => {
      budgets.push(remainingIosBudget())
      socket.readyState = 0
      return "ios:u1"
    })
    const launch = spyOn(runner as any, "ensureRunner").mockResolvedValue({ ok: false, error: "unexpected launch" })
    try {
      for (const [mgr, type] of [[web, "ios_web_screenshot"], [dev, "ios_shot"]] as const) {
        for (const bounds of [{deadlineMs: 0}, {monotonicDeadlineMs: 0}, {deadlineMs: Date.now() + 5000}]) {
          socket.readyState = 1
          const result = await mgr.handle({ type, ...bounds }, "ios:u1", socket)
          expect(result).toMatchObject({ success: false, error: EXPIRED })
        }
      }
      expect(budgets).toHaveLength(2)
      expect(launch).not.toHaveBeenCalled()
      for (const budget of budgets) {
        expect(budget).toBeGreaterThan(0)
        expect(budget).toBeLessThanOrEqual(5000)
      }
    } finally { launch.mockRestore(); dispatch.mockRestore(); open.mockRestore() }
  })

  for (const [name, action, selector] of [
    ["spawn", { type: "ios_spawn", bundle: "com.example.app" }, "launchSuspendedProcess"],
    ["kill", { type: "ios_kill", pid: 4242 }, "killPid:"],
    ["location set", { type: "ios_location", op: "set", lat: 1.5, lon: 2.5 }, "simulateLocation"],
    ["location clear", { type: "ios_location", op: "clear" }, "stopLocationSimulation"],
  ] as const) test(`${name} is sent only while its caller still waits`, async () => {
    const sent: string[] = []
    let slow = "", caller = { readyState: 1 }
    // The caller can run out of time, or leave, while the service or its channel opens.
    const opening = async (step: string) => { if (slow === step) { await Bun.sleep(30); caller.readyState = 3 } else if (slow === step + " late") await Bun.sleep(60) }
    const open = spyOn(InstrumentsClient, "open").mockImplementation(async (udid) => {
      await opening("service")
      return Object.assign(Object.create(InstrumentsClient.prototype), { udid, dtx: {
        async requestChannelIdentifier() { await opening("channel"); return 1 },
        async channelCall(_code: number, what: string) { sent.push(what); return null },
        close() {},
      } })
    })
    const mgr = new IosDevServiceManager({ discover: oneDevice })
    const run = (step: string, bounds: object) => {
      slow = step
      caller = { readyState: 1 }
      return mgr.handle({ ...action, ...bounds }, "ios:u1", caller)
    }
    try {
      for (const step of ["service", "channel"]) {
        expect(await run(step, {})).toMatchObject({ success: false, error: EXPIRED })
        expect(await run(step + " late", { deadlineMs: Date.now() + 40 })).toMatchObject({ success: false, error: EXPIRED })
      }
      expect(sent).toEqual([])
      expect((await run("", { deadlineMs: Date.now() + 60_000 })).success).toBe(true)
      expect(sent).toEqual([expect.stringContaining(selector)])
    } finally { open.mockRestore() }
  })

  test("no paired device → device_not_found", async () => {
    const mgr = new IosDevServiceManager({ discover: async () => [] })
    const r = await mgr.handle({ type: "ios_proc" })
    expect(r.success).toBe(false)
    expect((r.data as any).code).toBe("device_not_found")
  })

  test("multiple devices → device_not_found with candidates", async () => {
    const mgr = new IosDevServiceManager({ discover: async () => [
      { udid: "U1", contextId: "ios:u1", paired: true, transport: "USB" },
      { udid: "U2", contextId: "ios:u2", paired: true, transport: "USB" },
    ] })
    const r = await mgr.handle({ type: "ios_proc" })
    expect((r.data as any).code).toBe("device_not_found")
    expect((r.data as any).candidates).toHaveLength(2)
  })

  test("top read with no active stream → stream_not_found (no tunnel opened)", async () => {
    const mgr = new IosDevServiceManager({ discover: oneDevice })
    const r = await mgr.handle({ type: "ios_top", operation: "read" }, "ios:u1")
    expect(r.success).toBe(false)
    expect((r.data as any).code).toBe("stream_not_found")
  })

  test("screen read with no active stream → stream_not_found (no device touch)", async () => {
    const mgr = new IosDevServiceManager({ discover: oneDevice })
    const r = await mgr.handle({ type: "ios_screen", operation: "read" }, "ios:u1")
    expect(r.success).toBe(false)
    expect((r.data as any).code).toBe("stream_not_found")
  })

  test("spawn without a bundle → bad_request (never touches the device)", async () => {
    const mgr = new IosDevServiceManager({ discover: oneDevice })
    const r = await mgr.handle({ type: "ios_spawn" }, "ios:u1")
    expect((r.data as any).code).toBe("bad_request")
  })

  test("location rejects blank coordinates before opening Instruments", async () => {
    const mgr = new IosDevServiceManager({ discover: oneDevice })
    const open = spyOn(InstrumentsClient, "open").mockRejectedValue(new Error("unexpected Instruments connection"))
    try {
      for (const [lat, lon] of [[" ", "1"], ["1", "\t"], [0, Infinity], [NaN, 0]]) {
        const result = await mgr.handle({ type: "ios_location", op: "set", lat, lon }, "ios:u1")
        expect(result.data).toMatchObject({ code: "bad_request" })
      }
      expect(open).not.toHaveBeenCalled()
    } finally { open.mockRestore() }
  })

  test("friendly aliases resolve through the same device path as UDIDs", async () => {
    const root = mkdtempSync(join(tmpdir(), "ios-alias-"))
    const prior = process.env.INTERCEPTOR_IOS_STATE_PATH
    process.env.INTERCEPTOR_IOS_STATE_PATH = join(root, "state.json")
    try {
      setAlias("phone", "U1")
      const mgr = new IosDevServiceManager({ discover: oneDevice })
      expect(await (mgr as any).resolveUdid({}, "phone")).toEqual({ udid: "U1", contextId: "ios:u1" })
    } finally {
      if (prior) process.env.INTERCEPTOR_IOS_STATE_PATH = prior
      else delete process.env.INTERCEPTOR_IOS_STATE_PATH
      rmSync(root, { recursive: true, force: true })
    }
  })
})
