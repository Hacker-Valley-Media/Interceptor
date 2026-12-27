/**
 * cli/commands/ios.ts — `interceptor ios <sub>`.
 *
 * Drive any installed app on an owned, unlocked, Developer-Mode iPhone via our
 * own on-device InterceptorRunner (XCUITest), brokered by the daemon-resident
 * IosManager and addressed by `--context ios:<udid>`. Needs the daemon but NOT
 * the Swift bridge — the device channel is daemon-side (xcrun devicectl/simctl +
 * xcodebuild launch; the runner then dials back over WebSocket), so
 * `interceptor ios` works in browser-only mode too.
 */

import { sendCommand, jsonFailure, type DaemonResponse, type DaemonResult } from "../transport"
import { helpForCommand } from "../help"
import { FLAG_INVENTORY } from "../normalize"
import { runIosWebCommand } from "./ios-web"
import { runIosSvcCommand } from "./ios-svc"
import { runIosDevCommand } from "./ios-dev"
import { resolve } from "node:path"
import { resolveUdid } from "../../daemon/ios/state"
import { IOS_AUTOMATION_OPS, iosClickRef, validateIosAutomation } from "../../shared/ios-automation"

/** Device-service introspection subcommands, delegated to ios-svc.ts. */
const IOS_SVC_SUBCOMMANDS = new Set(["diag", "logs", "fs", "crash", "profiles", "notify", "springboard"])

/** Instruments / telemetry / developer-service subcommands, delegated to ios-dev.ts. */
const IOS_DEV_SUBCOMMANDS = new Set(["proc", "ps", "top", "spawn", "kill", "location", "gpu", "shot", "backup", "screen", "axtree"])

type Action = { type: string; [key: string]: unknown }

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx === -1) return undefined
  const v = args[idx + 1]
  if (!v || v.startsWith("--")) return undefined
  return v
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag)
}

