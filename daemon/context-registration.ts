import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { APP_CONTEXT_PREFIX } from "../shared/cdp-app"
import { isExtensionInstallType, type ExtensionInstallType } from "../shared/extension-identity"

export type ContextSocket = {
  send: (data: string) => void
  close?: (code?: number, reason?: string) => void
  __contextId?: string
  __native?: boolean
  /** Manifest version the extension registered with (issue #241). */
  __version?: string
  /** Version the running worker was built as; 2.1.36 is the first that says so. */
  __builtVersion?: string
  /** chrome.runtime.id; the store install and the unpacked copy share it since 0.25.0. */
  __extensionId?: string
  /** chrome.management.getSelf().installType: development = unpacked, normal = store. */
  __installType?: ExtensionInstallType
  /** It has shown that it runs our extension. */
  __proven?: boolean
}

/** Names that a browser on this computer has proven to be its own, also while it is closed. */
export class ProvenNames {
  private names = new Set<string>()
  constructor(private path: string, private log: (msg: string) => void = () => {}) {
    try {
      const saved: unknown = JSON.parse(readFileSync(path, "utf-8"))
      if (Array.isArray(saved)) for (const name of saved) if (typeof name === "string") this.names.add(name)
    } catch {}
  }
  get known(): boolean { return this.names.size > 0 }
  has(name: string): boolean { return this.names.has(name) }
  /** `previous` is the name the same browser had until now. */
  keep(name: string, previous?: string): void {
    // A page of a desktop app loses its proof with every daemon, so its name stays open to it.
    const added = !name.startsWith(APP_CONTEXT_PREFIX) && !this.names.has(name) && !!this.names.add(name)
    const freed = previous !== undefined && this.names.delete(previous)
    if (!added && !freed) return
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(this.path, JSON.stringify([...this.names], null, 2) + "\n", { mode: 0o600 })
    } catch (err) { this.log(`could not save the names of the browsers: ${(err as Error).message}`) }
  }
}

const SAFARI_HANDLER = `identifier "com.interceptor.safari.Extension" and anchor apple generic and certificate leaf[subject.OU] = "TPWBZD35WW"`
async function output(cmd: string[]): Promise<{ code: number | null; out: string }> {
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 15_000 })
  const out = await new Response(child.stdout).text()
  await child.exited
  return { code: child.signalCode ? null : child.exitCode, out }
}
/**
 * Whether the connection that comes from this port is held by our Safari extension's handler. Safari gives it no native
 * messaging to us and it sends no Origin, but the program at the other end is signed. Undefined: it could not be found out.
 */
export async function isSafariHandler(port: number | undefined, run = output): Promise<boolean | undefined> {
  if (process.platform !== "darwin" || !port) return false
  const holders = await run(["/usr/sbin/lsof", "-nP", "-a", `-iTCP@127.0.0.1:${port}`, "-sTCP:ESTABLISHED", "-Fpn"])
  if (holders.code === null) return undefined
  const pids = holders.out.split(/^p/m).filter(p => p.includes(`:${port}->`)).map(p => p.split("\n")[0]).filter(p => /^\d+$/.test(p))
  if (pids.length === 0) return false
  const { code } = await run(["/usr/bin/codesign", "--verify", "--strict", `-R=${SAFARI_HANDLER}`, ...pids])
  return code === null ? undefined : code === 0
}

export type ContextKind = "extension" | "runtime" | "cdp" | "ios"

export type ContextDescription = {
  contextId: string
  kind: ContextKind
  version?: string
  /** Empty when the worker did not say. A daemon from before 2.1.36 leaves the field out. */
  builtVersion?: string
  /** Whether it has shown that it runs our extension. A daemon that does not ask for it leaves the field out. */
  proven?: boolean
  extensionId?: string
  installType?: ExtensionInstallType
  /** True when the native-messaging relay Chrome spawned belongs to this extension ID. */
  native?: boolean
}

/** Copy the identity fields of an `extension` registration onto its socket.
 *  Every field is optional so a 0.24.x extension (version only) or an older one
 *  (context id only) registers exactly as before. */
