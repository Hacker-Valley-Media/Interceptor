/// <reference lib="dom" />
// A macro recording names each control so that a replay finds that same control, and never writes down what is hidden.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* already registered by another test file */ }
const sent: Array<Record<string, any>> = []
beforeAll(() => { ;(globalThis as any).chrome = { runtime: { onMessage: { addListener() {} }, sendMessage: (m: any) => { sent.push(m.obj); return Promise.resolve() } } } })
beforeEach(() => { sent.length = 0 })
afterEach(async () => { (await import("./monitor")).disarm(); document.body.innerHTML = "" })

function render(html: string): void {
  document.body.innerHTML = html
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    Object.defineProperty(el, "offsetParent", { get: () => document.body, configurable: true })
    el.getBoundingClientRect = () => ({ x: 10, y: 20, width: 100, height: 20, top: 20, left: 10, right: 110, bottom: 40, toJSON() {} })
  }
}
async function record(html: string, macro: { network: boolean } | null = { network: false }): Promise<void> {
  render(html)
  ;(await import("./monitor")).arm("s1", Date.now(), { macro: macro ?? undefined })
}
const click = (selector: string): void => { document.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true })) }
const only = (kind: string): Array<Record<string, any>> => sent.filter(e => e.k === kind)

describe("recording a macro", () => {
  test("a click on a word inside a button is a click on the button, by its name", async () => {
    await record('<button id="b"><span id="s">Submit</span> <b>expense</b></button>')
    click("#s")
    expect(only("click")[0]).toMatchObject({ r: "button", n: "Submit expense", q: "button:Submit expense" })
  })

  test("two buttons with one name get their place instead: the name alone would be refused on replay", async () => {
    await record('<div id="row"><button>Delete</button><button>Delete</button></div>')
    click("#row button:nth-of-type(2)")
    const ev = only("click")[0]
    expect(ev.q).toBeUndefined()
    expect(document.querySelectorAll(ev.sel)[ev.nth ?? 0]).toBe(document.querySelectorAll("button")[1])
  })

  test("a button without a name gets its place; the page's background is nothing", async () => {
    await record('<div id="bar"><button id=""><svg></svg></button></div><p id="p">text</p>')
    click("svg")
    click("#p")
    expect(only("click")[0].sel).toBeTruthy()
    expect(only("click")[1]).toMatchObject({ ni: true })
  })

  test("a long text is kept whole, and an ordinary monitor still keeps 120 characters", async () => {
    const long = "word ".repeat(100)
    for (const [macro, length] of [[{ network: false }, 500], [null, 121]] as const) {
      await record('<label>Notes<textarea id="n"></textarea></label>', macro)
      const box = document.querySelector("textarea")!
      box.value = long
      box.dispatchEvent(new Event("input", { bubbles: true }))
      expect(only("input").at(-1)!.v).toHaveLength(length)
      ;(await import("./monitor")).disarm()
    }
  })

  test("a password leaves no letters and no length of any use, in the value or the keys", async () => {
    await record('<label>Password<input type="password" id="p"></label>')
    const box = document.querySelector("input")!
    for (const c of "Zx9") { box.dispatchEvent(new KeyboardEvent("keydown", { key: c, bubbles: true })); box.value += c; box.dispatchEvent(new Event("input", { bubbles: true })) }
    expect(JSON.stringify(sent)).not.toMatch(/Zx9|"kc":"[Zx9]"/)
    expect(only("input").at(-1)!.v).toMatch(/^\*\*\*/)
  })

  test("Enter says which button of the form it presses", async () => {
    await record('<form><label>Message<input id="m"></label><button type="button">Cancel</button><button>Send</button></form>')
    document.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(only("key")[0].fb).toEqual(["Send"])
  })

  test("Enter also names a button that stands outside the form and belongs to it", async () => {
    await record('<form id="f"><label>Message<input id="m"></label></form><button form="f">Send</button><form><button>Other</button></form>')
    document.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(only("key")[0].fb).toEqual(["Send"])
  })

  test("a button that the page renames between two clicks is recorded by the name it had each time", async () => {
    await record("<button>Next</button>")
    click("button")
    document.querySelector("button")!.textContent = "Delete account"
    click("button")
    expect(only("click").map(e => e.q)).toEqual(["button:Next", "button:Delete account"])
  })

  test("requests are written only when asked for, and then as method, masked address and status", async () => {
    const { CH } = await import("../page-channel")
    const request = { url: "https://a.example/api/login?access_token=SECRET-URL-789", method: "POST", status: 200, body: '{"token":"SECRET-BODY"}', type: "fetch", timestamp: Date.now(), contentType: "application/json" }
    for (const network of [false, true]) {
      await record("<p>x</p>", { network })
      document.dispatchEvent(new CustomEvent(CH.net, { detail: request }))
      ;(await import("./monitor")).disarm()
    }
    expect(only("fetch")).toHaveLength(1)
    expect(only("fetch")[0]).toMatchObject({ m: "POST", st: 200, u: "https://a.example/api/login?access_token=[masked]" })
    expect(JSON.stringify(sent)).not.toContain("SECRET")
  })
})
