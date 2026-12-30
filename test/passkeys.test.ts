/** test/passkeys.test.ts — passkeys held by the vault. Every key here is made by the test. */

import { afterAll, expect, spyOn, test } from "bun:test"
import { createHash, createPublicKey, verify } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parsePasskeyCommand } from "../cli/commands/passkey"
import { classify } from "../cli/mcp/tiers"
import { normalizeArgsSplit } from "../cli/normalize"
import { Ceremonies, createPasskey, isPasskeyValue, readPasskey, signInWithPasskey, storedPasskey } from "../daemon/passkeys"
import { inboundLogSummary, isSecretBearing, outboundLogSummary } from "../daemon/redact"
import { loadMeta, removeSecret, resolveSecret, storeSecret, type Vault } from "../daemon/secrets"

const dir = mkdtempSync(join(tmpdir(), "interceptor-passkeys-"))
const metaPath = join(dir, "secrets.json")
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const items = new Map<string, string>()
const vault: Vault = { backend: "memory", set: async (n, v) => { items.set(n, v) }, get: async (n) => items.get(n) ?? null, delete: async (n) => items.delete(n) }
const gate = async () => ({ ok: true })
const from = (origin: string, sameOriginWithAncestors: unknown = true) => ({ remoteDesktopClientOverride: { origin, sameOriginWithAncestors } })
const createRequest = { challenge: "Y2hhbGxlbmdl", rp: { id: "example.com" }, user: { id: "dXNlcg", name: "someone", displayName: "Some One" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], extensions: { ...from("https://login.example.com"), credProps: true } }
const getRequest = { challenge: "c2lnbi1pbg", rpId: "example.com", allowCredentials: [], extensions: from("https://login.example.com") }
const HOST = "login.example.com"
const bytes = (value: string) => Buffer.from(value, "base64url")
const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest()

test("a site can verify what create and sign-in return", () => {
  const { passkey, responseJson } = createPasskey(createRequest, HOST)
  const made = JSON.parse(responseJson), auth = bytes(made.response.authenticatorData)
  expect(JSON.parse(bytes(made.response.clientDataJSON).toString())).toEqual({ type: "webauthn.create", challenge: "Y2hhbGxlbmdl", origin: "https://login.example.com", crossOrigin: false })
  expect(auth.subarray(0, 32)).toEqual(sha256("example.com"))
  expect([auth[32], auth.readUInt32BE(33), auth.readUInt16BE(53)]).toEqual([0x45, 0, 32])
  expect(auth.subarray(55, 87).toString("base64url")).toBe(made.id)
  // The attestation object ends with the same authenticator data, and the COSE key holds the same point as the SPKI key.
  expect(bytes(made.response.attestationObject).subarray(-auth.length)).toEqual(auth)
  const publicKey = createPublicKey({ key: bytes(made.response.publicKey), format: "der", type: "spki" }), jwk = publicKey.export({ format: "jwk" })
  expect(auth.subarray(87).toString("hex")).toBe("a5010203262001215820" + bytes(jwk.x!).toString("hex") + "225820" + bytes(jwk.y!).toString("hex"))
  expect(made.clientExtensionResults).toEqual({ credProps: { rk: true } })

  const signed = JSON.parse(signInWithPasskey(readPasskey(storedPasskey(passkey)), getRequest, HOST).responseJson).response
  const signedOver = Buffer.concat([bytes(signed.authenticatorData), sha256(bytes(signed.clientDataJSON))])
  expect(verify("sha256", signedOver, publicKey, bytes(signed.signature))).toBe(true)
  expect([bytes(signed.authenticatorData)[32], bytes(signed.authenticatorData).readUInt32BE(33), signed.userHandle]).toEqual([0x05, 0, "dXNlcg"])
  expect(storedPasskey(passkey)).not.toMatch(/someone|Some One/)
})

