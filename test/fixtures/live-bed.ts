// An isolated `interceptor live`: the source CLI and daemon, a Unix socket server in place of
// the helper app, and fixture agents on PATH. HOME, TMPDIR (live's pid and log files), the
// runtime folders and the port are private, so nothing here reaches the installed daemon, the
// real helper app, a microphone or an account. For test/live-loop.test.ts and
// test/live-registration.test.ts.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ClaudeWindow } from "./claude-window"

/** Agents are looked for in the Applications folder too. This Mac's own apps are not there for any process of a bed. */
const NO_APPS = join(import.meta.dir, "../helpers/no-apps.ts")
const REPO = fileURLToPath(new URL("../..", import.meta.url))
const CLI = join(REPO, "cli/index.ts"), DAEMON = join(REPO, "daemon/index.ts"), AGENT = join(REPO, "test/fixtures/live-moody-agent.ts")

export const alive = (pid: number) => { if (!(pid > 1)) return false; try { process.kill(pid, 0); return true } catch { return false } }

/**
 * Wait for a condition. Generous by default: these tests start real processes on machines that
 * may be busy. With a loop given, its ending first is the failure, said at once.
 */
export async function until(what: string, check: () => unknown, loop?: { done: boolean; out: string; err: string }, ms = 40_000) {
  for (const end = Date.now() + ms; !check(); await Bun.sleep(20)) {
    if (loop?.done && !check()) throw new Error(`the loop ended before ${what}: ${loop.out}${loop.err}`)
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
  }
}

type Reply = { success: boolean; code?: string; error?: string; data?: unknown }
/** What happens to one request instead of an answer. `restart` and `gone` end the helper, with and without coming back. */
export type Fault = "close" | "answer lost" | "restart" | "gone" | "daemon gone" | { afterMs: number } | Reply

/** The helper app's side of `macos_live`: the start, next, stop and queue rules of LiveDomain.swift. */
export class Helper {
  calls: { sub: string; action: any }[] = []
  active = false
  selected = ""
  speak = true
  loopPid = 0
  awayMs = 4_000
  fault?: (sub: string, nth: number) => Fault | undefined
  onDaemonGone = () => {}
  /** What the helper app is asked about the Claude app goes to this window. */
  claude?: ClaudeWindow
  closed = false
  /** The last tap or change of agent, by the clock requests carry. */
  stoppedAt = 0
  private key = ""
  private queue: any[] = []
  private waiter?: (event: object) => void
  private server: any
  private buffers = new Map<any, Buffer>()

  constructor(private dir: string) {
    // Names this live process, so the daemon never tries to start the real helper app.
    writeFileSync(join(dir, "interceptor-bridge.pid"), String(process.pid))
    this.up()
  }
  get path() { return join(this.dir, "interceptor-bridge.sock") }
  count(sub: string) { return this.calls.filter(call => call.sub === sub).length }
  states() { return this.calls.filter(call => call.sub === "state").map(call => ({ state: call.action.state as string, text: (call.action.text ?? "") as string, ...(call.action.need && { need: call.action.need as string }) })) }
  errors() { return this.states().filter(s => s.state === "error").map(s => s.text) }

