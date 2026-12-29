import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { win32 } from "node:path"

export type PidState =
  | { status: "missing"; pid: null }
  | { status: "invalid"; pid: null }
  | { status: "current"; pid: number }
  | { status: "alive"; pid: number }
  | { status: "stale"; pid: number }

export type StartupDecision =
  | { action: "continue" }
  | { action: "exit"; pid: number | null }
  | { action: "relay"; pid: number | null }
  | { action: "spawn" }
  | { action: "clear-and-continue"; reason: string }
  | { action: "clear-and-spawn"; reason: string }

// Metadata record of the running singleton, read by `interceptor diagnose`
// for binary-mismatch detection. NOT a duplicate-prevention mechanism — the
// WS-port bind is the authoritative singleton token (see decideSingletonGate).
export type LockFileData = {
  pid: number
  version: string
  execPath: string
  startedAt: string
  socketPath: string
  wsPort: number
  // "native-singleton": a non-standalone process that fell back to serving
  // in-process after failing to spawn a detached standalone daemon.
  mode: "standalone" | "native-singleton"
  shutdownProtocolVersion?: 1
  shutdownToken?: string
}

export function readLockFile(lockPath: string): LockFileData | null {
  try {
    if (statSync(lockPath).size > 65_536) return null
    const value = JSON.parse(readFileSync(lockPath, "utf-8")) as Record<string, unknown>
    if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return null
    if (typeof value.version !== "string" || typeof value.execPath !== "string" || typeof value.startedAt !== "string") return null
    if (typeof value.socketPath !== "string" || !Number.isSafeInteger(value.wsPort)) return null
    if (value.mode !== "standalone" && value.mode !== "native-singleton") return null
    if (value.shutdownProtocolVersion !== undefined && value.shutdownProtocolVersion !== 1) return null
    if (value.shutdownToken !== undefined && (typeof value.shutdownToken !== "string" || !/^[0-9a-f]{64}$/.test(value.shutdownToken))) return null
    if ((value.shutdownProtocolVersion === 1) !== (typeof value.shutdownToken === "string")) return null
    return value as LockFileData
  } catch {
    return null
  }
}

export function generateShutdownToken(): string {
  return randomBytes(32).toString("hex")
}

export function constantTimeTokenEquals(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string" || !/^[0-9a-f]{64}$/.test(actual) || !/^[0-9a-f]{64}$/.test(expected)) return false
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))
}

/**
 * What a command on the WebSocket carries to show that its sender can read this account's lock file. Not the shutdown
 * token itself: somebody else can hold the port while no daemon runs, and that token also opens the vault.
 */
export function wsCommandToken(shutdownToken: string): string {
  return createHmac("sha256", shutdownToken).update("interceptor websocket command").digest("hex")
}

/**
 * What a browser registers with to show that it runs our extension. The daemon gives it out over native messaging only,
 * which Chrome opens for no other extension. It opens nothing else.
 */
export function browserProof(shutdownToken: string): string {
  return createHmac("sha256", shutdownToken).update("interceptor browser proof").digest("hex")
}

type SyncCommandResult = {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

export type WindowsAclDeps = {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  spawnSync: (
    command: string,
    args: string[],
    options: { encoding: "utf-8"; windowsHide: true },
  ) => SyncCommandResult
}

const DEFAULT_WINDOWS_ACL_DEPS: WindowsAclDeps = {
  platform: process.platform,
  env: process.env,
  spawnSync: (command, args, options) => spawnSync(command, args, options),
}

export function windowsSystem32Executable(executable: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", executable)
}

function commandFailureDetail(result: SyncCommandResult): string {
  return result.error?.message
    || result.stderr.trim()
    || result.stdout.trim()
    || (result.status === null ? "process did not exit" : `exit ${result.status}`)
}

export function currentWindowsSid(deps: WindowsAclDeps = DEFAULT_WINDOWS_ACL_DEPS): string {
  const command = windowsSystem32Executable("whoami.exe", deps.env)
  const result = deps.spawnSync(command, ["/user", "/fo", "csv", "/nh"], { encoding: "utf-8", windowsHide: true })
  if (result.error || result.status !== 0) {
    throw new Error(`cannot resolve the current Windows SID for lock-file ACL: ${command}: ${commandFailureDetail(result)}`)
  }
  const match = result.stdout.match(/S-1-(?:\d+-)+\d+/i)
  if (!match) throw new Error(`whoami did not return a Windows SID: ${result.stdout.trim() || "empty output"}`)
  return match[0]
}

export function restrictFileToCurrentUser(path: string, deps: WindowsAclDeps = DEFAULT_WINDOWS_ACL_DEPS): void {
  if (deps.platform !== "win32") {
    chmodSync(path, 0o600)
    return
  }
  const sid = currentWindowsSid(deps)
  const command = windowsSystem32Executable("icacls.exe", deps.env)
  const result = deps.spawnSync(command, [path, "/inheritance:r", "/grant:r", `*${sid}:(F)`], {
    encoding: "utf-8",
    windowsHide: true,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`cannot restrict lock-file ACL: ${command}: ${commandFailureDetail(result)}`)
  }
}

export function writeLockFile(lockPath: string, data: LockFileData, aclDeps: WindowsAclDeps = DEFAULT_WINDOWS_ACL_DEPS): void {
  const tempPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf-8", mode: 0o600, flag: "wx" })
    restrictFileToCurrentUser(tempPath, aclDeps)
    renameSync(tempPath, lockPath)
  } catch (error) {
    try { unlinkSync(tempPath) } catch {}
    throw error
  }
}

