/**
 * cli/commands/live.ts — `interceptor live`: hold the talk key, say what you want, and
 * your own agent does it through Interceptor and answers out loud.
 *
 * The helper app owns the talk key, the microphone, the voice and the status pill. This
 * process owns the conversation with the agent and joins the two with one long-poll:
 * `next` returns one finished sentence, a tap, or a dropdown pick.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DaemonGoneError, sendCommand, type Action } from "../transport"
import { bridgePreflightFailure } from "./macos"
import { startDaemon } from "../daemon-spawn"
import {
  HARNESSES, buildPrompt, chooseHarness, findHarness, harnessById, inApp, installedHarnesses, liveHome, modelFor, nextHarness, notFound,
  readLiveConfig, saveLiveConfig, speakable, splitArgs, type Found, type Harness, type HarnessKind, type LiveConfig,
} from "../live/harnesses"
import { ownCodexHome } from "./setup"
import { NeedsPerson, SignedOut, closeAllSessions, openSession, type Need, type Session } from "../live/sessions"
import { resolveStt, whisperHear } from "../live/stt"

const SUBS = new Set(["run", "start", "stop", "toggle", "status", "harnesses", "use", "ask", "say"])
const VALUE_FLAGS = new Set(["--harness", "--model", "--args", "--key", "--voice", "--cwd", "--vocab", "--device", "--audio", "--path", "--rate", "--stt", "--stt-model"])
const BOOLEAN_FLAGS = new Set(["--no-speak", "--no-pill", "--no-warm", "--speak", "--wait", "--all", "--open-key", "--no-open-key"])

const PID_FILE = join(tmpdir(), "interceptor-live.pid")
const LOG_FILE = join(tmpdir(), "interceptor-live.log")
const POLL_MS = 20_000
/** How often a starting agent's loop asks which agent the dropdown is on. */
const PICK_CHECK_MS = 500
/** Tries after the first, 1.5 s apart: 12 s, inside the time `live start` waits. */
const REGISTER_RETRIES = 8
/** How long a loop that is told to stop while it registers waits for the helper app. `live stop` waits 5 s for the loop. */
const LEAVE_WAIT_MS = 2_000
/** How long `live start` waits for the agent. The talk key runs it and ends it after 45 s. */
const START_WAIT_MS = 30_000
/** How long a transcribed request waits for the helper app to say whether it was stopped. */
const ASK_HELPER_MS = 10_000
/** The request that starts Claude so the first spoken request does not pay the start-up cost. */
const WARM_UP = "Reply with the single word ready."
/** Claude Code's first message has taken up to 30 s on a busy Mac. Past this it is not coming. */
const WARM_UP_LIMIT_MS = 120_000

const KIND_TEXT: Record<HarnessKind, string> = {
  claude: "stays open (Claude stream)",
  codex: "stays open (Codex app server)",
  acp: "stays open (ACP)",
  pi: "stays open (Pi RPC)",
  oneshot: "new process per request",
  "claude-app": "the Claude app's window, a new chat each time Live starts",
}

type Parsed = { sub: string; words: string[]; values: Record<string, string>; flags: Set<string> }

export function parseLiveArgs(filtered: string[]): Parsed {
  const rest = filtered.slice(1)
  const sub = rest[0] && SUBS.has(rest[0]) ? rest.shift()! : "run"
  const words: string[] = [], values: Record<string, string> = {}, flags = new Set<string>()
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (VALUE_FLAGS.has(arg)) {
      if (arg in values) throw new Error(`repeated flag: ${arg}`)
      if (rest[i + 1] === undefined) throw new Error(`${arg} requires a value`)
      values[arg] = rest[++i]
    } else if (BOOLEAN_FLAGS.has(arg)) flags.add(arg)
    else if (arg.startsWith("--")) throw new Error(`live does not take ${arg}; run interceptor help live`)
    else words.push(arg)
  }
  if (!["ask", "use", "say"].includes(sub) && words.length) throw new Error(`live ${sub} does not take ${words[0]}; run interceptor help live`)
  return { sub, words, values, flags }
}

export class BridgeError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}

async function bridge(action: Action, quiet = false): Promise<any> {
  const { result } = await sendCommand(action, undefined, undefined, quiet)
  if (!result?.success) throw new BridgeError(result?.error ?? "the helper app did not answer", result?.code)
  return result.data
}

/** What the helper app holds now, or null when it cannot say. Asked twice: one answer can go down with the connection. */
async function helperStatus(): Promise<any> {
  for (let tries = 0; tries < 2; tries++) {
    const now = await Promise.race([bridge({ type: "macos_live", sub: "status" }, true).catch(() => null), Bun.sleep(2000)])
    if (now) return now
  }
  return null
}

/**
 * The helper app was not reached, or the connection went before it answered (it may have taken
 * the request), or the daemon in between went away. These and nothing else: a refusal, an
 * answer that cannot be read and a timeout (a permission prompt may be waiting) are final.
 */
export const connectionLost = (error: unknown) => error instanceof DaemonGoneError
  || (error instanceof BridgeError && (error.code === "bridge_lost" || error.code === "bridge_unreachable"))

function preflight(): string | null {
  const failure = bridgePreflightFailure()
  return failure ? failure.replaceAll("'interceptor macos *'", "'interceptor live'") : null
}

/** When a process started, as `ps` prints it. It tells the loop from a later process that was given its pid. */
function startedAt(pid: number): string {
  // One spelling of the date whatever the person's language settings are.
  return Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", PATH: "/bin:/usr/bin" } }).stdout.toString().trim()
}

/** How far the loop's agent is. The helper app having accepted the loop says nothing about that. */
type Phase = "starting" | "ready" | "failed"
type Loop = { pid: number; phase: Phase | "unknown"; why: string; /** The agent the phase is about. */ agent?: string; /** Which start of an agent it is about, counted by the loop. */ attempt?: string }

/** The live loop, when the process the pid file names is still that loop: its pid, how far its agent is, and why it failed. */
function runningLoop(): Loop | null {
  try {
    const [first, born, stage = "", ...why] = readFileSync(PID_FILE, "utf-8").trim().split("\n")
    const [phase, agent, attempt] = stage.split(" ")
    const pid = Number(first)
    if (!Number.isInteger(pid) || pid <= 0) return null
    const started = startedAt(pid)
    if (started === "" || started !== born?.trim()) return null
    // No phase: a loop from 2.1.33 that was running when this version was installed. It does not say how far its agent is.
    return { pid, phase: phase === "starting" || phase === "failed" || phase === "ready" ? phase : "unknown", why: why.join(" "), ...(agent ? { agent, attempt } : {}) }
  } catch { return null }
}

function runningPid(): number | null { return runningLoop()?.pid ?? null }

/** The one writer of the pid file. Replaced whole, so `live stop` never reads half of it. */
function writeLoop(phase: Phase, why = "", agent = "") {
  const next = `${PID_FILE}.${process.pid}`
  writeFileSync(next, [process.pid, startedAt(process.pid), `${phase} ${agent}`.trim(), why].join("\n"))
  renameSync(next, PID_FILE)
}

