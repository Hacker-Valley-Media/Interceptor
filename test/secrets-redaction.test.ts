/**
 * test/secrets-redaction.test.ts — issues #244 and #395: the daemon's log line
 * never carries a credential, nor anything else a caller typed. Covers the vault
 * verbs, every --secret delivery, the resolved `sensitive` deliveries, the Apple
 * ID login, and one request of every command that carries text.
 */

import { describe, expect, test } from "bun:test"
import { actionLogSummary, inboundLogSummary, isSecretBearing, keyForLog, outboundLogSummary, redactAction } from "../daemon/redact"

const VALUE = "hunter2-CORRECT-horse"

describe("actionLogSummary", () => {
  test("plain actions say what ran and where, not what was typed (first 100 chars)", () => {
    expect(actionLogSummary({ type: "macos_type", text: "hello" })).toBe('{"type":"macos_type","text":"<redacted>"}')
    expect(actionLogSummary({ type: "click", ref: "e1", button: "right", x: 4, trusted: true })).toBe('{"type":"click","ref":"e1","button":"right","x":4,"trusted":true}')
    expect(actionLogSummary({ type: "input_text", ref: "e1", text: "x".repeat(500) })).toBe(actionLogSummary({ type: "input_text", ref: "e1", text: "x" }))
  })

  test("text given in place of a forgotten field is hidden, and a field without text shows its ref only", () => {
    for (const action of [
      { type: "input_text", ref: VALUE, text: "" }, { type: "click", ref: VALUE }, { type: "input_text", index: 48213377, text: "" },
      { type: "find_and_type", role: "user", name: VALUE, inputText: "" }, { type: "find_and_type", role: VALUE, name: "x", inputText: "" },
      { type: "macos_clipboard", sub: VALUE },
    ]) {
      expect(outboundLogSummary({ id: "x", action })).not.toMatch(new RegExp(`${VALUE}|48213377`))
      expect(actionLogSummary(action)).not.toMatch(new RegExp(`${VALUE}|48213377`))
    }
    expect(actionLogSummary({ type: "input_text", ref: "e12", text: "" })).toContain('"ref":"e12"')
    expect(actionLogSummary({ type: "macos_clipboard", sub: "write", text: VALUE })).toBe('{"type":"macos_clipboard","sub":"write","text":"<redacted>"}')
    expect(actionLogSummary({ type: "find_and_type", role: "textbox", name: "Merchant", inputText: "x" })).toContain('"name":"Merchant"')
  })

  test("vault writes never show the value", () => {
    const line = actionLogSummary({ type: "macos_secret", sub: "set", name: "admin", value: VALUE, targets: ["sudo"] })
    expect(line).not.toContain(VALUE)
    expect(line).toContain('"name":"admin"')
    expect(line).toContain("<redacted>")
  })

  test("legacy vault and saved-login enumeration use the credential boundary", () => {
    for (const type of ["macos_secrets", "desktop_secret", "browser_creds"]) {
      const action = { type, sub: "get", name: "owned", value: VALUE }
      expect(isSecretBearing(action)).toBe(true)
      expect(actionLogSummary(action)).not.toContain(VALUE)
      expect(action.value).toBe(VALUE)
    }
  })

  test("credential authentication tokens are masked in request and response envelopes", () => {
    const token = "c".repeat(64)
    for (const message of [
      { id: "owned", vaultToken: token, action: { type: "macos_secrets", sub: "set", value: VALUE } },
      { id: "owned", vaultToken: token, result: { success: true, data: { name: "owned", value: VALUE } } },
    ]) {
      const redacted = JSON.stringify(redactAction(message))
      expect(redacted).not.toContain(token)
      expect(redacted).not.toContain(VALUE)
      expect(message.vaultToken).toBe(token)
    }
  })

  test("every --secret delivery logs that there was one", () => {
    for (const a of [
      { type: "input_text", ref: "e3", secret: "site-pw" },
      { type: "find_and_type", name: "Password", secret: "site-pw" },
      { type: "os_type", secret: "site-pw" },
      { type: "macos_type", secret: "admin" },
      { type: "ios_type", ref: "e2", secret: "ios-passcode" },
      { type: "ios_keys", secret: "ios-passcode" },
      { type: "ios_unlock", secret: "ios-passcode" },
      { type: "macos_sudo", secret: "admin", cmd: ["/usr/bin/id"] },
      { type: "macos_authdialog", sub: "fill", secret: "admin", submit: true },
    ]) {
      const line = actionLogSummary(a)
      expect(line).toContain('"secret":"<redacted>"')
      expect(line).toContain(`"type":"${a.type}"`)
    }
  })

  test("resolved deliveries (sensitive) hide text, inputText, and passcode", () => {
    expect(actionLogSummary({ type: "macos_type", text: VALUE, sensitive: true })).not.toContain(VALUE)
    expect(actionLogSummary({ type: "find_and_type", inputText: VALUE, sensitive: true })).not.toContain(VALUE)
    expect(actionLogSummary({ type: "ios_unlock", passcode: VALUE, sensitive: true })).not.toContain(VALUE)
    expect(actionLogSummary({ type: "os_type", text: VALUE, sensitive: true })).toContain("<redacted>")
  })

  test("browser-login deliveries are secret-bearing and hide the filled value", () => {
    // issue #248: the request carries host+field(+browser) only, the resolved
    // delivery carries the value in text/inputText with sensitive:true.
    expect(isSecretBearing({ type: "input_text", ref: "e1", browserLogin: { host: "my.functionhealth.com", field: "pass", browser: "brave" } })).toBe(true)
    const req = actionLogSummary({ type: "input_text", ref: "e1", browserLogin: { host: "my.functionhealth.com", field: "pass" } })
    expect(req).toContain('"browserLogin":{"host":"<redacted>"')
    const delivered = actionLogSummary({ type: "input_text", ref: "e1", text: VALUE, sensitive: true })
    expect(delivered).not.toContain(VALUE)
    expect(delivered).toContain("<redacted>")
  })

  test("ios_login never logs the password", () => {
    const line = actionLogSummary({ type: "ios_login", appleId: "a@b.c", password: VALUE })
    expect(line).not.toContain(VALUE)
    expect(line).toBe('{"type":"ios_login","appleId":"<redacted>","password":"<redacted>"}')
  })

  test("daemon_shutdown still redacts its token", () => {
    const line = actionLogSummary({ type: "daemon_shutdown", protocolVersion: 1, reason: "x", token: "shutdown-TOKEN-value" })
    expect(line).not.toContain("shutdown-TOKEN-value")
    expect(line).toContain('"token":"<redacted>"')
  })

  test("redaction leaves the original object untouched", () => {
    const a = { type: "macos_secret", sub: "set", name: "n", value: VALUE }
    redactAction(a)
    expect(a.value).toBe(VALUE)
    expect(isSecretBearing({ type: "click" })).toBe(false)
  })

  test("inbound frames carrying a sensitive action are summarized by shape", () => {
    const line = inboundLogSummary({ id: "1", action: { type: "os_type", text: VALUE, sensitive: true } })
    expect(line).not.toContain(VALUE)
    expect(inboundLogSummary({ id: "2", result: { success: true } })).toContain('"success":true')
  })
})

