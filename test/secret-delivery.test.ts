/**
 * test/secret-delivery.test.ts — named secrets through the real daemon, with a
 * played vault, approval window, registration box and browser.
 */

import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { secretBed } from "./helpers/secret-bed"

const mac = process.platform === "darwin"
const CLI = join(import.meta.dir, "../cli/index.ts")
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

test.skipIf(!mac)("the tab is looked for as for any other text, and a value goes to the tab that was checked or nowhere", async () => {
  await bed.send({ type: "macos_secret", sub: "set", name: "tabbed", value: "invented-value", targets: ["browser:site.example"] })
  const browser = await bed.browser("tabs"), type = { type: "input_text", ref: "e1", secret: "tabbed", group: "agent", anyTab: true }
  Object.assign(bed.play, { url: "https://site.example/login", tab: 7 })
  try {
    expect(await bed.send(type)).toMatchObject({ success: true })
    expect(browser.got.slice(0, 2)).toEqual(Array(2).fill({ type: "page_info", sensitive: true, keepTarget: true, group: "agent", anyTab: true }))
    expect(browser.got.at(-1)).toMatchObject({ type: "input_text", anyTab: true, checkedTab: 7, checkedSite: "site.example" })
    // An extension that was not reloaded after an update cannot tell whose tab it is, and in which frame it types.
    bed.play.older = true
    for (const more of [type, { ...type, anyTab: undefined, frameId: 5 }]) expect(await bed.send(more)).toMatchObject({ success: false, error: expect.stringMatching(/older than this program.*interceptor reload/) })
    expect(await bed.send({ ...type, anyTab: undefined })).toMatchObject({ success: true })
    bed.play.older = false
    const sent = browser.got.length
    bed.play.onRead = async () => { bed.play.tab = 8 }
    expect(await bed.send(type)).toMatchObject({ success: false, code: "target_denied", error: "the destination changed from tab 7 to tab 8; nothing was sent" })
    expect(browser.got.slice(sent).map(a => a.type)).toEqual(["page_info", "page_info"])
    expect(bed.meta().tabbed.releases).toBe(2)
  } finally {
    Object.assign(bed.play, { older: false, tab: undefined, onRead: async () => {} })
    await browser.close()
  }
})

test.skipIf(!mac)("a field in a frame gets a value only when the frame's own site may have it too", async () => {
  await bed.send({ type: "macos_secret", sub: "set", name: "framed", value: "invented-value", targets: ["browser:site.example", "browser:pay.example"] })
  const browser = await bed.browser("frames"), type = { type: "input_text", ref: "e1", frameId: 5, secret: "framed" }
  const typed = () => browser.got.filter(a => a.type === "input_text").length
  bed.play.url = "https://site.example/login"
  try {
    // A frame of another allowed site, one of the page's own site, and a blank one, which has the origin of its maker.
    for (const [frame, count] of [["https://pay.example", 1], ["https://site.example", 2]] as const) {
      bed.play.frame = frame
      expect(await bed.send(type), frame).toMatchObject({ success: true })
      expect(typed()).toBe(count)
      // The page compares this with its own site before it types.
      expect(browser.got.at(-1)).toMatchObject({ type: "input_text", checkedSite: new URL(frame).hostname })
    }
    for (const [frame, said] of [["https://other.example", "in a frame of other.example"], ["null", "in a frame of an unknown site"]] as const) {
      bed.play.frame = frame
      expect(await bed.send(type), String(frame)).toMatchObject({ success: false, code: "target_denied", error: expect.stringContaining(said) })
    }
    bed.play.frame = "https://pay.example"
    bed.play.onRead = async () => { bed.play.frame = "https://other.example" }
    expect(await bed.send(type)).toMatchObject({ success: false, code: "target_denied", error: expect.stringContaining("the destination changed from browser page on site.example, in a frame of pay.example to") })
    expect([typed(), bed.meta().framed.releases]).toEqual([2, 2])
  } finally {
    Object.assign(bed.play, { frame: undefined, onRead: async () => {} })
    await browser.close()
  }
})

