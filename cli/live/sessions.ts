/**
 * cli/live/sessions.ts — one open conversation with a harness.
 *
 * A voice request cannot pay for a new agent process each time (4.7 to 5.7 s against about
 * 2 s on one kept open, measured on Claude Code), so each adapter starts its harness once
 * and sends requests down the same pipe:
 *
 *   claude   `claude -p --input-format stream-json`     one JSON object per line
 *   codex    `codex app-server`                         JSON-RPC lines, threads and turns
 *   acp      Agent Client Protocol                      JSON-RPC 2.0 lines (Antigravity, Gemini CLI,
 *                                                       OpenCode, Grok, Qwen, Hermes, DeepSeek Harness, OpenClaw)
 *   pi       `pi --mode rpc`                            Pi's own JSON lines
 *   oneshot  a new process per request                  for a harness with no open mode, and as the fallback
 *   claude-app  the window of the Claude app            read and pressed through the helper app; no process of ours
 *
 * Where a harness asks its client before acting (Codex, ACP), the answer comes from
 * `allowRequest`: one interceptor command passes, anything else is refused.
 */
import type { Subprocess } from "bun"
import { VERSION } from "../version"
import { allowRequest, modelFor, type Found } from "./harnesses"
import { CLAUDE_APP, holds, menuCommand, readWindows, sameAnswer, saysAll, secondsRunning, type Chat } from "./claude-app"

export type TurnEvents = {
  /** A tool step started: a command line or a tool name. */
  onStep?: (label: string) => void
  /** Asked once the agent has been started again for this request: true when the person stopped it meanwhile. */
  stopped?: () => boolean
  /** The person's own words, without what Interceptor puts before them. */
  said?: string
}

export type TurnResult = {
  text: string
  ok: boolean
  cancelled?: boolean
  error?: string
  /** The agent itself said that it is signed out. `error` then says so in plain words. */
  signedOut?: boolean
  /** Actions the guard refused during this turn. */
  refused?: string[]
  /** The agent never got this request. */
  unsent?: boolean
  /** Stopped, and the agent may not have stopped: what the pill says about that. */
  stopNote?: string
  /** This conversation has ended. `error` says why, and it goes on only when the person picks the agent again. */
  over?: { need?: Need }
}

/** What only the person can do, with a button on the pill for it: open Claude, or allow Accessibility. */
export type Need = "claude" | "accessibility"

/** The agent cannot be used until the person has done something. */
export class NeedsPerson extends Error {
  constructor(message: string, readonly need?: Need) { super(message) }
}

export interface Session {
  /** "stays open" or "new process per request". */
  readonly mode: string
  /** Something the person should know about how this session started. */
  note?: string
  /** The helper app was gone. A session that goes by what it read there is over from this moment, and says why. */
  helperGone?(): string
  start(): Promise<void>
  ask(prompt: string, events?: TurnEvents): Promise<TurnResult>
  cancel(): void
  close(): void
}

export type SessionOptions = {
  cwd: string
  model?: string
  extraArgs?: string[]
  env?: Record<string, string | undefined>
  startTimeoutMs?: number
  /** Ask Claude Code whether it is signed in before anything is sent to it. Codex says so by itself. */
  checkSignIn?: boolean
  /** Asks the helper app. For an agent that is used through its window. */
  helper?: (action: { type: string; [field: string]: unknown }) => Promise<any>
  /** Raw protocol lines, for INTERCEPTOR_LIVE_DEBUG. */
  debug?: (line: string) => void
}

// Measured on a Mac at load average 13 to 42: Claude Code took 11 to 30 s to its first
// output, and Codex answered thread/start after 38.5 s one time and not inside 60 s
// another. Both were only slow, and the pill says "Starting…" the whole time.
const START_TIMEOUT_MS = 120_000
const CANCEL_GRACE_MS = 4_000
/** Measured: 0.1 to 0.4 s for Codex, 0.25 to 1 s for Claude Code. No answer in time means not known. */
const SIGN_IN_CHECK_MS = 3_000

/** Short enough for the pill, beside the widest name of an agent that says this. */
const signedOutText = (label: string) => `${label} is signed out. Sign in or pick another.`

/** The agent itself said that it is signed out, never a guess from an error text. With no label: every agent here did. */
export class SignedOut extends Error {
  constructor(label?: string) { super(label ? signedOutText(label) : "None of your agents is signed in. Sign in to one first.") }
}

/** A harness that never ends a line would otherwise fill memory. */
const MAX_LINE_BYTES = 16 * 1024 * 1024

function firstLine(text: unknown, limit = 140): string {
  const line = String(text ?? "").trim().split("\n")[0]
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line
}

/** Chunks of a process stream. A reader loop: this project's TypeScript settings do not type a stream as iterable. */
async function* chunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      if (value) yield value
    }
  } finally { reader.releaseLock() }
}

/** A harness process with line-framed JSON on stdin and stdout. */
class Child {
  readonly proc: Subprocess<"pipe", "pipe", "pipe">
  private tail = ""
  exited = false

  constructor(argv: string[], private opts: SessionOptions) {
    this.proc = Bun.spawn(argv, { cwd: opts.cwd, env: opts.env ?? process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    void this.drain()
    void this.proc.exited.then(() => { this.exited = true })
  }

  private async drain() {
    const decoder = new TextDecoder()
    try { for await (const chunk of chunks(this.proc.stderr)) this.tail = (this.tail + decoder.decode(chunk, { stream: true })).slice(-1500) } catch {}
  }

  /** The last thing the process said on stderr, for an error message. */
  why(): string {
    const last = this.tail.trim().split("\n").filter(Boolean).slice(-2).join(" | ")
    return last ? firstLine(last, 300) : `exit code ${this.proc.exitCode ?? "unknown"}`
  }


  send(message: unknown) {
    if (this.exited) return
    const line = JSON.stringify(message)
    this.opts.debug?.("> " + line)
    try { this.proc.stdin.write(line + "\n"); this.proc.stdin.flush() } catch {}
  }

  /** One JSON object per line. Split on LF only: U+2028 is legal inside a JSON string. */
  async *messages(): AsyncGenerator<any> {
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of chunks(this.proc.stdout)) {
      buffer += decoder.decode(chunk, { stream: true })
      if (buffer.length > MAX_LINE_BYTES && !buffer.includes("\n")) { this.kill(); return }
      let end: number
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        if (!line) continue
        this.opts.debug?.("< " + line)
        try { yield JSON.parse(line) } catch { /* a log line on stdout is not a message */ }
      }
    }
  }

