/**
 * cli/commands/init.ts — interceptor init
 *
 * Bootstraps the local runtime explicitly: spawns the daemon (if not already
 * running), then prints the same status output `interceptor status` would
 * emit. Idempotent — re-running when the daemon is already running just
 * prints the status; nothing is restarted.
 *
 * `init` and `status` share `lib/status-renderer.ts` so their output format
 * never drifts. After bootstrap actions complete, init invokes the same
 * renderer status uses.
 *
 * Explicitly does NOT touch the browser: no tab creation, no content-script
 * injection, no extension probing (unless `--verbose` is passed, in which
 * case the same probe `status --verbose` runs).
 */

import { ensureDaemon } from "../daemon-spawn"
import {
  readStatusSnapshot,
  detectConfiguredBrowsers,
  detectMacOSDefaultBrowser,
  formatStatus,
  snapshotToJson,
  type StatusSnapshot,
} from "../lib/status-renderer"
import { sendCommand } from "../transport"

async function probe(): Promise<{ reachable: boolean; reason?: string }> {
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const resp = await Promise.race([
      sendCommand({ type: "tab_list" }, undefined),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("probe timed out after 2s")), 2000)
      }),
    ])
    const result = resp.result
    if (!result.success) return { reachable: false, reason: result.error || "tab_list failed" }
    const tabs = (result.data as Array<unknown>) || []
    if (Array.isArray(tabs) && tabs.length > 0) return { reachable: true }
    return { reachable: false, reason: "no tabs in interceptor group; run 'interceptor open <url>' to verify" }
  } catch (err) {
    return { reachable: false, reason: (err as Error).message }
  } finally {
    clearTimeout(deadline)
  }
}

export async function runInitCommand(filtered: string[], jsonMode = filtered.includes("--json")): Promise<null> {
  const verbose = filtered.includes("--verbose") || filtered.includes("--explain") || filtered.includes("-v")

  // Idempotent bootstrap. ensureDaemon writes to stderr if it actually spawns;
  // when the daemon is already running it returns silently.
  await ensureDaemon()

  const snap: StatusSnapshot = readStatusSnapshot()

  if (verbose && process.platform === "darwin") {
    const configured = detectConfiguredBrowsers()
    const sysDefault = detectMacOSDefaultBrowser()
    let matches: boolean | null = null
    if (sysDefault && configured.length > 0) {
      matches = configured.some(b => b === sysDefault) || (sysDefault === "chrome" || sysDefault === "brave")
        ? configured.includes(sysDefault as "chrome" | "brave")
        : false
    }
    snap.browser = { configured, systemDefault: sysDefault, matches }
  }
  if (verbose && snap.daemon) {
    const p = await probe()
    snap.extension = { probed: true, ...p }
  }

  if (jsonMode) {
    console.log(JSON.stringify(snapshotToJson(snap), null, 2))
  } else {
    if (!verbose) {
      // Default init output: tag the bootstrap action visibly above the
      // shared status block so the user sees the difference between
      // `init` (action then report) and `status` (report only).
      console.log(snap.daemon ? "ready." : "(daemon not running — see hint below)")
      console.log("")
    }
    console.log(formatStatus(snap, { verbose }))
  }
  return null
}