  up() {
    rmSync(this.path, { force: true })
    this.server = Bun.listen({ unix: this.path, socket: {
      open: s => { this.buffers.set(s, Buffer.alloc(0)) },
      close: s => { this.buffers.delete(s) },
      data: (s, raw) => {
        let buffer = Buffer.concat([this.buffers.get(s) ?? Buffer.alloc(0), Buffer.from(raw)])
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
          const end = 4 + buffer.readUInt32LE(0), { id, action } = JSON.parse(buffer.subarray(4, end).toString())
          buffer = buffer.subarray(end)
          this.request(s, action, reply => {
            const body = Buffer.from(JSON.stringify({ id, result: reply })), head = Buffer.alloc(4)
            head.writeUInt32LE(body.length, 0)
            try { s.write(Buffer.concat([head, body])) } catch {}
          })
        }
        this.buffers.set(s, buffer)
      },
    } })
  }
  /** The process ends: its connections close and what it knew is gone. */
  down() {
    this.active = false; this.loopPid = 0; this.queue = []; this.waiter = undefined; this.stoppedAt = 0
    this.server.stop(true)
    rmSync(this.path, { force: true })
  }

  private request(socket: any, action: any, reply: (reply: Reply) => void) {
    if (this.claude && ["macos_tree", "macos_value"].includes(action.type)) {
      this.claude.helper(action).then(data => reply({ success: true, data }), error => reply({ success: false, code: error.code, error: error.message }))
      return
    }
    if (action.type !== "macos_live") { this.calls.push({ sub: action.type, action }); reply({ success: true, data: { spoke: true } }); return }
    this.calls.push({ sub: action.sub, action })
    const fault = this.fault?.(action.sub, this.count(action.sub))
    if (fault === undefined) this.answer(action, reply)
    else if (typeof fault === "object" && "afterMs" in fault) setTimeout(() => this.answer(action, reply), fault.afterMs)
    else if (typeof fault === "object") reply(fault)
    else if (fault === "daemon gone") this.onDaemonGone()
    else if (fault === "restart" || fault === "gone") { this.down(); if (fault === "restart") setTimeout(() => { if (!this.closed) this.up() }, this.awayMs) }
    else { if (fault === "answer lost") this.answer(action, () => {}); socket.end() }
  }

  private answer(action: any, reply: (reply: Reply) => void) {
    const ok = (data: object) => reply({ success: true, data })
    switch (action.sub) {
      case "start":
        if (!alive(action.pid)) return reply({ success: false, code: "cancelled", error: "the loop that asked for Interceptor Live is no longer running" })
        if (this.active && this.loopPid !== action.pid && alive(this.loopPid)) return reply({ success: false, code: "already_running", error: `Interceptor Live is already running (pid ${this.loopPid})` })
        // The loop that is registered already keeps what the person chose meanwhile (LiveDomain.register).
        if (!(this.active && this.loopPid === action.pid)) Object.assign(this, { selected: action.selected, speak: action.speak ?? true, queue: [] })
        Object.assign(this, { active: true, loopPid: action.pid, key: action.key ?? "ctrl+option+space" })
        return ok({ active: true, key: this.key, fellBack: false, onDevice: true, selected: this.selected, speak: this.speak, waiting: ["harness", "voice"].filter(choice => this.queue.some(e => e.event === choice)) })
      case "stop": {
        const was = this.active, waiting = this.waiter
        this.active = false; this.loopPid = 0; this.queue = []; this.waiter = undefined
        waiting?.({ event: "stopped", reason: "stopped" })
        return ok({ active: false, wasActive: was })
      }
      case "status": return ok({ active: this.active, key: this.key, selected: this.selected, queued: this.queue.length, polling: !!this.waiter, openKey: "ctrl+option+space", speak: this.speak, stoppedAt: this.stoppedAt })
      case "state": if (action.selected) this.selected = action.selected; return ok({ state: action.state })
      case "next": {
        if (!this.active) return reply({ success: false, code: "not_started", error: "live is not started; run interceptor live" })
        if (this.queue.length) return ok(this.queue.shift())
        this.waiter?.({ event: "timeout" })
        const mine = this.waiter = event => ok(event)
        setTimeout(() => { if (this.waiter === mine) { this.waiter = undefined; ok({ event: "timeout" }) } }, action.timeoutMs)
        return
      }
      default: return ok({})
    }
  }

  private push(event: any) {
    const waiting = this.waiter
    this.waiter = undefined
    if (waiting) return waiting(event)
    if (event.event === "harness") this.queue = this.queue.filter(e => e.event !== "utterance" || e.agent === event.id)
    this.queue.push(event)
  }
  /** The person picks an agent in the dropdown. */
  pick(id: string) { const changed = id !== this.selected; if (changed) this.stoppedAt = performance.now(); this.selected = id; this.push({ event: "harness", id, changed }) }
  /** The person uses the "Respond With Voice" item. */
  voice(on: boolean) { this.speak = on; this.push({ event: "voice", enabled: on }) }
  /** The person taps the key: stop. */
  tap() { this.stoppedAt = performance.now(); this.push({ event: "tap" }) }
  /** What the button beside Live's words was for is done. */
  button() { this.push({ event: "button" }) }
  /** The person holds the key and says nothing. */
  silence() { this.push({ event: "silence", seconds: 1 }) }
  /** The person holds the key and says something. */
  say(text: string, audio?: string) { this.push({ event: "utterance", text, agent: this.selected, at: performance.now(), ...(audio ? { audio } : {}) }) }
}

