/**
 * test/net-log-budget.test.ts
 *
 * Issue #161: an oversized net_log reply died silently in transit (64 MiB
 * caps at every hop) and surfaced as a generic timeout blaming the extension.
 * Two guards: the extension-side body budget keeps replies transportable, and
 * the CLI's timeout hint distinguishes "context connected" from "nothing
 * listening".
 */

import { describe, expect, test } from "bun:test"
import { budgetNetLogEntries, NET_LOG_REPLY_MAX_BYTES, NET_LOG_SINGLE_ENTRY_MAX_BYTES } from "../extension/src/background/capabilities/passive-net"
import { timeoutMessageConnected, isGenericBrowserAction } from "../cli/transport"
import { MAX_UPLOAD_FRAME_BYTES } from "../shared/platform"

function entry(url: string, bodyBytes: number): Record<string, unknown> {
  return {
    url,
    method: "GET",
    status: 200,
    body: "x".repeat(bodyBytes),
    type: "fetch",
    timestamp: 1,
    requestHeaders: {},
    responseHeaders: {},
  }
}

describe("budgetNetLogEntries (#161)", () => {
  test("under budget: entries pass through untouched", () => {
    const entries = [entry("a", 100), entry("b", 100)]
    const out = budgetNetLogEntries(entries, 10_000) as Array<Record<string, unknown>>
    expect(out[0].body).toHaveLength(100)
    expect(out[1].body).toHaveLength(100)
    expect(out[0].truncated).toBeUndefined()
  })

  test("over budget: OLDER bodies are blanked with truncated markers, newest kept", () => {
    const entries = [entry("oldest", 900), entry("middle", 900), entry("newest", 900)]
    const out = budgetNetLogEntries(entries, 1_500) as Array<Record<string, unknown>>
    expect(out[2].body).toHaveLength(900)          // newest survives
    expect(out[1].body).toBe("")                    // pushed over budget
    expect(out[1].truncated).toBe(true)
    expect(out[0].body).toBe("")
    expect(out[0].truncated).toBe(true)
  })

  test("shape and count are stable — meta fields survive the blanking", () => {
    const entries = [entry("a", 5_000), entry("b", 5_000)]
    const out = budgetNetLogEntries(entries, 1_000) as Array<Record<string, unknown>>
    expect(out).toHaveLength(2)
    expect(out[0].url).toBe("a")
    expect(out[0].status).toBe(200)
    expect(out[0].requestHeaders).toEqual({})
  })

  test("budget is measured in UTF-8 bytes, not UTF-16 code units", () => {
    // 600 CJK code units = 1,800 UTF-8 bytes; a code-unit measure would
    // wave this through a 1,000-byte budget.
    // Measured as an older entry: the newest entry is exempt from the budget (see below).
    const cjk = { ...entry("cjk", 0), body: "漢".repeat(600) }
    const out = budgetNetLogEntries([cjk, entry("newest", 10)], 1_000) as Array<Record<string, unknown>>
    expect(out[0].body).toBe("")
    expect(out[0].truncated).toBe(true)
    const ascii = entry("ascii", 600)
    expect((budgetNetLogEntries([ascii, entry("newest", 10)], 1_000) as Array<Record<string, unknown>>)[0].body).toHaveLength(600)
  })

  test("the newest entry keeps its body even when it alone is over the budget", () => {
    // A 7.4 MB LinkedIn RSC page JSON-escapes past 8 MiB; it must still be readable by exact URL.
    const out = budgetNetLogEntries([entry("older", 900), entry("big", 5_000)], 1_000) as Array<Record<string, unknown>>
    expect(out[1].body).toHaveLength(5_000)
    expect(out[1].truncated).toBeUndefined()
    expect(out[0].body).toBe("")
    expect(out[0].truncated).toBe(true)
  })

  test("the newest-entry exemption stops at the single-entry hard cap", () => {
    const huge = entry("huge", NET_LOG_SINGLE_ENTRY_MAX_BYTES + 1)
    const out = budgetNetLogEntries([huge], 1_000) as Array<Record<string, unknown>>
    expect(out[0].body).toBe("")
    expect(out[0].truncated).toBe(true)
  })

  test("the caps nest: one entry inside the reply, the reply inside the frame cap every hop enforces", () => {
    // Extension to daemon (WebSocket, native relay, native stdin) and daemon to CLI all cap a frame here.
    expect(NET_LOG_SINGLE_ENTRY_MAX_BYTES).toBeLessThan(NET_LOG_REPLY_MAX_BYTES)
    expect(NET_LOG_REPLY_MAX_BYTES).toBeLessThanOrEqual(MAX_UPLOAD_FRAME_BYTES - 8 * 1024 * 1024)
  })

  test("url and header bytes count toward the whole reply; older entries that no longer fit are dropped", () => {
    // Blanking a body leaves the url and headers. A fetched data: URL makes those large.
    const wide = (name: string) => ({ ...entry("data:text/plain," + name.repeat(400), 0), body: undefined })
    const entries = [wide("a"), wide("b"), wide("c"), entry("newest", 100)]
    const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength
    const replyMax = bytes(entries[3]) + bytes(entries[2]) + 10
    const out = budgetNetLogEntries(entries, 50, replyMax) as Array<Record<string, unknown>>
    expect(out.map((e) => String(e.url).slice(0, 18))).toEqual(["data:text/plain,cc", "newest"])
    expect(out[1].body).toHaveLength(100)
    expect(bytes(out)).toBeLessThanOrEqual(replyMax + 3)
    expect(budgetNetLogEntries(entries, 50)).toHaveLength(4)
  })

  test("bodyless entries never gain a truncated marker", () => {
    const bare = { url: "b", method: "GET", status: 204, body: "", type: "fetch", timestamp: 1 }
    const out = budgetNetLogEntries([entry("big", 5_000), bare], 1_000) as Array<Record<string, unknown>>
    expect(out[1].truncated).toBeUndefined()
  })
})

