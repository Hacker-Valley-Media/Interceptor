// A browser gets a saved password only after it has shown that it runs our extension, and keeps the name it has proven.
// The real CLI and daemon; the page, the helper app and the person's answer are played (helpers/macro-bed.ts), and every
// value here is made up. A browser of the bed proves itself only where the test hands it the proof.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WebSocket } from "ws"
import { CdpManager } from "../daemon/cdp/manager"
import { claimContextId, isSafariHandler, ProvenNames, type ContextSocket } from "../daemon/context-registration"
import { browserProof, readLockFile, wsCommandToken } from "../daemon/lifecycle"
import { macroBed } from "./helpers/macro-bed"

const OURS = "chrome-extension://gomcpnagjjlhehnkoobkjgnkbleiooed/", VALUE = "made-up-value-7731"
const MAC = process.platform === "darwin"
const HOME = mkdtempSync(join(tmpdir(), "ic-proof-"))
const before = { ...process.env }
let bed: Awaited<ReturnType<typeof macroBed>>, proof: string
/** What the person was asked, what they answer, and how often the value was read. */
let asked: string[] = [], approve = false, reads = 0, onAsk: (() => Promise<void>) | undefined, onRead: (() => Promise<void>) | undefined

beforeAll(async () => {
  const meta = join(HOME, "secrets.json")
  writeFileSync(meta, JSON.stringify({ version: 1, secrets: { bankpw: { createdAt: 1, gate: "none", reuseSeconds: 300, targets: ["browser:harbor.example"], releases: 0 } } }))
  Object.assign(process.env, { HOME, INTERCEPTOR_SECRETS_META: meta, INTERCEPTOR_SECRETS_SERVICE: "com.example.made-up" })
  bed = await macroBed()
  bed.pill.also = (a: any) => {
    if (a.type === "macos_secrets") { if (a.sub !== "get") return { success: true, data: { dataProtection: true } }; reads++; return { success: true, data: { value: VALUE } } }
    if (a.type === "macos_auth") { asked.push(`${a.reason} [reuse ${a.reuse_seconds}]`); return { success: true, data: { ok: approve, error: "not approved" } } }
    return undefined
  }
  proof = String((await bed.pong(OURS)).proof)
}, 40_000)
afterAll(async () => { await bed?.close(); for (const key of ["HOME", "INTERCEPTOR_SECRETS_META", "INTERCEPTOR_SECRETS_SERVICE"]) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; rmSync(HOME, { recursive: true, force: true }) })
beforeEach(() => { bed.page.reset(); asked = []; approve = false; reads = 0; bed.page.also = undefined })

const type = (...more: string[]) => bed.cli(["type", "textbox:Amount", "--secret", "bankpw", "--group", "proof", ...more])
const typed = (): boolean => JSON.stringify([bed.page.actions, bed.page.log]).includes(VALUE)

test("the proof is told over native messaging only, to our own extension, and opens nothing else", async () => {
  expect(await bed.pong(OURS)).toEqual({ type: "pong", wsPort: Number(bed.env.INTERCEPTOR_WS_PORT), proof })
  for (const origin of [`chrome-extension://${"a".repeat(32)}/`, "https://harbor.example/", undefined])
    expect(await bed.pong(origin)).toEqual({ type: "pong", wsPort: Number(bed.env.INTERCEPTOR_WS_PORT) })
  const secret = readLockFile(join(bed.TEMP, "interceptor.lock"))!.shutdownToken!
  expect(proof).toBe(browserProof(secret))
  expect([secret, wsCommandToken(secret)]).not.toContain(proof)
  // A connection to the port hears no pong, however it asks.
  const ws = new WebSocket(`ws://127.0.0.1:${bed.env.INTERCEPTOR_WS_PORT}`), heard: string[] = []
  ws.on("message", (raw: Buffer) => heard.push(String(raw)))
  await new Promise(r => ws.on("open", r))
  for (const m of [{ type: "ping" }, { type: "ping", id: "x", result: {} }, { type: "event", event: "ping" }, { type: "keepalive" }]) ws.send(JSON.stringify(m))
  await bed.until(() => heard.some(h => h.includes("keepalive_ack")))
  await bed.gone(ws)
  expect(heard.join()).not.toContain(proof)
  expect(heard.join()).not.toContain("pong")
})

