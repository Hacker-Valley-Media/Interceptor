/**
 * daemon/ios/channel.ts — the device transport the IosManager drives, plus the
 * native `RunnerChannel` over the dial-in WebSocket.
 *
 * `IosDeviceChannel` is the small contract the manager's verb handlers call
 * (tap/type/source/screenshot/…). Two implementations satisfy it:
 *   - `RunnerChannel` (default) — talks to our own on-device InterceptorRunner
 *     (XCUITest), which dialed INTO the daemon WS. No WebDriverAgent, no usbmux
 *     HTTP forward; the runner actuates via public XCUITest APIs.
 *   - `WdaClient` (legacy `--wda-url`) — HTTP to a running WebDriverAgent. Kept
 *     as a deprecated escape hatch; it already implements this interface.
 *
 * Host-side post-processing (tree formatting, ref registry, sips screenshot
 * resize) lives in the manager and is identical for both channels — the channel
 * only moves raw bytes to/from the device.
 */

import { IOS_RUNNER_OPS } from "../../shared/ios-device"
import { beforeIosDispatch, callerExpired, remainingIosBudget } from "./deadline"

export type IosWindowSize = { x: number; y: number; width: number; height: number }

/** One finger of a multi-touch gesture: samples in screen points, `t` in milliseconds. */
export type GestureSample = { x: number; y: number; t: number }
export type GestureFinger = GestureSample[]

/** The device transport contract the manager's verb handlers depend on. */
export interface IosDeviceChannel {
  /** Liveness probe. Resolves when the device channel is reachable. */
  status(): Promise<unknown>
  /** Establish a logical session (optionally launching `bundleId`). Returns an id. */
  createSession(bundleId?: string): Promise<string>
  getSession(): string | undefined
  deleteSession(): Promise<void>
  /** Foreground app element tree (XCUIElement snapshot serialization). */
  source(): Promise<unknown>
  windowSize(): Promise<IosWindowSize>
  /** Full-resolution screenshot as base64 PNG. */
  screenshot(): Promise<string>
  tap(x: number, y: number): Promise<void>
  drag(fromX: number, fromY: number, toX: number, toY: number, durationSec?: number): Promise<void>
  /** Type into the foreground app, or into `bundleId` (e.g. SpringBoard for a passcode sheet). */
  sendKeys(text: string, bundleId?: string, expectedBundleId?: string): Promise<void>
  pressButton(name: string): Promise<unknown>
  launchApp(bundleId: string): Promise<void>
  activateApp(bundleId: string): Promise<void>
  terminateApp(bundleId: string): Promise<void>
}

/** Minimal Bun ServerWebSocket shape we need (send + best-effort close). */
export type RunnerSocket = { send: (data: string) => unknown; close?: () => void }

/** Result frame the runner replies with for every op. */
export type RunnerResult = { success: boolean; data?: unknown; error?: string }

/** The phone's answer to an op that is too late by its own clock. It looks before it does anything. */
const TOO_LATE = "expired before it ran; nothing was done"

// A phone-started helper can outlive the daemon. Keep the existing r<digits> wire format.
let nextId = BigInt("0x" + crypto.randomUUID().replaceAll("-", ""))

/**
 * Drives the on-device InterceptorRunner over its dial-in WebSocket. Every verb
 * is a `{ id, op, ...args }` frame; the runner answers `{ id, result }`. The
 * channel correlates by id and times out so a wedged device never hangs a verb.
 */
export class RunnerChannel implements IosDeviceChannel {
  private registeredAt = performance.now()
  private clockSetup?: { deadline: number; promise: Promise<boolean>; resolve: (ready: boolean) => void }
  /** This connection's registration ack. The phone sends its clock each time it gets it. */
  private ack?: string
  private sampled = new Set<() => void>()
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private readonly sessionId = "runner"

  constructor(private ws: RunnerSocket, private timeoutMs = 60_000, clockDeadline?: number) {
    if (clockDeadline !== undefined) this.clockSetup = { deadline: clockDeadline, ...Promise.withResolvers<boolean>() }
  }

