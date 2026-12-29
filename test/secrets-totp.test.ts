/**
 * test/secrets-totp.test.ts — authenticator codes from the vault.
 *
 * Seeds here are the published RFC 6238 test keys or generated on the spot.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseMacosCommand } from "../cli/commands/macos"
import { SecretError, listSecrets, loadMeta, removeSecret, resolveSecret, saveMeta, storeSecret, type Vault } from "../daemon/secrets"
import { canonicalTotp, freshTotpCode, parseTotp, totpCode } from "../daemon/totp"
import { desktopSecretActionError, desktopSecretResultError } from "../shared/desktop-secret-validation"

const dir = mkdtempSync(join(tmpdir(), "interceptor-totp-"))
const metaPath = join(dir, "secrets.json")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const items = new Map<string, string>()
const vault: Vault = {
  backend: "memory",
  set: async (name, value) => { items.set(name, value) },
  get: async (name) => items.get(name) ?? null,
  delete: async (name) => items.delete(name),
}
const approve = async () => ({ ok: true })

// RFC 6238 appendix B: ASCII "1234567890" repeated to 20, 32 and 64 bytes.
const RFC = {
  SHA1: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  SHA256: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA",
  SHA512: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA",
}

describe("code generation", () => {
  test("matches every RFC 6238 appendix B vector", () => {
    const vectors: Array<[number, string, string, string]> = [
      [59, "94287082", "46119246", "90693936"],
      [1111111109, "07081804", "68084774", "25091201"],
      [1111111111, "14050471", "67062674", "99943326"],
      [1234567890, "89005924", "91819424", "93441116"],
      [2000000000, "69279037", "90698825", "38618901"],
      [20000000000, "65353130", "77737706", "47863826"],
    ]
    for (const [seconds, ...codes] of vectors) {
      (["SHA1", "SHA256", "SHA512"] as const).forEach((algorithm, i) => {
        const p = parseTotp(`otpauth://totp/x?secret=${RFC[algorithm]}&algorithm=${algorithm}&digits=8`)
        expect(totpCode(p, seconds * 1000), `${algorithm} at ${seconds}`).toBe(codes[i])
      })
    }
  })

  test("a bare setup key takes the defaults, however the site formats it", () => {
    const grouped = RFC.SHA1.toLowerCase().replace(/(.{4})/g, "$1 ").trim()
    expect(totpCode(parseTotp(grouped), 59_000)).toBe("287082")
    expect(canonicalTotp(grouped)).toBe(canonicalTotp(`otpauth://totp/Example:user?secret=${RFC.SHA1}&issuer=Example`))
  })

  test("the stored form drops the account label and issuer, and survives a round trip", () => {
    const stored = canonicalTotp(`otpauth://totp/Example:someone?secret=${RFC.SHA256}&issuer=Example&algorithm=SHA256&digits=8&period=60`)
    expect(stored).not.toMatch(/someone|Example/)
    expect(canonicalTotp(stored)).toBe(stored)
    expect(parseTotp(stored)).toMatchObject({ algorithm: "SHA256", digits: 8, period: 60 })
  })

  test("a code about to expire is replaced by the next one", async () => {
    const stored = canonicalTotp(RFC.SHA1)
    let clock = 28_000
    const slept: number[] = []
    const sleep = async (ms: number) => { slept.push(ms); clock += ms }
    let rechecked = 0
    const recheck = async () => { rechecked++ }
    expect(await freshTotpCode(stored, { now: () => clock, sleep }, recheck)).toBe(totpCode(parseTotp(stored), 30_000))
    expect([slept, rechecked]).toEqual([[2_000], 1])
    await freshTotpCode(stored, { now: () => clock, sleep }, recheck)
    expect([slept, rechecked]).toEqual([[2_000], 1])
  })

  test("bad input is refused without quoting it", () => {
    const bad = [
      "123456", "not a key!", "MZXW6YTB", "otpauth://hotp/x?secret=" + RFC.SHA1, "otpauth://totp/x", "otpauth-migration://offline?data=" + RFC.SHA1,
      `otpauth://totp/x?secret=${RFC.SHA1}&digits=4`, `otpauth://totp/x?secret=${RFC.SHA1}&period=0`, `otpauth://totp/x?secret=${RFC.SHA1}&algorithm=MD5`,
    ]
    for (const raw of bad) {
      let message = ""
      try { parseTotp(raw) } catch (err) { message = (err as Error).message }
      expect(message, raw).not.toBe("")
      expect(message).not.toContain(RFC.SHA1)
      expect(message).not.toContain(raw)
    }
  })
})

describe("vault", () => {
  const seed = canonicalTotp("otpauth://totp/x?secret=" + Array.from(randomBytes(32), (b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[b & 31]).join(""))
  const key = new URL(seed).searchParams.get("secret")!

  test("releases a code to an allowed host and nothing to another", async () => {
    await storeSecret(vault, "site-otp", key, { totp: true, targets: ["browser:example.com"], metaPath })
    const before = totpCode(parseTotp(seed), Date.now())
    const res = await resolveSecret(vault, "site-otp", { kind: "browser", id: "login.example.com" }, { gate: approve, metaPath })
    expect([before, totpCode(parseTotp(seed), Date.now())]).toContain(res.value)
    await expect(resolveSecret(vault, "site-otp", { kind: "browser", id: "example.org" }, { gate: approve, metaPath })).rejects.toMatchObject({ code: "target_denied" })
  })

  test("reveal, list and the metadata file never hold the seed", async () => {
    const revealed = await resolveSecret(vault, "site-otp", { kind: "reveal" }, { gate: approve, alwaysGate: true, metaPath })
    expect(revealed.value).toMatch(/^\d{6}$/)
    const listed = listSecrets(metaPath)
    expect(listed.find((s) => s.name === "site-otp")?.kind).toBe("totp")
    expect(JSON.stringify([revealed, listed]) + readFileSync(metaPath, "utf-8")).not.toContain(key)
  })

  test("a refused gate releases no code", async () => {
    await storeSecret(vault, "gated-otp", key, { totp: true, gate: "touchid", targets: ["browser:example.com"], metaPath })
    await expect(resolveSecret(vault, "gated-otp", { kind: "browser", id: "example.com" }, { gate: async () => ({ ok: false }), metaPath })).rejects.toMatchObject({ code: "gate_denied" })
  })

  test("a policy change while the prompt is open refuses the release and is not written back over", async () => {
    await storeSecret(vault, "raced", "first-value", { gate: "touchid", targets: ["browser:example.com"], metaPath })
    const gate = async () => { await storeSecret(vault, "raced", key, { totp: true, gate: "touchid", targets: ["browser:example.org"], metaPath }); return { ok: true } }
    await expect(resolveSecret(vault, "raced", { kind: "browser", id: "example.com" }, { gate, metaPath })).rejects.toMatchObject({ code: "gate_denied" })
    expect(loadMeta(metaPath).secrets.raced).toMatchObject({ kind: "totp", targets: ["browser:example.org"] })
  })

  test("the last look at the destination comes after the read and the wait, and a refusal there counts as no release", async () => {
    const steps: string[] = []
    const watched: Vault = { ...vault, get: async (name) => { steps.push("read"); return vault.get(name) } }
    const clock = { now: () => 29_000, sleep: async () => { steps.push("wait") } }
    const beforeRelease = async () => { steps.push("look"); throw new SecretError("target_denied", "moved") }
    const before = await storeSecret(vault, "looked-at", key, { totp: true, targets: ["browser:example.com"], metaPath })
    await expect(resolveSecret(watched, "looked-at", { kind: "browser", id: "example.com" }, { gate: approve, metaPath, clock, beforeRelease })).rejects.toMatchObject({ code: "target_denied" })
    expect(steps).toEqual(["read", "wait", "look"])
    expect(loadMeta(metaPath).secrets["looked-at"]).toEqual(before)
  })

  test("a stored seed is never released as a plain value, even if the metadata lost its kind", async () => {
    const file = loadMeta(metaPath)
    delete file.secrets["site-otp"].kind
    saveMeta(file, metaPath)
    const res = await resolveSecret(vault, "site-otp", { kind: "browser", id: "example.com" }, { gate: approve, metaPath })
    expect(res.value).toMatch(/^\d{6}$/)
  })

  test("a destination that changed during the expiry wait gets no code", async () => {
    const clock = { now: () => 29_000, sleep: async () => {} }
    const afterWait = async () => { throw new SecretError("target_denied", "moved") }
    await expect(resolveSecret(vault, "site-otp", { kind: "browser", id: "example.com" }, { gate: approve, metaPath, clock, afterWait })).rejects.toMatchObject({ code: "target_denied" })
  })

  test("an otpauth URI is a seed even without --totp; targets are required; a bad key stores nothing", async () => {
    expect((await storeSecret(vault, "pasted", seed, { targets: ["browser:example.com"], metaPath })).kind).toBe("totp")
    await expect(storeSecret(vault, "untargeted", key, { totp: true, metaPath })).rejects.toMatchObject({ code: "invalid_target" })
    await expect(storeSecret(vault, "bad", "123456", { totp: true, targets: ["browser:example.com"], metaPath })).rejects.toMatchObject({ code: "invalid_totp" })
    expect([...items.keys()].filter((item) => /untargeted|bad/.test(item))).toEqual([])
  })

  test("replacing it with a password clears the kind", async () => {
    await storeSecret(vault, "site-otp", "plain-value", { targets: ["browser:example.com"], metaPath })
    const res = await resolveSecret(vault, "site-otp", { kind: "browser", id: "example.com" }, { gate: approve, metaPath })
    expect(res.value).toBe("plain-value")
    expect(res.meta.kind).toBeUndefined()
  })
})

describe("a setup key has a vault name of its own", () => {
  const site = { kind: "browser", id: "example.com" } as const
  const targets = ["browser:example.com"]
  const own = () => [...items.keys()].filter((item) => /(^|:)two$/.test(item)).sort()
  const read = async () => (await resolveSecret(vault, "two", site, { gate: approve, metaPath })).value

  test("an Interceptor that reads the plain name finds nothing, and names shown to people stay plain", async () => {
    const meta = await storeSecret(vault, "two", RFC.SHA1, { totp: true, targets, metaPath })
    expect([meta.kind, items.has("two"), own()]).toEqual(["totp", false, ["totp:two"]])
    expect(listSecrets(metaPath).map((s) => s.name)).toContain("two")
    expect(await read()).toMatch(/^\d{6}$/)
    await expect(storeSecret(vault, "totp:two", "x", { metaPath })).rejects.toMatchObject({ code: "invalid_name" })
  })

  test("changing the kind leaves one item, the new one; the same kind deletes nothing", async () => {
    const deleted: string[] = []
    const watched: Vault = { ...vault, delete: async (name) => { deleted.push(name); return vault.delete(name) } }
    await storeSecret(watched, "two", "plain-1", { targets, metaPath })
    expect([own(), await read()]).toEqual([["two"], "plain-1"])
    await storeSecret(watched, "two", "plain-2", { targets, metaPath })
    expect([own(), await read(), deleted]).toEqual([["two"], "plain-2", ["totp:two"]])
    await storeSecret(watched, "two", RFC.SHA1, { totp: true, targets, metaPath })
    await storeSecret(watched, "two", RFC.SHA256, { totp: true, targets, metaPath })
    expect([own(), deleted]).toEqual([["totp:two"], ["totp:two", "two"]])
  })

  test("a write that fails leaves the old value under its old policy; an old value that stays behind is reported", async () => {
    await storeSecret(vault, "two", "plain-3", { targets, metaPath })
    const before = loadMeta(metaPath).secrets.two
    const full: Vault = { ...vault, set: async () => { throw new Error("vault is full") } }
    await expect(storeSecret(full, "two", RFC.SHA1, { totp: true, targets, metaPath })).rejects.toThrow("vault is full")
    expect([loadMeta(metaPath).secrets.two, own(), await read()]).toEqual([before, ["two"], "plain-3"])
    const stuck: Vault = { ...vault, delete: async () => { throw new Error("vault is locked") } }
    await expect(storeSecret(stuck, "two", RFC.SHA1, { totp: true, targets, metaPath })).rejects.toMatchObject({ code: "vault_error", message: expect.stringMatching(/'two' was stored.*vault is locked/) })
    expect(await read()).toMatch(/^\d{6}$/)
  })

  test("rm clears the name under every kind", async () => {
    expect(own()).toEqual(["totp:two", "two"])
    expect(await removeSecret(vault, "two", metaPath)).toBe(true)
    expect(own()).toEqual([])
    expect(loadMeta(metaPath).secrets.two).toBeUndefined()
    expect(await removeSecret(vault, "two", metaPath)).toBe(false)
  })

  test("a seed stored under the plain name still gives codes, and a password found there does not stand in for one", async () => {
    await storeSecret(vault, "two", RFC.SHA1, { totp: true, targets, metaPath })
    items.set("two", items.get("totp:two")!)
    items.delete("totp:two")
    expect(await read()).toMatch(/^\d{6}$/)
    items.set("two", "plain-4")
    await expect(read()).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("command and wire shape", () => {
  test("both command names parse --totp for storage verbs", () => {
    for (const desktop of [false, true]) {
      const args = ["macos", "secret", "register", "site-otp", "--totp", "--target", "browser:example.com"]
      expect(parseMacosCommand(args, undefined, desktop)).toMatchObject({ type: "macos_secret", sub: "register", name: "site-otp", totp: true, targets: ["browser:example.com"] })
    }
    for (const args of [["set", "x", "--totp"], ["set", "x", "--totp", "--totp", "--target", "ios"], ["rm", "x", "--totp"], ["list", "--totp"]]) {
      expect(() => parseMacosCommand(["macos", "secret", ...args], undefined, true), args.join(" ")).toThrow()
    }
  })

  test("the neutral contract carries the flag and the reply must confirm the kind", () => {
    const action = { type: "desktop_secret", sub: "set", name: "x", value: "v", totp: true, targets: ["browser:example.com"] }
    expect(desktopSecretActionError(action)).toBeUndefined()
    expect(desktopSecretActionError({ ...action, targets: undefined })).toBeString()
    expect(desktopSecretActionError({ ...action, totp: false })).toBeString()
    expect(desktopSecretActionError({ type: "desktop_secret", sub: "rm", name: "x", totp: true })).toBeString()
    const reply = { stored: true, name: "x", gate: "none", targets: ["browser:example.com"], backend: "b" }
    expect(desktopSecretResultError(action, { ...reply, kind: "totp" })).toBeUndefined()
    expect(desktopSecretResultError(action, reply)).toBeString()
  })
})
