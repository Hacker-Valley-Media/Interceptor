// Stop, pause and resume reach the recording that was named and no other, whatever else is being recorded in the browser.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { otherSessionMessage, parseMonitorCommand } from "../cli/commands/monitor"
import { needsTab } from "../extension/src/background/no-tab-actions"

const g = globalThis as { chrome?: unknown }, before = g.chrome
const sent: Array<{ tab: number; type: string }> = []
let monitor: typeof import("../extension/src/background/capabilities/monitor")
let activated: (info: { tabId: number }) => void, removed: (tabId: number) => void

beforeAll(async () => {
  const none = { addListener() {} }
  g.chrome = {
    runtime: { onMessage: none, getManifest: () => ({ version: "0" }), id: "test" },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, session: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: none },
    webNavigation: { getFrame: async ({ tabId }: { tabId: number }) => ({ documentId: `d${tabId}`, url: `https://site.example/${tabId}` }) },
    tabs: {
      get: async (id: number) => ({ id, groupId: 1, url: `https://site.example/${id}` }),
      sendMessage: async (tab: number, m: { type: string }) => { sent.push({ tab, type: m.type }); return { success: true } },
      onActivated: { addListener: (f: typeof activated) => { activated = f } }, onCreated: none, onRemoved: { addListener: (f: typeof removed) => { removed = f } },
    },
  }
  // A copy of its own: another test file may have loaded the module before, and it registers its listeners only once.
  const own = "../extension/src/background/capabilities/monitor?stop-by-id"
  monitor = await import(own)
  monitor.registerMonitorListeners()
})
afterAll(() => { g.chrome = before })

const ask = (type: string, more: Record<string, unknown> = {}, tab?: number) => monitor.handleMonitorActions({ type, ...more }, tab as number)
const list = async () => ((await ask("monitor_status")).data as { sessions: Array<{ sessionId: string; tabId: number; paused: boolean }> }).sessions
const start = async (tab: number, group?: string): Promise<string> => ((await ask("monitor_start", { group }, tab)).data as { sessionId: string }).sessionId
const state = async (id: string) => { const s = (await list()).find(s => s.sessionId === id); return s ? s.paused ? "paused" : "going" : "ended" }

beforeEach(async () => { for (const s of await list()) await ask("monitor_stop", { sessionId: s.sessionId }); sent.length = 0 })

test("by id: that recording, also when another one was started first or is on the named tab", async () => {
  const first = await start(1), mine = await start(2)
  expect((await ask("monitor_pause", { sessionId: mine }, 1)).data).toEqual({ sessionId: mine, paused: true })
  expect([await state(first), await state(mine)]).toEqual(["going", "paused"])
  expect((await ask("monitor_resume", { sessionId: mine })).data).toEqual({ sessionId: mine, paused: false })
  expect([await state(first), await state(mine)]).toEqual(["going", "going"])
  sent.length = 0
  expect((await ask("monitor_stop", { sessionId: mine }, 1)).data).toMatchObject({ sessionId: mine, tabId: 2 })
  expect([await state(first), await state(mine)]).toEqual(["going", "ended"])
  expect(sent).toEqual([{ tab: 2, type: "monitor_disarm" }])
})

test("an id that is not going on is refused, also with a tab that another one records", async () => {
  const other = await start(1)
  for (const verb of ["stop", "pause", "resume"]) expect(await ask(`monitor_${verb}`, { sessionId: "gone" }, 1)).toEqual({ success: false, error: "recording gone is not going on" })
  expect((await ask("monitor_stop", { sessionId: "" }, 1)).success).toBe(false)
  expect(await state(other)).toBe("going")
})

test("by tab: the recording there, or an error", async () => {
  const other = await start(1), mine = await start(2)
  expect((await ask("monitor_stop", {}, 2)).data).toMatchObject({ sessionId: mine })
  for (const verb of ["stop", "pause", "resume"]) expect(await ask(`monitor_${verb}`, {}, 2)).toEqual({ success: false, error: "no active monitor session on tab 2" })
  expect(await state(other)).toBe("going")
  // The dispatcher finds a tab only for actions that need one, so a tab that arrives with these was named by the caller.
  for (const verb of ["stop", "pause", "resume"]) expect(needsTab(`monitor_${verb}`)).toBe(false)
})

test("neither: the only one of the caller's own group, or an error that lists them", async () => {
  expect((await ask("monitor_stop")).error).toBe("no active monitor session")
  const theirs = await start(1, "b")
  expect((await ask("monitor_stop", { group: "a" })).error).toBe(`no recording is going on in group 'a'; name the one you mean with 'interceptor monitor stop <id>': ${theirs} on tab 1 (group 'b')`)
  const mine = await start(2, "a")
  expect((await ask("monitor_pause", { group: "a" })).data).toEqual({ sessionId: mine, paused: true })
  const two = await ask("monitor_resume")
  expect(two.error).toStartWith("2 recordings are going on; name the one you mean with 'interceptor monitor resume <id>': ")
  expect(two.error).toContain(theirs); expect(two.error).toContain(mine)
  expect((await ask("monitor_stop", { group: "a" })).data).toMatchObject({ sessionId: mine })
  expect((await ask("monitor_stop")).data).toMatchObject({ sessionId: theirs })
})

test("a recording whose tab another one has moved onto ends without ending that one", async () => {
  const moves = await start(1), stays = await start(2)
  activated({ tabId: 2 })
  for (let i = 0; i < 50 && (await list()).find(s => s.sessionId === moves)?.tabId !== 2; i++) await Bun.sleep(5)
  await Bun.sleep(20); sent.length = 0
  expect((await ask("monitor_resume", { sessionId: stays })).success).toBe(true)
  expect((await ask("monitor_stop", { sessionId: stays })).data).toMatchObject({ sessionId: stays })
  expect(sent).toEqual([])
  expect((await ask("monitor_stop", {}, 2)).data).toMatchObject({ sessionId: moves })
  expect(sent).toEqual([{ tab: 2, type: "monitor_disarm" }])
  expect((await ask("monitor_start", {}, 2)).success).toBe(true)
})

test("the command passes the id on, and says when an older extension reached another recording", async () => {
  expect(await parseMonitorCommand(["monitor", "stop", "abc"])).toEqual({ type: "monitor_stop", sessionId: "abc" })
  expect(await parseMonitorCommand(["monitor", "pause", "abc"])).toEqual({ type: "monitor_pause", sessionId: "abc" })
  expect(await parseMonitorCommand(["monitor", "resume", "abc"])).toEqual({ type: "monitor_resume", sessionId: "abc" })
  expect(await parseMonitorCommand(["monitor", "stop", "--stop-sources"])).toEqual({ type: "monitor_stop" })
  const stop = { type: "monitor_stop", sessionId: "abc" }
  expect(otherSessionMessage(stop, { success: true, data: { sessionId: "xyz" } })).toContain("reached recording xyz, not abc")
  expect(otherSessionMessage(stop, { success: true, data: { sessionId: "abc" } })).toBeNull()
  expect(otherSessionMessage(stop, { success: false })).toBeNull()
  expect(otherSessionMessage({ type: "monitor_stop" }, { success: true, data: { sessionId: "xyz" } })).toBeNull()
})
