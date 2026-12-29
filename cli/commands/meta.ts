/**
 * cli/commands/meta.ts — status, reload, meta, links, images, forms, info, query, exists, count,
 *                        table, attr, style, events, notify, sessions, capabilities,
 *                        modals, panels
 *
 * Returns null for "status" and "events" (handled locally, no daemon connection needed).
 */

import { existsSync, readFileSync } from "node:fs"
import { EVENTS_PATH } from "../../shared/platform"
import { readDefaultContext } from "../../shared/user-config"
import { parseElementTarget } from "../parse"
import {
  readStatusSnapshot,
  detectConfiguredBrowsers,
  detectMacOSDefaultBrowser,
  describeEvalMain,
  formatStatus,
  snapshotToJson,
  type ContextStatus,
  type StatusSnapshot,
} from "../lib/status-renderer"
import { sendCommand } from "../transport"
import { callDesktopProvider } from "../../daemon/desktop-provider"
import type { DesktopHello } from "../../shared/desktop-contract"

type Action = { type: string; [key: string]: unknown }

/**
 * Best-effort extension-reachability probe (#49). Sends a `tab_list` to the
 * daemon and reads back. Reachable = the response carries at least one
 * interceptor-group tab. Probe is skipped silently when the daemon isn't
 * running, so `status` stays a true local-pre-spawn check by default.
 */
async function probeExtensionReachability(contextId?: string): Promise<{ reachable: boolean; reason?: string }> {
  try {
    const resp = await Promise.race([
      sendCommand({ type: "tab_list" }, undefined, contextId),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("probe timed out after 2s")), 2000)
      ),
    ])
    const result = resp.result
    if (!result.success) {
      return { reachable: false, reason: result.error || "tab_list failed" }
    }
    const tabs = (result.data as Array<unknown>) || []
    if (Array.isArray(tabs) && tabs.length > 0) {
      return { reachable: true }
    }
    return { reachable: false, reason: "no tabs in interceptor group; run 'interceptor open <url>' to verify" }
  } catch (err) {
    return { reachable: false, reason: (err as Error).message }
  }
}

type ContextEntry = { contextId: string; kind?: string; version?: string; builtVersion?: string; extensionId?: string; installType?: string }

/** Every connected context (daemon-local `contexts --verbose`), 2s-bounded. */
async function listContexts(): Promise<ContextEntry[]> {
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const resp = await Promise.race([
      sendCommand({ type: "contexts", verbose: true }, undefined, undefined),
      new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("contexts probe timed out after 2s")), 2000) }),
    ])
    const data = resp.result?.data
    if (!Array.isArray(data)) return []
    return data.map(e => typeof e === "string" ? { contextId: e, kind: "extension" } : e as ContextEntry)
  } catch {
    return []
  } finally {
    // Left running, it keeps the command alive for the full two seconds after its answer.
    clearTimeout(deadline)
  }
}

/** Probe one context: reachability plus page-world eval availability. */
async function probeContextStatus(entry: ContextEntry): Promise<ContextStatus> {
  const base: ContextStatus = {
    contextId: entry.contextId,
    kind: entry.kind ?? "extension",
    version: entry.version,
    builtVersion: entry.builtVersion,
    installType: entry.installType,
    extensionId: entry.extensionId,
    reachable: false,
  }
  if (base.kind !== "extension") return { ...base, reachable: true }
  const [probe, caps] = await Promise.all([
    probeExtensionReachability(entry.contextId),
    Promise.race([
      sendCommand({ type: "capabilities" }, undefined, entry.contextId),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("capabilities probe timed out after 2s")), 2000)),
    ]).then(r => (r.result?.success ? r.result.data : undefined)).catch(() => undefined),
  ])
  return {
    ...base,
    reachable: probe.reachable,
    reason: probe.reason,
    evalMain: caps === undefined ? undefined : describeEvalMain(caps, entry.extensionId),
  }
}

