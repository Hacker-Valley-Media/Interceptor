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
 *
 * Where a harness asks its client before acting (Codex, ACP), the answer comes from
 * `allowRequest`: one interceptor command passes, anything else is refused.
 */
import type { Subprocess } from "bun"
import { VERSION } from "../version"
import { allowRequest, modelFor, type Found } from "./harnesses"

export type TurnEvents = {
  /** A tool step started: a command line or a tool name. */
  onStep?: (label: string) => void
  /** Asked once the agent has been started again for this request: true when the person stopped it meanwhile. */
  stopped?: () => boolean
}

export type TurnResult = {
  text: string
  ok: boolean
  cancelled?: boolean
  error?: string
  /** Actions the guard refused during this turn. */
  refused?: string[]
}

export interface Session {
  /** "stays open" or "new process per request". */
  readonly mode: string
  /** Something the person should know about how this session started. */
  note?: string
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
  /** Raw protocol lines, for INTERCEPTOR_LIVE_DEBUG. */
  debug?: (line: string) => void
}

// Measured on a Mac at load average 13 to 42: Claude Code took 11 to 30 s to its first
// output, and Codex answered thread/start after 38.5 s one time and not inside 60 s
// another. Both were only slow, and the pill says "Starting…" the whole time.
const START_TIMEOUT_MS = 120_000
const CANCEL_GRACE_MS = 4_000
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
    // There is no handshake to wait for: the process reads its first message when one is sent.
    await Bun.sleep(150)
    if (child.exited) throw new Error(`${this.found.harness.label} did not start: ${child.why()}`)
  }

  private async pump(child: Child) {
    for await (const message of child.messages()) {
      if (child !== this.child) return
      const turn = this.turn
      if (!turn) continue
      if (message.type === "assistant") {
        for (const block of message.message?.content ?? []) {
          if (block.type === "text") turn.current += block.text
          else if (block.type === "tool_use") turn.step(claudeStepLabel(block.name, block.input))
        }
      } else if (message.type === "result") {
        for (const denial of message.permission_denials ?? []) turn.refused.push(firstLine(denial.tool_input?.command ?? denial.tool_name))
        const text = typeof message.result === "string" && message.result.trim() ? message.result : turn.answer()
        this.drop(turn)
        turn.finish({ ok: !message.is_error, text, error: message.is_error ? firstLine(message.result ?? message.subtype, 300) : undefined })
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
  private turnId = ""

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
    // Commands run in Codex's read-only sandbox: they can read, and nothing else. Anything
    // that has to write or leave the sandbox is asked of us first, and `onRequest` says yes
    // to interceptor commands only. (workspace-write was tried first: it lets any command
    // write under /tmp and the session folder without asking.)
    const started = await rpc.request("thread/start", {
      cwd: this.opts.cwd, approvalPolicy: "on-request", sandbox: "read-only", ...(this.model ? { model: this.model } : {}),
    }, limit)
    this.threadId = started.thread.id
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
      turn.finish({ ok: status === "completed", cancelled: status === "interrupted", error: status === "completed" || status === "interrupted" ? undefined : firstLine(params.turn?.error?.message ?? `turn ${status}`, 300) })
    }
  }

  async ask(prompt: string, events?: TurnEvents): Promise<TurnResult> {
    if (!this.rpc || this.rpc.ended) { await this.start(); if (events?.stopped?.()) return STOPPED }
    const turn = this.begin(events)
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

function build(found: Found, opts: SessionOptions): Session {
  switch (found.harness.kind) {
    case "claude": return new ClaudeSession(found, opts)
    case "codex": return new CodexSession(found, opts)
    case "acp": return new AcpSession(found, opts)
    case "pi": return new PiSession(found, opts)
    case "oneshot": return new OneShotSession(found, opts)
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
      throw new Error(lead + why)
    }
    session.close()
    const fallback = track(new OneShotSession(found, opts))
    await fallback.start()
    fallback.note = `${found.harness.label}'s open mode did not start (${why}); using a new process per request, which is slower`
    return fallback
  }
}