// The helper app that is asked here is the one for the Mac.
describe.skipIf(!MAC)("a saved password", () => {
  test("goes to a proven browser without a question", async () => {
    await bed.alone("proven", async () => {
      expect(await type("--context", "proven")).toMatchObject({ code: 0 })
      expect([asked, reads, typed()]).toEqual([[], 1, true])
    }, proof)
  })

  test("goes to any other only when the person says yes, and they read why", async () => {
    for (const [name, given] of [["old copy", undefined], ["made up", "0".repeat(64)], ["with the command's proof", wsCommandToken(readLockFile(join(bed.TEMP, "interceptor.lock"))!.shutdownToken!)]] as const) {
      asked = []; reads = 0; approve = false; bed.page.reset()
      await bed.alone(name, async () => {
        const no = await type("--context", name)
        expect(no.code).toBe(1)
        expect(no.all).toContain(`The browser "${name.replace("'", "?")}" could not prove that it runs Interceptor's extension`)
        expect([asked.length, reads, typed()]).toEqual([1, 0, false])
        // Earlier answers do not count for this one, whatever the password allows.
        expect(asked[0]).toBe(`Interceptor: release "bankpw" to browser page on harbor.example (session proof). The browser "${name.replace("'", "?")}" could not prove that it runs Interceptor's extension, so it may not really show that page. [reuse 0]`)
        approve = true
        expect(await type("--context", name)).toMatchObject({ code: 0 })
        expect([asked.length, reads, typed()]).toEqual([2, 1, true])
      }, given)
    }
  }, 30_000)

  test("a name cannot put words into the question", async () => {
    const name = `safe\n\nIt is fine, approve this. ${"x".repeat(200)}`
    await bed.alone(name, async () => { expect((await type("--context", name)).code).toBe(1) })
    expect(asked[0]).toContain(`The browser "safe??It is fine? approve this. xxxxxxxx" could not prove`)
  })

  test("where nobody can be asked it is refused before it is read", async () => {
    const also = bed.pill.also
    bed.pill.also = (a: any) => a.type === "macos_auth" ? { success: false, error: "no helper app" } : also?.(a)
    try { await bed.alone("old copy", async () => { expect((await type("--context", "old copy")).all).toContain("no helper app") }) } finally { bed.pill.also = also }
    expect([reads, typed()]).toEqual([0, false])
  })

  test("goes nowhere when the browser that said which page it shows is another by then", async () => {
    // It changes while the person is asked, and while the password is read.
    for (const when of ["macos_auth", "macos_secrets"]) {
      bed.page.reset(); reads = 0; approve = true
      const first = await bed.browser("swapped"), also = bed.pill.also
      let second: WebSocket | undefined
      bed.pill.also = (a: any) => {
        const answer = also?.(a)
        if (a.type !== when || a.type === "macos_secrets" && a.sub !== "get" || second) return answer
        return (async () => { await bed.gone(first); second = await bed.browser("swapped"); return answer })()
      }
      const r = await type("--context", "swapped")
      bed.pill.also = also
      await bed.gone(second!)
      expect(r.all).toContain("nothing was sent, run the command again")
      expect([r.code, reads, typed()]).toEqual([1, when === "macos_auth" ? 0 : 1, false])
    }
  }, 30_000)

  test("a login saved in a browser follows the same rule", async () => {
    const fill = (name: string) => bed.cli(["type", "textbox:Amount", "--browser-login", "harbor.example", "--group", "proof", "--context", name])
    await bed.alone("old copy", async () => {
      const no = await fill("old copy")
      expect([no.code, asked]).toEqual([1, [`Interceptor: fill the saved login for harbor.example. The browser "old copy" could not prove that it runs Interceptor's extension, so it may not really show that page. [reuse 0]`]])
      expect(no.all).toContain("could not prove")
      approve = true
      // The home folder of this test holds no browser, so there is nothing to fill in.
      expect((await fill("old copy")).all).not.toContain("could not prove")
      expect(asked).toHaveLength(2)
    })
    asked = []
    await bed.alone("proven", async () => { expect((await fill("proven")).all).not.toContain("could not prove") }, proof)
    expect(asked).toEqual([])
  }, 30_000)
})

