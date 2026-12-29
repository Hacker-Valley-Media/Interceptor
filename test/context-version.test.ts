import { describe, expect, test } from "bun:test"
import { claimContextId, describeContexts, recordExtensionIdentity, type ContextSocket } from "../daemon/context-registration"
import { cachedOldCodeLine, extensionVersionMismatchLine, legacyDevelopmentCopyLine, staleExtensionHintLine } from "../cli/commands/diagnose"
import { contextFlag, formatStatus, staleWorkerLine, type StatusSnapshot } from "../cli/lib/status-renderer"

const STORE_ID = "gomcpnagjjlhehnkoobkjgnkbleiooed"

// Issue #241: the daemon records the manifest version each extension registers
// with; `contexts` (verbose) exposes it; `diagnose` flags a stale snapshot.
const PREFIXES = { runtime: "runtime:", cdp: "cdp:", ios: "ios:" }

describe("context descriptions carry the registered extension version (issue #241)", () => {
  test("describeContexts keeps ids, classifies kinds, and adds version only when known", () => {
    const map = new Map<string, ContextSocket>()
    const ext: ContextSocket = { send: () => {}, __version: "0.23.38" }
    const old: ContextSocket = { send: () => {} }
    claimContextId(map, ext, "main")
    claimContextId(map, old, "legacy")
    claimContextId(map, { send: () => {} }, "runtime:Finder")
    const out = describeContexts(["main", "legacy", "runtime:Finder", "cdp:slack", "ios:0000"], (c) => map.get(c), PREFIXES)
    expect(out).toEqual([
      { contextId: "main", kind: "extension", version: "0.23.38", builtVersion: "", proven: false },
      { contextId: "legacy", kind: "extension", builtVersion: "", proven: false },
      { contextId: "runtime:Finder", kind: "runtime" },
      { contextId: "cdp:slack", kind: "cdp" },
      { contextId: "ios:0000", kind: "ios" },
    ])
  })

  test("mismatch line only when the extension reported a version that differs from the CLI", () => {
    expect(extensionVersionMismatchLine("main", undefined, "0.23.38")).toBeNull()
    expect(extensionVersionMismatchLine("main", "0.23.38", "0.23.38")).toBeNull()
    const line = extensionVersionMismatchLine("main", "0.23.33", "0.23.38")
    expect(line).toContain("extension snapshot 0.23.33 ≠ CLI 0.23.38")
    expect(line).toContain("interceptor reload --context main")
  })
})

// After an update a browser can run the old worker under the new manifest (#393).
describe("an old worker under a newer manifest is named", () => {
  const register = (payload: Record<string, unknown>) => {
    const map = new Map<string, ContextSocket>()
    const sock: ContextSocket = { send: () => {} }
    recordExtensionIdentity(sock, payload)
    claimContextId(map, sock, "main")
    const [d] = describeContexts(["main"], (c) => map.get(c), PREFIXES)
    return staleWorkerLine(d.contextId, d.version, d.builtVersion)
  }

  test("a different or missing built version names the reload", () => {
    for (const payload of [{ version: "2.1.37", builtVersion: "2.1.36" }, { version: "2.1.36" }, { version: "2.10.0" }, { version: "3.0.0", builtVersion: 7 }])
      expect(register(payload), JSON.stringify(payload)).toContain("interceptor reload --context main")
  })

  test("status prints the line under the browser it is about", () => {
    const snap = {
      daemon: true, bridge: false, pid: 1, transport: "tcp:127.0.0.1:1", contexts: [
        { contextId: "main", kind: "extension", version: "2.1.36", builtVersion: "2.1.36", reachable: true },
        { contextId: "old", kind: "extension", version: "2.1.36", builtVersion: "", reachable: true },
      ],
    } as unknown as StatusSnapshot
    const lines = formatStatus(snap, { verbose: true }).split("\n")
    expect(lines.filter(l => l.includes("old extension worker"))).toHaveLength(1)
    expect(lines[lines.findIndex(l => l.startsWith("extension [old]")) + 1]).toContain("interceptor reload --context old")
  })

  test("a daemon from before the field knows nothing, so nothing is said", () => {
    expect(staleWorkerLine("main", "2.1.36", undefined)).toBeNull()
  })

  test("a healthy worker, and an extension from before the field, get no line", () => {
    for (const payload of [{ version: "2.1.36", builtVersion: "2.1.36" }, { version: "2.1.35" }, { version: "2.1.4" }, {}])
      expect(register(payload), JSON.stringify(payload)).toBeNull()
  })
})