/** Native runner verbs share one wire contract and the daemon's validation. */
export function buildIosAutomationAction(args: string[]): Action {
  const op = args[1]
  const valueFlags = ["--on", "--context", "--app", "--velocity", "--modifiers"]
  for (let i = 2; i < args.length; i++) {
    if (!args[i].startsWith("--")) continue
    if (!valueFlags.includes(args[i]) || !args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`ios ${op}: unknown or incomplete flag '${args[i]}'`)
    i++
  }
  const p = positionalsExcept(args, 2, valueFlags)
  const action: Action = { type: "ios_automation", op }
  const bundleId = flagValue(args, "--app")
  if (bundleId !== undefined) action.bundleId = bundleId
  if (op === "element") {
    Object.assign(action, { ref: p[0], action: p[1], value: p[2] })
    if (["pinch", "rotate", "slider"].includes(p[1])) action.value = p[2]?.trim() ? Number(p[2]) : undefined
    if (["swipe", "pinch", "rotate"].includes(p[1])) action.velocity = hasFlag(args, "--velocity") ? Number(flagValue(args, "--velocity")) : p[1] === "swipe" ? 1000 : 2
    if (p.length > 3) throw new Error("ios element: too many arguments")
  } else if (op === "key") {
    Object.assign(action, { key: p[0], modifiers: flagValue(args, "--modifiers")?.toLowerCase().split(",") ?? [] })
    if (p.length > 1) throw new Error("ios key requires one key")
  } else if (op === "device") {
    Object.assign(action, { action: p[0], value: p[1] })
    if (p[0] === "open" && p[1]) {
      const host = p[1].split(/[/?#]/, 1)[0].replace(/:\d+$/, "").replace(/\.$/, "")
      const domain = host.includes(".") && host.split(".").every(part => /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u.test(part))
      if (domain || /^localhost$|^\[.*\]$/i.test(host)) action.value = "https://" + p[1]
    }
    if (p[0] === "location" && p[1] !== "clear") {
      action.lat = p[1]?.trim() ? Number(p[1]) : undefined
      action.lon = p[2]?.trim() ? Number(p[2]) : undefined
    }
    if (p.length > (p[0] === "location" && p[1] !== "clear" ? 3 : p[0] === "present" ? 1 : 2)) throw new Error("ios device: too many arguments (quote Siri text)")
  } else if (op === "authorization") {
    Object.assign(action, { action: p[0], bundleId: p[1], value: p[2] })
    if (p.length !== 3) throw new Error("ios authorization reset <bundle> <resource>")
  } else if (op === "voiceover") {
    action.action = p[0] ?? "status"
    if (p.length > 1) throw new Error("ios voiceover takes one action")
  } else if (p.length) throw new Error(`ios ${op} takes no positional arguments`)
  const error = validateIosAutomation(action)
  if (error) throw new Error(`ios ${op}: ${error}`)
  return action
}

/** Non-flag tokens from `start` on, skipping the operands of the listed value flags. */
function positionalsExcept(args: string[], start: number, valueFlags: string[]): string[] {
  const out: string[] = []
  for (let i = start; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith("--")) { if (valueFlags.includes(a)) i++; continue }
    out.push(a)
  }
  return out
}

/** `ios scroll [<ref> | --x N --y N] [--dir <d>]`: half a coordinate pair is an error, not a swipe from the center. */
/** `ios keys Enter|Return|Tab` presses that key; anything else is typed literally (XCUITest typeText). */
export function iosKeysText(text: string): string {
  const named: Record<string, string> = { enter: "\n", return: "\n", tab: "\t" }
  return named[text.toLowerCase()] ?? text
}

export function buildIosScrollAction(args: string[]): Action {
  const tokens = positionalsExcept(args, 2, ["--dir", "--on", "--context", "--x", "--y"])
  const [origin] = tokens
  const ref = origin && /^e\d+$/.test(origin) ? origin : undefined
  const direction = /^(up|down|left|right)$/i
  const positionalDir = origin && direction.test(origin) ? origin.toLowerCase() : undefined
  const flaggedDir = flagValue(args, "--dir")?.toLowerCase()
  let error: string | undefined
  if (tokens.length > 1) error = "expected one positional direction or ref, received " + tokens.join(" ")
  else if (origin && !ref && !positionalDir) error = `'${origin}' is neither a direction nor an element ref (eN)`
  else if (args.includes("--dir") && !direction.test(flaggedDir ?? "")) error = `--dir requires a direction, received '${flagValue(args, "--dir") ?? ""}'`
  else if (positionalDir && flaggedDir && positionalDir !== flaggedDir) error = `direction given twice: '${origin}' and --dir ${flaggedDir}`
  if (error) {
    console.error(`error: ios scroll: ${error}. Use ios scroll <up|down|left|right> or ios scroll <eN ref> --dir <up|down|left|right>.`)
    process.exit(1)
  }
  const x = numFlag(args, "--x"), y = numFlag(args, "--y")
  if ((args.includes("--x") || args.includes("--y")) && (x === undefined || y === undefined)) {
    console.error("error: ios scroll needs both --x <n> and --y <n>"); process.exit(1)
  }
  return { type: "ios_scroll", ref, x, y, dir: positionalDir ?? flaggedDir ?? "down" }
}

/** `ios click [<ref> | --x N --y N]`: a ref, or a screen point with fractions kept. */
export function buildIosClickAction(args: string[]): Action {
  const ref = args[2] && !args[2].startsWith("--") ? args[2] : undefined
  const x = numFlag(args, "--x"), y = numFlag(args, "--y")
  if ((hasFlag(args, "--x") || hasFlag(args, "--y")) && (x === undefined || y === undefined)) {
    throw new Error("a point needs both --x N and --y N")
  }
  return { type: "ios_click", ref: ref && iosClickRef(ref), x, y }
}

export const MAX_IOS_DRAG_DURATION_S = 55

/** `ios drag <from> <to> [--duration s]`: each end is a ref or "x,y"; the same point twice is a long press. */
export function buildIosDragAction(args: string[]): Action {
  const from = args[2], to = args[3]
  if (!from || !to || from.startsWith("--") || to.startsWith("--")) {
    console.error("error: ios drag requires <from> <to>: each a ref or an x,y coordinate"); process.exit(1)
  }
  // Seconds, fractional allowed: parseInt turned a 1.5 s long press into 1 s and 0.5 s into 0.
  const duration = numFlag(args, "--duration")
  if (hasFlag(args, "--duration") && (duration === undefined || duration < 0)) {
    console.error("error: ios drag --duration takes seconds, for example 0.6 or 2"); process.exit(1)
  }
  // The CLI, the daemon, and the runner channel all stop waiting at 60 s. A longer hold could
  // still land after the caller was told it timed out, so refuse it before anything is sent.
  if (duration !== undefined && duration > MAX_IOS_DRAG_DURATION_S) {
    console.error(`error: ios drag --duration is at most ${MAX_IOS_DRAG_DURATION_S} seconds (the gesture deadline is 60 s)`); process.exit(1)
  }
  return { type: "ios_drag", from, to, duration }
}

/** One finger of `ios gesture`: `x,y[@ms][>x,y@ms...]`. A single sample lifts at `--hold`. */
export type GestureSample = { x: number; y: number; t: number }

export function parseGestureFinger(spec: string, holdMs: number): GestureSample[] | { error: string } {
  const samples: GestureSample[] = []
  for (const part of spec.split(">")) {
    const m = part.trim().match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:@(\d+(?:\.\d+)?))?$/)
    if (!m) return { error: `'${part.trim()}' is not x,y or x,y@ms` }
    if (m[3] === undefined && samples.length) return { error: `'${part.trim()}' needs a time offset (x,y@ms) after the first sample` }
    samples.push({ x: Number(m[1]), y: Number(m[2]), t: m[3] === undefined ? 0 : Number(m[3]) })
  }
  if (samples.length === 1) samples.push({ ...samples[0], t: samples[0].t + holdMs })
  return samples
}

/** `ios gesture <finger> [<finger> ...] [--hold ms]`: every positional is one finger. */
export function buildIosGestureAction(args: string[]): Action {
  const holdMs = hasFlag(args, "--hold") ? numFlag(args, "--hold") : 100
  if (holdMs === undefined || holdMs < 0) { console.error("error: ios gesture --hold takes milliseconds, for example 600"); process.exit(1) }
  const specs = positionalsExcept(args, 2, ["--hold", "--on", "--context"])
  if (!specs.length) {
    console.error('error: ios gesture requires at least one finger, e.g. ios gesture "380,700@0>380,700@600" "120,650@100>120,650@300"'); process.exit(1)
  }
  if (specs.length > 10) { console.error("error: ios gesture takes at most 10 fingers"); process.exit(1) }
  const fingers: GestureSample[][] = []
  for (const spec of specs) {
    const finger = parseGestureFinger(spec, holdMs)
    if ("error" in finger) { console.error(`error: ios gesture: ${finger.error}`); process.exit(1) }
    fingers.push(finger)
  }
  return { type: "ios_gesture", fingers }
}