/** `live` needs the helper app: a Mac with the Full package. Null when it can run here. */
export function liveUnavailable(sub: string): string | null {
  if (process.platform !== "darwin") return "interceptor live runs on a Mac with the Full package; it is not available on this system."
  // Stopping it, and asking whether it runs, must work while the helper app is down.
  return sub === "stop" || sub === "status" ? null : preflight()
}

function sessionOptions(found: Found, parsed: Parsed, onCommandLine: boolean) {
  const cwd = parsed.values["--cwd"] ? resolve(parsed.values["--cwd"]) : liveHome()
  mkdirSync(cwd, { recursive: true })
  const args = (onCommandLine ? parsed.values["--args"] : undefined) ?? found.saved.args ?? ""
  const debug = process.env.INTERCEPTOR_LIVE_DEBUG ? (line: string) => console.error(line.length > 1200 ? line.slice(0, 1200) + "…" : line) : undefined
  // The ChatGPT app is not started from a terminal, so its login is never in a CODEX_HOME that is set there.
  const env = found.harness.id === "chatgpt" ? { ...process.env, CODEX_HOME: undefined } : undefined
  return { cwd, model: onCommandLine ? parsed.values["--model"] : undefined, extraArgs: splitArgs(args), debug, env, helper: (action: Action) => bridge(action, true) }
}

/** No agent on the command line and none saved. Only then may Live take another one by itself. */
function nothingChosen(parsed: Parsed, live: LiveConfig): boolean {
  return !parsed.values["--harness"] && !live.harness
}

// ── harnesses, use, status, stop ──────────────────────────────────────────────

function harnessRows() {
  const live = readLiveConfig()
  let chosen: string | undefined
  try { chosen = chooseHarness(undefined, live).harness.id } catch {}
  return HARNESSES.map(harness => {
    const found = findHarness(harness, live)
    const saved = live.harnesses?.[harness.id] ?? {}
    return {
      id: harness.id, label: harness.label, installed: found?.path ?? null, connects: KIND_TEXT[harness.kind],
      model: saved.model ?? harness.defaultModel ?? null,
      modelSource: saved.model ? "saved" : harness.defaultModel ? harness.modelWhy : "the harness's own default",
      args: saved.args ?? null, guard: harness.guard, selected: harness.id === chosen,
    }
  })
}

function printHarnesses(jsonMode: boolean): number {
  const rows = harnessRows()
  if (jsonMode) { console.log(JSON.stringify(rows)); return 0 }
  for (const row of rows) {
    console.log(`${row.selected ? "*" : " "} ${row.id.padEnd(12)} ${row.label}`)
    console.log(`    installed: ${row.installed ?? "no"}`)
    console.log(`    connects:  ${row.connects}`)
    console.log(`    model:     ${row.model ?? "the harness's own default"}${row.model ? ` (${row.modelSource})` : ""}`)
    if (row.args) console.log(`    flags:     ${row.args}`)
    console.log(`    may run:   ${row.guard}`)
  }
  console.log("\n* is the agent live uses now. Change it with: interceptor live use <id> [--model <m>] [--args \"<flags>\"]")
  return 0
}

const DEFAULT_KEY = "ctrl+option+space"
/** Flags that shape one run of the loop. They are not settings, and are refused here instead of being quietly dropped. */
const RUN_ONLY = ["--no-pill", "--no-warm", "--wait", "--all", "--cwd", "--device", "--audio", "--rate", "--harness"]

async function useHarness(parsed: Parsed, jsonMode: boolean): Promise<number> {
  const id = parsed.words[0]
  /** Why the agent named here cannot be used, when its saved path is cleared anyway. */
  let missing = ""
  if (parsed.words.length > 1) throw new Error("live use takes one harness id")
  for (const flag of RUN_ONLY) {
    if (!parsed.flags.has(flag) && parsed.values[flag] === undefined) continue
    throw new Error(flag === "--harness" ? "name the agent itself: interceptor live use <id>" : `${flag} applies to one run and is not a saved setting; pass it to interceptor live`)
  }
  if (parsed.flags.has("--speak") && parsed.flags.has("--no-speak")) throw new Error("pass --speak or --no-speak, not both")
  if (id) {
    const harness = harnessById(id)
    if (!harness) throw new Error(`no harness named ${id}; choose one of: ${HARNESSES.map(h => h.id).join(", ")}`)
    if (inApp(harness) && parsed.values["--path"]) throw new Error(`${harness.label} is always the app in the Applications folder, so it takes no --path; nothing was saved`)
    // Saved in full: live starts the agent later, from another folder.
    if (parsed.values["--path"]) parsed.values["--path"] = resolve(parsed.values["--path"])
    const path = parsed.values["--path"]
    if (path && !existsSync(path)) throw new Error(`${path} does not exist; nothing was saved`)
    if (path && !Bun.which(path)) throw new Error(`${path} is not a file that can be run; nothing was saved`)
    const probe = readLiveConfig()
    const stale = path === "" && !!probe.harnesses?.[id]?.path
    if (path) (probe.harnesses ??= {})[id] = { ...probe.harnesses?.[id], path }
    // An empty value clears a saved path, also one that no longer exists.
    else if (path === "" && probe.harnesses?.[id]) delete probe.harnesses[id].path
    if (!findHarness(harness, probe)) {
      missing = notFound(harness, probe) + (probe.harnesses?.[id]?.path || inApp(harness) ? "" : "; pass --path <binary> if it lives elsewhere")
      // A saved path is cleared all the same; the agent is just not chosen.
      if (!stale) throw new Error(missing)
    }
  } else if (parsed.values["--model"] !== undefined || parsed.values["--args"] !== undefined || parsed.values["--path"] !== undefined) {
    throw new Error("--model, --args and --path belong to a harness: interceptor live use <id> --model <m>")
  }

  if (parsed.flags.has("--open-key") && parsed.flags.has("--no-open-key")) throw new Error("pass --open-key or --no-open-key, not both")
  // The helper app registers the key, so it is the one that says whether a combination is
  // valid. What gets saved is its spelling of it ("Control + Shift + Space" is saved as ctrl+shift+space).
  let checkedKey: string | undefined
  if (parsed.values["--key"]) checkedKey = (await bridge({ type: "macos_live", sub: "checkkey", key: parsed.values["--key"] })).key
  // The helper app holds the key while live is off, because that is when the key opens
  // Interceptor Live. Tell it first: a combination it cannot register is an error here and
  // is not saved.
  const before = readLiveConfig()
  const key = checkedKey ?? (parsed.values["--key"] === "" ? undefined : before.key)
  const opens = parsed.flags.has("--open-key") ? true : parsed.flags.has("--no-open-key") ? false : before.openKey !== false
  const keyChanged = parsed.values["--key"] !== undefined || parsed.flags.has("--open-key") || parsed.flags.has("--no-open-key")

  const apply = (config: LiveConfig) => {
    if (id) {
      if (!missing) config.harness = id
      const saved = { ...(config.harnesses?.[id] ?? {}) }
      // An empty value clears the saved setting.
      for (const [flag, field] of [["--model", "model"], ["--args", "args"], ["--path", "path"]] as const) {
        const value = parsed.values[flag]
        if (value === undefined) continue
        if (value === "") delete saved[field]
        else saved[field] = value
      }
      if (saved.args) splitArgs(saved.args)
      config.harnesses = { ...config.harnesses, [id]: saved }
    }
    for (const [flag, field] of [["--key", "key"], ["--voice", "voice"], ["--stt", "stt"], ["--stt-model", "sttModel"]] as const) {
      const value = flag === "--key" ? checkedKey ?? parsed.values[flag] : parsed.values[flag]
      if (value === undefined) continue
      if (value === "") delete config[field]
      else config[field] = value
    }
    // The key opens Interceptor Live by default, so only "it does not" is written down.
    if (parsed.flags.has("--no-open-key")) config.openKey = false
    if (parsed.flags.has("--open-key")) delete config.openKey
    // Spoken replies are the default, so only "off" is written down.
    if (parsed.flags.has("--no-speak")) config.speak = false
    if (parsed.flags.has("--speak")) delete config.speak
    if (parsed.values["--vocab"] !== undefined) {
      const words = parsed.values["--vocab"].split(",").map(w => w.trim()).filter(Boolean)
      if (words.length) config.vocab = words
      else delete config.vocab
    }
  }
  // Checked on a copy first: malformed extra flags, or a recognizer that cannot run, are
  // refused here with nothing saved and the key untouched.
  const next = structuredClone(before)
  apply(next)
  if (parsed.values["--stt"] !== undefined || parsed.values["--stt-model"] !== undefined) resolveStt(undefined, undefined, next)
  if (keyChanged) await bridge({ type: "macos_live", sub: "openkey", key: key ?? "", enabled: opens })
  const live = saveLiveConfig(apply)
  if (missing) console.error(`note: the saved path is cleared. ${missing}`)
  if (jsonMode) { console.log(JSON.stringify(live)); return 0 }
  let found: Found | null = null, none = ""
  try { found = chooseHarness(undefined, live) } catch (error) { none = (error as Error).message }
  console.log(`agent: ${found ? `${found.harness.label} (${found.harness.id})` : none}`)
  if (found) {
    console.log(`model: ${modelFor(found) ?? "the harness's own default"}`)
    if (found.saved.args) console.log(`flags: ${found.saved.args}`)
  }
  console.log(`key:   ${live.key ?? DEFAULT_KEY} (${live.openKey === false ? "does not open Interceptor Live" : "opens Interceptor Live"}; hold to talk, or press twice to talk hands-free)`)
  console.log(`voice: ${live.speak === false ? "replies are not spoken" : "replies are spoken"}${live.voice ? ` (${live.voice})` : ""}`)
  console.log(`hears: ${live.stt === "whisper" ? `Whisper (${live.sttModel ?? "model from ~/.interceptor/models"})` : "the Mac's on-device recognizer"}`)
  if (live.vocab?.length) console.log(`words: ${live.vocab.join(", ")}`)
  if (runningPid() !== null && (keyChanged || parsed.flags.has("--speak") || parsed.flags.has("--no-speak") || parsed.values["--voice"] !== undefined)) {
    console.log("Live is running: the key and voice settings apply the next time it starts. The dropdown changes the voice setting at once.")
  }
  return 0
}

