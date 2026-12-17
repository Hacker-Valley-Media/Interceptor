// act --dialog accept|dismiss: one action's confirm/prompt/alert gets an answer and a report.
import { beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { armDialogsInPage, createDialogLog, disarmDialogsInPage, handleDialogActions, relayDialogsInPage } from "../extension/src/background/dialog-policy"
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

  test("accept answers OK, fills a prompt, and reports each call", () => {
    const stop = listen()
    armDialogsInPage("accept", null, EVENT, OFF, 60_000)
    expect(window.confirm("Delete Row A?")).toBe(true)
    expect(window.prompt("Your name?", "anon")).toBe("anon")
    expect(window.prompt("No default")).toBe("")
    window.alert("Heads up")
    stop()
    expect(reports.map(r => JSON.parse(r))).toEqual([
      { kind: "confirm", message: "Delete Row A?", answer: true },
      { kind: "prompt", message: "Your name?", answer: "anon" },
      { kind: "prompt", message: "No default", answer: "" },
      { kind: "alert", message: "Heads up", answer: null },
    ])
  })

  test("--dialog-text is what a prompt gets; dismiss answers Cancel", () => {
    armDialogsInPage("accept", "Sam", EVENT, OFF, 60_000)
    expect(window.prompt("Your name?", "anon")).toBe("Sam")
    armDialogsInPage("dismiss", null, EVENT, OFF, 60_000)
    expect(window.confirm("Really?")).toBe(false)
    expect(window.prompt("Your name?", "anon")).toBeNull()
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
    armDialogsInPage("accept", null, EVENT, OFF, 60_000)
    relayDialogsInPage(EVENT, OFF)
    window.confirm("one")
    disarmDialogsInPage(OFF)
    document.dispatchEvent(new CustomEvent(EVENT, { detail: "{}" }))
    expect(sent).toEqual([{ type: "interceptor_dialog", record: JSON.stringify({ kind: "confirm", message: "one", answer: true }) }])
  })
})

describe("the per-tab log", () => {
  test("keeps well-formed records per tab and hands them out once", () => {
    const log = createDialogLog()
    log.add(5, JSON.stringify({ kind: "confirm", message: "Delete?", answer: true }))
    log.add(5, "not json")
    log.add(5, JSON.stringify({ kind: "beforeunload", message: "x", answer: true }))
    log.add(6, JSON.stringify({ kind: "prompt", message: "Name?", answer: null }))
    expect(log.take(5)).toEqual([{ kind: "confirm", message: "Delete?", answer: true }])
    expect(log.take(5)).toEqual([])
    expect(log.take(6)).toEqual([{ kind: "prompt", message: "Name?", answer: null }])
  })

  test("a page cannot flood it", () => {
    const log = createDialogLog()
    for (let i = 0; i < 50; i++) log.add(1, JSON.stringify({ kind: "alert", message: `m${i}`, answer: null }))
    expect(log.take(1).length).toBe(20)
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

  test("--dialog and --dialog-text keep their values out of act's text argument", () => {
    // Flags written before the text must not leak their values into it.
    const norm = normalizeArgsSplit(["act", "e5", "--dialog", "accept", "--dialog-text", "Sam", "hello"])
    expect(norm.argv.slice(0, norm.positionalCount + 1)).toEqual(["act", "e5", "hello"])
    expect(norm.argv.slice(norm.positionalCount + 1)).toEqual(["--dialog", "accept", "--dialog-text", "Sam"])
  })
})
