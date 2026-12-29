// The recorder drops the key of a character typed into a password field, so a recording's key events
// cannot spell the value its input event masks. Real keydown events are dispatched through the recorder's
// own listeners in a DOM (the bug a person would notice: a saved or exported plan holding a password).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

type Sent = { type: string; obj: { k: string; kc?: string; role?: string } }
const sent: Sent[] = []
;const priorChrome = (globalThis as any).chrome
;(globalThis as any).chrome = { runtime: { sendMessage: (m: Sent) => { sent.push(m); return Promise.resolve() }, onMessage: { addListener() {} } } }

const { arm, disarm } = await import("../extension/src/content/monitor")

const press = (el: Element, key: string, init: KeyboardEventInit = {}) => {
  ;(el as HTMLElement).focus()
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }))
}
const keysOn = () => sent.filter(m => m.obj.k === "key").map(m => m.obj.kc)

beforeAll(() => {
  document.body.innerHTML = `<input id="name" type="text" aria-label="Name"><input id="pw" type="password" aria-label="Password">`
  arm("s-test", Date.now())
})
afterAll(() => { disarm(); (globalThis as any).chrome = priorChrome })

describe("typed characters in a masked field", () => {
  test("a character typed into a password field is recorded with no key", () => {
    sent.length = 0
    const pw = document.getElementById("pw")!
    for (const c of "hunter2") press(pw, c)
    const keys = sent.filter(m => m.obj.k === "key")
    expect(keys).toHaveLength(7)
    expect(keys.every(m => m.obj.kc === undefined)).toBe(true)
  })

  test("the same characters in a text field keep their key", () => {
    sent.length = 0
    const name = document.getElementById("name")!
    for (const c of "ada") press(name, c)
    expect(keysOn()).toEqual(["a", "d", "a"])
  })

  test("a non-character key in a password field is still recorded", () => {
    sent.length = 0
    const pw = document.getElementById("pw")!
    press(pw, "Enter")
    press(pw, "Tab")
    expect(keysOn()).toEqual(["Enter", "Tab"])
  })

  test("a character made with Alt or AltGraph in a password field is not recorded", () => {
    sent.length = 0
    const pw = document.getElementById("pw")!
    press(pw, "å", { altKey: true })
    press(pw, "@", { ctrlKey: true, altKey: true })
    expect(keysOn()).toEqual([undefined, undefined])
  })

  test("every key says that it is decided here what of it is written", () => {
    sent.length = 0
    for (const id of ["name", "pw"]) for (const key of ["a", "Enter"]) press(document.getElementById(id)!, key)
    expect(sent.filter(m => m.obj.k === "key").map(m => (m.obj as { safe?: boolean }).safe)).toEqual([true, true, true, true])
  })

  test("a shortcut chord in a password field is still recorded", () => {
    sent.length = 0
    press(document.getElementById("pw")!, "a", { ctrlKey: true })
    expect(keysOn()).toEqual(["Control+a"])
  })
})