/** What `live status` says, as text and as JSON from the same values, so the two cannot disagree. */
export function statusReport(loop: Loop | null, helper: any, live: LiveConfig): { text: string; json: Record<string, unknown> } {
  const on = loop !== null || !!helper?.active
  // Live on: only the helper app knows what this run was started with. When it cannot say,
  // that is null, never a guess from the settings, and never what it remembers of the run
  // before. Live off: what the next start would use.
  const told = helper?.active ? helper : null
  const agent: string | null = on ? told?.selected || null : (() => { try { return chooseHarness(undefined, live).harness.id } catch { return null } })()
  const speak: boolean | null = on ? told?.speak ?? null : live.speak !== false
  const key: string | null = (on ? told : helper)?.key || null
  // The helper app knows which key it is holding. If it cannot be asked, go by the settings.
  const opens: string | null = helper ? helper.openKey || null : live.openKey === false ? null : live.key ?? DEFAULT_KEY
  // The helper app can hold a run whose loop is gone, for up to two minutes: how far its agent is is not known.
  // An agent picked a moment ago, which the loop has not taken up yet, is not the one that is ready, or that failed.
  const pending = !!loop?.agent && !!agent && loop.agent !== agent
  const state = pending ? "starting" : loop?.phase ?? (on ? "unknown" : "off")
  const replies = speak === null ? "unknown" : speak ? "spoken" : "not spoken"
  const run = `${loop ? ` (pid ${loop.pid})` : ""}, key ${key ?? "unknown"}, agent ${agent ?? "unknown"}, replies ${replies}${told ? "" : " (the helper app could not say)"}`
  return {
    text: !on ? `live: off${opens ? ` (${opens} opens it)` : ""}`
      : state === "failed" ? `live: open with no agent running${run}. ${loop?.why}`
      : `live: ${state === "starting" ? "starting" : "on"}${run}`,
    json: { running: loop !== null, ready: state === "ready", state, error: (!pending && loop?.why) || null, pid: loop?.pid ?? null, key, active: !!told, agent, openKey: opens, speak, log: LOG_FILE },
  }
}

async function status(jsonMode: boolean): Promise<number> {
  const loop = runningLoop()
  let helper: any = null
  if (!preflight()) { try { helper = await bridge({ type: "macos_live", sub: "status" }) } catch {} }
  const { text, json } = statusReport(loop, helper, readLiveConfig())
  console.log(jsonMode ? JSON.stringify(json) : text)
  return 0
}

async function stop(jsonMode: boolean): Promise<number> {
  const pid = runningPid()
  if (pid !== null) {
    try { process.kill(pid, "SIGTERM") } catch {}
    for (let i = 0; i < 50 && runningPid() === pid; i++) await Bun.sleep(100)
    if (runningPid() === pid) { try { process.kill(pid, "SIGKILL") } catch {} }
  }
  let was = false
  if (!preflight()) { try { was = (await bridge({ type: "macos_live", sub: "stop" })).wasActive } catch {} }
  // Removed when it names no running loop. A loop that started meanwhile keeps its file.
  if (runningPid() === null) rmSync(PID_FILE, { force: true })
  const stopped = pid !== null || was
  console.log(jsonMode ? JSON.stringify({ stopped }) : stopped ? "live: stopped" : "live: was not running")
  return 0
}

// ── say: the Mac's built-in voice ─────────────────────────────────────────────