test("only the approved page, in its own top frame, for its own site and key, gets a signature", () => {
  const { passkey } = createPasskey(createRequest, HOST)
  const refused = [
    { extensions: from("https://other.example.com") }, { extensions: from("https://login.example.com", false) }, { extensions: from("https://login.example.com", null) },
    { extensions: {} }, { extensions: from("not a url") }, { rpId: "login.example.com" }, { rpId: "example.org" }, { rpId: "ample.com" }, { allowCredentials: [{ type: "public-key", id: "AAAA" }] },
  ]
  for (const change of refused) expect(() => signInWithPasskey(passkey, { ...getRequest, ...change }, HOST)).toThrow()
  expect(() => signInWithPasskey(passkey, { ...getRequest, allowCredentials: [{ id: "AAAA" }, { id: passkey.credentialId }] }, HOST)).not.toThrow()
  expect(() => createPasskey({ ...createRequest, rp: { id: "example.org" } }, HOST)).toThrow()
  expect(() => createPasskey({ ...createRequest, pubKeyCredParams: [{ type: "public-key", alg: -257 }] }, HOST)).toThrow("ES256")
  expect(createPasskey({ ...createRequest, rp: {} }, HOST).passkey.rpId).toBe(HOST)
  for (const bad of ["plain", "interceptor-passkey:{", "interceptor-passkey:{}"]) expect(() => readPasskey(bad)).toThrow()
})

test("a ceremony answers one matching request for the holder of its token", () => {
  const released: string[] = [], all = new Ceremonies((c) => released.push(c.name))
  const { passkey } = createPasskey(createRequest, HOST)
  const use = all.start({ contextId: "a", name: "key", host: HOST, mode: "use", passkey })
  const get = { token: use.token, kind: "get", details: JSON.stringify(getRequest) }
  expect(all.answer({ ...get, token: "guess" })).toBeUndefined()
  expect(all.answer({ ...get, token: undefined })).toBeUndefined()
  // A refusal tells the page nothing and leaves the ceremony waiting for the right request.
  for (const wrong of [{ ...get, kind: "create" }, { ...get, details: "{" }, { ...get, details: JSON.stringify({ ...getRequest, rpId: "example.org" }) }]) {
    expect(all.answer(wrong)).toMatchObject({ done: false, reply: { error: { name: "NotAllowedError", message: "Interceptor did not answer this request" } } })
  }
  expect(use.refused).toContain("example.org")
  expect(all.answer(get)).toMatchObject({ done: true, reply: { responseJson: expect.any(String) } })
  expect(use.passkey).toBeUndefined()
  expect(all.answer(get)).toMatchObject({ done: false })
  expect(all.end("a")).toMatchObject({ outcome: "answered" })

  const enroll = all.start({ contextId: "a", name: "new", host: HOST, mode: "enroll" })
  expect(enroll.passkey).toBeUndefined()
  expect(all.answer({ token: enroll.token, kind: "create", details: JSON.stringify(createRequest) })).toMatchObject({ done: true })
  expect(all.get("a")?.passkey?.rpId).toBe("example.com")
  // Starting again in the same profile drops the earlier one; another profile keeps its own.
  all.start({ contextId: "b", name: "other", host: HOST, mode: "enroll" })
  all.start({ contextId: "a", name: "again", host: HOST, mode: "enroll" })
  expect([all.get("a")?.name, all.get("b")?.name, all.answer({ token: enroll.token, kind: "create", details: "{}" })]).toEqual(["again", "other", undefined])
  all.end("a"); all.end("b")
  expect(released).toEqual([])
})

test("the daemon ends a ceremony nobody answers, and forgets a passkey nobody saves", async () => {
  const released: string[] = [], all = new Ceremonies((c) => released.push(c.name), 5, 5)
  const { passkey } = createPasskey(createRequest, HOST)
  const use = all.start({ name: "slow", host: HOST, mode: "use", passkey })
  await Bun.sleep(30)
  expect([released, use.outcome, use.passkey]).toEqual([["slow"], "expired", undefined])
  expect(all.answer({ token: use.token, kind: "get", details: JSON.stringify(getRequest) })).toMatchObject({ done: false })
  const enroll = all.start({ name: "unsaved", host: HOST, mode: "enroll" })
  all.answer({ token: enroll.token, kind: "create", details: JSON.stringify(createRequest) })
  await Bun.sleep(30)
  expect([all.get(), released]).toEqual([undefined, ["slow"]])
})

