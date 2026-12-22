/**
 * cli/commands/live.ts — `interceptor live`: hold the talk key, say what you want, and
 * your own agent does it through Interceptor and answers out loud.
 *
 * The helper app owns the talk key, the microphone, the voice and the status pill. This
 * process owns the conversation with the agent and joins the two with one long-poll:
 * `next` returns one finished sentence, a tap, or a dropdown pick.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { sendCommand, type Action } from "../transport"
import { bridgePreflightFailure } from "./macos"
import {
  HARNESSES, buildPrompt, chooseHarness, findHarness, harnessById, installedHarnesses, liveHome, modelFor,
  isExecutableFile, notInstalled, readLiveConfig, saveLiveConfig, speakable, splitArgs, type Found, type HarnessKind, type LiveConfig,
} from "../live/harnesses"
import { closeAllSessions, openSession, type Session } from "../live/sessions"
import { resolveStt, whisperHear } from "../live/stt"

const SUBS = new Set(["run", "start", "stop", "toggle", "status", "harnesses", "use", "ask", "say"])
const VALUE_FLAGS = new Set(["--harness", "--model", "--args", "--key", "--voice", "--cwd", "--vocab", "--device", "--audio", "--path", "--rate", "--stt", "--stt-model"])
const BOOLEAN_FLAGS = new Set(["--no-speak", "--no-pill", "--no-warm", "--speak", "--wait", "--all", "--open-key", "--no-open-key"])

const PID_FILE = join(tmpdir(), "interceptor-live.pid")
const LOG_FILE = join(tmpdir(), "interceptor-live.log")
const POLL_MS = 20_000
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

class BridgeError extends Error {
  constructor(message: string, readonly code?: string) { super(message) }
}

async function bridge(action: Action): Promise<any> {
  const { result } = await sendCommand(action)
  if (!result?.success) throw new BridgeError(result?.error ?? "the helper app did not answer", result?.code)
  return result.data
}

function preflight(): string | null {
  const failure = bridgePreflightFailure()
  return failure ? failure.replaceAll("'interceptor macos *'", "'interceptor live'") : null
}

/** When a process started, as `ps` prints it. It tells the loop from a later process that was given its pid. */
function startedAt(pid: number): string {
  // One spelling of the date whatever the person's language settings are.
  return Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", PATH: "/bin:/usr/bin" } }).stdout.toString().trim()
}

