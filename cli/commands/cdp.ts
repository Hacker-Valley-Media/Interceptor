/**
 * cli/commands/cdp.ts — `interceptor macos cdp <sub>` and
 * `interceptor macos cdp app <sub>`.
 *
 * cdp  = Path A (direct CDP over --remote-debugging-port).
 * app  = Path 0 (inspector-bootstrap + resident MV2 extension; "app:<name>"
 *        contexts are then driven with the normal verbs via --context).
 *
 * These commands need the daemon but NOT the Swift bridge — process detection,
 * SIGUSR1, and relaunch are all daemon-side, so macos cdp/app work in
 * browser-only mode too (unlike `interceptor macos *`).
 */

import { sendCommand, jsonFailure, type DaemonResponse, type DaemonResult } from "../transport"
import {callDesktopProvider} from "../../daemon/desktop-provider"

type Action = { type: string; [key: string]: unknown }

function options(args: string[]): string[] {
  const end = args.indexOf("--")
  return end === -1 ? args : args.slice(0, end)
}

function positional(args: string[], index: number): string | undefined {
  const end = args.indexOf("--")
  if (end !== -1 && end <= index) return args[index + 1]
  return args[index]?.startsWith("--") ? undefined : args[index]
}

function flagValue(args: string[], flag: string): string | undefined {
  const idx = options(args).indexOf(flag)
  if (idx === -1) return undefined
  const v = args[idx + 1]
  if (!v || v.startsWith("--")) return undefined
  return v
}

function hasFlag(args: string[], flag: string): boolean {
  return options(args).includes(flag)
}

function launchPort(args: string[], flag: string): number | undefined {
  const opts = options(args)
  const tokens = opts.filter(arg => arg === flag || arg.startsWith(flag + "="))
  if (tokens.length > 1) {
    console.error(`error: ${flag} may only be supplied once`)
    process.exit(1)
  }
  const token = tokens[0]
  if (!token) return undefined
  const raw = token === flag ? flagValue(opts, flag) : token.slice(flag.length + 1)
  const port = Number(raw)
  if (!/^\d+$/.test(raw ?? "") || port < 1 || port > 65535) {
    console.error(`error: ${flag} must be an integer 1..65535`)
    process.exit(1)
  }
  return port
}

function unwrap(resp: DaemonResponse): DaemonResult {
  return resp.result
}