test("a passkey leaves the vault only through the sign-in path", async () => {
  const value = storedPasskey(createPasskey(createRequest, HOST).passkey)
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

test("a passkey has a vault name of its own, so an Interceptor that reads the plain name finds nothing", async () => {
  const value = storedPasskey(createPasskey(createRequest, HOST).passkey), targets = ["browser:example.com"]
  const own = () => [...items.keys()].filter((item) => /(^|:)mine$/.test(item)).sort()
  const read = async () => (await resolveSecret(vault, "mine", { kind: "browser", id: "example.com" }, { gate, passkey: true, metaPath })).value
  await storeSecret(vault, "mine", value, { passkey: true, targets, metaPath })
  expect([own(), await read()]).toEqual([["passkey:mine"], value])
  // One that was stored under the plain name still signs in, and is still refused to every other caller.
  items.set("mine", value)
  items.delete("passkey:mine")
  expect(await read()).toBe(value)
  await expect(resolveSecret(vault, "mine", { kind: "browser", id: "example.com" }, { gate, metaPath })).rejects.toMatchObject({ code: "target_denied" })
  // A password that takes the name leaves no key behind, and removing the name clears every kind.
  await storeSecret(vault, "mine", value, { passkey: true, targets, metaPath })
  await storeSecret(vault, "mine", "plain", { targets, metaPath })
  expect(own()).toEqual(["mine"])
  await storeSecret(vault, "mine", value, { passkey: true, targets, metaPath })
  expect(await removeSecret(vault, "mine", metaPath)).toBe(true)
  expect(own()).toEqual([])
  expect(loadMeta(metaPath).secrets.mine).toBeUndefined()
})

test("the relay token stays out of the logs, and every passkey action needs local vault authentication", () => {
  const token = "relay-token"
  expect(outboundLogSummary({ id: "1", action: { type: "passkey_attach", token, ms: 1 } })).not.toContain(token)
  expect(inboundLogSummary({ type: "event", event: "passkey_request", token, kind: "get", requestId: 1, details: "{}" })).not.toContain(token)
  for (const type of ["passkey", "passkey_attach", "passkey_reply", "passkey_check", "passkey_detach"]) expect(isSecretBearing({ type })).toBe(true)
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

test("--gate=touchid is the same as --gate touchid, and a flag passkey does not know is refused", () => {
  const parse = (...args: string[]) => parsePasskeyCommand(normalizeArgsSplit(["passkey", ...args]).argv)
  const gated = { type: "passkey", sub: "save", name: "site", gate: "touchid" }
  for (const args of [["save", "site", "--gate", "touchid"], ["save", "site", "--gate=touchid"], ["save", "--gate=touchid", "site"]]) expect(parse(...args), args.join(" ")).toEqual(gated)
  for (const flag of ["--gat=touchid", "--touchid", "--target"]) expect(() => parse("save", "site", flag), flag).toThrow("unknown flag")
})

// ── the extension side, against a fake chrome.webAuthenticationProxy ─────────

test("the extension relays only while armed, answers with the daemon's reply, and lets go", async () => {
  const g = globalThis as { chrome?: unknown }, before = g.chrome
  const calls: string[] = [], sent: Array<Record<string, unknown>> = [], store: Record<string, unknown> = {}
  const tab = { active: false, windowId: 1 }
  let visible: () => Promise<string> = async () => "visible"
  let onGet: (r: { requestId: number; requestDetailsJson: string }) => void = () => {}
  let onAlarm: (a: { name: string }) => void = () => {}
  let attachError: string | undefined
  const listener = { addListener: () => {} }
  g.chrome = {
    scripting: { executeScript: async () => [{ result: await visible() }] },
    tabs: { get: async () => tab }, windows: { get: async () => ({ state: "normal" }) },
    alarms: { create: async () => {}, clear: async () => true, onAlarm: { addListener: (f: typeof onAlarm) => { onAlarm = f } } },
    storage: { session: { get: async (k: string) => ({ [k]: store[k] }), set: async (v: object) => { Object.assign(store, v) }, remove: async (k: string) => { delete store[k] } } },
    webAuthenticationProxy: {
      attach: async () => { calls.push("attach"); return attachError }, detach: async () => { calls.push("detach") },
      completeGetRequest: async (d: Record<string, unknown>) => { calls.push("get " + JSON.stringify(d)) }, completeCreateRequest: async () => { calls.push("create") },
      onGetRequest: { addListener: (f: typeof onGet) => { onGet = f } }, onCreateRequest: listener, onIsUvpaaRequest: listener,
    },
  }
  const transport = await import("../extension/src/background/transport")
  const spy = spyOn(transport, "sendToHost").mockImplementation((msg) => { sent.push(msg as Record<string, unknown>); return "sent" })
  try {
    const { handlePasskeyActions, registerPasskeyListeners } = await import("../extension/src/background/capabilities/passkey")
    registerPasskeyListeners()
    await Bun.sleep(1)
    expect(calls.splice(0)).toEqual(["detach"]) // left over from an earlier worker

    expect(await handlePasskeyActions({ type: "passkey_check", create: true }, 5)).toMatchObject({ success: false, error: expect.stringContaining("window new --tab 5") })
    expect(await handlePasskeyActions({ type: "passkey_check" }, 5)).toEqual({ success: true })
    // It shows in its window: the page itself knows whether other windows cover that one. A page that cannot be asked stops nothing.
    tab.active = true
    for (const [state, create] of [["visible", { success: true }], ["hidden", { success: false, error: expect.stringContaining("cover completely") }]] as const) {
      visible = async () => state
      expect(await handlePasskeyActions({ type: "passkey_check", create: true }, 5), state).toMatchObject(create)
      expect(await handlePasskeyActions({ type: "passkey_check" }, 5), state).toEqual({ success: true })
    }
    visible = async () => { throw new Error("Cannot access contents of the page") }
    expect(await handlePasskeyActions({ type: "passkey_check", create: true }, 5)).toEqual({ success: true })

    onGet({ requestId: 1, requestDetailsJson: "{}" })
    await Bun.sleep(1)
    expect(sent).toEqual([])
    expect(calls.splice(0)).toEqual([expect.stringContaining("NotAllowedError"), "detach"])

    await handlePasskeyActions({ type: "passkey_attach", token: "t", ms: 60_000 }, 0)
    onGet({ requestId: 2, requestDetailsJson: "{}" })
    await Bun.sleep(1)
    expect(sent).toEqual([{ type: "event", event: "passkey_request", token: "t", kind: "get", requestId: 2, details: "{}" }])
    calls.length = 0
    await handlePasskeyActions({ type: "passkey_reply", kind: "get", requestId: 2, reply: { error: { name: "NotAllowedError", message: "" } }, done: false }, 0)
    expect(calls.splice(0)).toHaveLength(1) // a refusal keeps waiting
    await handlePasskeyActions({ type: "passkey_reply", kind: "get", requestId: 3, reply: { responseJson: "{}" }, done: true }, 0)
    expect(calls.splice(0)).toEqual(['get {"requestId":3,"responseJson":"{}"}', "detach"])

    await handlePasskeyActions({ type: "passkey_attach", token: "t", ms: 60_000 }, 0)
    calls.length = 0
    onAlarm({ name: "passkeyRelease" })
    await Bun.sleep(1)
    expect([calls.splice(0), store]).toEqual([["detach"], {}])

    attachError = "held by another extension"
    expect(await handlePasskeyActions({ type: "passkey_attach", token: "t", ms: 1 }, 0)).toMatchObject({ success: false, error: expect.stringContaining("held by another extension") })
    expect(store).toEqual({})
  } finally { g.chrome = before; spy.mockRestore() }
})

test("an enrollment that timed out in one browser does not stand in the way of a live one in another", async () => {
  const c = new Ceremonies(() => {}, 5)
  const start = (contextId: string) => c.start({ contextId, name: "k", host: HOST, mode: "enroll" })
  start("one")
  await Bun.sleep(20)
  // Alone it is still found, so the person is told that the time was over.
  expect(c.enrolling("k")).toMatchObject({ contextId: "one", outcome: "expired" })
  const live = start("two")
  expect(c.enrolling("k")).toBe(live)
  const other = start("three")
  expect(c.enrolling("k")).toBeUndefined()
  // Of two live ones, the one whose page created the passkey is meant.
  other.passkey = createPasskey(createRequest, HOST).passkey
  expect(c.enrolling("k")).toBe(other)
  live.passkey = other.passkey
  expect(c.enrolling("k")).toBeUndefined()
  for (const it of ["one", "two", "three"]) c.end(it)
})