test.skipIf(!mac)("a delivery that the receiver says it did not take is not counted, and one that is left open is", async () => {
  await bed.send({ type: "macos_secret", sub: "set", name: "counted", value: "invented-value", targets: ["any"] })
  bed.play.url = "https://site.example/login"
  const browser = await bed.browser("count"), count = () => bed.meta().counted
  const page = { type: "input_text", ref: "e1", secret: "counted" }, app = { type: "macos_type", app: "Notes", secret: "counted" }, says = bed.play.says
  try {
    for (const action of [page, app]) {
      const before = count().releases, last = count().lastReleasedAt
      for (const answer of [{ success: false, delivered: false, error: "stale element" }, { success: false, error: "the field is read-only; nothing was typed" }, { success: false, error: "ref e5 not found (nothing was delivered)" }, { success: false, error: "target element is disabled; nothing was clicked or typed" }, { success: false, error: "no window", details: { dispatched: false, delivered: 0 } },
        // What the Windows and Linux programs say.
        { success: false, code: "permission_denied", error: "target is read-only" }, { success: false, code: "unsupported_target", error: "this control has no text value; use action or act to press, toggle or select it; nothing was changed" }]) {
        bed.play.says = answer
        expect(await bed.send(action), action.type).toMatchObject(answer)
        expect([count().releases, count().lastReleasedAt], action.type).toEqual([before, last])
      }
      // It may have arrived: some of it was typed, the answer got lost, or the receiver says no more than that it failed.
      const open = [{ success: false, error: "box 4 of 6 is locked or gone; 3 of 6 characters were typed" }, { success: false, error: "input_text was delivered but the reply channel closed" }, { success: false, error: "failed" }, { success: false, error: "failed", details: { dispatched: true, delivered: 0 } }, { success: true, data: {} }]
      for (const [i, answer] of open.entries()) {
        bed.play.says = answer
        await bed.send(action)
        expect(count().releases, JSON.stringify(answer)).toBe(before + i + 1)
      }
    }
    // The answer never comes: counted while the command waits. What another delivery adds meanwhile stays.
    const before = count().releases
    bed.play.says = undefined
    void bed.send(page).catch(() => {})
    for (const end = Date.now() + 3_000; count().releases === before && Date.now() < end;) await Bun.sleep(10)
    bed.play.says = { success: false, delivered: false, error: "stale element" }
    await bed.send(page)
    expect(count().releases).toBe(before + 1)
  } finally {
    bed.play.says = says
    await browser.close()
  }
  // No phone is there, so nothing left this Mac.
  const now = count()
  expect(await bed.send({ type: "ios_type", secret: "counted" }, "ios:nobody")).toMatchObject({ success: false })
  expect(count()).toEqual(now)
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
  // A key that lost its end is kept, with a word about it. A password that looks like one gets none.
  const cut = key.slice(0, -1)
  for (const reply of [await register(cut, one, { totp: true, targets: one }), await bed.send({ type: "macos_secret", sub: "set", name: "fresh", value: cut, totp: true, targets: one })]) {
    expect(reply).toMatchObject({ success: true, data: { stored: true, kind: "totp" }, warning: expect.stringContaining("may be cut off") })
    expect(JSON.stringify(reply)).not.toContain(cut.slice(-8))
  }
  expect(await bed.send({ type: "macos_secret", sub: "set", name: "fresh", value: key, totp: true, targets: one })).not.toHaveProperty("warning")
  expect(await bed.send({ type: "macos_secret", sub: "set", name: "fresh", value: cut, targets: one })).not.toHaveProperty("warning")
  // The person who runs the command reads it, beside an answer that stays as it was.
  for (const more of [[], ["--json"]]) {
    const cli = Bun.spawn([process.execPath, CLI, "macos", "secret", "set", "fresh", "--stdin", "--totp", "--target", one[0], ...more], { stdin: new TextEncoder().encode(cut), stdout: "pipe", stderr: "pipe", env: bed.env })
    const [out, said, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited])
    expect(code, said).toBe(0)
    expect(JSON.parse(out)).toMatchObject({ stored: true, name: "fresh", kind: "totp" })
    expect(said).toContain("warning: the setup key may be cut off")
    expect(out + said).not.toContain(cut.slice(-8))
  }
  // A password keeps the box's answer, as before.
  for (const box of [["any"], ["browser:site.example", "any"]]) expect(await register("invented-value", box, { targets: one })).toMatchObject({ success: true, data: { targets: box } })
})

test.skipIf(!mac)("a login saved in a browser is not filled into a page that changed after the question or during the read", async () => {
  // A saved login in the home folder of this daemon. Its user name needs no keychain.
  const profile = join(bed.root, "Library/Application Support/Google/Chrome/Default")
  mkdirSync(profile, { recursive: true })
  const db = new Database(join(profile, "Login Data"))
  db.run("CREATE TABLE logins (origin_url TEXT, username_value TEXT, password_value BLOB, blank_password INTEGER DEFAULT 0)")
  db.run("INSERT INTO logins VALUES ('https://site.example/', 'invented-user', x'763130', 0)")
  db.close()
  const fill = { type: "input_text", ref: "e1", browserLogin: { host: "site.example", field: "user" } }
  const typed = (browser: Awaited<ReturnType<typeof bed.browser>>) => browser.got.filter(a => a.type === "input_text").map(a => a.text)
  bed.play.url = "https://site.example/login"
  const gate = bed.play.gate
  for (const proven of [false, true]) {
    const browser = await bed.browser("fill", proven)
    let looks = 0
    if (proven) Object.defineProperty(bed.play, "url", { configurable: true, get: () => looks++ ? "https://other.example/" : "https://site.example/login" })
    else bed.play.gate = async () => { bed.play.url = "https://other.example/"; return { ok: true } }
    const refused = await bed.send(fill, "fill")
    Object.defineProperty(bed.play, "url", { configurable: true, writable: true, value: "https://site.example/login" })
    bed.play.gate = gate
    expect(refused, `proven ${proven}`).toMatchObject({ success: false, code: "target_denied" })
    expect(typed(browser)).toEqual([])
    expect(await bed.send(fill, "fill")).toMatchObject({ success: true })
    expect(typed(browser)).toEqual(["invented-user"])
    bed.play.frame = "https://other.example"
    expect(await bed.send({ ...fill, frameId: 5 }, "fill")).toMatchObject({ success: false, code: "host_mismatch", error: expect.stringContaining("current frame host 'other.example'") })
    expect(typed(browser)).toHaveLength(1)
    await browser.close()
  }
})