  /** For a phone that confirms its clock: what the daemon answered to its registration, word for word. */
  keepAck(ack: string): void { this.ack = ack }

  confirmClock(elapsedMs: unknown): void {
    const setup = this.clockSetup
    const now = performance.now()
    if (setup && now >= setup.deadline || typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs < 0) return
    // Both receipts give upper bounds on the Mac time when the phone started
    // its clock. Use the tighter bound so either frame can be slow. One asked
    // for later is another bound, from a connection of any age.
    this.registeredAt = Math.min(this.registeredAt, now - (setup ? Math.min(elapsedMs, this.timeoutMs) : elapsedMs))
    for (const done of this.sampled) done()
    if (!setup) return
    this.clockSetup = undefined
    setup.resolve(true)
  }

  private async waitForClock(setup: NonNullable<RunnerChannel["clockSetup"]>): Promise<void> {
    const socket = this.ws
    const waitMs = Math.min(setup.deadline - performance.now(), remainingIosBudget() ?? Infinity)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (waitMs > 0 && await Promise.race([
        setup.promise,
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs) }),
      ]) && this.ws === socket) return
      throw new Error("ios runner did not finish clock registration; nothing was sent")
    } finally {
      clearTimeout(timer)
    }
  }

  /** Asks the phone for its clock once more, for no longer than the caller still waits. True when that corrected it. */
  private async clockCorrected(): Promise<boolean> {
    const { ws, ack, registeredAt } = this
    const left = remainingIosBudget() ?? this.timeoutMs
    if (!ack || left <= 0) return false
    let done = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    await new Promise<void>((resolve) => {
      done = resolve
      this.sampled.add(done)
      timer = setTimeout(done, left)
      try { ws.send(ack) } catch { done() }
    })
    clearTimeout(timer)
    this.sampled.delete(done)
    return this.ws === ws && this.registeredAt < registeredAt && !callerExpired()
  }

  /**
   * Send an op and await the runner's `{ id, result }` reply (data on success). When both clock samples of the
   * registration were late, every op looks older to the phone than it is. So its refusal is checked, once.
   */
  private async send<T = unknown>(op: string, args: Record<string, unknown> = {}, expired = false): Promise<T> {
    try { return await this.sendOnce<T>(op, args, expired) } catch (err) {
      if (expired || (err as Error).message !== TOO_LATE || !await this.clockCorrected()) throw err
      return this.sendOnce<T>(op, args)
    }
  }

  private async sendOnce<T = unknown>(op: string, args: Record<string, unknown> = {}, expired = false): Promise<T> {
    if (this.clockSetup) await this.waitForClock(this.clockSetup)
    const id = `r${nextId++}`
    const elapsed = performance.now() - this.registeredAt
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ios runner op '${op}' timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      try {
        // The phone started its clock at or before this origin, so elapsed time
        // includes transit and queue time without synced wall clocks.
        const budgetMs = remainingIosBudget()
        const expiresAfterRegistrationMs = elapsed + Math.min(budgetMs ?? this.timeoutMs, this.timeoutMs)
        const frame = JSON.stringify({ ...args, id, op, budgetMs: expired ? 0 : budgetMs, expiresAfterRegistrationMs })
        beforeIosDispatch()
        this.ws.send(frame)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private checked?: Promise<boolean>
  /**
   * Whether the helper checks a deadline and the app a ref belongs to (both arrived in 2.1.32).
   * Asked once per connection: a ping that has already expired is answered by an older helper
   * and refused by a current one.
   */
  checksTargets(): Promise<boolean> {
    return this.checked ??= this.send(IOS_RUNNER_OPS.ping, {}, true).then(() => false, (error: Error) => {
      if (error.message.startsWith("expired before it ran")) return true
      this.checked = undefined
      throw error
    })
  }

  /** Called by the manager when the runner replies `{ id, result }`. */
  handleResponse(id: string, result: RunnerResult | undefined): void {
    const p = this.pending.get(id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(id)
    if (result?.success) p.resolve(result.data)
    else p.reject(new Error(result?.error || "ios runner op failed"))
  }

  /** Reject every in-flight op (their replies died with the socket) but keep the channel usable. */
  failInflight(reason = "ios runner disconnected"): void {
    this.clockSetup?.resolve(false)
    this.ack = undefined
    for (const done of this.sampled) done()
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    this.pending.clear()
  }

  /** Point future ops at the socket a re-dialing runner registered on (same runner, same token). */
  rebind(ws: RunnerSocket, clockDeadline?: number): void {
    this.registeredAt = performance.now()
    this.clockSetup?.resolve(false)
    this.clockSetup = clockDeadline === undefined
      ? undefined
      : { deadline: clockDeadline, ...Promise.withResolvers<boolean>() }
    this.checked = undefined
    this.ack = undefined
    this.ws = ws
  }

  /** Reject all in-flight ops (runner disconnected / context torn down). */
  teardown(): void {
    this.failInflight()
    try { this.ws.close?.() } catch {}
  }

  // ── IosDeviceChannel ─────────────────────────────────────────────────────────
  async status(): Promise<unknown> { return this.send(IOS_RUNNER_OPS.ping) }

  async createSession(bundleId?: string): Promise<string> {
    if (bundleId) await this.send(IOS_RUNNER_OPS.app, { action: "launch", bundleId })
    return this.sessionId
  }
  getSession(): string | undefined { return this.sessionId }
  async deleteSession(): Promise<void> { /* the runner has no server-side session to delete */ }

  async source(): Promise<unknown> { return this.send(IOS_RUNNER_OPS.source) }

  async windowSize(): Promise<IosWindowSize> {
    const v = await this.send<{ width?: number; height?: number }>(IOS_RUNNER_OPS.windowSize)
    return { x: 0, y: 0, width: Number(v?.width) || 0, height: Number(v?.height) || 0 }
  }

  async screenshot(): Promise<string> {
    const b64 = await this.send<string>(IOS_RUNNER_OPS.screenshot)
    if (typeof b64 !== "string" || !b64) throw new Error("ios runner returned no screenshot data")
    return b64
  }

  async tap(x: number, y: number): Promise<void> { await this.send(IOS_RUNNER_OPS.tap, { x, y }) }

  async drag(fromX: number, fromY: number, toX: number, toY: number, durationSec = 0.5): Promise<void> {
    await this.send(IOS_RUNNER_OPS.drag, { fromX, fromY, toX, toY, duration: durationSec })
  }

  async sendKeys(text: string, bundleId?: string, expectedBundleId?: string): Promise<void> {
    await this.send(IOS_RUNNER_OPS.keys, { text, bundleId, expectedBundleId })
  }
  /** issue #244: lock-screen passcode entry (see the runner's `unlock` op). */
  async unlock(passcode?: string, probe = false): Promise<unknown> { return this.send(IOS_RUNNER_OPS.unlock, { passcode: passcode ?? "", probe }) }

  async pressButton(name: string): Promise<unknown> { return this.send(IOS_RUNNER_OPS.press, { name }) }

  /** One multi-touch record: `fingers` is [[{x, y, t}]] with t in ms from the record start. */
  async gesture(fingers: GestureFinger[]): Promise<unknown> { return this.send(IOS_RUNNER_OPS.gesture, { fingers }) }

  /** Frame push loop on the runner: start (fps, scale, quality), stop, or status. Returns the runner-side stats. */
  async stream(action: "start" | "stop" | "status", opts: { fps?: number; scale?: number; quality?: number } = {}): Promise<unknown> {
    return this.send(IOS_RUNNER_OPS.stream, { action, ...opts })
  }

  /** Diagnostic passthrough for an arbitrary runner op (e.g. "fgdebug"). */
  async rawOp(op: string, args: Record<string, unknown> = {}): Promise<unknown> { return this.send(op, args) }

  async launchApp(bundleId: string): Promise<void> { await this.send(IOS_RUNNER_OPS.app, { action: "launch", bundleId }) }
  async activateApp(bundleId: string): Promise<void> { await this.send(IOS_RUNNER_OPS.app, { action: "activate", bundleId }) }
  async terminateApp(bundleId: string): Promise<void> { await this.send(IOS_RUNNER_OPS.app, { action: "terminate", bundleId }) }
}