  /**
   * End the harness and anything it started. The process we spawned is often a launcher
   * script whose real program is its child, and Codex's app server ignores both a closed
   * stdin and SIGTERM: a stopped loop left it running with launchd as its parent. So ask
   * every process nicely, wait a moment, then end whatever is still there.
   */
  kill() {
    try { this.proc.stdin.end() } catch {}
    killTree(this.proc.pid)
  }
}

/** End a process and everything it started: ask, wait a moment, then end what is left. */
function killTree(root: number) {
  const pids = [root, ...descendants(root)]
  for (const pid of pids) { try { process.kill(pid, "SIGTERM") } catch {} }
  for (let waited = 0; waited < 400 && pids.some(alive); waited += 50) Bun.sleepSync(50)
  for (const pid of pids) { if (alive(pid)) { try { process.kill(pid, "SIGKILL") } catch {} } }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/** Every process below `pid`, found before anything is signalled (an orphan loses its parent id). */
export function descendants(pid: number): number[] {
  const out: number[] = []
  const walk = (parent: number) => {
    const found = Bun.spawnSync(["pgrep", "-P", String(parent)]).stdout.toString().split("\n").map(Number).filter(n => n > 0)
    for (const child of found) { out.push(child); walk(child) }
  }
  walk(pid)
  return out
}

/** JSON-RPC over a Child: our requests, the harness's requests to us, and notifications. */
class Rpc {
  private id = 0
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  ended = false

  constructor(
    private child: Child,
    private handlers: { request: (method: string, params: any) => unknown; notify: (method: string, params: any) => void; end: (why: string) => void },
    /** ACP wants `"jsonrpc":"2.0"` on every message; Codex's app server leaves it out. */
    private tagged: boolean,
  ) {
    void this.run()
  }

  private wrap(message: Record<string, unknown>) {
    return this.tagged ? { jsonrpc: "2.0", ...message } : message
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<any> {
    if (this.ended) return Promise.reject(new Error(`the agent process has ended (${this.child.why()})`))
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      if (timeoutMs) setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`no answer to ${method} in ${Math.round(timeoutMs / 1000)} s`))
      }, timeoutMs)
      this.child.send(this.wrap({ id, method, params }))
    })
  }

  notify(method: string, params: unknown) {
    this.child.send(this.wrap({ method, params }))
  }

  private async run() {
    try {
      for await (const message of this.child.messages()) {
        if (message.id != null && message.method === undefined) {
          const waiting = this.pending.get(message.id)
          if (!waiting) continue
          this.pending.delete(message.id)
          if (message.error) waiting.reject(new Error(firstLine(message.error.message ?? JSON.stringify(message.error), 300)))
          else waiting.resolve(message.result)
        } else if (message.id != null) {
          let reply: Record<string, unknown>
          try { reply = { id: message.id, result: await this.handlers.request(message.method, message.params) } }
          catch (error) { reply = { id: message.id, error: { code: -32601, message: error instanceof Error ? error.message : String(error) } } }
          this.child.send(this.wrap(reply))
        } else if (message.method) {
          this.handlers.notify(message.method, message.params)
        }
      }
    } catch {}
    this.finish()
  }

  private finish() {
    if (this.ended) return
    this.ended = true
    const why = this.child.why()
    for (const waiting of this.pending.values()) waiting.reject(new Error(`the agent process ended (${why})`))
    this.pending.clear()
    this.handlers.end(why)
  }
}

/** A request the person stopped before it was sent. */
const STOPPED: TurnResult = { text: "", ok: false, cancelled: true }

/** The turn in flight: text as it arrives, and how it ends. */
class Turn {
  /** Text since the last tool step. What comes before a tool step is preamble, not the answer. */
  current = ""
  last = ""
  refused: string[] = []
  cancelled = false
  signedOut = false
  private settle!: (result: TurnResult) => void
  readonly done: Promise<TurnResult>
  finished = false

  constructor(readonly events: TurnEvents) {
    this.done = new Promise(resolve => { this.settle = resolve })
  }

  step(label: string) {
    if (this.current.trim()) this.last = this.current
    this.current = ""
    if (label) this.events.onStep?.(firstLine(label))
  }

  answer(): string {
    return (this.current.trim() || this.last.trim())
  }

  finish(result: Partial<TurnResult> & { ok: boolean }) {
    if (this.finished) return
    this.finished = true
    this.settle({ text: result.text ?? this.answer(), refused: this.refused.length ? this.refused : undefined, ...result, cancelled: this.cancelled || result.cancelled })
  }
}

abstract class OpenSession implements Session {
  readonly mode = "stays open"
  note?: string
  protected child?: Child
  protected turn?: Turn

  constructor(protected found: Found, protected opts: SessionOptions) {}

  protected get model(): string | undefined { return modelFor(this.found, this.opts.model) }

  protected spawn(args: string[]): Child {
    return this.child = new Child([this.found.path, ...args, ...(this.opts.extraArgs ?? [])], this.opts)
  }

  /** The process is gone: end the turn in flight with the reason. */
  protected ended(why: string) {
    this.turn?.finish({ ok: false, error: `${this.found.harness.label} stopped: ${why}` })
    this.turn = undefined
  }

  /** A request is in flight and has not been stopped. Nothing is approved outside one. */
  protected get answering(): boolean {
    return !!this.turn && !this.turn.cancelled
  }

  /** Forget a turn that has ended, unless a newer one has already taken its place. */
  protected drop(turn: Turn) {
    if (this.turn === turn) this.turn = undefined
  }

  protected begin(events: TurnEvents = {}): Turn {
    if (this.turn && !this.turn.finished) throw new Error("a request is already running")
    return this.turn = new Turn(events)
  }

  abstract start(): Promise<void>
  abstract ask(prompt: string, events?: TurnEvents): Promise<TurnResult>
  abstract cancel(): void

  close() { this.child?.kill(); this.child = undefined }
}

// ── Claude Code ───────────────────────────────────────────────────────────────

export function claudeStepLabel(name: string, input: any): string {
  if (name === "Bash") return input?.command ?? "shell"
  if (name === "Skill") return `skill ${input?.skill ?? input?.command ?? ""}`.trim()
  const mcp = name.match(/^mcp__interceptor__(?:interceptor_)?(\w+)$/)
  if (mcp) return ["interceptor", mcp[1], input?.verb, ...(Array.isArray(input?.args) ? input.args : [])].filter(Boolean).join(" ")
  return name
}

class ClaudeSession extends OpenSession {
  private dead = false

  async start() {
    const child = this.spawn(this.found.harness.args(this.model))
    this.dead = false
    void this.pump(child)
    const signedOut = this.opts.checkSignIn ? this.saysSignedOut() : undefined
    // There is no handshake to wait for: the process reads its first message when one is sent.
    await Bun.sleep(150)
    if (child.exited) throw new Error(`${this.found.harness.label} did not start: ${child.why()}`)
    if (await signedOut) throw new SignedOut(this.found.harness.label)
  }

