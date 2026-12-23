/// <reference lib="dom" />
// A page picture is drawn from a copy of the page. What was typed, ticked or chosen is not markup, so the copy
// needs it written in; a password never gets there.
import { expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* already registered by an earlier test file */ }

import { buildStyledClone, pageBackdrop } from "../extension/src/content/dom-screenshot"

const drawn = (html: string, act: (find: <T extends Element>(css: string) => T) => void): HTMLElement => {
  document.body.innerHTML = `<main>${html}</main>`
  const main = document.body.querySelector("main")!
  act(<T extends Element>(css: string) => main.querySelector(css) as unknown as T)
  return buildStyledClone(main, { imgJobs: [], bgJobs: [], urls: new Set() }) as HTMLElement
}

test("typed text, ticks, radio choices, selected options and text areas are in the picture's source", () => {
  const c = drawn(`<input id="a"><input id="old" value="before"><input id="c" type="checkbox"><input id="off" type="checkbox" checked><input id="r1" type="radio" name="r"><input id="r2" type="radio" name="r" checked>
    <select id="s"><option selected>Travel</option><option>Meals</option></select><textarea id="t">first</textarea><input id="empty">`, find => {
    find<HTMLInputElement>("#a").value = "18.40"
    find<HTMLInputElement>("#old").value = ""
    find<HTMLInputElement>("#c").checked = true
    find<HTMLInputElement>("#off").checked = false
    find<HTMLInputElement>("#r1").checked = true
    find<HTMLSelectElement>("#s").selectedIndex = 1
    find<HTMLTextAreaElement>("#t").value = "note <b>here</b>"
  })
  const has = (css: string, name: string): string | null => c.querySelector(css)!.getAttribute(name)
  expect([has("#a", "value"), has("#old", "value"), has("#empty", "value")]).toEqual(["18.40", "", null])
  expect([has("#c", "checked"), has("#off", "checked"), has("#r1", "checked"), has("#r2", "checked")]).toEqual(["", null, "", null])
  expect(Array.from(c.querySelectorAll("option")).map(o => o.hasAttribute("selected"))).toEqual([false, true])
  expect(c.querySelector("#t")!.textContent).toBe("note <b>here</b>")
  // The page itself is not touched.
  expect(document.querySelector("#a")!.hasAttribute("value")).toBe(false)
})

test("a credential field is dots, and its value is nowhere in the source, typed or in the markup", () => {
  const c = drawn(`<input id="p" type="password" value="CANARY-markup"><input id="shown" type="text" autocomplete="current-password"><input id="none" type="password">`, find => {
    find<HTMLInputElement>("#p").value = "CANARY-typed"
    find<HTMLInputElement>("#shown").value = "CANARY-shown"
  })
  expect(c.outerHTML).not.toContain("CANARY")
  expect(c.querySelector("#p")!.getAttribute("value")).toBe("••••••••")
  expect(c.querySelector("#shown")!.getAttribute("value")).toBe("••••••••")
  expect(c.querySelector("#none")!.hasAttribute("value")).toBe(false)
})

test("behind a page with no background of its own is white, or dark where the page asks for dark", () => {
  const root = document.documentElement
  root.style.colorScheme = ""
  expect(pageBackdrop()).toBe("#ffffff")
  root.style.colorScheme = "dark"
  expect(pageBackdrop()).toBe("#121212")
  root.style.colorScheme = ""
})
