import { AsyncLocalStorage } from "node:async_hooks"
import { iosHostTimeMs } from "../../shared/ios-clock"

export type IosCaller = { readonly readyState: number }
export const EXPIRED = "the phone's helper was reconnecting; nothing was sent"

// A channel is shared by concurrent requests. Keep the deadline with the caller.
const request = new AsyncLocalStorage<{ deadline: number; expires: number; caller?: IosCaller; dispatched: boolean }>()

export function withIosCaller<T>(deadlineMs: unknown, caller: IosCaller | undefined, run: () => T, monotonicDeadlineMs?: unknown): T {
  // A nested runner callback belongs to the outer web or Instruments request.
  if (deadlineMs === undefined && monotonicDeadlineMs === undefined && !caller && request.getStore()) return run()
  const deadline = deadlineMs === undefined ? Infinity : typeof deadlineMs === "number" && Number.isFinite(deadlineMs) ? deadlineMs : 0
  // A wall-clock correction during a reconnect must never extend a caller's wait.
  let expires = performance.now() + (deadline - Date.now())
  if (monotonicDeadlineMs !== undefined) {
    const now = performance.now()
    const host = iosHostTimeMs()
    const left = host !== undefined && typeof monotonicDeadlineMs === "number" && Number.isFinite(monotonicDeadlineMs)
      ? monotonicDeadlineMs - host : 0
    expires = Math.min(expires, now + left)
  }
  return request.run({ deadline, expires, caller, dispatched: false }, run)
}

export function callerExpired(): boolean {
  const current = request.getStore()
  return !!current && ((remainingIosBudget() ?? Infinity) <= 0 || !!current.caller && current.caller.readyState !== 1)
}

export function remainingIosBudget(): number | undefined {
  const current = request.getStore()
  if (current && Number.isFinite(current.expires)) {
    return Math.min(current.deadline - Date.now(), current.expires - performance.now())
  }
}

/** Whether the present request has sent anything to the phone. */
export const iosDispatched = (): boolean => request.getStore()?.dispatched !== false

export function beforeIosDispatch(): void {
  const current = request.getStore()
  if (!current) return
  if (callerExpired()) throw new Error(current.dispatched ? "caller stopped waiting after a previous step. No further input was sent. Check the screen before retrying." : EXPIRED)
  current.dispatched = true
}
