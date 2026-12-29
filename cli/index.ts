import { format } from "node:util"
import { HELP, shortHelp, fullHelp, helpForCommand } from "./help"
import { detectSurfaces, SURFACE_UPGRADE_HINT } from "./lib/surfaces"
import { runSkillsCommand, maybeEmitSkillsHint } from "./commands/skills"
import { runManifestCommand } from "./manifest"
import { parseTabFlag, resolveContextId, resolveGroupScope, parseGroupColorFlag } from "./parse"
import { explainInvalidRef, formatState, formatTabs, formatCookies, formatFind, formatResult, printResult } from "./format"
import { sendCommand, sendCommandWs, setGlobalGroup, setGlobalFrame, deferDaemonStartup, probeContexts, type DaemonResult, type DaemonResponse, type Action } from "./transport"
import { UPLOAD_CHUNK_B64_BYTES } from "../shared/platform"
import { readDefaultContext, setDefaultContext, userConfigPath } from "../shared/user-config"
import { writeFileSync } from "node:fs"
import { chunkBase64 } from "../shared/upload"
import { fromPassive, writeExport, type PassiveNetEntry, type ExportFormat } from "../shared/exports"
import {
  attachMonitorTaskSource,
  markMonitorTaskSourceAttachFailed,
  resolveOrCreateMonitorTask,
} from "../shared/monitor-tasks"
import { ensureDaemon, startDaemon } from "./daemon-spawn"
import { parseStateCommand } from "./commands/state"
import { parseActionsCommand } from "./commands/actions"
import { parsePowerCommand, runDelegateCommand } from "./commands/power"
import { parseNavigationCommand } from "./commands/navigation"
import { parseTabsCommand } from "./commands/tabs"
import { parseNetworkCommand, headerRuleWarning } from "./commands/network"
import { parseCaptureArgs, runCapture } from "./net-capture"
import type { CaptureReply } from "../shared/net-capture"
import { parseScreenshotCommand, writeTempScreenshot } from "./commands/screenshot"
import { parseDataCommand } from "./commands/data"
import { parseMetaCommand } from "./commands/meta"
import { parseEvalCommand, evalCutMessage } from "./commands/eval"
import { parseSaveCommand } from "./commands/save"
import { parseBrandCommand } from "./commands/brand"
import { parseGroupCommand, listExtensionContextIds, runGroupAcrossContexts, markOwnGroup } from "./commands/group"
import { parseGroupPruneOptions, runGroupPrune } from "./commands/group-prune"
import { parseBatchCommand } from "./commands/batch"
import { otherSessionMessage, parseMonitorCommand } from "./commands/monitor"
import { parseSceneCommand } from "./commands/scene"
import { parseSseCommand } from "./commands/sse"
import { parseBrowserCommand } from "./commands/browser"
import { runCompoundCommand, webSearchQuery, webSearchTimeout } from "./commands/compound"
import { runOverride } from "./commands/override"
import { runMacosCommand } from "./commands/macos"
import { runDesktopCommand } from "./commands/desktop"
import { desktopProviderBinary } from "../shared/desktop-provider"
import { runIosCommand } from "./commands/ios"
import { runUpgradeCommand } from "./commands/upgrade"
import { runInitCommand } from "./commands/init"
import { runResearchCommand } from "./commands/research"
import { keepaliveHint, runDiagnoseCommand, staleExtensionHint } from "./commands/diagnose"
import { unprovenLine } from "./lib/status-renderer"
import { installTypeLabel } from "../shared/extension-identity"
import { runExtensionsCommand } from "./commands/extensions"
import { runDaemonCommand } from "./commands/daemon"
import { VERSION, BUILD_SHA, BUILD_DATE } from "./version"
import { buildFilteredArgs, parseFrameFlag } from "./global-flags"
import { normalizeArgsSplit, flagBundleHint, expandFlagBundles } from "./normalize"
import { runVerify } from "./commands/verify"
import { runScript } from "./commands/run"
import { trustedSelectorError } from "./commands/flags"

// console.log must not be used for CLI output: Bun's console.log writer
// silently drops everything past 64 KiB at exit when stderr and stdout share
// one pipe (`2>&1`) and a stderr write (our transport trace line) precedes the
// payload — on Bun 1.3.11 and 1.3.14, interpreted and compiled, any size.
// process.stdout.write does not exhibit this, so route every console.log in
// the process through it. console.error stays native: stderr payloads are
// always smaller than the 64 KiB pipe buffer and never at risk.
console.log = (...args: unknown[]): void => {
  process.stdout.write(format(...args) + "\n")
}

// Command → module routing
const STATE_CMDS = new Set(["state", "tree", "diff", "find", "text", "html"])
const ACTION_CMDS = new Set(["click", "type", "select", "focus", "blur", "hover", "drag", "upload", "dblclick", "rightclick", "check", "keys", "click-at", "what-at", "regions"])
const NAV_CMDS = new Set(["navigate", "back", "forward", "scroll", "wait", "wait-stable", "wait_for"])
const TAB_CMDS = new Set(["tabs", "tab", "window", "frames", "session"])
const PRETTY_TYPES = new Set(["get_state", "tab_list", "cookies_get", "find_element", "frames_find"])
const NET_CMDS = new Set(["network", "net", "headers"])
const SS_CMDS = new Set(["screenshot", "canvas", "capture", "ocr"])
const DATA_CMDS = new Set(["cookies", "storage", "history", "bookmarks", "downloads", "clear", "clipboard"])
const META_CMDS = new Set(["status", "reload", "meta", "links", "images", "forms", "info", "page_info", "query", "exists", "count", "table", "attr", "style", "events", "notify", "sessions", "capabilities", "modals", "panels"])
const EVAL_CMDS = new Set(["eval"])
const SAVE_CMDS = new Set(["save"])
const BRAND_CMDS = new Set(["brand"])
const GROUP_CMDS = new Set(["group"])
const BATCH_CMDS = new Set(["batch", "raw"])
const MONITOR_CMDS = new Set(["monitor"])
const POWER_CMDS = new Set(["keepawake", "idle"])
const DELEGATE_CMDS = new Set(["delegate"])
const SCENE_CMDS = new Set(["scene"])
const SSE_CMDS = new Set(["sse"])
const BROWSER_CMDS = new Set(["browser"])
const COMPOUND_CMDS = new Set(["open", "read", "act", "inspect", "websearch", "search"])
const OVERRIDE_CMDS = new Set(["override"])
const MACOS_CMDS = new Set(["macos"])
const DESKTOP_CMDS = new Set(["desktop"])
const IOS_CMDS = new Set(["ios"])
const UPDATE_CMDS = new Set(["update"])
const UPGRADE_CMDS = new Set(["upgrade"])
const INIT_CMDS = new Set(["init"])
const RESEARCH_CMDS = new Set(["research"])
const DIAGNOSE_CMDS = new Set(["diagnose"])
const EXTENSIONS_CMDS = new Set(["extensions"])
const DAEMON_CMDS = new Set(["daemon"])
const SKILLS_CMDS = new Set(["skills"])
const MANIFEST_CMDS = new Set(["manifest"])
const MCP_CMDS = new Set(["mcp"])
const SETUP_CMDS = new Set(["setup"])
// Verify (D12) and run (D13). Both start the daemon themselves only when a step needs it.
const VERIFY_CMDS = new Set(["verify"])
const RUN_CMDS = new Set(["run"])
// The voice loop: hold the talk key, speak, and the person's own agent acts through Interceptor.
const LIVE_CMDS = new Set(["live"])
const MACRO_CMDS = new Set(["macro"])
// The subcommands that need the daemon started. A pause or a stop also reaches a run by itself; the rest only read and write macro files.
const MACRO_DAEMON_SUBCOMMANDS = new Set(["run", "status", "record"])