export function clearLockFile(lockPath: string): void {
  try { unlinkSync(lockPath) } catch {}
}

type SpawnedProcess = { unref(): void }

export type LifecycleDeps = {
  existsSync: (path: string) => boolean
  readFileSync: (path: string, encoding: BufferEncoding) => string
  unlinkSync: (path: string) => void
  kill: (pid: number, signal?: NodeJS.Signals | 0) => void
  spawn: (command: string, args: string[], options: { detached: true; stdio: "ignore" }) => SpawnedProcess
  sleep: (ms: number) => Promise<unknown>
  currentPid: number
  execPath: string
  argv: string[]
  pidPath: string
  lockPath: string
  socketPath: string
  isWin: boolean
  log: (msg: string) => void
}

export function defaultLifecycleDeps(paths: { pidPath: string; lockPath: string; socketPath: string; isWin: boolean }): LifecycleDeps {
  return {
    existsSync,
    readFileSync,
    unlinkSync,
    kill: process.kill.bind(process),
    spawn: (command, args, options) => spawn(command, args, options),
    sleep: (ms) => Bun.sleep(ms),
    currentPid: process.pid,
    execPath: process.execPath,
    argv: process.argv,
    pidPath: paths.pidPath,
    lockPath: paths.lockPath,
    socketPath: paths.socketPath,
    isWin: paths.isWin,
    log: () => {},
  }
}

export function parseDaemonPidFile(content: string): number | null {
  const firstLine = content.trim().split("\n")[0]
  const pid = parseInt(firstLine, 10)
  return Number.isFinite(pid) && pid > 0 ? pid : null
}

export function readPidState(deps: Pick<LifecycleDeps, "existsSync" | "readFileSync" | "kill" | "currentPid" | "pidPath">): PidState {
  if (!deps.existsSync(deps.pidPath)) return { status: "missing", pid: null }

  let pid: number | null = null
  try {
    pid = parseDaemonPidFile(deps.readFileSync(deps.pidPath, "utf-8"))
  } catch {
    return { status: "invalid", pid: null }
  }

  if (!pid) return { status: "invalid", pid: null }
  if (pid === deps.currentPid) return { status: "current", pid }

  try {
    deps.kill(pid, 0)
    return { status: "alive", pid }
  } catch {
    return { status: "stale", pid }
  }
}

export function clearDaemonRuntimeFiles(deps: Pick<LifecycleDeps, "unlinkSync" | "pidPath" | "lockPath" | "socketPath" | "isWin" | "log">, reason: string): void {
  deps.log(`clearing daemon runtime files: ${reason}`)
  if (!deps.isWin) {
    try { deps.unlinkSync(deps.socketPath) } catch {}
  }
  try { deps.unlinkSync(deps.pidPath) } catch {}
  try { deps.unlinkSync(deps.lockPath) } catch {}
}

// Exit-path cleanup, gated on singleton ownership (PR #227). Today every
// process that reaches the daemon's exit hook has already won the WS-port
// gate: pid-election losers, gate losers, and native relays all exit before
// the hook is registered, so `ownsRuntimeFiles` is true whenever this runs.
// The guard is defensive against a future reordering; the runtime-file wipes
// that actually strand a live daemon are the pid-file-driven clears in
// bootstrap and the CLI's ensureDaemon, both of which now consult the port
// first, and the pkg postinstall, which now removes files only for a dead pid.
export function cleanupOwnedRuntimeFiles(
  deps: Pick<LifecycleDeps, "unlinkSync" | "pidPath" | "lockPath" | "socketPath" | "isWin"> & { log?: (msg: string) => void },
  ownsRuntimeFiles: boolean,
): void {
  if (!ownsRuntimeFiles) return
  clearDaemonRuntimeFiles({ ...deps, log: deps.log ?? (() => {}) }, "exit")
}

