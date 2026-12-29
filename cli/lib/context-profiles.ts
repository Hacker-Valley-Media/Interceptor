/**
 * cli/lib/context-profiles.ts — `interceptor contexts open [<id>]`: find the
 * browser profile that holds a context and open it.
 *
 * A context lives as long as its profile is open. When a profile's last window
 * closes, Chrome unloads the profile and the extension stops, so the context
 * drops from the daemon until the profile is opened again.
 *
 * Which profile holds which context is on disk. The extension keeps its id in
 * chrome.storage.local under "contextId" (extension/src/background/transport.ts),
 * which Chromium stores as a LevelDB in
 *   <user data>/<profile dir>/Local Extension Settings/<extension id>/
 * with the value JSON-encoded. Names come from "Local State" profile.info_cache.
 * The reader below handles both places a LevelDB keeps a key: the write-ahead
 * log (*.log) and the sorted tables a flush writes (*.ldb, *.sst; blocks may be
 * snappy-compressed). The newest value is the one with the highest sequence
 * number; a deletion there means no id. Checked against databases written by
 * Chrome for Testing 156 (a table plus a log, a renamed id).
 */

import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readLockFile } from "../../daemon/lifecycle"
import { LEGACY_DEVELOPMENT_EXTENSION_ID, STORE_EXTENSION_ID } from "../../shared/extension-identity"
import { LOCK_PATH } from "../../shared/platform"
import { CONTEXTS_OPEN_FLAGS } from "../normalize"
import { REPAIR_BROWSERS, instancePid, runViaBridge, takeLock, userDataDir, winExe, type RepairBrowser } from "./extension-repair"

// ── LevelDB (read-only) ────────────────────────────────────────────────────

function varint(buf: Uint8Array, at: number): [number, number] {
  let value = 0
  let shift = 0
  for (let p = at; p < buf.length && shift < 64; p++) {
    const b = buf[p]
    value += (b & 0x7f) * 2 ** shift
    if (b < 0x80) return [value, p + 1]
    shift += 7
  }
  throw new Error("truncated varint")
}

const u32 = (buf: Uint8Array, at: number) => (buf[at] | (buf[at + 1] << 8) | (buf[at + 2] << 16)) + buf[at + 3] * 2 ** 24
/** Sequence numbers are 56 bits; a double holds them exactly below 2^53. */
const u64 = (buf: Uint8Array, at: number) => u32(buf, at) + u32(buf, at + 4) * 2 ** 32

/** Snappy block format (the raw format, not the framing one). */
export function snappyUncompress(src: Uint8Array): Uint8Array {
  const [length, start] = varint(src, 0)
  const out = new Uint8Array(length)
  let o = 0
  let p = start
  while (p < src.length) {
    const tag = src[p++]
    if ((tag & 3) === 0) {
      let n = tag >>> 2
      if (n >= 60) {
        const bytes = n - 59
        n = 0
        for (let i = 0; i < bytes; i++) n += src[p + i] * 2 ** (8 * i)
        p += bytes
      }
      n += 1
      if (p + n > src.length || o + n > length) throw new Error("snappy: literal out of range")
      out.set(src.subarray(p, p + n), o)
      o += n
      p += n
      continue
    }
    let n: number
    let offset: number
    if ((tag & 3) === 1) {
      n = ((tag >>> 2) & 7) + 4
      offset = ((tag >>> 5) << 8) | src[p++]
    } else if ((tag & 3) === 2) {
      n = (tag >>> 2) + 1
      offset = src[p] | (src[p + 1] << 8)
      p += 2
    } else {
      n = (tag >>> 2) + 1
      offset = u32(src, p)
      p += 4
    }
    if (offset === 0 || offset > o || o + n > length) throw new Error("snappy: copy out of range")
    for (let i = 0; i < n; i++, o++) out[o] = out[o - offset]
  }
  if (o !== length) throw new Error("snappy: short output")
  return out
}

type Entry = { key: string; seq: number; value: Uint8Array | null }

const LOG_BLOCK = 32768
const latin1 = new TextDecoder("latin1")

