import { describe, expect, test } from "bun:test"
import { chooseOutboundTransport, isControlMessage, reopenHint, validateContextRouting } from "../daemon/outbound-routing"

describe("daemon outbound transport routing", () => {
  test("classifies ping/pong as control messages", () => {
    expect(isControlMessage({ type: "ping" })).toBe(true)
    expect(isControlMessage({ type: "pong" })).toBe(true)
    expect(isControlMessage({ id: "1", action: { type: "tab_list" } })).toBe(false)
  })

  test("prefers websocket for normal action requests", () => {
    const chosen = chooseOutboundTransport(
      { id: "1", action: { type: "tab_list" } },
      { nativeRelayAvailable: true, extensionWsAvailable: true, stdinAlive: false, standalone: true }
    )
    expect(chosen).toBe("ws")
  })

  test("prefers relay for control traffic", () => {
    const chosen = chooseOutboundTransport(
      { type: "pong" },
      { nativeRelayAvailable: true, extensionWsAvailable: true, stdinAlive: false, standalone: true }
    )
    expect(chosen).toBe("relay")
  })

  test("falls back to native stdio when websocket is unavailable", () => {
    const chosen = chooseOutboundTransport(
      { id: "1", action: { type: "tab_list" } },
      { nativeRelayAvailable: false, extensionWsAvailable: false, stdinAlive: true, standalone: false }
    )
    expect(chosen).toBe("native")
  })

  test("allows no-context routing through native relay when websocket context is absent", () => {
    expect(validateContextRouting({
      connectedContexts: [],
      nativeRelayAvailable: true,
    })).toEqual({ ok: true })
  })

  test("still fails no-context routing when no extension transport is attached", () => {
    expect(validateContextRouting({
      connectedContexts: [],
      nativeRelayAvailable: false,
    })).toEqual({ ok: false, code: "target_gone", error: "no extensions connected; if a browser profile closed, reopen it: interceptor contexts open" })
  })

  test("requires explicit context when multiple websocket contexts are connected", () => {
    expect(validateContextRouting({
      connectedContexts: ["chrome-main", "brave-work"],
      nativeRelayAvailable: true,
    })).toEqual({
      ok: false,
      code: "target_ambiguous",
      error: "multiple extensions connected, use --context <id> or set INTERCEPTOR_CONTEXT=<id> (connected: chrome-main, brave-work); the person can save a default once: interceptor contexts default <name>",
    })
  })

  test("rejects unknown explicit context even when native relay exists", () => {
    expect(validateContextRouting({
      contextId: "missing",
      connectedContexts: ["chrome-main"],
      nativeRelayAvailable: true,
    })).toEqual({
      ok: false,
      code: "target_gone",
      error: "context 'missing' not found (connected: chrome-main); if its browser profile closed, reopen it: interceptor contexts open missing",
    })
  })

  test("the reopen command quotes a context id the shell would split", () => {
    const error = (contextId: string) => (validateContextRouting({ contextId, connectedContexts: ["chrome-main"], nativeRelayAvailable: true }) as { error: string }).error
    expect(error("work laptop")).toEndWith("interceptor contexts open 'work laptop'")
    expect(error("it's")).toEndWith(`interceptor contexts open 'it'\\''s'`)
    expect(error("cdp:1234")).not.toContain("contexts open")
  })

  test("only the reserved prefixes and Safari get no reopen command; a browser context may have a colon", () => {
    for (const id of ["app:slack", "cdp:9222", "ios:00008110", "runtime:42", "safari"]) expect(reopenHint(id, "darwin")).toBe("")
    expect(reopenHint("work:prod", "darwin")).toEndWith("interceptor contexts open 'work:prod'")
  })

  test("on Windows the reopen command quotes for PowerShell, cmd and Git Bash alike", () => {
    expect(reopenHint("work laptop", "win32")).toEndWith(`interceptor contexts open "work laptop"`)
    expect(reopenHint("it's", "win32")).toEndWith(`interceptor contexts open "it's"`)
    expect(reopenHint("a$b's", "win32")).toEndWith(`interceptor contexts open 'a$b''s'`)
    expect(reopenHint("work", "win32")).toEndWith("interceptor contexts open work")
  })

  test("an id that starts with two dashes is passed in the environment, not as a flag", () => {
    expect(reopenHint("--work", "darwin")).toEndWith("INTERCEPTOR_CONTEXT=--work interceptor contexts open")
    expect(reopenHint("--work", "win32")).toEndWith("$env:INTERCEPTOR_CONTEXT='--work'; interceptor contexts open")
  })
})

describe("--json failure line", () => {
  test("always carries success:false and a code; a known code and data fields survive", async () => {
    const { jsonFailure } = await import("../cli/transport")
    expect(jsonFailure({ success: false, error: "cdp context 'x' not found" })).toEqual({ success: false, code: "provider_failed", error: "cdp context 'x' not found" })
    expect(jsonFailure({ success: false, code: "target_gone", error: "gone", data: { hint: "h" } })).toEqual({ success: false, code: "target_gone", error: "gone", hint: "h" })
    expect(jsonFailure({ success: false, error: "e", data: { code: "not_installed" } }).code).toBe("not_installed")
  })
})