describe("outbound frames (daemon → extension) never carry the value", () => {
  test("input_text / find_and_type / os_type envelopes are redacted", () => {
    for (const action of [
      { type: "input_text", ref: "e1", text: VALUE, sensitive: true, clear: true },
      { type: "find_and_type", name: "Password", role: "textbox", inputText: VALUE, sensitive: true },
      { type: "os_type", ref: "e1", text: VALUE, sensitive: true },
    ]) {
      const line = outboundLogSummary({ id: "abc", action, tabId: 7 })
      expect(line).not.toContain(VALUE)
      expect(line).toContain('"id":"abc"')
      expect(line).toContain(`"type":"${action.type}"`)
    }
    expect(outboundLogSummary({ id: "x", action: { type: "click", ref: "e2" } })).toContain('"ref":"e2"')
  })
})

describe("nothing a caller typed reaches the log, marked as a secret or not", () => {
  const V = "made-up-4711-value"
  // One request of every command that carries a value, as the CLI sends it.
  const requests: Array<Record<string, unknown>> = [
    { type: "attr_set", ref: "e1", name: "title", value: V },
    { type: "cdp_raw", method: "Input.insertText", params: `{"text":"${V}"}`, contextId: "cdp:none" },
    { type: "clipboard_write", text: V },
    { type: "cookies_set", cookie: {url: "http://a.example/", name: "k", value: V} },
    { type: "dialog_arm", policy: "accept", text: V, match: V },
    { type: "evaluate", code: `'${V}'.length`, world: "ISOLATED" },
    { type: "evaluate", code: `'${V}'.length`, world: "MAIN" },
    { type: "find_and_type", name: "PassTypeName", role: "textbox", inputText: V, clear: true },
    { type: "find_element", query: V, mode: "hybrid", limit: 10 },
    { type: "headers_modify", rules: [{operation: "set", header: "Authorization", value: V}] },
    { type: "headers_modify_scoped", domain: "example.test", rules: [{operation: "set", header: "Authorization", value: V}] },
    { type: "history_search", query: V, maxResults: 20 },
    { type: "input_text", ref: "e1", text: V, clear: true },
    { type: "input_text", ref: "e25", text: V, clear: false },
    { type: "ios_automation", op: "device", action: "siri", value: V },
    { type: "ios_automation", op: "element", ref: "e1", action: "picker", value: V },
    { type: "ios_eval", script: `'${V}'` },
    { type: "ios_keys", text: V },
    { type: "ios_spawn", bundle: "com.example.app", env: {TOKEN: V}, args: [], suspended: false },
    { type: "ios_type", ref: "e1", text: V },
    { type: "ios_web_eval", expression: `'${V}'` },
    { type: "ios_web_keys", text: V },
    { type: "ios_web_type", ref: "e1", text: V },
    { type: "macos_ai", sub: "prompt", prompt: V },
    { type: "macos_clipboard", sub: "write", text: V },
    { type: "macos_compound", sub: "act", ref: "e1", text: V },
    { type: "macos_compound", sub: "open", app: `https://example.test/?t=${V}`, filter: "interactive", depth: 10, activate: false },
    { type: "macos_fs_write", path: "/tmp/a", content: V },
    { type: "macos_keys", keys: V },
    { type: "macos_nlp", sub: "language", text: V },
    { type: "macos_notifications", sub: "post", title: "t", body: V },
    { type: "macos_overlay_eval", id: "x", js: `'${V}'` },
    { type: "macos_reminders", sub: "create", title: V },
    { type: "macos_script_run", jsc: `'${V}'.length` },
    { type: "macos_share", sub: "email", items: ["/tmp/none.txt"], body: V },
    { type: "macos_translate", sub: "text", to: "es", input: V },
    { type: "macos_type", ref: "e1", text: V, app: "TextEdit" },
    { type: "macos_type", text: V },
    { type: "macos_url_fetch", url: `https://example.test/?t=${V}`, method: "GET", headers: {}, timeoutMs: 30000 },
    { type: "macos_vm_exec", sub: "exec", name: "x", command: ["echo", V] },
    { type: "macos_vm_type", sub: "type", name: "x", text: V },
    { type: "navigate", url: `http://a.example/?token=${V}` },
    { type: "network_override", enabled: true, rules: [{urlPattern: "*y*", queryAddOrReplace: {q: V}}] },
    { type: "notification_create", title: "t", message: V },
    { type: "os_type", ref: "e17", text: V },
    { type: "query", selector: `[data-x="${V}"]` },
    { type: "scene_insert", text: V },
    { type: "select_option", ref: "e29", value: V },
    { type: "send_keys", keys: V, ref: "e19" },
    { type: "send_keys", keys: V },
    { type: "set_net_overrides", rules: [{urlPattern: "*x*", queryAddOrReplace: {q: V}}] },
    { type: "set_net_overrides", rules: [{urlPattern: "*x*", status: 200, body: V}] },
    { type: "storage_write", key: "k", value: V, storageType: "local" },
    { type: "tab_create", url: `http://a.example/?token=${V}`, reusePolicy: true },
    { type: "wait_condition", kind: "text", text: V, timeout: 300 },
    { type: "wait_condition", kind: "text", timeout: 0, text: V },
    { type: "os_key", key: V, modifiers: [V] },
    { type: "batch", actions: [{ type: "input_text", ref: "e1", text: V }, { type: "evaluate", code: V }] },
  ]

  test("no request of the CLI, whole and as logged", () => {
    for (const action of requests) {
      const message = { id: "abc", action, tabId: 7, contextId: "main" }
      // Whole as well: the cut at 100 or 200 characters hides a leak only by luck.
      for (const line of [redactAction(action), redactAction(message), actionLogSummary(action), outboundLogSummary(message), inboundLogSummary(message)].map(l => JSON.stringify(l))) {
        expect(line).not.toContain(V)
        expect(line.replaceAll("\\", "")).toContain(`"type":"${action.type}"`)
      }
      expect(redactAction(message)).toMatchObject({ id: "abc", tabId: 7, contextId: "main" })
      expect(isSecretBearing(action)).toBe(false) // or ordinary typing would need the vault's token
    }
    expect(redactAction(requests.at(-1))).toEqual({ type: "batch", actions: [{ type: "input_text", ref: "e1", text: "<redacted>" }, { type: "evaluate", code: "<redacted>" }] })
  })

  test("no field, also one nobody uses yet, whatever it holds", () => {
    for (const field of ["text", "value", "keys", "url", "body", "code", "q", "query", "content", "jsc", "inputText", "command", "title", "prompt", "js", "input", "app", "TOKEN", "script", "expression", "message", "selector", "secret", "error", "fieldOfNextYear"]) {
      for (const held of [V, [V], { [field]: V }, [{ deep: [V] }], { name: V, type: V, id: V, ref: V }]) {
        expect(JSON.stringify(redactAction({ type: "any", [field]: held }))).not.toContain(V)
        expect(JSON.stringify(redactAction({ id: "abc", result: { success: true, [field]: held } }))).not.toContain(V)
      }
    }
    for (const bare of [V, [V], [[V]]]) expect(actionLogSummary(bare)).not.toContain(V)
  })

  test("numbers and yes/no values stay, except where a passcode or a password goes", () => {
    expect(redactAction({ type: "x", x: 4, clear: true, none: null, at: { y: 5 } })).toEqual({ type: "x", x: 4, clear: true, none: null, at: { y: 5 } })
    for (const field of ["value", "text", "inputText", "password", "pw", "passcode", "token", "secretLease", "bindingToken", "keys"]) {
      for (const held of [4711, true, [4711, 1], { pin: 4711 }]) expect(redactAction({ type: "x", [field]: held })).toEqual({ type: "x", [field]: "<redacted>" })
    }
  })

  test("an address keeps its place and loses everything after it", () => {
    for (const [url, want] of [
      [`https://a.example/path?q=${V}`, "https://a.example/path"],
      [`https://a.example/#${V}`, "https://a.example/"],
      [`https://bob:${V}@a.example/x`, "https://[masked]@a.example/x"],
      [`https://bob:pa#${V}@a.example/x`, "<redacted>"],
      [`javascript:alert("//${V}")`, "<redacted>"],
      [`data:text/plain,${V}`, "<redacted>"],
      [V, "<redacted>"],
    ]) expect(redactAction({ type: "navigate", url })).toEqual({ type: "navigate", url: want })
  })

  test("a trusted key press shows named keys and modifiers, never a character", () => {
    for (const key of ["Enter", "Tab", "ArrowLeft", "PageDown", "F12", "Shift", "meta"]) expect(keyForLog(key)).toBe(key)
    for (const key of ["a", "A", "7", " ", "Space", "+", "", V, "F123", undefined]) expect(keyForLog(key)).toBe("<redacted>")
  })
})

