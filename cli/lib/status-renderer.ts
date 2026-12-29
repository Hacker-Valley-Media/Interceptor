/**
 * cli/lib/status-renderer.ts — shared status-output renderer.
 *
 * Used by `interceptor status` (read-only check) and `interceptor init`
 * (bootstrap-then-check). Their output stays identical because they share
 * this single renderer — anything else would drift.
 */

import { existsSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { IS_WIN, SOCKET_PATH, PID_PATH, transportLabel } from "../../shared/platform"
import { bridgePidPathForDetection, bridgeSocketPathForDetection } from "../../shared/bridge-paths"
import { skillsStatusSummary } from "../commands/skills"
import { consoleUser, currentUserName, missingGuiSessionLines, probeGuiSession, type GuiSession } from "../../shared/gui-session"
import { desktopProviderBinary } from "../../shared/desktop-provider"
import { APP_CONTEXT_PREFIX } from "../../shared/cdp-app"
import { quoteArg } from "../../shared/plan-words"
import type { DesktopErrorCode } from "../../shared/desktop-contract"

export type StatusSnapshot = {
  mode: "browser-only" | "full" | "unknown"
  daemon: boolean
  pid: number | null
  socket: string | null
  transport: string
  bridge: boolean
  bridgePid: number | null
  bridgeSocket: string | null
  launchAgentInstalled: boolean
  // The plist path that's actually on disk (system-scoped preferred when both
  // exist, since pkg installs land there). Null when neither file exists.
  launchAgentPath: string | null
  // True iff `launchctl print gui/<uid>/com.interceptor.bridge` succeeds —
  // i.e. the plist isn't just on disk, it's actually bootstrapped into the
  // user's GUI domain. Distinguishes "needs kickstart" from "needs bootstrap".
  launchAgentLoaded: boolean
  // This account's launchd GUI domain (gui/<uid>): "absent" over ssh or for a
  // service account, which is why the bridge cannot run and why no bootstrap
  // would help. `consoleUser` then names who owns the screen.
  guiSession?: GuiSession
  consoleUser?: string | null
  nativeDesktop?: {
    binary: string | null
    reachable?: boolean
    version?: string
    pid?: number
    session?: string
    error?: string
    code?: DesktopErrorCode
  }
  // #52 browser-config block — populated only on macOS in verbose mode
  browser?: {
    configured: ("chrome" | "brave")[]   // browsers with NMH manifest installed
    systemDefault: "chrome" | "brave" | "safari" | "firefox" | "other" | null
    matches: boolean | null              // null when systemDefault unknown
  }
  // #49 extension-reachability probe result — populated only when verbose+daemonAlive
  extension?: {
    probed: boolean
    reachable: boolean
    reason?: string
  }
  // Per-context view (verbose + daemon alive). `status --verbose` used to probe
  // one context and fail with "multiple extensions connected" when several
  // were (144 results, 2026-09-10 review); it now reports each one, with
  // whether page-world eval (`eval --main`, chrome.userScripts) is available.
  contexts?: ContextStatus[]
  // tab-lifecycle policy as the extension resolved it — populated only
  // when verbose + extension reachable
  tabLifecycle?: {
    reuse: boolean
    idleCloseMinutes: number
    closeGroupWhenDone?: boolean
    source: string
  }
  // skills-adoption block — pack presence + per-runtime link counts
  skills?: {
    packDir: string | null
    targets: Array<{ id: string; linked: number; total: number }>
  }
}

export type EvalMainState = { available: boolean; hint?: string }

export type ContextStatus = {
  contextId: string
  kind: string
  version?: string
  builtVersion?: string
  installType?: string
  extensionId?: string
  reachable: boolean
  reason?: string
  evalMain?: EvalMainState
}

/**
 * Turn the extension's `capabilities` answer into one line agents can act on.
 * Chrome 138+ gates chrome.userScripts behind the per-extension "Allow User
 * Scripts" toggle (older Chrome: Developer mode); when it is off,
 * `chrome.userScripts` is undefined and every `eval --main` fails with a CSP
 * or "unavailable" error that never named the toggle (273 + 6 results,
 * 2026-09-10 review; Chrome userScripts reference, "Allow User Scripts").
 */
export function describeEvalMain(
  caps: unknown,
  extensionId?: string,
): EvalMainState {
  const us = (caps as { userScripts?: { manifest_permission?: boolean; api_present?: boolean; enabled?: boolean; error?: string } } | undefined)?.userScripts
  if (!us) return { available: false, hint: "the extension did not report userScripts state (older extension copy); run 'interceptor capabilities'" }
  if (us.enabled) return { available: true }
  const page = extensionId ? `chrome://extensions/?id=${extensionId}` : "chrome://extensions (Details of the Interceptor extension)"
  if (!us.manifest_permission) {
    return { available: false, hint: `this extension copy has no userScripts permission; install the current extension` }
  }
  // `api_present: false` is the toggle-off state, not an unsupported browser:
  // Chrome removes the chrome.userScripts namespace entirely while "Allow User
  // Scripts" (Developer mode before 138) is off, so the toggle hint applies.
  return {
    available: false,
    hint: `enable "Allow User Scripts" on ${page} (Chrome 138+; on older Chrome turn on Developer mode), then run 'interceptor reload'. Structured reads (read, find, text, html) do not need it.${us.error ? ` Chrome said: ${us.error}` : ""}`,
  }
}

export function formatEvalMainLine(state: EvalMainState | undefined): string {
  if (!state) return "eval --main: unknown"
  return state.available ? "eval --main: available (userScripts)" : `eval --main: unavailable — ${state.hint ?? "userScripts disabled"}`
}

/**
 * After an update a browser can run the worker of the version before under the new manifest, and everything that asks the
 * manifest then names the new version (#393). Since 2.1.36 the worker also says which version it was built as, so one that
 * says nothing under such a manifest is an older one. A daemon from before 2.1.36 does not pass that on, and then nothing
 * is known.
 */
export function staleWorkerLine(contextId: string, version: string | undefined, builtVersion: string | undefined): string | null {
  if (!version || builtVersion === undefined || version === builtVersion) return null
  if (!builtVersion && version.localeCompare("2.1.36", undefined, { numeric: true }) < 0) return null
  return `⚠ the browser runs an old extension worker${builtVersion ? ` (${builtVersion})` : ""} under version ${version}; run 'interceptor reload ${contextFlag(contextId)}'`
}

/** A daemon from before 2.1.36 does not say whether a browser is proven, and then nothing is known. */
export function unprovenLine(contextId: string, proven: boolean | undefined): string | null {
  if (proven !== false) return null
  const wayOut = contextId === "safari" ? "install the Interceptor Safari package of this version, then quit and reopen Safari"
    : contextId.startsWith(APP_CONTEXT_PREFIX) ? "detach the app and attach it again (interceptor macos cdp app detach, then attach)"
    : `run 'interceptor reload ${contextFlag(contextId)}' (an extension from before 2.1.36 cannot prove it); if that does not help, install Interceptor again and restart the browser`
  return `⚠ unproven: this browser could not show that it runs Interceptor's extension, so a saved password needs your approval there. If it is yours, ${wayOut}`
}

/** The flag that names a browser, ready to paste: a name can hold spaces. */
export function contextFlag(contextId: string): string {
  return `--context ${/^[\w.:-]+$/.test(contextId) ? contextId : quoteArg(contextId)}`
}

const BRIDGE_LABEL = "com.interceptor.bridge"

/**
 * Run `launchctl print gui/<uid>/com.interceptor.bridge` and return true iff
 * the service is actually bootstrapped into the user's GUI domain. A plist
 * file sitting in ~/Library/LaunchAgents/ or /Library/LaunchAgents/ does NOT
 * mean it's loaded — the pkg postinstall's `launchctl bootstrap` call can
 * (and does) fail silently when the GUI session isn't reachable. This is the
 * difference between "kickstart" being the right fix and "bootstrap" being
 * the right fix.
 */
export function isLaunchAgentLoaded(uid: number): boolean {
  if (process.platform !== "darwin") return false
  try {
    const result = spawnSync("launchctl", ["print", `gui/${uid}/${BRIDGE_LABEL}`], {
      encoding: "utf-8",
      stdio: ["ignore", "ignore", "ignore"],
    })
    return result.status === 0
  } catch {
    return false
  }
}

/** Read the local filesystem state into a snapshot. Never spawns the daemon. */
export function readStatusSnapshot(): StatusSnapshot {
  const sockExists = !IS_WIN && existsSync(SOCKET_PATH)
  let daemonPid: number | null = null
  let daemonAlive = false
  let transport = "unknown"
  if (existsSync(PID_PATH)) {
    try {
      const pidContent = readFileSync(PID_PATH, "utf-8").trim()
      const lines = pidContent.split("\n")
      daemonPid = parseInt(lines[0])
      transport = lines[1] || transportLabel()
      if (!isNaN(daemonPid)) {
        try { process.kill(daemonPid, 0); daemonAlive = true } catch { daemonAlive = false }
      }
    } catch {}
  }

  // Per-user runtime files, with the legacy /tmp files still detected so an
  // older running bridge is reported instead of declared missing.
  const BRIDGE_PID_PATH = bridgePidPathForDetection()
  const BRIDGE_SOCK_PATH = bridgeSocketPathForDetection()
  const LAUNCH_AGENT_PATH_USER = `${process.env.HOME || ""}/Library/LaunchAgents/com.interceptor.bridge.plist`
  const LAUNCH_AGENT_PATH_SYSTEM = "/Library/LaunchAgents/com.interceptor.bridge.plist"
  const userPlistPresent = !IS_WIN && existsSync(LAUNCH_AGENT_PATH_USER)
  const systemPlistPresent = !IS_WIN && existsSync(LAUNCH_AGENT_PATH_SYSTEM)
  const launchAgentInstalled = userPlistPresent || systemPlistPresent
  // Prefer the system plist when both exist — that's the pkg-install path,
  // and it's the path the user's hint needs to reference for bootstrap.
  const launchAgentPath = systemPlistPresent
    ? LAUNCH_AGENT_PATH_SYSTEM
    : (userPlistPresent ? LAUNCH_AGENT_PATH_USER : null)
  const launchAgentLoaded = launchAgentInstalled && process.getuid
    ? isLaunchAgentLoaded(process.getuid())
    : false
  const guiSession: GuiSession = !IS_WIN && process.getuid ? probeGuiSession(process.getuid()) : "unknown"
  const consoleOwner = guiSession === "absent" ? consoleUser() : null
  const bridgeSockExists = !IS_WIN && existsSync(BRIDGE_SOCK_PATH)
  let bridgePid: number | null = null
  let bridgeAlive = false
  if (existsSync(BRIDGE_PID_PATH)) {
    try {
      bridgePid = parseInt(readFileSync(BRIDGE_PID_PATH, "utf-8").trim())
      if (!isNaN(bridgePid)) {
        try { process.kill(bridgePid, 0); bridgeAlive = true } catch { bridgeAlive = false }
      }
    } catch {}
  }

  let mode: "browser-only" | "full" | "unknown"
  const nativeDesktop = process.platform === "win32" || process.platform === "linux"
    ? { binary: desktopProviderBinary() ?? null }
    : undefined
  if (nativeDesktop) {
    mode = nativeDesktop.binary ? "full" : "browser-only"
  } else if (launchAgentInstalled) {
    mode = "full"
  } else if (bridgeAlive) {
    mode = "unknown"
  } else {
    mode = "browser-only"
  }

  let skills: StatusSnapshot["skills"]
  try {
    const summary = skillsStatusSummary()
    if (summary.packDir) {
      skills = {
        packDir: summary.packDir,
        targets: summary.targets.map(t => ({ id: t.id, linked: t.linked, total: t.total })),
      }
    }
  } catch {
    // status must never fail because of skills probing
  }

  return {
    mode,
    daemon: daemonAlive,
    pid: daemonPid,
    socket: sockExists ? SOCKET_PATH : null,
    transport,
    bridge: bridgeAlive,
    bridgePid,
    bridgeSocket: bridgeSockExists ? BRIDGE_SOCK_PATH : null,
    launchAgentInstalled,
    launchAgentPath,
    launchAgentLoaded,
    guiSession,
    consoleUser: consoleOwner,
    nativeDesktop,
    skills,
  }
}

/**
 * Pure function — compute the bridge-section hint lines from a snapshot.
 * Extracted so it can be unit-tested without spawning launchctl. Called from
 * formatStatus. Returns [] when the bridge is healthy and nothing needs to
 * be said.
 */
export function computeBridgeHint(input: {
  bridge: boolean
  mode: StatusSnapshot["mode"]
  launchAgentInstalled: boolean
  launchAgentLoaded: boolean
  launchAgentPath: string | null
  guiSession?: GuiSession
  consoleUser?: string | null
  user?: string | null
  uid?: number | null
}): string[] {
  if (input.bridge) return []
  if (input.guiSession === "absent") {
    const [cause, remedy] = missingGuiSessionLines(input)
    return [`  hint: ${cause}`, `        ${remedy}`]
  }
  if (input.mode === "unknown") {
    // Bridge alive but plist file missing — handled by the caller already
    // (mode === "unknown" implies bridge is alive). Defensive default.
    return [
      "  note: bridge is alive but no LaunchAgent plist found at ~/Library/LaunchAgents/com.interceptor.bridge.plist or /Library/LaunchAgents/com.interceptor.bridge.plist.",
      "        Run 'interceptor upgrade --full' to install the LaunchAgent for persistence.",
    ]
  }
  if (input.launchAgentInstalled && !input.launchAgentLoaded) {
    const path = input.launchAgentPath ?? "/Library/LaunchAgents/com.interceptor.bridge.plist"
    return [
      `  hint: LaunchAgent plist is on disk at ${path} but is NOT bootstrapped into your gui/$(id -u) domain — the pkg postinstall's bootstrap call likely failed (common when the installer ran without an aqua-session ancestor).`,
      `        Fix: launchctl bootstrap gui/$(id -u) ${path}`,
      "        Then: launchctl kickstart gui/$(id -u)/com.interceptor.bridge",
      "        Or simpler: log out and back in — macOS auto-loads /Library/LaunchAgents/ at login.",
    ]
  }
  if (input.launchAgentInstalled && input.launchAgentLoaded) {
    return ["  hint: LaunchAgent is loaded but bridge is not running. Try: launchctl kickstart -k gui/$(id -u)/com.interceptor.bridge"]
  }
  // launchAgentInstalled === false, mode === "full" — shouldn't be reachable
  // (mode === "full" implies launchAgentInstalled), but kept for completeness.
  return []
}

/**
 * Detect the macOS system default browser via LaunchServices preferences.
 * Returns null on non-macOS or when detection fails. Best-effort — surfaces
 * "unknown" rather than throwing.
 */
export function detectMacOSDefaultBrowser():
  "chrome" | "brave" | "safari" | "firefox" | "other" | null {
  if (process.platform !== "darwin") return null
  try {
    // LaunchServices preferences live in a binary plist; convert to JSON.
    const home = process.env.HOME || ""
    const plistPath = `${home}/Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist`
    if (!existsSync(plistPath)) return null
    const result = spawnSync("plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf-8" })
    if (result.status !== 0 || !result.stdout) return null
    const data = JSON.parse(result.stdout) as { LSHandlers?: Array<Record<string, unknown>> }
    const handlers = data.LSHandlers || []
    const httpHandler = handlers.find(h =>
      h.LSHandlerURLScheme === "http" || h.LSHandlerContentType === "public.html"
    )
    const bundle = (httpHandler?.LSHandlerRoleAll as string) || ""
    const lower = bundle.toLowerCase()
    if (lower.includes("brave")) return "brave"
    if (lower.includes("google.chrome")) return "chrome"
    if (lower.includes("safari")) return "safari"
    if (lower.includes("firefox")) return "firefox"
    if (!bundle) return null
    return "other"
  } catch {
    return null
  }
}

