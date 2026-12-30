/**
 * daemon/secrets.ts — the secret vault (issue #244).
 *
 * Secrets live in the macOS keychain, never in a file. The daemon is the only
 * process that ever holds a resolved value, and only for the length of one
 * delivery call. What lives on disk is metadata: names, targets, gate mode,
 * timestamps, release counts.
 *
 * Two backends satisfy `Vault`:
 *   - BunSecretsVault  login keychain via Bun.secrets (v1, works from the
 *                      compiled daemon with no entitlement).
 *   - a bridge-backed vault (daemon/index.ts) that stores in the data
 *     protection keychain owned by the signed bridge. When it reports
 *     unavailable, the daemon falls back to BunSecretsVault.
 *
 * Pure Node/Bun, no daemon imports, so every rule here is unit-testable.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {nativeSecretExecutable} from '../shared/native-secret-target'
import { canonicalTotp, freshTotpCode, isOtpauthUri, type TotpClock } from "./totp"
import { isPasskeyValue } from "./passkeys"

export type SecretGate = "none" | "touchid" | "biometry"

export type SecretMeta = {
  /** Absent for a value delivered as stored; "totp" delivers a code generated from the stored seed. */
  kind?: "totp" | "passkey"
  createdAt: number
  updatedAt?: number
  gate: SecretGate
  reuseSeconds: number
  targets: string[]
  lastReleasedAt?: number
  releases: number
  /** Vault items of an earlier kind that the vault would not delete. They are never read, and the next change of the name tries again. */
  left?: string[]
}

export type SecretsFile = { version: 1; secrets: Record<string, SecretMeta> }

export type SecretTargetKind = "sudo" | "macos" | "browser" | "ios" | "any" | "reveal" | "windows" | "linux"
/** `frame` is the site of the frame that holds the field, when it is another one than the page's; "" when it cannot be told. */
export type SecretTarget = { kind: SecretTargetKind; id?: string; frame?: string }

export interface Vault {
  readonly backend: string
  set(name: string, value: string): Promise<void>
  get(name: string): Promise<string | null>
  delete(name: string): Promise<boolean>
}

export const SECRET_SERVICE = process.env.INTERCEPTOR_SECRETS_SERVICE || "com.interceptor.secrets"
export const SECRET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const SECRET_GATES: ReadonlyArray<SecretGate> = ["none", "touchid", "biometry"]

export class SecretError extends Error {
  constructor(public code: "invalid_name" | "not_found" | "target_denied" | "gate_denied" | "vault_error" | "invalid_target" | "invalid_gate" | "invalid_totp" | "name_taken", message: string) {
    super(message)
  }
}

// ── metadata file ────────────────────────────────────────────────────────────

export function metadataPath(): string {
  return process.env.INTERCEPTOR_SECRETS_META || join(homedir(), ".interceptor", "secrets.json")
}

export function loadMeta(path = metadataPath()): SecretsFile {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<SecretsFile>
    if (parsed && parsed.version === 1 && parsed.secrets && typeof parsed.secrets === "object") {
      return { version: 1, secrets: parsed.secrets }
    }
  } catch {}
  return { version: 1, secrets: {} }
}

export function saveMeta(file: SecretsFile, path = metadataPath()): void {
  try { mkdirSync(dirname(path), { recursive: true }) } catch {}
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 })
}

// ── validation ───────────────────────────────────────────────────────────────

export function assertName(name: unknown): string {
  if (typeof name !== "string" || !SECRET_NAME_RE.test(name)) {
    throw new SecretError("invalid_name", "secret name must be 1-64 characters: letters, digits, '.', '_' or '-' (starting with a letter or digit)")
  }
  return name
}

export function parseGate(raw: unknown): SecretGate {
  if (raw === undefined || raw === null || raw === "") return "none"
  if (typeof raw === "string" && (SECRET_GATES as ReadonlyArray<string>).includes(raw)) return raw as SecretGate
  throw new SecretError("invalid_gate", `unknown gate '${String(raw)}' (none | touchid | biometry)`)
}

