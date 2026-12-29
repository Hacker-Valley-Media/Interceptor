/**
 * cli/lib/mac-name.ts: `AXButton:Save` as the target of `macos click` and `macos type`.
 *
 * A recorded step cannot hold a ref: refs are numbered anew in every session. It holds the control's role and full
 * name, and the app is asked for that control when the step runs. One match is used. None, or more than one, and
 * nothing is sent.
 */
import { sendCommand, type Action } from "../transport"

const NAMED = /^(AX[A-Z][A-Za-z]*):(.+)$/s
export const isMacName = (s: unknown): boolean => typeof s === "string" && NAMED.test(s)

type Found = { ref: string; role?: string; name?: string }

export async function refByName(action: Action, send: typeof sendCommand = sendCommand): Promise<Action> {
  const [, role, name] = NAMED.exec(String(action.ref))!
  const where = { ...(action.app ? { app: action.app } : {}), ...(action.pid !== undefined ? { pid: action.pid } : {}) }
  const r = (await send({ type: "macos_find", query: name, role: role.slice(2), exact: true, ...where })).result
  if (!r.success) throw new Error(r.error ?? "the app did not answer; nothing was sent")
  const same = ((Array.isArray(r.data) ? r.data : []) as Found[]).filter(f => f.role === role.slice(2).toLowerCase() && f.name === name)
  if (same.length === 1) return { ...action, ref: same[0].ref }
  throw new Error(same.length ? `${same.length} controls are ${role}:${name}${action.app ? ` in ${action.app}` : ""}; nothing was sent. Use a ref from interceptor macos tree` : `no control is exactly ${role}:${name}${action.app ? ` in ${action.app}` : ""}; nothing was sent`)
}