export async function liveBed(modes: Record<string, string> = {}) {
  const dir = mkdtempSync("/tmp/ic-live-") // short: a Unix socket path holds about 100 characters
  for (const sub of ["bin", "home", "run", "bridge", "daemon"]) mkdirSync(join(dir, sub))
  const script = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755) }
  for (const agent of ["claude", "codex"]) script(join(dir, "bin", agent), `exec '${process.execPath}' '${AGENT}' ${agent} '${dir}' "$@"`)
  // Where the CLI finds the daemon it starts itself: under its working folder, before the installed one.
  script(join(dir, "daemon/interceptor-daemon"), `exec '${process.execPath}' '${DAEMON}' "$@"`)
  const mode = (agent: string, value: string) => writeFileSync(join(dir, `${agent}.mode`), value)
  for (const [agent, value] of Object.entries(modes)) mode(agent, value)
  const free = Bun.serve({ port: 0, fetch: () => new Response() }), port = free.port
  free.stop(true)
  const env = {
    HOME: join(dir, "home"), TMPDIR: join(dir, "run"), INTERCEPTOR_TEMP: join(dir, "run"), INTERCEPTOR_BRIDGE_RUNTIME_DIR: join(dir, "bridge"),
    INTERCEPTOR_WS_PORT: String(port), INTERCEPTOR_NO_SKILLS_HINT: "1", PATH: `${join(dir, "bin")}:/usr/bin:/bin`, LC_ALL: "en_US.UTF-8",
    BUN_OPTIONS: `--preload=${NO_APPS}`,
  }
  const helper = new Helper(join(dir, "bridge"))
  const read = (path: string) => { try { return readFileSync(join(dir, path), "utf-8") } catch { return "" } }
  const daemonPid = () => Number(read("run/interceptor.pid").split("\n")[0])
  const daemon = Bun.spawn([process.execPath, DAEMON, "--standalone"], { env, cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  await until("the isolated daemon", () => existsSync(join(dir, "run/interceptor.sock")) && alive(daemonPid()))
  // Only ever a pid that was read and is running: signalling pid 0 would end this test's whole process group.
  helper.onDaemonGone = () => { const pid = daemonPid(); if (alive(pid)) process.kill(pid, "SIGKILL"); for (const f of ["sock", "pid", "lock"]) rmSync(join(dir, `run/interceptor.${f}`), { force: true }) }

  const runs: Bun.Subprocess[] = []
  /** Files loaded into the CLI before it runs. */
  const preload: string[] = []
  const cli = (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, ...preload.flatMap(file => ["--preload", file]), CLI, ...args], { env, cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const run = { proc, out: "", err: "", get done() { return proc.exitCode !== null || proc.signalCode !== null }, get code() { return proc.exitCode } }
    const collect = async (stream: ReadableStream<Uint8Array>, key: "out" | "err") => { const text = new TextDecoder(); for await (const part of stream as any) run[key] += text.decode(part, { stream: true }) }
    const read = Promise.all([collect(proc.stdout, "out"), collect(proc.stderr, "err")])
    runs.push(proc)
    return Object.assign(run, { ended: async () => { await until(`interceptor ${args.join(" ")} to end`, () => run.done, undefined, 60_000); await read; return run } })
  }
  const settings = join(dir, "home/.interceptor/config.json")
  const agents = (): { agent: string; pid: number; event: "started" | "prompt"; text?: string; argv?: string[] }[] => read("agents.log").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
  return {
    dir, env, helper, cli, mode, agents, preload,
    /** The person's saved live settings. */
    /** The Claude app is on this Mac. Its program is never started. */
    installClaude: () => { const folder = join(dir, "home/Applications/Claude.app/Contents/MacOS"); mkdirSync(folder, { recursive: true }); script(join(folder, "Claude"), `touch '${join(dir, "claude-was-started")}'`) },
    save: (live: object) => { mkdirSync(join(dir, "home/.interceptor"), { recursive: true }); writeFileSync(settings, JSON.stringify({ live })) },
    saved: () => JSON.parse(readFileSync(settings, "utf-8")).live,
    log: () => read("run/interceptor-live.log"),
    starts: (agent: string) => agents().filter(a => a.agent === agent && a.event === "started"),
    prompts: (agent: string) => agents().filter(a => a.agent === agent && a.event === "prompt").map(a => a.text!),
    async [Symbol.asyncDispose]() {
      helper.closed = true
      const pids = [...new Set([...runs.map(run => run.pid), ...helper.calls.map(call => Number(call.action.pid ?? 0))])].filter(alive)
      for (const pid of pids) { try { process.kill(pid, "SIGTERM") } catch {} }
      await until("the loops to end", () => !pids.some(alive), undefined, 8_000).catch(() => {})
      for (const pid of [...pids, ...agents().map(a => a.pid)]) if (alive(pid)) { try { process.kill(pid, "SIGKILL") } catch {} }
      // The daemon goes before the helper: with no helper socket it would look for a real one to start.
      const started = daemonPid()
      daemon.kill("SIGKILL"); await daemon.exited
      if (alive(started)) { try { process.kill(started, "SIGKILL") } catch {} }
      const recovered = read("run/interceptor.log").includes("bridge recovery attempt")
      try { helper.down() } catch {}
      rmSync(dir, { recursive: true, force: true })
      if (recovered) throw new Error("the isolated daemon tried to start the real helper app")
    },
  }
}