/** Accepts `sudo`, `ios`, `any`, `macos:<bundleId>`, `browser:<host>`; comma lists are split. */
export function parseTargets(raw: unknown): string[] {
  const items: string[] = []
  const push = (s: string) => { for (const part of s.split(",")) { const t = part.trim(); if (t) items.push(t) } }
  if (Array.isArray(raw)) for (const r of raw) { if (typeof r === "string") push(r) }
  else if (typeof raw === "string") push(raw)
  if (items.length === 0) return ["any"]
  const out: string[] = []
  for (const t of items) {
    const lower = t.toLowerCase()
    if (lower === "sudo" || lower === "ios" || lower === "any") { out.push(lower); continue }
    if (lower.startsWith("macos:") && t.length > 6) { out.push("macos:" + t.slice(6)); continue }
    if (lower.startsWith("browser:") && t.length > 8) { out.push("browser:" + t.slice(8).toLowerCase()); continue }
    const nativeHost=lower.startsWith('windows:')?'windows':lower.startsWith('linux:')?'linux':undefined
    if(nativeHost){try{out.push(nativeHost+':'+nativeSecretExecutable(nativeHost,t.slice(nativeHost.length+1)));continue}catch{throw new SecretError('invalid_target','native target requires an exact absolute executable path')}}
    throw new SecretError("invalid_target", `unknown target '${t}' (sudo | macos:<bundleId> | browser:<host> | ios | any)`)
  }
  return [...new Set(out)]
}

export function parseDuration(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  if (typeof raw !== "string") throw new SecretError("invalid_target", "duration required (e.g. 30m, 2h, 90s)")
  const m = /^(\d+)\s*(s|m|h|d)?$/i.exec(raw.trim())
  if (!m) throw new SecretError("invalid_target", `bad duration '${raw}' (e.g. 30m, 2h, 90s)`)
  const n = parseInt(m[1], 10)
  const unit = (m[2] || "s").toLowerCase()
  const mult = unit === "d" ? 86400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1
  return n * mult
}

// ── target matching ──────────────────────────────────────────────────────────

function hostMatches(pattern: string, host: string): boolean {
  if (pattern === "*") return true
  if (pattern === host) return true
  return host.endsWith("." + pattern)
}

/** `reveal` is never target-checked (it is always OS-gated instead). */
export function targetAllowed(targets: string[], target: SecretTarget): boolean {
  if (target.kind === "reveal") return true
  // A frame whose site cannot be told is nobody's, whatever the secret allows.
  if (target.frame === "") return false
  if (targets.includes("any")) return true
  switch (target.kind) {
    case "sudo": return targets.includes("sudo")
    case "ios": return targets.includes("ios")
    case "macos": {
      const id = (target.id || "").toLowerCase()
      return targets.some((t) => t.startsWith("macos:") && (t.slice(6) === "*" || t.slice(6).toLowerCase() === id))
    }
    case "browser": {
      const allowed = (host: string) => targets.some((t) => t.startsWith("browser:") && hostMatches(t.slice(8), host.toLowerCase()))
      return allowed(target.id || "") && (target.frame === undefined || allowed(target.frame))
    }
    case 'windows':
    case 'linux': {
      const host=target.kind
      try { const id=nativeSecretExecutable(host,target.id);return targets.some(t=>t.startsWith(host+':')&&nativeSecretExecutable(host,t.slice(host.length+1))===id) } catch { return false }
    }
    default: return false
  }
}

export function describeTarget(target: SecretTarget): string {
  switch (target.kind) {
    case "sudo": return "sudo"
    case "macos": return `macOS app ${target.id || "(unknown)"}`
    case "browser": return `browser page on ${target.id || "(unknown host)"}${target.frame === undefined ? "" : `, in a frame of ${target.frame || "an unknown site"}`}`
    case "ios": return "iPhone"
    case 'windows': return `Windows executable ${target.id || '(unknown)'}`
    case 'linux': return `Linux executable ${target.id || '(unknown)'}`
    case "reveal": return "the terminal (reveal)"
    default: return "any target"
  }
}

// ── unlock windows (memory only, die with the daemon) ────────────────────────

const unlockUntil = new Map<string, number>()

export function openUnlock(name: string, seconds: number, now = Date.now()): number {
  const until = now + seconds * 1000
  unlockUntil.set(name, until)
  return until
}

export function isUnlocked(name: string, now = Date.now()): boolean {
  const until = unlockUntil.get(name)
  if (until === undefined) return false
  if (until <= now) { unlockUntil.delete(name); return false }
  return true
}