/** `ios stream start|stop|status [--fps N] [--scale S] [--quality Q] [--out <path>]`. */
export function buildIosStreamAction(args: string[], cwd = process.cwd()): Action {
  const op = args[2] && !args[2].startsWith("--") ? args[2] : undefined
  if (!op || !["start", "stop", "status"].includes(op)) { console.error("error: ios stream requires start|stop|status"); process.exit(1) }
  const action: Action = { type: "ios_stream", op }
  if (op !== "start") return action
  const ranges: Array<[string, number, number]> = [["--fps", 1, 30], ["--scale", 0.1, 1], ["--quality", 0.05, 1]]
  for (const [flag, lo, hi] of ranges) {
    if (!hasFlag(args, flag)) continue
    const n = Number(flagValue(args, flag))
    if (!(Number.isFinite(n) && n >= lo && n <= hi)) { console.error(`error: ios stream ${flag} must be ${lo} to ${hi}`); process.exit(1) }
    action[flag.slice(2)] = n
  }
  if (hasFlag(args, "--out")) {
    const out = flagValue(args, "--out")
    if (!out) { console.error("error: ios stream --out requires a path"); process.exit(1) }
    action.out = resolve(cwd, out)
  }
  return action
}

/** A numeric flag with fractions kept: Vision boxes give fractional points, and parseInt turned 10.7 into 10. */
function numFlag(args: string[], flag: string): number | undefined {
  const v = flagValue(args, flag)
  if (v === undefined || v.trim() === "") return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

async function send(action: Action, contextId?: string): Promise<DaemonResult> {
  try {
    const resp: DaemonResponse = await sendCommand(action, undefined, contextId)
    return resp.result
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
  if (data === undefined || data === null) console.log("ok")
  else if (typeof data === "string") console.log(data)
  else console.log(JSON.stringify(data, null, 2))
}

function emitExit(result: DaemonResult, jsonMode: boolean): void {
  emit(result, jsonMode)
  if (!result.success) process.exit(1)
}

// Progressive disclosure: before any phone has the agent, only the setup verbs
// are shown. Once a device is ready, the full automation surface appears.
const SETUP_HELP = `interceptor ios — automate your iPhone

Get started (requires Xcode signed in with your Apple ID) —   setup [<device>] [--team <id>] [--project <xcodeproj>]
                            build/sign + install + launch on your phone. Idempotent.
                            Simulator: pass its UDID instead; no signing team or Apple ID is needed.
                            One-time Apple-mandated steps it will prompt for:
                              • plug in over USB, tap "Trust This Computer" (+ passcode)
                              • enable Developer Mode (Settings > Privacy & Security), reboot
                              • trust the certificate (Settings > General > VPN & Device Management)
  refresh [<device>]        force a re-sign now (also runs on a timer before expiry)

Unsupported compatibility command:
  login                     fails before password input; use ios setup
  logout                    remove legacy stored Apple-ID data

Signed-runner path:
  install [<device>]        reinstall a runner previously signed by ios setup
  devices                   list iPhones that have the agent
  name <device> <alias>     give a phone a friendly name (e.g. "work")

Once installed, run 'interceptor ios' again to see the automation commands.`

const FULL_HELP = `interceptor ios — automate your iPhone

Setup:
  setup [<device>] [--team <id>]             Build and launch on a phone or simulator UDID. Simulators need no signing team.
  refresh [<device>] [--team <id>]           re-sign now (also automatic before expiry)
  login                                      unavailable; fails before password input and points to setup
  logout                                     remove legacy stored Apple-ID data
  install [<device>]                         reinstall a runner previously signed by setup
  devices                                    phones with the agent (+ names)
  status                                     device contexts; dialBackReachable checks this Mac's own listener
  name <device> <alias>                      rename a phone (use it with --on <alias>)

For the complete verb list, run 'interceptor help ios'.

Drive a phone (add --on <name>, or it uses your only phone):
  capabilities                              runtime OS, native operations, and guarded private APIs
  element <ref> tap|double-tap|two-finger-tap|reveal
  element <ref> swipe up|down|left|right [--velocity pixels/sec]
  element <ref> pinch <scale> | rotate <radians> [--velocity N]
  element <ref> slider <0..1> | picker "<exact value>"
  key <key> [--modifiers command,shift]      single key; modifiers on physical iOS 27+
  device open <url> [--app <bundle>]         A bare host or host:port gets https://; write an app link as scheme://…
  device appearance light|dark|unspecified | orientation portrait|portrait-upside-down|landscape-left|landscape-right
  device location <lat> <lon> | location clear | siri "<text>" | present
                                             check capabilities for Siri availability
  audit [--app <bundle>]                     structured accessibility issues (iOS 17+)
  authorization reset <bundle> <resource>   explicit permission reset
  voiceover status|enable|disable|next|previous|in|out|speech  (iOS 27+)
  read    [--json]                          on-screen refs in plain text, or the visible tree and count as JSON
  tree    [--filter all|interactive|full|visible] [--all]   page tree and count as JSON for scripts
  find    --label "Send" [--role button]     search beyond the printed tree
  inspect <ref>                              element details
  click   <ref> | --x N --y N                tap
  type    <ref> "text" | --secret <name>     focus + type (a vault secret by name never shows the value)
  keys    "text"|Enter|Tab | --secret <name>  type into the focused field; Enter/Return/Tab press that key
  unlock  --secret <name> | --probe          lock screen: wake, swipe up, type the passcode (runner must be resident)
  scroll  [up|down|left|right] [--x N --y N] | scroll [<ref>] [--dir up|down|left|right]
                                             swipe from a ref, a point, or (bare) the screen center; --dir defaults to down
  drag    <from> <to> [--duration s]         each end is a ref or x,y (120,330); the same point twice is a long press
  press   home|lock|volume-up|volume-down|action|camera    hardware button (checks device support)
  screenshot [--out <path>]                  save a resized screen capture
  stream  start|stop|status [--fps N] [--scale S] [--quality Q] [--out <path>]
                                             the runner pushes JPEG frames continuously (default 10 fps, half size, quality 0.3);
                                             --out is rewritten atomically with every frame, so a loop just reads that file
  frame   [--out <path>]                     save the newest streamed frame (no device round trip)
  gesture <finger> [<finger>...] [--hold ms] multi-touch: each finger is x,y[@ms][>x,y@ms...]; a lone x,y presses at 0 and
                                             lifts at --hold (default 100). "380,700@0>380,700@600" "120,650@100>120,650@300"
                                             holds a pedal 600 ms while an arrow is tapped from 100 to 300 ms. Hold over 500 ms
                                             or UIKit reads a tap. Same screen points as click and drag.
  apps                                       apps built on this Mac, as JSON
  apps --all [--json]                        find bundle IDs for all installed apps, or get full JSON records
  app     activate|launch|terminate <id>     activate to open, launch for a fresh start
  eval    "<js>" | --file <f.js>              run a JS program in the on-device brain (Interceptor.tree/tap/type/sleep/log/foreground)

Connection model (how the runner reaches the phone):
  • The phone runs an on-device XCUITest runner (InterceptorRunner) that DIALS IN
    to the daemon over WiFi.
  • 'devices' shows "connected: false" when the runner isn't dialed in. That is
    "installed, will auto-connect on the next drive verb", NOT "broken" or "offline".
    ('ios unlock' is the exception: it needs the runner already connected.)
  • You do NOT need to connect manually. Just run a verb — e.g.
    'interceptor ios tree --on <name>' — and the daemon launches the runner and
    the phone dials in. 'connected' flips to true for the life of that session.
  • 'ios unlock --secret ios-passcode' types the passcode into the lock screen while the
    runner is still resident (Auto-Lock off keeps it that way). After a reboot the runner
    cannot start on a locked phone: unlock once by hand, then drive as usual.
  • Keep the phone UNLOCKED and AWAKE while driving. Auto-lock / sleep tears the
    runner down (you'll see connected:false again and the next verb re-launches).
  • If a verb hangs or times out: confirm the phone is unlocked and reachable —
    'interceptor ios status' shows the live context plus the dial-back address the
    runner is handed (dialBack / dialBackVia); 'xcrun devicectl list devices'
    shows whether macOS sees it as "available". iOS silently blocks a backgrounded
    runner's LAN connection until Settings › Privacy & Security › Local Network
    grants InterceptorRunner-Runner, so the daemon prefers a VPN address (Tailscale)
    when the Mac has one — put the phone on the same VPN, or grant that switch once
    (then LAN dial-back works with no VPN). The daemon answers the runner on that
    address itself, through a listener that accepts only the runner; no forward needed.
  • Away from this Mac's network (cellular, another Wi-Fi): open InterceptorRunner
    on the phone (tap its icon). It connects back over the Mac's Tailscale address,
    which it saved the last time this Mac launched it ('ios status' →
    deviceStartReady: true), then steps aside to the Home Screen; drive it as usual.
    Needs Tailscale on the phone and the Mac, and no phone reboot since the Mac last
    launched it. 'ios status' → remoteReachable: false means this Mac does not
    answer on that address. If an older setup added 'tailscale serve --tcp=<port>'
    for this, remove it with 'tailscale serve --tcp=<port> off' (it forwards the
    whole daemon port). 'ios disable' stops it.

Troubleshooting — when things aren't working, try these IN ORDER:
  1. "device not found" / "not visible to usbmuxd" — the phone dropped off the
     Mac's device bus. Most common right after a device REBOOT: the whole tunnel
     rides usbmuxd, and its WiFi route is cleared on reboot even though
     'xcrun devicectl list devices' still shows the phone "available".
       → Plug the iPhone in by USB for ~10s (then you may unplug — WiFi resumes).
         This re-seeds usbmuxd instantly. Or restart it:
         'sudo launchctl kickstart -k system/com.apple.usbmuxd'.
  2. "Before First Unlock" — after a reboot, developer services stay locked until
     you enter the PASSCODE once (Face ID alone won't leave this state). Unlock
     with the passcode, then retry.
  2b. Runner verbs time out with 'timeout requesting channel …XCTestManager_IDEInterface'
     but Instruments (proc/top/shot) works — the FIRST XCUITest launch after a
     reboot pops an on-device dialog: "Enter iPhone Passcode for XCTest — Enable
     UI Automation". iOS gates the runner until the passcode is entered ON THE
     PHONE. This sheet has no software input path: the runner is the process it
     blocks, 'ios unlock'/'keys --secret' need that runner, AccessibilityAudit and
     Accessibility Inspector can read it but every action on it is unsupported,
     Switch Control cannot target a digit, and iPhone Mirroring does not forward
     keystrokes to it. Agents: STOP and ask for a tap on the phone (or a paired
     hardware keyboard). Then restart the daemon (so it drops the stale
     testmanagerd session) and retry a verb.
  3. After a timeout, check 'interceptor ios status'. Verify the screen before
     repeating input. If Instruments (proc, top, shot) also return nothing, the Developer
     Disk Image unmounts every boot. Re-mount it:
       'xcrun devicectl device info details --device <udid>'   (brings back
       testmanagerd/Instruments), then retry.
  4. Runner drops mid-sequence ('ios runner disconnected') — iOS can suspend the
     runner's socket when it backgrounds to drive another app. Keep the phone
     UNLOCKED with Auto-Lock = Never (Settings › Display & Brightness › Auto-Lock).
     The next verb re-launches it automatically.
  5. Still stuck — capture detail with 'DEBUG_IOS=1 DBG=1' in the daemon env, and
     check 'interceptor ios status' (tunnel/connection) + 'interceptor ios devices'.

Phones connect automatically — no enable, no cable required once paired over WiFi.
Drives UI only: nothing can fake Face ID or Apple Pay. Passcode sheets are typed from the vault
('ios type <ref> --secret ios-passcode' after tapping "Enter Passcode"), and 'ios unlock --secret'
unlocks the lock screen while the runner is resident.`

const IOS_SWITCHES = new Set([...FLAG_INVENTORY.globalBoolean, "--all", "--follow", "--mutating", "--probe", "--replace", "--suspended", "--watch"])
const IOS_VALUE_FLAGS = new Set([
  "--on", "--context", "--app", "--bundle", "--bundle-id", "--udid", "--wda-url", "--team", "--team-id",
  "--project", "--service", "--rc", "--secret", "--file", "--out", "--filter", "--label", "--query", "--role",
  "--x", "--y", "--dir", "--duration", "--hold", "--velocity", "--modifiers", "--fps", "--scale", "--quality",
  "--target-max-long-edge", "--key", "--env", "--seconds", "--session", "--timeout", "--params-json", "--mode",
  "--ref", "--dx", "--dy", "--webview",
])

function sameDevice(a: string, b: string): boolean {
  if (a === b) return true
  const id = resolveUdid(a)
  return id !== undefined && id === resolveUdid(b)
}

export function iosOperands(input: string[], start: number) {
  const args = input.slice(0, start)
  const positionals: string[] = []
  const spawnArgs: string[] = []
  for (let i = start; i < input.length; i++) {
    const arg = input[i]
    if (arg === "--") {
      args.push(arg) // Keep the terminator visible to strict native verb validation.
      const literals = input.slice(i + 1)
      positionals.push(...literals)
      if (literals.length && args.includes("--secret")) throw new Error("--secret and literal text are mutually exclusive")
      // These native parsers still read their positionals from args.
      if (input[1] === "scroll" || input[1] === "gesture") {
        if (literals.some(v => v.startsWith("--"))) throw new Error(`ios ${input[1]}: unexpected flag after --`)
        args.push(...literals)
      }
      break
    }
    if (!arg.startsWith("--")) { positionals.push(arg); args.push(arg); continue }
    if (IOS_SWITCHES.has(arg)) { args.push(arg); continue }
    const eq = arg.indexOf("=")
    const flag = eq < 0 ? arg : arg.slice(0, eq)
    const value = eq < 0 ? input[i + 1] : arg.slice(eq + 1)
    // Forward spawn arguments verbatim. A literal --on or --suspended is not an iOS option.
    if (input[1] === "spawn" && flag === "--arg") {
      if (!value) throw new Error("--arg requires a value")
      spawnArgs.push(value)
      if (eq < 0 && value !== "--") i++
      continue
    }
    // A plain value after an unknown option must not become a bundle or file operation.
    if (!IOS_VALUE_FLAGS.has(flag)) {
      args.push(arg)
      if (eq < 0 && value?.trim() && !value.startsWith("--")) args.push(input[++i])
      continue
    }
    if (!value?.trim() || value.startsWith("--")) throw new Error(`${flag} requires a value`)
    if (["--session", "--on", "--context", "--udid", "--app", "--bundle", "--mode"].includes(flag)) {
      const previous = flagValue(args, flag)
      if (previous !== undefined && previous !== value &&
          !(["--on", "--context", "--udid"].includes(flag) && sameDevice(previous, value))) {
        throw new Error(`conflicting ${flag} values`)
      }
    }
    args.push(flag, value)
    if (eq < 0) i++
  }
  return { args, positionals, spawnArgs }
}

/**
 * The words given to `ios type` and `ios keys`. After `--` they are literal, wherever the flags sit.
 * One word too many there is refused: a flag after `--` is text, and `--on phone` left behind would type on another phone.
 * Without it they come before the first flag, so a mistyped flag cannot turn its value into typed text.
 */
function typedWords(args: string[], positionals: string[], count: number): string[] {
  if (args.includes("--")) {
    if (positionals.length > count) { console.error("error: everything after -- is the text. Quote it as one word, and put flags such as --on before --. Nothing was typed."); process.exit(1) }
    return positionals
  }
  const flag = args.findIndex((a) => a.startsWith("--"))
  return args.slice(2, flag < 0 ? undefined : flag)
}

export async function runIosCommand(
  filtered: string[],
  opts: { jsonMode?: boolean; contextId?: string; defaultContextId?: string },
): Promise<void> {
  // filtered = ["ios", <sub>, ...args]
  const sub = filtered[1]
  const jsonMode = opts.jsonMode === true

  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    // Progressive disclosure: show the full surface only once a phone has the agent.
    const dev = await send({ type: "ios_devices" })
    const list = (dev.success && dev.data && typeof dev.data === "object") ? (dev.data as { devices?: unknown[] }).devices : undefined
    console.log(Array.isArray(list) && list.length > 0 ? FULL_HELP : SETUP_HELP)
    return
  }

  // `interceptor ios <sub> --help` / `-h`: the top-level CLI routes every
  // `ios … --help` here expecting help, so answer it BEFORE any lane is
  // delegated or any daemon request is sent. Without this, `ios setup --help`
  // performed a full build/sign/install. `web` keeps its own help page.
  // `type` and `keys` send what follows `--`; no other verb takes literal text there.
  const literals = sub === "type" || sub === "keys" ? filtered.indexOf("--") : -1
  if (sub !== "web" && filtered.slice(2, literals < 0 ? undefined : literals).some((a) => a === "--help" || a === "-h")) {
    console.log(helpForCommand("ios", sub) ?? FULL_HELP)
    return
  }

  const { args, positionals, spawnArgs } = iosOperands(filtered, sub === "web" ? 3 : 2)
  const context = flagValue(args, "--context")
  if (opts.contextId && context && !sameDevice(opts.contextId, context)) throw new Error("conflicting --context values")
  const selected = opts.contextId ?? context ?? flagValue(args, "--on")
  // A named web session identifies its phone. Only an explicit selector may narrow it.
  const contextId = selected ?? (sub === "web" && hasFlag(args, "--session") ? undefined : opts.defaultContextId)
  const bundleId = flagValue(args, "--bundle")
  if (IOS_AUTOMATION_OPS.has(sub)) {
    try { emitExit(await send(buildIosAutomationAction(args), contextId), jsonMode) }
    catch (error) { console.error(`error: ${(error as Error).message}`); process.exit(1) }
    return
  }

  // ios web … — the WebKit-inspection lane. Delegated wholesale.
  if (sub === "web") {
    const route = !selected && contextId ? { defaultDevice: contextId } : contextId
    await runIosWebCommand(args, { jsonMode, contextId: route, positionals })
    return
  }

  // ios diag|logs|fs|crash|profiles|notify|springboard — device-service
  // introspection lane. Runner-free classic Lockdown.
  if (sub && IOS_SVC_SUBCOMMANDS.has(sub)) { await runIosSvcCommand(args, { jsonMode, contextId, positionals }); return }

  // ios proc|top|spawn|kill|location|gpu|shot|backup|screen|axtree —
  // Instruments/DTX + telemetry + developer-service lanes. Runner-free.
  if (sub && IOS_DEV_SUBCOMMANDS.has(sub)) { await runIosDevCommand(args, { jsonMode, contextId, positionals, spawnArgs }); return }

  let deviceRef: string | undefined
  if (["install", "setup", "refresh", "enable", "disable", "tunnel"].includes(sub)) {
    if (positionals.length > 1 || (positionals.length && !positionals[0].trim())) throw new Error(`ios ${sub} accepts a single device`)
    const selectors = [positionals[0], flagValue(args, "--udid"), selected].filter((s): s is string => s !== undefined)
    if (selectors.some(id => !sameDevice(id, selectors[0]))) throw new Error(`ios ${sub}: conflicting device selectors`)
    deviceRef = selectors[0]
  }

  switch (sub) {
    case "install":
      emitExit(await send({ type: "ios_install", device: deviceRef }), jsonMode)
      return

    case "devices":
      emitExit(await send({ type: "ios_devices" }), jsonMode)
      return

    case "name": {
      const deviceRef = args[2] && !args[2].startsWith("--") ? args[2] : undefined
      const alias = args[3] && !args[3].startsWith("--") ? args[3] : undefined
      if (!deviceRef || !alias) { console.error("usage: interceptor ios name <device> <alias>"); process.exit(1) }
      emitExit(await send({ type: "ios_name", device: deviceRef, alias }), jsonMode)
      return
    }

    // Retained for older clients, but fail before touching terminal or stdin.
    case "login": {
      console.error("error: ios login is unavailable because no-Xcode Apple-ID signing is not implemented. Use: interceptor ios setup [device]")
      process.exit(1)
    }

    case "setup":
      emitExit(await send({
        type: "ios_setup",
        device: deviceRef,
        team: flagValue(args, "--team") ?? flagValue(args, "--team-id"),
        project: flagValue(args, "--project"),
      }), jsonMode)
      return

    case "refresh":
      emitExit(await send({
        type: "ios_refresh",
        device: deviceRef,
        team: flagValue(args, "--team") ?? flagValue(args, "--team-id"),
        project: flagValue(args, "--project"),
      }), jsonMode)
      return

    case "logout":
      emitExit(await send({ type: "ios_logout" }), jsonMode)
      return

    case "tunnel":
      // Legacy diagnostic. The no-Xcode launch path now brings up the userspace
      // CoreDeviceProxy tunnel inside ios enable/setup.
      emitExit(await send({ type: "ios_tunnel", device: deviceRef, service: flagValue(args, "--service"), rc: flagValue(args, "--rc") }), jsonMode)
      return

    case "discover":
      emitExit(await send({ type: "ios_discover" }), jsonMode)
      return

    case "enable": {
      // Mostly unnecessary now (verbs auto-connect). Kept for the --wda-url path.
      const udid = deviceRef ?? contextId
      emitExit(await send({
        type: "ios_enable",
        udid,
        device: udid,
        wdaUrl: flagValue(args, "--wda-url"),
        bundleId: bundleId ?? flagValue(args, "--bundle-id"),
      }), jsonMode)
      return
    }

    case "disable": {
      const target = deviceRef ?? contextId
      emitExit(await send({ type: "ios_disable", udid: deviceRef, contextId: target }, target), jsonMode)
      return
    }

    case "status":
      emitExit(await send({ type: "ios_status" }), jsonMode)
      return

    case "fgdebug":
      emitExit(await send({ type: "ios_fgdebug" }, contextId), jsonMode)
      return

    case "eval": {
      // Lane D — the on-device JSCore brain. The script runs inside the runner's
      // JSContext with an `Interceptor` global (tree/tap/type/sleep/log/foreground),
      // so a whole observe→decide→act loop executes on the phone in one round-trip.
      const file = flagValue(args, "--file")
      const script = file ? await Bun.file(file).text() : (args[2] && !args[2].startsWith("--") ? args[2] : undefined)
      if (!script) { console.error('error: ios eval requires a script, e.g. ios eval "Interceptor.tap(200,400); Interceptor.log(Interceptor.foreground())"  (or --file loop.js)'); process.exit(1) }
      emitExit(await send({ type: "ios_eval", script }, contextId), jsonMode)
      return
    }

    case "tree":
      emitExit(await send({
        type: "ios_tree",
        all: hasFlag(args, "--all"),
        filter: flagValue(args, "--filter"),
      }, contextId), jsonMode)
      return

    case "read": {
      const result = await send({ type: "ios_tree", filter: "visible" }, contextId)
      const data = result.data as { tree?: string; count?: number } | undefined
      if (result.success && !jsonMode && typeof data?.tree === "string") {
        if (data.tree) console.log(data.tree)
        console.log(`count: ${data.count}`)
      } else emitExit(result, jsonMode)
      return
    }

    case "find":
      emitExit(await send({
        type: "ios_find",
        label: flagValue(args, "--label"),
        query: flagValue(args, "--query") ?? (args[2] && !args[2].startsWith("--") ? args[2] : undefined),
        role: flagValue(args, "--role"),
      }, contextId), jsonMode)
      return

    case "inspect": {
      const ref = args[2]
      if (!ref || ref.startsWith("--")) { console.error("error: ios inspect requires a ref"); process.exit(1) }
      emitExit(await send({ type: "ios_inspect", ref }, contextId), jsonMode)
      return
    }

    case "click": {
      try { emitExit(await send(buildIosClickAction(args), contextId), jsonMode) }
      catch (error) { emitExit({ success: false, error: `ios click: ${(error as Error).message}` }, jsonMode) }
      return
    }

    case "type": {
      const ref = args[2] && !args[2].startsWith("--") ? args[2] : undefined
      // issue #244: `--secret <name>` types a vault value by name (daemon-resolved).
      const secretName = flagValue(args, "--secret")
      if (hasFlag(args, "--secret")) {
        if (!secretName) { console.error("error: --secret requires a secret name"); process.exit(1) }
        // Every positional after the verb other than the ref is literal text, wherever it sits.
        const literals = positionalsExcept(args, ref && /^e\d+$/.test(ref) ? 3 : 2, ["--secret", "--bundle", "--on", "--context"])
        if (literals.length) { console.error("error: --secret and literal text are mutually exclusive"); process.exit(1) }
        emitExit(await send({ type: "ios_type", ref, secret: secretName, bundleId }, contextId), jsonMode)
        return
      }
      const [target, text] = typedWords(args, positionals, 2)
      if (!target || !text) { console.error('error: ios type requires text, e.g. ios type e5 "hello"'); process.exit(1) }
      emitExit(await send({ type: "ios_type", ref: target, text, bundleId }, contextId), jsonMode)
      return
    }

    case "keys": {
      const secretName = flagValue(args, "--secret")
      if (hasFlag(args, "--secret")) {
        if (!secretName) { console.error("error: --secret requires a secret name"); process.exit(1) }
        if (positionalsExcept(args, 2, ["--secret", "--bundle", "--on", "--context"]).length) { console.error("error: --secret and literal text are mutually exclusive"); process.exit(1) }
        emitExit(await send({ type: "ios_keys", secret: secretName, bundleId }, contextId), jsonMode)
        return
      }
      const [text] = typedWords(args, positionals, 1)
      if (!text) { console.error("error: ios keys requires text"); process.exit(1) }
      emitExit(await send({ type: "ios_keys", text: iosKeysText(text), bundleId }, contextId), jsonMode)
      return
    }

    // issue #244: unlock the lock screen with the passcode from the vault. The
    // resident runner wakes the phone, swipes up, and types into SpringBoard's
    // passcode field. `--probe` stops before typing and reports what it found.
    case "unlock": {
      const secretName = flagValue(args, "--secret")
      const probe = hasFlag(args, "--probe")
      if (!probe && (!secretName || hasFlag(args, "--secret") === false)) {
        console.error("error: ios unlock requires --secret <name> (or --probe to check the lock screen without typing)"); process.exit(1)
      }
      const action: Action = { type: "ios_unlock", probe }
      if (secretName) action.secret = secretName
      emitExit(await send(action, contextId), jsonMode)
      return
    }

    case "scroll": {
      emitExit(await send(buildIosScrollAction(args), contextId), jsonMode)
      return
    }

    case "drag": {
      emitExit(await send(buildIosDragAction(args), contextId), jsonMode)
      return
    }

    case "press": {
      const button = args[2]
      if (!button || button.startsWith("--")) { console.error("error: ios press requires home|lock|volume-up|volume-down"); process.exit(1) }
      emitExit(await send({ type: "ios_press", button }, contextId), jsonMode)
      return
    }

    case "gesture": {
      emitExit(await send(buildIosGestureAction(args), contextId), jsonMode)
      return
    }

    case "stream": {
      emitExit(await send(buildIosStreamAction(args), contextId), jsonMode)
      return
    }

    case "frame": {
      // Written by the daemon (it holds the bytes); the path is resolved here so a
      // relative --out means the caller's directory, not the daemon's.
      const out = resolve(process.cwd(), flagValue(args, "--out") ?? `interceptor-ios-frame-${Date.now()}.jpg`)
      if (hasFlag(args, "--out") && !flagValue(args, "--out")) { console.error("error: ios frame --out requires a path"); process.exit(1) }
      const result = await send({ type: "ios_frame", out }, contextId)
      if (result.success && result.data && typeof result.data === "object" && !jsonMode) {
        const d = result.data as { path?: string; seq?: number; ageMs?: number; width?: number; height?: number; running?: boolean }
        console.log(`saved: ${d.path} (frame ${d.seq}, ${d.ageMs} ms old, ${d.width}x${d.height}${d.running ? "" : ", stream stopped"})`)
        return
      }
      emitExit(result, jsonMode)
      return
    }

    case "screenshot": {
      const out = flagValue(args, "--out")
      if (hasFlag(args, "--out") && !out) { console.error("error: ios screenshot --out requires a path"); process.exit(1) }
      const edge = numFlag(args, "--target-max-long-edge")   // pixels: sips wants a whole number
      const format = out?.toLowerCase().endsWith(".png") ? "png" : undefined
      const result = await send({ type: "ios_screenshot", format, targetMaxLongEdge: edge === undefined ? undefined : Math.trunc(edge) }, contextId)
      if (result.success && result.data && typeof result.data === "object") {
        const d = result.data as { dataUrl?: string; format?: string }
        if (d.dataUrl) {
          const base64 = d.dataUrl.split(",")[1] ?? ""
          const ext = d.format === "png" ? "png" : "jpg"
          const filePath = resolve(out ?? `interceptor-ios-screenshot-${Date.now()}.${ext}`)
          await Bun.write(filePath, Buffer.from(base64, "base64"))
          if (jsonMode) console.log(JSON.stringify({ filePath, format: d.format }))
          else console.log(`saved: ${filePath}`)
          return
        }
      }
      emitExit(result, jsonMode)
      return
    }

    case "apps": {
      const all = hasFlag(args, "--all")
      const result = await send({ type: "ios_apps", all }, contextId)
      if (all && result.success && !jsonMode && Array.isArray(result.data)) {
        for (const app of result.data) console.log(`${app.name}\t${app.bundleIdentifier}`)
      } else emitExit(result, jsonMode)
      return
    }

    case "app": {
      const op = args[2]
      const bundleId = args[3]
      if (!op || !bundleId || op.startsWith("--") || bundleId.startsWith("--")) {
        console.error("error: ios app requires launch|activate|terminate <bundleId>"); process.exit(1)
      }
      emitExit(await send({ type: "ios_app", op, bundleId }, contextId), jsonMode)
      return
    }

    default:
      const hint = sub === "launch" ? " Did you mean 'interceptor ios app launch <bundleId>'?" : ""
      console.error(`error: unknown ios verb '${sub}'. Run 'interceptor help ios' for the verb list.${hint}`)
      process.exit(1)
  }
}
