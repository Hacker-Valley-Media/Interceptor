import { expect, test } from "bun:test"
import { explainInvalidRef, formatFind, humanizeError } from "../cli/format"
import { normalizeArgsSplit } from "../cli/normalize"
import { pickTimeoutForAction, timeoutMessage, timeoutMessageConnected, INTERCEPTOR_TIMEOUT_MS } from "../cli/transport"
import { renderSkill } from "../scripts/gen-skills"

// Exercise the CLI entry point and both output streams with 2.1.31 content-script replies.
function refusal(...args: string[]) {
  const cli = `
    import { mock } from "bun:test"
    import { staleElementError } from "./extension/src/content/input-simulation"
    import { handleClick } from "./extension/src/content/actions/click"
    import { handleInputText } from "./extension/src/content/actions/type"
    import { handleExtractText } from "./extension/src/content/data/extract"
    import { handleDomScreenshot } from "./extension/src/content/dom-screenshot"
    import { handleRect } from "./extension/src/content/inspection/rect"
    const unexpected = () => process.exit(78)
    mock.module("./cli/daemon-spawn.ts", () => ({ ensureDaemon: async () => {}, startDaemon: unexpected }))
    const transport = await import("./cli/transport.ts")
    globalThis.window = globalThis
    globalThis.document = { querySelector: () => null, querySelectorAll: () => [] }
    globalThis.chrome = {
      tabs: { get: async id => ({ id, windowId: 1 }), captureVisibleTab: unexpected },
      windows: { get: async () => ({ state: "normal" }) },
      declarativeNetRequest: { updateSessionRules: async () => {}, getSessionRules: async () => [] },
      scripting: { executeScript: async ({ func, args }) => [{ result: await func(...args) }] },
      webNavigation: { getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url: "https://example.test" }] },
    }
    const bridge = await import("./extension/src/background/content-bridge")
    mock.module("./extension/src/background/content-bridge", () => ({ ...bridge, sendToContentScript: async (_, action) => {
      if (action.type === "extract_text" && !action.ref) return handleExtractText({ ref: "Maple" })
      if (action.type === "get_a11y_tree") return staleElementError(action, "read")
      if (action.type === "dom_screenshot") return handleDomScreenshot(action)
      if (action.type === "rect") return handleRect(action)
      const handler = { click: handleClick, input_text: handleInputText, extract_text: handleExtractText }[action.type]
      if (!handler) unexpected()
      return handler(action)
    } }))
    const { routeAction } = await import("./extension/src/background/router")
    const send = async (action, _tabId, contextId) => {
      if (!process.argv.includes("--json")) console.log("sent", action.type, action.ref)
      if (action.type === "screenshot" && !!action.no_fallback !== process.argv.includes("--no-fallback")) unexpected()
      if (contextId?.startsWith("cdp:")) return { result: { success: false, error: "stale element [Maple] \u2014 run interceptor state to refresh" } }
      return { result: await routeAction(action, 7) }
    }
    mock.module("./cli/transport.ts", () => ({ ...transport, sendCommand: send, sendCommandWs: send }))
    process.argv.splice(1, 0, "cli/index.ts")
    await import("./cli/index.ts")
  `
  // Let the batch child use the same fake daemon as a standalone command.
  const batch = args[0] === "run"
  const program = batch ? `
    import { mock } from "bun:test"
    mock.module("./cli/mcp/adapter", () => ({ selfPrefix: () => [process.execPath, "-e", ${JSON.stringify(cli)}, "--"] }))
    process.argv.splice(1, 0, "cli/index.ts")
    await import("./cli/index.ts")
  ` : cli
  const child = Bun.spawnSync([process.execPath, "-e", program, "--", ...args], {
    cwd: import.meta.dir + "/..", env: { ...process.env, INTERCEPTOR_NO_SKILLS_HINT: "1", INTERCEPTOR_CONTEXT: "" },
    stdin: batch ? Buffer.from("click Maple\n") : "ignore",
  })
  expect(child.exitCode, args.join(" ") + " " + child.stdout + child.stderr).toBe(1)
  return (child.stdout.toString() + child.stderr.toString()).trim()
}