async function sayText(parsed: Parsed, jsonMode: boolean): Promise<number> {
  const failure = preflight()
  if (failure) { console.error("error: " + failure); return 1 }
  const verb = parsed.words.length === 1 && ["stop", "status", "voices"].includes(parsed.words[0]) ? parsed.words[0] : "say"
  const action: Action = { type: "macos_speak", sub: verb }
  if (verb === "voices" && parsed.flags.has("--all")) action.all = true
  if (verb === "say") {
    const text = parsed.words.join(" ").trim()
    if (!text) throw new Error('live say needs text: interceptor live say "Done."')
    action.text = text
    const voice = parsed.values["--voice"] ?? readLiveConfig().voice
    if (voice) action.voice = voice
    if (parsed.values["--rate"] !== undefined) {
      const rate = Number(parsed.values["--rate"])
      if (!(rate >= 0.1 && rate <= 1)) throw new Error("--rate must be between 0.1 and 1")
      action.rate = rate
    }
    if (parsed.flags.has("--wait")) action.wait = true
  }
  const data = await bridge(action)
  if (jsonMode) { console.log(JSON.stringify(data)); return 0 }
  if (verb === "voices") for (const v of data.voices as { name: string; language: string; quality: string }[]) console.log(`${v.name.padEnd(24)} ${v.language.padEnd(8)} ${v.quality}`)
  else if (verb === "status") console.log(data.speaking ? "speaking" : "quiet")
  else if (verb === "stop") console.log(data.stopped ? "stopped" : "was not speaking")
  else console.log(parsed.flags.has("--wait") ? (data.spoke ? `spoke (${data.voice})` : "cut off") : `speaking (${data.voice})`)
  return 0
}

// ── ask: one typed (or recorded) request ──────────────────────────────────────

async function ask(parsed: Parsed, jsonMode: boolean): Promise<number> {
  let text = parsed.words.join(" ").trim()
  const audio = parsed.values["--audio"]
  if (audio || parsed.flags.has("--speak")) {
    const failure = preflight()
    if (failure) { console.error("error: " + failure); return 1 }
  }
  if (audio) {
    if (text) throw new Error("live ask takes text or --audio <file>, not both")
    // A recording is always transcribed by the Mac's recognizer. Someone who chose Whisper
    // chose it to keep audio on the Mac, so then Apple's servers are never used for it.
    const whisper = resolveStt(parsed.values["--stt"], parsed.values["--stt-model"], readLiveConfig()).engine === "whisper"
    const heard = await bridge({ type: "macos_live", sub: "feed", path: resolve(audio), onDeviceOnly: whisper })
    if (heard.event !== "utterance") { console.error(`error: heard nothing in ${audio}`); return 1 }
    if (heard.onDevice === false) console.error("note: speech recognition for this Mac's language is not on-device, so Apple transcribed the recording.")
    text = heard.text
    console.error(`heard: ${text}`)
  }
  if (!text) throw new Error('live ask needs a request: interceptor live ask "open example.com and read me the heading"')
  const live = readLiveConfig()
  let found = chooseHarness(parsed.values["--harness"], live)
  // Both would write in the one window Claude has.
  const usedByLive = (next: Found) => { if (next.harness.kind === "claude-app" && runningLoop()?.agent === next.harness.id) throw new Error(`Interceptor Live is using ${next.harness.label} now. Ask there, or close Live first`) }
  // Before the request is sent, and only with nothing chosen: an agent that says it is signed out gives way to the next.
  const checkSignIn = nothingChosen(parsed, live), passed: Harness[] = []
  let session: Session | undefined
  while (!session) {
    usedByLive(found)
    try { session = await openSession(found, { ...sessionOptions(found, parsed, !passed.length), checkSignIn }) } catch (error) {
      if (!checkSignIn || !(error instanceof SignedOut)) throw error
      passed.push(found.harness)
      const next = nextHarness(found.harness, passed, live)
      if (!next) throw passed.length > 1 ? new SignedOut() : error
      console.error(`note: ${found.harness.label} is signed out; asking ${next.harness.label}`)
      found = next
    }
  }
  const model = modelFor(found, passed.length ? undefined : parsed.values["--model"])
  try {
    if (session.note) console.error(`note: ${session.note}`)
    const started = performance.now()
    const result = await session.ask(buildPrompt(text, true, found.harness.hint), { onStep: step => console.error(`  → ${step}`), said: text })
    const seconds = Number(((performance.now() - started) / 1000).toFixed(1))
    for (const refused of result.refused ?? []) console.error(`  refused: ${refused}`)
    if (jsonMode) console.log(JSON.stringify({ agent: found.harness.id, model: model ?? null, mode: session.mode, heard: audio ? text : undefined, reply: result.text, ok: result.ok, error: result.error, refused: result.refused ?? [], seconds }))
    else if (result.ok) console.log(result.text)
    else console.error(`error: ${result.error ?? "the agent did not finish"}`)
    if (result.ok && parsed.flags.has("--speak") && speakable(result.text)) {
      await bridge({ type: "macos_speak", sub: "say", text: speakable(result.text), wait: true, ...(parsed.values["--voice"] ?? live.voice ? { voice: parsed.values["--voice"] ?? live.voice } : {}) })
    }
    return result.ok ? 0 : 1
  } finally { session.close() }
}

// ── start: the loop in the background ─────────────────────────────────────────

async function startDetached(filtered: string[], jsonMode: boolean): Promise<number> {
  const failure = preflight()
  if (failure) { console.error("error: " + failure); return 1 }
  const already = runningPid()
  if (already !== null) { console.error(`error: live is already running (pid ${already}); run interceptor live stop first`); return 1 }
  // Fail here, in the terminal, when no agent can be found, not silently in the log.
  const parsed = parseLiveArgs(filtered)
  chooseHarness(parsed.values["--harness"], readLiveConfig())
  const self = process.argv[1]?.endsWith(".ts") ? [process.execPath, process.argv[1]] : [process.execPath]
  // One run per log: it holds what was said and answered, and must not grow without end.
  writeFileSync(LOG_FILE, "")
  const out = openSync(LOG_FILE, "a")
  const child = spawn(self[0], [...self.slice(1), "live", "run", ...filtered.slice(2)], { detached: true, stdio: ["ignore", out, out] })
  child.unref()
  const ended = () => child.exitCode !== null || child.signalCode !== null
  // By the clock: each look costs a `ps`, which is slow on a busy Mac.
  const until = Date.now() + START_WAIT_MS
  const seen: Pick<Loop, "phase" | "why"> = { phase: "starting", why: "" }
  let helper: any = null
  /** The start the dropdown was seen to have left. Still so when the helper app is started again and cannot say. */
  let left: string | undefined
  const look = async () => {
    const was = runningLoop()
    if (!was || was.phase === "starting") return
    // Ready is said when talking works: the helper app holds this loop. And neither ready nor failed is said about an
    // agent the dropdown has left: the loop is about to start the one that was picked.
    helper = await helperStatus()
    const now = runningLoop()
    if (!now || now.pid !== child.pid || now.phase === "starting") return
    const shown = !!helper?.active && helper.selected === now.agent
    // The answer can be older than a pick and what came of it: only a start the loop was on before and after was left.
    if (helper?.active && was.attempt === now.attempt) left = shown ? undefined : now.attempt
    if (helper?.active ? !shown : now.phase === "ready" || (left !== undefined && now.attempt === left)) return
    seen.phase = now.phase
    seen.why = now.why
  }
  while (!ended() && seen.phase === "starting" && Date.now() < until) { await Bun.sleep(200); await look() }
  // One more look when the time is up. An agent that failed just before is closed first, which takes the loop a moment,
  // and the last look can have been overtaken, or have taken so long that the loop has ended since.
  if (seen.phase === "starting" && !ended()) { await Bun.sleep(1500); await look(); helper ??= await helperStatus() }
  const { phase, why } = seen
  // The loop is never ended from here. One that is still starting may be waiting for the
  // person to answer macOS, and `live stop` ends it when nobody wants it.
  // With no pill a failed start is the end of it.
  if (!ended() && !(phase === "failed" && parsed.flags.has("--no-pill"))) {
    const key: string | null = helper?.active ? helper.key || null : null
    if (jsonMode) console.log(JSON.stringify({ started: true, ready: phase === "ready", state: phase, error: why || null, pid: child.pid, key, log: LOG_FILE }))
    else if (phase === "ready") console.log(`live: on (pid ${child.pid}). Hold ${key ?? "the talk key"} and talk, or press it twice. Log: ${LOG_FILE}`)
    else if (phase === "starting") console.log(`live: starting (pid ${child.pid}). The agent is not ready yet. If macOS is asking for the microphone or for speech recognition, answer that first. interceptor live status says when it is ready${parsed.flags.has("--no-pill") ? "" : ", and so does the pill"}. Log: ${LOG_FILE}`)
    else console.error(`error: ${why}\nInterceptor Live is still open (pid ${child.pid}) with no agent running: fix that and pick the agent again in the pill's dropdown, or pick another one. interceptor live stop closes it. Log: ${LOG_FILE}`)
    return phase === "failed" ? 1 : 0
  }
  const tail = why || (() => { try { return readFileSync(LOG_FILE, "utf-8").trim().split("\n").slice(-4).join("\n") } catch { return "" } })()
  if (jsonMode) console.log(JSON.stringify({ started: false, ready: false, state: "failed", error: tail || "live did not start", pid: null, key: null, log: LOG_FILE }))
  console.error(`error: live did not start${tail ? ":\n" + tail : ""}`)
  return 1
}