describe("content monitor masks secret-typed fields of every kind", () => {
  test("handleInput and handleChange check isSensitive before reading any value", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync(new URL("../extension/src/content/monitor.ts", import.meta.url), "utf-8")
    for (const fn of ["function handleInput(", "function handleChange("]) {
      const start = src.indexOf(fn)
      expect(start).toBeGreaterThan(-1)
      const body = src.slice(start, src.indexOf("\n}\n", start))
      const sensitiveAt = body.indexOf("isSensitive(target)")
      const truncateAt = body.indexOf("truncate(")
      expect(sensitiveAt).toBeGreaterThan(-1)
      expect(truncateAt).toBeGreaterThan(sensitiveAt)
      expect(body.slice(sensitiveAt, truncateAt)).toContain("SECURE_MASK")
    }
  })
})

test("a macro's messages and a monitor's events are logged without what the person typed", () => {
  const typed = "Type Zebra2Quill in Merchant"
  const rows = [
    actionLogSummary({ id: "r1", kind: "recording", phase: "recording", line: typed, type: "macos_macro", sub: "show" }),
    actionLogSummary({ type: "macos_macro", sub: "draft", id: "r1", draft: { title: typed } }),
    actionLogSummary({ type: "macro", op: "progress", runId: "u1", step: 2, total: 4, label: typed }),
    inboundLogSummary({ type: "event", event: "input", sid: "s1", s: 4, v: "Zebra2Quill" }),
  ]
  for (const row of rows) expect(row).not.toContain("Zebra2Quill")
  expect(JSON.parse(rows[0])).toEqual({ type: "macos_macro", sub: "show", id: "r1", kind: "recording", phase: "recording" })
  expect(JSON.parse(rows[2])).toEqual({ type: "macro", op: "progress", runId: "u1", step: 2, total: 4 })
  expect(actionLogSummary({ type: "click", ref: "e5" })).toBe('{"type":"click","ref":"e5"}')
})