/** The live loop's pid, when the process the pid file names is still that loop. */
function runningPid(): number | null {
  try {
    const [first, ...rest] = readFileSync(PID_FILE, "utf-8").trim().split("\n")
    const pid = Number(first)
    if (!Number.isInteger(pid) || pid <= 0) return null
    const started = startedAt(pid)
    return started !== "" && started === rest.join("\n").trim() ? pid : null
  } catch { return null }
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
  return { cwd, model: onCommandLine ? parsed.values["--model"] : undefined, extraArgs: splitArgs(args), debug }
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
  if (parsed.words.length > 1) throw new Error("live use takes one harness id")
  for (const flag of RUN_ONLY) {
    if (!parsed.flags.has(flag) && parsed.values[flag] === undefined) continue
    throw new Error(flag === "--harness" ? "name the agent itself: interceptor live use <id>" : `${flag} applies to one run and is not a saved setting; pass it to interceptor live`)
  }
  if (parsed.flags.has("--speak") && parsed.flags.has("--no-speak")) throw new Error("pass --speak or --no-speak, not both")
  if (id) {
    const harness = harnessById(id)
    if (!harness) throw new Error(`no harness named ${id}; choose one of: ${HARNESSES.map(h => h.id).join(", ")}`)
    const path = parsed.values["--path"]
    if (path && !existsSync(path)) throw new Error(`${path} does not exist`)
    if (path && !isExecutableFile(path)) throw new Error(`${path} is not an executable file`)
    const probe = readLiveConfig()
    if (path) (probe.harnesses ??= {})[id] = { ...probe.harnesses?.[id], path }
    // An empty value clears a saved path, also one that no longer exists.
    else if (path === "" && probe.harnesses?.[id]) delete probe.harnesses[id].path
    if (!findHarness(harness, probe)) throw new Error(probe.harnesses?.[id]?.path ? notInstalled(harness, probe) : `${notInstalled(harness, probe)}; pass --path <binary> if it lives elsewhere`)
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
      config.harness = id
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
  if (jsonMode) { console.log(JSON.stringify(live)); return 0 }
  const found = (() => { try { return chooseHarness(undefined, live) } catch { return null } })()
  console.log(`agent: ${found ? `${found.harness.label} (${found.harness.id})` : "none installed"}`)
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

async function status(jsonMode: boolean): Promise<number> {
  const pid = runningPid()
  let helper: any = null
  if (!preflight()) { try { helper = await bridge({ type: "macos_live", sub: "status" }) } catch {} }
  const live = readLiveConfig()
  const agent = (() => { try { return chooseHarness(undefined, live).harness.id } catch { return null } })()
  // The helper app knows which key it is holding. If it cannot be asked, go by the settings.
  const opens: string | null = helper ? helper.openKey || null : live.openKey === false ? null : live.key ?? DEFAULT_KEY
  if (jsonMode) { console.log(JSON.stringify({ running: pid !== null, pid, key: helper?.key || null, active: helper?.active ?? false, agent, openKey: opens, speak: live.speak !== false, log: LOG_FILE })); return 0 }
  if (pid === null && !helper?.active) { console.log(`live: off${opens ? ` (${opens} opens it)` : ""}`); return 0 }
  console.log(`live: on${pid ? ` (pid ${pid})` : ""}, key ${helper?.key || live.key || DEFAULT_KEY}, agent ${helper?.selected || agent || "none"}`)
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
  const found = chooseHarness(parsed.values["--harness"], live)
  const session = await openSession(found, sessionOptions(found, parsed, true))
  try {
    if (session.note) console.error(`note: ${session.note}`)
    const started = performance.now()
    const result = await session.ask(buildPrompt(text, true, found.harness.hint), { onStep: step => console.error(`  → ${step}`) })
    const seconds = Number(((performance.now() - started) / 1000).toFixed(1))
    for (const refused of result.refused ?? []) console.error(`  refused: ${refused}`)
    if (jsonMode) console.log(JSON.stringify({ agent: found.harness.id, model: modelFor(found, parsed.values["--model"]) ?? null, mode: session.mode, heard: audio ? text : undefined, reply: result.text, ok: result.ok, error: result.error, refused: result.refused ?? [], seconds }))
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
  chooseHarness(parseLiveArgs(filtered).values["--harness"], readLiveConfig())
  const self = process.argv[1]?.endsWith(".ts") ? [process.execPath, process.argv[1]] : [process.execPath]
  // One run per log: it holds what was said and answered, and must not grow without end.
  writeFileSync(LOG_FILE, "")
  const out = openSync(LOG_FILE, "a")
  const child = spawn(self[0], [...self.slice(1), "live", "run", ...filtered.slice(2)], { detached: true, stdio: ["ignore", out, out] })
  child.unref()
  for (let i = 0; i < 300; i++) {
    await Bun.sleep(100)
    if (child.exitCode !== null) break
    if (runningPid() === child.pid) {
      try {
        const helper = await bridge({ type: "macos_live", sub: "status" })
        if (helper.active) {
          console.log(jsonMode ? JSON.stringify({ started: true, pid: child.pid, key: helper.key, log: LOG_FILE }) : `live: on (pid ${child.pid}). Hold ${helper.key} and talk, or press it twice. Log: ${LOG_FILE}`)
          return 0
        }
      } catch {}
    }
  }
  // Not up in 30 s: end it, so it cannot come up later when nobody expects it.
  if (child.exitCode === null && child.pid) {
    try { process.kill(child.pid, "SIGTERM") } catch {}
    for (let i = 0; i < 30 && child.exitCode === null; i++) await Bun.sleep(100)
    if (child.exitCode === null) { try { process.kill(child.pid, "SIGKILL") } catch {} }
  }
  const tail = (() => { try { return readFileSync(LOG_FILE, "utf-8").trim().split("\n").slice(-4).join("\n") } catch { return "" } })()
  console.error(`error: live did not start${tail ? ":\n" + tail : ""}`)
  return 1
}

// ── the loop ──────────────────────────────────────────────────────────────────

async function runLoop(parsed: Parsed, jsonMode: boolean): Promise<number> {
  const failure = preflight()
  if (failure) { console.error("error: " + failure); return 1 }
  const already = runningPid()
  if (already !== null && already !== process.pid) { console.error(`error: live is already running (pid ${already}); run interceptor live stop first`); return 1 }

  const say = (line: string, event?: Record<string, unknown>) => console.log(jsonMode ? JSON.stringify(event ?? { note: line }) : line)
  const config = readLiveConfig()
  let found = chooseHarness(parsed.values["--harness"], config)
  const voice = parsed.values["--voice"] ?? config.voice
  // Off for this run with --no-speak, off as a setting with `live use --no-speak`, and the
  // pill's "Respond With Voice" item changes it while live runs.
  let speak = !parsed.flags.has("--no-speak") && config.speak !== false
  const vocab = (parsed.values["--vocab"]?.split(",").map(w => w.trim()).filter(Boolean)) ?? config.vocab ?? []
  const key = parsed.values["--key"] ?? config.key
  const stt = resolveStt(parsed.values["--stt"], parsed.values["--stt-model"], config)

  const startHelper = () => bridge({
    type: "macos_live", sub: "start", ...(key ? { key } : {}),
    harnesses: installedHarnesses(readLiveConfig()).map(f => ({ id: f.harness.id, label: f.harness.label })),
    selected: found.harness.id, vocab, pill: !parsed.flags.has("--no-pill"), keepAudio: stt.engine === "whisper", speak,
    // So the pill's close button can end this loop the way `live stop` does.
    pid: process.pid,
    ...(parsed.values["--device"] ? { device: parsed.values["--device"] } : {}),
  })
  // The helper app decides who the loop is: it takes one at a time and refuses a second
  // while the first is alive. Only the loop it accepted writes the pid file.
  const helper = await startHelper()
  writeFileSync(PID_FILE, `${process.pid}\n${startedAt(process.pid)}`)

  const state = (name: string, text = "") => bridge({ type: "macos_live", sub: "state", state: name, text: text.slice(0, 300) }).catch(() => {})
  let session: Session | undefined
  let first = true
  let turn: Promise<void> | undefined
  let quitting = false
  let onCommandLine = true

  const open = async () => {
    say(`Starting ${found.harness.label}…`, { event: "starting", agent: found.harness.id })
    await state("thinking", `Starting ${found.harness.label}…`)
    // The helper app stops live when nothing has asked it anything for two minutes, and an
    // agent can take longer than that to start.
    const stillHere = setInterval(() => { void bridge({ type: "macos_live", sub: "status" }).catch(() => {}) }, 30_000)
    try {
      const opened = await openSession(found, sessionOptions(found, parsed, onCommandLine))
      session = opened
      first = true
      if (opened.note) say(`note: ${opened.note}`)
      if (found.harness.kind === "claude" && !parsed.flags.has("--no-warm")) {
        let late: ReturnType<typeof setTimeout> | undefined
        const warm = await Promise.race([
          opened.ask(buildPrompt(WARM_UP, true, found.harness.hint)),
          new Promise<null>(done => { late = setTimeout(() => done(null), WARM_UP_LIMIT_MS) }),
        ])
        clearTimeout(late)
        if (warm === null) { opened.cancel(); throw new Error(`${found.harness.label} did not answer its first message in ${WARM_UP_LIMIT_MS / 1000} s`) }
        if (!warm.ok) throw new Error(`${found.harness.label} did not answer: ${warm.error ?? "no reply"}`)
        first = false
      }
    } finally { clearInterval(stillHere) }
    await state("idle")
  }

  /** Close the agent and forget it. (`open` assigns `session` from inside a closure, which the type checker cannot follow.) */
  const dropSession = () => { (session as Session | undefined)?.close(); session = undefined }

  const cleanUp = async () => {
    closeAllSessions()
    await bridge({ type: "macos_live", sub: "stop" }).catch(() => {})
    await bridge({ type: "macos_speak", sub: "stop" }).catch(() => {})
    if (runningPid() === process.pid) rmSync(PID_FILE, { force: true })
  }
  const quit = () => {
    if (quitting) return
    quitting = true
    transcribing?.abort()
    // Stopping the helper makes the poll in flight return, which ends the loop below. If the
    // loop is not polling yet (an agent still starting), nothing would return: leave anyway.
    void cleanUp().finally(() => process.exit(0))
  }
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
  const stopAll = () => { stops++; transcribing?.abort() }
  const run = (heard: string, audio?: string) => {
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
      if (mine !== runs) return
      if (halted()) { say("stopped", { event: "stopped" }); await state("idle", "Stopped"); return }
      if (!text) { say("(heard nothing)", { event: "silence" }); await state("idle", "Didn't catch that"); return }
      say(`you: ${text}`, { event: "heard", text })
      const started = performance.now()
      // Asked before anything is awaited: the request then exists for a tap to stop.
      const asked = current.ask(buildPrompt(text, first, found.harness.hint), {
        onStep: step => { say(`  → ${step}`, { event: "step", step }); void state("working", step) },
        stopped: halted,
      })
      void state("thinking", text)
      const result = await asked
      first = false
      const seconds = Number(((performance.now() - started) / 1000).toFixed(1))
      for (const refused of result.refused ?? []) say(`  refused: ${refused}`, { event: "refused", action: refused })
      if (result.cancelled) { say("stopped", { event: "stopped" }); await state("idle", "Stopped"); return }
      if (!result.ok) {
        say(`error: ${result.error ?? "the agent did not finish"}`, { event: "error", message: result.error })
        await state("error", result.error ?? "The agent did not finish")
        return
      }
      say(`${label}: ${result.text}  (${seconds} s)`, { event: "reply", agent: found.harness.id, text: result.text, seconds })
      const words = speakable(result.text)
      if (speak && words && !halted()) {
        await state("speaking", words)
        if (!halted()) await bridge({ type: "macos_speak", sub: "say", text: words, wait: true, ...(voice ? { voice } : {}) }).catch(() => {})
      }
      await state("idle", words)
    })().catch(error => {
      say(`error: ${error instanceof Error ? error.message : error}`, { event: "error", message: String(error) })
      void state("error", String(error instanceof Error ? error.message : error))
    }).finally(() => { if (turn === running) turn = undefined })
    turn = running
  }

  try {
    try { await open() } catch (error) {
      // Started from the shortcut or `live start`, nobody is reading a terminal: leave the
      // reason on the pill long enough to read before the loop goes away.
      const message = error instanceof Error ? error.message : String(error)
      say(`error: ${message}`, { event: "error", message })
      await state("error", message)
      if (!process.stdout.isTTY) await Bun.sleep(6000)
      return 1
    }
    say(`Interceptor Live is on. Hold ${helper.key} and talk to ${found.harness.label}${modelFor(found, parsed.values["--model"]) ? ` (${modelFor(found, parsed.values["--model"])})` : ""}, or press it twice to talk hands-free and once more to send. A quick tap stops the agent. The X on the pill closes it.`,
      { event: "ready", key: helper.key, agent: found.harness.id, model: modelFor(found, parsed.values["--model"]) ?? null, mode: session!.mode })
    if (helper.fellBack) say("note: macOS uses Control+Option+Space to switch keyboard layouts on this Mac, so the key is ctrl+shift+space. Pass --key to choose another.")
    if (stt.engine === "whisper") say(`note: listening with Whisper (${stt.model.split("/").pop()}).`)
    else if (!helper.onDevice) {
      say("note: speech recognition for this Mac's language is not on-device, so Apple transcribes the audio.")
      // A loop the key opened has no terminal: say it where the person is looking.
      await state("idle", "Apple transcribes what you say: this language is not on-device")
    }

    let failures = 0
    while (!quitting) {
      let event: any
      try { event = await bridge({ type: "macos_live", sub: "next", timeoutMs: POLL_MS }); failures = 0 }
      catch (error) {
        if (quitting) break
        // The helper app restarted (an update, a crash) or dropped the request: register the
        // key again and carry on. Give up only when it stays down.
        if (++failures > 5) throw error
        say(`note: the helper app did not answer (${error instanceof Error ? error.message.split(".")[0] : error}); reconnecting`)
        await Bun.sleep(1500)
        try { await startHelper() } catch {}
        continue
      }
      switch (event.event) {
        case "utterance": {
          // A new request stops the one in flight, also while it is still being transcribed.
          // Not awaited here: see run().
          if (turn && session) { transcribing?.abort(); session.cancel() }
          const text: string = event.text ?? ""
          const audio: string | undefined = stt.engine === "whisper" && typeof event.audio === "string" ? event.audio : undefined
          // Said to one agent, it is not handed to another: the dropdown changed before it arrived.
          if (typeof event.agent === "string" && event.agent !== found.harness.id) {
            if (audio?.includes("/interceptor-live/hold-")) rmSync(audio, { force: true })
            say(`note: a request spoken before the switch to ${found.harness.label} was not sent`)
            await state("idle", "Say that again for " + found.harness.label)
            break
          }
          if (!text && !audio) { say("(heard nothing)", { event: "silence" }); await state("idle", "Didn't catch that") }
          else if (!session) {
            if (audio?.includes("/interceptor-live/hold-")) rmSync(audio, { force: true })
            say(`error: ${found.harness.label} is not running; pick an agent in the dropdown`, { event: "error", message: "no agent is running" })
            await state("error", `${found.harness.label} is not running. Pick an agent.`)
          } else run(text, audio)
          break
        }
        case "tap":
          stopAll()
          if (turn && session) session.cancel()
          void bridge({ type: "macos_speak", sub: "stop" }).catch(() => {})
          break
        case "silence": say("(heard nothing)", { event: "silence" }); break
        case "voice":
          speak = event.enabled !== false
          saveLiveConfig(live => { if (speak) delete live.speak; else live.speak = false })
          say(`voice replies: ${speak ? "on" : "off"}`, { event: "voice", enabled: speak })
          if (!speak) void bridge({ type: "macos_speak", sub: "stop" }).catch(() => {})
          break
        case "error": say(`error: ${event.message}`, { event: "error", message: event.message }); break
        case "harness": {
          const next = harnessById(event.id)
          const located = next && findHarness(next, readLiveConfig())
          if (!located) {
            // Nothing changes: put the dropdown back on the agent that is still the one in use.
            say(`error: ${event.id} is not installed`)
            await bridge({ type: "macos_live", sub: "state", state: "error", text: `${next?.label ?? event.id} is not installed`, selected: found.harness.id }).catch(() => {})
            break
          }
          // Whatever was on its way to the old agent stops here.
          stopAll()
          if (turn && session) { session.cancel(); await turn }
          // The old agent is closed and forgotten before the new one starts. If the new one
          // does not come up there is no agent, and a request says so.
          dropSession()
          found = located
          onCommandLine = false
          say(`agent: ${found.harness.label}`, { event: "agent", agent: found.harness.id })
          try {
            await open()
            saveLiveConfig(live => { live.harness = found.harness.id })
          } catch (error) {
            dropSession()
            say(`error: ${error instanceof Error ? error.message : error}`)
            await state("error", `${found.harness.label} did not start. Pick another agent.`)
          }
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