export function lock(name?: string): string[] {
  if (name) { const had = unlockUntil.delete(name); return had ? [name] : [] }
  const names = [...unlockUntil.keys()]
  unlockUntil.clear()
  return names
}

export function openUnlocks(now = Date.now()): Array<{ name: string; until: number }> {
  const out: Array<{ name: string; until: number }> = []
  for (const [name, until] of unlockUntil) {
    if (until > now) out.push({ name, until })
    else unlockUntil.delete(name)
  }
  return out
}

// ── Bun.secrets backend ──────────────────────────────────────────────────────

export class BunSecretsVault implements Vault {
  readonly backend = process.platform === "win32" ? "windows-credential-manager" : process.platform === "linux" ? "linux-secret-service" : "login-keychain"
  constructor(private service = SECRET_SERVICE) {}
  async set(name: string, value: string): Promise<void> {
    await Bun.secrets.set({ service: this.service, name, value })
  }
  async get(name: string): Promise<string | null> {
    const v = await Bun.secrets.get({ service: this.service, name })
    return typeof v === "string" ? v : null
  }
  async delete(name: string): Promise<boolean> {
    return await Bun.secrets.delete({ service: this.service, name })
  }
}

// ── store operations ─────────────────────────────────────────────────────────

export type StoreOptions = { totp?: unknown; passkey?: boolean; /** Refuse a name that is taken. */ fresh?: boolean; gate?: unknown; targets?: unknown; reuseSeconds?: unknown; metaPath?: string }

/** A second factor must name where it may go: the `any` default is for the caller to choose, not to inherit. */
export function assertTotpTargets(targets: unknown): void {
  if (targets === undefined || (Array.isArray(targets) && targets.length === 0)) {
    throw new SecretError("invalid_target", "an authenticator secret requires --target (e.g. --target browser:<host>)")
  }
}

/**
 * The vault item of a secret. A kind that must not be typed as stored has a name
 * of its own, which no person can give (names have no colon), so an Interceptor
 * that does not know the kind finds nothing instead of typing it.
 */
const itemName = (name: string, kind: SecretMeta["kind"]) => kind ? `${kind}:${name}` : name
const KINDS: ReadonlyArray<SecretMeta["kind"]> = [undefined, "totp", "passkey"]

const turns = new Map<string, Promise<unknown>>()
/** One store or removal of a name at a time, in the order they came. Other names do not wait, and nothing waits for a read. */
function inTurn<T>(name: string, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(name) ?? Promise.resolve()).then(work, work)
  const done = () => { if (turns.get(name) === turn) turns.delete(name) }
  turns.set(name, turn)
  turn.then(done, done)
  return turn
}

/** Another kind's name counts only for a value that shows its own kind: the metadata lost it, or it was stored before the names were apart. */
async function readItem(vault: Vault, name: string, { kind, left = [] }: SecretMeta): Promise<string | null> {
  const value = await vault.get(itemName(name, kind))
  if (value !== null) return value
  for (const other of KINDS) {
    const moved = other === kind || left.includes(itemName(name, other)) ? null : await vault.get(itemName(name, other))
    if (moved !== null && (isOtpauthUri(moved) || isPasskeyValue(moved))) return moved
  }
  return null
}

