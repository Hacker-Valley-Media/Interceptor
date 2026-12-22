/** test/passkeys.test.ts — passkeys held by the vault. All key material here is a made-up string. */

import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parsePasskeyCommand } from "../cli/commands/passkey"
import { classify } from "../cli/mcp/tiers"
import { enrolledPasskey, isPasskeyValue, passkeyForSignIn, storedPasskey } from "../daemon/passkeys"
import { inboundLogSummary, isSecretBearing, outboundLogSummary } from "../daemon/redact"
import { resolveSecret, storeSecret, type Vault } from "../daemon/secrets"

const dir = mkdtempSync(join(tmpdir(), "interceptor-passkeys-"))
const metaPath = join(dir, "secrets.json")
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const items = new Map<string, string>()
const vault: Vault = { backend: "memory", set: async (n, v) => { items.set(n, v) }, get: async (n) => items.get(n) ?? null, delete: async (n) => items.delete(n) }
const gate = async () => ({ ok: true })
const exported = { credentialId: "Y3JlZA==", privateKey: "bm90LWEtcmVhbC1rZXk=", rpId: "Example.com", isResidentCredential: true, userHandle: "dXNlcg==", signCount: 1, backupEligibility: false, backupState: false, userName: "someone", userDisplayName: "Some One" }

test("enrollment takes exactly one passkey that belongs to the page, without the account name", () => {
  const c = enrolledPasskey([exported], "login.example.com")
  expect(c).toMatchObject({ rpId: "example.com", backupEligibility: false, backupState: false })
  expect(storedPasskey(c)).not.toMatch(/someone|Some One/)
  for (const [list, host] of [[[], "example.com"], [undefined, "example.com"], [[exported, exported], "example.com"], [[exported], "example.org"], [[exported], "badexample.com"], [[{ ...exported, privateKey: "" }], "example.com"]] as const) {
    expect(() => enrolledPasskey(list, host)).toThrow()
  }
})

test("each sign-in counter is higher than the last with nothing written back", () => {
  const value = storedPasskey(enrolledPasskey([exported], "example.com"))
  const first = passkeyForSignIn(value, 1_800_000_000_000), second = passkeyForSignIn(value, 1_800_000_060_000)
  expect([first.signCount, second.signCount]).toEqual([1_800_000_000, 1_800_000_060])
  expect(second.signCount).toBeLessThan(2 ** 32)
  expect(passkeyForSignIn(storedPasskey({ ...first, signCount: 1_900_000_000 }), 1_800_000_000_000).signCount).toBe(1_900_000_001)
})

test("a passkey leaves the vault only through the sign-in path", async () => {
  const value = storedPasskey(enrolledPasskey([exported], "example.com"))
  await storeSecret(vault, "key", value, { passkey: true, targets: ["browser:example.com"], metaPath })
  await storeSecret(vault, "password", "plain", { targets: ["browser:example.com"], metaPath })
  const page = { kind: "browser", id: "example.com" } as const
  let prompts = 0
  const counted = async () => { prompts++; return { ok: true } }
  await expect(resolveSecret(vault, "key", page, { gate: counted, metaPath })).rejects.toMatchObject({ code: "target_denied" })
  await expect(resolveSecret(vault, "key", { kind: "reveal" }, { gate: counted, alwaysGate: true, metaPath })).rejects.toMatchObject({ code: "target_denied" })
  await expect(resolveSecret(vault, "password", page, { gate: counted, passkey: true, metaPath })).rejects.toMatchObject({ code: "target_denied" })
  expect(prompts).toBe(0)
  await expect(resolveSecret(vault, "key", { kind: "browser", id: "example.org" }, { gate, passkey: true, metaPath })).rejects.toMatchObject({ code: "target_denied" })
  expect(isPasskeyValue((await resolveSecret(vault, "key", page, { gate, passkey: true, metaPath })).value)).toBe(true)
  await expect(storeSecret(vault, "pasted", value, { targets: ["browser:example.com"], metaPath })).rejects.toMatchObject({ code: "vault_error" })
})

