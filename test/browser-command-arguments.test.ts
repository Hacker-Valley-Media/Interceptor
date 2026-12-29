import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { formatFormCheck } from "../cli/commands/compound"

// Keep the real global flag stripping, normalizer, dispatcher and exit status.
function cli(args: string[], replies: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const program = `
    import { mock } from "bun:test"
    mock.module("./cli/daemon-spawn.ts", () => ({ ensureDaemon: async () => {}, startDaemon: () => process.exit(78) }))
    const transport = await import("./cli/transport.ts")
    const replies = ${JSON.stringify(replies)}
    const send = async action => {
      console.error("sent " + JSON.stringify(action))
      const data = { search_capability: { available: true }, dialog_collect: { dialogs: [] },
        nav_status: { inFlight: false, navigated: false }, get_state: { url: "https://example.test" } }
      return { id: "test", result: replies[action.type] ?? { success: true, tabId: 7, data: data[action.type] } }
    }
    mock.module("./cli/transport.ts", () => ({ ...transport, sendCommand: send, sendCommandWs: send }))
    process.argv.splice(1, 0, "cli/index.ts")
    await import("./cli/index.ts")
  `
  const child = Bun.spawnSync([process.execPath, "-e", program, "--", args[0], "--json", ...args.slice(1)], {
    cwd: import.meta.dir + "/..", env: { ...process.env, INTERCEPTOR_NO_SKILLS_HINT: "1", ...env }, stdin: "ignore",
  })
  const err = child.stderr.toString()
  const sent = err.split("\n").filter(line => line.startsWith("sent ")).map(line => JSON.parse(line.slice(5)))
  return { code: child.exitCode, sent, err, out: child.stdout.length ? JSON.parse(child.stdout.toString()) : undefined }
}

test("a dialog answer cannot submit a form, request trusted input or introduce an act option", () => {
  for (const text of ["--submit", "--trusted", "--until", "--keys", "--tree-format", "--dialog", "--timeout"]) {
    const result = cli(["act", "e5", "--dialog-text=" + text, "--dialog", "accept", "--no-read"])
    expect(result.code, text).toBe(0)
    expect(result.sent).toEqual([
      { type: "dialog_arm", policy: "accept", text }, { type: "click", ref: "e5" }, { type: "dialog_collect" },
    ])
  }
  const typed = cli(["act", "e5", "word", "--dialog", "accept", "--dialog-text=--append", "--no-read"])
  expect(typed.sent[1]).toMatchObject({ type: "input_text", clear: true, text: "word" })
})

test("only synthetic Enter without a value combines keys and submit", () => {
  const action = ["act", "textbox:Order number"]
  const valid = cli([...action, "--keys", "Enter", "--submit", "--no-read"])
  expect(valid.code).toBe(0)
  expect(valid.sent).toEqual([{ type: "submit_form", semantic: { role: "textbox", name: "Order number" }, keys: "Enter" }])
  for (const args of [
    ["--keys", "Enter", "--os"], ["--keys", "Enter", "--trusted"],
    ["value", "--keys", "Enter"], ["--keys", "Escape"],
  ]) {
    const refused = cli([...action, ...args, "--submit", "--no-read"])
    expect(refused.code, args.join(" ")).toBe(1)
    expect(refused.sent).toEqual([])
  }
})

