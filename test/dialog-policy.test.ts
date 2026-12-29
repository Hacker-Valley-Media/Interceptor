// act --dialog accept|dismiss: one action's confirm/prompt/alert gets an answer and a report.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { armDialogsInPage, createDialogLog, disarmDialogsInPage, handleDialogActions, holdsDialogAction, makeDialogCodes, registerDialogRelay, relayDialogsInPage } from "../extension/src/background/dialog-policy"
import { formatDialogs } from "../cli/commands/compound"
import { normalizeArgsSplit } from "../cli/normalize"

const EVENT = "test.dg", OFF = "test.dx"
let native: { confirm: typeof window.confirm; prompt: typeof window.prompt; alert: typeof window.alert }
let reports: string[]

beforeEach(() => {
  document.dispatchEvent(new Event(OFF))
  native = { confirm: () => false, prompt: () => null, alert: () => undefined }
  Object.assign(window, native)
  reports = []
})

const listen = () => {
  const on = (e: Event) => reports.push((e as CustomEvent).detail)
  document.addEventListener(EVENT, on)
  return () => document.removeEventListener(EVENT, on)
}

describe("the page-world arming", () => {
  test("a read-only dialog property cannot leave a partial policy installed", () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "prompt")!
    Object.defineProperty(window, "prompt", { value: native.prompt, writable: false, configurable: true })
    try {
      expect(() => armDialogsInPage("accept", null, EVENT, OFF, 30_000)).toThrow()
      expect(window.confirm).toBe(native.confirm)
      expect(window.alert).toBe(native.alert)
    } finally {
      Object.defineProperty(window, "prompt", descriptor)
    }
  })

  test("failed relay restores the page immediately and never targets other frames", async () => {
    const targets: unknown[] = []
    ;(globalThis as any).chrome = { scripting: { executeScript: async ({ target, func, args }: any) => {
      targets.push(target)
      if (func === relayDialogsInPage) throw new Error("relay failed")
      return [{ frameId: 0, result: func(...args) }]
    } } }
    const result = await handleDialogActions({ type: "dialog_arm", policy: "accept" }, 7)
    expect(result.success).toBe(false)
    expect(window.confirm).toBe(native.confirm)
    expect(targets).toHaveLength(3)
    expect(targets.every((t: any) => t.tabId === 7 && !t.allFrames && (t.frameIds ?? [0]).join() === "0")).toBe(true)
  })

  test("a third-party frame gets no script", async () => {
    let calls = 0
    ;(globalThis as any).chrome = {
      scripting: { executeScript: async () => { calls++; return [{ result: true }] } },
      webNavigation: { getFrame: async ({ frameId }: any) => ({ url: frameId ? "https://foreign.test/" : "https://top.test/", documentId: String(frameId) }) },
    }
    expect((await handleDialogActions({ type: "dialog_arm", policy: "accept", frameId: 4 }, 7)).success).toBe(false)
    expect(calls).toBe(0)
  })

  test("accept answers OK, fills a prompt, and reports each call with the code for just that", () => {
    const stop = listen(), codes = makeDialogCodes()
    armDialogsInPage("accept", null, EVENT, OFF, 60_000, Infinity, null, codes)
    expect(window.confirm("Delete Row A?")).toBe(true)
    expect(window.prompt("Your name?", "anon")).toBe("anon")
    expect(window.prompt("No default")).toBe("")
    window.alert("Heads up")
    disarmDialogsInPage(OFF)
    stop()
    expect(reports.map(r => JSON.parse(r))).toEqual([
      { i: 0, code: codes[0].confirm, kind: "confirm", message: "Delete Row A?", answer: true },
      { i: 1, code: codes[1].prompt, kind: "prompt", message: "Your name?", answer: "anon" },
      { i: 2, code: codes[2].prompt, kind: "prompt", message: "No default", answer: "" },
      { i: 3, code: codes[3].alert, kind: "alert", message: "Heads up", answer: null },
      { total: 4, code: codes[4].end },
    ])
    expect(new Set(codes.flatMap(c => Object.values(c))).size).toBe(codes.length * 7)
  })

  test("--dialog-text is what a prompt gets; dismiss answers Cancel", () => {
    armDialogsInPage("accept", "Sam", EVENT, OFF, 60_000)
    expect(window.prompt("Your name?", "anon")).toBe("Sam")
    armDialogsInPage("dismiss", null, EVENT, OFF, 60_000)
    expect(window.confirm("Really?")).toBe(false)
    expect(window.prompt("Your name?", "anon")).toBeNull()
  })

  test("with words to match, only a dialog that has them is answered; the browser gets the rest, and each is reported", () => {
    const stop = listen(), asked: string[] = []
    window.confirm = m => { asked.push(`confirm ${m}`); return false }
    window.prompt = m => { asked.push(`prompt ${m}`); return null }
    window.alert = m => { asked.push(`alert ${m}`) }
    armDialogsInPage("accept", "Sam", EVENT, OFF, 60_000, Infinity, "delete ROW", makeDialogCodes())
    expect(window.confirm("Close your whole account?")).toBe(false)
    expect(window.confirm("Delete row A?")).toBe(true)
    expect(window.prompt("Your name?", "anon")).toBeNull()
    expect(window.prompt("Type a name to delete row A")).toBe("Sam")
    window.alert("Heads up")
    window.alert("Will delete row A")
    expect(window.confirm()).toBe(false)
    stop()
    expect(asked).toEqual(["confirm Close your whole account?", "prompt Your name?", "alert Heads up", "confirm undefined"])
    expect(reports.map(r => JSON.parse(r)).map(r => [r.message, r.answer, r.leftAlone])).toEqual([
      ["Close your whole account?", null, true], ["Delete row A?", true, undefined], ["Your name?", null, true],
      ["Type a name to delete row A", "Sam", undefined], ["Heads up", null, true], ["Will delete row A", null, undefined], ["", null, true],
    ])
    disarmDialogsInPage(OFF)
    window.confirm = () => true
    armDialogsInPage("dismiss", null, EVENT, OFF, 60_000, Infinity, "delete row")
    expect([window.confirm("Close?"), window.confirm("Delete row A?")]).toEqual([true, false])
  })

  test("disarming gives the page its own dialogs back, also after arming twice", () => {
    armDialogsInPage("accept", null, EVENT, OFF, 60_000)
    armDialogsInPage("dismiss", null, EVENT, OFF, 60_000)
    expect(window.confirm).not.toBe(native.confirm)
    disarmDialogsInPage(OFF)
    expect(window.confirm).toBe(native.confirm)
    expect(window.prompt).toBe(native.prompt)
    expect(window.alert).toBe(native.alert)
  })

  test("an arming nobody collects takes itself out", async () => {
    armDialogsInPage("accept", null, EVENT, OFF, 10)
    await new Promise(r => setTimeout(r, 40))
    expect(window.confirm).toBe(native.confirm)
  })

  test("saved handlers stop answering after collection or leaving the document", () => {
    for (const finish of [() => disarmDialogsInPage(OFF), () => window.dispatchEvent(new Event("pagehide"))]) {
      let alerts = 0
      window.alert = () => { alerts++ }
      armDialogsInPage("accept", "response", EVENT, OFF, 30_000)
      const saved = { confirm: window.confirm, prompt: window.prompt, alert: window.alert }
      finish()
      expect(saved.confirm("unrelated")).toBe(false)
      expect(saved.prompt("unrelated")).toBeNull()
      saved.alert("unrelated")
      expect(alerts).toBe(1)
    }
  })

  test("the relay forwards reports until the arming is taken out", () => {
    const sent: unknown[] = []
    ;(globalThis as { chrome?: unknown }).chrome = { runtime: { sendMessage: (m: unknown) => { sent.push(m); return Promise.resolve() } } }
    const codes = makeDialogCodes()
    armDialogsInPage("accept", null, EVENT, OFF, 60_000, Infinity, null, codes)
    relayDialogsInPage(EVENT, OFF)
    window.confirm("one")
    disarmDialogsInPage(OFF)
    document.dispatchEvent(new CustomEvent(EVENT, { detail: "{}" }))
    expect(sent.slice(0, 1)).toEqual([{ type: "interceptor_dialog", record: JSON.stringify({ i: 0, code: codes[0].confirm, kind: "confirm", message: "one", answer: true }) }])
    expect(sent.some((m: any) => m.record === "{}")).toBe(false)
  })
})