describe("timeout hint picks the honest branch (#161)", () => {
  test("net_log with a live context suggests --limit/--since/--filter, not a browser check", () => {
    const msg = timeoutMessageConnected("net_log", 15_000)
    expect(msg).toContain("A browser context is connected")
    expect(msg).toContain("--limit")
    expect(msg).toContain("--since")
    expect(msg).not.toContain("Ensure Chrome/Brave is open")
  })

  test("non-net actions get the generic connected wording", () => {
    const msg = timeoutMessageConnected("get_a11y_tree", 15_000)
    expect(msg).toContain("A browser context is connected")
    expect(msg).not.toContain("--limit")
  })

  test("only the browser lane probes — bridge/iOS/upload lanes keep their own hints", () => {
    expect(isGenericBrowserAction("net_log")).toBe(true)
    expect(isGenericBrowserAction("get_a11y_tree")).toBe(true)
    expect(isGenericBrowserAction("macos_tree")).toBe(false)
    expect(isGenericBrowserAction("ios_tree")).toBe(false)
    expect(isGenericBrowserAction("file_upload")).toBe(false)
    expect(isGenericBrowserAction("daemon_shutdown")).toBe(false)
  })
})

describe("timeout hint names the lane that went quiet", () => {
  test("ios_web_* points at the web-inspector session, not the runner", async () => {
    const { timeoutMessage } = await import("../cli/transport")
    const web = timeoutMessage("ios_web_read", 20_000)
    expect(web).toContain("web-inspector session")
    expect(web).toContain("ios web targets")
    expect(web).not.toContain("InterceptorRunner")
    expect(timeoutMessage("ios_click", 60_000)).toContain("InterceptorRunner")
    expect(timeoutMessage("ios_click", 60_000)).toContain("ios status")
    expect(timeoutMessage("ios_click", 60_000)).toContain("outcome is unknown")
    expect(timeoutMessage("ios_click", 60_000)).not.toContain("ios refresh")
  })
})