// Commands that don't require a daemon connection (or, in init's case,
// bootstrap it themselves rather than relying on the pre-dispatch auto-spawn).
// `research` prints guidance / manages an on-disk ledger — no browser, no daemon.
// `diagnose` reads local state + optionally probes the daemon — never auto-spawns.
const NO_DAEMON = new Set(["status", "help", "events", "delegate", "session", "upgrade", "init", "research", "extensions", "skills", "manifest", "diagnose", "mcp", "setup", "daemon", "verify", "run"])

// Every command the CLI dispatches. Used to reject unknown commands
// before any daemon-spawning side effect runs.
const ALL_KNOWN_CMDS = new Set<string>([
  ...STATE_CMDS, ...ACTION_CMDS, ...NAV_CMDS, ...TAB_CMDS, ...NET_CMDS,
  ...SS_CMDS, ...DATA_CMDS, ...META_CMDS, ...EVAL_CMDS,
  ...SAVE_CMDS, ...BRAND_CMDS, ...GROUP_CMDS, ...BATCH_CMDS, ...MONITOR_CMDS, ...SCENE_CMDS, ...SSE_CMDS,
  ...COMPOUND_CMDS, ...OVERRIDE_CMDS, ...MACOS_CMDS, ...DESKTOP_CMDS, ...IOS_CMDS,
  ...UPDATE_CMDS, ...UPGRADE_CMDS, ...INIT_CMDS, ...RESEARCH_CMDS, ...EXTENSIONS_CMDS,
  ...SKILLS_CMDS, ...MANIFEST_CMDS, ...DIAGNOSE_CMDS, ...MCP_CMDS, ...SETUP_CMDS, ...DAEMON_CMDS,
  ...POWER_CMDS, ...DELEGATE_CMDS, ...BROWSER_CMDS, ...VERIFY_CMDS, ...RUN_CMDS, ...LIVE_CMDS, ...MACRO_CMDS,
  "help", "contexts",
])

// Monitor subcommands that are handled locally (no daemon needed)
const MONITOR_LOCAL_SUBCOMMANDS = new Set(["tail", "list", "export", "task", "repair"])

function unwrapResult(response: DaemonResponse): DaemonResult {
  return response.result
}

