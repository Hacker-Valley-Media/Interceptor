import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

// Isolate transport mocks from other CLI tests in the same Bun process.
function act(scenario: string, ...args: string[]) {
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test"
    const scenario = ${JSON.stringify(scenario)}
    const transport = await import("./cli/transport.ts")
    let trees = 0, polls = 0, waits = 0
    const sent = []
    mock.module("./cli/transport.ts", () => ({ ...transport, sendCommand: async (a, id) => {
      const tabId = id ?? (sent.length ? 9 : 7)
      sent.push([a.type, tabId, a.frameId, a.wait, a.withPage, a.timeout])
      const result = { success: true, tabId }
      if (a.type === "dialog_arm" && scenario !== "failed") result.data = { armed: a.policy, id: "arm-1", ...(a.match && scenario !== "old-extension" ? { match: true } : {}) }
      if (a.type === "dialog_collect") {
        if (scenario === "lost") throw Error("collection failed")
        result.data = { dialogs: [] }
        sent.at(-1).push(a.id)
        if (scenario.startsWith("asked")) result.data = { dialogs: [{ kind: "confirm", message: "Delete invoice 1042?", answer: true }] }
        if (scenario === "asked-many") result.data.more = 5
        if (scenario === "asked-cleanup") result.data.cleanup = "cannot reach the page"
        if (scenario.includes("replaced")) result.data.pageReplaced = true
      }
      if (a.type === "click" && (scenario === "failed" || scenario.endsWith("-failed"))) throw Error("delivery unknown")
      if (a.type === "nav_status") {
        polls++
        if (a.wait !== undefined) waits++
        // The extension always says whether a navigation is under way.
        result.data = { inFlight: false, navigated: false }
        if (scenario === "bare") delete result.data
        if (scenario === "empty") result.data = {}
        if (scenario === "list") result.data = []
        if (scenario === "partial") result.data = { status: 200 }
        // A malformed envelope: success is the text "false", which is truthy.
        if (scenario === "falsetext") return { result: { success: "false", data: { inFlight: false, navigated: false } } }
        if (scenario === "unanswered") throw Error("timeout: no response for 'nav_status' after 15s.")
        // The same after the whole wait has gone by (the clock is moved, not waited out).
        if (scenario === "waited-out") { const now = Date.now; Date.now = () => now() + 15_000; throw Error("timeout: no response for 'nav_status' after 15s.") }
        if (scenario === "disconnected") return { result: { success: false, error: "native port disconnected" } }
        if (scenario === "silent") return { result: { success: false } }
        // The extension's other ways of saying the request was never answered.
        if (scenario === "exttimeout") return { result: { success: false, error: "extension timeout" } }
        if (scenario === "queuefull") return { result: { success: false, error: "message queue full — daemon not connected" } }
        if (scenario === "duplicate") return { result: { success: false, error: "duplicate request ID" } }
        // The extension answered and refused, with a reason of its own. Its dispatcher puts the tab's id on the reply.
        const refusal = { result: { success: false, error: "the tab's frame is not available", tabId } }
        if (scenario === "refused") return refusal
        // Refused on the second check only, after a normal first answer; and refused first, then a navigation on the second.
        if (scenario === "refused-late" && waits > 1) return refusal
        if (scenario === "refused-then-navigated") { if (waits === 1) return refusal; result.data = { inFlight: false, navigated: true } }
        // Refused first; the second waited check then finds a navigation under way, or the daemon's deadline passes.
        if (scenario === "refused-then-pending") { if (waits === 1) return refusal; result.data = { inFlight: true, navigated: false } }
        if (scenario === "refused-then-timedout") { if (waits === 1) return refusal; result.data = { inFlight: false, navigated: false, timedOut: true } }
        // A valid answer that also carries fields the CLI uses for its own outcome.
        if (scenario === "reserved") result.data = { inFlight: false, navigated: false, unchecked: "bogus", unanswered: "bogus", waitFailed: "bogus", refused: "bogus" }
        // A routing code beside an otherwise valid answer or beside the old extension's reply: not the CLI's business either way.
        if (scenario === "code-with-answer") return { result: { ...result, data: { inFlight: false, navigated: false }, code: "target_gone" } }
        if (scenario === "refused-empty") return { result: { success: false, error: "  ", tabId } }
        if (scenario === "refused-withdata") return { result: { success: false, error: "the tab's frame is not available", data: { inFlight: false }, tabId } }
        // The same words with no tab id on the reply: not the dispatcher's reply for this tab.
        if (scenario === "refused-notab") return { result: { success: false, error: "the tab's frame is not available" } }
        // The daemon's own failures: its deadline passed, it is stopping, or it could not route the request.
        if (scenario === "daemon-timeout") return { result: { success: false, error: "timeout" } }
        if (scenario === "daemon-timeout-tab") return { result: { success: false, error: "timeout", tabId } }
        if (scenario === "daemon-stopping") return { result: { success: false, error: "daemon shutting down", tabId } }
        if (scenario === "daemon-code") return { result: { success: false, code: "target_gone", error: "context 'chrome' not found", tabId } }
        // The extension's never-answered texts, even with a tab id.
        if (scenario === "disconnected-tab") return { result: { success: false, error: "native port disconnected", tabId } }
        // Answers that say success and are not answers: a fact in the wrong type, or the second boolean missing.
        if (scenario === "navstring") result.data = { inFlight: false, navigated: "false" }
        if (scenario === "onlyinflight") result.data = { inFlight: false }
        if (scenario === "statusstring") result.data = { inFlight: false, navigated: false, status: "404" }
        if (scenario === "errorpagestring") result.data = { inFlight: false, navigated: true, errorPage: "yes" }
        if (scenario === "oldext") return { result: { success: false, error: "unknown action type: nav_status" } }
        // The old extension's error text inside a reply that is not its reply.
        if (scenario === "oldtext-truthy") return { result: { success: "false", error: "unknown action type: nav_status", data: { inFlight: true } } }
        if (scenario === "oldtext-nosuccess") return { result: { error: "unknown action type: nav_status" } }
        if (scenario === "oldtext-withdata") return { result: { success: false, error: "unknown action type: nav_status", data: { inFlight: true } } }
        if (scenario === "oldtext-thrown") throw Error("unknown action type: nav_status")
        if (scenario === "oldtext-upper") return { result: { success: false, error: "UNKNOWN ACTION TYPE: NAV_STATUS" } }
        if (scenario === "oldtext-spaced") return { result: { success: false, error: " unknown action type: nav_status " } }
        if (scenario === "oldtext-nulldata") return { result: { success: false, error: "unknown action type: nav_status", data: null } }
        // An extension from before withPage: the record carries the status, the reads carry nothing.
        if (scenario === "oldnav404") result.data = { inFlight: false, navigated: true, status: 404, url: "https://a.test/missing" }
        if (scenario === "otherunknown") return { result: { success: false, error: "relay said: unknown action type: nav_status_v2" } }
        if (["waited404", "split", "nostatus"].includes(scenario)) result.data = { inFlight: false, navigated: true }
        // A status sitting in the navigation answer that must not be lent to a read that names its own page.
        if (scenario === "nostatus") Object.assign(result.data, { status: 500, url: "https://a.test/other" })
        if (scenario === "pending" || (scenario === "late" && waits > 1)) result.data = { navigated: true, inFlight: true }
        // The wait ended at its deadline with the tab still moving; what it shows by now is not this wait's page.
        if (scenario === "timedout") result.data = { inFlight: false, navigated: false, timedOut: true, netError: "net::ERR_CONNECTION_REFUSED", errorPage: true }
      }
      if (a.type === "diff") result.data = ["waited404", "split", "nostatus", "oldnav404", "fast404", "fast404-oldext"].includes(scenario) ? undefined : { added: [], changed: [], removed: [] }
      if (a.type === "extract_text") {
        result.data = "text of the page the action led to"
        if (["waited404", "fast404"].includes(scenario)) Object.assign(result, { httpStatus: 404, pageUrl: "https://a.test/missing", pageId: 2 })
        if (scenario === "split") Object.assign(result, { httpStatus: 200, pageUrl: "https://a.test/b", pageId: 3 })
        if (scenario === "nostatus") Object.assign(result, { pageUrl: "https://a.test/missing", pageId: 2 })
      }
      if (a.type === "get_a11y_tree") {
        // The first read loses its message channel (the page was replaced under it); the one after the quiet wait works.
        if (scenario === "channel-lost" && trees === 0) { trees++; return { result: { success: false, error: "The message port closed before a response was received." } } }
        if (scenario === "late-tree-fails" && trees === 1) { trees++; return { result: { success: false, error: "timeout: no response for 'get_a11y_tree' after 15s." } } }
        result.data = "old tree"
        if (["waited404", "nostatus", "same404", "fast404"].includes(scenario)) Object.assign(result, { httpStatus: 404, pageUrl: "https://a.test/missing", pageId: 2 })
        if (scenario === "split") Object.assign(result, { httpStatus: 500, pageUrl: "https://a.test/a", pageId: 2 })
        if (scenario.startsWith("hidden")) Object.assign(result, { pageUrl: "https://a.test/", pageId: 2, hidden: true })
        // What the page's own late timer adds, once it has run.
        if (scenario === "hidden-late" && sent.some(([type]) => type === "late_timers")) { result.data = '[e9] button "Undo"'; return { result } }
        result.treeAdded = ++trees === 1 && scenario === "aria" ? ['[e2] button "More options"'] : []
      }
      return { result }
    } }))
    const { runAct } = await import("./cli/commands/compound.ts")
    process.on("exit", () => console.error(JSON.stringify(sent)))
    await runAct(${JSON.stringify(["act", ...args])}, undefined, scenario !== "aria" && !scenario.startsWith("asked"))
  `], { cwd: fileURLToPath(new URL("..", import.meta.url)) })
  const err = child.stderr.toString().trim().split("\n")
  return { code: child.exitCode, out: child.stdout.toString(), sent: JSON.parse(err.at(-1)!), err: err.slice(0, -1).join("\n") }
}

test("dialog action and cleanup follow the armed tab and frame even when delivery fails", () => {
  for (const scenario of ["ok", "failed"]) {
    const result = act(scenario, "e4_1", "--dialog", "accept", "--no-read")
    expect(result.sent.map((step: unknown[]) => step.slice(0, 3))).toEqual([["dialog_arm", 7, 4], ["click", 7, 4], ["dialog_collect", 7, 4]])
    expect(result.code).toBe(scenario === "ok" ? 0 : 1)
  }
})

test("a click that changed nothing in a hidden tab waits for the page's late timers before the last look, and no other one does", () => {
  const steps = (scenario: string, ...args: string[]) => act(scenario, "e1", ...args).sent.map((step: unknown[]) => step[0])
  const once = steps("hidden").filter((type: unknown) => type === "late_timers")
  expect(once).toHaveLength(1)
  // Before the second look at the navigation, which such a timer can have started.
  const all = steps("hidden")
  expect(all.indexOf("late_timers")).toBeGreaterThan(all.indexOf("get_a11y_tree"))
  expect(all.lastIndexOf("nav_status")).toBeGreaterThan(all.indexOf("late_timers"))
  expect(all.lastIndexOf("get_a11y_tree")).toBeGreaterThan(all.indexOf("late_timers"))
  expect(act("hidden-late", "e1").out).toContain("Undo")
  // A tab that is showing, an extension that does not say, a change that is there already, and no read at all.
  for (const [scenario, ...args] of [["ok"], ["aria"], ["pending"], ["hidden", "--no-read"]]) expect(steps(scenario, ...args), scenario).not.toContain("late_timers")
})

test("--dialog-match needs --dialog and words, and an extension that would ignore it is not used", () => {
  for (const args of [["--dialog-match", "Delete row"], ["--dialog", "accept", "--dialog-match", ""], ["--dialog", "accept", "--dialog-match", "  "], ["--dialog", "dismiss", "--dialog-match"], ["--dialog", "accept", "--dialog-match", "--no-read"]]) {
    const result = act("ok", "e1", ...args)
    expect(result.sent).toEqual([])
    expect(result.code).toBe(1)
    expect(result.out).toContain("act --dialog-match <text> names the one dialog to answer")
  }
  const sent = (scenario: string) => act(scenario, "e1", "--dialog", "accept", "--dialog-match", "Delete row", "--no-read")
  expect(sent("ok").sent.map((step: unknown[]) => step[0])).toEqual(["dialog_arm", "click", "dialog_collect"])
  const old = sent("old-extension")
  expect(old.sent.map((step: unknown[]) => step[0])).toEqual(["dialog_arm", "dialog_collect"])
  expect(old.sent.at(-1)!.at(-1)).toBe("arm-1")
  expect(old.code).toBe(1)
  expect(old.out).toContain("would answer every dialog, so nothing was clicked or typed")
})

test("type, submit, wait and read stay on one tab even without a dialog", () => {
  const result = act("aria", "e1", "hello", "--submit")
  expect(result.sent[0].slice(0, 3)).toEqual(["input_text", 7, null])
  expect(result.sent[1].slice(0, 3)).toEqual(["submit_form", 7, null])
  expect(result.sent.every((step: unknown[]) => step[1] === 7)).toBe(true)
})

test("a failed collection cannot become a claim that no dialogs appeared", () => {
  const result = act("lost", "e1", "--dialog", "accept", "--no-read")
  expect(result.out).toContain("collection failed")
  expect(result.out).not.toContain('"dialogs": []')
})

test("a failed action still reports the dialogs it answered, in text and in --json", () => {
  const text = act("asked-failed", "e1", "--dialog", "accept")
  expect(text.code).toBe(1)
  expect(text.err).toContain('confirm "Delete invoice 1042?" answered OK')
  expect(text.err).toContain("Delivery is unverified")
  // The page was replaced under the action: with --json, that and whatever was answered are in the data.
  const json = JSON.parse(act("replaced-failed", "e1", "--dialog", "accept").out)
  expect(json).toMatchObject({ success: false, data: { dialogs: [], pageReplaced: true } })
  // Nothing was asked and nothing replaced: the failure reads as it did.
  expect(JSON.parse(act("failed", "e1", "--dialog", "accept").out).data).toBeUndefined()
})

test("the dialog report says what it left out, what it could not clean up, and that the page it was set on is gone", () => {
  const many = act("asked-many", "e1", "--dialog", "accept", "--no-read")
  expect(many.out).toContain('confirm "Delete invoice 1042?" answered OK\n… 5 more, not listed')
  const cleanup = act("asked-cleanup", "e1", "--dialog", "accept")
  expect(cleanup.out).toContain('confirm "Delete invoice 1042?" answered OK')
  expect(cleanup.err).toContain("warning: Dialog cleanup unverified: cannot reach the page. Check the page before retrying.")
  expect(JSON.parse(act("replaced", "e1", "--dialog", "accept").out).data).toMatchObject({ dialogs: [], pageReplaced: true })
  // An ordinary report carries none of the three.
  expect(JSON.parse(act("ok", "e1", "--dialog", "accept", "--no-read").out).data).toEqual({ action: "ok", dialogs: [] })
})

test("a dialog that was answered and a page that was then replaced are both reported, when the action worked and when it did not", () => {
  const both = 'confirm "Delete invoice 1042?" answered OK\nthe page was replaced; any dialog on the new page was not answered'
  expect(act("asked-replaced", "e1", "--dialog", "accept", "--no-read").out).toContain(both)
  expect(act("asked-replaced", "e1", "--dialog", "accept").out).toContain(both)
  expect(act("asked-replaced-failed", "e1", "--dialog", "accept").err).toContain(both)
})

test("the report is collected with the id its own arming returned; an extension that returns none is sent none", () => {
  const collected = (scenario: string) => act(scenario, "e1", "--dialog", "accept", "--no-read").sent.find((s: unknown[]) => s[0] === "dialog_collect")!.at(-1)
  expect(collected("ok")).toBe("arm-1")
  expect(collected("failed")).toBeNull()
})

test("act reports a new aria-only control before another read consumes the change", () => {
  const result = act("aria", "e1")
  expect(result.out).toContain('[e2] button "More options"')
  expect(result.out).not.toContain("no visible changes")
})

test("pending navigation never returns a stale tree, including the late check", () => {
  for (const scenario of ["pending", "late"]) {
    const result = act(scenario, "e1")
    expect(JSON.parse(result.out).data).toMatchObject({ action: "delivered", verified: false })
    expect(result.out).not.toContain("old tree")
    expect(result.out).toContain("navigation")
  }
})

test("the HTTP note is for a page the action was waited onto, and it is the status that page's own read reports", () => {
  const waited = act("waited404", "e1")
  expect(waited.err).toContain("warning: the page answered HTTP 404")
  // Both reads of the new page ask the page about itself.
  expect(waited.sent.filter((step: unknown[]) => step[0] === "get_a11y_tree" || step[0] === "extract_text").every((step: unknown[]) => step[4] === true)).toBe(true)
  // A read that names its page and reports no status has none: nothing is borrowed for it, though the
  // navigation answer here carries a 500.
  const nostatus = act("nostatus", "e1")
  expect(nostatus.err).not.toContain("HTTP")
  // Both reads were made, and both asked the page about itself.
  expect(nostatus.sent.filter((step: unknown[]) => step[0] === "get_a11y_tree" || step[0] === "extract_text").map((step: unknown[]) => [step[0], step[4]])).toEqual([["get_a11y_tree", true], ["extract_text", true]])
  expect(waited.sent.filter((step: unknown[]) => step[0] === "get_a11y_tree" || step[0] === "extract_text").map((step: unknown[]) => step[0])).toEqual(["get_a11y_tree", "extract_text"])
  // The same page, not waited onto: no note, even though it answered 404.
  expect(act("same404", "e1").err).not.toContain("HTTP 404")
  expect(act("ok", "e1").err).not.toContain("warning")
})

test("a new page that finished before the first check reports its own HTTP status", () => {
  const fast = act("fast404", "e1")
  expect(fast.err).toContain("warning: the page answered HTTP 404")
  expect(fast.sent.filter((step: unknown[]) => step[0] === "nav_status").length).toBe(1)
  // An extension that names no document in its reads keeps the old rule: no note without a navigation it waited for.
  expect(act("fast404-oldext", "e1").err).not.toContain("HTTP")
})

test("a tree and a text from two documents are reported as such, with neither one's status", () => {
  const result = act("split", "e1")
  expect(result.err).toContain("the page changed while it was being read")
  expect(result.err).not.toMatch(/HTTP \d\d\d/)
})

// Every way a waited navigation check can come back without being an answer: thrown, dropped, refused by the
// extension or by the daemon, with or without a tab id or a routing code, malformed in each field.
const NON_ANSWERS = ["unanswered", "disconnected", "disconnected-tab", "exttimeout", "queuefull", "duplicate", "daemon-timeout", "daemon-timeout-tab", "daemon-stopping", "daemon-code", "silent", "refused", "refused-empty", "refused-withdata", "refused-notab", "bare", "empty", "list", "partial", "navstring", "onlyinflight", "statusstring", "errorpagestring", "falsetext", "otherunknown", "oldtext-truthy", "oldtext-nosuccess", "oldtext-withdata", "oldtext-thrown", "oldtext-upper", "oldtext-spaced", "oldtext-nulldata"]
const NOTE = "note: the navigation check got no answer ("

test("a waited navigation check that is not an answer: the page is read as 2.1.30 read it, and one note says the check got no answer", () => {
  // Callers have long worked from the read that follows a failed check, so the read is kept and the failure is said.
  for (const scenario of NON_ANSWERS) {
    const result = act(scenario, "e1")
    expect(result.code).toBe(0)
    expect(result.out).toContain("old tree")
    expect(result.out).not.toContain("could not be checked")
    expect(result.out).not.toContain("has not settled")
    expect(result.sent.some((step: unknown[]) => step[0] === "diff")).toBe(true)
    expect(result.sent.some((step: unknown[]) => step[0] === "get_a11y_tree")).toBe(true)
    // The two waited checks act always makes when nothing changed, and no other: nothing is asked again without a wait.
    expect(result.sent.filter((step: unknown[]) => step[0] === "nav_status").map((step: unknown[]) => typeof step[3] === "number")).toEqual([true, true])
    // Both failed; the note is printed once.
    expect(result.err.split(NOTE).length).toBe(2)
    expect(result.err).toContain("this may still be the page from before the action")
  }
  // The note carries the failure's own reason.
  expect(act("disconnected", "e1").err).toContain(NOTE + "native port disconnected)")
  expect(act("refused", "e1").err).toContain(NOTE + "the tab's frame is not available)")
  // Failed on the second waited check only, and failed first with a navigation reported by the second: one note, and the page.
  for (const scenario of ["refused-late", "refused-then-navigated"]) {
    const result = act(scenario, "e1")
    expect(result.out).toContain("old tree")
    expect(result.err.split(NOTE).length).toBe(2)
  }
  // Failed first and read; the second waited check then answers that a navigation is under way or that its wait
  // ran out: that outcome is reported, and the note about the first is not lost.
  for (const scenario of ["refused-then-pending", "refused-then-timedout"]) {
    const result = act(scenario, "e1")
    expect(JSON.parse(result.out).data.note).toContain("has not settled")
    expect(result.err.split(NOTE).length).toBe(2)
  }
}, 120_000)

test("a navigation check that used up its whole wait is not asked a second time", () => {
  const result = act("waited-out", "e1")
  expect(result.code).toBe(0)
  expect(result.out).toContain("old tree")
  expect(result.sent.filter((step: unknown[]) => step[0] === "nav_status").length).toBe(1)
  expect(result.sent.filter((step: unknown[]) => step[0] === "get_a11y_tree").length).toBe(1)
  expect(result.err.split(NOTE).length).toBe(2)
})

test("a late re-read that fails is reported as delivered and not verified, with no tree", () => {
  const result = act("late-tree-fails", "e1")
  expect(result.code).toBe(0)
  expect(JSON.parse(result.out).data).toMatchObject({ action: "delivered", verified: false })
  expect(result.out).not.toContain("old tree")
})

test("a check that answered prints no such note, whatever else its reply carries; an extension too old to know the question is read silently", () => {
  // Fields the CLI uses for its own outcome, or a routing code, beside a valid answer: none of them reaches the outcome.
  for (const scenario of ["plain", "reserved", "code-with-answer", "oldext"]) {
    const result = act(scenario, "e1")
    expect(result.code).toBe(0)
    expect(result.out).toContain("old tree")
    expect(result.out).not.toContain("could not be checked")
    expect(result.err).not.toContain(NOTE)
  }
})

test("a navigation wait that timed out is followed by no read: no diff, no tree, no text, whatever else the answer carries", () => {
  const result = act("timedout", "e1")
  const data = JSON.parse(result.out).data
  expect(data).toMatchObject({ action: "delivered", verified: false })
  expect(data.note).toContain("has not settled")
  expect(result.out).not.toContain("old tree")
  expect(result.sent.filter((s: unknown[]) => ["diff", "get_a11y_tree", "extract_text"].includes(s[0] as string))).toEqual([])
})

test("--timeout is a whole number of milliseconds or nothing is sent", () => {
  for (const bad of ["oops", "", "-5", "20ms", "-0.5", "1e4", "1e309", "0x10", "5.5", " 5"]) {
    const result = act("ok", "e1", "--timeout", bad)
    expect(result.code).toBe(1)
    expect(result.out + result.err).toContain("act --timeout takes a whole number of milliseconds; nothing was sent")
    expect(result.sent).toEqual([])
  }
  expect(act("ok", "e1", "--timeout", "3000").code).toBe(0)
  // Every --timeout given is checked: a malformed one behind a good one sends nothing either.
  for (const args of [["--timeout", "100", "--timeout", "20ms"], ["--timeout=10", "--timeout=oops"], ["--timeout", "10", "--timeout"], ["--timeout", "--timeout"], ["--until", "Done", "--timeout", "50", "--timeout=1e3"]]) {
    const result = act("ok", "e1", ...args)
    expect(result.code).toBe(1)
    expect(result.out + result.err).toContain("act --timeout takes a whole number of milliseconds; nothing was sent")
    expect(result.sent).toEqual([])
  }
  // Any whole number of milliseconds is one, however it is written; the waits have their own cap.
  // (What is checked is the number the CLI sends. With the transport mocked this says nothing of how long the page is then waited for.)
  for (const [value, used] of [["0000001000", 1000], ["1000000000", 170_000], ["0", 0], ["9007199254740991", 170_000], ["9007199254740992", 170_000], ["9".repeat(400), 170_000]] as const) {
    const result = act("ok", "e1", "--timeout", value)
    expect(result.code).toBe(0)
    expect(result.sent.find((s: unknown[]) => s[0] === "wait_stable")![5]).toBe(used)
  }
  // Another flag's value is that flag's: a dialog text of "--timeout" is a text, and the real timeout is used.
  const text = act("ok", "e1", "--timeout", "20", "--dialog", "accept", "--dialog-text=--timeout")
  expect(text.code).toBe(0)
  expect(text.sent.find((s: unknown[]) => s[0] === "wait_stable")![5]).toBe(20)
  // A huge second one behind a small first: both are whole numbers, and the first is used.
  const huge = act("ok", "e1", "--timeout", "20", "--timeout=9007199254740992")
  expect(huge.code).toBe(0)
  expect(huge.sent.find((s: unknown[]) => s[0] === "wait_stable")![5]).toBe(20)
  // Two good ones: accepted, and the first is used, as before.
  const twice = act("ok", "e1", "--timeout", "3000", "--timeout", "4000")
  expect(twice.code).toBe(0)
  expect(twice.sent.find((s: unknown[]) => s[0] === "wait_stable")![5]).toBe(3000)
})

test("an extension from before withPage: act's HTTP note comes from its navigation record, as in 2.1.30", () => {
  const result = act("oldnav404", "e1")
  expect(result.code).toBe(0)
  expect(result.err).toContain("the page answered HTTP 404")
})

test("the quiet waits after a navigation are capped like the others", () => {
  const long = act("waited404", "e1", "--timeout", "200000")
  const quiet = long.sent.filter((s: unknown[]) => s[0] === "wait_stable")
  expect(quiet.length).toBeGreaterThanOrEqual(2) // before the navigation check, and after the navigation
  for (const step of quiet) expect(step[5]).toBe(170_000)
})

test("the quiet wait after a read that lost its message channel is capped too", () => {
  const long = act("channel-lost", "e1", "--timeout", "200000")
  expect(long.code).toBe(0)
  expect(long.out).toContain("old tree")
  const quiet = long.sent.filter((s: unknown[]) => s[0] === "wait_stable")
  expect(quiet.length).toBeGreaterThanOrEqual(2) // before the navigation check, and after the lost channel
  for (const step of quiet) expect(step[5]).toBe(170_000)
})

test("the waits after an action are never asked to outlast the daemon's own limit", () => {
  const long = act("ok", "e1", "--timeout", "200000", "--until", "Done")
  for (const step of long.sent.filter((s: unknown[]) => s[0] === "nav_status")) expect(step[3]).toBe(170_000)
  // Every wait the command asks for, the page going quiet included.
  expect(long.sent.filter((s: unknown[]) => s[0] === "wait_stable").length).toBeGreaterThan(0)
  for (const step of long.sent.filter((s: unknown[]) => typeof s[5] === "number")) expect(step[5]).toBeLessThanOrEqual(170_000)
  for (const step of long.sent.filter((s: unknown[]) => typeof s[3] === "number")) expect(step[3]).toBeLessThanOrEqual(170_000)
  expect(long.sent.find((s: unknown[]) => s[0] === "wait_condition")![5]).toBe(170_000)
  for (const step of act("ok", "e1").sent.filter((s: unknown[]) => s[0] === "nav_status")) expect(step[3]).toBe(10_000)
  // The iframe case keeps 2.1.30's contract: the --until text is looked for in the top frame.
  expect(act("ok", "e4_1", "--until", "Done").sent.find((s: unknown[]) => s[0] === "wait_condition")![2] ?? null).toBeNull()
})
