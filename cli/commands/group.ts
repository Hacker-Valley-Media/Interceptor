/**
 * cli/commands/group.ts — named per-agent tab groups.
 *
 *   interceptor group list             All live tab groups (label, title, color, tab count)
 *   interceptor group close <label>    Atomically close every tab in a named group
 *   interceptor group prune [label...] Delete closed saved groups (cli/commands/group-prune.ts)
 *
 * Scoping day-to-day work into a group is the global `--group <label>` flag
 * (or $INTERCEPTOR_GROUP), not a subcommand here.
 */

import { GROUP_LABEL_RE } from "../parse"
import type { DaemonResponse, DaemonResult } from "../transport"

type Action = { type: string; [key: string]: unknown }

type SendFn = (action: Action, tabId?: number, contextId?: string) => Promise<DaemonResponse>

/** Browser-extension context ids the daemon currently holds (daemon-local). */
export async function listExtensionContextIds(send: SendFn): Promise<string[]> {
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const resp = await Promise.race([
      send({ type: "contexts", verbose: true }, undefined, undefined),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("contexts probe timed out after 2s")), 2000)
      }),
    ])
    const data = resp.result?.data
    if (!Array.isArray(data)) return []
    return data
      .map(e => typeof e === "string" ? { contextId: e, kind: "extension" } : e as { contextId: string; kind?: string })
      .filter(e => (e.kind ?? "extension") === "extension")
      .map(e => e.contextId)
  } catch {
    return []
  } finally {
    clearTimeout(deadline)
  }
}

/**
 * Tab groups live per browser profile, and an agent cleaning up rarely knows
 * which profile holds its group: `group list` / `group close` without
 * --context were refused 163 times in the 2026-09-10 review. With several
 * extension contexts connected and no context resolved, fan out: `list`
 * merges every context's groups tagged with `context`; `close` closes the
 * group wherever it exists and says where.
 */
export async function runGroupAcrossContexts(action: Action, contextIds: string[], send: SendFn): Promise<DaemonResult> {
  const results = await Promise.all(contextIds.map(async contextId => {
    try {
      const resp = await send(action, undefined, contextId)
      return { contextId, result: resp.result }
    } catch (err) {
      return { contextId, result: { success: false, error: (err as Error).message } as DaemonResult }
    }
  }))

  if (action.type === "group_list") {
    const merged: unknown[] = []
    const failures: string[] = []
    for (const { contextId, result } of results) {
      if (result.success && Array.isArray(result.data)) {
        for (const g of result.data) merged.push({ context: contextId, ...(g as Record<string, unknown>) })
      } else if (!result.success) {
        failures.push(`${contextId}: ${result.error ?? "group_list failed"}`)
      }
    }
    if (merged.length === 0 && failures.length === results.length) {
      return { success: false, error: `group list failed in every context (${failures.join("; ")})` }
    }
    return { success: true, data: merged, ...(failures.length ? { warning: `unreachable: ${failures.join("; ")}` } : {}) } as DaemonResult
  }

  // An absent group needs no cleanup. A failed profile still needs verification.
  const closed = results.filter(r => r.result.success)
  const dataOf = (r: DaemonResult) => (typeof r.data === "object" && r.data) ? r.data as Record<string, unknown> : {}
  const failures = results.filter(r => !r.result.success && !/^group .*not found/i.test(r.result.error ?? ""))
    .map(r => `${r.contextId}: ${r.result.error ?? "group_close failed"}`)
  if (closed.length) {
    const rows = closed.map(c => ({ context: c.contextId, ...dataOf(c.result) }))
    const data = rows.length === 1 ? rows[0] : { closed: rows }
    if (failures.length) return { success: false, data, error: `closed in ${closed.map(c => c.contextId).join(", ")}. Check remaining profiles: ${failures.join("; ")}` }
    return { success: true, data }
  }
  if (failures.length) return { success: false, error: failures.join("; ") }
  return { success: false, error: `group '${String(action.label)}' not found in any connected context (checked: ${contextIds.join(", ")})` }
}

/** Mark the caller's own group (session or explicit) in `group list`. */
export function markOwnGroup(result: DaemonResult, ownLabel: string | undefined): DaemonResult {
  if (!ownLabel || !Array.isArray(result.data)) return result
  for (const row of result.data as Record<string, unknown>[]) {
    if (row && row.label === ownLabel) row.own = true
  }
  return result
}

export function parseGroupCommand(filtered: string[], ownLabel?: string): Action {
  const sub = filtered[1]

  if (sub === "list" || sub === undefined) {
    return { type: "group_list" }
  }

  if (sub === "close") {
    // No label closes the caller's own group (its session group, or the
    // explicit --group / INTERCEPTOR_GROUP it runs under).
    const label = filtered[2] ?? ownLabel
    if (!label || !GROUP_LABEL_RE.test(label)) {
      console.error("error: usage: interceptor group close <label>   (label: [A-Za-z0-9_-]{1,32}; with no label it closes your own session group, and this shell has none)")
      process.exit(1)
    }
    return { type: "group_close", label }
  }

  console.error("error: usage: interceptor group list | interceptor group close <label> | interceptor group prune [label...] [--dry-run]")
  process.exit(1)
}