export async function storeSecret(vault: Vault, name: string, value: string, opts: StoreOptions = {}): Promise<SecretMeta> {
  assertName(name)
  if (typeof value !== "string" || value.length === 0) throw new SecretError("vault_error", "secret value is empty")
  const gate = parseGate(opts.gate)
  const targets = parseTargets(opts.targets)
  const reuse = typeof opts.reuseSeconds === "number" && opts.reuseSeconds > 0 ? Math.floor(opts.reuseSeconds) : 0
  // A pasted otpauth:// URI is always a seed, so it is never stored as a value
  // that a later delivery would type into a page.
  const totp = opts.totp === true || isOtpauthUri(value)
  if (isPasskeyValue(value) !== (opts.passkey === true)) throw new SecretError("vault_error", "a passkey is stored only by 'interceptor passkey save'")
  if (totp) {
    assertTotpTargets(opts.targets)
    try { value = canonicalTotp(value) } catch (err) { throw new SecretError("invalid_totp", (err as Error).message) }
  }
  const kind = totp ? "totp" as const : opts.passkey ? "passkey" as const : undefined
  return inTurn(name, async () => {
    if (opts.fresh && loadMeta(opts.metaPath).secrets[name]) throw new SecretError("name_taken", `a secret named '${name}' already exists; choose another name or remove it first`)
    const item = itemName(name, kind)
    await vault.set(item, value)
    const file = loadMeta(opts.metaPath)
    const prev = file.secrets[name]
    const now = Date.now()
    const replaced = prev && prev.kind !== kind ? itemName(name, prev.kind) : undefined
    const left = [...new Set([...(prev?.left ?? []), ...(replaced ? [replaced] : [])])].filter((it) => it !== item)
    const meta: SecretMeta = {
      ...(kind ? { kind } : {}),
      createdAt: prev?.createdAt ?? now,
      updatedAt: prev ? now : undefined,
      gate,
      reuseSeconds: reuse,
      targets,
      lastReleasedAt: prev?.lastReleasedAt,
      releases: prev?.releases ?? 0,
      ...(left.length ? { left } : {}),
    }
    file.secrets[name] = meta
    saveMeta(file, opts.metaPath)
    // Last, so a write that failed above leaves the old item and its policy as they were.
    const stay: string[] = []
    let failed: Error | undefined
    for (const old of left) {
      try { await vault.delete(old) }
      catch (err) {
        stay.push(old)
        // One from an earlier change was reported then. It is tried again each time.
        if (old === replaced) failed = err as Error
      }
    }
    if (stay.length < left.length) {
      meta.left = stay.length ? stay : undefined
      const later = loadMeta(opts.metaPath)
      later.secrets[name] = { ...later.secrets[name], left: meta.left }
      saveMeta(later, opts.metaPath)
    }
    if (failed) throw new SecretError("vault_error", `'${name}' was stored, but the value it replaces is still in the vault: ${failed.message}. It is not used any more; store or remove '${name}' again to clear it`)
    return meta
  })
}

export async function removeSecret(vault: Vault, name: string, metaPath?: string): Promise<boolean> {
  assertName(name)
  return inTurn(name, async () => {
    let deleted = false
    for (const kind of KINDS) {
      try { deleted = await vault.delete(itemName(name, kind)) || deleted }
      catch (err) {
        // An older item that the vault keeps must not take the place of the one that is gone.
        const file = loadMeta(metaPath), meta = file.secrets[name]
        if (deleted && meta) {
          meta.left = KINDS.filter((it) => it !== meta.kind).map((it) => itemName(name, it))
          saveMeta(file, metaPath)
        }
        throw err
      }
    }
    const file = loadMeta(metaPath)
    const had = name in file.secrets
    delete file.secrets[name]
    saveMeta(file, metaPath)
    lock(name)
    return deleted || had
  })
}

export function listSecrets(metaPath?: string): Array<{ name: string } & SecretMeta & { unlocked: boolean }> {
  const file = loadMeta(metaPath)
  return Object.entries(file.secrets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { left: _, ...meta }]) => ({ name, ...meta, unlocked: isUnlocked(name) }))
}

// ── release ──────────────────────────────────────────────────────────────────

export type GateFn = (args: { reason: string; policy: "any" | "biometry"; reuseSeconds: number }) => Promise<{ ok: boolean; error?: string }>

export type ResolveOptions = {
  gate: GateFn
  session?: string
  metaPath?: string
  /** Force the OS prompt even for ungated secrets (used by reveal + unlock). */
  alwaysGate?: boolean
  /** Why the receiver may not be what it says. The person is then asked whatever the secret's own gate says, and reads it. */
  doubt?: string
  /** Revalidate a retained native target after approval, before any vault read. */
  beforeRead?: () => Promise<void>
  /** Revalidate the destination after waiting out an expiring authenticator code. */
  afterWait?: () => Promise<void>
  /** Revalidate the destination last: after the approval, the vault read and any wait. A refusal here counts as no release. */
  beforeRelease?: () => Promise<void>
  clock?: TotpClock
  /** Set only by the passkey sign-in path; every other caller is refused a passkey. */
  passkey?: boolean
}

/** Releases that the receiver refused, by name and time, and the time of the one before each. */
const takenBack = new Map<string, { at: number; before?: number }>()

export function gateReason(name: string, target: SecretTarget, session?: string): string {
  const who = session ? ` (session ${session})` : ""
  return `Interceptor: release "${name}" to ${describeTarget(target)}${who}`
}