  /** Only a clear no counts. With extra flags, which can bring a login of their own, it is not asked. */
  private async saysSignedOut(): Promise<boolean> {
    if (this.opts.extraArgs?.length) return false
    const proc = Bun.spawn([this.found.path, "auth", "status"], { cwd: this.opts.cwd, env: this.opts.env ?? process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
    const said = await Promise.race([new Response(proc.stdout).text(), Bun.sleep(SIGN_IN_CHECK_MS).then(() => "")])
    if (!said) killTree(proc.pid)
    try { return JSON.parse(said).loggedIn === false } catch { return false }
  }

  private async pump(child: Child) {
    for await (const message of child.messages()) {
      if (child !== this.child) return
      const turn = this.turn
      if (!turn) continue
      if (message.type === "assistant") {
        if (message.error === "authentication_failed") turn.signedOut = true
        for (const block of message.message?.content ?? []) {
          if (block.type === "text") turn.current += block.text
          else if (block.type === "tool_use") turn.step(claudeStepLabel(block.name, block.input))
        }
      } else if (message.type === "result") {
        for (const denial of message.permission_denials ?? []) turn.refused.push(firstLine(denial.tool_input?.command ?? denial.tool_name))
        const text = typeof message.result === "string" && message.result.trim() ? message.result : turn.answer()
        this.drop(turn)
        const signedOut = message.is_error && turn.signedOut
        turn.finish({ ok: !message.is_error, text, ...(signedOut && { signedOut }), error: signedOut ? signedOutText(this.found.harness.label) : message.is_error ? firstLine(message.result ?? message.subtype, 300) : undefined })
      }
    }
    if (child === this.child) { this.dead = true; this.ended(child.why()) }
  }

  async ask(prompt: string, events?: TurnEvents): Promise<TurnResult> {
    if (!this.child || this.dead || this.child.exited) { await this.start(); if (events?.stopped?.()) return STOPPED }
    const turn = this.begin(events)
    this.child!.send({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } })
    return turn.done
  }

  cancel() {
    const turn = this.turn, child = this.child
    if (!turn || !child) return
    turn.cancelled = true
    child.send({ type: "control_request", request_id: crypto.randomUUID(), request: { subtype: "interrupt" } })
    // If the interrupt is not honoured, stop the process; the next request starts a new one.
    setTimeout(() => {
      if (!turn.finished) { child.kill(); this.dead = true; this.drop(turn); turn.finish({ ok: false, cancelled: true }) }
    }, CANCEL_GRACE_MS)
  }
}

// ── Codex ─────────────────────────────────────────────────────────────────────

class CodexSession extends OpenSession {
  private rpc?: Rpc
  private threadId = ""
  private openaiLogin = false
  private turnId = ""
  private named = false

  async start() {
    const child = this.spawn(this.found.harness.args())
    const rpc = this.rpc = new Rpc(child, {
      request: (method, params) => this.onRequest(method, params),
      notify: (method, params) => this.onNotify(method, params),
      end: why => { if (this.rpc === rpc) this.ended(why) },
    }, false)
    const limit = this.opts.startTimeoutMs ?? START_TIMEOUT_MS
    await rpc.request("initialize", { clientInfo: { name: "interceptor_live", title: "Interceptor Live", version: VERSION }, capabilities: { experimentalApi: true } }, limit)
    rpc.notify("initialized", {})
    // Signed out, it opens as if all is well and fails the first request after 14 s. It says so when asked, and it also
    // says when it needs no OpenAI login (a provider of the person's own). A version that does not know this goes on.
    const login = await rpc.request("account/read", { refreshToken: false }, SIGN_IN_CHECK_MS).catch(() => null)
    this.openaiLogin = login?.requiresOpenaiAuth === true
    if (this.openaiLogin && login.account === null) throw new SignedOut(this.found.harness.label)
    // Commands run in Codex's read-only sandbox: they can read, and nothing else. Anything
    // that has to write or leave the sandbox is asked of us first, and `onRequest` says yes
    // to interceptor commands only. (workspace-write was tried first: it lets any command
    // write under /tmp and the session folder without asking.)
    const started = await rpc.request("thread/start", {
      cwd: this.opts.cwd, approvalPolicy: "on-request", sandbox: "read-only", ...(this.model ? { model: this.model } : {}),
    }, limit)
    this.threadId = started.thread.id
    this.named = this.found.harness.id !== "chatgpt"
  }

  private onRequest(method: string, params: any): unknown {
    if (method === "item/commandExecution/requestApproval") {
      const ok = this.answering && allowRequest({ kind: "execute", command: params?.command })
      if (!ok) this.turn?.refused.push(firstLine(Array.isArray(params?.command) ? params.command.join(" ") : params?.command))
      return { decision: ok ? "accept" : "decline" }
    }
    if (method === "item/fileChange/requestApproval") {
      this.turn?.refused.push("a file change")
      return { decision: "decline" }
    }
    throw new Error(`Interceptor Live does not answer ${method}`)
  }

  private onNotify(method: string, params: any) {
    const turn = this.turn
    if (!turn || params?.threadId !== this.threadId) return
    if (method === "turn/started") this.turnId = params.turn?.id ?? this.turnId
    else if (method === "item/started") {
      const item = params.item
      if (item?.type === "commandExecution") turn.step(Array.isArray(item.command) ? item.command.join(" ") : item.command)
      else if (["mcpToolCall", "webSearch", "fileChange"].includes(item?.type)) turn.step(item.tool ?? item.type)
    } else if (method === "item/completed") {
      const item = params.item
      if (item?.type === "agentMessage" && item.phase !== "commentary" && item.text) turn.current = item.text
    } else if (method === "turn/completed") {
      const status = params.turn?.status
      this.drop(turn)
      const info = params.turn?.error?.codexErrorInfo
      // A login that ended since. With a provider of the person's own, a 401 is about that provider's key.
      const signedOut = status === "failed" && this.openaiLogin && (info === "unauthorized" || Object.values(info ?? {}).some((how: any) => how?.httpStatusCode === 401))
      turn.finish({ ok: status === "completed", cancelled: status === "interrupted", ...(signedOut && { signedOut }), error: status === "completed" || status === "interrupted" ? undefined : signedOut ? signedOutText(this.found.harness.label) : firstLine(params.turn?.error?.message ?? `turn ${status}`, 300) })
    }
  }