// One source of truth for NMH manifest locations on macOS. Per user: the same
// browser set scripts/install.sh can configure. Used by `status` (presence)
// and `diagnose` (manifest-path vs running-binary mismatch detection).
const NMH_MANIFEST_FILE = "com.interceptor.host.json"
const NMH_BROWSER_DIRS: Record<string, string> = {
  "chrome":             "Google/Chrome",
  "brave":              "BraveSoftware/Brave-Browser",
  "chrome-beta":        "Google/Chrome Beta",
  "chrome-canary":      "Google/Chrome Canary",
  "chrome-dev":         "Google/Chrome Dev",
  "chrome-for-testing": "Google/ChromeForTesting",
  "edge":               "Microsoft Edge",
  "vivaldi":            "Vivaldi",
}

// Where the packages link it for every profile and every user (scripts/release/postinstall-*).
const NMH_SYSTEM_DIRS: Record<string, string> = {
  "chrome, every profile":             "Google/Chrome",
  "chrome-for-testing, every profile": "Google/ChromeForTesting",
  "chromium, every profile":           "Application Support/Chromium",
  "edge, every profile":               "Microsoft/Edge",
}

/** Every installed Interceptor NMH manifest: browser slug + manifest file path. */
export function installedNmhManifests(system = "/Library"): Array<{ browser: string; manifestFile: string }> {
  const user = `${process.env.HOME || ""}/Library/Application Support`
  return [
    ...Object.entries(NMH_BROWSER_DIRS).map(([browser, dir]) => ({ browser, manifestFile: `${user}/${dir}/NativeMessagingHosts/${NMH_MANIFEST_FILE}` })),
    ...Object.entries(NMH_SYSTEM_DIRS).map(([browser, dir]) => ({ browser, manifestFile: `${system}/${dir}/NativeMessagingHosts/${NMH_MANIFEST_FILE}` })),
  ].filter(m => existsSync(m.manifestFile))
}