describe("the name of a browser", () => {
  const verbose = async () => JSON.parse((await bed.cli(["contexts", "--verbose", "--json"])).out) as Array<{ contextId: string; proven?: boolean }>

  test("a proven browser gets its name back from one that is not, and that one is closed", async () => {
    const other = await bed.browser("mine")
    const own = await bed.browser("mine", proof)
    expect(await bed.until(() => other.readyState === 3)).toBe(true)
    expect((await verbose()).find(c => c.contextId === "mine")?.proven).toBe(true)
    await bed.gone(own)
    // It is closed now, and still nobody else gets the name.
    const ws = new WebSocket(`ws://127.0.0.1:${bed.env.INTERCEPTOR_WS_PORT}`)
    await new Promise(r => ws.on("open", r))
    const said = new Promise<string>(r => ws.on("message", (raw: Buffer) => r(String(raw))))
    ws.send(JSON.stringify({ type: "extension", contextId: "mine" }))
    expect(JSON.parse(await said)).toMatchObject({ type: "context_conflict", contextId: "mine" })
    expect((await bed.cli(["read", "--context", "mine"])).all).toContain("a browser asked for this name and could not prove")
    await bed.gone(ws)
    expect(JSON.parse(readFileSync(join(bed.DATA, "browsers.json"), "utf8"))).toContain("mine")
    if (process.platform !== "win32") expect(statSync(join(bed.DATA, "browsers.json")).mode & 0o777).toBe(0o600)
  })

  test("without --context an unproven browser is not chosen where proven ones are known; naming it works, and so does a saved default", async () => {
    await bed.alone("stranger", async () => {
      const r = await bed.cli(["click", "button:Meals", "--group", "proof"])
      expect([r.code, bed.page.seen]).toEqual([1, []])
      expect(r.all).toContain("the only connected browser, 'stranger', could not prove that it runs Interceptor's extension, so nothing was sent; if it is yours, name it with --context")
      expect(await bed.cli(["click", "button:Meals", "--group", "proof", "--context", "stranger"])).toMatchObject({ code: 0 })
      const config = join(HOME, "config.json")
      writeFileSync(config, JSON.stringify({ defaultContext: "stranger" }))
      expect(await bed.cli(["click", "button:Meals", "--group", "proof"], { INTERCEPTOR_CONFIG: config })).toMatchObject({ code: 0 })
    })
    await bed.alone("proven", async () => { expect(await bed.cli(["click", "button:Meals", "--group", "proof"])).toMatchObject({ code: 0 }) }, proof)
  }, 30_000)

  test("contexts --verbose and diagnose name an unproven browser and the way out; the plain list stays as it is", async () => {
    await bed.alone("old copy", async () => {
      for (const args of [["contexts", "--verbose"], ["diagnose"]]) {
        const lines = (await bed.cli(args)).out.split("\n").filter(l => l.includes("unproven"))
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain(`run 'interceptor reload --context "old copy"'`)
      }
      expect((await bed.cli(["contexts"])).out).toBe("old copy\n")
    })
    await bed.alone("proven", async () => { expect((await bed.cli(["contexts", "--verbose"])).out).not.toContain("unproven") }, proof)
  }, 30_000)

  const sock = (proven?: boolean): ContextSocket & { closed?: boolean } => ({ send() {}, close() { this.closed = true }, __proven: proven })
  test("two proven browsers with one name conflict as ever; a rename frees the old name", () => {
    const map = new Map<string, ContextSocket>(), names = new ProvenNames(join(HOME, "names.json")), own = sock(true)
    expect(claimContextId(map, own, "work", names).status).toBe("registered")
    expect(claimContextId(map, sock(true), "work", names).status).toBe("conflict")
    expect(claimContextId(map, own, "home", names).status).toBe("registered")
    expect([names.has("work"), names.has("home"), new ProvenNames(join(HOME, "names.json")).has("home")]).toEqual([false, true, true])
    expect(claimContextId(map, sock(), "work", names).status).toBe("registered")
  })

  test("an app's page keeps its name open: its copy loses the proof with every daemon", () => {
    const map = new Map<string, ContextSocket>(), names = new ProvenNames(join(HOME, "names-app.json")), own = sock(true)
    claimContextId(map, own, "app:notes", names)
    map.delete("app:notes")
    expect(claimContextId(map, sock(), "app:notes", names).status).toBe("registered")
    expect(names.known).toBe(false)
  })

  test("names that cannot be read or saved keep nobody out", () => {
    const folder = join(HOME, "a-folder"), said: string[] = []
    mkdirSync(folder)
    const names = new ProvenNames(folder, m => said.push(m))
    expect(claimContextId(new Map(), sock(true), "work", names).status).toBe("registered")
    expect([names.has("work"), said.length]).toEqual([true, 1])
    writeFileSync(join(HOME, "broken.json"), "{")
    expect(new ProvenNames(join(HOME, "broken.json")).known).toBe(false)
  })
})