/**
 * The release gate (issue #244). Order matters: the caller has already
 * logged the action (name only); this checks metadata, then the target
 * allowlist, then the gate, and only then reads the keychain. An authenticator
 * secret resolves to its current code, for every target including reveal; the
 * seed is not returned to any caller.
 */
export async function resolveSecret(vault: Vault, name: string, target: SecretTarget, opts: ResolveOptions): Promise<{ value: string; meta: SecretMeta; gated: boolean; refused: () => void }> {
  assertName(name)
  let file = loadMeta(opts.metaPath)
  let meta = file.secrets[name]
  if (!meta) throw new SecretError("not_found", `no secret named '${name}' (interceptor macos secret list)`)
  if (!targetAllowed(meta.targets, target)) {
    throw new SecretError("target_denied", `secret '${name}' is not allowed for ${describeTarget(target)} (targets: ${meta.targets.join(", ")})`)
  }
  const policy = (m: SecretMeta) => JSON.stringify([m.kind, m.gate, m.targets, m.createdAt, m.updatedAt])
  const checked = policy(meta)
  const wrongKind = () => new SecretError("target_denied", opts.passkey ? `'${name}' is not a passkey` : `'${name}' is a passkey; sign in with 'interceptor passkey use ${name}'`)
  if ((meta.kind === "passkey") !== (opts.passkey === true)) throw wrongKind()
  let gated = false
  // reveal is always gated, whatever the secret's own gate says.
  const needsGate = opts.alwaysGate || opts.doubt !== undefined || target.kind === "reveal" || (meta.gate !== "none" && !isUnlocked(name))
  if (needsGate) {
    const res = await opts.gate({
      reason: gateReason(name, target, opts.session) + (opts.doubt ? `. ${opts.doubt}` : ""),
      policy: meta.gate === "biometry" ? "biometry" : "any",
      // An answer to another question is none to this one.
      reuseSeconds: opts.doubt ? 0 : meta.reuseSeconds,
    })
    if (!res.ok) {
      const error = res.error || `release of '${name}' was not approved`
      throw new SecretError("gate_denied", opts.doubt ? `${opts.doubt} The person has to approve it: ${error}` : error)
    }
    gated = true
  }
  let value: string | null
  await opts.beforeRead?.()
  try {
    // A change that is under way is let through. One that begins during the read changes the policy, which is looked at below.
    await turns.get(name)?.catch(() => {})
    value = await readItem(vault, name, meta)
  } catch (err) { throw new SecretError("vault_error", `keychain read failed for '${name}': ${(err as Error).message}`) }
  if (value === null) throw new SecretError("not_found", `secret '${name}' has metadata but no keychain item (re-register it)`)
  if (isPasskeyValue(value) !== (opts.passkey === true)) throw wrongKind()
  // Decided by the stored value, not by `kind`: a seed must never be delivered
  // as a plain value, whatever the metadata file says.
  const seed = isOtpauthUri(value) ? value : undefined
  if (seed !== undefined) {
    try { value = await freshTotpCode(seed, opts.clock, opts.afterWait) }
    catch (err) { throw err instanceof SecretError ? err : new SecretError("invalid_totp", (err as Error).message) }
  }
  await opts.beforeRelease?.()
  // That look can take longer than the code lives. A wait for the next one ends with another look.
  if (seed !== undefined && opts.beforeRelease) value = await freshTotpCode(seed, opts.clock, opts.beforeRelease)
  // The prompt can stay open for minutes. Release only under the policy that
  // was checked, and never write a stale copy back over a newer one.
  file = loadMeta(opts.metaPath)
  meta = file.secrets[name]
  // A change that is under way may have written its value already, and not yet the policy that goes with it.
  if (!meta || policy(meta) !== checked || turns.has(name)) throw new SecretError("gate_denied", `secret '${name}' changed while its release was pending; nothing was released`)
  const { createdAt, lastReleasedAt: before } = meta
  // A time of its own for each release, so that one can be told from another.
  let at = Math.max(Date.now(), (before ?? 0) + 1)
  while (takenBack.has(`${name} ${at}`)) at++
  meta.lastReleasedAt = at
  meta.releases = (meta.releases ?? 0) + 1
  saveMeta(file, opts.metaPath)
  // Counted first, so an answer that never comes counts. Only a receiver that says it took nothing takes this one back.
  const refused = () => {
    const now = loadMeta(opts.metaPath), its = now.secrets[name]
    if (!its?.releases || its.createdAt !== createdAt) return
    its.releases -= 1
    // Back to the last one that was not taken back, in whichever order the receivers refuse.
    takenBack.set(`${name} ${at}`, { at, before })
    for (let it; (it = takenBack.get(`${name} ${its.lastReleasedAt}`));) its.lastReleasedAt = it.before
    // No delivery that began before one of these is still open after ten minutes.
    for (const [key, it] of takenBack) if (it.at < at - 600_000) takenBack.delete(key)
    saveMeta(now, opts.metaPath)
  }
  return { value, meta, gated, refused }
}