async function main() {
  // A flag bundle the shell passed as one word is split when that is unambiguous.
  const bundles = expandFlagBundles(process.argv.slice(2))
  const args = bundles.args
  for (const word of bundles.split) console.error(`note: split '${word}' into separate flags (the shell passed them as one word; in zsh write \${=VAR})`)
  const optionTerminator = args.indexOf("--")
  const globalArgs = optionTerminator === -1 ? args : args.slice(0, optionTerminator)
  const jsonMode = globalArgs.includes("--json")
  // Screenshot responses can carry tens-to-hundreds of KB of base64
  // dataUrl payloads. Native-messaging port-based responses for that size
  // are unreliable on Brave/Chromium (messages are silently dropped despite
  // the documented 1MB native-messaging limit). The WebSocket transport does
  // not exhibit this issue, so we auto-route screenshot through it.
  const isScreenshotCmd = args[0] === "screenshot"
  const isSaveCmd = args[0] === "save"
  // `save` streams bytes over the WebSocket binary-framing protocol and cannot
  // be delivered over the native-messaging / unix-socket path (that path mangles
  // the action payload, e.g. "Unexpected token 'new'"). It therefore always
  // routes over WS — a stray --no-ws would otherwise produce a confusing parse
  // error. Screenshot still honors --no-ws as an escape hatch.
  // issue #244: a secret-bearing action resolves inside the daemon's IPC handler,
  // so it never takes the WebSocket lane.
  const carriesSecret = args.includes("--secret") || (["macos", "desktop"].includes(args[0]) && (args[1] === "secret" || args[1] === "sudo" || args[1] === "authdialog"))
  const useWs = !carriesSecret && (globalArgs.includes("--ws") || isSaveCmd || (isScreenshotCmd && !globalArgs.includes("--no-ws")))
  const anyTab = globalArgs.includes("--any-tab")
  // `macro record start --tab front` names the tab someone is looking at, not an id.
  const [family, operation] = globalArgs.includes("macro") ? normalizeArgsSplit(buildFilteredArgs(args)).argv : []
  const frontTab = family === "macro" && operation === "record" && globalArgs[globalArgs.indexOf("--tab") + 1] === "front"
  const globalTabId = frontTab ? undefined : parseTabFlag(globalArgs)
  const globalContextId = resolveContextId(globalArgs)
  // Explicit or automatic session scope is injected into every outgoing
  // action at the transport choke point, covering simple, compound, and loop paths.
  const groupScope = resolveGroupScope(args)
  setGlobalGroup(groupScope.label, parseGroupColorFlag(globalArgs), groupScope.soft)

  // Build filtered args (strip global flags). Native surfaces retain nested
  // command-local JSON payload flags such as `macos translate batch --json`.
  let filtered = buildFilteredArgs(args)
  if (!["macos", "desktop", "ios"].includes(filtered[0])) setGlobalFrame(parseFrameFlag(globalArgs))

  // progressive disclosure. Bare invocation and `help` print the
  // concise tier-0 card; `help <cmd>` prints one command's contract; `help
  // --all` prints the exhaustive reference filtered to installed surfaces.
  // `macos help [sub]` reads like `ios help` and failed as an unknown subcommand.
  if (filtered[0] === "macos" && filtered[1] === "help") filtered = ["help", "macos", ...filtered.slice(2)]
  if (filtered.length === 0 || filtered[0] === "help") {
    const helpArg = filtered[1]
    if (helpArg && !helpArg.startsWith("-")) {
      // `help macos tree` narrows to one sub-verb; `help <verb>` alone keeps
      // the whole verb's block.
      const subArg = filtered[2] && !filtered[2].startsWith("-") ? filtered[2] : undefined
      const sub = helpForCommand(helpArg, subArg)
      if (sub) {
        console.log(sub)
      } else {
        const topic = subArg ? `${helpArg} ${subArg}` : helpArg
        console.error(`error: no help for '${topic}'. Run 'interceptor help' for the command map or 'interceptor help --all' for the full reference.`)
        process.exit(1)
      }
    } else if (filtered.includes("--all")) {
      console.log(fullHelp(detectSurfaces(args)))
    } else {
      console.log(shortHelp(detectSurfaces(args)))
    }
    return
  }

  // --version / -V short-circuit. Runs before any daemon-spawn side effect.
  if (filtered[0] === "--version" || filtered[0] === "-V") {
    if (jsonMode) {
      console.log(JSON.stringify({
        name: "interceptor",
        version: VERSION,
        sha: BUILD_SHA,
        buildDate: BUILD_DATE,
      }))
    } else {
      console.log(`interceptor ${VERSION} (${BUILD_SHA}, ${BUILD_DATE})`)
    }
    return
  }

  const cmd = filtered[0]
  const filteredOptionTerminator = filtered.indexOf("--")
  const commandOptions = filtered.slice(1, filteredOptionTerminator === -1 ? filtered.length : filteredOptionTerminator)

  // rewrite argv to [cmd, ...positionals, ...flags] so flag
  // position never changes meaning (e.g. `open --text-only <url>` used to
  // create a tab whose URL was literally "--text-only"). macos/ios pass
  // through untouched — see cli/normalize.ts. positionalCount marks where the
  // positional span ends so text-sweeping parsers (type) never ingest flags.
  const normalized = ALL_KNOWN_CMDS.has(cmd) ? normalizeArgsSplit(filtered) : { argv: filtered, positionalCount: 0 }
  filtered = normalized.argv

  // Per-command --help / -h short-circuit. `interceptor open --help` prints
  // the open-specific help block; `interceptor --help` (no command) falls
  // back to the full HELP. Runs before any daemon-spawn side effect.
  if (cmd === "--help" || cmd === "-h" || commandOptions.includes("--help") || commandOptions.includes("-h")) {
    // Bare `interceptor --help` (no command) prints the tier-0 card.
    if (cmd.startsWith("-")) {
      console.log(shortHelp(detectSurfaces(args)))
      return
    }
    // `macos click --help` printed the whole 14,718-byte macOS page for every
    // sub-verb; `help macos click` already had the slice.
    const nativeSub = filtered[1]
    if ((cmd === "macos" || cmd === "desktop") && nativeSub && !nativeSub.startsWith("-") && nativeSub !== "cdp" && nativeSub !== "runtime") {
      const page = helpForCommand(cmd, nativeSub)
      if (page) { console.log(page); return }
    }
    if (cmd === "macos" && (filtered[1] === "cdp" || filtered[1] === "runtime")) {
      await runMacosCommand(filtered, { jsonMode, useWs, globalTabId, contextId: globalContextId })
      return
    }
    if (cmd === "ios") {
      await runIosCommand(filtered, { jsonMode, contextId: globalContextId })
      return
    }
    if (cmd === "extensions") {
      runExtensionsCommand(filtered, jsonMode)
      return
    }
    const sub = helpForCommand(cmd)
    if (sub) {
      console.log(sub)
    } else {
      console.log(shortHelp(detectSurfaces(args)))
    }
    return
  }

  const selectorError = trustedSelectorError(cmd, filtered.slice(normalized.positionalCount + 1))
  if (selectorError) { console.error(selectorError); process.exit(1) }

  if (!ALL_KNOWN_CMDS.has(cmd)) {
    const suggestion = new Map([
      ["snapshot", "read"], ["nav", "open <url>"], ["goto", "open <url>"], ["browse", "open <url>"],
      ["press", "keys"], ["fill", "type"], ["eval_js", "eval"], ["evaluate", "eval"],
    ]).get(cmd)
    const hint = suggestion ? ` Use 'interceptor ${suggestion}'.` : ""
    console.error(`error: unknown command '${cmd}'.${hint} Run 'interceptor help' for usage.${flagBundleHint(cmd)}`)
    process.exit(1)
  }

  if (cmd === "net" && filtered[1] === "capture") {
    const tab = globalArgs[globalArgs.indexOf("--tab") + 1]
    if (!globalTabId || !Number.isSafeInteger(globalTabId) || !/^\d+$/.test(tab) ||
        globalArgs.indexOf("--tab") !== globalArgs.lastIndexOf("--tab") ||
        anyTab || parseFrameFlag(globalArgs) !== undefined) {
      throw new Error("net capture requires one --tab <managed tab ID> and the top document (no --frame or --any-tab)")
    }
    const options = parseCaptureArgs(filtered.slice(2))
    if (!useWs) await ensureDaemon()
    const controller = new AbortController()
    const cancel = () => controller.abort()
    process.on("SIGINT", cancel)
    process.on("SIGTERM", cancel)
    try {
      const send = useWs ? sendCommandWs : sendCommand
      const data = await runCapture(options, async request => {
        const { result } = await send({ type: "net_capture", request }, globalTabId, globalContextId)
        if (!result.success) throw new Error(result.error || "Capture failed")
        if (result.tabId !== globalTabId) throw new Error("Capture tab changed")
        return result.data as CaptureReply
      }, controller.signal, () => console.error(`Capture ready on tab ${globalTabId}. Trigger the request now.`))
      printResult({ success: true, data }, jsonMode)
    } finally {
      process.off("SIGINT", cancel)
      process.off("SIGTERM", cancel)
    }
    return
  }
  if (cmd === "net" && filtered.slice(1 + normalized.positionalCount).some(arg =>
    ["--domain", "--mime", "--max-bytes", "--timeout"].includes(arg))) {
    throw new Error("These selectors and limits require net capture. See interceptor help net capture.")
  }

  // `websearch` validation happens before daemon auto-spawn so a malformed
  // invocation has no browser or process side effects. The retained `search`
  // alias uses the identical parser and lifecycle.
  if ((cmd === "websearch" || cmd === "search") && !webSearchQuery(filtered, normalized.positionalCount)) {
    console.error(`error: interceptor ${cmd} requires a non-empty query. Usage: interceptor ${cmd} "<query>"`)
    process.exit(1)
  }
  if ((cmd === "websearch" || cmd === "search") && webSearchTimeout(filtered, normalized.positionalCount) === null) {
    console.error("error: --timeout must be a non-negative integer")
    process.exit(1)
  }

  // Retained only for older clients. Reject before surface detection or daemon
  // startup so this unsupported path can never prompt for or transport a password.
  if (cmd === "ios" && filtered[1] === "login") {
    await runIosCommand(filtered, { jsonMode, contextId: globalContextId })
    return
  }

  // fail fast (before any daemon spawn) when a surface is not
  // part of this install. Override with --all-surfaces / INTERCEPTOR_ALL_SURFACES.
  if (MACOS_CMDS.has(cmd) || IOS_CMDS.has(cmd) || (UPDATE_CMDS.has(cmd) && process.platform === "darwin")) {
    const surfaces = detectSurfaces(args)
    const available = IOS_CMDS.has(cmd) ? surfaces.ios : surfaces.macos
    if (!available) {
      console.error(`error: ${SURFACE_UPGRADE_HINT}`)
      process.exit(1)
    }
  }

  // one rate-limited stderr hint when installed skill packs are
  // not linked into detected AI runtimes (fires after installs and updates).
  if (cmd !== "skills" && cmd !== "manifest" && cmd !== "setup") maybeEmitSkillsHint(args)

  let needsDaemon = !NO_DAEMON.has(cmd)
  // Windows/Linux desktop verbs go straight to the native provider; secret and cdp are served by the daemon.
  if (cmd === "desktop" && process.platform !== "darwin" && !["secret", "cdp"].includes(filtered[1] ?? "") && !filtered.includes("--secret")) needsDaemon = false
  if (UPDATE_CMDS.has(cmd) && process.platform !== "darwin") {
    needsDaemon = false
  }
  if (MACRO_CMDS.has(cmd) && !MACRO_DAEMON_SUBCOMMANDS.has(filtered[1] ?? "")) needsDaemon = false
  if (cmd === "monitor" && filtered[1] && MONITOR_LOCAL_SUBCOMMANDS.has(filtered[1])) {
    needsDaemon = false
  }
  if (cmd === "monitor" && (filtered[1] === "status" || filtered[1] === "stop") && filtered.includes("--task")) {
    needsDaemon = false
  }

  if (needsDaemon && !useWs) {
    const cdp = (cmd === "macos" || cmd === "desktop") && filtered[1] === "cdp"
    if (cdp || ["ios", "window", "contexts", "sessions"].includes(cmd)) deferDaemonStartup(ensureDaemon)
    else await ensureDaemon()
  }

  if (VERIFY_CMDS.has(cmd)) {
    process.exitCode = await runVerify(filtered, { jsonMode, tabId: globalTabId, contextId: globalContextId, anyTab, startDaemon })
    return
  }
  if (RUN_CMDS.has(cmd)) {
    process.exitCode = await runScript(filtered, args, { jsonMode })
    return
  }
  if (MACRO_CMDS.has(cmd)) {
    try {
      // Loaded on demand, like live: no other command needs it.
      const { runMacroCommand } = await import("./commands/macro")
      process.exitCode = await runMacroCommand(filtered, args, { jsonMode })
    } catch (err) {
      if (jsonMode) console.log(JSON.stringify({ success: false, error: (err as Error).message }))
      console.error(`error: ${(err as Error).message}`)
      process.exitCode = 1
    }
    return
  }

  // Dispatch to command module
  let action: { type: string; [key: string]: unknown } | null

  if (UPDATE_CMDS.has(cmd)) {
    const args=filtered.length>1?filtered.slice(1):["check"]
    // A Windows browser-only install ships no native provider (only Full has interceptor-desktop.exe),
    // so it gets the signed-installer guidance instead of a provider error.
    if (process.platform === "win32" && !desktopProviderBinary()) {
      const msg = {
        message: "Windows updates ship as a signed installer — download the latest Interceptor-Browser-<version>-windows-<arch>.exe and run Setup (upgrades preserve the install directory; downgrades are refused).",
        releases: "https://github.com/Hacker-Valley-Media/Interceptor/releases",
      }
      console.log(jsonMode ? JSON.stringify({ success: true, data: msg }, null, 2) : `${msg.message}\n${msg.releases}`)
      return
    }
    if(process.platform==='darwin')await runMacosCommand(["macos","update",...args],{jsonMode,useWs,globalTabId,contextId:globalContextId})
    else await runDesktopCommand(["desktop","update",...args],{jsonMode,useWs,globalTabId,contextId:globalContextId})
    return
  }

  if (MACOS_CMDS.has(cmd)) {
    await runMacosCommand(filtered, { jsonMode, useWs, globalTabId, contextId: globalContextId })
    return
  }

  if (DESKTOP_CMDS.has(cmd)) {
    await runDesktopCommand(filtered, { jsonMode, useWs, globalTabId, contextId: globalContextId })
    return
  }

  if (IOS_CMDS.has(cmd)) {
    await runIosCommand(filtered, { jsonMode, contextId: globalArgs.includes("--context") ? globalContextId : undefined, defaultContextId: globalContextId })
    return
  }

  if (MCP_CMDS.has(cmd)) {
    // Dynamic import keeps the MCP SDK out of the hot path for every other verb.
    const { runMcpCommand } = await import("./commands/mcp")
    await runMcpCommand(filtered, { jsonMode })
    return
  }

  if (SETUP_CMDS.has(cmd)) {
    const { runSetupCommand } = await import("./commands/setup")
    process.exitCode = runSetupCommand(filtered, jsonMode)
    return
  }

  if (LIVE_CMDS.has(cmd)) {
    // Loaded on demand: the harness adapters are only needed by this one command.
    const { runLiveCommand } = await import("./commands/live")
    process.exit(await runLiveCommand(filtered, { jsonMode }))
  }

  if (UPGRADE_CMDS.has(cmd)) {
    await runUpgradeCommand(filtered)
    return
  }

  if (INIT_CMDS.has(cmd)) {
    await runInitCommand(filtered, jsonMode)
    return
  }

  if (RESEARCH_CMDS.has(cmd)) {
    await runResearchCommand(filtered, jsonMode)
    return
  }

  if (DIAGNOSE_CMDS.has(cmd)) {
    if (filtered[1] === "extension") {
      const { runExtensionRepairCommand } = await import("./lib/extension-repair")
      await runExtensionRepairCommand(filtered.slice(2), jsonMode)
      return
    }
    await runDiagnoseCommand(jsonMode, globalContextId)
    return
  }

  if (EXTENSIONS_CMDS.has(cmd)) {
    runExtensionsCommand(filtered, jsonMode)
    return
  }

  if (DAEMON_CMDS.has(cmd)) {
    await runDaemonCommand(filtered, jsonMode)
    return
  }

  if (SKILLS_CMDS.has(cmd)) {
    runSkillsCommand(filtered, jsonMode)
    return
  }

  if (MANIFEST_CMDS.has(cmd)) {
    runManifestCommand(args)
    return
  }

  if (cmd === "contexts") {
    try {
      // A default the person names, used only when a
      // call names no context and several contexts are connected.
      if (filtered[1] === "default") {
        const name = filtered[2] && !filtered[2].startsWith("--") ? filtered[2] : undefined
        if (filtered.includes("--clear")) {
          setDefaultContext(undefined)
          console.log(jsonMode ? JSON.stringify({ defaultContext: null, path: userConfigPath() }) : "default context cleared")
          return
        }
        if (!name) {
          const current = readDefaultContext()
          console.log(jsonMode
            ? JSON.stringify({ defaultContext: current ?? null, path: userConfigPath() })
            : current ? `default context: ${current} (${userConfigPath()})` : "no default context set; set one with: interceptor contexts default <name>")
          return
        }
        setDefaultContext(name)
        const connected = await sendCommand({ type: "contexts" }, undefined, undefined).catch(() => null)
        const ids = Array.isArray(connected?.result.data) ? (connected!.result.data as Array<string | { contextId: string }>).map(e => typeof e === "string" ? e : e.contextId) : []
        if (jsonMode) console.log(JSON.stringify({ defaultContext: name, path: userConfigPath(), connected: ids.includes(name) }))
        else {
          console.log(`default context set to '${name}' (${userConfigPath()}); it is used when a command names no context and several are connected`)
          if (!ids.includes(name)) console.error(`warning: '${name}' is not connected right now (connected: ${ids.join(", ") || "none"})`)
        }
        return
      }
      // `contexts open [<id>]`: a context drops when its browser profile closes
      // (the profile's last window went). Find that profile, open it, and wait
      // until the context connects again.
      if (filtered[1] === "open") {
        const { runContextsOpen } = await import("./lib/context-profiles")
        // The first ask starts the daemon if needed; the polls after it use the
        // quiet probe, since sendCommand traces every request on a terminal.
        let asked = false
        process.exitCode = await runContextsOpen(filtered.slice(2), jsonMode, globalContextId, async (timeoutMs) => {
          if (asked) {
            // Never past the caller's deadline: waitForContext passes the time it has left.
            const ids = await probeContexts(Math.min(1_500, timeoutMs ?? 1_500))
            if (!ids) throw new Error("the daemon did not answer")
            return ids
          }
          asked = true
          const response = await sendCommand({ type: "contexts" }, undefined, undefined)
          const data = Array.isArray(response.result.data) ? response.result.data as Array<string | { contextId: string }> : []
          return data.map(e => typeof e === "string" ? e : e.contextId)
        })
        return
      }
      // `contexts rename <name>`: give the targeted extension copy a context
      // name (what the popup does). Needed once after the store-key switch,
      // which gave unpacked copies a new ID and therefore fresh storage.
      if (filtered[1] === "rename") {
        const name = filtered[2]
        if (!name || name.startsWith("--")) {
          console.error("error: usage: interceptor contexts rename <new-name> [--context <current-id>]")
          process.exit(1)
        }
        const response = await sendCommand({ type: "context_set", name }, undefined, globalContextId)
        if (!response.result.success) {
          console.error(`error: ${response.result.error || "context rename failed"}`)
          // An extension older than context_set (pre-0.25.0, including the
          // store copy until the store carries this version) answers
          // "unknown action type"; name the copy-specific fix as the generic
          // action path does.
          if (typeof response.result.error === "string" && response.result.error.startsWith("unknown action type:")) {
            process.stderr.write(`${await staleExtensionHint(VERSION, globalContextId)}\n`)
          }
          process.exit(1)
        }
        console.log(jsonMode
          ? JSON.stringify(response.result.data)
          : `context renamed to '${name}'; it re-registers under that name within a second (verify: interceptor contexts)`)
        return
      }
      const unknown = filtered.slice(1).find(word => !word.startsWith("-"))
      if (unknown) {
        console.error(`error: unknown contexts verb '${unknown}'. Use contexts [--verbose], default, rename or open.`)
        process.exit(1)
      }
      const verbose = filtered.includes("--verbose")
      const response = await sendCommand({ type: "contexts", ...(verbose ? { verbose: true } : {}) }, undefined, undefined)
      const result = response.result
      if (!result.success) {
        console.error(`error: ${result.error || "failed to list browser contexts"}`)
        process.exit(1)
      }
      if (verbose) {
        // Plain ids stay the default contract; --verbose adds kind, version,
        // which copy (store/unpacked), the extension id, and the transports.
        type Entry = { contextId: string; kind?: string; version?: string; extensionId?: string; installType?: string; native?: boolean; proven?: boolean }
        const list: Entry[] = (Array.isArray(result.data) ? result.data as Array<string | Entry> : [])
          .map(e => typeof e === "string" ? { contextId: e, kind: "extension" } : e)
        if (jsonMode) {
          console.log(JSON.stringify(list))
        } else if (list.length === 0) {
          console.log("no browser contexts connected")
        } else {
          for (const c of list) {
            const parts = [c.contextId, c.kind ?? "extension"]
            if (c.version) parts.push(c.version)
            if (c.installType) parts.push(installTypeLabel(c.installType))
            if (c.extensionId) parts.push(c.extensionId)
            if ((c.kind ?? "extension") === "extension" && (c.installType || c.extensionId)) parts.push(c.native ? "ws+native" : "ws")
            const unproven = unprovenLine(c.contextId, c.proven)
            console.log(parts.join("  ") + (unproven ? `\n  ${unproven}` : ""))
          }
        }
        return
      }
      const ids = Array.isArray(result.data) ? result.data as string[] : []
      if (jsonMode) {
        console.log(JSON.stringify(ids))
      } else if (ids.length === 0) {
        console.log("no browser contexts connected")
      } else {
        ids.forEach(id => console.log(id))
      }
    } catch (err) {
      console.error(`error: ${(err as Error).message}`)
      process.exit(1)
    }
    return
  }

  if (COMPOUND_CMDS.has(cmd)) {
    await runCompoundCommand(cmd, filtered, { jsonMode, useWs, globalTabId, anyTab, contextId: globalContextId, positionalCount: normalized.positionalCount })
    return
  }

  if (OVERRIDE_CMDS.has(cmd)) {
    await runOverride(filtered, { jsonMode, useWs, globalTabId, contextId: globalContextId })
    return
  }

  if (DELEGATE_CMDS.has(cmd)) {
    await runDelegateCommand(filtered, jsonMode)
    return
  }

  if (STATE_CMDS.has(cmd))       action = parseStateCommand(filtered)
  else if (ACTION_CMDS.has(cmd)) action = parseActionsCommand(filtered, normalized.positionalCount)
  else if (NAV_CMDS.has(cmd))    action = parseNavigationCommand(filtered)
  else if (TAB_CMDS.has(cmd)) {
    action = await parseTabsCommand(filtered)
    // `window new --tab <id>`: give that tab a window instead of opening a new page.
    if (action?.type === "window_create" && globalTabId !== undefined && !action.url) action.moveTabId = globalTabId
  }
  else if (NET_CMDS.has(cmd)) {
    action = parseNetworkCommand(filtered)
    // A rule for every site broke sign-ins on unrelated sites more than once; say what it reaches.
    const warning = headerRuleWarning(action)
    if (warning) console.error(warning)
  }
  else if (SS_CMDS.has(cmd))     action = parseScreenshotCommand(filtered, normalized.positionalCount)
  else if (DATA_CMDS.has(cmd))   action = parseDataCommand(filtered, normalized.positionalCount)
  else if (META_CMDS.has(cmd))   action = await parseMetaCommand(filtered, jsonMode, globalContextId)
  else if (EVAL_CMDS.has(cmd))   action = parseEvalCommand(filtered, normalized.positionalCount)
  else if (SAVE_CMDS.has(cmd))   action = parseSaveCommand(filtered)
  else if (BRAND_CMDS.has(cmd))  action = parseBrandCommand(filtered)
  else if (GROUP_CMDS.has(cmd) && filtered[1] === "prune") {
    // Closed saved groups are out of the extension's reach; prune drives the
    // browser's own UI through the native desktop provider (cli/commands/group-prune.ts).
    const pruneOpts = parseGroupPruneOptions(filtered)
    if ("error" in pruneOpts) { console.error(`error: ${pruneOpts.error}`); process.exit(1) }
    const result = await runGroupPrune(pruneOpts, (a, tabId, ctx) => useWs ? sendCommandWs(a, tabId, ctx) : sendCommand(a, tabId, ctx))
    printResult(result, jsonMode)
    process.exit(result.success ? 0 : 1)
  }
  else if (GROUP_CMDS.has(cmd))  action = parseGroupCommand(filtered, groupScope.label)
  else if (BATCH_CMDS.has(cmd))  action = parseBatchCommand(filtered)
  else if (POWER_CMDS.has(cmd))   action = parsePowerCommand(filtered)
  else if (MONITOR_CMDS.has(cmd)) action = await parseMonitorCommand(filtered, jsonMode, useWs)
  else if (SCENE_CMDS.has(cmd))   action = await parseSceneCommand(filtered, jsonMode)
  else if (SSE_CMDS.has(cmd))     action = parseSseCommand(filtered)
  else if (BROWSER_CMDS.has(cmd)) action = parseBrowserCommand(filtered)
  else {
    // Unreachable: ALL_KNOWN_CMDS guard above rejects unknown commands
    // before this dispatch chain runs.
    console.error(`error: unhandled command '${cmd}'`)
    process.exit(1)
  }

  // null means the command handled its own output (status, events, session)
  if (action === null) return

  // Large-file upload: split the base64 payload into sequential
  // chunks so every daemon<->extension transport carries it (each chunk stays
  // under Chrome's hard 1 MiB native-messaging limit), then a final assemble
  // message attaches the file. Small files still go single-shot below.
  if (action && action.type === "file_upload" && typeof action.dataBase64 === "string" && (action.dataBase64 as string).length > UPLOAD_CHUNK_B64_BYTES) {
    const full = action.dataBase64 as string
    const uploadId = crypto.randomUUID()
    const chunks = chunkBase64(full, UPLOAD_CHUNK_B64_BYTES)
    const total = chunks.length
    const send = (a: Action) => useWs
      ? sendCommandWs(a, globalTabId, globalContextId)
      : sendCommand(a, globalTabId, globalContextId)
    try {
      for (let seq = 0; seq < total; seq++) {
        const r = unwrapResult(await send({ type: "file_upload_chunk", uploadId, seq, total, chunk: chunks[seq] }))
        if (!r.success) {
          console.error(`error: upload chunk ${seq + 1}/${total} failed: ${r.error || "unknown"}`)
          process.exit(1)
        }
      }
      const assemble: Action = { type: "file_upload", uploadId, fileName: action.fileName, mimeType: action.mimeType }
      if (action.ref !== undefined) assemble.ref = action.ref
      if (action.index !== undefined) assemble.index = action.index
      if (action.dropzone) assemble.dropzone = true
      if (action.picker) assemble.picker = true
      const finalResult = unwrapResult(await send(assemble))
      explainInvalidRef(finalResult, assemble.ref)
      printResult(finalResult, jsonMode)
    } catch (err) {
      console.error(`error: ${(err as Error).message}`)
      process.exit(1)
    }
    return
  }

  if (action && action.type === "sse_tail") {
    const filter = (action.filter as string) || ""
    const timeout = (action.timeout as number) || 60000
    const startTime = Date.now()
    let offset = 0
    let stream: number | undefined
    let waitingNoted = false
    let warned = false
    let missed = false

    while (Date.now() - startTime < timeout) {
      try {
        const chunkAction = { type: "sse_chunk", filter, since: offset, after: startTime, stream }
        const resp = useWs
          ? await sendCommandWs(chunkAction, globalTabId, globalContextId)
          : await sendCommand(chunkAction, globalTabId, globalContextId)
        const result = unwrapResult(resp)
        if (result?.success && result.data) {
          const d = result.data as { active: boolean; text?: string; offset?: number; stream?: number; truncated?: boolean; gap?: boolean; evicted?: boolean }
          // Joining a stream in progress and a page closing its own stream
          // still yield a useful tail. Only fail for a gap during this run.
          const following = stream !== undefined || (d.stream !== undefined && d.stream >= startTime)
          if (stream === undefined && typeof d.stream === "number") stream = d.stream
          if (following && (d.evicted || (d.gap ?? d.truncated))) missed = true
          if (d.truncated && !warned) {
            console.error(d.evicted ? "warning: SSE capture incomplete (stream evicted)" : "warning: SSE capture incomplete (history lost or stream interrupted)")
            warned = true
          }
          const text = d.text
          if (text) await new Promise<void>(resolve => process.stdout.write(text, () => resolve()))
          offset = d.offset ?? offset
          // The tailed stream ended; its final chunk was printed above.
          if (!d.active && stream !== undefined) {
            if (missed) process.exitCode = 1
            return
          }
          if (stream === undefined && !waitingNoted) {
            waitingNoted = true
            console.error(`waiting for an SSE stream${filter ? ` matching '${filter}'` : ""} (up to ${Math.round(timeout / 1000)}s)…`)
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 200))
    }
    if (stream === undefined) {
      console.error(`error: no SSE stream${filter ? ` matching '${filter}'` : ""} started within ${Math.round(timeout / 1000)}s`)
    }
    if (stream === undefined || missed) process.exitCode = 1
    return
  }

  let pendingMonitorTaskId: string | undefined
  if (action?.type === "monitor_start" && typeof action.taskRef === "string") {
    try {
      const { task } = resolveOrCreateMonitorTask({
        taskRef: action.taskRef,
        mode: typeof action.taskMode === "string" ? action.taskMode : undefined,
        instruction: typeof action.instruction === "string" ? action.instruction : undefined,
        createdBy: "browser-monitor",
        retentionPolicyId: typeof action.retentionPolicyId === "string" ? action.retentionPolicyId : undefined,
        guardPolicyId: typeof action.guardPolicyId === "string" ? action.guardPolicyId : undefined,
        verifierPolicyId: typeof action.verifierPolicyId === "string" ? action.verifierPolicyId : undefined,
      })
      pendingMonitorTaskId = task.taskId
      action.taskId = task.taskId
    } catch (err) {
      console.error(`error: ${(err as Error).message}`)
      process.exit(1)
    }
  }

  // Apply global modifiers
  if (anyTab) action.anyTab = true
  if (filtered.includes("--changes")) action.changes = true

  // Groups are per browser profile: with several extension contexts connected
  // and no context resolved, list/close across all of them instead of failing
  // with "multiple extensions connected" (cli/commands/group.ts).
  if (GROUP_CMDS.has(cmd) && !globalContextId) {
    const sendFn = (a: Action, tabId?: number, ctx?: string) => useWs ? sendCommandWs(a, tabId, ctx) : sendCommand(a, tabId, ctx)
    const contextIds = await listExtensionContextIds(sendFn)
    if (contextIds.length > 1) {
      const result = markOwnGroup(await runGroupAcrossContexts(action, contextIds, sendFn), groupScope.label)
      printResult(result, jsonMode)
      if (!result.success) process.exitCode = 1
      return
    }
  }

  // The --out path stays in the CLI, and the CLI saves
  // from the flags it sent (the background capture never echoed `save`).
  const isScreenshot = action.type === "screenshot" || action.type === "screenshot_background"
  const screenshotOutPath = isScreenshot && typeof action.out === "string" ? action.out : undefined
  if (screenshotOutPath !== undefined) delete action.out
  // --data-url keeps the old text output (the image inline as base64).
  const screenshotDataUrl = isScreenshot && action.dataUrl === true
  if (isScreenshot) delete action.dataUrl
  // A text-mode screenshot is a file: the data URL alone was
  // 2.78 MB on stdout for one GitHub page. --json keeps the data URL.
  const screenshotTemp = isScreenshot && !jsonMode && !screenshotDataUrl && action.save !== true && screenshotOutPath === undefined
  const screenshotSave = isScreenshot && (action.save === true || screenshotTemp)

  try {
    const send = (tabId?: number) => useWs ? sendCommandWs(action, tabId, globalContextId) : sendCommand(action, tabId, globalContextId)
    // `keys --times`: each press is answered before the next is sent, all in the tab that took the first. Any other
    // action with that field, as in `raw`, goes out as it is.
    const times = cmd === "keys" ? Number(action.times ?? 1) : 1
    if (cmd === "keys") delete action.times
    let result = unwrapResult(await send(globalTabId))
    for (let done = 1; done < times && result.success; done++) {
      result = unwrapResult(await send(result.tabId ?? globalTabId))
      if (!result.success) result.error = `${result.error ?? "a press failed"} (${done} of ${times} presses were sent before)`
    }
    if (action.type === "group_list") markOwnGroup(result, groupScope.label)
    if (action.type === "evaluate") {
      const cut = evalCutMessage(result as Parameters<typeof evalCutMessage>[0])
      if (cut) {
        console.log(jsonMode ? JSON.stringify({ success: false, error: cut }, null, 2) : `error: ${cut}`)
        process.exit(1)
      }
    }
    const other = otherSessionMessage(action, result)
    if (other) Object.assign(result, { success: false, error: other })
    if (pendingMonitorTaskId) {
      if (result.success) {
        const data = (result.data || {}) as Record<string, unknown>
        const sid = typeof data.sessionId === "string" ? data.sessionId : typeof data.sid === "string" ? data.sid : undefined
        if (sid) {
          try {
            attachMonitorTaskSource(pendingMonitorTaskId, sid, {
              surface: "browser",
              rootTabId: typeof data.tabId === "number" ? data.tabId : undefined,
            })
            ;(data as Record<string, unknown>).taskId = pendingMonitorTaskId
            result.data = data
          } catch (err) {
            markMonitorTaskSourceAttachFailed(pendingMonitorTaskId, sid, (err as Error).message)
            console.error(`error: monitor session ${sid} started but task attachment failed: ${(err as Error).message}`)
            process.exit(1)
          }
        } else {
          markMonitorTaskSourceAttachFailed(pendingMonitorTaskId, undefined, "monitor_start response did not include sessionId")
        }
      } else {
        markMonitorTaskSourceAttachFailed(pendingMonitorTaskId, undefined, result.error || "monitor_start failed")
      }
    }

    // Screenshot save-to-disk post-processing
    if (result.success && result.data && typeof result.data === "object" &&
        ((result.data as Record<string, unknown>).save || screenshotSave) &&
        (result.data as Record<string, unknown>).dataUrl) {
      const d = result.data as Record<string, unknown>
      const dataUrl = d.dataUrl as string
      const base64 = dataUrl.split(",")[1]
      const formatStr = d.format as string
      const ext = formatStr === "png" ? "png" : formatStr === "webp" ? "webp" : "jpg"
      const bytes = Buffer.from(base64, "base64")
      if (screenshotOutPath !== undefined) {
        // writeFileSync, not Bun.write: Bun.write creates missing folders.
        try {
          writeFileSync(screenshotOutPath, bytes)
        } catch (err) {
          console.error(`error: could not write ${screenshotOutPath}: ${(err as Error).message}`)
          process.exit(1)
        }
        d.filePath = screenshotOutPath
      } else if (screenshotTemp) {
        d.filePath = writeTempScreenshot(bytes, ext)
      } else {
        const filename = `interceptor-screenshot-${Date.now()}.${ext}`
        await Bun.write(filename, bytes)
        d.filePath = `${process.cwd()}/${filename}`
      }
      delete d.save
      delete d.dataUrl
      process.stderr.write(`saved: ${d.filePath}\n`)
    }

    // Net-log export: route through the new format pipeline when --format is set
    // and not the default text. Text remains on the existing formatResult path.
    if (action.type === "net_log" && result.success && action.format && action.format !== "text") {
      const format = action.format as ExportFormat
      const entries = (result.data as PassiveNetEntry[] | undefined) || []
      const captures = fromPassive(entries)
      try {
        await writeExport({
          format,
          captures,
          meta: {
            generatorName: "interceptor",
            generatorVersion: VERSION,
            generatedAt: new Date(),
            source: "net-log",
            comment: `net log buffer dump (${captures.length} entries)`,
          },
          out: action.out as string | undefined,
          redactAuth: action.redactAuth === true,
        })
        // pcapng with --out: also report saved path. har/json with --out: same. Both go to stderr so stdout stays clean.
        if (action.out) process.stderr.write(`saved: ${action.out}\n`)
      } catch (err) {
        console.error(`error: ${(err as Error).message}`)
        process.exit(1)
      }
      return
    }

    // Pretty-print known result types
    if (!jsonMode && result.success) {
      const { warning } = result as { warning?: string }
      if (warning && PRETTY_TYPES.has(action.type)) console.error(`warning: ${warning}`)
      if (action.type === "get_state") {
        console.log(formatState(result.data as Parameters<typeof formatState>[0]))
        return
      }
      if (action.type === "tab_list") {
        console.log(formatTabs(result.data as Parameters<typeof formatTabs>[0]))
        return
      }
      if (action.type === "cookies_get") {
        console.log(formatCookies(result.data as Parameters<typeof formatCookies>[0]))
        return
      }
      if (action.type === "find_element" || action.type === "frames_find") {
        console.log(formatFind(result.data as Parameters<typeof formatFind>[0]))
        return
      }
    }

    // A background router older than this CLI forwards unrecognized action
    // types to the content script, which answers "unknown action type: <t>" —
    // the stale-extension-snapshot symptom after a pkg install (the running
    // browser keeps the old service worker until reloaded). Label it.
    if (!result.success && typeof result.error === "string" && result.error.startsWith("unknown action type:")) {
      process.stderr.write(`${await staleExtensionHint(VERSION, globalContextId)}\n`)
    }
    if (action.type === "tab_keepalive" && !result.success && result.error?.startsWith("keep-alive hooks are not installed")) {
      result.error += await keepaliveHint(globalContextId)
    }
    const domCapture = (cmd === "screenshot" || cmd === "ocr") && !action.pixel &&
      action.selector === undefined && !globalContextId?.startsWith("cdp:")
    if (!result.success && (domCapture || ACTION_CMDS.has(cmd) || ["attr", "style", "text", "html"].includes(cmd))) {
      explainInvalidRef(result, action.ref)
    }
    printResult(result, jsonMode)
    // Issue #237: a failed action (`back` with no history, a rejected
    // `navigate`, …) printed `error:` but the process still exited 0, so a
    // scripted check read the failure as success. Every generic action funnels
    // through this print, so the exit code is mapped once here. exitCode (not
    // exit()) lets stdout drain and the transport close normally.
    if (!result.success) process.exitCode = 1
  } catch (err) {
    console.error(`error: ${(err as Error).message}`)
    process.exit(1)
  }
}

main().catch(err => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})