test("act --validate is an action of its own, goes with Enter alone, and names what the form refused", () => {
  const action = ["act", "textbox:Order number"], sent = { type: "validate_form", semantic: { role: "textbox", name: "Order number" }, keys: "Enter" }
  const refused = { pressed: true, refused: [{ name: "Order number", message: "Please fill out this field." }] }
  const valid = cli([...action, "--keys", "Enter", "--validate", "--no-read"], { validate_form: { success: true, tabId: 7, data: refused } })
  expect([valid.code, valid.sent, valid.out.data ?? valid.out]).toEqual([0, [sent], expect.objectContaining({ form: refused })])
  // An extension from before it knows no such action, and nothing else is sent instead.
  const old = cli([...action, "--keys", "Enter", "--validate", "--no-read"], { validate_form: { success: false, tabId: 7, error: "unknown action type: validate_form" } })
  expect([old.code, old.sent]).toEqual([1, [sent]])
  for (const args of [[], ["--keys", "Escape"], ["value", "--keys", "Enter"], ["--keys", "Enter", "--submit"], ["--keys", "Enter", "--trusted"]]) {
    const no = cli([...action, ...args, "--validate", "--no-read"])
    expect([no.code, no.sent], args.join(" ")).toEqual([1, []])
  }
  expect(formatFormCheck(refused)).toBe('--- form ---\n"Order number": Please fill out this field.\nthe form refused the Enter; nothing was sent')
  expect(formatFormCheck({ ...refused, more: 2 }).split("\n").slice(2)).toEqual(["… and 2 more fields", "the form refused the Enter; nothing was sent"])
  expect(formatFormCheck({ pressed: false, refused: [] })).toContain("Enter was not pressed; nothing was sent")
})

test("search sends only the query words and refuses an options-only query before dispatch", () => {
  for (const command of ["websearch", "search"]) {
    const flags = ["--tree-format", "compact", "--filter", "ok", "--limit=12", "--keys", "Enter", "--frame", "3", "--no-wait"]
    const result = cli([command, "bun", ...flags, "docs"])
    expect(result.sent.at(-1)).toEqual({ type: "search_query", query: "bun docs" })
    const empty = cli([command, ...flags])
    expect(empty.code).toBe(1)
    expect(empty.sent).toEqual([])
    const literal = cli([command, "--no-wait", "--", "--filter", "words", "--timeout", "syntax", "--activate"])
    expect(literal.sent.at(-1)).toEqual({ type: "search_query", query: "--filter words --timeout syntax --activate" })
    expect(literal.sent.find(action => action.type === "tab_create")).not.toHaveProperty("active")
  }
})

test("read, open and websearch use the success of requested reads even with empty data or no error", () => {
  for (const args of [["read"], ["open", "https://example.test"], ["websearch", "bun"]]) {
    const failed = cli(args, { get_a11y_tree: { success: false }, extract_text: { success: false } })
    expect(failed.code).toBe(1)
    expect(failed.out.success).toBe(false)
    expect(failed.out.error).toBeTruthy()
    const partial = cli(args, { get_a11y_tree: { success: true, data: "" }, extract_text: { success: false, error: "missing" } })
    expect(partial.code).toBe(0)
    expect(partial.out).toMatchObject({ success: true, warning: "text: missing" })
  }
  expect(cli(["read", "--text-only"], { extract_text: { success: false } }).code).toBe(1)
  expect(cli(["read"], { get_a11y_tree: { success: false, error: "missing" }, extract_text: { success: true, data: "" } }).code).toBe(0)
})

test("trusted plus uses Shift and equals once, while ordinary and page chords pass through", () => {
  for (const [keys, flag, key, modifiers] of [
    ["+", "--os", "=", ["Shift"]], ["Cmd++", "--trusted", "=", ["Cmd", "Shift"]],
    ["Ctrl+Shift++", "--trusted", "=", ["Ctrl", "Shift"]], ["Cmd+X", "--trusted", "X", ["Cmd"]],
  ] as const) {
    expect(cli(["act", "e5", "--keys", keys, flag, "--no-read"]).sent).toEqual([{ type: "os_key", key, modifiers }])
  }
  expect(cli(["act", "e5", "--keys", "Cmd++", "--no-read"]).sent).toEqual([{ type: "send_keys", ref: "e5", keys: "Cmd++" }])
})

