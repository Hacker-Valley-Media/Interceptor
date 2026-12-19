import { describe, expect, test } from "bun:test"
import { parseMacosCommand } from "../cli/commands/macos"

describe("macos parser", () => {
  test("desktop detect stdin carries piped text as data, even when it starts with --", () => {
    expect(parseMacosCommand(["macos", "detect", "stdin", "--types", "link"], undefined, true, "---\ntitle: https://example.com\n---\n"))
      .toMatchObject({type: "macos_detect", sub: "stdin", input: "---\ntitle: https://example.com\n---\n", types: "link"})
  })
  test("notification flags do not overwrite nested verbs or identifiers", () => {
    expect(parseMacosCommand(["macos", "notifications", "tail", "--name", "com.interceptor.owned"]))
      .toMatchObject({type: "macos_notifications", sub: "tail", name: "com.interceptor.owned"})
    expect(parseMacosCommand(["macos", "notifications", "categories", "--json"]))
      .toMatchObject({type: "macos_notifications", sub: "categories", verb: "list"})
    expect(parseMacosCommand(["macos", "notifications", "badge", "--count", "3", "--json"]))
      .toMatchObject({sub: "badge", count: 3})
    for (const sub of ["cancel", "dismiss"]) {
      expect(parseMacosCommand(["macos", "notifications", sub, "--id", "owned", "--json"]))
        .toMatchObject({sub, id: "owned"})
      expect(parseMacosCommand(["macos", "notifications", sub, "owned", "--json"]))
        .toMatchObject({sub, id: "owned"})
    }
    expect(parseMacosCommand(["macos", "notifications", "badge", "clear", "--json"]))
      .toMatchObject({sub: "badge", clear: true})
    expect(parseMacosCommand(["macos", "notifications", "badge", "5", "--json"]))
      .toMatchObject({sub: "badge", count: 5})
  })
  test("physical US-key typing preserves secret names and exact window targets", () => {
    expect(parseMacosCommand(["macos", "type", "--secret", "owned-vm", "--app", "UTM", "--window", "241", "--keycodes-us"]))
      .toMatchObject({type:"macos_type",secret:"owned-vm",app:"UTM",window:241,keycodesUS:true})
    expect(parseMacosCommand(["macos", "type", "Aa9!", "--app", "UTM", "--keycodes-us"]))
      .toMatchObject({type:"macos_type",text:"Aa9!",app:"UTM",keycodesUS:true})
    expect(parseMacosCommand(["macos", "type", "--keycodes-us", "--window", "241", "Aa9!", "--app", "UTM"]))
      .toMatchObject({type:"macos_type",text:"Aa9!",app:"UTM",window:241,keycodesUS:true})
    for (const args of [["--keycodes-us","--keycodes-us"],["--keycodes-us","--unknown"],["--keycodes-us","extra"]]) {
      expect(() => parseMacosCommand(["macos","type","owned",...args])).toThrow()
    }
    expect(() => parseMacosCommand(["macos", "type", "a", "--keycodes-us"],undefined,true)).toThrow("macos type")
    expect(parseMacosCommand(["macos", "type", "Unicode 文件"])).not.toHaveProperty("keycodesUS")
  })
  test("tree preserves the selected window through legacy and desktop parsing", () => {
    for (const desktop of [false, true]) {
      expect(parseMacosCommand(["macos", "tree", "--pid", "42", "--window", "1362"], undefined, desktop))
        .toMatchObject({type: "macos_tree", pid: 42, window: 1362})
    }
    for (const bad of ["0", "1junk", "1.5", "-1", "9007199254740992", ""]) {
      expect(() => parseMacosCommand(["macos", "tree", "--window", bad], undefined, true)).toThrow("window id")
    }
    expect(() => parseMacosCommand(["macos", "tree", "--window"], undefined, true)).toThrow("window id")
  })
  test("menu --app keeps the app name out of the menu path", () => {
    const action = parseMacosCommand(["macos", "menu", "--app", "TextEdit"]) as Record<string, unknown>
    expect(action.type).toBe("macos_menu")
    expect(action.app).toBe("TextEdit")
    expect(action.items).toBeUndefined()
  })

  test("menu positional items still parse as a menu path", () => {
    const action = parseMacosCommand(["macos", "menu", "Window", "Bring All to Front"]) as Record<string, unknown>
    expect(action.type).toBe("macos_menu")
    expect(action.items).toEqual(["Window", "Bring All to Front"])
  })

  test("inspect with a ref uses the raw inspect action", () => {
    const action = parseMacosCommand(["macos", "inspect", "e5"]) as Record<string, unknown>
    expect(action.type).toBe("macos_inspect")
    expect(action.ref).toBe("e5")
  })

  test("bare inspect uses the compound inspect action", () => {
    const action = parseMacosCommand(["macos", "inspect"]) as Record<string, unknown>
    expect(action.type).toBe("macos_compound")
    expect(action.sub).toBe("inspect")
  })

  test("inspect with --app keeps the compound inspect action", () => {
    const action = parseMacosCommand(["macos", "inspect", "--app", "TextEdit"]) as Record<string, unknown>
    expect(action.type).toBe("macos_compound")
    expect(action.sub).toBe("inspect")
    expect(action.app).toBe("TextEdit")
  })

  test("open is background-first by default — no --activate means activate=false", () => {
    const action = parseMacosCommand(["macos", "open", "TextEdit"]) as Record<string, unknown>
    expect(action.type).toBe("macos_compound")
    expect(action.sub).toBe("open")
    expect(action.app).toBe("TextEdit")
    expect(action.activate).toBe(false)
  })

  test("open --activate sets activate=true so the bridge will foreground", () => {
    const action = parseMacosCommand(["macos", "open", "TextEdit", "--activate"]) as Record<string, unknown>
    expect(action.type).toBe("macos_compound")
    expect(action.sub).toBe("open")
    expect(action.activate).toBe(true)
  })

  test("click --app routes the synthesized event to a specific PID via the bridge", () => {
    const action = parseMacosCommand(["macos", "click", "100,200", "--app", "TextEdit"]) as Record<string, unknown>
    expect(action.type).toBe("macos_click")
    expect(action.coords).toBe("100,200")
    expect(action.app).toBe("TextEdit")
  })

  test("--window names the delivery window on every input verb", () => {
    const cases: string[][] = [
      ["macos", "click", "100,200", "--app", "TextEdit", "--window", "4242"],
      ["macos", "type", "hello", "--app", "TextEdit", "--window", "4242"],
      ["macos", "type", "--secret", "admin", "--app", "TextEdit", "--window", "4242"],
      ["macos", "keys", "Meta+A", "--pid", "1234", "--window", "4242"],
      ["macos", "scroll", "down", "300", "--app", "TextEdit", "--window", "4242"],
      ["macos", "drag", "10,20", "30,40", "--app", "TextEdit", "--window", "4242"],
    ]
    for (const argv of cases) {
      const action = parseMacosCommand(argv) as Record<string, unknown>
      expect(action.window).toBe(4242)
    }
    // No flag, no field: the bridge then picks the window itself.
    expect((parseMacosCommand(["macos", "click", "100,200", "--app", "TextEdit"]) as Record<string, unknown>).window).toBeUndefined()
    // The id is not swallowed as typed text or as a secret positional.
    expect((parseMacosCommand(["macos", "type", "hello", "--window", "4242"]) as Record<string, unknown>).text).toBe("hello")
  })

  test("--window refuses anything but a numeric id instead of dropping it", () => {
    // A dropped id would send the input to the frontmost window. 'e5' is the
    // ref 'macos windows' prints beside the windowId.
    const realExit = process.exit
    const realError = console.error
    const errors: string[] = []
    process.exit = ((code?: number) => { throw new Error(`__exit_${code}`) }) as never
    console.error = (...args: unknown[]) => { errors.push(args.join(" ")) }
    try {
      for (const bad of ["e5", "12abc", "0", "-3", "4.2", "4294967296"]) {
        expect(() => parseMacosCommand(["macos", "click", "100,200", "--window", bad])).toThrow("__exit_1")
      }
      expect(() => parseMacosCommand(["macos", "keys", "Meta+A", "--app", "TextEdit", "--window"])).toThrow("__exit_1")
    } finally {
      process.exit = realExit
      console.error = realError
    }
    expect(errors).toHaveLength(7)
    expect(errors[0]).toContain("--window takes a numeric window id")
  })

  test("screenshot --window takes only a numeric window id (issue #318)", () => {
    // `--window e864` used to parse to nothing, and the bridge then captured the
    // app's largest window and reported success.
    expect(parseMacosCommand(["macos", "screenshot", "--app", "Brave Browser", "--window", "2198", "--save"]))
      .toMatchObject({ type: "macos_screenshot", app: "Brave Browser", window: 2198, save: true })
    expect((parseMacosCommand(["macos", "screenshot", "--app", "Brave Browser"]) as Record<string, unknown>).window).toBeUndefined()
    const realExit = process.exit
    const realError = console.error
    const errors: string[] = []
    process.exit = ((code?: number) => { throw new Error(`__exit_${code}`) }) as never
    console.error = (...args: unknown[]) => { errors.push(args.join(" ")) }
    try {
      for (const bad of ["e864", "2198abc", "0", "-3"]) {
        expect(() => parseMacosCommand(["macos", "screenshot", "--app", "Brave Browser", "--window", bad, "--save"])).toThrow("__exit_1")
        expect(() => parseMacosCommand(["macos", "screenshot", "--window=" + bad, "--region=0,0,80,40"])).toThrow("__exit_1")
      }
      expect(() => parseMacosCommand(["macos", "screenshot", "--window"])).toThrow("__exit_1")
    } finally {
      process.exit = realExit
      console.error = realError
    }
    expect(errors).toHaveLength(9)
    expect(errors[0]).toContain("got 'e864'")
    // The desktop (Windows/Linux) parse is unchanged: strict, and it throws.
    expect(parseMacosCommand(["macos", "screenshot", "--window", "77"], undefined, true)).toMatchObject({ window: 77 })
    expect(() => parseMacosCommand(["macos", "screenshot", "--window", "e864"], undefined, true)).toThrow("safe integer")
  })

  test("screenshot retains the requested capture target with either flag spelling", () => {
    const parse = (...args: string[]) => parseMacosCommand(["macos", "screenshot", ...args])
    const crop = ["--region", "0,0,80,40", "--out=peercheck.png"]
    expect(parse("--window=993", ...crop)).toMatchObject({window: 993, region: {x: 0, y: 0, width: 80, height: 40}})
    expect(parse("--app=My Fixture", "--region=0,0,80,40")).toMatchObject({app: "My Fixture"})
    expect(parse("--no-ws", "--app=Fixture", "--window=993", ...crop)).toMatchObject({app: "Fixture", window: 993})
    expect(parse("--window=993", "--app=Fixture")).toEqual(parse("--window", "993", "--app", "Fixture"))
    expect(parse("--display=3", "--mode=display")).toMatchObject({display: 3, mode: "display"})
    for (const bad of [["--app="], ["--app"], ["--display=3a"], ["--window=4", "--window", "5"],
      ["--app", "X", "--app=Y"], ["--pid=9"], ["--element=e2"], ["--window=4", "--mode=display"],
      ["--windowId=993"], ["--application", "Fixture"], ["--mode=typo"], ["window=993"],
      ["-window", "993"], ["-window=993"], ["--app", "My", "Fixture"], ["--save", "window=993"]]) {
      expect(() => parse(...bad, ...crop)).toThrow()
    }
  })

  test("screenshot --region crops on macOS and still refuses on the shared desktop surface (issue #318)", () => {
    const crop = ["macos", "screenshot", "--region=0,0,80,40", "--out=peercheck.png"]
    expect(parseMacosCommand(crop)?.region).toEqual({ x: 0, y: 0, width: 80, height: 40 })
    expect(() => parseMacosCommand(crop, undefined, true)).toThrow("desktop screenshot has no --region")
    expect(() => parseMacosCommand([...crop, "--region", "1,2,3,4"])).toThrow("--region")
    for (const bad of ["", "invalid", "1,2,3,0"]) {
      expect(() => parseMacosCommand(["macos", "screenshot", "--region=" + bad])).toThrow("--region")
    }
    // macOS crops in the bridge; the shared desktop surface still has no region capture.
    expect(parseMacosCommand(["macos", "screenshot", "--region", "10,20,100,50.5", "--save"])).toMatchObject({ type: "macos_screenshot", region: { x: 10, y: 20, width: 100, height: 50.5 }, save: true })
    for (const bad of ["0,0,100", "0,0,0,100", "-1,0,10,10", "a,b,c,d", "0,0,100,100,5", "0,,10,10", "0x10,0,10,10", "1e2,0,10,10", "+5,0,10,10", ".5,0,10,10", "0,0,Infinity,10", `0,0,${"9".repeat(400)},10`]) {
      expect(() => parseMacosCommand(["macos", "screenshot", "--region", bad])).toThrow("--region takes x,y,width,height in points")
    }
    expect(() => parseMacosCommand(["macos", "screenshot", "--region"])).toThrow("--region takes x,y,width,height in points")
    // The desktop (Windows/Linux) action has no region field either; it refuses too.
    expect(() => parseMacosCommand(["macos", "screenshot", "--region", "0,0,100,100"], undefined, true)).toThrow("desktop screenshot has no --region")
  })

  test("type --app carries the app target through to the bridge", () => {
    const action = parseMacosCommand(["macos", "type", "hello", "--app", "TextEdit"]) as Record<string, unknown>
    expect(action.type).toBe("macos_type")
    expect(action.text).toBe("hello")
    expect(action.app).toBe("TextEdit")
  })

  test("keys --pid carries an explicit PID target through to the bridge", () => {
    const action = parseMacosCommand(["macos", "keys", "Meta+A", "--pid", "1234"]) as Record<string, unknown>
    expect(action.type).toBe("macos_keys")
    expect(action.keys).toBe("Meta+A")
    expect(action.pid).toBe(1234)
  })

  test("drag --app carries app target through to the bridge", () => {
    const action = parseMacosCommand(["macos", "drag", "100,100", "200,200", "--app", "Finder"]) as Record<string, unknown>
    expect(action.type).toBe("macos_drag")
    expect(action.app).toBe("Finder")
  })

  test("capture frame defaults to no explicit timeout", () => {
    const action = parseMacosCommand(["macos", "capture", "frame"]) as Record<string, unknown>
    expect(action.type).toBe("macos_capture")
    expect(action.sub).toBe("frame")
    expect(action.timeoutMs).toBeUndefined()
  })

  test("capture frame --timeout-ms threads through to the bridge", () => {
    const action = parseMacosCommand(["macos", "capture", "frame", "--timeout-ms", "3000"]) as Record<string, unknown>
    expect(action.type).toBe("macos_capture")
    expect(action.sub).toBe("frame")
    expect(action.timeoutMs).toBe(3000)
  })

  test("macos monitor start parses task metadata", () => {
    const action = parseMacosCommand([
      "macos", "monitor", "start",
      "--task", "Teach Slack triage",
      "--mode", "human-teach",
      "--app", "Slack",
      "--retention-policy", "retain-short",
      "--guard-policy", "approval-required",
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_monitor")
    expect(action.sub).toBe("start")
    expect(action.taskRef).toBe("Teach Slack triage")
    expect(action.taskMode).toBe("human-teach")
    expect(action.app).toBe("Slack")
    expect(action.retentionPolicyId).toBe("retain-short")
    expect(action.guardPolicyId).toBe("approval-required")
  })

  test("trust with no flags is read-only — no prompt fields are true", () => {
    const action = parseMacosCommand(["macos", "trust"]) as Record<string, unknown>
    expect(action.type).toBe("macos_trust")
    expect(action.noPrompt).toBe(false)
    expect(action.prompt).toBe(false)
    expect(action.walkthrough).toBe(false)
    expect(action.accessibilityPrompt).toBe(false)
    expect(action.screenPrompt).toBe(false)
    expect(action.microphonePrompt).toBe(false)
  })

  test("trust --prompt fans out to all three prompt families", () => {
    const action = parseMacosCommand(["macos", "trust", "--prompt"]) as Record<string, unknown>
    expect(action.prompt).toBe(true)
    expect(action.walkthrough).toBe(false)
    expect(action.noPrompt).toBe(false)
  })

  test("trust --walkthrough implies prompt", () => {
    const action = parseMacosCommand(["macos", "trust", "--walkthrough"]) as Record<string, unknown>
    expect(action.prompt).toBe(true)
    expect(action.walkthrough).toBe(true)
  })

  test("trust --microphone-prompt only sets the microphone prompt flag", () => {
    const action = parseMacosCommand(["macos", "trust", "--microphone-prompt"]) as Record<string, unknown>
    expect(action.microphonePrompt).toBe(true)
    expect(action.accessibilityPrompt).toBe(false)
    expect(action.screenPrompt).toBe(false)
    expect(action.prompt).toBe(false)
  })

  test("trust --no-prompt forces every prompt flag to false even when others are present", () => {
    const action = parseMacosCommand([
      "macos", "trust",
      "--no-prompt",
      "--prompt",
      "--walkthrough",
      "--accessibility-prompt",
      "--screen-prompt",
      "--microphone-prompt",
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_trust")
    expect(action.noPrompt).toBe(true)
    expect(action.prompt).toBe(false)
    expect(action.walkthrough).toBe(false)
    expect(action.accessibilityPrompt).toBe(false)
    expect(action.screenPrompt).toBe(false)
    expect(action.microphonePrompt).toBe(false)
  })

  test("trust --no-prompt alone yields a clean read-only payload", () => {
    const action = parseMacosCommand(["macos", "trust", "--no-prompt"]) as Record<string, unknown>
    expect(action.noPrompt).toBe(true)
    expect(action.prompt).toBe(false)
  })

  test("tcc status parses target", () => {
    const action = parseMacosCommand(["macos", "tcc", "status", "--target", "host"]) as Record<string, unknown>
    expect(action.type).toBe("macos_tcc_status")
    expect(action.sub).toBe("status")
    expect(action.target).toBe("host")
  })

  test("tcc profile generate parses output and services", () => {
    const action = parseMacosCommand([
      "macos", "tcc", "profile", "generate",
      "--target", "host",
      "--out", "/tmp/interceptor.mobileconfig",
      "--service", "Accessibility,PostEvent",
      "--full-disk",
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_tcc_profile_generate")
    expect(action.sub).toBe("profile_generate")
    expect(action.out).toBe("/tmp/interceptor.mobileconfig")
    expect(action.services).toEqual(["Accessibility", "PostEvent"])
    expect(action.fullDisk).toBe(true)
  })

  test("intent dispatch parses pure JXA", () => {
    const action = parseMacosCommand(["macos", "intent", "dispatch", "--jxa", "1 + 1"]) as Record<string, unknown>
    expect(action.type).toBe("macos_intent_dispatch")
    expect(action.jxa).toBe("1 + 1")
    expect(action.bundleId).toBeUndefined()
  })

  test("intent dispatch parses bundle-targeted JXA", () => {
    const action = parseMacosCommand([
      "macos", "intent", "dispatch",
      "--bundle", "com.apple.finder",
      "--jxa", "target.name()"
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_intent_dispatch")
    expect(action.bundleId).toBe("com.apple.finder")
    expect(action.jxa).toBe("target.name()")
  })

  test("intent dispatch keeps deprecated --javascript as a JXA alias", () => {
    const action = parseMacosCommand(["macos", "intent", "dispatch", "--javascript", "1 + 1"]) as Record<string, unknown>
    expect(action.type).toBe("macos_intent_dispatch")
    expect(action.jxa).toBe("1 + 1")
  })

  test("script run parses pure JXA", () => {
    const action = parseMacosCommand(["macos", "script", "run", "--jxa", "1 + 1"]) as Record<string, unknown>
    expect(action.type).toBe("macos_script_run")
    expect(action.jxa).toBe("1 + 1")
    expect(action.bundleId).toBeUndefined()
  })

  test("script run parses bundle-targeted JXA", () => {
    const action = parseMacosCommand([
      "macos", "script", "run",
      "--bundle", "com.apple.finder",
      "--jxa", "target.name()"
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_script_run")
    expect(action.bundleId).toBe("com.apple.finder")
    expect(action.jxa).toBe("target.name()")
  })

  test("script run parses JXA argv", () => {
    const action = parseMacosCommand([
      "macos", "script", "run",
      "--jxa", "run = argv => argv.join('|')",
      "--args", "[\"alpha\",\"beta\"]"
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_script_run")
    expect(action.args).toEqual(["alpha", "beta"])
  })

  test("script run parses JavaScriptCore inline source", () => {
    const action = parseMacosCommand(["macos", "script", "run", "--jsc", "1 + 1"]) as Record<string, unknown>
    expect(action.type).toBe("macos_script_run")
    expect(action.jsc).toBe("1 + 1")
    expect(action.bundleId).toBeUndefined()
  })

  test("script run parses JavaScriptCore argv", () => {
    const action = parseMacosCommand([
      "macos", "script", "run",
      "--jsc", "run = argv => argv.join('|')",
      "--args", "[\"alpha\",\"beta\"]"
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_script_run")
    expect(action.jsc).toBe("run = argv => argv.join('|')")
    expect(action.args).toEqual(["alpha", "beta"])
  })

  // help advertises `tree --max-chars` but the parser
  // used to drop it. These lock the fix so the drift cannot regress.
  test("tree --max-chars is forwarded to the bridge", () => {
    const action = parseMacosCommand(["macos", "tree", "--app", "Finder", "--max-chars", "1000"]) as Record<string, unknown>
    expect(action.type).toBe("macos_tree")
    expect(action.maxChars).toBe(1000)
  })

  test("tree without --max-chars defaults to 50000", () => {
    const action = parseMacosCommand(["macos", "tree", "--app", "Finder"]) as Record<string, unknown>
    expect(action.type).toBe("macos_tree")
    expect(action.maxChars).toBe(50000)
  })

  test("tree still forwards app/pid/filter/depth alongside max-chars", () => {
    const action = parseMacosCommand([
      "macos", "tree", "--pid", "4242", "--filter", "all", "--depth", "5", "--max-chars", "20000",
    ]) as Record<string, unknown>
    expect(action.pid).toBe(4242)
    expect(action.filter).toBe("all")
    expect(action.depth).toBe(5)
    expect(action.maxChars).toBe(20000)
  })

  // traversal-bound flags reach the bridge (which clamps them).
  test("tree forwards --max-nodes and --max-ms when present", () => {
    const action = parseMacosCommand([
      "macos", "tree", "--app", "Finder", "--max-nodes", "500", "--max-ms", "3000",
    ]) as Record<string, unknown>
    expect(action.maxNodes).toBe(500)
    expect(action.maxMs).toBe(3000)
  })

  test("tree omits max-nodes/max-ms when absent (bridge applies defaults)", () => {
    const action = parseMacosCommand(["macos", "tree", "--app", "Finder"]) as Record<string, unknown>
    expect(action.maxNodes).toBeUndefined()
    expect(action.maxMs).toBeUndefined()
  })

  // find/focused/windows now forward --pid (previously dropped).
  test("find forwards --pid and traversal bounds", () => {
    const action = parseMacosCommand([
      "macos", "find", "Save", "--pid", "77", "--max-nodes", "800",
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_find")
    expect(action.query).toBe("Save")
    expect(action.pid).toBe(77)
    expect(action.maxNodes).toBe(800)
  })

  test("focused and windows forward --pid", () => {
    const f = parseMacosCommand(["macos", "focused", "--pid", "88"]) as Record<string, unknown>
    expect(f.type).toBe("macos_focused")
    expect(f.pid).toBe(88)
    const w = parseMacosCommand(["macos", "windows", "--pid", "99"]) as Record<string, unknown>
    expect(w.type).toBe("macos_windows")
    expect(w.pid).toBe(99)
  })

  // PhotosDomain casts size with `as? Int` — a string forward is silently
  // dropped and the resize/encode branch becomes unreachable (#187).
  test("photos export forwards --size as an int and --format as a string", () => {
    const action = parseMacosCommand([
      "macos", "photos", "export", "ABC/L0/001", "--out", "/tmp/x.png", "--size", "400", "--format", "png",
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_photos")
    expect(action.size).toBe(400)
    expect(action.format).toBe("png")
    expect(action.out).toBe("/tmp/x.png")
  })

  test("photos thumbnail forwards --size as an int", () => {
    const action = parseMacosCommand([
      "macos", "photos", "thumbnail", "ABC/L0/001", "--size", "512",
    ]) as Record<string, unknown>
    expect(action.type).toBe("macos_photos")
    expect(action.size).toBe(512)
  })
})

// A flag before the name, ref or text was read as that name, ref or text:
// `macos open --app Messages` asked macOS for an app called "--app". A leading
// flag with a well-formed value now moves behind the rest, so the command parses
// exactly like the flag-last form that always worked.
describe("macos flags before the positional", () => {
  const parse = (...args: string[]) => parseMacosCommand(["macos", ...args]) as Record<string, unknown>
  const same = (first: string[], last: string[]) => expect(parse(...first)).toEqual(parse(...last))

  test("open takes the app from --app or the name, wherever the flags sit", () => {
    expect(parse("open", "--app", "Messages")).toEqual(parse("open", "Messages"))
    expect(parse("open", "--app=System Settings")).toMatchObject({ app: "System Settings", activate: false })
    same(["open", "--activate", "Messages"], ["open", "Messages", "--activate"])
    same(["open", "--filter", "all", "--depth", "3", "Messages"], ["open", "Messages", "--filter", "all", "--depth", "3"])
    same(["open", "--app", "Messages", "--activate"], ["open", "Messages", "--activate"])
    expect(parse("open", "--pid", "123")).toMatchObject({ pid: 123 })
    expect(parse("open", "--pid", "123").app).toBeUndefined()
    // Two apps in one command is refused, not guessed.
    expect(() => parse("open", "--app", "Notes", "Calculator", "--activate")).toThrow("takes one app")
    expect(() => parse("open", "--activate", "Calculator", "--app", "Notes")).toThrow("takes one app")
  })

  test("a leading target flag gives the same command as the flag-last form", () => {
    same(["click", "--app", "Finder", "e5"], ["click", "e5", "--app", "Finder"])
    same(["click", "--double", "e5"], ["click", "e5", "--double"])
    same(["scroll", "--ref", "e9", "down", "2"], ["scroll", "down", "2", "--ref", "e9"])
    same(["type", "--window", "7", "e5", "hi"], ["type", "e5", "hi", "--window", "7"])
    same(["click", "--right", "--app=Finder", "--window", "7", "100,200"], ["click", "100,200", "--right", "--app", "Finder", "--window", "7"])
    same(["keys", "--app", "Notes", "cmd+a"], ["keys", "cmd+a", "--app", "Notes"])
    same(["keys", "--pid=77", "cmd+a"], ["keys", "cmd+a", "--pid", "77"])
    same(["type", "--app", "Notes", "e5", "hi"], ["type", "e5", "hi", "--app", "Notes"])
    same(["type", "--app", "Notes", "hello"], ["type", "hello", "--app", "Notes"])
    same(["type", "--window", "7", "--app", "Notes", "--per-char", "hello"], ["type", "hello", "--per-char", "--window", "7", "--app", "Notes"])
    same(["type", "--app", "Notes", "--secret", "pw"], ["type", "--secret", "pw", "--app", "Notes"])
    same(["drag", "--app", "Finder", "e1", "e2"], ["drag", "e1", "e2", "--app", "Finder"])
    same(["scroll", "--app", "Finder", "up", "3"], ["scroll", "up", "3", "--app", "Finder"])
    same(["find", "--app", "Finder", "Downloads"], ["find", "Downloads", "--app", "Finder"])
    same(["find", "--role", "button", "OK"], ["find", "OK", "--role", "button"])
    // A second, different flag after the positional is fine: nothing is said twice.
    same(["click", "--app", "Finder", "85,200", "--window", "7"], ["click", "85,200", "--window", "7", "--app", "Finder"])
    same(["type", "--app", "Notes", "constructor"], ["type", "constructor", "--app", "Notes"])
    expect(parse("type", "--app", "Notes", "e5", "hi")).toEqual({ type: "macos_type", ref: "e5", text: "hi", app: "Notes" })
    expect(parse("type", "--app", "Notes", "e5", "--window", "7", "hi"))
      .toEqual({ type: "macos_type", ref: "e5", text: "hi", app: "Notes", window: 7 })
    expect(parse("scroll", "--app", "Finder", "up", "3")).toMatchObject({ direction: "up", amount: 3, app: "Finder" })
  })

  test("a target flag cannot replace missing text, height or y", () => {
    expect(() => parse("type", "e5", "--app", "Notes")).toThrow("text")
    expect(parse("resize", "e5", "--width", "800")).toStrictEqual({ type: "macos_resize", ref: "e5", width: 800, height: undefined })
    expect(parse("move", "e5", "--x", "100")).toStrictEqual({ type: "macos_move", ref: "e5", x: 100, y: 0 })
    expect(parse("resize", "e5", "800", "600")).toStrictEqual({ type: "macos_resize", ref: "e5", width: 800, height: 600 })
    expect(parse("move", "e5", "-40", "70")).toStrictEqual({ type: "macos_move", ref: "e5", x: -40, y: 70 })
  })

  test("geometry requires a ref before any flags", () => {
    expect(() => parse("resize", "--app", "Finder", "e5", "--width", "5", "--height", "6")).toThrow("ref")
    expect(() => parse("move", "--x", "1", "--y", "2", "e5")).toThrow("ref")
  })

  // Preserve the remaining 2.1.25 compatibility cases.
  test("a malformed flag, a flag the Mac path does not take, and every positional-first command parse as before", () => {
    const unchanged: [string[], Record<string, unknown>][] = [
      // A bad target value must not turn into input with no target.
      [["click", "--pid", "bad", "85,200"], { type: "macos_click", ref: "--pid", double: false, right: false }],
      [["keys", "--pid", "abc", "cmd+a"], { type: "macos_keys", keys: "--pid" }],
      [["drag", "--pid", "bogus", "1,2", "3,4"], { type: "macos_drag", from: "--pid", to: "bogus" }],
      [["click", "--background-only", "85,200"], { type: "macos_click", ref: "--background-only", double: false, right: false }],
      [["click", "--window-title", "Notes", "85,200"], { type: "macos_click", ref: "--window-title", double: false, right: false }],
      [["click", "--x", "85", "--y", "200"], { type: "macos_click", ref: "--x", double: false, right: false }],
      [["open", "--pid", "abc", "Messages"], { type: "macos_compound", sub: "open", app: "--pid", filter: "interactive", depth: 10, activate: false }],
      [["open", "--activate"], { type: "macos_compound", sub: "open", app: "--activate", filter: "interactive", depth: 10, activate: true }],
      [["open", "--filter", "all"], { type: "macos_compound", sub: "open", app: "--filter", filter: "all", depth: 10, activate: false }],
      // A flag given twice, or a bad target later in the command: the first one given still decides, so nothing moves.
      [["click", "--pid", "77", "85,200", "--pid", "bad"], { type: "macos_click", ref: "--pid", double: false, right: false, pid: 77 }],
      [["click", "--double", "85,200", "--pid", "bad"], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["click", "--double", "85,200", "--pid=77"], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["click", "--app", "Finder", "85,200", "--app"], { type: "macos_click", ref: "--app", double: false, right: false, app: "Finder" }],
      [["keys", "--app", "Notes", "cmd+a", "--pid", "x"], { type: "macos_keys", keys: "--app", app: "Notes" }],
      [["find", "--role", "button", "OK", "--role", "link"], { type: "macos_find", query: "--role", role: "button" }],
      // An empty = form, the same flag twice in front, and a bad target after open's name.
      [["click", "--double", "85,200", "--pid="], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["click", "--double", "85,200", "--app="], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["click", "--double", "85,200", "--window="], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["scroll", "--pid=88", "--pid", "77", "up", "3"], { type: "macos_scroll", direction: "down", amount: 300, pid: 77 }],
      [["click", "--app", "A", "--app", "B", "e5"], { type: "macos_click", ref: "--app", double: false, right: false, app: "A" }],
      [["open", "--activate", "Notes", "--pid", "bad"], { type: "macos_compound", sub: "open", app: "--activate", filter: "interactive", depth: 10, activate: true }],
      [["open", "--activate", "Notes", "--pid="], { type: "macos_compound", sub: "open", app: "--activate", filter: "interactive", depth: 10, activate: true }],
      [["open", "--pid", "5", "--pid", "6"], { type: "macos_compound", sub: "open", app: "--pid", pid: 5, filter: "interactive", depth: 10, activate: false }],
      [["open", "--activate", "Notes", "extra"], { type: "macos_compound", sub: "open", app: "--activate", filter: "interactive", depth: 10, activate: true }],
      // A flag left without its value, and a token the table does not know, after the positional.
      [["scroll", "--interval-ms", "77", "--pid=5", "--ref"], { type: "macos_scroll", direction: "down", amount: 300, intervalMs: 77 }],
      [["scroll", "--app", "Finder", "up", "3", "--ref"], { type: "macos_scroll", direction: "down", amount: 300, app: "Finder" }],
      [["type", "--app", "Notes", "e5", "--force"], { type: "macos_type", text: "--app", app: "Notes" }],
      [["click", "--app", "Finder", "e5", "--background-only"], { type: "macos_click", ref: "--app", double: false, right: false, app: "Finder" }],
      [["open", "--activate", "e9", "--pid=5"], { type: "macos_compound", sub: "open", app: "--activate", filter: "interactive", depth: 10, activate: true }],
      // Flags and nothing else: there is no ref, keys or text to put in front.
      [["keys", "--pid=5"], { type: "macos_keys", keys: "--pid=5" }],
      [["click", "--window=7"], { type: "macos_click", ref: "--window=7", double: false, right: false }],
      [["click", "--app", "Finder"], { type: "macos_click", ref: "--app", double: false, right: false, app: "Finder" }],
      // A boolean twice, a drag with one end, and a type whose only argument looks like a ref.
      [["click", "--double", "85,200", "--double"], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["click", "--double", "--double", "e5"], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["open", "--activate", "Notes", "--activate"], { type: "macos_compound", sub: "open", app: "--activate", filter: "interactive", depth: 10, activate: true }],
      [["type", "--app", "Notes", "e5"], { type: "macos_type", text: "--app", app: "Notes" }],
      [["type", "--app", "Notes", "e5", "--per-char"], { type: "macos_type", text: "--app", perChar: true, app: "Notes" }],
      [["drag", "--app", "Finder", "e1"], { type: "macos_drag", from: "--app", to: "Finder", app: "Finder" }],
      [["drag", "--app", "Finder", "e1", "--window", "7"], { type: "macos_drag", from: "--app", to: "Finder", app: "Finder", window: 7 }],
      // No app, process or ref named: left exactly as the old parser read it (the flag becomes
      // the argument). Pinned so that a change to these readings is a deliberate one.
      [["click", "--double", "85,200"], { type: "macos_click", ref: "--double", double: true, right: false }],
      [["click", "--window", "7", "85,200"], { type: "macos_click", ref: "--window", double: false, right: false, window: 7 }],
      [["keys", "--window", "7", "cmd+a"], { type: "macos_keys", keys: "--window", window: 7 }],
      [["type", "--window", "7", "hello"], { type: "macos_type", text: "--window", window: 7 }],
      [["scroll", "--times", "2", "up", "3"], { type: "macos_scroll", direction: "down", amount: 300, times: 2 }],
      [["drag", "--window", "7", "1,2", "3,4"], { type: "macos_drag", from: "--window", to: "7", window: 7 }],
      // A scroll direction that is not one: untouched.
      [["scroll", "--app", "Finder", "e9"], { type: "macos_scroll", direction: "down", amount: 300, app: "Finder" }],
      // An argument after a flag, an empty argument, a number that is not one: the parsers read by position, so untouched.
      [["type", "--window", "7", "e5", ""], { type: "macos_type", text: "--window", window: 7 }],
      [["scroll", "--app", "Notes", "up", "--ref", "e5", "3"], { type: "macos_scroll", direction: "down", amount: 300, ref: "e5", app: "Notes" }],
      [["scroll", "--app", "Notes", "up", "x"], { type: "macos_scroll", direction: "down", amount: 300, app: "Notes" }],
      [["type", "--app", "Notes", "hello", "world"], { type: "macos_type", text: "--app", app: "Notes" }],
      [["click", "--app", "Finder", "e5", "e6"], { type: "macos_click", ref: "--app", double: false, right: false, app: "Finder" }],
      [["open", "--pid", "77", ""], { type: "macos_compound", sub: "open", app: "--pid", pid: 77, filter: "interactive", depth: 10, activate: false }],
      // Numbers the later code would refuse or lose: a window id of 0, a leading zero, past 32 bits, 309 digits.
      [["click", "--window=0", "e5"], { type: "macos_click", ref: "--window=0", double: false, right: false }],
      [["click", "--window=07", "e5"], { type: "macos_click", ref: "--window=07", double: false, right: false }],
      [["click", "--window=4294967296", "e5"], { type: "macos_click", ref: "--window=4294967296", double: false, right: false }],
      [["keys", "--pid=" + "9".repeat(309), "cmd+a"], { type: "macos_keys", keys: "--pid=" + "9".repeat(309) }],
      [["click", "--pid", "2147483648", "e5"], { type: "macos_click", ref: "--pid", double: false, right: false, pid: 2147483648 }],
      [["click", "--pid", "0", "e5"], { type: "macos_click", ref: "--pid", double: false, right: false, pid: 0 }],
      [["scroll", "--app", "Finder", "up", "07"], { type: "macos_scroll", direction: "down", amount: 300, app: "Finder" }],
      [["click", "--app", " ", "e5"], { type: "macos_click", ref: "--app", double: false, right: false, app: " " }],
      [["open", "--depth", "0", "Finder"], { type: "macos_compound", sub: "open", app: "--depth", filter: "interactive", depth: 10, activate: false }],
      // Words that are also members of every JavaScript object.
      [["type", "constructor", "--app", "Notes"], { type: "macos_type", text: "constructor", app: "Notes" }],
      [["type", "toString"], { type: "macos_type", text: "toString" }],
      [["click", "__proto__"], { type: "macos_click", ref: "__proto__", double: false, right: false }],
      [["open", "constructor"], { type: "macos_compound", sub: "open", app: "constructor", filter: "interactive", depth: 10, activate: false }],
      [["find", "hasOwnProperty", "--app", "Finder"], { type: "macos_find", query: "hasOwnProperty", app: "Finder" }],
      // Text that only looks like a flag is still the text.
      [["type", "--weird text"], { type: "macos_type", text: "--weird text" }],
      [["type", "--"], { type: "macos_type", text: "--" }],
      [["type", "--app"], { type: "macos_type", text: "--app" }],
      [["type", "--app=x"], { type: "macos_type", text: "--app=x" }],
      [["type", "--app", "Notes"], { type: "macos_type", text: "--app", app: "Notes" }],
      [["type", "--pid", "--app", "Notes"], { type: "macos_type", text: "--pid", app: "Notes" }],
      [["find", "--pid", "--app", "Notes"], { type: "macos_find", query: "--pid", app: "Notes" }],
      [["find", "--app=x"], { type: "macos_find", query: "--app=x" }],
      // A positional first: untouched, including the odd ones.
      [["type", "e5", "--background-only"], { type: "macos_type", ref: "e5", text: "--background-only" }],
      [["type", "hello", "--app", "Notes", "--per-char"], { type: "macos_type", text: "hello", perChar: true, app: "Notes" }],
      [["type", "e5", "--secret", "pw"], { type: "macos_type", secret: "pw", ref: "e5" }],
      [["click", "e5", "--app", "Finder"], { type: "macos_click", ref: "e5", double: false, right: false, app: "Finder" }],
      [["open", "Messages"], { type: "macos_compound", sub: "open", app: "Messages", filter: "interactive", depth: 10, activate: false }],
      [["open", "Calculator", "--app", "Notes"], { type: "macos_compound", sub: "open", app: "Calculator", filter: "interactive", depth: 10, activate: false }],
      // Verbs left on their older grammar: a leading flag is still not accepted.
      [["act", "--app", "Finder", "e5"], { type: "macos_compound", sub: "act", ref: "--app", text: "Finder", app: "Finder" }],
      [["action", "--app", "Finder", "e5"], { type: "macos_action", ref: "--app", action: "Finder" }],
      [["value", "e5", "--pid", "42"], { type: "macos_value", ref: "e5", value: "--pid" }],
      [["text", "--selection", "e5"], { type: "macos_text", ref: "--selection", mode: "selection" }],
    ]
    for (const [args, was] of unchanged) expect([args.join(" "), parse(...args)]).toEqual([args.join(" "), was])
    expect(parse("inspect", "--app", "Finder", "e5")).toMatchObject({ sub: "inspect", app: "Finder" })
    // The desktop surface is not touched.
    expect(parseMacosCommand(["macos", "click", "--app", "Finder", "e5"], undefined, true)).toMatchObject({ ref: "--app" })
  })
})