test("key material is masked in logs, and every passkey action needs local vault authentication", () => {
  const key = exported.privateKey
  expect(outboundLogSummary({ id: "1", action: { type: "passkey_arm", credential: exported } })).not.toContain(key)
  expect(inboundLogSummary({ id: "1", result: { success: true, data: { credentials: [exported] } } })).not.toContain(key)
  for (const type of ["passkey", "passkey_arm", "passkey_export", "passkey_check", "passkey_disarm"]) expect(isSecretBearing({ type })).toBe(true)
})

test("command shape and model risk tiers", () => {
  expect(parsePasskeyCommand(["passkey", "save", "site", "--gate", "touchid"])).toEqual({ type: "passkey", sub: "save", name: "site", gate: "touchid" })
  expect(parsePasskeyCommand(["passkey", "done"])).toEqual({ type: "passkey", sub: "done" })
  const exit = process.exit, error = console.error
  process.exit = ((code: number) => { throw new Error("exit " + code) }) as never
  console.error = () => {}
  try {
    for (const args of [[], ["export", "x"], ["use"], ["use", "x", "--gate", "none"], ["save", "x", "--gate", "maybe"]]) expect(() => parsePasskeyCommand(["passkey", ...args])).toThrow("exit 1")
  } finally { process.exit = exit; console.error = error }
  expect(["enroll", "save", "use", "done"].map((v) => classify("browser", "passkey", [v, "x"]).tier)).toEqual(["destructive", "destructive", "mutate", "mutate"])
})

// ── the extension side, against a fake chrome.debugger ───────────────────────

const calls: string[] = []
let onEvent: (source: { tabId?: number }, method: string) => void = () => {}
const tab = { active: true, windowId: 1 }
beforeEach(() => { calls.length = 0; tab.active = true })

test("arming needs a showing tab, a sign-in releases the tab, and enrollment does not", async () => {
  const before = (globalThis as { chrome?: unknown }).chrome
  ;(globalThis as { chrome?: unknown }).chrome = {
    tabs: { get: async () => tab }, windows: { get: async () => ({ state: "normal" }) },
    debugger: {
      attach: async () => { calls.push("attach") }, detach: async () => { calls.push("detach") },
      sendCommand: async (_t: unknown, method: string) => { calls.push(method); return method.endsWith("addVirtualAuthenticator") ? { authenticatorId: "a" } : method.endsWith("getCredentials") ? { credentials: [exported] } : {} },
      onEvent: { addListener: (f: typeof onEvent) => { onEvent = f } }, onDetach: { addListener: () => {} },
    },
  }
  try {
    const { handlePasskeyActions, registerPasskeyListeners } = await import("../extension/src/background/capabilities/passkey")
    registerPasskeyListeners()
    tab.active = false
    expect(await handlePasskeyActions({ type: "passkey_arm" }, 5)).toMatchObject({ success: false, error: expect.stringContaining("window new --tab 5") })
    expect(calls).toEqual([])
    tab.active = true

    await handlePasskeyActions({ type: "passkey_arm", credential: exported }, 5)
    expect((await handlePasskeyActions({ type: "passkey_export" }, 5)).success).toBe(false)
    onEvent({ tabId: 5 }, "WebAuthn.credentialAsserted")
    await Bun.sleep(1)
    expect(calls.slice(-2)).toEqual(["WebAuthn.disable", "detach"])

    await handlePasskeyActions({ type: "passkey_arm" }, 5)
    onEvent({ tabId: 5 }, "WebAuthn.credentialAsserted")
    await Bun.sleep(1)
    expect((await handlePasskeyActions({ type: "passkey_export" }, 5)).success).toBe(true)
    expect(await handlePasskeyActions({ type: "passkey_disarm" }, 5)).toMatchObject({ data: { disarmed: true } })
  } finally { (globalThis as { chrome?: unknown }).chrome = before }
})