// ── the loop ──────────────────────────────────────────────────────────────────

/** Another agent was picked while this one was starting. */
class Replaced extends Error { constructor(readonly by: string) { super() } }

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** What the pill shows for an error. The dropdown beside the line names the agent, so there is room for the reason alone. */
const pillLine = (message: string) => message.replace(/^.*? did not (?:start|answer): /, "").replace(/^[^:]*? stopped: /, "")

async function runLoop(parsed: Parsed, jsonMode: boolean): Promise<number> {
  const failure = preflight()
  if (failure) { console.error("error: " + failure); return 1 }
  const already = runningPid()
  if (already !== null && already !== process.pid) { console.error(`error: live is already running (pid ${already}); run interceptor live stop first`); return 1 }

  const say = (line: string, event?: Record<string, unknown>) => console.log(jsonMode ? JSON.stringify(event ?? { note: line }) : line)
  const config = readLiveConfig()
  let found = chooseHarness(parsed.values["--harness"], config)
  /** Nothing was chosen, so until the first agent is up one that says it is signed out gives way to the next. */
  let passing = nothingChosen(parsed, config)
  const passed: Harness[] = []
  /** Nobody chose the agent that is shown, so a pick of it is the person's first choice. */
  let tookItself = passing
  const voice = parsed.values["--voice"] ?? config.voice
  // Off for this run with --no-speak, off as a setting with `live use --no-speak`, and the
  // pill's "Respond With Voice" item changes it while live runs.
  let speak = !parsed.flags.has("--no-speak") && config.speak !== false
  const vocab = (parsed.values["--vocab"]?.split(",").map(w => w.trim()).filter(Boolean)) ?? config.vocab ?? []
  const key = parsed.values["--key"] ?? config.key
  const stt = resolveStt(parsed.values["--stt"], parsed.values["--stt-model"], config)

  /** The agent picked while another one was starting, until that event is read. A helper app that restarts is told of it. */
  let wanted = ""
  const startHelper = () => bridge({
    type: "macos_live", sub: "start", ...(key ? { key } : {}),
    harnesses: installedHarnesses(readLiveConfig()).map(f => ({ id: f.harness.id, label: f.harness.label })),
    selected: wanted || found.harness.id, vocab, pill: !parsed.flags.has("--no-pill"), keepAudio: stt.engine === "whisper", speak,
    repick: true,
    // The helper app does not see a CODEX_HOME of this terminal, so it offers nothing for that Codex.
    ...(ownCodexHome() ? { ownCodexHome: true } : {}),
    // So the pill's close button can end this loop the way `live stop` does.
    pid: process.pid,
    ...(parsed.values["--device"] ? { device: parsed.values["--device"] } : {}),
  })
  /** An update restarts the helper app, and can stop the daemon with no browser open to bring it back. */
  const startAgain = async () => { await startDaemon().catch(() => {}); return startHelper() }
  /** Give the pid file up, unless it names another loop by now. */
  const forget = () => { if (runningPid() === process.pid) rmSync(PID_FILE, { force: true }) }

  // The helper app decides who the loop is: it takes one at a time and refuses a second while
  // the first is alive. The pid file is written before it has answered, because it answers only
  // once the person has dealt with macOS's first-run prompts, and `live stop` has to work meanwhile.
  writeLoop("starting")
  // Told to stop meanwhile (the X on the pill, `live stop`, Ctrl-C): the helper app can hold this
  // loop already, with only its answer lost. Take that back, and leave whatever it says.
  let leaving = false
  const takeBack = async () => {
    for (;; await Bun.sleep(100)) {
      await startDaemon().catch(() => {})
      try { await bridge({ type: "macos_live", sub: "stop" }); return } catch (error) {
        // With no helper app there is no registration. A connection lost once more is asked again while there is time.
        if (!connectionLost(error) || (error as BridgeError).code === "bridge_unreachable") return
      }
    }
  }
  const leave = () => {
    if (leaving) return
    leaving = true
    void Promise.race([takeBack(), Bun.sleep(LEAVE_WAIT_MS)]).finally(() => { forget(); process.exit(0) })
  }
  const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  for (const signal of SIGNALS) process.on(signal, leave)
  /** Nothing more is started, registered or said by a loop that is leaving: it waits here for its exit. */
  const unlessLeaving = async () => { if (leaving) await new Promise(() => {}) }
  let helper: any
  try {
    for (let lost = 0; ;) {
      try {
        if (lost) await startDaemon().catch(() => {})
        await unlessLeaving()
        helper = await startHelper()
        await unlessLeaving()
        if (!helper) throw new Error("the helper app answered without saying which key it holds")
        break
      } catch (error) {
        await unlessLeaving()
        if (!connectionLost(error)) throw error
        // Asking again is safe for this one request: the helper app knows the loop by its pid,
        // so a start whose answer was lost is the same registration, not a second one.
        if (++lost > REGISTER_RETRIES) throw new Error("the helper app did not come back. If Interceptor is being updated, wait for it to finish, then run interceptor live or press the talk key again")
        say("note: the helper app did not answer; trying again")
        await Bun.sleep(1500)
      }
    }
  } catch (error) { forget(); throw error }

  /** Tell the pill. True when it was told. A helper app that does not say so must not hold up the loop. */
  const state = (name: string, text = "", selected?: string, need?: Need) => Promise.race([bridge({ type: "macos_live", sub: "state", state: name, text: text.slice(0, 300), ...(selected && { selected }), ...(need && { need }) }).then(() => true, () => false), Bun.sleep(2000).then(() => false)])
  let session: Session | undefined
  let first = true
  let turn: Promise<void> | undefined
  let quitting = false
  /** Still on the agent this run was started with. A pick of another one ends that; trying the same one again does not. */
  let onCommandLine = true
  /** The "Interceptor Live is on" lines have been said. */
  let announced = false
  /** Why no agent is running, when the last one did not start. */
  let failed = ""
  /** What the person can do about that with the button beside the reason. */
  let need: Need | undefined
  /** The loop is waiting for an answer of its own to be spoken. */
  let speaking = false
  let attempt = 0
  const setPhase = (phase: Phase, why?: string) => {
    if (phase === "starting") attempt++
    if (!quitting) writeLoop(phase, why, `${found.harness.id} ${attempt}`)
  }

  const open = async () => {
    const starting = found.harness.id
    let over = false
    let late: ReturnType<typeof setTimeout> | undefined
    setPhase("starting")
    say(`Starting ${found.harness.label}…`, { event: "starting", agent: found.harness.id })
    await state("thinking", `Starting ${found.harness.label}…`)
    // The dropdown works while an agent starts: when it is on another agent that can run, this
    // start ends, and the pick is the next event the loop reads. Asking also keeps live open: the
    // helper app stops it when nothing has asked it anything for two minutes, and an agent can
    // take longer than that to start.
    const checkPick = async () => {
      const now = await helperStatus()
      const picked = now?.active && now.selected !== starting ? harnessById(now.selected) : undefined
      if (picked && findHarness(picked, readLiveConfig())) throw new Replaced(picked.id)
    }
    const watchPick = async () => { while (!over) { await Bun.sleep(PICK_CHECK_MS); await checkPick() } }
    const bringUp = async () => {
      const opened = await openSession(found, { ...sessionOptions(found, parsed, onCommandLine), checkSignIn: passing })
      if (over) { opened.close(); return }
      session = opened
      first = true
      if (opened.note) say(`note: ${opened.note}`)
      if (found.harness.kind === "claude" && !parsed.flags.has("--no-warm")) {
        const warm = await Promise.race([
          opened.ask(buildPrompt(WARM_UP, true, found.harness.hint)),
          new Promise<null>(done => { late = setTimeout(() => done(null), WARM_UP_LIMIT_MS) }),
        ])
        if (warm === null) { opened.cancel(); throw new Error(`${found.harness.label} did not answer its first message in ${WARM_UP_LIMIT_MS / 1000} s`) }
        if (warm.signedOut) throw new SignedOut(found.harness.label)
        if (!warm.ok) throw new Error(`${found.harness.label} did not answer: ${(warm.error ?? "no reply").replace(`${found.harness.label} stopped: `, "")}`)
        first = false
      }
    }
    // Checked once more when the agent is up: it can start faster than the first look.
    // Also when it did not come up: then the pick is what counts, not the failure.
    const failedToStart = async (error: unknown) => {
      // Not said of one that gives way: `live start` would take it for the end.
      if (!over && !nextFor(error)) setPhase("failed", errorText(error))
      await checkPick()
      throw error
    }
    try { await Promise.race([bringUp().then(checkPick, failedToStart), watchPick()]) } finally { over = true; clearTimeout(late) }
    failed = ""
    setPhase("ready")
    // The dropdown beside the line shows who it is now. The line says why, in the room it has.
    const [one, two, ...more] = passed.splice(0).map(h => h.label)
    await state("idle", !one ? "" : !two ? `${one} is signed out, so this is ${found.harness.label}.` : `${one} and ${more.length ? `${more.length + 1} more` : two} are signed out.`)
    if (announced) return
    announced = true
    // The --model of this run belongs to the agent it was started with, not to one picked since.
    const model = modelFor(found, onCommandLine ? parsed.values["--model"] : undefined)
    say(`Interceptor Live is on. Hold ${helper.key} and talk to ${found.harness.label}${model ? ` (${model})` : ""}, or press it twice to talk hands-free and once more to send. A quick tap stops the agent. The X on the pill closes it.`,
      { event: "ready", key: helper.key, agent: found.harness.id, model: model ?? null, mode: session!.mode })
    if (helper.fellBack) say("note: macOS uses Control+Option+Space to switch keyboard layouts on this Mac, so the key is ctrl+shift+space. Pass --key to choose another.")
    if (stt.engine === "whisper") say(`note: listening with Whisper (${stt.model.split("/").pop()}).`)
    else if (!helper.onDevice) {
      say("note: speech recognition for this Mac's language is not on-device, so Apple transcribes the audio.")
      // A loop the key opened has no terminal: say it where the person is looking.
      await state("idle", "Apple transcribes what you say: this language is not on-device")
    }
  }

  /** Who takes the place of an agent that did not start, if anyone may. */
  const nextFor = (error: unknown) => passing && error instanceof SignedOut ? nextHarness(found.harness, [...passed, found.harness], readLiveConfig()) : undefined

  /**
   * The first start. With nothing chosen, an agent that says it is signed out gives way to the next one. The pill shows
   * who it is, nothing is saved, and what was said meanwhile is not handed on: it carries the agent it was said to.
   */
  const openFirst = async () => {
    for (;;) {
      try { return await open() } catch (error) {
        const next = nextFor(error)
        if (!next && error instanceof SignedOut && passed.length) throw new SignedOut()
        if (!next) throw error
        closeAllSessions()
        dropSession()
        // A dropdown that still showed the old agent would look like the person's pick of it.
        if (!await state("thinking", `Starting ${next.harness.label}…`, next.harness.id)) throw error
        say(`note: ${found.harness.label} is signed out; starting ${next.harness.label}`, { event: "passed-over", agent: found.harness.id, next: next.harness.id })
        passed.push(found.harness)
        // The flags of this run were for the first agent.
        onCommandLine = false
        found = next
      }
    }
  }

  /** Close the agent and forget it. (`open` assigns `session` from inside a closure, which the type checker cannot follow.) */
  const dropSession = () => { (session as Session | undefined)?.close(); session = undefined }

  /** The agent's session has ended by itself. The loop goes on, and the person picks an agent again. */
  const sessionOver = (why: string, what?: Need) => {
    dropSession()
    failed = why
    need = what
    setPhase("failed", why)
    say(`error: ${why}`, { event: "error", message: why })
  }

  /** With no agent running, the pill says why, whatever else it was told since. Said again when it was not taken. */
  const sayWhy = async () => {
    if (session || !failed) return
    if (!await state("error", pillLine(failed), undefined, need)) await state("error", pillLine(failed), undefined, need)
  }

  /** The agent did not come up: forget it and say why. The loop goes on, so the person can pick again. */
  const startFailed = async (error: unknown) => {
    // First of all what `live start` and `live status` read. The rest can take a moment.
    const replaced = error instanceof Replaced, message = errorText(error)
    if (replaced) setPhase("starting"); else setPhase("failed", message)
    // Also one that is still starting, which `session` does not know about yet.
    closeAllSessions()
    dropSession()
    if (replaced) { wanted = error.by; return }
    say(`error: ${message}`, { event: "error", message })
    failed = message
    need = error instanceof NeedsPerson ? error.need : undefined
    // With no pill there is no dropdown to pick from, and the loop is about to end.
    if (parsed.flags.has("--no-pill")) return
    await sayWhy()
    say("note: still open. Fix that and pick the agent again in the pill's dropdown, or pick another one. Ctrl-C or interceptor live stop closes it.")
  }

  const cleanUp = async () => {
    closeAllSessions()
    await bridge({ type: "macos_live", sub: "stop" }).catch(() => {})
    await bridge({ type: "macos_speak", sub: "stop" }).catch(() => {})
    forget()
  }
  const quit = () => {
    if (quitting) return
    quitting = true
    transcribing?.abort()
    // Stopping the helper makes the poll in flight return, which ends the loop below. If the
    // loop is not polling yet (an agent still starting), nothing would return: leave anyway.
    void cleanUp().finally(() => process.exit(0))
  }
  for (const signal of SIGNALS) process.off(signal, leave)
  // Ctrl-C stops the request in flight, also one still being transcribed, or quits when there is none.
  process.on("SIGINT", () => { if (turn && session) { stopAll(); session.cancel() } else quit() })
  process.on("SIGTERM", quit)
  process.on("SIGHUP", quit)

  // A tap while a request is being prepared or answered. The loop keeps reading events while
  // a request runs, so a tap is seen during transcription and before a reply is spoken too.
  let stops = 0
  let runs = 0
  /** The transcription in flight, so a stop ends it instead of waiting for it. */
  let transcribing: AbortController | undefined
  /** Ends the wait for the helper app's answer about a request. */
  let answered = () => {}
  /** What a request waits for ends when it is stopped or replaced, so that nothing waits for the request. */
  const letGo = () => { transcribing?.abort(); answered() }
  const stopAll = () => { stops++; letGo() }
  const askHelper = () => Promise.race([helperStatus(), new Promise<null>(done => { answered = () => done(null) })])
  /** `at`: when the helper app handed the request over, by its clock. A stop it reports for later than that is for this one. */
  const run = (heard: string, audio?: string, at = Infinity) => {
    const current = session!, label = found.harness.label
    const previous = turn, mine = ++runs, born = stops
    // Stopped by a tap, a change of agent or closing since it was spoken, or replaced by a newer request.
    const halted = () => stops !== born || mine !== runs || quitting
    const running: Promise<void> = (async () => {
      // The request before this one is being stopped. Waiting for that here, and not in the
      // event loop, means a tap that comes meanwhile is read at once.
      // The recording is this request and nothing else: gone once read, or once the request is.
      const discard = () => { if (audio?.includes("/interceptor-live/hold-")) rmSync(audio, { force: true }) }
      if (previous) await previous
      if (mine !== runs) { discard(); return } // a newer request replaced this one while it waited
      if (halted()) { discard(); say("stopped", { event: "stopped" }); await state("idle", "Stopped"); return }
      let text = heard
      if (audio && stt.engine === "whisper") {
        const stop = transcribing = new AbortController()
        const written = await whisperHear(stt, audio, vocab, stop.signal).finally(() => { if (transcribing === stop) transcribing = undefined; discard() })
        if (written.error === "stopped") { /* said below */ }
        else if (written.error) say(`note: Whisper did not run (${written.error}); using the Mac's recognizer for this request`)
        else text = written.text
      }
      // Transcribing takes a while, and so can ending the request before this one. A tap made meanwhile still waits at the
      // helper app when the connection was gone: ask it. Without an answer nobody knows whether this was stopped, and it is not sent.
      let now: any = null
      const asks = !!(audio || previous) && at !== Infinity
      for (const end = Date.now() + ASK_HELPER_MS; asks && !halted() && !(now = await askHelper()) && !halted() && Date.now() < end;) await Bun.sleep(500)
      if (mine !== runs) return
      if (halted() || (asks && !now) || now?.stoppedAt > at) { say("stopped", { event: "stopped" }); await state("idle", "Stopped"); return }
      if (!text) { say("(heard nothing)", { event: "silence" }); await state("idle", "Didn't catch that"); return }
      say(`you: ${text}`, { event: "heard", text })
      const started = performance.now()
      // Asked before anything is awaited: the request then exists for a tap to stop.
      const asked = current.ask(buildPrompt(text, first, found.harness.hint), {
        onStep: step => { say(`  → ${step}`, { event: "step", step }); void state("working", step) },
        stopped: halted,
        said: text,
      })
      void state("thinking", text)
      const result = await asked
      if (!result.unsent) first = false
      const seconds = Number(((performance.now() - started) / 1000).toFixed(1))
      for (const refused of result.refused ?? []) say(`  refused: ${refused}`, { event: "refused", action: refused })
      if (result.over && session === current) {
        sessionOver(result.error ?? `${label} stopped`, result.over.need)
        await sayWhy()
        return
      }
      if (result.cancelled) { say(result.stopNote ? `stopped. ${result.stopNote}` : "stopped", { event: "stopped" }); await state("idle", result.stopNote ?? "Stopped"); return }
      if (!result.ok) {
        say(`error: ${result.error ?? "the agent did not finish"}`, { event: "error", message: result.error })
        await state("error", result.error ?? "The agent did not finish")
        return
      }
      say(`${label}: ${result.text}  (${seconds} s)`, { event: "reply", agent: found.harness.id, text: result.text, seconds })
      const words = speakable(result.text)
      if (speak && words && !halted()) {
        await state("speaking", words)
        // The same for a tap, a pick or the voice switch while the agent answered. Asked last, right before it is spoken.
        now = halted() ? null : await askHelper()
        if (speak && !halted() && now && now.speak !== false && !(now.stoppedAt > at)) {
          speaking = true
          await bridge({ type: "macos_speak", sub: "say", text: words, wait: true, ...(voice ? { voice } : {}) }).catch(() => {})
          speaking = false
        }
      }
      await state("idle", words)
    })().catch(error => {
      say(`error: ${error instanceof Error ? error.message : error}`, { event: "error", message: String(error) })
      void state("error", pillLine(String(error instanceof Error ? error.message : error)))
    }).finally(() => { if (turn === running) turn = undefined })
    turn = running
  }

  try {
    /** Choices whose event went down with the connection, read before the next event. */
    const missed: any[] = []
    // A helper app that did not restart keeps what the person chose while the connection was gone, and says so when asked
    // again. A choice that still waits there as an event is read as one, so it is not made up here as well.
    const readChoices = (now: any) => {
      const waits = (choice: string) => now?.waiting?.includes(choice)
      if (now?.selected && now.selected !== found.harness.id && !waits("harness")) missed.push({ event: "harness", id: now.selected })
      if (typeof now?.speak === "boolean" && now.speak !== speak && !waits("voice")) missed.push({ event: "voice", enabled: now.speak })
    }
    readChoices(helper)
    if (helper.selected && helper.selected !== found.harness.id) wanted = helper.selected
    // Another agent picked before the first one was started: that one is started instead, from its event.
    if (!helper.selected || helper.selected === found.harness.id) try { await openFirst() } catch (error) {
      await startFailed(error)
      if (parsed.flags.has("--no-pill")) return 1
    }
    passing = false
    passed.length = 0

    let failures = 0
    while (!quitting) {
      let event: any
      try {
        event = missed.shift() ?? await bridge({ type: "macos_live", sub: "next", timeoutMs: POLL_MS })
        failures = 0
      }
      catch (error) {
        if (quitting) break
        // The helper app restarted (an update, a crash) or dropped the request: register the
        // key again and carry on. Give up only when it stays down.
        if (++failures > 5) throw error
        say(`note: the helper app did not answer (${error instanceof Error ? error.message.split(".")[0] : error}); reconnecting`)
        // A request that is on its way hears of it by itself.
        const over = session?.helperGone?.()
        if (over && !turn) sessionOver(over)
        await Bun.sleep(1500)
        // One try, and then the poll again: the events that wait there (a stop, the voice switch) are for a request that is
        // on its way, and may not wait for a registration whose answer is lost as well.
        const now = await startAgain().catch(() => null)
        readChoices(now)
        // Registering cleared the pill. With no agent running, the reason belongs there, not an invitation to talk.
        await sayWhy()
        // No agent is up and none failed: what was to start one went down with the connection, so it is started from here.
        if (!session && !failed && !missed.length && !now?.waiting?.includes("harness")) missed.push({ event: "harness", id: wanted || found.harness.id })
        continue
      }
      switch (event.event) {
        case "utterance": {
          // A new request stops the one in flight, also while it is still being transcribed.
          // Not awaited here: see run().
          if (turn && session) { letGo(); session.cancel() }
          const text: string = event.text ?? ""
          const audio: string | undefined = stt.engine === "whisper" && typeof event.audio === "string" ? event.audio : undefined
          // Said to one agent, it is not handed to another: the dropdown changed before it arrived.
          if (typeof event.agent === "string" && event.agent !== found.harness.id) {
            // Or the dropdown is on an agent whose pick was lost with the connection: then the pick is made up for. The
            // request is not kept for it: a stop said meanwhile could not reach it here.
            stopAll()
            const now = await helperStatus()
            const lostPick = now?.active && now.selected === event.agent ? harnessById(event.agent) : undefined
            if (lostPick) missed.push({ event: "harness", id: lostPick.id })
            const label = (lostPick ?? found.harness).label
            if (audio?.includes("/interceptor-live/hold-")) rmSync(audio, { force: true })
            say(`note: a request spoken before the switch to ${label} was not sent`)
            await state("idle", "Say that again for " + label)
            break
          }
          if (!session) {
            if (audio?.includes("/interceptor-live/hold-")) rmSync(audio, { force: true })
            say(`error: ${found.harness.label} is not running; pick an agent in the dropdown`, { event: "error", message: "no agent is running" })
            await (failed ? sayWhy() : state("error", `${found.harness.label} is not running. Pick an agent.`))
          } else if (!text && !audio) { say("(heard nothing)", { event: "silence" }); await state("idle", "Didn't catch that") }
          else run(text, audio, event.at)
          break
        }
        case "tap":
          stopAll()
          if (turn && session) session.cancel()
          void bridge({ type: "macos_speak", sub: "stop" }).catch(() => {})
          // A tap leaves the pill inviting to talk. With no agent running, the reason belongs there.
          await sayWhy()
          break
        case "silence": say("(heard nothing)", { event: "silence" }); await sayWhy(); break
        case "voice":
          speak = event.enabled !== false
          saveLiveConfig(live => { if (speak) delete live.speak; else live.speak = false })
          say(`voice replies: ${speak ? "on" : "off"}`, { event: "voice", enabled: speak })
          if (!speak) void bridge({ type: "macos_speak", sub: "stop" }).catch(() => {})
          break
        case "error": say(`error: ${event.message}`, { event: "error", message: event.message }); break
        // What the button on the pill was for is done. With an agent running by now there is nothing to try again.
        case "button": if (session || !failed || !need) break
        case "harness": {
          if (event.event === "button") event = { event: "harness", id: found.harness.id }
          wanted = ""
          // The agent already running, chosen again: nothing to do. One that did not start is tried again. And one the
          // person came back to from another, whose pick was lost: what was said before that is not wanted any more.
          if (event.id === found.harness.id && session) {
            if (tookItself) saveLiveConfig(live => { live.harness = found.harness.id })
            tookItself = false
            if (event.changed) { stopAll(); if (speaking) void bridge({ type: "macos_speak", sub: "stop" }).catch(() => {}); if (turn) session.cancel() }
            break
          }
          const next = harnessById(event.id)
          const located = next && findHarness(next, readLiveConfig())
          if (!located) {
            // Nothing changes: put the dropdown back on the agent that is still the one in use.
            const why = next ? notFound(next, readLiveConfig()) : `${event.id} is not installed`
            say(`error: ${why}`)
            await bridge({ type: "macos_live", sub: "state", state: "error", text: why.slice(0, 300), selected: found.harness.id }).catch(() => {})
            if (!session) setPhase("failed", why)
            break
          }
          // The dropdown shows the new agent already, and ending the old one's request can take seconds.
          setPhase("starting")
          // Whatever was on its way to the old agent stops here.
          stopAll()
          // The turn can be waiting for its answer to be spoken to the end. Speech that is not this loop's is left alone.
          if (speaking) void bridge({ type: "macos_speak", sub: "stop" }).catch(() => {})
          if (turn && session) { session.cancel(); await turn }
          // The old agent is closed and forgotten before the new one starts. If the new one
          // does not come up there is no agent, and a request says so.
          dropSession()
          // The same agent tried again keeps the flags it was started with.
          if (located.harness.id !== found.harness.id) onCommandLine = false
          found = located
          say(`agent: ${found.harness.label}`, { event: "agent", agent: found.harness.id })
          try {
            await open()
            // Choosing another agent in the dropdown is remembered. Trying the one of this run
            // again is not a choice: with --harness it is for this run only.
            if (!onCommandLine) saveLiveConfig(live => { live.harness = found.harness.id })
          } catch (error) { await startFailed(error) }
          break
        }
        case "quit": case "stopped": quitting = true; break
      }
    }
    return 0
  } finally {
    await cleanUp()
  }
}

export async function runLiveCommand(filtered: string[], ctx: { jsonMode: boolean }, unavailable: (sub: string) => string | null = liveUnavailable): Promise<number> {
  try {
    const parsed = parseLiveArgs(filtered)
    const failure = unavailable(parsed.sub)
    if (failure) { console.error("error: " + failure); return 1 }
    switch (parsed.sub) {
      case "harnesses": return printHarnesses(ctx.jsonMode)
      case "use": return await useHarness(parsed, ctx.jsonMode)
      case "status": return await status(ctx.jsonMode)
      case "stop": return await stop(ctx.jsonMode)
      case "ask": return await ask(parsed, ctx.jsonMode)
      case "say": return await sayText(parsed, ctx.jsonMode)
      case "start": return await startDetached(filtered, ctx.jsonMode)
      // Opens Interceptor Live if it is off, closes it if it is on.
      case "toggle": return runningPid() !== null ? await stop(ctx.jsonMode) : await startDetached(filtered, ctx.jsonMode)
      default: return await runLoop(parsed, ctx.jsonMode)
    }
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : error}`)
    return 1
  }
}