  async ask(prompt: string, events?: TurnEvents): Promise<TurnResult> {
    if (!this.rpc || this.rpc.ended) { await this.start(); if (events?.stopped?.()) return STOPPED }
    const turn = this.begin(events)
    // The app lists this chat, so it gets a name there. Whether that works makes no difference to the request.
    if (!this.named && events?.said) {
      this.named = true
      const words = events.said.replace(/\s+/g, " ").trim(), short = words.length > 40 ? words.slice(0, 41).replace(/\s?\S*$/, "") || words.slice(0, 40) : words
      this.rpc!.request("thread/name/set", { threadId: this.threadId, name: `Interceptor Live: ${short}` }, 10_000).catch(() => {})
    }
    this.rpc!.request("turn/start", { threadId: this.threadId, input: [{ type: "text", text: prompt, text_elements: [] }] })
      .then(result => { this.turnId = result?.turn?.id ?? this.turnId })
      .catch(error => { this.drop(turn); turn.finish({ ok: false, error: error.message }) })
    return turn.done
  }

  cancel() {
    const turn = this.turn
    if (!turn || !this.rpc) return
    turn.cancelled = true
    this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, CANCEL_GRACE_MS).catch(() => {})
    setTimeout(() => { if (!turn.finished) { this.close(); this.rpc = undefined; this.drop(turn); turn.finish({ ok: false, cancelled: true }) } }, CANCEL_GRACE_MS)
  }
}

// ── Agent Client Protocol ─────────────────────────────────────────────────────

/** Pick the one-time yes or no from the options the agent offers. Never an "always", either way: with no one-time option the request is cancelled, which approves nothing. */
export function acpOutcome(options: { optionId: string; kind: string }[] | undefined, allow: boolean) {
  const want = allow ? ["allow_once"] : ["reject_once"]
  const option = want.map(kind => (options ?? []).find(o => o.kind === kind)).find(Boolean)
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } }
}

/**
 * The title of a tool call, when it may stand in for a command. A title is what the agent
 * shows, not what it will run, so it counts only when the call carries no input at all.
 * Input in any shape we do not read (a string, a list, other fields, an empty command) is
 * never approved by its title.
 */
export function acpTitle(call: { title?: string; rawInput?: unknown }): string | undefined {
  const raw = call.rawInput
  const none = raw === undefined || raw === null || (typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw as object).length === 0)
  return none ? call.title : undefined
}

/** The command an ACP tool call will run, whatever the agent calls the field. */
export function acpCommand(rawInput: any): unknown {
  // An empty field must not hide one that is filled in, and two fields that disagree are not
  // one command: that is refused, since nobody can say which of them will run.
  const filled = [rawInput?.command, rawInput?.CommandLine, rawInput?.cmd]
    .filter(value => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0))
  if (filled.some(value => JSON.stringify(value) !== JSON.stringify(filled[0]))) return "more than one command in one call"
  return filled[0]
}

/** What to show for a tool step: the command, else the tool with the one thing it was given. */
export function acpStepLabel(update: any): string {
  const command = acpCommand(update.rawInput)
  if (command) return Array.isArray(command) ? command.join(" ") : String(command)
  const subject = update.rawInput?.name ?? update.rawInput?.path ?? update.rawInput?.Path ?? update.rawInput?.url ?? update.rawInput?.query
  if (subject) return `${update.title ?? update.kind ?? "tool"} ${subject}`
  const title = String(update.title ?? "")
  return /\s/.test(title) ? title : ""
}

class AcpSession extends OpenSession {
  private rpc?: Rpc
  private sessionId = ""
  private labelled = new Set<string>()

  async start() {
    const harness = this.found.harness
    const child = this.spawn(harness.args(harness.modelVia === "protocol" ? undefined : this.model))
    const rpc = this.rpc = new Rpc(child, {
      request: (method, params) => this.onRequest(method, params),
      notify: (method, params) => this.onNotify(method, params),
      end: why => { if (this.rpc === rpc) this.ended(why) },
    }, true)
    const limit = this.opts.startTimeoutMs ?? START_TIMEOUT_MS
    await rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "interceptor-live", title: "Interceptor Live", version: VERSION },
    }, limit)
    const session = await rpc.request("session/new", { cwd: this.opts.cwd, mcpServers: [] }, limit)
    this.sessionId = session.sessionId
    if (this.model && harness.modelVia === "protocol") {
      try { await rpc.request("session/set_model", { sessionId: this.sessionId, modelId: this.model }, limit) }
      catch (error) { this.note = `${harness.label} did not take model ${this.model} (${error instanceof Error ? error.message : error}); it is using its own default` }
    }
  }

  private onRequest(method: string, params: any): unknown {
    if (method === "session/request_permission") {
      const call = params?.toolCall ?? {}
      const command = acpCommand(call.rawInput)
      const ok = this.answering && allowRequest({ kind: call.kind, command, title: acpTitle(call) })
      if (!ok) this.turn?.refused.push(firstLine(command ? (Array.isArray(command) ? command.join(" ") : command) : call.title ?? call.kind ?? "an action"))
      return acpOutcome(params?.options, ok)
    }
    throw new Error(`Interceptor Live does not answer ${method}`)
  }

  private onNotify(method: string, params: any) {
    const turn = this.turn
    if (!turn || method !== "session/update" || params?.sessionId !== this.sessionId) return
    const update = params.update ?? {}
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") turn.current += update.content.text
    else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      // Some agents name the tool first and send what it will run in a later update, so a
      // step is announced once, as soon as there is something to say about it.
      const id = String(update.toolCallId ?? "")
      if (this.labelled.has(id)) return
      const label = acpStepLabel(update)
      if (!label && update.sessionUpdate === "tool_call" && update.status === "pending") return
      this.labelled.add(id)
      turn.step(label || update.title || update.kind || "")
    }
  }

  async ask(prompt: string, events?: TurnEvents): Promise<TurnResult> {
    if (!this.rpc || this.rpc.ended) { await this.start(); if (events?.stopped?.()) return STOPPED }
    const turn = this.begin(events)
    this.labelled.clear()
    this.rpc!.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: prompt }] })
      .then(result => {
        const reason = result?.stopReason
        this.drop(turn)
        turn.finish({ ok: reason === "end_turn", cancelled: reason === "cancelled", error: reason === "end_turn" || reason === "cancelled" ? undefined : `the agent stopped: ${reason}` })
      })
      .catch(error => { this.drop(turn); turn.finish({ ok: false, error: error.message }) })
    return turn.done
  }

  cancel() {
    const turn = this.turn
    if (!turn || !this.rpc) return
    turn.cancelled = true
    this.rpc.notify("session/cancel", { sessionId: this.sessionId })
    setTimeout(() => { if (!turn.finished) { this.close(); this.rpc = undefined; this.drop(turn); turn.finish({ ok: false, cancelled: true }) } }, CANCEL_GRACE_MS)
  }
}

// ── Pi ────────────────────────────────────────────────────────────────────────

class PiSession extends OpenSession {
  private dead = false