export async function parseMetaCommand(filtered: string[], jsonMode = false, contextId?: string): Promise<Action | null> {
  const cmd = filtered[0]

  switch (cmd) {
    case "status": {
      const verbose = filtered.includes("--verbose") || filtered.includes("--explain") || filtered.includes("-v")
      const snap: StatusSnapshot = readStatusSnapshot()

      if (verbose && snap.nativeDesktop?.binary) {
        const result = await callDesktopProvider({ type: "desktop_hello" }, 2000)
        const hello = result.data as DesktopHello | undefined
        Object.assign(snap.nativeDesktop, {
          reachable: result.success,
          ...(result.success && hello ? { version: hello.version, pid: hello.pid, session: hello.session } : { error: result.error, code: result.code }),
        })
      }

      // Browser-config block (#52) — verbose-only, macOS-only.
      if (verbose && process.platform === "darwin") {
        const configured = detectConfiguredBrowsers()
        const sysDefault = detectMacOSDefaultBrowser()
        let matches: boolean | null = null
        if (sysDefault && configured.length > 0) {
          matches = configured.some(b => b === sysDefault) || (sysDefault === "chrome" || sysDefault === "brave")
            ? configured.includes(sysDefault as "chrome" | "brave")
            : false
        }
        snap.browser = {
          configured,
          systemDefault: sysDefault,
          matches,
        }
      }

      // Extension-reachability probe (#49) — verbose-only, daemon-alive-only.
      // Stays a true local-pre-spawn check otherwise.
      if (verbose && snap.daemon) {
        // Probe every connected context (or just the resolved one) instead of
        // sending one unscoped probe that the daemon refuses when several
        // browser profiles are connected.
        const all = await listContexts()
        const targets = contextId ? all.filter(c => c.contextId === contextId) : all
        if (targets.length > 0) {
          snap.contexts = await Promise.all(targets.map(probeContextStatus))
          // The aggregate line follows a reachable extension when there is one,
          // so an unreachable profile listed first does not hide a working one.
          const extensions = snap.contexts.filter(c => c.kind === "extension")
          const first = extensions.find(c => c.reachable) ?? extensions[0] ?? snap.contexts[0]
          snap.extension = { probed: true, reachable: first.reachable, reason: first.reason }
        } else {
          const probe = await probeExtensionReachability(contextId)
          snap.extension = { probed: true, ...probe }
        }
        // Surface the extension-resolved tab-lifecycle policy so agents
        // can observe the reuse/idle-close behavior. Best-effort, 2s-bounded.
        const lifecycleContext = contextId ?? (snap.contexts?.find(c => c.kind === "extension" && c.reachable)?.contextId)
        if (snap.extension.reachable && (lifecycleContext || (snap.contexts?.length ?? 0) <= 1)) {
          try {
            const resp = await Promise.race([
              sendCommand({ type: "status" }, undefined, lifecycleContext),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("status probe timed out after 2s")), 2000)
              ),
            ])
            const data = resp.result?.data as { tabLifecycle?: StatusSnapshot["tabLifecycle"] } | undefined
            if (data?.tabLifecycle) snap.tabLifecycle = data.tabLifecycle
          } catch {}
        }
      } else if (verbose && !snap.daemon) {
        snap.extension = { probed: false, reachable: false, reason: "daemon not running" }
      }

      if (jsonMode) {
        console.log(JSON.stringify(snapshotToJson(snap), null, 2))
      } else {
        console.log(formatStatus(snap, { verbose }))
      }
      return null
    }

    case "events": {
      const eventsPath = EVENTS_PATH
      if (!existsSync(eventsPath)) {
        console.log("no events yet")
        return null
      }
      const tail = filtered.includes("--tail")
      if (tail) {
        const proc = Bun.spawn(["tail", "-f", eventsPath], { stdout: "inherit", stderr: "inherit" })
        await proc.exited
      } else {
        const since = filtered.includes("--since")
          ? parseInt(filtered[filtered.indexOf("--since") + 1])
          : 0
        const content = readFileSync(eventsPath, "utf-8").trim()
        if (!content) { console.log("no events yet"); return null }
        const lines = content.split("\n")
        for (const line of lines) {
          try {
            const event = JSON.parse(line)
            if (since && new Date(event.timestamp).getTime() < since) continue
            if (jsonMode) {
              console.log(line)
            } else {
              console.log(`${event.timestamp} ${event.event}${event.requestId ? ` [${event.requestId.slice(0, 8)}]` : ""}${event.action ? ` ${event.action}` : ""}${event.duration !== undefined ? ` ${event.duration}ms` : ""}${event.error ? ` error=${event.error}` : ""}`)
            }
          } catch {}
        }
      }
      return null
    }

    case "reload": {
      // An older Safari extension carries the reload out, and Safari does not start it again. A reload that names no
      // browser goes to the only one there is, or to the saved default.
      const ids = contextId ? [contextId] : (await listContexts()).filter(c => c.kind === "extension").map(c => c.contextId)
      if ((ids.length === 1 ? ids[0] : ids.find(id => id === readDefaultContext())) === "safari") {
        console.error("error: Safari does not start the extension again after a reload, so nothing was sent. New extension code comes with the Interceptor Safari package: install it, then quit and reopen Safari")
        process.exit(1)
      }
      return { type: "reload_extension" }
    }

    case "meta":
      return { type: "meta" }

    case "links":
      return { type: "links" }

    case "images":
      return { type: "images" }

    case "forms":
      return { type: "forms" }

    case "page_info":
    case "info":
      return { type: "page_info" }

    case "query":
      return { type: "query", selector: filtered[1] }

    case "exists":
      return { type: "exists", selector: filtered[1] }

    case "count":
      return { type: "count", selector: filtered[1] }

    case "table":
      return filtered[1]
        ? { type: "table_data", selector: filtered[1] }
        : { type: "table_data" }

    case "attr":
      if (filtered[1] === "set") {
        return { type: "attr_set", ...parseElementTarget(filtered[2]), name: filtered[3], value: filtered[4] }
      } else {
        return { type: "attr_get", ...parseElementTarget(filtered[1]), name: filtered[2] }
      }

    case "style": {
      const sub = filtered[1]
      if (sub === "inject") {
        const cssIdx = filtered.indexOf("--css")
        const css = cssIdx !== -1 ? filtered[cssIdx + 1] : undefined
        if (!css?.trim() || css.startsWith("--")) throw new Error("style inject requires --css <rules>")
        const frameIdsIdx = filtered.indexOf("--frame-ids")
        const frameIds = frameIdsIdx !== -1
          ? filtered[frameIdsIdx + 1]?.split(",").map((s: string) => parseInt(s.trim(), 10)).filter((n: number) => Number.isFinite(n))
          : undefined
        const origin = filtered.includes("--author") ? "AUTHOR" : "USER"
        const action: Action = { type: "style_inject", css, origin }
        if (frameIds && frameIds.length) action.frameIds = frameIds
        else action.allFrames = !filtered.includes("--top-only")
        return action
      }
      if (sub === "remove") {
        const handle = filtered[2]
        if (!handle?.trim() || handle.startsWith("--")) throw new Error("style remove requires a handle")
        return { type: "style_remove", handle }
      }
      return { type: "style_get", ...parseElementTarget(filtered[1]), property: filtered[2] }
    }

    case "notify":
      return { type: "notification_create", title: filtered[1], message: filtered.slice(2).join(" ") }

    case "sessions":
      if (filtered[1] === "restore") {
        // First non-flag argument (previously `filtered[2]`, which swallowed
        // flags — `sessions restore --json` sent "--json" as the sessionId).
        const sessionId = filtered.slice(2).find(a => !a.startsWith("-"))
        // No-arg restore is deliberately refused: Chrome restores "whatever
        // closed most recently", which can be the user's own window. An undo
        // must name its target.
        if (!sessionId) {
          console.error("error: sessions restore requires a <sessionId> — run 'interceptor sessions' to list recently closed tabs/windows. (No-arg restore is disabled: it reopens whatever closed most recently, which may be the user's own window.)")
          process.exit(1)
        }
        // Default reopens in the background; --activate asks for the browser's own
        // restore, which brings the restored tab to the front.
        return { type: "session_restore", sessionId, ...(filtered.includes("--activate") ? { active: true } : {}) }
      } else {
        const max = filtered.slice(1).find(a => !a.startsWith("-"))
        if (max && (!/^\d+$/.test(max) || !Number.isSafeInteger(Number(max)))) {
          console.error(`error: invalid sessions count '${max}'. Use sessions [count] or sessions restore <id>.`)
          process.exit(1)
        }
        return { type: "session_list", maxResults: max ? parseInt(max) : 10 }
      }

    case "capabilities":
      return { type: "capabilities" }

    case "modals":
      return { type: "modals" }

    case "panels":
      return { type: "panels" }

    default:
      console.error(`error: unknown meta command '${cmd}'`)
      process.exit(1)
  }
}