/** Write batches from a LevelDB log: 32 KiB blocks of fragmented records. */
export function logEntries(buf: Uint8Array): Entry[] {
  const out: Entry[] = []
  let record: Uint8Array[] = []
  let p = 0
  while (p + 7 <= buf.length) {
    const left = LOG_BLOCK - (p % LOG_BLOCK)
    if (left < 7) { p += left; continue } // a block's tail too short for a header is padding
    const length = buf[p + 4] | (buf[p + 5] << 8)
    const type = buf[p + 6]
    if (type === 0 || type > 4 || p + 7 + length > buf.length) { p += left; continue } // zero fill or a torn write
    const fragment = buf.subarray(p + 7, p + 7 + length)
    p += 7 + length
    if (type === 1) record = [fragment] // FULL
    else if (type === 2) { record = [fragment]; continue } // FIRST
    else if (type === 3) { record.push(fragment); continue } // MIDDLE
    else record.push(fragment) // LAST
    const parts = record
    record = []
    const batch = parts.length === 1 ? parts[0] : Buffer.concat(parts)
    if (batch.length < 12) continue
    const seq = u64(batch, 0)
    const count = u32(batch, 8)
    let q = 12
    try {
      for (let i = 0; i < count; i++) {
        const tag = batch[q++]
        let keyLength: number
        ;[keyLength, q] = varint(batch, q)
        const key = latin1.decode(batch.subarray(q, q + keyLength))
        q += keyLength
        let value: Uint8Array | null = null
        if (tag === 1) {
          let valueLength: number
          ;[valueLength, q] = varint(batch, q)
          value = batch.subarray(q, q + valueLength)
          q += valueLength
        } else if (tag !== 0) break
        out.push({ key, seq: seq + i, value })
      }
    } catch {} // a torn batch keeps what it parsed
  }
  return out
}

function tableBlock(buf: Uint8Array, offset: number, size: number): Uint8Array {
  const data = buf.subarray(offset, offset + size)
  const compression = buf[offset + size]
  if (compression === 0) return data
  if (compression === 1) return snappyUncompress(data)
  throw new Error(`table block compression ${compression} is not supported`)
}

function blockEntries(block: Uint8Array): Array<[Uint8Array, Uint8Array]> {
  const restarts = u32(block, block.length - 4)
  const end = block.length - 4 - 4 * restarts
  const out: Array<[Uint8Array, Uint8Array]> = []
  let key = new Uint8Array(0)
  let p = 0
  while (p < end) {
    let shared: number, unshared: number, valueLength: number
    ;[shared, p] = varint(block, p)
    ;[unshared, p] = varint(block, p)
    ;[valueLength, p] = varint(block, p)
    const next = new Uint8Array(shared + unshared)
    next.set(key.subarray(0, shared))
    next.set(block.subarray(p, p + unshared), shared)
    key = next
    p += unshared
    out.push([key, block.subarray(p, p + valueLength)])
    p += valueLength
  }
  return out
}

const TABLE_MAGIC = [0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]

/** Every entry of a LevelDB table: the index block names the data blocks. */
export function tableEntries(buf: Uint8Array): Entry[] {
  const footer = buf.length - 48
  if (footer < 0 || TABLE_MAGIC.some((b, i) => buf[buf.length - 8 + i] !== b)) throw new Error("not a LevelDB table")
  let p = footer
  ;[, p] = varint(buf, p) // metaindex offset
  ;[, p] = varint(buf, p) // metaindex size
  let indexOffset: number, indexSize: number
  ;[indexOffset, p] = varint(buf, p)
  ;[indexSize] = varint(buf, p)
  const out: Entry[] = []
  for (const [, handle] of blockEntries(tableBlock(buf, indexOffset, indexSize))) {
    const [offset, q] = varint(handle, 0)
    const [size] = varint(handle, q)
    for (const [internalKey, value] of blockEntries(tableBlock(buf, offset, size))) {
      if (internalKey.length < 8) continue
      const trailer = u64(internalKey, internalKey.length - 8)
      const type = trailer % 256
      out.push({
        key: latin1.decode(internalKey.subarray(0, internalKey.length - 8)),
        seq: Math.floor(trailer / 256),
        value: type === 1 ? value : null,
      })
    }
  }
  return out
}

/**
 * The newest value of `key` in the LevelDB at `dir`, as text; null when the key
 * is absent or deleted. Files that cannot be read or parsed are skipped: a
 * table being written while the browser runs must not hide the log.
 * Throws only when the folder itself is refused (macOS privacy), so the caller
 * can say so.
 */
