import { expect, spyOn, test } from "bun:test"
import { withGlobalFlags } from "../cli/mcp/adapter"
import { IosDevServiceManager } from "../daemon/ios/dev-manager"
import { InstrumentsClient } from "../daemon/ios/instruments"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { IosWebManager, WebRefRegistry, type WebSession } from "../daemon/ios/web-manager"

// Exercise global flag filtering and the iOS dispatcher together, with no daemon or device.
function ios(args: string[], fail = "", ambient = "chrome") {
  const p = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test"
    const surfaces = await import("./cli/lib/surfaces")
    mock.module("./cli/lib/surfaces", () => ({ ...surfaces, detectSurfaces: () => ({ ios: true }) }))
    const noStart = () => { throw Error("unexpected startup") }
    mock.module("./cli/daemon-spawn", () => ({ ensureDaemon: noStart, startDaemon: noStart }))
    const real = await import("./cli/transport")
    const fail = ${JSON.stringify(fail)}
    let polls = 0
    mock.module("./cli/transport", () => ({ ...real, sendCommand: async (action, _, contextId) => {
      console.error("sent " + JSON.stringify({ contextId, ...action }))
      if ((action.operation === "read" || action.type === "ios_web_targets") && ++polls > 1) process.exit(91)
      if (fail && (fail === action.operation || fail === action.type)) return { result: { success: false, error: fail + " failed" } }
      return { result: { success: true, data: { closed: true, events: [{ name: "event", sample: 7, line: "log" }] } } }
    }}))
    process.argv = [process.execPath, "cli/index.ts", "ios", ...${JSON.stringify(args)}]
    await import("./cli/index")
  `], { env: { ...process.env, INTERCEPTOR_CONTEXT: ambient, INTERCEPTOR_NO_SKILLS_HINT: "1" }, timeout: 4000 })
  const err = p.stderr.toString()
  const calls = [...err.matchAll(/^sent (.*)$/gm)].map(m => JSON.parse(m[1]))
  return { code: p.exitCode, out: p.stdout.toString(), err, calls }
}

function sent(args: string[], ambient?: string) {
  const r = ios(args, "", ambient)
  expect(r.code, r.err).toBe(0)
  expect(r.calls.length).toBeGreaterThan(0)
  return r.calls[0]
}

function rejected(args: string[], reason: RegExp, ambient?: string) {
  const r = ios(args, "", ambient)
  expect(r.code, args.join(" ")).toBe(1)
  expect(r.err).toMatch(reason)
  expect(r.calls).toEqual([])
}

test("explicit context wins over --on, which wins over the ambient context", () => {
  expect(sent(["tree", "--on", "work"]).contextId).toBe("work")
  expect(sent(["tree", "--all", "--on", "work"]).contextId).toBe("work")
  expect(sent(["tree", "--on", "work", "--context", "other"]).contextId).toBe("other")
  expect(sent(["tree", "--context", "chrome", "--on", "work"]).contextId).toBe("chrome")
  expect(sent(["tree"]).contextId).toBe("chrome")
  expect(sent(["tree", "--", "--on", "literal"]).contextId).toBe("chrome")
  expect(sent(["spawn", "com.example", "--arg", "--", "--on", "literal"]).contextId).toBe("chrome")
  expect(sent(["web", "keys", "--", "--on", "literal"], "").contextId).toBeUndefined()
  expect(sent(["spawn", "com.example", "--arg", "--on", "--arg", "literal"])).toMatchObject({ contextId: "chrome", args: ["--on", "literal"] })
  expect(sent(["spawn", "--arg", "--on", "com.example"], "").contextId).toBeUndefined()
  expect(sent(["spawn", "--arg", "--on", "com.example", "--on", "work"]).contextId).toBe("work")
})

for (const ambient of ["", "ios:ambient"]) {
  test(`inline bundle and unknown switch preserve --on with context '${ambient}'`, () => {
    expect(sent(["keys", "demo", "--bundle=com.example", "--on", "work"], ambient))
      .toMatchObject({ contextId: "work", bundleId: "com.example", text: "demo" })
    expect(sent(["click", "e2", "--typo", "--on", "work"], ambient)).toMatchObject({ contextId: "work", ref: "e2" })
  })
  for (const option of ["--typo", "--typo=foo", "--arg"]) {
    test(`${option} leaves --on visible to typing with context '${ambient}'`, () => {
      expect(sent(["keys", "demo", option, "--on", "work"], ambient)).toMatchObject({ contextId: "work", text: "demo" })
      expect(sent(["type", "e2", "demo", option, "--on", "work"], ambient)).toMatchObject({ contextId: "work", ref: "e2", text: "demo" })
    })
  }
  for (const option of ["--bundle", "--frame"]) {
    test(`incomplete ${option} before --on stops typing with context '${ambient}'`, () => {
      const reason = new RegExp(option)
      rejected(["keys", "demo", option, "--on", "work"], reason, ambient)
      rejected(["type", "e2", "demo", option, "--on", "work"], reason, ambient)
    })
  }
  test(`--changes preserves --on with context '${ambient}'`, () => {
    expect(sent(["click", "e2", "--changes", "--on", "work"], ambient)).toMatchObject({ contextId: "work", ref: "e2" })
  })
  test(`--no-research-hint preserves --on with context '${ambient}'`, () => {
    expect(sent(["keys", "demo", "--no-research-hint", "--on", "work"], ambient)).toMatchObject({ contextId: "work", text: "demo" })
  })
}

test("incomplete device, app and session options refuse before dispatch", () => {
  rejected(["keys", "demo", "--on"], /--on/)
  rejected(["keys", "demo", "--bundle=", "--on", "work"], /--bundle/)
  rejected(["type", "e2", "--secret", "fixture", "--bundle", "--on", "work"], /--bundle/)
  rejected(["fs", "ls", "/", "--app", "--on", "work"], /--app/)
  rejected(["web", "keys", "demo", "--session", "--on", "work"], /--session/)
  expect(sent(["keys", "demo", "--on=work"]).contextId).toBe("work")
})

test("global switches leave positional values intact and --arg still consumes a literal --on", () => {
  expect(sent(["spawn", "--typo", "other.id", "com.example", "--on", "work"]))
    .toMatchObject({ contextId: "work", bundle: "com.example" })
  rejected(["spawn", "--typo", "other.id", "--on", "work"], /usage/)
  expect(sent(["keys", "demo", "--frame", "0", "--bundle", "com.example", "--on", "work"]))
    .toMatchObject({ contextId: "work", bundleId: "com.example", text: "demo" })
  expect(sent(["keys", "demo", "--frame=7", "--on", "work"]).contextId).toBe("work")
  expect(sent(["web", "type", "--typo=foo", "w1", "hello", "--on", "work"]))
    .toMatchObject({ contextId: "work", ref: "w1", text: "hello" })
  expect(sent(["spawn", "com.example", "--typo", "--arg", "--on", "--arg", "local"]))
    .toMatchObject({ contextId: "chrome", args: ["--on", "local"] })
  expect(sent(["spawn", "--changes", "com.example", "--arg", "--on", "--on", "work"]))
    .toMatchObject({ contextId: "work", bundle: "com.example", args: ["--on"] })
  expect(sent(["web", "type", "--no-ws", "--all-surfaces", "--no-skills-hint", "--session", "s", "w1", "hello", "--on", "work"]))
    .toMatchObject({ contextId: "work", sessionId: "s", ref: "w1", text: "hello" })
})

test("MCP keeps the chosen phone when a spawned app takes a literal --on", async () => {
  const mgr = new IosDevServiceManager({ discover: async () => [] })
  const launches: unknown[] = []
  const open = spyOn(InstrumentsClient, "open").mockImplementation(async udid => ({
    async launch(bundle: string, options: unknown) { launches.push({ udid, bundle, options }); return 42 },
    close() {},
  } as unknown as InstrumentsClient))
  try {
    for (const tail of [["--arg", "--on"], ["--arg=--on"], ["--arg", "--on", "--on", "PHONE-2"], ["--arg", "--on", "--", "--on", "PHONE-1"], ["--arg", "--"]]) {
      const argv = withGlobalFlags(["ios", "spawn", "--suspended", "com.example", ...tail], {device:"PHONE-2"})
      const { contextId, ...action } = sent(argv.slice(1), "ios:phone-1")
      expect((await mgr.handle(action, contextId)).success).toBe(true)
      expect(launches.pop()).toEqual({ udid:"PHONE-2", bundle:"com.example", options:{env:{}, suspended:true, args:[tail[1] === "--" ? "--" : "--on"]} })
    }
    const explicit = withGlobalFlags(["ios", "spawn", "com.example", "--on=PHONE-2"], {device:"PHONE-1"})
    expect(sent(explicit.slice(1)).contextId).toBe("PHONE-2")
    const missing = withGlobalFlags(["ios", "spawn", "com.example", "--arg"], {device:"PHONE-2"})
    rejected(missing.slice(1), /--arg/)
  } finally { open.mockRestore() }
})

test("equivalent device selectors agree after resolving aliases and context IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ios-alias-"))
  const prev = process.env.INTERCEPTOR_IOS_STATE_PATH
  try {
    process.env.INTERCEPTOR_IOS_STATE_PATH = join(dir, "state.json")
    await Bun.write(process.env.INTERCEPTOR_IOS_STATE_PATH, JSON.stringify({ aliases: { work: "PHONE-2" } }))
    for (const [device, option, id] of [["work", "--on", "PHONE-2"], ["work", "--context", "ios:phone-2"], ["PHONE-2", "--on", "phone-2"]]) {
      expect(sent(["disable", device, option, id], "ios:first")).toMatchObject({ type: "ios_disable", contextId: device })
    }
    rejected(["disable", "work", "--on", "PHONE-1"], /conflicting/)
  } finally {
    if (prev === undefined) delete process.env.INTERCEPTOR_IOS_STATE_PATH
    else process.env.INTERCEPTOR_IOS_STATE_PATH = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a browser default leaves the phone's web session reachable while a selected phone narrows it", async () => {
  const mgr = new IosWebManager({ discover: async () => [] })
  const evaluated: string[] = []
  function attach(id: string) {
    const state = mgr["deviceState"](id)
    state.defaultSessionId = "iws_" + id
    const refs = new WebRefRegistry()
    refs.newGeneration()
    refs.mint({ kind: "runtime", selector: "#test" })
    state.sessions.set(state.defaultSessionId, {
      params: { sessionId: state.defaultSessionId }, refs, capabilities: {},
      async evaluate() { evaluated.push(id); return "clicked" }, detach() {},
    } as unknown as WebSession)
  }
  function run(ambient: string, ...args: string[]) {
    const {contextId, ...action} = sent(["web", ...args], ambient)
    return mgr.handle(action, contextId)
  }
  attach("PHONE-2")
  expect((await run("chrome", "click", "w1")).success).toBe(true)
  expect((await run("chrome", "status")).success).toBe(true)
  expect((await run("chrome", "eval", "1")).success).toBe(true)
  expect((await run("chrome", "click", "w1")).success).toBe(true)
  expect((await run("chrome", "click", "w1", "--on", "chrome")).success).toBe(false)
  expect((await run("ios:missing", "click", "w1")).success).toBe(false)
  expect((await run("chrome", "detach")).success).toBe(true)
  attach("PHONE-1")
  attach("PHONE-2")
  expect((await run("ios:phone-2", "click", "w1")).success).toBe(true)
  expect((await run("phone-2", "click", "w1")).success).toBe(true)
  expect((await run("chrome", "click", "w1")).success).toBe(false)
  expect((await run("phone-2", "detach", "--session", "iws_PHONE-2")).success).toBe(true)
  expect((await run("phone-2", "click", "w1")).success).toBe(false)
  expect((await run("phone-2", "eval", "1")).success).toBe(false)
  expect((await run("phone-2", "detach")).success).toBe(false)
  expect(evaluated).toEqual(["PHONE-2", "PHONE-2", "PHONE-2", "PHONE-2", "PHONE-2"])
})

test("a device or explicit web session takes precedence over the environment", () => {
  for (const ambient of ["chrome", "ios:first"]) {
    expect(sent(["disable", "work"], ambient)).toMatchObject({ udid: "work", contextId: "work" })
    expect(sent(["disable", "--on", "work"], ambient).contextId).toBe("work")
    expect(sent(["disable"], ambient).contextId).toBe(ambient)
    for (const args of [["click", "w1"], ["eval", "1"], ["detach"], ["screenshot"], ["status"]]) {
      const action = sent(["web", ...args, "--session=iws_work"], ambient)
      expect(action.sessionId).toBe("iws_work")
      expect(action.contextId).toBeUndefined()
    }
    expect(sent(["web", "click", "w1", "--session=iws_work", "--on", "first"], ambient).contextId).toBe("first")
  }
  for (const sub of ["setup", "install", "refresh"]) {
    expect(sent([sub, "--on", "work"], "ios:first").device).toBe("work")
    expect(sent([sub, "work"], "ios:first").device).toBe("work")
  }
  expect(sent(["setup", "--project", "/tmp/runner", "work"], "ios:first").device).toBe("work")
  rejected(["disable", "work", "--on", "first"], /conflicting/)
  rejected(["disable", "work", "first"], /device/)
})

test("web clicks carry the selected device, session and input mode through dispatch", () => {
  for (const flags of [["--on=work"], ["--typo", "--on", "work"], ["--on", "work"], ["--on", "first", "--context=work"]]) {
    expect(sent(["web", "click", ...flags, "w1"], "ios:first")).toEqual({ type: "ios_web_click", contextId: "work", ref: "w1" })
  }
  expect(sent(["web", "click", "--session=iws_work", "w1"], ""))
    .toEqual({ type: "ios_web_click", ref: "w1", sessionId: "iws_work" })
  expect(sent(["web", "click", "--mode=native", "w1", "--session", "iws_work"], ""))
    .toEqual({ type: "ios_web_click", ref: "w1", mode: "native", sessionId: "iws_work" })
  rejected(["web", "click", "w1", "--session=iws_first", "--session", "iws_work"], /--session/)
  rejected(["web", "click", "w1", "--on=work", "--on", "first"], /--on/)
  rejected(["web", "click", "w1", "--mode", "dom", "--mode=native"], /--mode/)
})

test("web help, invalid modes and conflicting contexts cannot trigger a click", () => {
  for (const help of ["--help", "-h"]) {
    const r = ios(["web", "click", help, "w1", "--on=work"], "", "ios:first")
    expect(r.calls).toEqual([])
    expect(r.out).toContain("interceptor ios web")
    expect(r.code).toBe(0)
  }
  expect(sent(["web", "keys", "--on=work", "--", "--help"])).toEqual({ type: "ios_web_keys", contextId: "work", text: "--help" })
  rejected(["web", "click", "--mode=Native", "w1"], /--mode/)
  rejected(["web", "click", "--context=work", "--context", "first", "w1"], /--context/)
})

test("inline values reach the same handlers as separated values, including repeated launch arguments", () => {
  for (const args of [
    ["web", "call", "--params-json={\"key\":\"a=b\"}", "--timeout=0.5", "Test.run", "--session=iws_work"],
    ["web", "scroll", "--dx=-3", "--dy=0", "--ref=w1", "--mode=native"],
    ["fs", "--app=com.example", "ls", "/Docs", "--on=work"],
    ["spawn", "--arg=debug", "com.example", "--env=KEY=a=b", "--arg=abc=xyz", "--on=work"],
    ["find", "--query=a=b", "--role=button"], ["click", "--x=10", "--y=20"],
  ]) {
    const separated = args.flatMap(arg => arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : arg)
    expect(sent(args)).toEqual(sent(separated))
  }
  rejected(["spawn", "--arg=", "com.example"], /--arg/)
})

test("forwarded arguments and tokens after -- are literals, even if they spell a real option", () => {
  expect(sent(["spawn", "--arg=--on", "--arg", "--suspended", "--arg", "--env", "com.example", "--on", "work"]))
    .toMatchObject({ contextId: "work", args: ["--on", "--suspended", "--env"], suspended: false, env: {}, bundle: "com.example" })
  expect(sent(["spawn", "--arg", "--session=iws_first", "com.example", "--", "--env", "K=V", "--suspended"]))
    .toMatchObject({ args: ["--session=iws_first"], env: {}, suspended: false })
  expect(sent(["web", "keys", "--on", "work", "--", "--session", "iws_first", "--mode", "native"]))
    .toEqual({ type: "ios_web_keys", contextId: "work", text: "--session" })
  expect(sent(["fs", "ls", "--", "--app", "com.example"])).toEqual({ type: "ios_fs", contextId: "chrome", op: "ls", path: "--app" })
  rejected(["type", "e5", "--secret", "fixture", "--", "literal"], /mutually exclusive/)
  // A flag after -- is text. Left over, it would be dropped and the text typed on another phone or in another app.
  for (const words of [["type", "e5", "--", "-stale", "--on", "work"], ["type", "e5", "--", "two", "words"], ["keys", "--", "--help", "--bundle", "com.example"]]) rejected(words, /put flags such as --on before --/)
  expect(sent(["type", "e5", "--on", "work", "--", "-stale"])).toMatchObject({ type: "ios_type", contextId: "work", ref: "e5", text: "-stale" })
  expect(sent(["scroll", "--", "up"])).toEqual(sent(["scroll", "up"]))
  expect(sent(["gesture", "--", "10,10"])).toEqual(sent(["gesture", "10,10"]))
  rejected(["element", "e1", "tap", "--", "--on", "work"], /unknown or incomplete flag/)
  rejected(["device", "location", "clear", "--", "1", "2"], /unknown or incomplete flag/)
})

test("stripping a global option cannot make --arg consume the phone selector", () => {
  for (const flag of ["--json", "--ws", "--any-tab", "--shared-group", "--frame=1"]) {
    rejected(["spawn", "com.example", "--arg", flag, "--on", "work"], /--arg=/)
    expect(sent(["spawn", "com.example", "--arg=" + flag, "--on", "work"]))
      .toMatchObject({ contextId: "work", args: [flag] })
  }
  rejected(["spawn", "com.example", "--arg", "--context", "other", "--on", "work"], /--arg=/)
  expect(sent(["spawn", "com.example", "--arg", "--arg", "--json", "--on", "work"]))
    .toMatchObject({ contextId: "work", args: ["--arg"] })
})

test("service flags before and after operations preserve path and name positions", () => {
  expect(sent(["fs", "--app", "com.example", "ls", "/Docs"])).toEqual(sent(["fs", "ls", "/Docs", "--app", "com.example"]))
  expect(sent(["fs", "--on", "work", "pull", "--app", "com.example", "/a", "out"])).toMatchObject({ contextId: "work", path: "/a", app: "com.example" })
  expect(sent(["fs", "--app", "com.example", "push", "test/fixtures/element-target.txt", "/dest"])).toMatchObject({ op: "push", path: "/dest" })
  expect(sent(["crash", "--on", "work", "pull", "test.ips"])).toMatchObject({ name: "test.ips", contextId: "work" })
  expect(sent(["notify", "--on", "work", "post", "event"])).toMatchObject({ name: "event", contextId: "work" })
})

test("boolean flags do not swallow the next operand", () => {
  expect(sent(["web", "attach", "--replace", "iwt_123"])).toEqual(sent(["web", "attach", "iwt_123", "--replace"]))
  expect(sent(["web", "call", "--mutating", "--session", "s", "Page.navigate"])).toMatchObject({ method: "Page.navigate", mutating: true, sessionId: "s" })
  expect(sent(["web", "type", "--mode", "dom", "w1", "hello", "--on", "work"])).toMatchObject({ mode: "dom", ref: "w1", text: "hello", contextId: "work" })
  expect(sent(["spawn", "--suspended", "com.example"])).toMatchObject({ bundle: "com.example", suspended: true })
  expect(sent(["notify", "observe", "--follow", "event"])).toMatchObject({ name: "event", operation: "start" })
})

for (const args of [["top"], ["gpu"], ["logs"], ["notify", "observe", "event"]]) {
  test(`ios ${args[0]} --follow reports start and read failures and still prints events`, () => {
    const follow = [...args, "--follow"]
    const start = ios(follow, "start")
    expect(start.code).toBe(1)
    expect(start.err).toContain("start failed")
    expect(start.calls.map(a => a.operation)).toEqual(["start"])
    const read = ios([...follow, "--json"], "read")
    expect(read.code).toBe(1)
    expect(JSON.parse(read.out)).toMatchObject({ success: false, error: "read failed" })
    expect(read.calls.map(a => a.operation)).toEqual(["start", "read", "stop"])
    const ok = ios(follow)
    expect(ok.code).toBe(0)
    expect(ok.out).toBe(args[0] === "logs" ? "log\n" : args[0] === "notify" ? "event\n" : "7\n")
  })
}

test("web targets --watch exits on a failed poll", () => {
  const r = ios(["web", "targets", "--watch"], "ios_web_targets")
  expect(r.code).toBe(1)
  expect(r.err).toContain("ios_web_targets failed")
  expect(r.calls).toHaveLength(1)
})

test("type rejects literal text mixed with a secret, even when it repeats the ref", () => {
  for (const args of [["e5", "e5"], ["literal"], ["e5", "extra"]]) {
    rejected(["type", ...args, "--secret", "fixture"], /mutually exclusive/)
  }
  expect(sent(["type", "e5", "--secret", "fixture"])).toMatchObject({ ref: "e5", secret: "fixture" })
  expect(sent(["type", "e5", "--bundle", "com.example", "--secret", "fixture", "--on", "work"])).toMatchObject({ ref: "e5", secret: "fixture", bundleId: "com.example", contextId: "work" })
  expect(sent(["type", "--secret", "fixture"])).toEqual({ contextId: "chrome", type: "ios_type", secret: "fixture" })
  expect(sent(["type", "e5", "hello"])).toMatchObject({ ref: "e5", text: "hello" })
  expect(sent(["keys", "hello"])).toMatchObject({ type: "ios_keys", text: "hello" })
  rejected(["type", "hello"], /requires text/)
})

test("type and keys send what follows --, and only a help flag before it prints help", () => {
  for (const text of ["hello", "-x", "--on", "--help", "-h", "--secret", "--json"]) {
    expect(sent(["keys", "--", text])).toEqual({ contextId: "chrome", type: "ios_keys", text })
    expect(sent(["type", "e5", "--", text])).toEqual({ contextId: "chrome", type: "ios_type", ref: "e5", text })
  }
  expect(sent(["type", "--on", "work", "e5", "--bundle=com.example", "--", "-stale"]))
    .toEqual({ contextId: "work", type: "ios_type", ref: "e5", text: "-stale", bundleId: "com.example" })
  rejected(["keys", "--"], /requires text/)
  rejected(["type", "e5", "--"], /requires text/)
  rejected(["type", "--", "e5"], /requires text/)
  for (const args of [["keys", "--help"], ["type", "e5", "-h"], ["keys", "--help", "--", "hello"], ["press", "home", "--", "--help"]]) {
    const r = ios(args)
    expect(r.calls, args.join(" ")).toEqual([])
    expect(r.out).toContain("interceptor ios")
    expect(r.code).toBe(0)
  }
}, 60_000)

test("blank automation values never turn into a zero", () => {
  rejected(["element", "e1", "slider", ""], /slider/)
  rejected(["element", "e1", "rotate", "  "], /rotation/)
  rejected(["device", "location", "", "1"], /latitude/)
  rejected(["device", "location", "1", "  "], /longitude/)
  expect(sent(["element", "e1", "slider", "0"]).value).toBe(0)
  expect(sent(["device", "location", "0", "-1.5"])).toMatchObject({ lat: 0, lon: -1.5 })
})

test("developer location rejects blank coordinates before dispatch and preserves zero", () => {
  rejected(["location", "set", " ", "1"], /location set/)
  rejected(["location", "set", "1", "\t"], /location set/)
  rejected(["location", "set", "Infinity", "1"], /location set/)
  expect(sent(["location", "set", "0", "0"])).toMatchObject({ type: "ios_location", op: "set", lat: 0, lon: 0 })
  expect(sent(["location", "clear"])).toMatchObject({ type: "ios_location", op: "clear" })
})

test("missing and blank gesture times fail while zero and defaults still work", () => {
  for (const tail of [[], [""], [" "], ["--on", "work"]]) {
    rejected(["drag", "e1", "e2", "--duration", ...tail], /--duration/)
    rejected(["gesture", "1,2", "--hold", ...tail], /--hold/)
  }
  expect(sent(["drag", "e1", "e2", "--duration", "0"]).duration).toBe(0)
  expect(sent(["drag", "e1", "e2"]).duration).toBeUndefined()
  expect(sent(["gesture", "1,2", "--hold", "0"]).fingers[0][1].t).toBe(0)
  expect(sent(["gesture", "1,2"]).fingers[0][1].t).toBe(100)
})