for (const [cmd, action, verb, ...suffix] of [
  ["click", "click", "clicked"], ["type", "input_text", "typed", "Hello"], ["act", "click", "clicked"],
  ["read", "extract_text", "read", "--text-only"], ["read", "get_a11y_tree", "read", "--tree-only"],
  ["text", "extract_text", "read"],
]) {
  test(`${[cmd, ...suffix].join(" ")} distinguishes invalid targets from stale refs`, () => {
    for (const raw of ["Maple", "Trusted Gate", "table.wikitable", "[Maple]"]) {
      const error = refusal(cmd, raw, ...suffix)
      if (cmd === "text") {
        expect(error).toStartWith(`error: text got '${raw}' but requires an element ref`)
        continue
      }
      expect(error).toStartWith(`sent ${action} ${raw}\nerror: `)
      for (const part of [`'${raw}' is not an element ref.`, "e5", "without brackets", "role:name", 'interceptor find "<text>"', 'interceptor query "<css>"']) {
        expect(error).toContain(part)
      }
      expect(error).not.toContain("stale")
    }
    const prefix = cmd === "read" ? (action === "extract_text" ? "text: " : "tree: ") : ""
    const reason = action === "extract_text" ? "run interceptor state to refresh"
      : `it is no longer in the DOM, so nothing was ${verb}. Run 'interceptor read' for fresh refs.`
    expect(refusal(cmd, "e5", ...suffix)).toBe(`sent ${action} e5\nerror: ${prefix}stale element [e5] \u2014 ${reason}`)
  })
}

for (const cmd of ["screenshot", "ocr"]) {
  for (const flag of ["--ref", "--element"]) {
    test(`${cmd} ${flag} explains a refused DOM target in text and JSON without retrying`, () => {
      const flags = cmd === "screenshot" && flag === "--ref" ? ["--no-fallback"] : []
      const reply = JSON.parse(refusal(cmd, flag, "Maple", ...flags, "--json"))
      expect(reply.error).toStartWith("'Maple' is not an element ref.")
      expect(reply.error).toContain('interceptor find "<text>" or interceptor query "<css>"')
      expect(reply).toEqual({ success: false, error: reply.error, fallbackEligible: true })
      expect(refusal(cmd, flag, "Maple", ...flags)).toBe(`sent ${cmd} Maple\nerror: ${reply.error}`)
      expect(refusal(cmd, flag, "e5", ...flags)).toBe(`sent ${cmd} e5\nerror: stale element [e5] \u2014 run interceptor state to refresh`)
    })
  }

  test(`${cmd} keeps selector failures and CDP errors unchanged`, () => {
    expect(refusal(cmd, "--selector", "#save", "--ref", "Maple")).toBe(`sent ${cmd} Maple\nerror: selector not found: #save`)
    expect(refusal(cmd, "--ref", "Maple", "--context", "cdp:app")).toBe(`sent ${cmd} Maple\nerror: stale element [Maple] \u2014 run interceptor state to refresh`)
  })
}

test("pixel crop failures and positional OCR selectors keep their own errors", () => {
  expect(refusal("screenshot", "--pixel", "--ref", "Maple")).toBe("sent screenshot Maple\nerror: element not found for the pixel crop: element not found")
  expect(refusal("ocr", "Maple")).toBe("sent ocr undefined\nerror: selector not found: Maple")
})

test("eval and untargeted reads keep exact stale wording from the page", () => {
  const raw = "stale element [Maple] \u2014 run interceptor state to refresh"
  expect(refusal("eval", `throw new Error("${raw}")`)).toBe(`sent evaluate undefined\nerror: ${raw}`)
  expect(refusal("read", "--text-only")).toEndWith(`error: text: ${raw}`)
  expect(refusal("text")).toEndWith(`error: ${raw}`)
})

test("targeted JSON failures correct both copies of the refusal and preserve the envelope", () => {
  for (const args of [["click", "Maple"], ["type", "Maple", "Hello"], ["act", "Maple"], ["run", "-"]]) {
    const out = JSON.parse(refusal(...args, "--json"))
    const reply = args[0] === "run" ? JSON.parse(out.data.steps[0].stdout) : out
    expect(reply.error).toStartWith("'Maple' is not an element ref.")
    const suggestion = args[0] === "type" ? {} : { suggestion: expect.stringContaining("interceptor find") }
    expect(reply).toEqual({ success: false, error: reply.error, delivered: false,
      data: { diagnostics: { layer_tried: "content_script", reason: reply.error, ...suggestion } } })
    expect(JSON.stringify(out)).not.toContain("--trusted")
  }
})

test("a targeted frame refusal matches read with and without text", () => {
  for (const flags of [[], ["--tree-only"]]) {
    const plain = refusal("read", "Maple", ...flags, "--json")
    expect(plain).toContain("'Maple' is not an element ref.")
    expect(refusal("read", "Maple", "--include-frames", ...flags, "--json")).toBe(plain)
    expect(refusal("read", "Maple", "--include-frames", ...flags)).toEndWith("error: " + JSON.parse(plain).error)
  }
})