export function readLevelDbValue(dir: string, key: string): string | null {
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === "EPERM" || code === "EACCES") throw err
    return null
  }
  let best: Entry | null = null
  for (const name of files) {
    const isLog = name.endsWith(".log") && name !== "LOG"
    if (!isLog && !name.endsWith(".ldb") && !name.endsWith(".sst")) continue
    let entries: Entry[]
    try {
      const buf = new Uint8Array(readFileSync(join(dir, name)))
      entries = isLog ? logEntries(buf) : tableEntries(buf)
    } catch {
      continue
    }
    for (const e of entries) if (e.key === key && (!best || e.seq > best.seq)) best = e
  }
  return best?.value ? new TextDecoder().decode(best.value) : null
}

// ── profiles ───────────────────────────────────────────────────────────────

export type ContextProfile = {
  browser: RepairBrowser
  userData: string
  profileDir: string
  profileName: string
  extensionId: string
  contextId: string
}

const EXTENSION_IDS = [STORE_EXTENSION_ID, LEGACY_DEVELOPMENT_EXTENSION_ID]

/**
 * Every Chromium profile on this computer whose Interceptor storage holds a
 * context id. Browsers whose data folder is refused go in `blocked`.
 */
export function findContextProfiles(only?: string, blocked: RepairBrowser[] = []): ContextProfile[] {
  const out: ContextProfile[] = []
  for (const browser of REPAIR_BROWSERS) {
    if (only && browser.key !== only) continue
    const userData = userDataDir(browser)
    if (!userData) continue
    let cache: Record<string, { name?: string }> = {}
    try {
      cache = JSON.parse(readFileSync(join(userData, "Local State"), "utf8"))?.profile?.info_cache ?? {}
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === "EPERM" || code === "EACCES") blocked.push(browser)
      continue
    }
    for (const profileDir of Object.keys(cache)) {
      for (const extensionId of EXTENSION_IDS) {
        // One unreadable profile must not hide the browser's other profiles.
        let raw: string | null
        try {
          raw = readLevelDbValue(join(userData, profileDir, "Local Extension Settings", extensionId), "contextId")
        } catch {
          if (!blocked.includes(browser)) blocked.push(browser)
          continue
        }
        let contextId: unknown
        try { contextId = raw === null ? null : JSON.parse(raw) } catch { continue }
        if (typeof contextId !== "string" || contextId.length === 0) continue
        out.push({ browser, userData, profileDir, profileName: cache[profileDir]?.name || profileDir, extensionId, contextId })
      }
    }
  }
  return out
}

/** Pick the profile for `contextId`: one match, or an error that names the choices. */
export function pickContextProfile(contextId: string, profiles: ContextProfile[], blocked: RepairBrowser[] = [], everyProfile: ContextProfile[] = profiles): { profile: ContextProfile } | { error: string } {
  const matches = profiles.filter((p) => p.contextId === contextId)
  const where = (p: ContextProfile) => `${p.browser.label} profile "${p.profileName}" (${p.browser.key}, ${p.profileDir})`
  const why = process.platform === "darwin" ? "macOS privacy: give this terminal Full Disk Access" : "permission denied"
  const unread = blocked.length ? `; could not read ${blocked.map((b) => b.label).join(", ")} (${why})` : ""
  // One profile can hold both the store copy and the old development copy with the same id.
  const distinct = [...new Map(matches.map((p) => [`${p.browser.key}\0${p.profileDir}`, p])).values()]
  if (distinct.length === 1) return { profile: distinct[0] }
  if (distinct.length > 1) {
    return { error: `context '${contextId}' is in more than one profile: ${distinct.map(where).join("; ")}. Pass --browser <key> or --profile <dir> to pick one.` }
  }
  const known = [...new Map(everyProfile.map((p) => [`${p.contextId}\0${p.browser.key}\0${p.profileDir}`, p])).values()]
  const list = known.length ? ` Contexts found: ${known.map((p) => `${p.contextId} = ${where(p)}`).join("; ")}.` : " No profile on this computer has Interceptor storage."
  return { error: `no browser profile holds context '${contextId}'.${list}${unread}` }
}

/**
 * Open the profile in its browser. A running browser gets the profile handed to
 * it (a second start with --profile-directory opens a window for that profile
 * and exits); a closed one starts with it. macOS starts it with `open -g`, so
 * LaunchServices does not bring it forward, though the browser itself may.
 */
