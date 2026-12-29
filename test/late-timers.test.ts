// How long `act` waits for the timers of a hidden tab: as long as the page takes, and never past 1.2 seconds.
import { afterAll, expect, test } from "bun:test"

const before = (globalThis as any).chrome, event = { addListener() {}, removeListener() {} }
let answer: (reply: unknown) => void = () => {}
;(globalThis as any).chrome = new Proxy({
  runtime: { id: "test", getManifest: () => ({ version: "0" }), onMessage: event, onConnect: event },
  tabs: { get: async () => ({ id: 7 }), sendMessage: (_tab: number, message: any, _to: any, reply?: (r: unknown) => void) => { asked.push(`${message.action.type} ${_to?.frameId}`); answer = r => (reply ?? (_to as (r: unknown) => void))(r) }, onUpdated: event, onRemoved: event, onActivated: event, onCreated: event, onReplaced: event },
}, { get: (it: any, key) => it[key] ?? new Proxy({}, { get: () => event }) })
const asked: string[] = []
const { routeAction } = await import("../extension/src/background/router")
afterAll(() => { (globalThis as any).chrome = before })

test("the page's answer ends the wait, and a page that gives none is not waited for longer than 1.2 seconds", async () => {
  const start = performance.now(), quick = routeAction({ type: "late_timers" }, 7)
  await Bun.sleep(50)
  answer({ success: true })
  expect(await quick).toMatchObject({ success: true })
  expect(performance.now() - start).toBeLessThan(700)
  const again = performance.now()
  expect(await routeAction({ type: "late_timers" }, 7)).toEqual({ success: true })
  expect(performance.now() - again).toBeGreaterThan(1_100)
  expect(performance.now() - again).toBeLessThan(2_500)
  expect(asked).toEqual(["late_timers 0", "late_timers 0"])
})

test("the frame that act read is the one whose timers are waited for", async () => {
  asked.length = 0
  const inFrame = routeAction({ type: "late_timers", frameId: 9 }, 7)
  await Bun.sleep(20)
  answer({ success: true })
  await inFrame
  expect(asked).toEqual(["late_timers 9"])
})
