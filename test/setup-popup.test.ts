// The way from the extension popup to `interceptor setup`: who may ask, what is started, and who hears the answer.
// The real daemon; the installed command is a stand-in that writes down how it was started. No app of this Mac is touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WebSocket } from "ws"
import { interceptorCli } from "../daemon/setup"
import { SETUP_APPS } from "../cli/commands/setup"
import { SETUP_APP_IDS } from "../shared/setup-apps"
import { macroBed } from "./helpers/macro-bed"

const OURS = "chrome-extension://gomcpnagjjlhehnkoobkjgnkbleiooed/"
const UNIX = process.platform !== "win32"
const HOME = mkdtempSync(join(tmpdir(), "ic-setup-popup-")), CLI = join(HOME, "interceptor"), RUNS = join(HOME, "runs")
let bed: Awaited<ReturnType<typeof macroBed>>, proof: string

/** What the stand-in was started with, in order: "in <args>" when it starts and "out" when it ends. */
const runs = () => existsSync(RUNS) ? readFileSync(RUNS, "utf-8").trim().split("\n") : []

beforeAll(async () => {
  if (!UNIX) return
  writeFileSync(CLI, `#!/bin/sh\necho "in $*" >> "${RUNS}"\nsleep 0.3\necho out >> "${RUNS}"\necho '{"success":true,"data":{"apps":[]}}'\n`)
  chmodSync(CLI, 0o755)
  process.env.INTERCEPTOR_SETUP_CLI = CLI
  bed = await macroBed()
  proof = String((await bed.pong(OURS)).proof)
}, 40_000)
afterAll(async () => { delete process.env.INTERCEPTOR_SETUP_CLI; await bed?.close(); rmSync(HOME, { recursive: true, force: true }) })

/** A connection to the daemon's port, and everything it hears. */
async function connection(register?: object) {
  const ws = new WebSocket(`ws://127.0.0.1:${bed.env.INTERCEPTOR_WS_PORT}`), heard: any[] = []
  ws.on("message", (raw: Buffer) => heard.push(JSON.parse(String(raw))))
  await new Promise(open => ws.on("open", open))
  const send = (message: object) => ws.send(JSON.stringify(message))
  if (register) { send({ type: "extension", ...register }); await bed.until(() => heard.length > 0) }
  const ask = async (message: object) => {
    const id = crypto.randomUUID()
    send({ type: "setup", id, ...message })
    await bed.until(() => heard.some(h => h.id === id))
    return heard.find(h => h.id === id)
  }
  return { ws, heard, send, ask, close: () => bed.gone(ws) }
}

describe.skipIf(!UNIX)("the daemon", () => {
  test("a proven browser is told that installs are done, and both requests start the command with fixed words", async () => {
    const browser = await connection({ contextId: "setup-a", proof })
    expect(browser.heard[0]).toEqual({ type: "context_registered", contextId: "setup-a", setup: "ready" })
    expect(await browser.ask({})).toMatchObject({ type: "setup_result", result: { success: true, apps: [] } })
    await browser.ask({ install: "claude-desktop" })
    expect(runs().filter(line => line.startsWith("in"))).toEqual(["in setup status --json", "in setup install claude-desktop --json"])
    await browser.close()
  })

  test("nobody else gets an answer, and nothing is started for them", async () => {
    const before = runs().length
    for (const [who, register] of [
      ["no proof", { contextId: "setup-b" }], ["a made-up proof", { contextId: "setup-c", proof: "0".repeat(64) }],
      ["an app's copy with the proof", { contextId: "app:setup", proof }], ["not registered", undefined],
    ] as const) {
      const other = await connection(register)
      if (register) expect(other.heard[0].setup, who).toBe(who.startsWith("an app") ? undefined : "unconfirmed")
      for (const message of [{}, { install: "claude" }]) expect(await other.ask(message), who).toMatchObject({ result: { success: false, error: "refused" } })
      await other.close()
    }
    expect(runs()).toHaveLength(before)
  })

  test("a browser that proved itself and registers again without the proof loses it", async () => {
    const before = runs().length
    const browser = await connection({ contextId: "setup-d", proof })
    browser.send({ type: "extension", contextId: "setup-d", proof: "stale" })
    await bed.until(() => browser.heard.length === 2)
    expect(await browser.ask({ install: "claude" })).toMatchObject({ result: { error: "refused" } })
    expect(runs()).toHaveLength(before)
    await browser.close()
  })

  test("a name that is no app of ours is refused before anything starts", async () => {
    const before = runs().length
    const browser = await connection({ contextId: "setup-e", proof })
    for (const install of ["", "nope", "../claude", "--force", "claude --force", "claude;touch x", "$(id)", "constructor", 1, null, ["claude"], { id: "claude" }]) {
      expect(await browser.ask({ install }), JSON.stringify(install)).toMatchObject({ result: { error: "refused" } })
    }
    expect(runs()).toHaveLength(before)
    await browser.close()
  })

  test("installs run one after the other, and each answer goes only to who asked", async () => {
    const before = runs().length
    const [one, two] = [await connection({ contextId: "setup-f", proof }), await connection({ contextId: "setup-g", proof })]
    await Promise.all([one.ask({ install: "codex" }), one.ask({ install: "codex" }), two.ask({ install: "cursor" })])
    expect(runs().slice(before).map(line => line.split(" ")[0])).toEqual(["in", "out", "in", "out", "in", "out"])
    expect([one, two].map(c => c.heard.filter(h => h.type === "setup_result").length)).toEqual([2, 1])
    await one.close(); await two.close()
  })
})

test("the command is taken from where each package puts it, by a full path and its own name", () => {
  if (!UNIX) return
  const at = (path: string) => { const full = join(HOME, "places", path); mkdirSync(join(full, ".."), { recursive: true }); writeFileSync(full, "", { mode: 0o755 }); return full }
  for (const [daemon, cli] of [["full/interceptor-daemon", "full/interceptor"], ["win/daemon/interceptor-daemon", "win/interceptor"], ["browser/daemon/interceptor-daemon", "browser/dist/interceptor"]]) {
    const there = at(cli)
    expect(interceptorCli(at(daemon), "")).toBe(there)
  }
  // Not a folder of that name, not a file that cannot run, not another program, not a bare name, and none for a daemon from source.
  mkdirSync(join(HOME, "places", "folder", "interceptor"), { recursive: true })
  for (const named of [join(HOME, "places", "folder", "interceptor"), at("other/interceptor-daemon"), "interceptor", "./interceptor"]) expect(interceptorCli(process.execPath, named), named).toBeUndefined()
  const plain = at("plain/interceptor")
  chmodSync(plain, 0o644)
  expect(interceptorCli(process.execPath, plain)).toBeUndefined()
  expect(interceptorCli(process.execPath, "")).toBeUndefined()
})

test("the daemon and the command know the same apps", () => {
  expect(SETUP_APPS.map(app => app.id)).toEqual(SETUP_APP_IDS.filter(id => id !== "chatgpt" || process.platform === "darwin"))
})
