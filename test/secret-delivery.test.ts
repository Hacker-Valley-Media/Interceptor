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
