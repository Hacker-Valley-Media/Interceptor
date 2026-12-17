// Hints fire on their triggers and not otherwise.
import { expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { hiddenThinHint, THIN_TEXT_CHARS } from "../cli/commands/compound"
const { isSubmittableField } = await import("../extension/src/content/actions/type")

test("a hidden page that rendered controls gets no hint (bench S8: 109 characters and a button)", () => {
  expect(hiddenThinHint({ success: true, data: "Trusted Input Lab Only a trusted click Trusted success: false", hidden: true } as never, 42, "[e1] button \"Trusted Gate\"")).toBeUndefined()
  expect(hiddenThinHint({ success: true, data: "", hidden: true } as never, 42, "")).toContain("tab keepalive 42")
  expect(hiddenThinHint({ success: true, data: "x".repeat(100), hidden: true } as never, 42)).toBeUndefined()
})

test("hidden tab with almost no text suggests keepalive with the tab id", () => {
  expect(hiddenThinHint({ success: true, data: "Videos", hidden: true } as never, 42)).toContain("interceptor tab keepalive 42")
  expect(hiddenThinHint({ success: true, data: "x".repeat(THIN_TEXT_CHARS), hidden: true } as never, 42)).toBeUndefined()
  expect(hiddenThinHint({ success: true, data: "Videos" }, 42)).toBeUndefined()
  // An ordinary short page in a hidden tab is not a lazy page (bench spa-lab: 345 characters).
  expect(hiddenThinHint({ success: true, data: "x".repeat(345), hidden: true } as never, 42)).toBeUndefined()
  expect(hiddenThinHint(undefined, 42)).toBeUndefined()
})

test("a search box or a field in a form with a submit control is submittable", () => {
  document.body.innerHTML = `
    <input id="s" type="search">
    <form><input id="f" name="q"><button>Go</button></form>
    <form><input id="n" name="q"></form>
    <form role="search"><input id="r"></form>
    <form><textarea id="t"></textarea><button>Send</button></form>
    <input id="lone">`
  const el = (id: string) => document.getElementById(id) as HTMLInputElement
  expect(isSubmittableField(el("s"))).toBe(true)
  expect(isSubmittableField(el("f"))).toBe(true)
  expect(isSubmittableField(el("n"))).toBe(false)
  expect(isSubmittableField(el("r"))).toBe(true)
  expect(isSubmittableField(el("t") as unknown as HTMLInputElement)).toBe(false)
  expect(isSubmittableField(el("lone"))).toBe(false)
})

// A hidden tab can be read before its page has anything on it; `open` and
// `read` wait for text on that tab and read again.
const { waitForHiddenText, HIDDEN_SHELL_WAIT_MS, HIDDEN_EMPTY_WAIT_MS } = await import("../cli/commands/compound")
const hiddenText = (data: string) => ({ success: true, data, hidden: true }) as never
const hiddenWait = (first: string, tree: string | undefined, later: string[] = []) => {
  const sent: string[] = []
  let reads = 0
  const started = Date.now()
  return waitForHiddenText({
    textResult: hiddenText(first), tree, deadline: Infinity,
    readText: async () => hiddenText(later[Math.min(reads++, later.length - 1)] ?? first),
    send: async action => { sent.push(action.type); return { success: true } },
  }).then(waitedMs => ({ waitedMs, reads, sent, elapsed: Date.now() - started }))
}

test("a hidden page with something on it is not delayed", async () => {
  // 109 characters and a button, 7 characters and a form, 30 characters and a link, text only.
  for (const [text, tree] of [["x".repeat(109), `[e1] button "Go"`], ["Sign in", `[e1] textbox "Email"`], ["All good Plain page. Next page", `[e1] link "Next"`], ["Videos", undefined], ["x".repeat(40), ""]] as const) {
    expect(await hiddenWait(text, tree)).toMatchObject({ waitedMs: 0, reads: 0, sent: [] })
  }
  // A tab that is showing reports no `hidden`, so an empty page there is just empty.
  expect(await waitForHiddenText({ textResult: { success: true, data: "" }, tree: "", deadline: Infinity, readText: async () => ({ success: true }), send: async () => ({ success: true }) })).toBe(0)
})

test("a hidden shell waits for its text, stops when it arrives, and never turns keep-alive on", async () => {
  const shell = await hiddenWait("", `[e1] button "Guide"`, ["", "", "Video one Video two"])
  expect(shell.reads).toBe(3)
  expect(shell.waitedMs).toBeGreaterThan(0)
  expect(shell.elapsed).toBeLessThan(HIDDEN_SHELL_WAIT_MS)
  expect(shell.sent).toEqual(["wait_stable"])

  const textOnly = await hiddenWait("", undefined, ["", "Feed"])
  expect(textOnly).toMatchObject({ reads: 2, sent: ["wait_stable"] })
})

test("the wait is bounded: 3 s for a shell with controls, 1.5 s for a page that drew nothing", async () => {
  const shell = await hiddenWait("", `[e1] button "Guide"`)
  expect(shell.elapsed).toBeGreaterThanOrEqual(HIDDEN_SHELL_WAIT_MS - 400)
  expect(shell.elapsed).toBeLessThan(HIDDEN_SHELL_WAIT_MS + 400)
  expect(shell.sent).toEqual([])
  const nothing = await hiddenWait("Loading", "")
  expect(nothing.elapsed).toBeGreaterThanOrEqual(HIDDEN_EMPTY_WAIT_MS - 400)
  expect(nothing.elapsed).toBeLessThan(HIDDEN_EMPTY_WAIT_MS + 400)
  // The command's own deadline cuts the wait short.
  const started = Date.now()
  await waitForHiddenText({ textResult: hiddenText(""), tree: "", deadline: Date.now() + 400, readText: async () => hiddenText(""), send: async () => ({ success: true }) })
  expect(Date.now() - started).toBeLessThan(700)
}, 10_000)

test("the wait keeps to its deadline, counts a failed poll as no text, and reports 0 when it never polled", async () => {
  // No poll starts after the deadline. One that is slow is awaited like any read, once, and nothing follows it.
  let slowReads = 0
  const slowSent: string[] = []
  let started = Date.now()
  await waitForHiddenText({ textResult: hiddenText(""), tree: "[e1] button", deadline: Date.now() + 350, readText: async () => { slowReads++; await Bun.sleep(700); return hiddenText("late") }, send: async action => { slowSent.push(action.type); return { success: true } } })
  expect(slowReads).toBe(1)
  expect(slowSent).toEqual([])
  expect(Date.now() - started).toBeLessThan(1300)
  // The stability wait is given only the time that is left, and none when too little is.
  const timeouts: number[] = []
  started = Date.now()
  await waitForHiddenText({ textResult: hiddenText(""), tree: "[e1] button", deadline: Date.now() + 900, readText: async () => hiddenText("Feed"), send: async action => { timeouts.push(action.timeout as number); await Bun.sleep(action.timeout as number); return { success: true } } })
  expect(timeouts.length).toBe(1)
  expect(timeouts[0]).toBeLessThanOrEqual(600)
  expect(Date.now() - started).toBeLessThan(1000)
  // A deadline already passed: no poll, and 0 so the caller keeps its first read.
  let reads = 0
  expect(await waitForHiddenText({ textResult: hiddenText(""), tree: "", deadline: Date.now() - 1, readText: async () => { reads++; return hiddenText("") }, send: async () => ({ success: true }) })).toBe(0)
  expect(reads).toBe(0)
  // Failed polls are not text: the wait runs on and never asks for stability.
  const sent: string[] = []
  started = Date.now()
  await waitForHiddenText({ textResult: hiddenText(""), tree: "", deadline: Infinity, readText: async () => ({ success: false, error: "tab went away" }), send: async action => { sent.push(action.type); return { success: true } } })
  expect(sent).toEqual([])
  expect(Date.now() - started).toBeGreaterThanOrEqual(HIDDEN_EMPTY_WAIT_MS - 400)
}, 10_000)

test("after the wait, a shell that still has no text gets a hint naming wait first; a small finished page gets none", () => {
  const shell = hiddenThinHint(hiddenText(""), 42, `[e1] button "Guide"`, 3000)
  expect(shell).toContain("has controls but no text after a 3.0 s wait")
  expect(shell).toContain(`interceptor wait --text`)
  expect(shell).toContain("interceptor tab keepalive 42")
  expect(shell?.startsWith("this tab is hidden")).toBe(true)
  expect(hiddenThinHint(hiddenText("Sign in"), 42, `[e1] textbox "Email"`, 3000)).toBeUndefined()
  expect(hiddenThinHint(hiddenText(""), 42, `[e1] button "Guide"`)).toBeUndefined()
  // No controls: the wording that names keep-alive, as before.
  expect(hiddenThinHint(hiddenText(""), 42, "", 1500)).toBe("this tab is hidden and returned only 0 characters of text; if the page renders lazily, run 'interceptor tab keepalive 42' and read again")
})

// `read` end to end with a stand-in transport: the second read stays on the tab
// the first one answered from, and a second read that fails does not replace a
// first one that worked.
test("read after a hidden wait stays on its tab and keeps a good first read", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    import { mock } from "bun:test"
    const transport = await import("./cli/transport.ts")
    const tabs = []
    let trees = 0, texts = 0
    mock.module("./cli/transport.ts", () => ({ ...transport, sendCommand: async (action, tabId) => {
      tabs.push(action.type + ":" + tabId)
      // No --tab was given: the daemon resolves the group's current tab, 7 at first and 9 later.
      const answered = tabId ?? (tabs.length <= 2 ? 7 : 9)
      if (action.type === "get_a11y_tree") return { result: ++trees === 1 ? { success: true, data: '[e1] button "Guide"', tabId: answered } : { success: false, error: "tab went away", tabId: answered } }
      if (action.type === "extract_text") return { result: { success: true, data: ++texts < 3 ? "" : "Video one", hidden: true, tabId: answered } }
      return { result: { success: true, tabId: answered } }
    } }))
    const { runRead } = await import("./cli/commands/compound.ts")
    await runRead(["read"])
    console.error("SENT " + tabs.join(" "))
  `], { cwd: new URL("..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe" })
  const spawned = Date.now()
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(await child.exited).toBe(0)
  // The text arrived on the third poll, about a second in. The command ends
  // then, not at the 3 s bound: a timer left pending once held it open until that.
  expect(Date.now() - spawned).toBeLessThan(2400)
  // The first tree is still printed although the second tree read failed; the text is the later one.
  expect(out).toContain('[e1] button "Guide"')
  expect(out).toContain("Video one")
  const sent = err.split("\n").find(line => line.startsWith("SENT "))!.split(" ").slice(1)
  // Only the first request leaves the tab to the daemon. The text, the polls,
  // the stability wait and the second read all name tab 7, the one that answered.
  expect(sent[0]).toBe("get_a11y_tree:undefined")
  expect(sent.slice(1).length).toBeGreaterThanOrEqual(5)
  expect(sent.slice(1).every(entry => entry.endsWith(":7"))).toBe(true)
}, 15_000)

// A JSON or plain-text reply is not waited for; every HTML page keeps the wait and its hints.
test("a plain document in a hidden tab is not waited for", async () => {
  const plain = (data: string) => ({ success: true, data, hidden: true, plainDocument: true })
  const mustNotRead = async () => { throw new Error("must not poll") }
  const started = Date.now()
  for (const data of ["", "OK", '{"ok":true}']) {
    expect(await waitForHiddenText({ textResult: plain(data), tree: "", deadline: Infinity, readText: mustNotRead as never, send: mustNotRead as never })).toBe(0)
  }
  expect(Date.now() - started).toBeLessThan(100)
})

test("a bare HTML page with a control and no text is still waited for and still gets its hint", async () => {
  const { hiddenThinHint } = await import("../cli/commands/compound")
  const waited = await hiddenWait("", `[e1] textbox`, ["", "", "late text from an onload handler"])
  expect(waited.waitedMs).toBeGreaterThan(0)
  expect(waited.reads).toBeGreaterThan(0)
  // Nothing arrived: the hint names the wait, as in 2.1.30.
  const still = await hiddenWait("", `[e1] textbox`, [""])
  expect(still.waitedMs).toBeGreaterThan(2000)
  expect(String(hiddenThinHint(hiddenText(""), 7, `[e1] textbox`, still.waitedMs))).toContain("has controls but no text after a")
}, 15_000)