// The real handler against a fake browser: `doc` is the document the tab shows, `step` runs before each injection lands.
describe("the arming and its report", () => {
  /** The codes the page was given last, and how many dialogs it has asked since. */
  let codes: ReturnType<typeof makeDialogCodes>, count: number
  let doc: string | undefined, now: number, calls: string[], step: (func: Function) => unknown, closeTab: (id: number) => void, relayed: (message: unknown, sender: unknown) => void
  const realNow = Date.now
  let tab = 100
  beforeEach(() => {
    doc = "A"; now = realNow(); calls = []; step = () => {}; tab++
    Date.now = () => now
    ;(globalThis as any).chrome = {
      runtime: { onMessage: { addListener: (f: typeof relayed) => { relayed = f } } }, tabs: { onRemoved: { addListener: (f: typeof closeTab) => { closeTab = f } } },
      webNavigation: { getFrame: async () => ({ url: "https://a.test/", documentId: doc }) },
      scripting: { executeScript: async ({ target, func, args }: any) => {
        calls.push(func.name)
        await step(func)
        const wanted = target.documentIds?.[0]
        if (wanted && wanted !== doc) throw new Error("No document with id " + wanted)
        if (func === armDialogsInPage) { codes = args.at(-1); count = 0 }
        const result = func === disarmDialogsInPage ? { now, end: codes && JSON.stringify({ total: count, code: codes[Math.min(count, codes.length - 1)].end }) } : true
        return [{ frameId: 0, result, documentId: doc }]
      } },
    }
    registerDialogRelay()
  })
  afterEach(() => { Date.now = realNow })
  const arm = (more: object = {}) => handleDialogActions({ type: "dialog_arm", policy: "accept", ...more }, tab) as Promise<any>
  const collect = (arming?: any) => handleDialogActions({ type: "dialog_collect", ...(arming ? { id: arming.data.id } : {}) }, tab) as Promise<any>
  const says = (what: object) => relayed({ type: "interceptor_dialog", record: JSON.stringify(what) }, { tab: { id: tab }, frameId: 0 })
  const asked = (message: string) => says({ i: count, code: codes[count++].confirm, kind: "confirm", message, answer: true })
  const record = (message: string) => ({ kind: "confirm", message, answer: true })

  test("the relay is in place before the page gets its answers, so a dialog raised at once is reported", async () => {
    const mine = await arm()
    expect(mine.success).toBe(true)
    expect(calls).toEqual(["disarmDialogsInPage", "relayDialogsInPage", "armDialogsInPage"])
    // In one page: the arming clears an earlier one and leaves the relay that is already waiting for it.
    const sent: unknown[] = []
    ;(globalThis as any).chrome.runtime.sendMessage = async (m: unknown) => { sent.push(m) }
    armDialogsInPage("dismiss", null, EVENT, OFF, 60_000)
    disarmDialogsInPage(OFF)
    relayDialogsInPage(EVENT, OFF)
    armDialogsInPage("accept", null, EVENT, OFF, 60_000, Infinity, null, makeDialogCodes())
    expect(window.confirm("at once")).toBe(true)
    expect(sent).toHaveLength(1)
    disarmDialogsInPage(OFF)
    expect(window.confirm).toBe(native.confirm)
  })

  test("words to match reach the page and are confirmed, and none at all are refused", async () => {
    for (const match of ["", "  ", 7]) expect(await arm({ match })).toEqual({ success: false, error: "dialog_arm needs words to match" })
    expect(calls).toEqual([])
    const given: unknown[][] = [], { executeScript } = (globalThis as any).chrome.scripting
    ;(globalThis as any).chrome.scripting.executeScript = (it: any) => { if (it.func === armDialogsInPage) given.push(it.args); return executeScript(it) }
    const plain = await arm()
    expect(plain.data.match).toBeUndefined()
    await collect(plain)
    const mine = await arm({ match: "Delete row" })
    expect(mine.data.match).toBe(true)
    expect(given.map(args => args.at(-2))).toEqual([null, "Delete row"])
    await collect(mine)
  })

  test("a dialog the browser still shows holds the cleanup, and is listed all the same", async () => {
    const mine = await arm({ match: "Delete row" })
    const leftAlone = { kind: "confirm", message: "Close your whole account?", answer: null, leftAlone: true }
    says({ i: count, code: codes[count++].confirmLeft, ...leftAlone })
    step = () => new Promise(() => {})
    const { success, data } = await collect(mine)
    expect(success).toBe(true)
    expect(data.dialogs).toEqual([leftAlone])
    expect(data.cleanup).toContain("may still be open in the browser")
  }, 10_000)

  test("a late collect leaves a newer arming alone, and so does one that was already under way", async () => {
    const old = await arm()
    asked("old")
    now += 31_000
    const mine = await arm()
    asked("new")
    expect(await collect(old)).toEqual({ success: false, error: "no matching dialog action to collect" })
    expect((await collect(mine)).data.dialogs).toEqual([record("new")])

    // The old action's collect hangs in its cleanup while the newer arming is set and asked.
    const slow = await arm()
    asked("slow")
    let go = () => {}
    step = () => new Promise<void>(resolve => { go = resolve })
    const late = collect(slow)
    await Bun.sleep(5)
    const release = go
    step = () => {}
    now += 31_000
    const newer = await arm()
    asked("newer")
    release()
    expect((await late).data.dialogs).toEqual([record("slow")])
    expect((await collect(newer)).data.dialogs).toEqual([record("newer")])
  })

  test("an older arming that comes back late, failed or not, stops and leaves the newer one's page and records alone", async () => {
    for (const outcome of ["failed", "worked"]) {
      let release!: () => void
      step = () => new Promise<void>((resolve, reject) => { release = () => outcome === "failed" ? reject(new Error("Frame with ID 0 was removed.")) : resolve() })
      const slow = arm()
      await Bun.sleep(5)
      step = () => {}
      now += 31_000
      const mine = await arm()
      asked("mine")
      const before = calls.length
      release()
      expect((await slow).success).toBe(false)
      expect(calls.length).toBe(before)
      expect((await collect(mine)).data.dialogs).toEqual([record("mine")])
      now += 31_000
    }
  })

  test("an old collect whose look at the page comes back after a newer arming sends that page no cleanup", async () => {
    const navigation = (globalThis as any).chrome.webNavigation, look = navigation.getFrame
    const old = await arm()
    asked("old")
    let release!: () => void
    navigation.getFrame = async () => { await new Promise<void>(resolve => { release = resolve }); return look() }
    const late = collect(old)
    await Bun.sleep(5)
    navigation.getFrame = look
    now += 31_000
    const mine = await arm()
    const before = calls.length
    release()
    expect(await late).toEqual({ success: true, data: { dialogs: [record("old")], cleanup: "dialog policy expired" } })
    expect(calls.length).toBe(before)
    asked("mine")
    expect(await collect(mine)).toEqual({ success: true, data: { dialogs: [record("mine")] } })
  })

  test("a tab that closes during that look is still not reported as 'none appeared'", async () => {
    const mine = await arm()
    ;(globalThis as any).chrome.webNavigation.getFrame = async () => { closeTab(tab); throw new Error("No tab with id") }
    step = () => { throw new Error("No tab with id") }
    expect(await collect(mine)).toEqual({ success: false, error: "the tab closed before its dialogs were collected" })
  })

  test("an answered dialog outlives the tab its page closed, until it is collected or the arming ends", async () => {
    const navigation = (globalThis as any).chrome.webNavigation, look = navigation.getFrame
    // Chrome has no frame to name in a closed tab, and no script can be sent there.
    const close = (told = true) => { if (told) closeTab(tab); navigation.getFrame = async () => null; step = () => { throw new Error("No tab with id") } }
    const reopen = () => { navigation.getFrame = look; step = () => {}; tab++ }
    for (const told of [true, false]) {
      const mine = await arm()
      asked("Delete invoice 1042?")
      close(told)
      expect(holdsDialogAction(tab, mine.data.id)).toBe(true)
      // The page is gone, not replaced, and there is nothing left to clean up.
      expect(await collect(mine)).toEqual({ success: true, data: { dialogs: [record("Delete invoice 1042?")] } })
      expect(await collect(mine)).toEqual({ success: false, error: "no matching dialog action to collect" })
      reopen()
      // Nothing asked: that is no report, never "none appeared".
      const silent = await arm()
      close(told)
      expect(await collect(silent)).toEqual({ success: false, error: "the tab closed before its dialogs were collected" })
      reopen()
    }
    // Nobody collects: the record goes when the arming would have ended.
    const real = globalThis.setTimeout, timers: [() => void, number][] = []
    const abandoned = await arm()
    now += 10_000
    globalThis.setTimeout = ((f: () => void, ms: number) => { timers.push([f, ms]); return 0 }) as never
    try { closeTab(tab) } finally { globalThis.setTimeout = real }
    expect(timers.map(t => t[1])).toEqual([20_000])
    timers[0][0]()
    expect(holdsDialogAction(tab, abandoned.data.id)).toBe(false)
  })

  test("a closed tab's dialogs pass the managed-tab gate with the arming's own id, and nothing else does", async () => {
    const chrome = (globalThis as any).chrome, look = chrome.webNavigation, stored: string[] = [], replies: any[] = []
    const area = { get: async () => ({}), set: async (v: unknown) => { stored.push(JSON.stringify(v)) }, remove: async () => {} }
    const event = { addListener() {}, removeListener() {} }
    Object.assign(chrome.runtime, { getManifest: () => ({ version: "0" }), id: "test" })
    chrome.storage = { local: area, session: area, onChanged: event }
    chrome.tabGroups = { query: async () => [{ id: 5, title: "interceptor-lane", windowId: 1 }], get: async () => ({ id: 5, title: "interceptor-lane", windowId: 1 }) }
    chrome.tabs = { ...chrome.tabs, query: async () => [], get: async () => { throw new Error("No tab with id") } }
    class Socket {
      static CONNECTING = 0; static OPEN = 1; static CLOSED = 3; static last: Socket
      readyState = 1; onopen?: () => unknown; onmessage?: (e: { data: string }) => void; onclose?: () => void; onerror?: () => void
      constructor() { Socket.last = this }
      send(data: string) { const m = JSON.parse(data); if (m.result) replies.push(m.result) }
      close() {}
    }
    const transport = await import("../extension/src/background/transport")
    const { handleDaemonMessage } = await import("../extension/src/background/message-dispatch")
    transport.configureTransport({ contextId: "main", forceWebSocket: true, webSocketImpl: Socket as never })
    try {
      transport.connectWsChannel()
      await Socket.last.onopen?.()
      Socket.last.onmessage?.({ data: JSON.stringify({ type: "context_registered", contextId: "main" }) })
      const mine = await arm()
      asked("Delete invoice 1042?")
      closeTab(tab)
      chrome.webNavigation = { ...look, getFrame: async () => null }
      const ask = async (action: object) => { await handleDaemonMessage({ id: crypto.randomUUID(), tabId: tab, action: { group: "lane", ...action }, _viaWs: true } as never); return replies.at(-1) }
      stored.length = 0
      for (const refused of [{ type: "dialog_collect" }, { type: "dialog_collect", id: "other" }, { type: "click", ref: "e1", id: mine.data.id }]) {
        const reply = await ask(refused)
        expect(reply.success).toBe(false)
        expect(reply.error).toContain("tab " + tab)
      }
      expect(await ask({ type: "dialog_collect", id: mine.data.id })).toEqual({ success: true, data: { dialogs: [record("Delete invoice 1042?")] }, tabId: tab })
      // The closed tab is not kept as where the next command goes.
      expect(stored.some(v => v.includes(String(tab) + "}") || v.includes(":" + tab))).toBe(false)
    } finally { transport.resetTransportForTesting() }
  })

  test("only the arming's own id holds a tab's dialogs", async () => {
    const mine = await arm()
    expect(holdsDialogAction(tab, mine.data.id)).toBe(true)
    for (const [t, id] of [[tab, undefined], [tab, "other"], [tab + 1, mine.data.id]] as const) expect(holdsDialogAction(t, id)).toBe(false)
  })

  // The real page functions, run in this page when the script lands. `page` is how far the page's own clock is from the real one.
  const live = (page = 0) => {
    const c = (globalThis as any).chrome
    c.runtime.sendMessage = async (m: unknown) => { relayed(m, { tab: { id: tab }, frameId: 0 }) }
    c.scripting.executeScript = async ({ func, args, world }: any) => {
      calls.push(func.name)
      await step(func)
      if (world === "MAIN") now += page
      try { return [{ frameId: 0, result: func(...args), documentId: doc }] } finally { if (world === "MAIN") now -= page }
    }
  }
  /** Holds back the first script `hold` names; the returned function lets it land. */
  const stall = (hold: Function) => {
    let land!: () => void
    const landed = new Promise<void>(resolve => { land = resolve })
    let held = false
    step = func => { if (func === hold && !held) { held = true; return landed } }
    return land
  }

  test("a script that lands after its arming ended leaves a newer one's answers and reports alone", async () => {
    live()
    for (const script of [disarmDialogsInPage, relayDialogsInPage, armDialogsInPage]) {
      const land = stall(script)
      const old = arm()
      await Bun.sleep(5)
      now += 31_000
      const mine = await arm({ policy: "dismiss" })
      expect(mine.success).toBe(true)
      land()
      expect((await old).success).toBe(false)
      expect(window.confirm("Send 5,000 dollars?")).toBe(false)
      expect((await collect(mine)).data).toEqual({ dialogs: [{ kind: "confirm", message: "Send 5,000 dollars?", answer: false }] })
      expect(window.confirm).toBe(native.confirm)
    }
  })

  test("a cleanup that lands after its arming ended leaves a newer one's answers alone", async () => {
    live()
    const old = await arm()
    const land = stall(disarmDialogsInPage)
    const late = collect(old)
    await Bun.sleep(5)
    now += 31_000
    const mine = await arm()
    land()
    await late
    expect(window.confirm("still answered?")).toBe(true)
    expect((await collect(mine)).data.dialogs).toEqual([record("still answered?")])
    expect(window.confirm).toBe(native.confirm)
  })

  test("a page that set its own clock is still answered, and a late script is still refused there", async () => {
    for (const page of [3_600_000, -3_600_000]) {
      live(page)
      const inPage = (message: string) => { now += page; try { return window.confirm(message) } finally { now -= page } }
      step = () => {}
      const mine = await arm()
      expect(mine.success).toBe(true)
      expect(inPage("Delete row A?")).toBe(true)
      expect((await collect(mine)).data).toEqual({ dialogs: [record("Delete row A?")] })
      expect(window.confirm).toBe(native.confirm)

      const land = stall(armDialogsInPage)
      const old = arm()
      await Bun.sleep(5)
      now += 31_000
      const newer = await arm({ policy: "dismiss" })
      land()
      await old
      expect(inPage("Send?")).toBe(false)
      await collect(newer)
    }
  })

  test("a caller that sends no id collects as before", async () => {
    await arm()
    asked("one")
    expect(await collect()).toEqual({ success: true, data: { dialogs: [record("one")] } })
    expect((await collect()).success).toBe(false)
  })

  test("a page replaced after arming is reported as replaced, never as 'none appeared'", async () => {
    const mine = await arm()
    doc = "B"
    expect(await collect(mine)).toEqual({ success: true, data: { dialogs: [], pageReplaced: true } })
    expect(formatDialogs([], 0, true)).toBe("--- dialogs ---\nnone reported before the page was replaced; any dialog on the new page was not answered")
    // What was answered before that is still listed, and there is nothing left to clean up.
    const second = await arm()
    asked("Delete invoice 1042?")
    doc = "C"
    expect(await collect(second)).toEqual({ success: true, data: { dialogs: [record("Delete invoice 1042?")], pageReplaced: true } })
    expect(formatDialogs([{ kind: "confirm", message: "Delete invoice 1042?", answer: true }], 2, true)).toBe('--- dialogs ---\nconfirm "Delete invoice 1042?" answered OK\n… 2 more, not listed\nthe page was replaced; any dialog on the new page was not answered')
    // The same when the page goes between the look and the cleanup.
    const third = await arm()
    step = () => { doc = "D" }
    expect(await collect(third)).toEqual({ success: true, data: { dialogs: [], pageReplaced: true } })
  })

  test("a page replaced between the two injections is refused before the action", async () => {
    step = func => { if (func === armDialogsInPage) doc = "B" }
    const refused = await arm()
    expect(refused.success).toBe(false)
    expect(refused.error).toContain("No document with id A")
  })

  test("a browser that names no document is armed and cleaned up through the tab, as before", async () => {
    doc = undefined
    const mine = await arm()
    asked("one")
    expect(await collect(mine)).toEqual({ success: true, data: { dialogs: [record("one")] } })
    expect(calls.at(-1)).toBe("disarmDialogsInPage")
  })

  test("a failed cleanup keeps the recorded dialogs; with none recorded it is no report", async () => {
    const fail = () => { throw new Error("cannot reach the page") }
    const mine = await arm()
    asked("one")
    step = fail
    expect(await collect(mine)).toEqual({ success: true, data: { dialogs: [record("one")], cleanup: "cannot reach the page" } })
    step = () => {}
    const empty = await arm()
    step = fail
    expect(await collect(empty)).toEqual({ success: false, error: "cannot reach the page" })
    step = () => {}
    const expired = await arm()
    asked("in time")
    now += 31_000
    expect(await collect(expired)).toEqual({ success: true, data: { dialogs: [record("in time")], cleanup: "dialog policy expired" } })
  })

  test("dialogs over 20 are counted, and that is no incomplete list", async () => {
    live()
    for (const n of [25, 100, 130]) {
      const mine = await arm()
      for (let i = 0; i < n; i++) window.confirm("m" + i)
      const { dialogs, more, questions, ...rest } = (await collect(mine)).data
      // Counting ends at 100.
      expect([dialogs.length, more, questions, rest]).toEqual([20, Math.min(n, 100) - 20, Math.min(n, 100), n > 100 ? { uncounted: true } : {}])
      expect(formatDialogs(dialogs, more, false, { all: true, questions, ...rest }).split("\n").slice(-2)).toEqual(n > 100
        ? ["… at least 80 more, not listed", 'at least 100 questions got this answer; with --dialog-match "<words>" only those that have the words get it']
        : [`… ${n - 20} more, not listed`, `${n} questions got this answer; with --dialog-match "<words>" only those that have the words get it`])
    }
  })

  test("questions after the listed dialogs count as questions", async () => {
    live()
    const mine = await arm()
    for (let i = 0; i < 20; i++) window.alert("m" + i)
    expect([window.confirm("Continue?"), window.confirm("Continue again?")]).toEqual([true, true])
    expect((await collect(mine)).data).toMatchObject({ more: 2, questions: 2 })
  })

  // What a page can do to the reports. It is asked one question, which gets OK, and tries to make something else of it.
  const wire = (change: (detail: any, pass: (d: object) => void) => void) => {
    const own = document.dispatchEvent.bind(document)
    let changed = 0, passing = false
    document.dispatchEvent = (event: Event) => {
      // The DOM of this test calls itself on the way up.
      if (passing || !(event instanceof CustomEvent) || typeof event.detail !== "string") return own(event)
      changed++
      change(JSON.parse(event.detail), d => { passing = true; own(new CustomEvent(event.type, { detail: JSON.stringify(d) })); passing = false })
      return true
    }
    return () => { delete (document as any).dispatchEvent; expect(changed).toBe(2) }
  }
  const yes = { kind: "confirm", message: "Send 5,000 dollars?", answer: true }
  for (const [name, change, data] of [
    ["says Cancel where OK was given", (d: any, pass: any) => pass({ ...d, answer: false }), { dialogs: [yes] }],
    ["says it was left alone", (d: any, pass: any) => pass(d.total === undefined ? { ...d, leftAlone: true } : d), { dialogs: [], incomplete: true }],
    ["says it was only a notice", (d: any, pass: any) => pass(d.total === undefined ? { ...d, kind: "alert" } : d), { dialogs: [], incomplete: true }],
    ["adds a question that never came", (d: any, pass: any) => { pass(d); if (d.i === 0) pass({ ...d, i: 1, message: "Never asked" }) }, { dialogs: [yes] }],
    ["says the same one twice", (d: any, pass: any) => { pass(d); if (d.i === 0) pass({ ...d, message: "Never asked" }) }, { dialogs: [yes] }],
    ["drops the report", (d: any, pass: any) => { if (d.total !== undefined) pass(d) }, { dialogs: [], incomplete: true }],
    ["drops the report and says there was none", (d: any, pass: any) => { if (d.total !== undefined) pass({ ...d, total: 0 }) }, { dialogs: [], incomplete: true }],
    ["drops everything", () => {}, { dialogs: [], incomplete: true }],
  ] as const) test(`a page that ${name} changes no answer, and a missing one is noticed`, async () => {
    live()
    const mine = await arm(), undo = wire(change)
    try { expect(window.confirm(yes.message)).toBe(true); expect((await collect(mine)).data).toEqual(data as object) } finally { undo() }
  })

  test("a page that answers for a missing entry sees no code before it is used", async () => {
    live()
    const seen: unknown[] = [], trap = { configurable: true, get(this: unknown) { seen.push(this); return undefined } }
    const mine = await arm()
    for (const at of ["100", "101", "130"]) Object.defineProperty(Array.prototype, at, trap)
    try { for (let i = 0; i < 131; i++) window.confirm("m"); document.dispatchEvent(new Event(OFF)); disarmDialogsInPage(OFF) }
    finally { for (const at of ["100", "101", "130"]) delete (Array.prototype as any)[at] }
    expect(seen.filter(it => Array.isArray(it) && (it as any[])[0]?.end)).toEqual([])
    await collect(mine)
  })

  test("the count is there before the last report: it is waited for", async () => {
    live()
    const pass = (globalThis as any).chrome.runtime.sendMessage
    ;(globalThis as any).chrome.runtime.sendMessage = async (m: unknown) => { await Bun.sleep(60); await pass(m) }
    const mine = await arm()
    window.confirm("late")
    expect((await collect(mine)).data).toEqual({ dialogs: [record("late")] })
  })
})