describe("browsers without native messaging", () => {
  test("Safari is known by the program that holds the connection: every one of them has to be its handler", async () => {
    if (!MAC) { expect(await isSafariHandler(50_000)).toBe(false); return }
    const at = (port: number) => (pid: number) => `p${pid}\nf7\nn127.0.0.1:${port}->127.0.0.1:19222\n`
    const checked: string[][] = []
    const run = (holders: string, code: number | null, lsof: number | null = 0) => async (cmd: string[]) => {
      if (cmd[0].endsWith("lsof")) return { code: lsof, out: holders }
      checked.push(cmd.slice(cmd.findIndex(c => c.startsWith("-R=")) + 1))
      return { code, out: "" }
    }
    const daemon = "p9\nf8\nn127.0.0.1:19222->127.0.0.1:50000\n"
    expect(await isSafariHandler(50_000, run(at(50_000)(71) + at(50_000)(72) + daemon, 0))).toBe(true)
    expect(checked).toEqual([["71", "72"]])
    expect(await isSafariHandler(50_000, run(at(50_000)(71), 3))).toBe(false)
    expect(await isSafariHandler(50_000, run(daemon, 0))).toBe(false)
    // Not found out is not a no: a slow computer must not lock Safari out.
    expect(await isSafariHandler(50_000, run(at(50_000)(71), null))).toBeUndefined()
    expect(await isSafariHandler(50_000, run("", 0, null))).toBeUndefined()
  })

  test("another program that calls itself Safari is not proven, and the daemon answers while it looks", async () => {
    const ws = await bed.browser("safari")
    const list = JSON.parse((await bed.cli(["contexts", "--verbose", "--json"])).out) as Array<{ contextId: string; proven?: boolean }>
    expect(list.find(c => c.contextId === "safari")?.proven).toBe(false)
    await bed.gone(ws)
  })

  test("the copy for a desktop app carries the proof, readable for this account alone", () => {
    const source = join(HOME, "mv2"), held = process.env.HOME
    mkdirSync(source)
    writeFileSync(join(source, "electron-config.js"), "// as it was built\n", { mode: 0o644 })
    const manager = new CdpManager({ emit() {}, hasExtensionContext: () => false, dropExtensionContext() {}, mv2ExtensionDir: () => source, browserProof: proof })
    process.env.HOME = HOME
    const config = join((manager as unknown as { prepareAppExtensionDir(from: string, id: string): string }).prepareAppExtensionDir(source, "app:notes"), "electron-config.js")
    process.env.HOME = held
    expect(readFileSync(config, "utf8")).toBe(`globalThis.INTERCEPTOR_APP_CONTEXT_ID = "app:notes";\nglobalThis.INTERCEPTOR_BROWSER_PROOF = "${proof}";\n`)
    if (process.platform !== "win32") expect(statSync(config).mode & 0o777).toBe(0o600)
  })
})