/**
 * Detect which browsers have an Interceptor native messaging host manifest
 * installed in their per-user dir.
 */
export function detectConfiguredBrowsers(): ("chrome" | "brave")[] {
  return installedNmhManifests()
    .map(m => m.browser)
    .filter((b): b is "chrome" | "brave" => b === "chrome" || b === "brave")
}

/**
 * Format a status snapshot as text. Default = terse (matches today's output
 * for backwards compat with parsing scripts). Verbose adds per-line
 * annotations that explain what each layer is, plus the optional browser:
 * and extension: blocks.
 */
export function formatStatus(snap: StatusSnapshot, opts: { verbose?: boolean }): string {
  const lines: string[] = []
  const v = !!opts.verbose

  lines.push(`mode: ${snap.mode}`)
  lines.push("")

  // daemon block
  if (v) {
    lines.push(`daemon (long-lived host process bridging CLI and the browser extension): ${snap.daemon ? "running" : "not running"}`)
  } else {
    lines.push(`daemon: ${snap.daemon ? "running" : "not running"}`)
  }
  if (snap.pid) lines.push(`pid: ${snap.pid}`)
  // Only render the socket line on platforms that actually use a Unix socket.
  // On Windows the daemon is reached over TCP (transport: tcp:127.0.0.1:...),
  // so a "socket: not found" line next to "daemon: running" reads as a
  // contradiction to anything (or anyone) parsing this output. The transport
  // line below already reports the real connection path.
  const usesUnixSocket = snap.transport.startsWith("unix:")
  if (usesUnixSocket) {
    if (v) {
      lines.push(`socket (Unix socket the CLI uses to reach the daemon): ${snap.socket ?? "not found"}`)
    } else {
      lines.push(`socket: ${snap.socket ?? "not found"}`)
    }
  }
  if (v) {
    lines.push(`transport (how the CLI reaches the daemon): ${snap.transport}`)
  } else {
    lines.push(`transport: ${snap.transport}`)
  }

  // bridge block (only when in full or unknown mode)
  if (snap.nativeDesktop) {
    const native = snap.nativeDesktop
    lines.push("")
    lines.push(`desktop provider: ${native.binary ? "installed" : "not installed"}`)
    if (native.binary) {
      lines.push(`  binary: ${native.binary}`)
      lines.push(`  session provider: ${native.reachable === undefined ? "not probed (run 'interceptor status --verbose')" : native.reachable ? "reachable" : "unavailable"}`)
      if (native.version) lines.push(`  version: ${native.version}`)
      if (native.pid) lines.push(`  pid: ${native.pid}`)
      if (native.session) lines.push(`  session: ${native.session}`)
      if (native.error) lines.push(`  error${native.code ? ` (${native.code})` : ""}: ${native.error}`)
      lines.push("  operation support: interceptor desktop capabilities")
    }
  } else if (snap.mode !== "browser-only") {
    lines.push("")
    if (v) {
      lines.push(`bridge (separate macOS native automation bridge — only needed for 'interceptor macos *'): ${snap.bridge ? "running" : "not running"}`)
    } else {
      lines.push(`bridge: ${snap.bridge ? "running" : "not running"}`)
    }
    if (snap.bridgePid) lines.push(`  pid: ${snap.bridgePid}`)
    lines.push(`  socket: ${snap.bridgeSocket ?? "not found"}`)
    for (const line of computeBridgeHint({
      bridge: snap.bridge,
      mode: snap.mode,
      launchAgentInstalled: snap.launchAgentInstalled,
      launchAgentLoaded: snap.launchAgentLoaded,
      launchAgentPath: snap.launchAgentPath,
      guiSession: snap.guiSession,
      consoleUser: snap.consoleUser,
      user: currentUserName(),
      uid: typeof process.getuid === "function" ? process.getuid() : null,
    })) {
      lines.push(line)
    }
  } else if (!IS_WIN) {
    lines.push("")
    lines.push("To enable native macOS control:    interceptor upgrade --full")
  }

  // browser config block (#52) — verbose-only on macOS
  if (snap.browser) {
    lines.push("")
    if (v) {
      lines.push("browser (which browser the extension is installed into; whether system default matches):")
    } else {
      lines.push("browser:")
    }
    const cfg = snap.browser.configured.length === 0
      ? "(none — run scripts/install.sh and load the extension)"
      : snap.browser.configured.join(", ")
    lines.push(`  configured:     ${cfg}`)
    lines.push(`  system default: ${snap.browser.systemDefault ?? "unknown"}`)
    if (snap.browser.matches === true) {
      lines.push("  status:         ✓ matches")
    } else if (snap.browser.matches === false) {
      lines.push("  status:         ⚠ mismatch — URLs opened from other apps follow the OS default and bypass the interceptor extension.")
      lines.push("                  'interceptor open <url>' always lands in the configured browser, so 'interceptor' commands are unaffected.")
    }
  }

  // extension reachability block (#49) — verbose-only when daemon alive
  if (snap.contexts && snap.contexts.length > 0) {
    lines.push("")
    const multi = snap.contexts.length > 1
    for (const c of snap.contexts) {
      const label = multi ? ` [${c.contextId}]` : ""
      const copy = c.version ? ` (${c.installType === "normal" ? "store" : c.installType === "development" ? "unpacked" : "extension"} ${c.version})` : ""
      if (c.kind !== "extension") {
        lines.push(`${c.kind}${label}: connected`)
        continue
      }
      if (c.reachable) {
        lines.push(`extension${label}: reachable${copy}${v && !multi ? " (a content-script ping succeeded against an interceptor-group tab)" : ""}`)
      } else {
        lines.push(`extension${label}: not reachable${copy} — ${c.reason || "no tabs in interceptor group; run 'interceptor open <url>' to verify"}`)
      }
      const stale = staleWorkerLine(c.contextId, c.version, c.builtVersion)
      if (stale) lines.push(`  ${stale}`)
      lines.push(`  ${formatEvalMainLine(c.evalMain)}`)
    }
    if (multi) lines.push("  several browser contexts are connected: set INTERCEPTOR_CONTEXT=<id> once per lane, or pass --context <id>")
  } else if (snap.extension) {
    lines.push("")
    if (snap.extension.reachable) {
      lines.push(`extension: reachable${v ? " (a content-script ping succeeded against an interceptor-group tab)" : ""}`)
    } else if (snap.extension.probed) {
      lines.push(`extension: not reachable — ${snap.extension.reason || "no tabs in interceptor group; run 'interceptor open <url>' to verify"}`)
    } else {
      lines.push("extension: not probed (daemon not running)")
    }
  }

  // tab-lifecycle policy — verbose-only when extension reachable
  if (snap.tabLifecycle) {
    const lc = snap.tabLifecycle
    const action = lc.closeGroupWhenDone ? "delete whole groups after" : "close idle groups after"
    const idle = lc.idleCloseMinutes > 0 ? `${action} ${lc.idleCloseMinutes}m` : "idle-close off"
    lines.push(`tab lifecycle: reuse ${lc.reuse ? "on (named groups)" : "off"} · ${idle} (source: ${lc.source})`)
  }

  // skills adoption block — pack presence + per-runtime link counts
  if (snap.skills && snap.skills.targets.length > 0) {
    lines.push("")
    if (v) {
      lines.push("skills (Interceptor skill packs linked into AI runtimes — see 'interceptor skills status'):")
    } else {
      lines.push("skills:")
    }
    for (const t of snap.skills.targets) {
      const mark = t.linked === t.total ? "✓" : "⚠"
      lines.push(`  ${mark} ${t.id}: ${t.linked}/${t.total} linked`)
    }
    if (snap.skills.targets.some(t => t.linked < t.total)) {
      lines.push("  hint: interceptor skills adopt")
    }
  }

  if (!snap.daemon) {
    lines.push("")
    lines.push("hint: run any interceptor command and the daemon will auto-start.")
    lines.push("ensure Chrome/Brave has the Interceptor extension loaded for browser control.")
  }

  return lines.join("\n")
}

/** JSON shape for `--json` mode. Stable contract for parsing scripts. */
export function snapshotToJson(snap: StatusSnapshot): Record<string, unknown> {
  const base: Record<string, unknown> = {
    mode: snap.mode,
    daemon: snap.daemon,
    pid: snap.pid,
    socket: snap.socket,
    transport: snap.transport,
    bridge: snap.bridge,
    bridgePid: snap.bridgePid,
    bridgeSocket: snap.bridgeSocket,
    launchAgentInstalled: snap.launchAgentInstalled,
    launchAgentPath: snap.launchAgentPath,
    launchAgentLoaded: snap.launchAgentLoaded,
    guiSession: snap.guiSession,
    consoleUser: snap.consoleUser,
  }
  if (snap.browser) base.browser = snap.browser
  if (snap.extension) base.extension = snap.extension
  if (snap.contexts) base.contexts = snap.contexts
  if (snap.tabLifecycle) base.tabLifecycle = snap.tabLifecycle
  if (snap.skills) base.skills = snap.skills
  if (snap.nativeDesktop) base.nativeDesktop = snap.nativeDesktop
  return base
}
