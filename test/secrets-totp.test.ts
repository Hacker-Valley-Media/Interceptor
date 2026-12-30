/**
 * test/secrets-totp.test.ts — authenticator codes from the vault.
 *
 * Seeds here are the published RFC 6238 test keys or generated on the spot.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseMacosCommand } from "../cli/commands/macos"
import { SecretError, listSecrets, loadMeta, removeSecret, resolveSecret, saveMeta, storeSecret, targetAllowed, type Vault } from "../daemon/secrets"
import { canonicalTotp, freshTotpCode, parseTotp, totpCode, keyWarning } from "../daemon/totp"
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
const empty = () => { items.clear(); saveMeta({ version: 1, secrets: {} }, metaPath) }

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

  beforeEach(async () => {
    empty()
    await storeSecret(vault, "site-otp", key, { totp: true, targets: ["browser:example.com"], metaPath })
  })

  test("releases a code to an allowed host and nothing to another", async () => {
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

  test("a look at the page that takes long gets the code of the period it ends in, and is the last thing that waits", async () => {
    await storeSecret(vault, "slow-look", key, { totp: true, targets: ["browser:example.com"], metaPath })
    for (const [start, took, steps] of [[25_000, 6_000, ["look"]], [20_000, 8_500, ["look", "wait", "look"]], [28_000, 28_500, ["wait", "look", "wait", "look"]]] as [number, number, string[]][]) {
      let now = start
      const done: string[] = []
      const clock = { now: () => now, sleep: async (ms: number) => { now += ms; done.push("wait") } }
      const beforeRelease = async () => { if (!done.includes("look")) now += took; done.push("look") }
      const { value } = await resolveSecret(vault, "slow-look", { kind: "browser", id: "example.com" }, { gate: approve, metaPath, clock, beforeRelease })
      expect([value, done], String(start)).toEqual([totpCode(parseTotp(key), now), steps])
    }
  })

  test("a setup key that lost its end is stored with a warning, a whole one without", () => {
    const whole = ["GEZDGNBVGY3TQOJQ", "JBSW Y3DP-ehpk3pxp", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "GEZDGNBVGY3TQOJQGEZDGNBVGY======", "otpauth://totp/A:me?secret=JBSWY3DPEHPK3PXP&issuer=A"]
    for (const key of whole) expect(keyWarning(key), key).toBe("")
    for (const key of ["GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJ", "GEZDGNBVGY3TQOJQGEZDGNBVG", "otpauth://totp/A:me?secret=JBSWY3DPEHPK3PXPJBS"]) {
      expect(() => canonicalTotp(key)).not.toThrow()
      expect(keyWarning(key), key).toContain("may be cut off")
      expect(keyWarning(key)).not.toContain(key.slice(-6))
    }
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

  beforeEach(empty)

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
    await storeSecret(vault, "two", RFC.SHA1, { totp: true, targets, metaPath })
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
    await storeSecret(vault, "two", RFC.SHA1, { totp: true, targets, metaPath })
    items.set("two", "plain-3")
    expect(own()).toEqual(["totp:two", "two"])
    expect(await removeSecret(vault, "two", metaPath)).toBe(true)
    expect(own()).toEqual([])
    expect(loadMeta(metaPath).secrets.two).toBeUndefined()
    expect(await removeSecret(vault, "two", metaPath)).toBe(false)
  })

  test("an item that the vault would not delete is never read again, and the next change of the name clears it", async () => {
    await removeSecret(vault, "two", metaPath)
    const refuses: Vault = { ...vault, delete: async (name) => { if (name === "totp:two") throw new Error("vault is locked"); return vault.delete(name) } }
    const left = async () => {
      await storeSecret(vault, "two", RFC.SHA1, { totp: true, targets: ["browser:old.example"], metaPath })
      await expect(storeSecret(refuses, "two", "plain-5", { targets, metaPath })).rejects.toThrow("vault is locked")
      expect([own(), await read()]).toEqual([["totp:two", "two"], "plain-5"])
    }
    await left()
    // Refused a second time, on the way out: the name leads to nothing, not to the old key with the new sites.
    await expect(removeSecret(refuses, "two", metaPath)).rejects.toThrow("vault is locked")
    expect(own()).toEqual(["totp:two"])
    await expect(read()).rejects.toMatchObject({ code: "not_found" })
    expect(listSecrets(metaPath).find((s) => s.name === "two")).not.toHaveProperty("left")
    // The next store of any kind clears it, and so does a removal.
    await storeSecret(vault, "two", "plain-6", { targets, metaPath })
    expect([own(), await read(), loadMeta(metaPath).secrets.two.left]).toEqual([["two"], "plain-6", undefined])
    await left()
    await storeSecret(vault, "two", RFC.SHA256, { totp: true, targets, metaPath })
    expect([own(), loadMeta(metaPath).secrets.two.left]).toEqual([["totp:two"], undefined])
    await left()
    expect(await removeSecret(vault, "two", metaPath)).toBe(true)
    expect(own()).toEqual([])
    // One that can never go is reported once, by the change that replaced it. It is tried again each time, and stays written down.
    await left()
    await storeSecret(refuses, "two", "plain-8", { targets, metaPath })
    expect([own(), await read(), loadMeta(metaPath).secrets.two.left]).toEqual([["totp:two", "two"], "plain-8", ["totp:two"]])
    await removeSecret(vault, "two", metaPath)
    // A key that an earlier version left behind, with nothing written down about it.
    await storeSecret(vault, "two", "plain-7", { targets, metaPath })
    items.set("totp:two", canonicalTotp(RFC.SHA1))
    await expect(removeSecret(refuses, "two", metaPath)).rejects.toThrow("vault is locked")
    await expect(read()).rejects.toMatchObject({ code: "not_found" })
    await removeSecret(vault, "two", metaPath)
  })

  test("of two changes at once the later one stands as a whole, and a later one that fails leaves the one before", async () => {
    for (const slow of ["set", "delete"] as const) {
      let first = true
      const late: Vault = { ...vault, [slow]: async (name: string, value: string) => { if (first) { first = false; await Bun.sleep(20) } return vault[slow](name, value) } }
      await storeSecret(vault, "two", RFC.SHA1, { totp: true, targets, metaPath })
      const both = [storeSecret(late, "two", "older", { gate: "touchid", targets: ["browser:old.example"], metaPath }), storeSecret(late, "two", RFC.SHA256, { totp: true, targets, metaPath })]
      await Promise.all(both)
      expect([own(), await read()], slow).toEqual([["totp:two"], expect.stringMatching(/^\d{6}$/)])
      expect(loadMeta(metaPath).secrets.two, slow).toMatchObject({ kind: "totp", gate: "none", targets })
      // A removal and a store after it.
      first = true
      await Promise.all([removeSecret(late, "two", metaPath), storeSecret(late, "two", "newer", { targets, metaPath })])
      expect([own(), await read()], slow).toEqual([["two"], "newer"])
      // Another name does not wait for this one.
      first = true
      const order: string[] = []
      await Promise.all([storeSecret({ ...late, delete: vault.delete }, "two", "newest", { targets, metaPath }).then(() => order.push("two")), storeSecret(vault, "three", "x", { targets, metaPath }).then(() => order.push("three"))])
      if (slow === "set") expect(order).toEqual(["three", "two"])
    }
    const full: Vault = { ...vault, set: async () => { throw new Error("vault is full") } }
    const [stored, failed] = await Promise.allSettled([storeSecret(vault, "two", "kept", { targets, metaPath }), storeSecret(full, "two", RFC.SHA1, { totp: true, targets, metaPath })])
    expect([stored.status, failed.status, await read()]).toEqual(["fulfilled", "rejected", "kept"])
    await removeSecret(vault, "three", metaPath)
    await removeSecret(vault, "two", metaPath)
  })

  test("a read waits for a change that is under way, and nothing waits for a read that hangs", async () => {
    await storeSecret(vault, "two", "older", { targets, metaPath })
    const slow: Vault = { ...vault, set: async (name, value) => { await Bun.sleep(20); await vault.set(name, value) } }
    const [, seen] = await Promise.all([storeSecret(slow, "two", "newer", { targets, metaPath }), read().catch((err) => (err as SecretError).code)])
    // The policy changed while the read waited, so it is refused, and the older value does not go out.
    expect(seen).toBe("gate_denied")
    let answer = (_: string | null) => {}
    const hangs: Vault = { ...vault, get: () => new Promise((resolve) => { answer = resolve }) }
    const waiting = resolveSecret(hangs, "two", site, { gate: approve, metaPath })
    await Bun.sleep(1)
    await storeSecret(vault, "two", "newest", { targets, metaPath })
    expect(await read()).toBe("newest")
    answer("newer")
    await expect(waiting).rejects.toMatchObject({ code: "gate_denied" })
  })

  test("a value that is just being stored does not go out under the policy of the one before", async () => {
    await storeSecret(vault, "two", "older", { targets, metaPath })
    let read = () => {}
    const waits: Vault = { ...vault, get: async (name) => { await new Promise<void>((resolve) => { read = resolve }); return vault.get(name) } }
    // The vault has the new value, and the policy that goes with it is not written yet.
    const slow: Vault = { ...vault, set: async (name, value) => { await vault.set(name, value); await Bun.sleep(20) } }
    const release = resolveSecret(waits, "two", site, { gate: approve, metaPath })
    await Bun.sleep(1)
    const change = storeSecret(slow, "two", "for another site", { targets: ["browser:other.example"], metaPath })
    await Bun.sleep(1)
    read()
    await expect(release).rejects.toMatchObject({ code: "gate_denied", message: expect.stringContaining("changed while its release was pending") })
    await change
    expect(loadMeta(metaPath).secrets.two).toMatchObject({ releases: 0, targets: ["browser:other.example"] })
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

describe("frames, and releases that are taken back", () => {
  test("a frame needs its own site allowed, and one whose site cannot be told is refused under every policy", () => {
    const page = { kind: "browser", id: "site.example" } as const
    for (const targets of [["any"], ["browser:*"], ["browser:site.example"], ["browser:site.example", "browser:pay.example"]]) {
      expect(targetAllowed(targets, page), targets.join()).toBe(true)
      expect(targetAllowed(targets, { ...page, frame: "pay.example" }), targets.join()).toBe(targets.join() !== "browser:site.example")
      expect(targetAllowed(targets, { ...page, frame: "" }), targets.join()).toBe(false)
    }
  })

  test("releases that are refused in any order leave the count and the time of the last one that was not", async () => {
    const items = new Map([["counted", "x"]]), metaPath = join(dir, "count.json")
    const vault: Vault = { backend: "memory", set: async (n, v) => { items.set(n, v) }, get: async (n) => items.get(n) ?? null, delete: async (n) => items.delete(n) }
    const release = () => resolveSecret(vault, "counted", { kind: "sudo" }, { gate: async () => ({ ok: true }), metaPath })
    const now = () => { const { releases, lastReleasedAt } = loadMeta(metaPath).secrets.counted; return [releases, lastReleasedAt] }
    await storeSecret(vault, "counted", "x", { metaPath })
    for (const earlier of [false, true]) {
      if (earlier) await release()
      const before = now()
      for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0]]) {
        const all = [await release(), await release(), await release()]
        for (const i of order) all[i].refused()
        expect(now(), JSON.stringify([earlier, order])).toEqual(before)
      }
      // The middle one stands.
      const [a, b, c] = [await release(), await release(), await release()], times = b.meta.lastReleasedAt
      a.refused(); c.refused()
      expect(now()).toEqual([(before[0] as number) + 1, times])
      b.refused()
      expect(now()).toEqual(before)
    }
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