export async function openContextProfile(p: ContextProfile): Promise<string | null> {
  const args = [
    ...(process.env[p.browser.overrideEnv] ? [`--user-data-dir=${p.userData}`] : []),
    `--profile-directory=${p.profileDir}`,
  ]
  if (process.platform === "darwin") {
    if (!p.browser.bundleId) return `${p.browser.label} has no known app id on macOS`
    // -n: with the browser already running, a plain `open` hands the arguments to nobody.
    const r = spawnSync("/usr/bin/open", ["-n", "-g", "-b", p.browser.bundleId, "--args", ...args], { encoding: "utf8" })
    return r.status === 0 ? null : (r.stderr || `open exited with ${r.status}`).trim()
  }
  const exe = process.platform === "win32"
    ? winExe(p.browser)
    : (p.browser.exe?.linux ?? []).map((name) => Bun.which(name)).find((path): path is string => !!path) ?? null
  if (!exe) return `could not find ${p.browser.label}'s program`
  // No windowsHide: it would start a closed browser with its first window hidden.
  // A launch failure (a wrapper script whose interpreter is gone) arrives as an
  // 'error' event after spawn returns; unheard, it would end the CLI. A browser
  // that cannot start (no display on Linux) exits non-zero at once; one handed
  // to a running browser exits 0; a browser that starts keeps running.
  return await new Promise<string | null>((resolve) => {
    const child = spawn(exe, args, { detached: true, stdio: "ignore" })
    let watch: ReturnType<typeof setTimeout> | undefined
    const settle = (result: string | null) => { clearTimeout(watch); child.unref(); resolve(result) }
    child.once("error", (e) => settle(e.message))
    child.once("exit", (code, signal) => settle(code === 0 ? null : `${p.browser.label} exited at once (${signal ?? `exit code ${code}`})`))
    child.once("spawn", () => { watch = setTimeout(() => settle(null), LAUNCH_WATCH_MS) })
  })
}

/** How long a launch on Windows and Linux is watched for an exit that means it failed. */
const LAUNCH_WATCH_MS = 1_500

/** Asks the daemon which contexts are connected, within `timeoutMs` when given; throws when it cannot tell. */
export type ConnectedContexts = (timeoutMs?: number) => Promise<string[]>

/** The least time a poll is given; with less left before the deadline, the wait ends instead. */
export const MIN_POLL_MS = 100

/**
 * Poll until `contextId` is connected or the deadline passes; `tick` runs
 * between polls. Each poll gets exactly the time left, never less than
 * MIN_POLL_MS (with less left, no poll starts), and an answer that comes after
 * the deadline does not count, even when it names the context. A poll that
 * fails throws.
 */
export async function waitForContext(contextId: string, timeoutMs: number, connected: ConnectedContexts, pollMs = 500, tick: () => void = () => {}): Promise<boolean> {
  const end = Date.now() + timeoutMs
  for (;;) {
    tick()
    const left = end - Date.now()
    if (left < MIN_POLL_MS) return false
    const ids = await connected(left)
    if (Date.now() > end) return false
    if (ids.includes(contextId)) return true
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, end - Date.now()))))
  }
}

// ── focus (macOS) ──────────────────────────────────────────────────────────
// A profile handed to a running browser opens a window, and the browser brings
// itself forward (seen in Chrome for Testing 156: 0.4 s after the open, with
// `open -g`). The person is working in another app meanwhile, so it goes back
// in front as soon as the browser takes it.

export type FrontApp = { pid: number; bundleId?: string; name?: string }

export type FocusControl = {
  front(): FrontApp | null
  /** Bring `app` back in front; true when it is. */
  restore(app: FrontApp): boolean
}

const lsappinfo = (args: string[]) => spawnSync("/usr/bin/lsappinfo", args, { encoding: "utf8" }).stdout ?? ""

export const macFocus: FocusControl = {
  front() {
    const asn = lsappinfo(["front"]).trim()
    if (!asn.startsWith("ASN:")) return null
    const info = lsappinfo(["info", "-only", "bundleid,pid,name", asn])
    const pid = Number(info.match(/"pid"=(\d+)/)?.[1])
    if (!(pid > 0)) return null
    return { pid, bundleId: info.match(/"CFBundleIdentifier"="([^"]*)"/)?.[1], name: info.match(/"LSDisplayName"="([^"]*)"/)?.[1] }
  },
  restore(app) {
    // AppKit by pid first: it sends the app no Apple Event, so it needs no
    // Automation consent and the app is not asked to reopen a window.
    spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e",
      `ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${app.pid}); a.isNil() ? false : a.activateWithOptions(2)`])
    // The activation lands asynchronously: give it a moment before the fallback.
    const isFront = () => {
      for (let i = 0; i < 6; i++) {
        if (this.front()?.pid === app.pid) return true
        Bun.sleepSync(50)
      }
      return false
    }
    if (isFront()) return true
    // macOS can refuse an activation a background process asks for; LaunchServices does not.
    if (app.bundleId) spawnSync("/usr/bin/open", ["-b", app.bundleId])
    return isFront()
  },
}