// The pid file is advisory; the WS port is the singleton token (see
// decideSingletonGate). `portHeld` is the answer from probing that port. While
// it is held, a live singleton is serving whatever the pid file says, so this
// process must never clear its runtime files or spawn a rival: relay to it
// (native) or get out of its way (standalone). A pid that is alive while the
// port is free is not a daemon (a daemon writes its pid only after binding
// the port), so it is treated as stale.
export function decideDaemonStartupRole(standalone: boolean, state: PidState, portHeld = false): StartupDecision {
  if (portHeld) {
    const pid = state.status === "alive" || state.status === "stale" ? state.pid : null
    return standalone ? { action: "exit", pid } : { action: "relay", pid }
  }

  if (state.status === "alive") {
    const reason = `pid ${state.pid} alive but the singleton port is free`
    return standalone ? { action: "clear-and-continue", reason } : { action: "clear-and-spawn", reason }
  }

  if (state.status === "stale") {
    const reason = `stale pid ${state.pid}`
    return standalone ? { action: "clear-and-continue", reason } : { action: "clear-and-spawn", reason }
  }

  if (state.status === "invalid") {
    return standalone ? { action: "clear-and-continue", reason: "invalid pid file" } : { action: "clear-and-spawn", reason: "invalid pid file" }
  }

  if (state.status === "missing") {
    return standalone ? { action: "continue" } : { action: "spawn" }
  }

  return { action: "continue" }
}

export type SingletonGateDecision = {
  action: "serve" | "exit"
  reason: string
  exitCode: number
}

// The pid-file election (decideDaemonStartupRole) is advisory and racy. The authoritative
// singleton token is the WebSocket port: the OS lets exactly one process bind it. A daemon
// that reaches the singleton code path must acquire that port BEFORE claiming the CLI socket;
// if it can't, another singleton already owns it, so this process must never proceed — doing
// so would split-brain the system (one daemon owning the CLI socket, another the extension
// channel). Exiting cleanly lets the existing daemon serve everyone; a native parent will
// simply re-resolve its relay to the surviving singleton.
export function decideSingletonGate(input: { wsPortAcquired: boolean; standalone: boolean }): SingletonGateDecision {
  if (input.wsPortAcquired) {
    return { action: "serve", reason: "acquired the singleton port", exitCode: 0 }
  }
  return {
    action: "exit",
    reason: input.standalone
      ? "another singleton is already running; exiting this duplicate"
      : "another singleton owns the port; exiting so the existing daemon serves everyone",
    exitCode: 0,
  }
}

export function resolveStandaloneSpawnSpec(execPath: string, argv: string[]): { command: string; args: string[] } {
  const scriptArg = argv.find((arg, idx) => idx > 0 && /(?:^|[\\/])daemon[\\/]index\.ts$/.test(arg))
  const bunLike = /(?:^|[\\/])bun(?:\.exe)?$/.test(execPath)
  if (scriptArg && bunLike) return { command: execPath, args: [scriptArg, "--standalone"] }
  return { command: execPath, args: ["--standalone"] }
}

export async function waitForDaemonReady(
  deps: Pick<LifecycleDeps, "existsSync" | "readFileSync" | "kill" | "currentPid" | "pidPath" | "socketPath" | "isWin" | "sleep">,
  timeoutMs: number,
  intervalMs = 100,
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = readPidState(deps)
    const transportReady = deps.isWin ? state.status === "alive" : deps.existsSync(deps.socketPath)
    if (state.status === "alive" && transportReady) return state.pid
    await deps.sleep(intervalMs)
  }

  const state = readPidState(deps)
  const transportReady = deps.isWin ? state.status === "alive" : deps.existsSync(deps.socketPath)
  return state.status === "alive" && transportReady ? state.pid : null
}

export async function spawnDetachedStandaloneDaemon(
  deps: LifecycleDeps,
  timeoutMs: number,
): Promise<number | null> {
  const spec = resolveStandaloneSpawnSpec(deps.execPath, deps.argv)
  deps.log(`spawning detached standalone daemon: ${spec.command} ${spec.args.join(" ")}`)
  const child = deps.spawn(spec.command, spec.args, { detached: true, stdio: "ignore" })
  child.unref()
  const pid = await waitForDaemonReady(deps, timeoutMs)
  if (pid) deps.log(`detached standalone daemon ready (pid ${pid})`)
  else deps.log("detached standalone daemon did not become ready before timeout")
  return pid
}
