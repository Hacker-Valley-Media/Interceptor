/** test/secret-tab.test.ts — which tab the extension lets a vault value into. */

import { afterAll, beforeAll, expect, test } from "bun:test"

const saved = globalThis.chrome
const MINE = 1, PERSONS = 2, THEIRS = 3, THEIR_POPUP = 4
const tabs = [{ id: MINE, windowId: 10, groupId: 70 }, { id: PERSONS, windowId: 10, groupId: -1 }, { id: THEIRS, windowId: 10, groupId: 71 }, { id: THEIR_POPUP, windowId: 20, groupId: -1 }].map(t => ({ ...t, url: "https://site.example/", status: "complete" }))
const groups = [{ id: 70, title: "interceptor-agent" }, { id: 71, title: "interceptor-other" }]
const store: Record<string, unknown> = {}
const area = { get: async (k: string | string[]) => Object.fromEntries([k].flat().map(n => [n, store[n]])), set: async (v: object) => { Object.assign(store, v) }, remove: async () => {} }
/** What reached a page, as [tab, action]. */
const reached: [number, string][] = [], answers: Record<string, any>[] = []
let dispatch: typeof import("../extension/src/background/message-dispatch"), transport: typeof import("../extension/src/background/transport")

beforeAll(async () => {
  globalThis.chrome = {
    runtime: { id: "test", getManifest: () => ({ version: "0" }) },
    tabs: { get: async (id: number) => { const t = tabs.find(t => t.id === id); if (!t) throw new Error("no tab"); return t }, query: async (q: { groupId?: number }) => tabs.filter(t => q.groupId === undefined ? t.id === PERSONS : t.groupId === q.groupId), sendMessage: (id: number, m: { action: { type: string } }, _: unknown, done: (r: unknown) => void) => { reached.push([id, m.action.type]); done({ success: true, data: { url: "https://site.example/" } }) } },
    windows: { get: async (id: number) => ({ type: id >= 20 ? "popup" : "normal" }) },
    tabGroups: { get: async (id: number) => { const g = groups.find(g => g.id === id); if (!g) throw new Error("no group"); return g }, query: async () => groups },
    storage: { session: area, local: area },
  } as unknown as typeof chrome
  dispatch = await import("../extension/src/background/message-dispatch")
  transport = await import("../extension/src/background/transport")
  const { adoptPopup, namedGroups } = await import("../extension/src/background/tab-group")
  class Socket {
    static CONNECTING = 0; static OPEN = 1; static last: Socket
    readyState = 1; onopen?: () => unknown; onmessage?: (e: { data: string }) => void
    constructor() { Socket.last = this }
    send(data: string) { const m = JSON.parse(data); if (m.result) answers.push(m) }
    close() {}
  }
  transport.configureTransport({ contextId: "main", forceWebSocket: true, webSocketImpl: Socket as never })
  transport.connectWsChannel()
  await Socket.last.onopen?.()
  Socket.last.onmessage?.({ data: JSON.stringify({ type: "context_registered", contextId: "main" }) })
  namedGroups.set("agent", 70)
  namedGroups.set("other", 71)
  await adoptPopup(THEIR_POPUP, THEIRS)
})
afterAll(async () => {
  const { namedGroups } = await import("../extension/src/background/tab-group")
  namedGroups.delete("agent")
  namedGroups.delete("other")
  transport.resetTransportForTesting()
  globalThis.chrome = saved
})

let n = 0
async function send(action: Record<string, unknown>, tabId?: number) {
  reached.length = 0
  await dispatch.handleDaemonMessage({ id: `t${n++}`, action: { type: "input_text", ref: "e1", ...action }, tabId, _viaWs: true } as never)
  return { ...answers.pop()!.result, reached: [...reached] }
}
const secret = { sensitive: true, text: "invented" }, hard = { group: "agent", anyTab: true }

test("a value goes to the tab that was checked, or nowhere, and a refusal does not become the next target", async () => {
  expect(await send({ ...secret, ...hard, checkedTab: PERSONS }, PERSONS)).toMatchObject({ success: true, reached: [[PERSONS, "input_text"]] })
  store["activeTabId:agent"] = MINE
  // Another --tab, a tab id inside the action, and a target that another command moved.
  for (const [action, tab] of [[{}, PERSONS], [{ tabId: PERSONS }, MINE], [{ tabId: PERSONS }, undefined]] as const) {
    expect(await send({ ...secret, ...hard, ...action, checkedTab: MINE }, tab)).toMatchObject({ success: false, reached: [], error: expect.stringContaining(`checked in tab ${MINE}, and the text would go to tab ${PERSONS}; nothing was typed`) })
    expect(store["activeTabId:agent"]).toBe(MINE)
  }
  store["activeTabId:agent"] = PERSONS
  expect(await send({ ...secret, ...hard, checkedTab: MINE })).toMatchObject({ success: false, reached: [] })
  // The look itself moves no target.
  expect(await send({ type: "page_info", sensitive: true, keepTarget: true, ...hard }, MINE)).toMatchObject({ success: true, tabId: MINE })
  expect(store["activeTabId:agent"]).toBe(PERSONS)
})

test("--any-tab takes a secret to the person's tab, not into the group or the popup of another agent", async () => {
  for (const tab of [THEIRS, THEIR_POPUP]) for (const type of ["page_info", "input_text"]) {
    expect(await send({ type, ...secret, ...hard }, tab), `${type} ${tab}`).toMatchObject({ success: false, reached: [], error: expect.stringContaining("another group than 'agent'") })
  }
  for (const tab of [MINE, PERSONS]) expect(await send({ ...secret, ...hard }, tab)).toMatchObject({ success: true, reached: [[tab, "input_text"]] })
  // As before: normal text, a group of a session, and the group that is named.
  expect(await send({ text: "hello", ...hard }, THEIRS)).toMatchObject({ success: true })
  expect(await send({ ...secret, group: "s-1111111111111111", groupSoft: true }, THEIRS)).toMatchObject({ success: true })
  expect(await send({ ...secret, group: "other" }, THEIR_POPUP)).toMatchObject({ success: true })
  expect(await send({ ...secret, group: "agent" }, PERSONS)).toMatchObject({ success: false, error: expect.stringContaining("not in group 'agent'") })
})

test("a browser without tab groups types into the tab that was checked", async () => {
  const { tabGroups } = globalThis.chrome
  delete (globalThis.chrome as { tabGroups?: unknown }).tabGroups
  try { expect(await send({ ...secret, ...hard, checkedTab: THEIRS }, THEIRS)).toMatchObject({ success: true, reached: [[THEIRS, "input_text"]] }) }
  finally { globalThis.chrome.tabGroups = tabGroups }
})