/** How long after the open the browser is watched for coming forward. */
const FOCUS_WATCH_MS = 3_000
/** The browser can come forward twice (app, then window); more is a person choosing it. */
const MAX_RESTORES = 2

/**
 * Puts `before` back in front when the browser takes it as the profile opens:
 * only in the first FOCUS_WATCH_MS after the open (`started()`, once the
 * launch returned), at most MAX_RESTORES times, never after a restore failed,
 * and never once another app is in front. A person who switches to the browser
 * keeps it.
 */
export function focusKeeper(focus: FocusControl | null, browserBundleId: string | undefined, now: () => number = Date.now) {
  const before = focus?.front() ?? null
  const active = !!(focus && before && browserBundleId && before.bundleId !== browserBundleId)
  let until = now() + FOCUS_WATCH_MS
  let restores = 0
  let stopped = false
  let state: "untouched" | "restored" | "lost" = "untouched"
  const watching = () => active && !stopped && state !== "lost" && restores < MAX_RESTORES && now() < until
  return {
    active,
    /** The open returned: the watch runs FOCUS_WATCH_MS from now. */
    started() { until = now() + FOCUS_WATCH_MS },
    get watching() { return watching() },
    check() {
      if (!watching() || !focus || !before) return
      const front = focus.front()
      if (!front || front.pid === before.pid) return
      if (front.bundleId !== browserBundleId) { stopped = true; return } // the person moved on
      restores++
      state = focus.restore(before) ? "restored" : "lost"
    },
    get state() { return state },
    get before() { return before },
  }
}

export const CONTEXTS_OPEN_USAGE = "interceptor contexts open [<id>] [--browser <key>] [--profile <dir|name>] [--timeout <ms>]   (no id: the --context / INTERCEPTOR_CONTEXT one, else the only one on this computer)"


/**
 * A context can be missing while its profile is open: its extension is
 * reconnecting, which after a daemon restart takes as long as the reconnect
 * backoff (1 s doubling to 30 s, plus up to 30% jitter:
 * extension/src/background/reconnect-lifecycle.ts). Opening the profile then
 * only adds a window. So while the browser runs, wait until the daemon has been
 * up that long, and at least MIN_GRACE_MS (a restarted service worker is back
 * within it). With the browser not running, nothing can be reconnecting.
 */
const RECONNECT_WINDOW_MS = 40_000
const MIN_GRACE_MS = 3_000

export function reconnectGraceMs(browserRunning: boolean, daemonStartedAt: number | null, now = Date.now()): number {
  if (!browserRunning) return 0
  if (daemonStartedAt === null || !Number.isFinite(daemonStartedAt)) return MIN_GRACE_MS
  return Math.min(RECONNECT_WINDOW_MS, Math.max(MIN_GRACE_MS, RECONNECT_WINDOW_MS - (now - daemonStartedAt)))
}

/** Windows keeps no SingletonLock link to read, so there it counts as running. */
function browserRunning(p: ContextProfile): boolean {
  return process.platform === "win32" || instancePid(p.userData, p.browser) !== null
}

const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e)