export function recordExtensionIdentity(
  sock: ContextSocket,
  payload: { version?: unknown; builtVersion?: unknown; extensionId?: unknown; installType?: unknown },
): void {
  sock.__version = typeof payload.version === "string" ? payload.version : undefined
  sock.__builtVersion = typeof payload.builtVersion === "string" ? payload.builtVersion : undefined
  sock.__extensionId = typeof payload.extensionId === "string" && /^[a-p]{32}$/.test(payload.extensionId)
    ? payload.extensionId
    : undefined
  sock.__installType = isExtensionInstallType(payload.installType) ? payload.installType : undefined
}

/**
 * `contexts` returns plain ids by default — the CLI's `contexts` verb and every
 * script that parses it depend on that shape. The verbose form adds the kind
 * and, for browser extensions, the manifest version they registered with, so
 * `interceptor diagnose` can show a stale extension snapshot next to the CLI
 * version (issue #241: a browser keeps the old extension loaded after a pkg
 * install until it is reloaded).
 */
export function describeContexts(
  ids: string[],
  lookup: (contextId: string) => ContextSocket | undefined,
  prefixes: { runtime: string; cdp: string; ios: string },
  nativeExtensionId?: string,
): ContextDescription[] {
  return ids.map((contextId) => {
    const kind: ContextKind = contextId.startsWith(prefixes.runtime) ? "runtime"
      : contextId.startsWith(prefixes.cdp) ? "cdp"
      : contextId.startsWith(prefixes.ios) ? "ios"
      : "extension"
    const sock = lookup(contextId)
    const out: ContextDescription = { contextId, kind }
    if (sock?.__version) out.version = sock.__version
    if (kind === "extension") {
      out.builtVersion = sock?.__builtVersion ?? ""
      out.proven = sock?.__proven === true
      if (sock?.__extensionId) out.extensionId = sock.__extensionId
      if (sock?.__installType) out.installType = sock.__installType
      if (nativeExtensionId && sock?.__extensionId === nativeExtensionId) out.native = true
    }
    return out
  })
}

export type ContextConflictMessage = {
  type: "context_conflict"
  contextId: string
  error: string
}

export type ContextRegisteredMessage = {
  type: "context_registered"
  contextId: string
}

export type ContextClaimResult =
  | {
      status: "registered"
      contextId: string
      previousContextId?: string
      message: ContextRegisteredMessage
    }
  | {
      status: "conflict"
      contextId: string
      message: ContextConflictMessage
    }

export function contextConflictMessage(contextId: string): ContextConflictMessage {
  return {
    type: "context_conflict",
    contextId,
    error: `context '${contextId}' is already in use`,
  }
}

export function contextRegisteredMessage(contextId: string): ContextRegisteredMessage {
  return {
    type: "context_registered",
    contextId,
  }
}

export function claimContextId(
  contextMap: Map<string, ContextSocket>,
  ws: ContextSocket,
  contextId: string,
  names?: ProvenNames,
): ContextClaimResult {
  const existing = contextMap.get(contextId)
  const holder = existing === ws ? undefined : existing
  // A proven browser gets its name back from one that is not, and nobody else gets it while that browser is closed.
  if (ws.__proven ? holder?.__proven : holder || names?.has(contextId)) {
    return {
      status: "conflict",
      contextId,
      message: contextConflictMessage(contextId),
    }
  }

  const previousContextId = ws.__contextId
  if (previousContextId && previousContextId !== contextId && contextMap.get(previousContextId) === ws) {
    contextMap.delete(previousContextId)
  }

  ws.__contextId = contextId
  contextMap.set(contextId, ws)
  if (holder) {
    holder.__contextId = undefined
    holder.close?.(1000, "the browser this name belongs to is back")
  }
  if (ws.__proven) names?.keep(contextId, previousContextId === contextId ? undefined : previousContextId)

  return {
    status: "registered",
    contextId,
    previousContextId: previousContextId && previousContextId !== contextId ? previousContextId : undefined,
    message: contextRegisteredMessage(contextId),
  }
}
