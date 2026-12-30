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
  expect((await passkey("save", "g")).error).toBe("more than one browser is enrolling a passkey as 'g' (one, two); say which one: interceptor passkey save g --context <browser>")
  expect(await passkey("save", "g", "two")).toMatchObject(saved)
  await one.close()
  await two.close()
})

test.skipIf(!mac)("two saves under one new name at once: one is stored, and the passkey of the other is saved under another name", async () => {
  const one = await bed.browser("one"), two = await bed.browser("two")
  await created(one, "n", "one")
  await created(two, "n", "two")
  const both = await Promise.all(["one", "two"].map(async browser => ({ browser, reply: await passkey("save", "n", browser) })))
  const [won, lost] = both[0].reply.success ? both : both.reverse()
  expect([won.reply.success, lost.reply.success]).toEqual([true, false])
  expect(lost.reply.error).toContain(`interceptor passkey save <another name> --context ${lost.browser}`)
  const first = bed.vault.get("passkey:n")
  // Only with the browser named, and never over a name that is taken.
  expect(await passkey("save", "n2")).toMatchObject({ success: false })
  expect(await passkey("save", "n", lost.browser)).toMatchObject({ success: false })
  expect(await passkey("save", "n2", lost.browser)).toMatchObject(saved)
  const second = bed.vault.get("passkey:n2")
  expect([bed.vault.get("passkey:n"), second === first, JSON.parse(second!.slice(second!.indexOf("{"))).rpId]).toEqual([first, false, "site.example"])
  // A name that is still free is not given up for another one.
  await created(one, "own", "one")
  expect(await passkey("save", "other", "one")).toMatchObject({ success: false, error: expect.stringContaining("no passkey is being enrolled as 'other'") })
  await passkey("done", undefined, "one")
  await one.close()
  await two.close()
})

test.skipIf(!mac)("while one name waits for its click, another one in the same browser is told so, and nothing is asked or taken for it", async () => {
  const one = await bed.browser("one"), two = await bed.browser("two")
  for (const name of ["first", "second"]) {
    await created(one, name, "one")
    expect(await passkey("save", name, "one")).toMatchObject(saved)
  }
  const uses = () => ["first", "second"].map(name => bed.meta()[name].releases)
  // Sent together: one is ready and can sign in, the other is told why it is not.
  const both = await Promise.all(["first", "second"].map(name => passkey("use", name, "one")))
  expect(both.map(r => r.success).sort()).toEqual([false, true])
  const ready = both.findIndex(r => r.success), names = ["first", "second"], waits = names[1 - ready]
  expect(both[1 - ready].error).toContain(`the passkey '${names[ready]}' is waiting for its click`)
  expect(uses()).toEqual(ready === 0 ? [1, 0] : [0, 1])
  // One after the other: the person is not even asked. Enrolling is the same, and another browser is free.
  const later = await asked(true, () => passkey("use", waits, "one"))
  expect([later.result.success, later.reasons]).toEqual([false, []])
  expect(await passkey("enroll", "third", "one")).toMatchObject({ success: false, error: expect.stringContaining("interceptor passkey done") })
  expect(await passkey("use", waits, "two")).toMatchObject({ success: true })
  // The same name starts over, the page signs in, and then the other one may.
  expect(await passkey("use", names[ready], "one")).toMatchObject({ success: true })
  expect(await ask(one, "get")).toMatchObject({ responseJson: expect.any(String) })
  expect(await passkey("use", waits, "one")).toMatchObject({ success: true })
  expect(await passkey("done", undefined, "one")).toMatchObject({ success: true, data: { name: waits, outcome: "waiting" } })
  expect(await passkey("use", names[ready], "one")).toMatchObject({ success: true })
  await passkey("done", undefined, "one")
  await passkey("done", undefined, "two")
  await one.close()
  await two.close()
})

test.skipIf(!mac)("an enrollment that begins while the one before is being saved is not ended with it", async () => {
  const one = await bed.browser("one"), set = bed.vault.set.bind(bed.vault)
  await created(one, "saved-first", "one")
  let next: Promise<Record<string, any>> | undefined
  bed.vault.set = (name, value) => { next ??= passkey("enroll", "begun-meanwhile", "one"); return set(name, value) }
  try {
    bed.play.slowSet = async () => { await next }
    expect(await passkey("save", "saved-first", "one")).toMatchObject(saved)
    expect(await next).toMatchObject({ success: true })
  } finally { bed.vault.set = set; bed.play.slowSet = async () => {} }
  expect(await ask(one, "create")).toMatchObject({ responseJson: expect.any(String) })
  expect(await passkey("save", "begun-meanwhile", "one")).toMatchObject(saved)
  await one.close()
})

test.skipIf(!mac)("--ws changes nothing for a passkey command, wherever it stands", async () => {
  const run = async (...argv: string[]) => {
    const p = Bun.spawn([process.execPath, new URL("../cli/index.ts", import.meta.url).pathname, ...argv], { env: { ...bed.env, INTERCEPTOR_DAEMON_AUTOSTART: "0" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    return [await p.exited, out, err]
  }
  const browser = await bed.browser("ws")
  for (const words of [["passkey", "done"], ["passkey", "use", "nobody"], ["passkey", "save", "nobody"]]) {
    const plain = await run(...words)
    expect(await run(...words, "--ws"), words.join(" ")).toEqual(plain)
    expect(await run("--context", "ws", "--ws", ...words), words.join(" ")).toEqual(await run("--context", "ws", ...words))
    expect(plain.join(" ")).not.toContain("local IPC")
  }
  // The same for a secret and a saved login, with and without an equals sign.
  for (const words of [["type", "e1", "--secret=nobody"], ["type", "e1", "--secret", "nobody"], ["type", "e1", "--browser-login=nobody.example"]]) {
    expect(await run(...words, "--ws", "--context", "ws"), words.join(" ")).toEqual(await run(...words, "--context", "ws"))
  }
  await browser.close()
}, 30_000)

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
  const maker = await bed.browser("maker")
  await created(maker, "swap", "maker")
  expect(await passkey("save", "swap", "maker")).toMatchObject(saved)
  await maker.close()
  const uses = bed.meta().swap.releases, home = bed.play.url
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
    const refused = await passkey("use", "swap", "swapped")
    Object.assign(bed.play, { gate, onRead: async () => {}, url: home })
    expect(refused, `${change} during ${during}`).toMatchObject({ success: false, code: change === "page" ? "target_denied" : "target_gone" })
    expect([armed(first), second ? armed(second) : 0, bed.meta().swap.releases]).toEqual([0, 0, uses])
    await (second ?? first).close()
  }
})
