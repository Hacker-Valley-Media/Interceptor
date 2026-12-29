// The daemon's WebSocket port is per OS user (shared/platform.ts derivePorts:
// uid 501 keeps 19222). The native host runs as the browsing user and reports
// the port in its pong; until then, and on hosts without native messaging, the
// primary account's port is dialed. By IP, not `localhost`: the daemon binds
// 127.0.0.1 only.
export const DEFAULT_WS_PORT = 19222
let wsPort = DEFAULT_WS_PORT
const listeners = new Set<(port: number) => void>()

export function wsEndpoint(): string {
  return `ws://127.0.0.1:${wsPort}`
}

export function currentWsPort(): number {
  return wsPort
}

/** Adopt a port learned from the native host. Returns true when it changed. */
export function adoptWsPort(port: unknown): boolean {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || port === wsPort) return false
  wsPort = port
  try { void chrome.storage?.session?.set({ wsPort: port }) } catch {}
  for (const fn of listeners) fn(port)
  return true
}

// What the daemon gives this browser over native messaging, and it registers with, to show that it runs our extension. It
// lasts as long as the daemon does. While a native host may still answer, a registration waits for it a moment.
let proof: string | undefined
let proofSettled = false
const waiting = new Set<() => void>()

/** What a pong said; a daemon from before 2.1.36 gives none. */
export function adoptProof(value: unknown): string | undefined {
  const next = typeof value === "string" ? value : undefined
  if (next !== proof) try { void chrome.storage?.session?.set({ browserProof: next ?? null }) } catch {}
  proof = next
  settleProof()
  return next
}

/** Nothing to wait for: the answer is there, or none will come. */
export function settleProof(): void {
  proofSettled = true
  for (const go of waiting) go()
  waiting.clear()
}

/** The native host is gone, and its daemon with the proof may be too. */
export function doubtProof(): void { proofSettled = false }

export async function currentProof(waitMs: number): Promise<string | undefined> {
  if (!proofSettled && waitMs > 0) await new Promise<void>((go) => { waiting.add(go); setTimeout(go, waitMs) })
  return proof
}

export function onWsPortChange(fn: (port: number) => void): void {
  listeners.add(fn)
}

/** Service-worker restart: reuse the port and the proof the last pong reported. */
export function restoreWsPort(): void {
  try {
    void chrome.storage?.session?.get(["wsPort", "browserProof"]).then((v) => {
      adoptWsPort(v?.wsPort)
      if (proofSettled || typeof v?.browserProof !== "string") return
      proof = v.browserProof
      settleProof()
    }).catch(() => {})
  } catch {}
}