  async start() {
    const child = this.spawn(this.found.harness.args(this.model))
    this.dead = false
    void this.pump(child)
    await Bun.sleep(150)
    if (child.exited) throw new Error(`${this.found.harness.label} did not start: ${child.why()}`)
  }

  private async pump(child: Child) {
    for await (const message of child.messages()) {
      if (child !== this.child) return
      const turn = this.turn
      if (!turn) continue
      if (message.type === "message_update" && message.assistantMessageEvent?.type === "text_delta") turn.current += message.assistantMessageEvent.delta ?? ""
      else if (message.type === "tool_execution_start") turn.step(message.args?.command ?? message.toolName ?? "")
      else if (message.type === "response" && message.success === false) { this.drop(turn); turn.finish({ ok: false, error: firstLine(message.error ?? "Pi refused the request", 300) }) }
      else if (message.type === "agent_end" && !message.willRetry) { this.drop(turn); turn.finish({ ok: true }) }
    }
    if (child === this.child) { this.dead = true; this.ended(child.why()) }
  }

  async ask(prompt: string, events?: TurnEvents): Promise<TurnResult> {
    if (!this.child || this.dead || this.child.exited) { await this.start(); if (events?.stopped?.()) return STOPPED }
    const turn = this.begin(events)
    this.child!.send({ id: crypto.randomUUID(), type: "prompt", message: prompt })
    return turn.done
  }

  cancel() {
    const turn = this.turn, child = this.child
    if (!turn || !child) return
    turn.cancelled = true
    child.send({ type: "abort" })
    setTimeout(() => { if (!turn.finished) { child.kill(); this.dead = true; this.drop(turn); turn.finish({ ok: false, cancelled: true }) } }, CANCEL_GRACE_MS)
  }
}

/** Everything a stream says, keeping the last `limit` characters. */
async function lastText(stream: ReadableStream<Uint8Array>, limit = 2 * 1024 * 1024): Promise<string> {
  const decoder = new TextDecoder()
  let text = ""
  try { for await (const chunk of chunks(stream)) text = (text + decoder.decode(chunk, { stream: true })).slice(-limit) } catch {}
  return text
}

// ── one process per request ───────────────────────────────────────────────────

class OneShotSession implements Session {
  readonly mode = "new process per request"
  note?: string
  private running?: Subprocess
  private halt?: () => void

  constructor(private found: Found, private opts: SessionOptions) {}

  async start() {
    if (!this.found.harness.oneshot) throw new Error(`${this.found.harness.label} has no per-request mode`)
  }