test("open and inspect refuse malformed numbers before dispatch and retain zero and valid defaults", () => {
  for (const [args, flag] of [[["open", "https://example.test"], "--timeout"], [["inspect", "--net-only"], "--limit"]] as const) {
    for (const suffix of [[], ["oops"], ["10ms"], ["-1"], ["1.5"], ["10", flag, "bad"]]) {
      const result = cli([...args, flag, ...suffix])
      expect(result.code).toBe(1)
      expect(result.out.error).toContain(flag)
      expect(result.sent).toEqual([])
    }
    expect(cli([...args, flag, "0"]).code).toBe(0)
  }
  expect(cli(["inspect", "--net-only", "--filter=--limit"]).sent[0]).toEqual({ type: "net_log", limit: 10, filter: "--limit" })
  for (const args of [["open", "https://example.test"], ["websearch", "bun"]]) {
    const result = cli([...args, "--no-wait", "--filter=--activate"])
    expect(result.sent.find(action => action.type === "tab_create")).not.toHaveProperty("active")
  }
})

test("clear separates the time bound from types and never widens a malformed bound to all time", () => {
  expect(cli(["clear", "--since", "12"]).sent).toEqual([{ type: "browsing_data_remove", since: 12, types: ["cache"] }])
  expect(cli(["clear", "--since=0", "cookies", "history"]).sent).toEqual([{ type: "browsing_data_remove", since: 0, types: ["cookies", "history"] }])
  expect(cli(["clear", "cookies", "--", "--since", "12"]).sent).toEqual([])
  for (const suffix of [[], ["bad"], ["2ms"], ["-1"], ["10", "--since", "bad"]]) {
    const result = cli(["clear", "cookies", "--since", ...suffix])
    expect(result.code).toBe(1)
    expect(result.err).toContain("--since")
    expect(result.sent).toEqual([])
  }
})

test("storage keeps session selection separate from literal keys and values after --", () => {
  expect(cli(["storage", "--session"]).sent).toEqual([{ type: "storage_read", storageType: "session" }])
  expect(cli(["storage", "--", "--session"]).sent).toEqual([{ type: "storage_read", storageType: "local", key: "--session" }])
  expect(cli(["storage", "set", "k", "--", "--session"]).sent).toEqual([{ type: "storage_write", storageType: "local", key: "k", value: "--session" }])
  expect(cli(["storage", "--session", "set", "k", "--", "--session"]).sent).toEqual([{ type: "storage_write", storageType: "session", key: "k", value: "--session" }])
  expect(cli(["storage", "--session", "set", "k", ""]).sent).toEqual([{ type: "storage_write", storageType: "session", key: "k", value: "" }])
  expect(cli(["storage", "--session", "delete", "k"]).sent).toEqual([{ type: "storage_delete", storageType: "session", key: "k" }])
  for (const args of [["set"], ["set", "k"], ["delete"]]) {
    const invalid = cli(["storage", ...args, "--session"])
    expect(invalid.code).toBe(1)
    expect(invalid.sent).toEqual([])
  }
})

test("extensions sync --remove leaves a regular file and directory intact and removes the skill links", () => {
  const home = mkdtempSync(join(tmpdir(), "ic-skill-remove-"))
  try {
    const root = join(home, "extensions")
    const extension = join(root, "tiny")
    mkdirSync(join(extension, "skill"), { recursive: true })
    writeFileSync(join(extension, "manifest.json"), JSON.stringify({ name: "tiny", version: "1", skill: "skill" }))
    const env = { INTERCEPTOR_HOME_OVERRIDE: home, INTERCEPTOR_EXTENSIONS_DIR: root }
    const file = join(home, ".agents/skills/interceptor-ext-tiny")
    const directory = join(home, ".openclaw/skills/interceptor-ext-tiny")
    mkdirSync(join(home, ".agents/skills"), { recursive: true })
    mkdirSync(directory, { recursive: true })
    writeFileSync(file, "keep")
    const sync = cli(["extensions", "sync"], {}, env)
    expect(sync.out.changed).toHaveLength(2)
    const result = cli(["extensions", "sync", "--remove"], {}, env)
    expect(readFileSync(file, "utf8")).toBe("keep")
    expect(existsSync(directory)).toBe(true)
    expect(result.out.changed).toHaveLength(2)
    for (const link of sync.out.changed) expect(existsSync(link.link)).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