// The store install and the unpacked copy share one ID; installType
// tells them apart, and the native flag follows the relay Chrome spawned.
describe("context descriptions carry the extension copy identity", () => {
  test("identity fields ride along; malformed values are dropped; 0.24.x shape still registers", () => {
    const map = new Map<string, ContextSocket>()
    const store: ContextSocket = { send: () => {} }
    recordExtensionIdentity(store, { version: "0.25.0", extensionId: STORE_ID, installType: "normal" })
    const unpacked: ContextSocket = { send: () => {} }
    recordExtensionIdentity(unpacked, { version: "0.25.0", extensionId: STORE_ID, installType: "development" })
    const old: ContextSocket = { send: () => {} }
    recordExtensionIdentity(old, { version: "0.24.2" })
    const junk: ContextSocket = { send: () => {} }
    recordExtensionIdentity(junk, { extensionId: "not-an-id", installType: "weird", version: 7 })
    claimContextId(map, store, "store")
    claimContextId(map, unpacked, "dev")
    claimContextId(map, old, "old")
    claimContextId(map, junk, "junk")

    expect(describeContexts(["store", "dev", "old", "junk"], (c) => map.get(c), PREFIXES, STORE_ID)).toEqual([
      { contextId: "store", kind: "extension", version: "0.25.0", builtVersion: "", proven: false, extensionId: STORE_ID, installType: "normal", native: true },
      { contextId: "dev", kind: "extension", version: "0.25.0", builtVersion: "", proven: false, extensionId: STORE_ID, installType: "development", native: true },
      { contextId: "old", kind: "extension", version: "0.24.2", builtVersion: "", proven: false },
      { contextId: "junk", kind: "extension", builtVersion: "", proven: false },
    ])
    // No relay registered → no native flag; a relay for another ID → no flag either.
    expect(describeContexts(["store"], (c) => map.get(c), PREFIXES)[0].native).toBeUndefined()
    expect(describeContexts(["store"], (c) => map.get(c), PREFIXES, "hkjbaciefhhgekldhncknbjkofbpenng")[0].native).toBeUndefined()
  })

  test("Safari is never sent to a reload", () => {
    for (const line of [
      extensionVersionMismatchLine("safari", "2.1.35", "2.1.36")!,
      staleExtensionHintLine("2.1.36", { contextId: "safari", version: "2.1.35" }),
      staleExtensionHintLine("2.1.36", { contextId: "safari" }),
    ]) {
      expect(line).toContain("Interceptor Safari package 2.1.36")
      expect(line).not.toMatch(/interceptor reload( --context safari)?' (\(|and|asks)/)
      expect(line).not.toContain("--context safari")
    }
  })

  test("a browser name with spaces is one word in the command that is printed", () => {
    for (const line of [staleWorkerLine("Work and home", "2.1.37", "2.1.36"), extensionVersionMismatchLine("Work and home", "2.1.36", "2.1.37"), cachedOldCodeLine("Work and home")]) {
      expect(line).toContain(`'interceptor reload --context "Work and home"'`)
    }
    expect(contextFlag("app:electron")).toBe("--context app:electron")
  })

  test("mismatch remediation follows the copy: reload for unpacked, store update for store", () => {
    expect(extensionVersionMismatchLine("main", "0.24.2", "0.25.0", "development")).toContain("interceptor reload --context main")
    expect(extensionVersionMismatchLine("main", "0.24.2", "0.25.0", "development")).not.toContain("Chrome Web Store")
    const store = extensionVersionMismatchLine("main", "0.24.2", "0.25.0", "normal")!
    expect(store).toContain("Chrome Web Store copy")
    expect(store).toContain("interceptor reload --context main")
    expect(store).toContain("unpacked copy")
    expect(extensionVersionMismatchLine("main", "0.25.0", "0.25.0", "normal")).toBeNull()
  })

  test("a version-only pre-0.25.0 copy is told its reload changes the ID and empties settings", () => {
    const line = extensionVersionMismatchLine("main", "0.24.13", "0.25.0")!
    expect(line).toContain("interceptor reload --context main")
    expect(line).toContain("predates the store identity")
    expect(line).toContain("interceptor contexts rename main")
    // Same version but the copy is known: no pre-store guidance.
    expect(extensionVersionMismatchLine("main", "0.24.13", "0.25.0", "development")).not.toContain("predates")
    // A post-store version-only copy (unknown host without chrome.management): plain text.
    expect(extensionVersionMismatchLine("main", "0.25.0", "0.25.1")).not.toContain("predates")
  })

  test("the pre-store development copy is named, the store ID is not", () => {
    expect(legacyDevelopmentCopyLine("x", STORE_ID)).toBeNull()
    expect(legacyDevelopmentCopyLine("x", undefined)).toBeNull()
    const line = legacyDevelopmentCopyLine("legacy", "hkjbaciefhhgekldhncknbjkofbpenng")!
    expect(line).toContain("pre-store development copy")
    expect(line).toContain("interceptor contexts rename legacy")
  })
})