test("stale framed refs, copied tree lines, numeric indices and unrelated errors keep their wording", () => {
  for (const label of ["e2_7", "[e2_7]", "[e5] button Save", "5", "-1"]) {
    const raw = `stale element [${label}] \u2014 run interceptor state to refresh`
    const reply = { success: false, error: raw }
    expect(explainInvalidRef(reply, label)).toBe(false)
    expect(reply.error).toBe(raw)
    expect(humanizeError(raw)).toBe(raw)
  }
  const error = "stale element [e5] \u2014 it is no longer in the DOM, so nothing was clicked. Run 'interceptor read' for fresh refs."
  const diagnostics = { layer_tried: "content_script", reason: error, suggestion: "try: interceptor click --trusted e5" }
  for (const cmd of ["click", "act"]) {
    expect(refusal(cmd, "e5", "--json")).toBe(JSON.stringify({ success: false, error, delivered: false, data: { diagnostics } }, null, 2))
  }
  const unrelated = "stale element [Maple] in another application"
  expect(humanizeError(unrelated)).toBe(unrelated)
})

test("tab creation leaves five seconds before the daemon deadline", () => {
  for (const timeout of [undefined, 0, 5_000, 25_000, 60_000, 170_000, 180_000, 3_000_000_000]) {
    expect(pickTimeoutForAction({ type: "tab_create", timeout })).toBe(
      Math.min(175_000, Math.max(INTERCEPTOR_TIMEOUT_MS, 30_000, (timeout ?? 0) + 5_000)))
  }
  for (const message of [timeoutMessage, timeoutMessageConnected]) {
    const error = message("tab_create", 30_000)
    expect(error).toContain("tab may still open")
    expect(error).toContain("interceptor tab list")
    expect(error).not.toContain("interceptor read")
  }
})