// ── sudo delivery leg ────────────────────────────────────────────────────────

export type SudoResult = { success: boolean; error?: string; data?: { exitCode: number | null; stdout: string; stderr: string; keep: boolean } }

const SUDO_OUTPUT_CAP = 50_000

/**
 * Read a stream, keeping the first `cap` bytes and discarding the rest while
 * still draining it (closing the pipe early would SIGPIPE a chatty command).
 * `cancel()` from the outside unblocks a pending read so a timeout can return
 * even while a descendant of sudo keeps the pipe open.
 */
function readCapped(stream: ReadableStream<Uint8Array> | null | undefined, cap: number): { text: Promise<string>; cancel: () => void } {
  if (!stream) return { text: Promise.resolve(""), cancel: () => {} }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  const text = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value) continue
        if (size >= cap) { truncated = true; continue }
        if (size + value.byteLength > cap) {
          chunks.push(value.subarray(0, cap - size))
          size = cap
          truncated = true
          continue
        }
        chunks.push(value)
        size += value.byteLength
      }
    } catch {}
    const out = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf-8")
    return truncated ? out + "\n... (truncated)" : out
  })()
  return { text, cancel: () => { reader.cancel().catch(() => {}) } }
}

/**
 * `sudo -S` reads the password from stdin; `-k` ignores and does not refresh the
 * timestamp cache so every call authenticates with the vault value; `--keep`
 * drops `-k` so a burst of commands can ride sudo's own 5-minute cache. Output
 * is read through capped readers (memory stays bounded however chatty the
 * command is); on timeout the process is killed and both readers are cancelled
 * so the call returns even if a descendant still holds the pipes.
 */
export async function runSudo(value: string, cmd: string[], opts: { keep?: boolean; timeoutMs?: number; sudoPath?: string } = {}): Promise<SudoResult> {
  if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((c) => typeof c !== "string")) {
    return { success: false, error: "macos sudo requires a command after --" }
  }
  const argv = [opts.sudoPath || "/usr/bin/sudo", "-S", ...(opts.keep ? [] : ["-k"]), "-p", "", "--", ...cmd]
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, SUDO_ASKPASS: "" } })
  } catch (err) {
    return { success: false, error: `could not start sudo: ${(err as Error).message}` }
  }
  const stdin = proc.stdin as unknown as { write: (s: string) => unknown; end: () => unknown }
  try { stdin.write(value + "\n"); stdin.end() } catch {}
  const timeoutMs = opts.timeoutMs ?? 600_000
  const outReader = readCapped(proc.stdout as ReadableStream<Uint8Array>, SUDO_OUTPUT_CAP)
  const errReader = readCapped(proc.stderr as ReadableStream<Uint8Array>, SUDO_OUTPUT_CAP)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    // sudo relays the signal to its command; cancelling the readers unblocks
    // the reads even if a grandchild keeps the inherited pipe open.
    try { proc.kill() } catch {}
    outReader.cancel(); errReader.cancel()
  }, timeoutMs)
  const [out, err] = await Promise.all([outReader.text, errReader.text])
  const exitCode = timedOut ? null : await proc.exited
  clearTimeout(timer)
  const stderr = err
  const data = { exitCode, stdout: out, stderr: err, keep: !!opts.keep }
  if (timedOut) return { success: false, error: `sudo command timed out after ${Math.round(timeoutMs / 1000)}s`, data }
  if (/incorrect password attempt|Sorry, try again/i.test(stderr)) {
    return { success: false, error: "sudo rejected the stored password (re-register the secret)", data }
  }
  if (exitCode !== 0) return { success: false, error: `command exited ${exitCode}`, data }
  return { success: true, data }
}
