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