// Record the delay armed before each fake socket writes its request.
test("open deadlines and old-router diagnostics over IPC and WebSocket", () => {
  const badFields = [
    { code: 7 }, { code: null }, { delivered: "false" }, { delivered: null }, { warning: 42 },
    { treeAdded: "line" }, { treeAdded: [42] }, { deliveryAttempted: false },
  ]
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { runOpen, runAct } from "./cli/commands/compound"
    const timer = globalThis.setTimeout
    let delay
    globalThis.setTimeout = (fn, ms, ...args) => {
      delay = ms
      return timer(fn, ms, ...args)
    }
    const error = "unknown action type: nav_status"
    const diagnostics = { layer_tried: "content_script", reason: error }
    let data = { diagnostics }, tabId = 7, fields = {}
    function reply(payload, transport) {
      const { id, action } = JSON.parse(payload)
      let result = { success: true, tabId: 7 }
      if (action.type === "tab_create") console.log("deadline", transport, delay)
      if (action.type === "nav_status") {
        console.log("nav", action.wait ? "act" : "open")
        result = { success: false, error, data, tabId, ...fields }
      }
      if (action.type === "get_a11y_tree") result.data = "page tree"
      if (action.type === "extract_text") result.data = "page text"
      return JSON.stringify({ id, result })
    }
    Bun.connect = async ({ socket }) => {
      socket.open({ end() {}, write(buffer) {
        const body = Buffer.from(reply(buffer.subarray(4).toString(), "ipc"))
        const header = Buffer.alloc(4)
        header.writeUInt32LE(body.length)
        queueMicrotask(() => socket.data(this, Buffer.concat([header, body])))
        return buffer.length
      } })
    }
    globalThis.WebSocket = class {
      constructor() { queueMicrotask(() => this.onopen()) }
      send(payload) { this.onmessage({ data: reply(payload, "ws") }) }
      close() {}
    }
    for (const ws of [false, true]) {
      await runOpen(["open", "https://example.test", "--no-wait"], 7, true, ws)
      await runOpen(["open", "https://example.test", "--timeout", "60000"], 7, true, ws)
      await runOpen(["open", "https://example.test", "--timeout", "180000", "--no-wait"], 7, true, ws)
      await runAct(["act", "e5"], 7, true, ws)
      tabId = undefined
      await runAct(["act", "e5"], 7, true, ws)
      tabId = 7
    }
    console.error("malformed replies")
    tabId = "7"
    for (const ws of [false, true]) await runAct(["act", "e5"], 7, true, ws)
    tabId = 7
    for (data of [{ diagnostics, inFlight: true }, { diagnostics: { ...diagnostics, reason: "wrong" } },
      { diagnostics: { ...diagnostics, layer_tried: "other" } }, { diagnostics: { ...diagnostics, extra: true } }]) {
      await runAct(["act", "e5"], 7, true)
    }
    for (const ws of [false, true]) for (data of [undefined, { diagnostics }]) {
      for (fields of [{}, { code: "legacy", delivered: false, warning: "old", treeAdded: ["line"] }, ...${JSON.stringify(badFields)}]) {
        console.error("field case", ws, !!data, JSON.stringify(fields))
        await runAct(["act", "e5"], 7, true, ws)
      }
    }
  `], { cwd: import.meta.dir + "/..", timeout: 10_000, env: { ...process.env, INTERCEPTOR_TIMEOUT: "15000" } })
  const [original, ...cases] = child.stderr.toString().split("field case")
  const [old, malformed] = original.split("malformed replies")
  const out = child.stdout.toString()
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  expect(out.match(/nav open/g)).toHaveLength(2)
  expect(out.match(/nav act/g)).toHaveLength(10 + 4 * (2 + badFields.length))
  expect(out).toContain("page tree")
  expect(old).not.toContain("navigation check got no answer")
  expect(malformed.match(/navigation check got no answer/g)).toHaveLength(6)
  expect(cases).toHaveLength(4 * (2 + badFields.length))
  for (const [i, result] of cases.entries()) {
    const valid = i % (2 + badFields.length) < 2
    expect(result.match(/navigation check got no answer/g) ?? [], result).toHaveLength(valid ? 0 : 1)
  }
  expect(out.match(/^deadline .*$/gm)).toEqual([
    "deadline ipc 30000", "deadline ipc 65000", "deadline ipc 175000",
    "deadline ws 30000", "deadline ws 65000", "deadline ws 175000",
  ])
}, 15_000)

test("borrowed verbs get pointers and no aliases", () => {
  for (const [word, pointer] of [
    ["snapshot", "read"], ["nav", "open <url>"], ["goto", "open <url>"], ["browse", "open <url>"],
    ["press", "keys"], ["fill", "type"], ["eval_js", "eval"], ["evaluate", "eval"],
  ]) {
    const error = refusal(word)
    expect(error).toContain("unknown command '" + word + "'")
    expect(error).toContain("interceptor " + pointer)
  }
  for (const word of ["nowhere", "constructor", "__proto__", "toString"]) {
    expect(refusal(word)).toBe("error: unknown command '" + word + "'. Run 'interceptor help' for usage.")
  }
})

test("find only adds help on a miss or a truncated header", () => {
  const text = { total: 1, returned: 1, matches: [{ start: 3, matchedText: "Maple", snippet: "Maple" }] }
  const elements = { total: 1, returned: 1, matches: [{ refId: "e5", role: "button", name: "Maple", score: 42 }] }
  const none = { total: 0, returned: 0, matches: [] }
  expect(formatFind({ text, elements })).toBe('TEXT (1/1)\n- [3] Maple\n\nELEMENTS (1/1)\n- [e5] button "Maple" score=42')
  expect(formatFind({ text })).toBe("TEXT (1/1)\n- [3] Maple")
  expect(formatFind({ text: none, elements: none })).not.toContain("interceptor query")
  expect(formatFind({ text, elements: none })).toContain('interceptor query "<css>"')
  const truncated = formatFind({ text: { ...text, total: 2, truncated: true }, elements: { ...elements, total: 3, truncated: true } })
  expect(truncated).toMatch(/^TEXT .*--limit N/m)
  expect(truncated).toMatch(/^ELEMENTS .*--limit N/m)
})

test("monitor export rejects --full with the replayable flag", () => {
  expect(() => normalizeArgsSplit(["monitor", "export", "id", "--full"])).toThrow(/--full.*run.*monitor export <id> --plan/)
  expect(() => normalizeArgsSplit(["monitor", "start", "--full"])).toThrow(/unknown flag.*monitor/)
  expect(normalizeArgsSplit(["monitor", "export", "id", "--plan"]).argv).toContain("--plan")
})

test("the shipped browser card teaches bare refs, nested scrolling and when to stop", () => {
  const card = renderSkill("interceptor-browser", "darwin").get("SKILL.md")!.toString()
  expect(Buffer.byteLength(card)).toBeLessThanOrEqual(12_300)
  expect(card).toContain("without brackets")
  expect(card).toMatch(/interceptor query [^\n]+\ninterceptor scroll e\d+/)
  expect(card).toContain("If `act` printed the fact you need, stop. `act` on the same page prints what changed and no tree")
  expect(card).toContain("Know the next few steps? Send them in one call.")
  expect(card).toContain("`read` again only if it does not show the fact.")
})