describe("the per-tab log", () => {
  test("keeps only records that carry their code, in the order they were asked", () => {
    const codes = makeDialogCodes(), log = createDialogLog(codes, "accept", null)
    for (const raw of ["not json", "null", "7", undefined, JSON.stringify({ i: 0, code: codes[0].confirm, kind: "beforeunload" }), JSON.stringify({ kind: "confirm", message: "no code", answer: true }), JSON.stringify({ i: -1, kind: "confirm" }), JSON.stringify({ i: 0.5, kind: "confirm" }), JSON.stringify({ total: 9 }), JSON.stringify({ total: -1 })]) log.add(raw)
    expect([log.list(), log.complete(), log.more()]).toEqual([[], false, 0])
    // In whatever order they arrive.
    log.add(JSON.stringify({ i: 1, code: codes[1].prompt, kind: "prompt", message: "Name?", answer: "anon" }))
    log.add(JSON.stringify({ i: 0, code: codes[0].confirm, kind: "confirm", message: "Delete?", answer: true }))
    log.add(JSON.stringify({ total: 2, code: codes[2].end }))
    expect([log.list(), log.complete()]).toEqual([[{ kind: "confirm", message: "Delete?", answer: true }, { kind: "prompt", message: "Name?", answer: "anon" }], true])
  })

  test("a page cannot flood it", () => {
    const codes = makeDialogCodes(), log = createDialogLog(codes, "accept", null)
    for (let i = 0; i < 50; i++) log.add(JSON.stringify({ i, code: codes[i].alert, kind: "alert", message: `m${i}`, answer: null }))
    expect([log.list().length, log.more()]).toEqual([20, 30])
  })
})

