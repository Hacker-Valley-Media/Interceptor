/**
 * test/passkey-ceremony.test.ts — passkeys through the real daemon, with a
 * played vault, approval window and browsers. Every key here is made by the test.
 */

import { afterAll, beforeAll, expect, test } from "bun:test"
import { secretBed } from "./helpers/secret-bed"

const mac = process.platform === "darwin"
let bed: Awaited<ReturnType<typeof secretBed>>
beforeAll(async () => { if (mac) bed = await secretBed() })
afterAll(async () => { await bed?.close() })

type Browser = Awaited<ReturnType<typeof bed.browser>>
const passkey = (sub: string, name?: string, contextId?: string, more: Record<string, unknown> = {}) => bed.send({ type: "passkey", sub, ...(name ? { name } : {}), ...more }, contextId)
/** The page calls navigator.credentials in this browser; the answer is what the daemon sent back. */
async function ask(browser: Browser, kind: "create" | "get") {
  const token = browser.got.findLast(a => a.type === "passkey_attach")?.token, seen = browser.got.length
  const extensions = { remoteDesktopClientOverride: { origin: new URL(bed.play.url).origin, sameOriginWithAncestors: true } }
  const details = kind === "create" ? { challenge: "Y2hhbGxlbmdl", rp: { id: "site.example" }, user: { id: "dXNlcg" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], extensions } : { challenge: "c2lnbi1pbg", rpId: "site.example", extensions }
  browser.ws.send(JSON.stringify({ type: "event", event: "passkey_request", token, kind, requestId: 1, details: JSON.stringify(details) }))
  for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(5)) { const reply = browser.got.slice(seen).find(a => a.type === "passkey_reply"); if (reply) return reply.reply }
  return undefined
}

/** The page creates the passkey that was announced under this name. */
async function created(browser: Browser, name: string, contextId?: string) {
  expect(await passkey("enroll", name, contextId)).toMatchObject({ success: true })
  expect(await ask(browser, "create")).toMatchObject({ responseJson: expect.any(String) })
}
const saved = { success: true, data: { stored: true, kind: "passkey" } }

test.skipIf(!mac)("a passkey that was created is saved, with or without the browser named, at enroll or at save", async () => {
  const one = await bed.browser("one")
  await created(one, "a")
  expect(await passkey("save", "a", "one")).toMatchObject(saved)
  await created(one, "b", "one")
  expect(await passkey("save", "b")).toMatchObject(saved)
  // Another browser that connects in between, or takes the place of the first, changes nothing.
  await created(one, "c")
  const two = await bed.browser("two")
  expect(await passkey("save", "c", "two")).toMatchObject({ success: false, error: expect.stringContaining("no passkey is being enrolled") })
  expect(await passkey("save", "c")).toMatchObject(saved)
  await created(one, "d", "one")
  await one.close()
  expect(await passkey("save", "d")).toMatchObject(saved)
  await two.close()
  const again = await bed.browser("one")
  await created(again, "h")
  await again.close()
  expect(await passkey("save", "h")).toMatchObject(saved)
  expect([...bed.vault.keys()].filter(item => item.startsWith("passkey:")).sort()).toEqual(["passkey:a", "passkey:b", "passkey:c", "passkey:d", "passkey:h"])
})

test.skipIf(!mac)("one browser has one ceremony, named or not", async () => {
  const one = await bed.browser("one")
  await created(one, "e")
  await created(one, "f", "one")
  expect(await passkey("save", "e")).toMatchObject({ success: false })
  expect(await passkey("done")).toMatchObject({ success: true, data: { name: "f", outcome: "answered" } })
  // Two browsers that enroll the same name: the command has to say which one, and nothing is lost by asking.
  const two = await bed.browser("two")
  await created(one, "g", "one")
  await created(two, "g", "two")
  expect(await passkey("save", "g")).toMatchObject({ success: false })
  expect(await passkey("save", "g", "two")).toMatchObject(saved)
  await one.close()
  await two.close()
})

/** What the person was asked while `during` ran, with this answer. */
async function asked<T>(ok: boolean, during: () => Promise<T>): Promise<{ result: T; reasons: string[] }> {
  const reasons: string[] = [], before = bed.play.gate
  bed.play.gate = async a => { reasons.push(`${a.reason} [reuse ${a.reuse_seconds}]`); return { ok, error: "not approved" } }
  try { return { result: await during(), reasons } } finally { bed.play.gate = before }
}
const armed = (browser: Browser) => browser.got.filter(a => a.type === "passkey_attach").length

test.skipIf(!mac)("a passkey goes to a proven browser without a question, and to any other only when the person says yes", async () => {
  const own = await bed.browser("own")
  await created(own, "site", "own")
  expect(await passkey("save", "site", "own")).toMatchObject(saved)
  const first = await asked(false, () => passkey("use", "site", "own"))
  expect([first.result.success, first.reasons]).toEqual([true, []])
  await own.close()
  const other = await bed.browser("other", false)
  const no = await asked(false, () => passkey("use", "site", "other"))
  expect(no.result).toMatchObject({ success: false, code: "gate_denied", error: expect.stringContaining('The browser "other" could not prove') })
  expect(no.reasons).toEqual([`Interceptor: release "site" to browser page on site.example. The browser "other" could not prove that it runs Interceptor's extension, so it may not really show that page. [reuse 0]`])
  expect(armed(other)).toBe(0)
  expect((await asked(true, () => passkey("use", "site", "other"))).result).toMatchObject({ success: true })
  expect(armed(other)).toBe(1)
  // Not chosen without its name where proven browsers are known, by any of the commands that send something.
  const sent = other.got.length
  for (const [sub, name] of [["enroll", "x"], ["use", "site"], ["done", undefined]] as const) expect(await passkey(sub, name), sub).toMatchObject({ success: false, error: expect.stringContaining("the only connected browser, 'other', could not prove") })
  expect(other.got).toHaveLength(sent)
  await other.close()
})

test.skipIf(!mac)("nothing is armed when the browser or its page is another one after the question or after the read", async () => {
  const uses = bed.meta().site.releases, home = bed.play.url
  for (const during of ["gate", "read"] as const) for (const change of ["browser", "page"] as const) {
    const first = await bed.browser("swapped", during === "read")
    let second: Browser | undefined
    const swap = async () => {
      if (change === "page") { bed.play.url = "https://other.example/"; return }
      if (second) return
      await first.close()
      second = await bed.browser("swapped", during === "read")
    }
    const gate = bed.play.gate
    if (during === "gate") bed.play.gate = async () => { await swap(); return { ok: true } }
    else bed.play.onRead = swap
    const refused = await passkey("use", "site", "swapped")
    Object.assign(bed.play, { gate, onRead: async () => {}, url: home })
    expect(refused, `${change} during ${during}`).toMatchObject({ success: false, code: change === "page" ? "target_denied" : "target_gone" })
    expect([armed(first), second ? armed(second) : 0, bed.meta().site.releases]).toEqual([0, 0, uses])
    await (second ?? first).close()
  }
})
