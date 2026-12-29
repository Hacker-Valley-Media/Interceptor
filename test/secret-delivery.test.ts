/**
 * test/secret-delivery.test.ts — named secrets through the real daemon, with a
 * played vault, approval window, registration box and browser.
 */

import { afterAll, beforeAll, expect, test } from "bun:test"
import { secretBed } from "./helpers/secret-bed"

const mac = process.platform === "darwin"
let bed: Awaited<ReturnType<typeof secretBed>>
beforeAll(async () => { if (mac) bed = await secretBed() })
afterAll(async () => { await bed?.close() })

test.skipIf(!mac)("a page that moves to another site while the vault is read gets nothing, and nothing counts as released", async () => {
  await bed.send({ type: "macos_secret", sub: "set", name: "pw", value: "invented-value", targets: ["any"] })
  const browser = await bed.browser("one")
  const type = { type: "input_text", ref: "e1", secret: "pw" }
  bed.play.onRead = async () => { bed.play.url = "https://other.example/" }
  const refused = await bed.send(type)
  bed.play.onRead = async () => {}
  expect(refused).toMatchObject({ success: false, code: "target_denied" })
  expect(browser.got.map(a => a.type)).toEqual(["page_info", "page_info"])
  expect(bed.meta().pw).toMatchObject({ releases: 0 })
  expect(bed.meta().pw.lastReleasedAt).toBeUndefined()
  expect(await bed.send(type)).toMatchObject({ success: true })
  expect(browser.got.at(-1)).toMatchObject({ type: "input_text", text: "invented-value" })
  expect(bed.meta().pw.releases).toBe(1)
  await browser.close()
})

test.skipIf(!mac)("an authenticator secret is stored for any only when the command asked for any, whatever the box answers", async () => {
  const key = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", uri = `otpauth://totp/Me?secret=${key}`
  const register = async (value: string, box: string[], more: Record<string, unknown>) => {
    bed.vault.clear()
    bed.play.box = () => ({ cancelled: false, value, gate: "none", targets: box })
    return bed.send({ type: "macos_secret", sub: "register", name: "fresh", ...more })
  }
  const one = ["browser:site.example"]
  for (const [value, box, more] of [
    [key, ["any"], { totp: true, targets: one }],
    [key, ["ANY"], { totp: true, targets: one }],
    [key, ["browser:site.example", "any"], { totp: true, targets: one }],
    [uri, ["any"], { targets: one }],
    [uri, ["any"], {}],
  ] as Array<[string, string[], Record<string, unknown>]>) {
    expect(await register(value, box, more), JSON.stringify([box, more])).toMatchObject({ success: false, code: "invalid_target" })
    expect([bed.vault.size, bed.meta().fresh]).toEqual([0, undefined])
  }
  expect(await register(key, ["any"], { totp: true, targets: ["any"] })).toMatchObject({ success: true, data: { kind: "totp", targets: ["any"] } })
  expect(await register(key, one, { totp: true, targets: ["browser:elsewhere.example"] })).toMatchObject({ success: true, data: { kind: "totp", targets: one } })
  // A password keeps the box's answer, as before.
  for (const box of [["any"], ["browser:site.example", "any"]]) expect(await register("invented-value", box, { targets: one })).toMatchObject({ success: true, data: { targets: box } })
})
