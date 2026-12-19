import { describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:net"
import { writeFileSync } from "node:fs"

/**
 * `interceptor ios <sub> --help` must print help and exit without sending a
 * daemon request. The top-level CLI routes every `ios … --help` into
 * runIosCommand expecting exactly that; before the guard, `ios setup --help`
 * performed a full build/sign/install on the phone.
 *
 * The socket path points at a nonexistent file inside a scratch TMPDIR, so a
 * regression (help falling through to dispatch) shows up as a connection
 * error + exit 1, never as a request to the real daemon.
 */
function runIosHelp(...args: string[]): { exitCode: number; stdout: string; stderr: string; ms: number } {
  const scratch = mkdtempSync(join(tmpdir(), "ios-cli-help-"))
  const started = Date.now()
  try {
    const result = Bun.spawnSync([process.execPath, resolve("cli/index.ts"), "ios", ...args], {
      env: {
        ...process.env,
        TMPDIR: scratch,
        INTERCEPTOR_SOCKET_PATH: join(scratch, "nope", "interceptor.sock"),
      },
      stdin: "ignore",
    })
    return {
      exitCode: result.exitCode ?? -1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      ms: Date.now() - started,
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe("interceptor ios <sub> --help never dispatches", () => {
  for (const sub of ["setup", "refresh", "install", "unlock", "type", "keys", "tree", "read"]) {
    test(`ios ${sub} --help prints usage and exits 0`, () => {
      const r = runIosHelp(sub, "--help")
      expect(r.exitCode, r.stderr).toBe(0)
      expect(r.stdout).toContain("interceptor ios")
      expect(r.stderr).not.toContain("error:")
    })
  }

  test("ios setup -h is the same short-circuit", () => {
    const r = runIosHelp("setup", "-h")
    expect(r.exitCode, r.stderr).toBe(0)
    expect(r.stdout).toContain("interceptor ios setup")
  })

  test("enable --help shows how to connect a runner without dispatching", () => {
    const r = runIosHelp("enable", "--help")
    expect(r.exitCode, r.stderr).toBe(0)
    expect(r.stdout).toContain("interceptor ios enable")
  })

  test("ios web --help keeps the WebKit lane's own help page", () => {
    const r = runIosHelp("web", "--help")
    expect(r.exitCode, r.stderr).toBe(0)
    expect(r.stdout.toLowerCase()).toContain("web")
  })
})

test("unknown commands fail locally and the valid forms still reach their handlers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-usage-"))
  const path = join(dir, "fixture.sock")
  const pidPath = join(dir, "fixture.pid")
  const preload = join(dir, "daemon-start.ts")
  writeFileSync(preload, `
    import { mock } from "bun:test"
    const path = ${JSON.stringify(resolve("cli/daemon-spawn.ts"))}
    const real = await import(path)
    mock.module(path, () => ({ ...real, ensureDaemon: async () => { throw new Error("fixture: daemon startup attempted") } }))
  `)
  writeFileSync(pidPath, String(process.pid))
  const actions: string[] = []
  let devices: string[] = []
  const server = createServer(socket => {
    let bytes = Buffer.alloc(0)
    socket.on("data", chunk => {
      bytes = Buffer.concat([bytes, Buffer.from(chunk)])
      if (bytes.length < 4 || bytes.length < 4 + bytes.readUInt32LE()) return
      const { id, action } = JSON.parse(bytes.subarray(4).toString())
      actions.push(action.type)
      const data = action.type === "ios_devices" ? { devices } : []
      const body = Buffer.from(JSON.stringify({ id, result: { success: true, data } }))
      const header = Buffer.alloc(4)
      header.writeUInt32LE(body.length)
      socket.end(Buffer.concat([header, body]))
    })
  })
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(path, ok))
  const run = async (args: string, allowStartup = true) => {
    actions.length = 0
    const preloadArgs = allowStartup ? [] : ["--preload", preload]
    const proc = Bun.spawn([process.execPath, ...preloadArgs, resolve("cli/index.ts"), ...args.split(" ")], {
      env: { ...process.env, INTERCEPTOR_CONFIG: join(dir, "config.json"), INTERCEPTOR_SOCKET_PATH: path, INTERCEPTOR_PID_PATH: pidPath, INTERCEPTOR_TEMP: dir, INTERCEPTOR_ALL_SURFACES: "1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { code, out, err, actions: [...actions] }
  }
  try {
    const mac = process.platform === "darwin"
    for (devices of mac ? [[], ["fixture"]] : []) {
      expect((await run("ios")).actions).toEqual(["ios_devices"])
      for (const word of ["launch", "invented"]) {
        const hint = word === "launch" ? " Did you mean 'interceptor ios app launch <bundleId>'?" : ""
        expect(await run("ios " + word, false)).toEqual({ code: 1, out: "", actions: [],
          err: "error: unknown ios verb '" + word + "'. Run 'interceptor help ios' for the verb list." + hint + "\n" })
      }
    }
    const native = mac ? ["ios web", "macos cdp", "macos cdp app", "desktop cdp", "desktop cdp app"] : []
    for (const group of [...native, "window", "contexts", "sessions", "help desktop"]) {
      const invalid = await run(group + " invented", false)
      expect(invalid, group).toMatchObject({ code: 1, out: "", actions: [] })
      expect(invalid.err, group).toContain("invented")
      expect((await run(group)).code, group).toBe(0)
    }
    if (mac) {
      expect((await run("ios scroll sideways", false)).err).toContain("'sideways'")
      expect((await run("ios scroll left --dir right", false)).err).toContain("direction given twice: 'left' and --dir right")
      expect((await run("ios scroll e1 left", false)).err).toContain("expected one positional")
      expect((await run("ios web invented", false)).err).toContain("targets, attach")
      for (const [args, heading] of [["ios web", "interceptor ios web"], ["macos cdp", "interceptor macos cdp <subcommand>"], ["macos cdp app", "interceptor macos cdp app <subcommand>"]]) {
        const result = await run(args, false)
        expect(result).toMatchObject({ code: 0, err: "", actions: [] })
        expect(result.out).toStartWith(heading)
      }
      for (const args of ["ios stream status", "ios screen --out " + dir, "macos cdp raw Browser.getVersion", "desktop cdp status"]) {
        const failed = await run(args, false)
        expect(failed.err, args).toContain("fixture: daemon startup attempted")
        expect(failed.actions).toEqual([])
      }
    }
    expect((await run("contexts default", false)).actions).toEqual([])
    expect((await run("contexts default fixture")).actions).toEqual(["contexts"])
    const windows = await run("window --json")
    expect(windows).toMatchObject({ code: 0, err: "", actions: ["window_list"] })
    expect(JSON.parse(windows.out)).toMatchObject({ success: true })
    const iosHelp = mac ? ["ios --help", "ios setup --help", "ios web --help"] : []
    for (const args of [...iosHelp, "window list", "contexts --verbose", "contexts default", "contexts rename fixture", "sessions 5", "sessions restore 7"]) {
      expect((await run(args)).code, args).toBe(0)
    }
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

describe("the XCTest authorization sheet is documented as a human gate", () => {
  const skill = readFileSync(resolve(".agents/skills/interceptor-ios/SKILL.md"), "utf8")
  const catalog = readFileSync(resolve(".agents/skills/interceptor-ios/references/command-catalog.md"), "utf8")
  const workflow = readFileSync(resolve(".agents/skills/interceptor-ios/workflows/drive-iphone-app.md"), "utf8")
  const help = readFileSync(resolve("cli/commands/ios.ts"), "utf8")
  // The agent manual is AGENTS.md plus the deeper notes it points to in docs/agents/.
  const manual = ["AGENTS.md", ...readdirSync(resolve("docs/agents")).map(f => `docs/agents/${f}`)]
    .map(f => readFileSync(resolve(f), "utf8")).join("\n")

  test("skill, catalog, workflow, help, and manual all carry the stop-and-ask rule", () => {
    for (const [name, text] of Object.entries({ skill, catalog, workflow, help, manual })) {
      expect(text, name).toMatch(/Enable\s+UI\s+Automation/)
      expect(text.toLowerCase(), name).toMatch(/stop and ask|stop and report|report the sheet/)
      expect(text, name).toMatch(/Switch\s+Control/)
      expect(text, name).toMatch(/iPhone\s+Mirroring/)
    }
  })

  test("the help names both new launch failure modes", () => {
    expect(catalog).toContain("run: interceptor ios setup")
    expect(catalog).toContain("exit code")
    expect(manual).toContain("xcodebuild exited with code")
  })
})