  async ask(prompt: string): Promise<TurnResult> {
    const argv = [this.found.path, ...this.found.harness.oneshot!(prompt, modelFor(this.found, this.opts.model)), ...(this.opts.extraArgs ?? [])]
    const proc = this.running = Bun.spawn(argv, { cwd: this.opts.cwd, env: this.opts.env ?? process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    // A stop ends the wait at once: something the process started can hold its output open
    // long after the process itself is gone.
    const halt = new Promise<null>(done => { this.halt = () => done(null) })
    const finished = await Promise.race([Promise.all([lastText(proc.stdout as ReadableStream<Uint8Array>), lastText(proc.stderr as ReadableStream<Uint8Array>), proc.exited]), halt])
    this.running = undefined
    this.halt = undefined
    if (finished === null || proc.signalCode) return STOPPED
    const [text, errors, code] = finished
    return { text: text.trim(), ok: code === 0, error: code === 0 ? undefined : firstLine(errors.trim().split("\n").pop() || `exit code ${code}`, 300) }
  }

  cancel() {
    const proc = this.running
    if (!proc) return
    killTree(proc.pid)
    this.halt?.()
  }
  close() { this.cancel() }
}

// ── opening one ───────────────────────────────────────────────────────────────

// ── The Claude app ────────────────────────────────────────────────────────────

/** Each one fits on the pill beside the name Claude and the macros button: 382 points. */
const CLAUDE_SAYS = {
  closed: "Claude isn't open",
  // By the name that stands in the list the button opens. What macOS calls that list changes.
  accessibility: "To use Claude, turn on interceptor-bridge",
  different: "Claude looks different than expected. Update Interceptor.",
  restarted: "Claude was restarted. Pick it again.",
  lost: "The connection to Claude was lost. Pick it again.",
  unseen: "Claude cannot be seen now. Try again.",
  anotherChat: "Claude shows another chat. Go back, or reopen Live.",
  tooLong: "This chat is too long now. Open Live again.",
  unsent: "Claude has an unsent message. Send or clear it first.",
  busy: "Claude is still answering. Try again when it is done.",
  notWritten: "Claude did not take the message. Say that again.",
  notKnown: "It is not known whether Claude got that. Look in Claude.",
  asks: "Claude is asking you something. Answer it in Claude.",
  silent: "Claude gave no answer. Look in Claude.",
  stillWorking: "Claude may still be working. Look in Claude.",
}
const LOOK_AGAIN_MS = 250
/** The most elements the helper app reads. A long chat with many answers has some thousand. */
const WHOLE_WINDOW = 10_000
/** Claude has its first window about 3 s after it was opened, and more on a slow Mac. */
const CLAUDE_START_MS = 45_000
/** Measured: a chat that is opened before that does not have all tools. The last one was there after 7.5 s. */
const CLAUDE_READY_S = 10
/** Measured: a Claude that was covered before anything read it stays blank until it has been seen once. The full mode comes within 3 s. */
const DIM_MS = 8_000
/** Measured: a message is in the chat 0.5 s after Send. */
const SENT_BY_MS = 15_000
/** With neither an answer nor the stop button for this long, none is coming. And so long Live waits for its chat to be shown again. */
const SILENT_MS = 60_000

/** A question that was allowed is gone after this. In a covered Claude the next one often does not come: the old one stays there, dead. */
const DEAD_CARD_MS = 2_000
const MOST_REDRAWS = 20

type Look = { pid: number; chats: Chat[]; cut: boolean; front: boolean; pressed: boolean; /** What it shows is of now: Claude is in front, or was made to show it. */ fresh: boolean }

/**
 * The Chat tab of the Claude app. Nothing here is a guess about what Claude did: before each press and each text, the window
 * has to show the chat of this session, and what cannot be seen is said to be not known.
 */
class ClaudeAppSession extends OpenSession {
  /** Where this session's chat is: the app that was running at the start, and its window. */
  private at?: { pid: number; window?: number }
  private box?: string
  /** The last message of ours in the chat. */
  private last?: { n: number; text: string }
  /** The one that was sent and has not been seen there yet, and how many messages the chat had before it. `box`: where all of its text has stood in every look since. */
  private sent?: { text: string; before: number; box?: string }
  /** How many messages the chat had when it was last seen. It never has fewer later. */
  private total = 0
  /** The last answer that Live has read: another chat can end in the same request, but not after the same answer. */
  private heard?: { n: number; text: string }
  /** For a moment Live itself has left its chat, to come back to it. */
  private away = false
  private over?: NeedsPerson
  private closed = false
  private work: Promise<void> = Promise.resolve()

  private async helper(action: { type: string; [field: string]: unknown }): Promise<any> {
    if (this.over) throw this.over
    try { return await this.opts.helper!(action) } catch (error) {
      const code = (error as { code?: string }).code
      if (code === "target_gone") throw new NeedsPerson(CLAUDE_SAYS.closed, "claude")
      if (code === "accessibility_unusable") throw new NeedsPerson(CLAUDE_SAYS.accessibility, "accessibility")
      // A box that has gone meanwhile. The next look shows that the text is not in it.
      if (!code && action.type === "macos_value") return null
      throw new NeedsPerson(CLAUDE_SAYS.lost)
    }
  }

  /** Press `press`, or else the message box: a covered window shows what is new only after that. Then read all of it. */
  private async look(press?: string, unlessFront = false): Promise<Look> {
    const now = await this.helper({ type: "macos_tree", app: CLAUDE_APP, nodes: true, maxNodes: WHOLE_WINDOW, ...(press ? { press, unlessFront } : this.box ? { press: this.box, unlessFront: true } : {}) })
    // An older helper app answers with lines of text.
    if (!Array.isArray(now?.nodes)) throw new NeedsPerson(CLAUDE_SAYS.different)
    if (this.at && this.at.pid !== now.pid) throw new NeedsPerson(CLAUDE_SAYS.restarted)
    const look: Look = { pid: now.pid, chats: readWindows(now.nodes), cut: now.cut, front: now.front, pressed: now.pressed, fresh: now.front || (!press && now.pressed) }
    const chat = this.at ? this.own(look) : look.chats.find(chat => chat.box)
    if (this.sent && !(typeof chat === "object" && chat.box === this.sent.box && holds(chat.value, this.sent.text))) this.sent.box = undefined
    this.box = typeof chat === "object" ? chat.box : this.away || (this.sent && !this.last) ? this.empty(look, this.sent?.text)?.box : undefined
    return look
  }

  /** Where the menu command with Command and this key is. Asked before the look that says whether it may be pressed. */
  private async command(key: string): Promise<string | undefined> {
    const { nodes } = await this.helper({ type: "macos_tree", app: CLAUDE_APP, nodes: true, menu: true, maxNodes: 3_000 })
    return Array.isArray(nodes) ? menuCommand(nodes, key) : undefined
  }

  /** The new chat that Live opened to come back from, untouched. Or one with nothing drawn in it yet, as Live's own is for a moment after its first Send. */
  private empty(look: Look, sent = ""): Chat | undefined {
    return look.cut ? undefined : look.chats.find(chat => chat.window === this.at?.window && !chat.total && (holds(chat.value, "") || holds(chat.value, sent)) && !chat.attached)
  }

  /** This session's chat, or why it cannot be said that the window shows it. */
  private own(look: Look): Chat | string {
    // While the screen is locked no window has an id, and next to nothing can be read.
    if (look.chats.every(chat => chat.window === undefined)) return CLAUDE_SAYS.unseen
    if (look.cut) return CLAUDE_SAYS.tooLong
    const chat = look.chats.find(chat => chat.window === this.at?.window)
    if (!chat) return CLAUDE_SAYS.anotherChat
    const ours = chat.messages.filter(message => message.ours).pop()
    // After the last message of ours comes one of Claude's at most: anything more was written by someone else.
    const endsWith = (text: string) => !!ours && !ours.unread && chat.total <= ours.n + 1 && saysAll(ours.paragraphs, text)
    const heard = chat.messages.find(message => message.n === this.heard?.n)
    if (chat.total < this.total || (heard && !(heard.theirs && sameAnswer(heard.text, this.heard!.text)))) return CLAUDE_SAYS.anotherChat
    if (this.sent && ours && ours.n > (this.last?.n ?? 0) && ours.n <= this.sent.before + 1 && endsWith(this.sent.text)) { this.last = { n: ours.n, text: this.sent.text }; this.sent = undefined }
    else if (this.last ? ours?.n !== this.last.n || !endsWith(this.last.text) : chat.total > 0 || chat.title !== undefined) return CLAUDE_SAYS.anotherChat
    this.total = chat.total
    return chat
  }

  /** Look until `check` finds what it wants in this session's chat. Given up: the last reason why not. */
  private async until<T extends object>(limitMs: number, turn: Turn, check: (chat: Chat, fresh: boolean) => T | string): Promise<T | string> {
    for (const end = Date.now() + limitMs; ;) {
      const look = await this.look(), chat = this.own(look)
      const got = typeof chat === "string" ? chat : check(chat, look.fresh)
      if (typeof got === "object" || turn.cancelled || this.closed || Date.now() > end) return got
      await Bun.sleep(LOOK_AGAIN_MS)
    }
  }

  async start() {
    if (this.model) this.note = "Claude answers with the model that is picked in its own window"
    let tabs = 0, tabAt = 0, asked = false, askedAt = 0, again = false
    /** Since when no window has had an id. */
    let unseenAt = 0
    /** From when on Claude is used. Until then it is only looked at. */
    let readyAt = 0, pid = 0, dimAt = 0, awake = false
    const limit = this.opts.startTimeoutMs ?? CLAUDE_START_MS
    for (let end = Date.now() + limit; Date.now() < end && !this.closed; await Bun.sleep(LOOK_AGAIN_MS)) {
      const command: string | undefined = Date.now() >= readyAt && Date.now() - askedAt > (asked ? 6_000 : 1_000) ? await this.command("N") : undefined
      const look = await this.look(), chats = look.cut ? [] : look.chats
      if (look.pid !== pid) {
        pid = look.pid
        const wait = Math.max(0, CLAUDE_READY_S - secondsRunning(Bun.spawnSync(["/bin/ps", "-o", "etime=", "-p", String(pid)]).stdout.toString())) * 1000
        readyAt = Date.now() + wait
        end = readyAt + limit
        // What was done in a Claude before this one does not count here.
        asked = awake = false
        askedAt = tabs = 0
      }
      const young = Date.now() < readyAt
      awake ||= look.chats.some(chat => chat.awake)
      // There is a window, and it does not show all of itself yet, or shows nothing.
      const dim = !awake && look.chats.some(chat => chat.window !== undefined)
      dimAt = dim ? dimAt || Date.now() : 0
      // The button for opening Claude brings it to the front, and then it can be read.
      if (dim && Date.now() - Math.max(dimAt, readyAt) > DIM_MS) throw new NeedsPerson(CLAUDE_SAYS.unseen, "claude")
      if (look.chats.length && look.chats.every(chat => chat.window === undefined)) {
        unseenAt ||= Date.now()
        if (Date.now() - unseenAt > 3_000) throw new NeedsPerson(CLAUDE_SAYS.unseen)
        continue
      }
      // A window that is just being opened can be without one for a look. With no window at all it is not known.
      if (look.chats.length) unseenAt = 0
      // Right after Claude was opened its window can stay empty for this way of reading until it was read the ordinary way once.
      // Signed out, nothing else wakes it. When that read fails, the next look says why.
      if (!look.chats.some(chat => chat.box) && (dim || !look.chats.length)) await this.helper({ type: "macos_tree", app: CLAUDE_APP, depth: 1 }).catch(() => {})
      if (dim) continue
      // A view that was cut off is looked at once more before anything is pressed. Which tab is on is said in it all the same.
      if (look.cut && !again) { again = true; continue }
      again = false
      if (chats.length && chats.every(chat => chat.signedOut)) throw new SignedOut(this.found.harness.label)
      // In the Code tab the same command opens a new session of Claude Code.
      const chatTab = look.chats.find(chat => chat.chatTab)?.chatTab
      if (chatTab) {
        if (young || Date.now() - tabAt < 1_500) continue
        if (++tabs > 3) break
        await this.look(chatTab)
        tabAt = Date.now()
        continue
      }
      // Only what is there after the new chat was asked for. With two windows it is not known which one has it.
      const [chat, second] = chats.filter(chat => chat.box), waited = Date.now() - askedAt
      if (asked && look.fresh && chat && !chat.partly) {
        if (!second && chat.window !== undefined && !chat.total && chat.title === undefined && chat.value !== undefined) {
          if (holds(chat.value, "") && !chat.attached) { this.at = { pid: look.pid, window: chat.window }; return }
          if (waited > 3_000) throw new NeedsPerson(CLAUDE_SAYS.unsent)
        } else if (second && waited > 3_000) break
      }
      // It also brings back a window that was closed. A draft in another chat is kept.
      if (command && !young) { asked = (await this.look(command)).pressed || asked; askedAt = Date.now() }
    }
    throw new NeedsPerson(awake ? CLAUDE_SAYS.different : CLAUDE_SAYS.unseen)
  }

  /** Put a text in the empty box and look until it stands there, exactly that and nothing else, ready to be sent. */
  private async write(box: string, text: string, turn: Turn): Promise<Chat | string> {
    await this.helper({ type: "macos_value", ref: box, value: text })
    return this.until(5_000, turn, (chat, fresh) => fresh && !chat.partly && holds(chat.value, text) && !chat.attached && chat.send ? chat
      : chat.attached || !(holds(chat.value, "") || holds(chat.value, text)) ? CLAUDE_SAYS.unsent : CLAUDE_SAYS.notWritten)
  }

  ask(prompt: string, events?: TurnEvents): Promise<TurnResult> {
    if (this.over) return Promise.resolve({ text: "", ok: false, unsent: true, error: this.over.message, over: { need: this.over.need } })
    const turn = this.begin(events)
    // A press for the request before this one can still be on its way: it lands first.
    this.work = this.work.then(() => this.request(turn, prompt)).catch(error => {
      this.over = error instanceof NeedsPerson ? error : new NeedsPerson(firstLine(error instanceof Error ? error.message : error))
      turn.finish({ ok: false, error: this.sent ? CLAUDE_SAYS.notKnown : this.over.message, over: { need: this.over.need } })
    })
    return turn.done
  }

  private async request(turn: Turn, prompt: string) {
    // The person can have gone to another chat since: seen first, and pressed only when it is still this one.
    this.box = undefined
    const empty = await this.until(3_000, turn, (chat, fresh) => chat.stop ? CLAUDE_SAYS.busy : chat.partly || chat.value === undefined ? CLAUDE_SAYS.different : !holds(chat.value, "") || chat.attached ? CLAUDE_SAYS.unsent : fresh ? chat : CLAUDE_SAYS.different)
    if (typeof empty === "string" || turn.cancelled || this.closed) return turn.finish({ ok: false, unsent: true, ...(typeof empty === "string" && { error: empty }) })

    const ready = await this.write(empty.box!, prompt, turn)
    if (typeof ready === "string" || turn.cancelled || this.closed) {
      await this.takeBack(prompt)
      return turn.finish({ ok: false, unsent: true, ...(typeof ready === "string" && { error: ready }) })
    }
    // What was just read holds the chat, the whole text and the button: this is the one press.
    this.sent = { text: prompt, before: ready.total, box: ready.box }
    await this.look(ready.send)
    await this.until(SENT_BY_MS, turn, chat => this.sent ? CLAUDE_SAYS.notKnown : chat)
    if (this.sent && !turn.cancelled && !this.closed) {
      // The whole text still stands in the box and the chat has no new message: it was not sent.
      if (await this.takeBack(prompt)) return turn.finish({ ok: false, unsent: true, error: CLAUDE_SAYS.notWritten })
      if (this.sent) return turn.finish({ ok: false, error: CLAUDE_SAYS.notKnown })
    }
    await this.answer(turn)
  }

  /** Take our text out of the box again. True when it stood there, exactly that and nothing else. Anything else stays. */
  private async takeBack(text: string): Promise<boolean> {
    const pending = this.sent
    // For a moment, because a text that was just written can still be on its way.
    for (const end = Date.now() + 1_500; Date.now() < end; await Bun.sleep(LOOK_AGAIN_MS)) {
      const look = await this.look(), chat = this.own(look)
      // It got there after all, or the chat has a message more: this look is the one that says whether it may go.
      if (pending && (!this.sent || !pending.box || (typeof chat === "object" && chat.total !== pending.before))) return false
      // With a part that cannot be read it can be another chat, with the same words in its box.
      if (typeof chat === "string" || !look.fresh || chat.partly || holds(chat.value, "")) continue
      if (!chat.box || !holds(chat.value, text)) return false
      await this.helper({ type: "macos_value", ref: chat.box, value: "" })
      this.sent = undefined
      return true
    }
    return false
  }

  /**
   * Have a covered Claude draw this chat anew: to a new chat, and back. Measured: nothing else brings up the question that waits
   * behind one that was answered. Both commands are pressed right after a look of now, and neither while the person is in Claude.
   */
  private async redraw(card: string) {
    const command = await this.command("N"), look = await this.look(), chat = this.own(look)
    if (!command || !look.fresh || look.front || typeof chat === "string" || chat.question?.allow !== card || !chat.stop || !holds(chat.value, "") || chat.attached) return
    let back = false
    this.away = true
    try {
      if (!(await this.look(command, true)).pressed) return
      for (const end = Date.now() + 5_000; ; await Bun.sleep(100)) {
        const command = await this.command("["), look = await this.look(), chat = this.empty(look)
        // From this empty chat, and from no other, the way back leads to Live's.
        if (command && look.fresh && !look.front && chat && !chat.partly && chat.title === undefined && (await this.look(command, true)).pressed) break
        if (Date.now() > end) return
      }
      for (const end = Date.now() + 5_000; !back && Date.now() < end; await Bun.sleep(100)) back = typeof this.own(await this.look()) === "object"
    } finally {
      this.away = false
      if (!back) this.box = undefined
    }
  }

  /** Wait for the answer to the last message of ours. */
  private async answer(turn: Turn) {
    let shown = "", strangeAt = 0, allowedAt = 0, redraws = 0, stoppedAt = 0, stops = 0, sign = Date.now()
    /** The questions that were allowed, by their button. Each is pressed one time. */
    const allowed = new Set<string>()
    const tell = (text: string) => { if (shown !== text) turn.events.onStep?.(shown = text) }
    for (; !this.closed; await Bun.sleep(LOOK_AGAIN_MS)) {
      const look = await this.look(), chat = this.own(look), now = Date.now()
      if (turn.cancelled) {
        stoppedAt ||= now
        const done = typeof chat === "object" && !this.sent && !chat.stop && look.fresh && (stops > 0 || this.reply(chat))
        // Not seen in the chat and still in the box: it goes out of there again, and was not sent.
        if (!done && now - stoppedAt > CANCEL_GRACE_MS && this.sent) {
          if (await this.takeBack(this.sent.text)) return turn.finish({ ok: false, unsent: true })
          // It got there at that moment, so the stop is for it.
          if (!this.sent) { stoppedAt = Date.now(); continue }
        }
        if (done || now - stoppedAt > CANCEL_GRACE_MS) return turn.finish({ ok: false, ...(!done && { stopNote: CLAUDE_SAYS.stillWorking }) })
        if (typeof chat === "object" && !this.sent && chat.stop) { await this.look(chat.stop); stops++ }
        continue
      }
      // For a moment it can look like that while the window is being drawn.
      if (typeof chat === "string") {
        strangeAt ||= sign = now
        if (now - strangeAt > 1_500) tell(chat)
        if (now - strangeAt > SILENT_MS) return turn.finish({ ok: false, error: CLAUDE_SAYS.notKnown })
        continue
      }
      if (strangeAt) sign = now
      strangeAt = 0
      const reply = this.reply(chat)
      if (reply) {
        this.heard = { n: reply.n, text: reply.text }
        return turn.finish({ ok: true, text: reply.text || "The answer is in Claude." })
      }
      if (chat.question) {
        sign = now
        const allow = chat.question.allow
        if (allow && !allowed.has(allow)) {
          if (look.fresh || !chat.box) { allowed.add(allow); await this.look(allow); allowedAt = Date.now() }
        } else if (!allow) tell(CLAUDE_SAYS.asks)
        else if (now - allowedAt > DEAD_CARD_MS) {
          // Not with words or a file of the person's in the box: then it is theirs to answer, as it is when nothing helped.
          if (chat.stop && look.fresh && !look.front && redraws < MOST_REDRAWS && holds(chat.value, "") && !chat.attached) { redraws++; await this.redraw(allow) }
          else tell(CLAUDE_SAYS.asks)
        }
        continue
      }
      if (shown) tell("Claude is answering")
      if (chat.stop) sign = now
      else if (now - sign > SILENT_MS) return turn.finish({ ok: false, error: CLAUDE_SAYS.silent })
    }
    turn.finish({ ok: false, cancelled: true })
  }

  /** The finished answer to the last message of ours, all of it. One that is still being written has no number yet. */
  private reply(chat: Chat) { return chat.partly || chat.stop ? undefined : chat.messages.find(message => message.theirs && message.n === (this.last?.n ?? 0) + 1) }

  cancel() { if (this.turn) this.turn.cancelled = true }

  helperGone() { return (this.over ??= new NeedsPerson(CLAUDE_SAYS.lost)).message }

  close() { this.closed = true }
}

function build(found: Found, opts: SessionOptions): Session {
  switch (found.harness.kind) {
    case "claude": return new ClaudeSession(found, opts)
    case "codex": return new CodexSession(found, opts)
    case "acp": return new AcpSession(found, opts)
    case "pi": return new PiSession(found, opts)
    case "oneshot": return new OneShotSession(found, opts)
    case "claude-app": return new ClaudeAppSession(found, opts)
  }
}

/**
 * Start the harness in the mode that stays open. If that does not come up within the limit
 * and the harness can also run one process per request, use that and say so.
 */
/** Sessions this process has open. An agent must not outlive the command that started it. */
const openSessions = new Set<Session>()
let exitHooked = false

/** Close every open session. Safe to call more than once. */
export function closeAllSessions() {
  for (const session of openSessions) { try { session.close() } catch {} }
  openSessions.clear()
}

function track(session: Session): Session {
  openSessions.add(session)
  if (!exitHooked) {
    exitHooked = true
    process.on("exit", closeAllSessions)
    // A killed parent would otherwise leave its agent running: seen with `pkill` on a
    // request in flight, where the Claude process stayed behind.
    // A command with its own handler (the live loop) does its own clean-up and calls closeAllSessions.
    for (const signal of ["SIGHUP", "SIGTERM"] as const) {
      if (process.listenerCount(signal) === 0) process.on(signal, () => { closeAllSessions(); process.exit(143) })
    }
  }
  return session
}

export async function openSession(found: Found, options: SessionOptions): Promise<Session> {
  const opts = { ...options, startTimeoutMs: options.startTimeoutMs ?? found.harness.startLimitMs }
  const session = track(build(found, opts))
  try {
    await session.start()
    return session
  } catch (error) {
    // Claude's and Pi's start() already name the agent, for the restart in the middle of a request.
    const lead = `${found.harness.label} did not start: `, said = error instanceof Error ? error.message : String(error)
    const why = said.startsWith(lead) ? said.slice(lead.length) : said
    if (found.harness.kind === "oneshot" || !found.harness.oneshot) {
      // Ending the agent and all it started blocks this process for a moment. The caller hears first that it failed, and
      // closes it when it has dealt with that. This is for a caller that does not.
      setTimeout(() => session.close(), 1000).unref()
      throw error instanceof SignedOut || error instanceof NeedsPerson ? error : new Error(lead + why)
    }
    session.close()
    const fallback = track(new OneShotSession(found, opts))
    await fallback.start()
    fallback.note = `${found.harness.label}'s open mode did not start (${why}); using a new process per request, which is slower`
    return fallback
  }
}