async function send(action: Action, contextId?: string): Promise<DaemonResult> {
  try {
    if (process.platform === "win32" || process.platform === "linux") {
      const login = await callDesktopProvider({type:"desktop_apps"})
      if (!login.success) return login
    }
    return unwrap(await sendCommand(action, undefined, contextId))
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}

function emit(result: DaemonResult, jsonMode: boolean): void {
  if (jsonMode) {
        console.log(JSON.stringify(result.success ? (result.data ?? null) : jsonFailure(result)))
    return
  }
  if (!result.success) {
    console.error(`error: ${result.error || "unknown error"}`)
    return
  }
  const data = result.data
  if (data === undefined || data === null) {
    console.log("ok")
  } else if (typeof data === "string") {
    console.log(data)
  } else {
    console.log(JSON.stringify(data, null, 2))
  }
}

const CDP_HELP = `interceptor macos cdp <subcommand>   (Path A — direct CDP over --remote-debugging-port)
  connect <port> [--host H] [--app NAME] [--url HINT]   attach to a debug port
  targets [--context cdp:<id>]                          list debuggable targets
  attach <targetId> [--context cdp:<id>]                switch attached target
  detach [--context cdp:<id>]                           close the CDP connection
  status                                                list connected CDP contexts
  raw <Method> [jsonParams] [--context cdp:<id>]        send any CDP method
  discover                                              list running Electron apps
  launch <app> [--port N] [--inspect-port N] --confirm   relaunch app w/ debug flags (loses unsaved state)

On Windows/Linux use interceptor desktop cdp. Discovery and launch require
the native provider and a packaged Electron app in the current GUI login.
Windows Path 0 requires an existing --inspect port; it never sends SIGUSR1.

Then drive it with the normal verbs:
  interceptor eval --context cdp:<id> --main "location.href"
  interceptor read --context cdp:<id>
  interceptor screenshot --context cdp:<id>`

const APP_HELP = `interceptor macos cdp app <subcommand>   (Path 0 — load the Interceptor extension into a running Electron app)
  attach <app> [--pid N] [--inspect-port N] [--ext-dir DIR] [--allow-sigusr1]
                                                               SIGUSR1 + loadExtension, register app:<name>
                                                               refuses SIGUSR1 when an existing CDP port is present
  detach <app|--context app:<id>>                             drop tracking (extension stays until app restart)
  status                                                      list Electron apps + attach state
  discover                                                    list running Electron apps + CDP/fuse status

Then drive it like any browser context:
  interceptor read --context app:<name>
  interceptor eval --context app:<name> --main "location.href"`

export async function runCdpCommand(
  filtered: string[],
  opts: { jsonMode?: boolean; useWs?: boolean; contextId?: string },
): Promise<void> {
  const familyIndex = filtered[0] === "macos" ? 1 : 0
  const nestedApp = filtered[0] === "macos" && filtered[1] === "cdp" && filtered[2] === "app"
  const family = nestedApp ? "app" : filtered[familyIndex] // "cdp" | "app"
  const sub = nestedApp ? filtered[3] : filtered[familyIndex + 1]
  const commandArgs = nestedApp ? filtered.slice(2) : filtered.slice(familyIndex)
  const jsonMode = opts.jsonMode === true
  const contextId = opts.contextId ?? flagValue(filtered, "--context")

  if (!sub || sub === "help" || options(commandArgs).some(arg => arg === "--help" || arg === "-h")) {
    console.log(family === "app" ? APP_HELP : CDP_HELP)
    return
  }

  if (family === "cdp") {
    await runCdp(sub, commandArgs, contextId, jsonMode)
    return
  }
  if (family === "app") {
    await runApp(sub, commandArgs, contextId, jsonMode)
    return
  }
  console.error(`error: unknown macOS runtime channel '${family}'`)
  process.exit(1)
}

async function runCdp(sub: string, args: string[], contextId: string | undefined, jsonMode: boolean): Promise<void> {
  switch (sub) {
    case "connect": {
      const port = Number(args[2])
      if (!/^\d+$/.test(args[2] ?? "") || !Number.isSafeInteger(port) || port < 1 || port > 65535) { console.error("error: cdp connect requires an integer port 1..65535"); process.exit(1) }
      const result = await send({
        type: "cdp_connect",
        port,
        host: flagValue(args, "--host"),
        app: flagValue(args, "--app"),
        urlHint: flagValue(args, "--url"),
      })
      emit(result, jsonMode)
      if (!result.success) process.exit(1)
      return
    }
    case "targets": {
      emitExit(await send({ type: "cdp_targets", contextId }, contextId), jsonMode)
      return
    }
    case "attach": {
      const targetId = positional(args, 2)
      if (!targetId) { console.error("error: macos cdp attach requires a targetId"); process.exit(1) }
      emitExit(await send({ type: "cdp_attach", targetId, contextId }, contextId), jsonMode)
      return
    }
    case "detach": {
      emitExit(await send({ type: "cdp_detach", contextId }, contextId), jsonMode)
      return
    }
    case "status": {
      emitExit(await send({ type: "cdp_status" }), jsonMode)
      return
    }
    case "raw": {
      const method = positional(args, 2)
      if (!method) { console.error("error: macos cdp raw requires a method"); process.exit(1) }
      const params = positional(args, 3)
      emitExit(await send({ type: "cdp_raw", method, params, contextId }, contextId), jsonMode)
      return
    }
    case "discover": {
      emitExit(await send({ type: "cdp_discover" }), jsonMode)
      return
    }
    case "launch": {
      const app = positional(args, 2)
      if (!app) { console.error("error: macos cdp launch requires an app name"); process.exit(1) }
      const port = launchPort(args, "--port")
      const inspectPort = launchPort(args, "--inspect-port")
      if (!hasFlag(args, "--confirm")) {
        const rerun = `interceptor ${process.argv.includes("desktop") ? "desktop" : "macos"} cdp launch ${/\s/.test(app) ? JSON.stringify(app) : app}${port ? ` --port ${port}` : ""}${inspectPort ? ` --inspect-port ${inspectPort}` : ""} --confirm`
        emitExit({ success: false, code: "invalid_request", error: `relaunching "${app}" quits it and loses any unsaved state; nothing was launched. Re-run with --confirm to proceed: ${rerun}`, data: { confirmRequired: true, remediation: rerun } }, jsonMode)
        return
      }
      emitExit(await send({ type: "cdp_launch", app, port, inspectPort, confirm: true }), jsonMode)
      return
    }
    default:
      console.error(`error: unknown cdp verb '${sub}'. Use connect, targets, attach, detach, status, raw, discover, launch or app.`)
      process.exit(1)
  }
}

async function runApp(sub: string, args: string[], contextId: string | undefined, jsonMode: boolean): Promise<void> {
  switch (sub) {
    case "attach": {
      const app = positional(args, 2)
      const pidStr = flagValue(args, "--pid")
      const pid = pidStr ? Number(pidStr) : undefined
      if (pidStr && (!/^\d+$/.test(pidStr) || !Number.isSafeInteger(pid) || pid! < 1 || pid! > 0xffffffff)) { console.error("error: --pid must be a positive32-bit integer"); process.exit(1) }
      const inspectStr = flagValue(args, "--inspect-port")
      const inspectPort = inspectStr ? Number(inspectStr) : undefined
      if (inspectStr && (!/^\d+$/.test(inspectStr) || !Number.isSafeInteger(inspectPort) || inspectPort! < 1 || inspectPort! > 65535)) { console.error("error: --inspect-port must be an integer 1..65535"); process.exit(1) }
      if (!app && pid === undefined) { console.error("error: macos cdp app attach requires an app name or numeric --pid"); process.exit(1) }
      const result = await send({
        type: "app_attach",
        app,
        pid,
        inspectPort,
        extPath: flagValue(args, "--ext-dir"),
        allowSigusr1: hasFlag(args, "--allow-sigusr1"),
      })
      emit(result, jsonMode)
      // Path 0 unavailable → guide to the Path A fallback (no silent state loss).
      const data = (result.data ?? {}) as { fuseLikelyOff?: boolean; portBusy?: boolean; fallback?: string; remoteDebuggingPort?: number }
      if (!result.success && data.portBusy) {
        const name = app ?? "<app>"
        console.error("")
        console.error("Path 0 needs a free inspector port. Relaunch the app with one (loses unsaved app state):")
        console.error(`  interceptor macos app quit "${name}"`)
        console.error(`  open -g -a "${name}" --args --inspect=9339`)
        console.error(`  interceptor macos cdp app attach "${name}" --inspect-port 9339`)
      } else if (!result.success && (data.fuseLikelyOff || data.fallback === "cdp")) {
        const name = app ?? "<app>"
        console.error("")
        console.error("Path 0 (extension) unavailable for this app. Fallback to direct CDP:")
        if (typeof data.remoteDebuggingPort === "number") {
          console.error(`  interceptor macos cdp connect ${data.remoteDebuggingPort} --app ${name}`)
        } else {
          console.error(`  interceptor macos cdp launch ${name} --port 9222 --confirm   # relaunch with the debug flag`)
          console.error(`  interceptor macos cdp connect 9222 --app ${name}            # then attach over CDP`)
        }
      }
      if (!result.success) process.exit(1)
      return
    }
    case "detach": {
      const app = positional(args, 2)
      const target = app ? undefined : contextId
      emitExit(await send({ type: "app_detach", app, contextId: target }, target), jsonMode)
      return
    }
    case "status": {
      emitExit(await send({ type: "app_status" }), jsonMode)
      return
    }
    case "discover": {
      emitExit(await send({ type: "app_discover" }), jsonMode)
      return
    }
    default:
      console.error(`error: unknown cdp app verb '${sub}'. Use attach, detach, status or discover.`)
      process.exit(1)
  }
}

function emitExit(result: DaemonResult, jsonMode: boolean): void {
  emit(result, jsonMode)
  if (!result.success) process.exit(1)
}