/** One lock per context. Hashed: names like `a/b` and `a:b` are both allowed and must not share a lock. */
export function contextsOpenLockName(contextId: string): string {
  return `contexts-open-${createHash("sha256").update(contextId).digest("hex").slice(0, 32)}`
}
const duration = (ms: number) => ms < 1_000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`

/**
 * `contexts open [<id>]`. Exit 0 once the context is connected (it already was,
 * or it came back), 1 otherwise. Opens a profile at most once, across parallel
 * calls too.
 */
export async function runContextsOpen(
  args: string[],
  jsonMode: boolean,
  fallbackId: string | undefined,
  connected: ConnectedContexts,
  deps: {
    find?: typeof findContextProfiles
    open?: (p: ContextProfile) => string | null | Promise<string | null>
    focus?: FocusControl | null
    graceMs?: number
    /** Re-runs the command where the browsers' data can be read (macOS 27); null: nowhere. */
    viaBridge?: ((argv: string[]) => Promise<number | null>) | null
    /** False when another process holds it; throws when no lock can be written. */
    lock?: (name: string) => boolean
    log?: (line: string) => void
    err?: (line: string) => void
  } = {},
): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l))
  const err = deps.err ?? ((l: string) => console.error(l))
  const fail = (message: string, extra: Record<string, unknown> = {}) => {
    if (jsonMode) log(JSON.stringify({ success: false, error: message, ...extra }))
    else err(`error: ${message}`)
    return 1
  }
  // In order, so a flag's value may start with dashes (a profile named "--Work");
  // another flag of this verb is never a value, and an unknown flag is refused.
  const values = new Map<string, string>()
  const positional: string[] = []
  let malformed = false
  for (let i = 0; i < args.length && !malformed; i++) {
    const a = args[i]
    if (CONTEXTS_OPEN_FLAGS.includes(a)) {
      const v = args[++i]
      if (v === undefined || v === "--json" || CONTEXTS_OPEN_FLAGS.includes(v)) malformed = true
      else if (!values.has(a)) values.set(a, v)
    } else if (a === "--json") continue
    else if (a.startsWith("--")) malformed = true
    else positional.push(a)
  }
  const browserKey = values.get("--browser")
  const profileArg = values.get("--profile")
  const timeoutArg = values.get("--timeout")
  const timeoutMs = timeoutArg === undefined ? 30_000 : /^\d+$/.test(timeoutArg) ? Number(timeoutArg) : Number.NaN
  if (malformed || positional.length > 1 || !(timeoutMs > 0) || !Number.isFinite(timeoutMs) || (browserKey !== undefined && !REPAIR_BROWSERS.some((b) => b.key === browserKey))) {
    return fail(`usage: ${CONTEXTS_OPEN_USAGE}; --timeout is in milliseconds; --browser takes one of ${REPAIR_BROWSERS.map((b) => b.key).join(", ")}`)
  }
  let contextId = positional[0] ?? fallbackId

  // A daemon that cannot answer is not a context that is gone.
  let before: string[]
  try {
    before = await connected()
  } catch (e) {
    return fail(`could not ask the daemon which contexts are connected (${messageOf(e)}); nothing was opened`)
  }
  const alreadyConnected = (id: string) => {
    if (jsonMode) log(JSON.stringify({ success: true, contextId: id, connected: true, opened: false }))
    else log(`context '${id}' is connected; nothing to open`)
    return 0
  }
  if (contextId && before.includes(contextId)) return alreadyConnected(contextId)

  const blocked: RepairBrowser[] = []
  const everyProfile = (deps.find ?? findContextProfiles)(browserKey, blocked)
  // macOS 27 refuses this read without per-app access to the browser's data.
  // The bridge may have it: the command runs again as its child.
  const viaBridge = deps.viaBridge !== undefined ? deps.viaBridge : process.platform === "darwin" ? runViaBridge : null
  if (blocked.length && viaBridge) {
    const exit = await viaBridge(["contexts", "open",
      ...(contextId ? [contextId] : []),
      ...(browserKey !== undefined ? ["--browser", browserKey] : []),
      ...(profileArg !== undefined ? ["--profile", profileArg] : []),
      ...(timeoutArg !== undefined ? ["--timeout", timeoutArg] : []),
      ...(jsonMode ? ["--json"] : [])])
    if (exit !== null) return exit
  }
  const found = everyProfile.filter((c) => profileArg === undefined || c.profileDir === profileArg || c.profileName === profileArg)
  if (!contextId) {
    // No id named: with one context on this computer, that is the one.
    const ids = [...new Set(found.map((c) => c.contextId))]
    if (ids.length !== 1) return fail(`name the context to open${ids.length ? ` (found: ${ids.join(", ")})` : ""}. Usage: ${CONTEXTS_OPEN_USAGE}`)
    contextId = ids[0]
    if (before.includes(contextId)) return alreadyConnected(contextId)
  }
  const picked = pickContextProfile(contextId, found, blocked, everyProfile)
  if ("error" in picked) {
    const narrowed = [browserKey !== undefined && `--browser ${browserKey}`, profileArg !== undefined && `--profile "${profileArg}"`].filter(Boolean)
    const scope = narrowed.length && picked.error.startsWith("no browser profile") ? ` (searched only ${narrowed.join(" ")}; drop it to search every profile)` : ""
    return fail(`${picked.error}${scope}`)
  }
  const id = contextId
  const p = picked.profile
  const where = `${p.browser.label} profile "${p.profileName}"`
  const profile = { browser: p.browser.key, profile: p.profileDir, profileName: p.profileName }
  const daemonStartedAt = Date.parse(readLockFile(LOCK_PATH)?.startedAt ?? "")
  const graceMs = deps.graceMs ?? reconnectGraceMs(browserRunning(p), daemonStartedAt)
  if (graceMs > MIN_GRACE_MS && !jsonMode) {
    err(`waiting up to ${Math.round(graceMs / 1000)} s for context '${id}' to reconnect before opening its profile (the daemon started ${Math.round((Date.now() - daemonStartedAt) / 1000)} s ago)`)
  }
  // Before a launch, a daemon that stops answering is again not a context that is gone.
  let reconnected = false
  try {
    reconnected = graceMs > 0 && await waitForContext(id, graceMs, connected, 500)
  } catch (e) {
    return fail(`could not ask the daemon whether context '${id}' reconnected (${messageOf(e)}); nothing was opened`, { contextId: id, ...profile, opened: false, connected: false })
  }
  if (reconnected) {
    if (jsonMode) log(JSON.stringify({ success: true, contextId: id, ...profile, connected: true, opened: false, reconnected: true }))
    else log(`context '${id}' came back by itself (it was reconnecting; ${where} is open); nothing opened`)
    return 0
  }
  // Once this command opened the profile, or another one did, a poll that
  // fails only means "not back yet".
  const polled: ConnectedContexts = (ms) => connected(ms).catch((): string[] => [])
  // Lanes that share a context hit the same error at once: one of them opens it.
  let mine: boolean
  try {
    mine = (deps.lock ?? takeLock)(contextsOpenLockName(id))
  } catch (e) {
    return fail(`could not take the lock that keeps two commands from opening ${where} at once (${messageOf(e)}); nothing was opened`, { contextId: id, ...profile, opened: false, connected: false })
  }
  if (!mine) {
    if (await waitForContext(id, timeoutMs, polled, 100)) {
      if (jsonMode) log(JSON.stringify({ success: true, contextId: id, ...profile, connected: true, opened: false }))
      else log(`context '${id}' is back: another command opened ${where}`)
      return 0
    }
    return fail(`another command is opening ${where}, and context '${id}' did not connect within ${duration(timeoutMs)}. Do not open it again: run 'interceptor diagnose extension'.`, { contextId: id, ...profile, opened: false, connected: false })
  }
  const keeper = focusKeeper(deps.focus !== undefined ? deps.focus : process.platform === "darwin" ? macFocus : null, p.browser.bundleId)
  const launchError = await (deps.open ?? openContextProfile)(p)
  if (launchError) return fail(`could not open ${where}: ${launchError}`, { contextId: id, ...profile })
  keeper.started()
  const started = Date.now()
  const back = await waitForContext(id, timeoutMs, polled, 100, keeper.check)
  const waitedMs = Date.now() - started
  // The window can come forward just after the context connects.
  while (keeper.watching) { keeper.check(); await new Promise((r) => setTimeout(r, 100)) }
  const front = keeper.state === "untouched" ? undefined
    : keeper.state === "restored" ? `${p.browser.label} came forward; ${keeper.before?.name ?? "the previous app"} is back in front`
    : `${p.browser.label} came forward and ${keeper.before?.name ?? "the previous app"} could not be put back in front`
  const focusData = front ? { focus: keeper.state, focusNote: front } : {}
  if (!back) {
    return fail(`opened ${where}, but context '${id}' did not connect within ${duration(timeoutMs)}. Do not open it again: run 'interceptor diagnose extension' and check that Interceptor is switched on in that profile.${front ? ` (${front})` : ""}`, { contextId: id, ...profile, opened: true, connected: false, ...focusData })
  }
  if (jsonMode) log(JSON.stringify({ success: true, contextId: id, ...profile, opened: true, connected: true, waitedMs, ...focusData }))
  else log(`context '${id}' is back: opened ${where} (connected after ${(waitedMs / 1000).toFixed(1)} s)${front ? `; ${front}` : ""}`)
  return 0
}