describe("what act prints", () => {
  test("each dialog with its answer, or that none appeared", () => {
    expect(formatDialogs([
      { kind: "confirm", message: "Delete Row A?", answer: true },
      { kind: "confirm", message: "Sure?", answer: false },
      { kind: "prompt", message: "Your name?", answer: "Sam" },
      { kind: "prompt", message: "Your name?", answer: null },
      { kind: "alert", message: "Heads up", answer: null },
    ])).toBe([
      "--- dialogs ---",
      `confirm "Delete Row A?" answered OK`,
      `confirm "Sure?" answered Cancel`,
      `prompt "Your name?" answered "Sam"`,
      `prompt "Your name?" answered Cancel`,
      `alert "Heads up" closed`,
    ].join("\n"))
    expect(formatDialogs([])).toBe("--- dialogs ---\nnone appeared")
  })

  test("a list the page did not confirm says so, and so does one answer that several questions got", () => {
    const one = { kind: "confirm", message: "Delete Row A?", answer: true } as const, notice = { kind: "alert", message: "Heads up", answer: null } as const
    expect(formatDialogs([], 0, false, { incomplete: true, all: true })).toBe("--- dialogs ---\nnone reported, but the page did not confirm that there were none")
    expect(formatDialogs([one], 0, false, { incomplete: true, all: true })).toBe('--- dialogs ---\nconfirm "Delete Row A?" answered OK\nthis list may be incomplete: the page did not confirm how many dialogs there were')
    expect(formatDialogs([one, notice, one], 0, false, { all: true }).split("\n").at(-1)).toBe('2 questions got this answer; with --dialog-match "<words>" only those that have the words get it')
    expect(formatDialogs([notice], 80, false, { all: true, uncounted: true }).split("\n").at(-1)).toBe('there may be more questions that got this answer; with --dialog-match "<words>" only those that have the words get it')
    // Counted before the list is cut.
    expect(formatDialogs([one, notice], 3, false, { all: true, questions: 4 })).toContain("4 questions got this answer")
    for (const quiet of [formatDialogs([one, notice], 0, false, { all: true }), formatDialogs([one, one], 0, false, { all: false })]) expect(quiet).not.toContain("got this answer")
  })

  test("a dialog that was left alone is listed as that, never as answered", () => {
    expect(formatDialogs([{ kind: "confirm", message: "Close your whole account?", answer: null, leftAlone: true }, { kind: "confirm", message: "Delete Row A?", answer: true }])).toBe([
      "--- dialogs ---",
      `confirm "Close your whole account?" left alone: it does not contain the --dialog-match text`,
      `confirm "Delete Row A?" answered OK`,
    ].join("\n"))
  })

  test("--dialog-match keeps its value out of act's text argument", () => {
    const norm = normalizeArgsSplit(["act", "e5", "--dialog", "accept", "--dialog-match", "Delete row", "hello"])
    expect(norm.argv.slice(0, norm.positionalCount + 1)).toEqual(["act", "e5", "hello"])
  })

  test("--dialog and --dialog-text keep their values out of act's text argument", () => {
    // Flags written before the text must not leak their values into it.
    const norm = normalizeArgsSplit(["act", "e5", "--dialog", "accept", "--dialog-text", "Sam", "hello"])
    expect(norm.argv.slice(0, norm.positionalCount + 1)).toEqual(["act", "e5", "hello"])
    expect(norm.argv.slice(norm.positionalCount + 1)).toEqual(["--dialog", "accept", "--dialog-text", "Sam"])
  })
})
