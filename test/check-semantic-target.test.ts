import { describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { parseActionsCommand } from "../cli/commands/actions"
import { handleCheck } from "../extension/src/content/actions/type"
import { handleFindAndCheck } from "../extension/src/content/find"
import { getOrAssignRef, refRegistry } from "../extension/src/content/ref-registry"
import { makeRoot } from "./helpers/layout"

// `check role:name` used to spread the semantic target into a plain `check` action,
// which the content script resolves by ref or index only, so it answered "stale element".

describe("check targets", () => {
  test("role:name becomes find_and_check", () => {
    expect(parseActionsCommand(["check", "checkbox:Normal checkbox"]))
      .toEqual({ type: "find_and_check", name: "Normal checkbox", role: "checkbox", checked: true })
    expect(parseActionsCommand(["check", "switch:Dark mode", "false"]))
      .toEqual({ type: "find_and_check", name: "Dark mode", role: "switch", checked: false })
  })

  test("ref and index still send check", () => {
    expect(parseActionsCommand(["check", "e1"])).toEqual({ type: "check", ref: "e1", checked: true })
    expect(parseActionsCommand(["check", "e1", "false"])).toEqual({ type: "check", ref: "e1", checked: false })
    expect(parseActionsCommand(["check", "4"])).toEqual({ type: "check", index: 4, checked: true })
  })
})

// check used to set a made-up .checked on any element and answer success, with nothing on the page changed.
describe("check on a control that is not a native checkbox or radio", () => {
  const cases = [
    ["checkbox", `<div role="checkbox" tabindex="0" aria-checked="false">Agree</div>`],
    ["switch", `<div role="switch" tabindex="0" aria-checked="false">Agree</div>`],
    ["radio", `<div role="radio" tabindex="0" aria-checked="false">Agree</div>`],
    ["button", `<button>Agree</button>`],
    ["textbox", `<input aria-label="Agree">`],
  ] as const
  test.each(cases)("%s is refused by ref and by name, marked undelivered, and told to click", async (role, html) => {
    refRegistry.clear()
    const root = makeRoot(html), el = root.firstElementChild!, before = root.innerHTML
    let events = 0
    for (const type of ["click", "change", "input"]) root.addEventListener(type, () => events++)
    const byRef = await handleCheck({ type: "check", ref: getOrAssignRef(el), checked: true })
    const byName = await handleFindAndCheck({ type: "find_and_check", role, name: "Agree", checked: true })
    for (const r of [byRef, byName]) {
      expect(r).toMatchObject({ success: false, delivered: false })
      expect(r.error).toContain("nothing was changed")
      expect(r.error).toContain("interceptor act")
    }
    expect(byName.data).toMatchObject({ matched: { ref: getOrAssignRef(el), name: "Agree" } })
    expect(root.innerHTML).toBe(before)
    expect(events).toBe(0)
  })
  test("native checkboxes and radio buttons are set as before, by ref and by name", async () => {
    for (const type of ["checkbox", "radio"]) {
      refRegistry.clear()
      const box = makeRoot(`<input type="${type}" aria-label="Agree">`).querySelector("input")!
      expect(await handleFindAndCheck({ type: "find_and_check", role: type, name: "Agree", checked: true })).toMatchObject({ success: true, data: { actionResult: { data: { checked: true } } } })
      expect(box.checked).toBe(true)
      expect(await handleCheck({ type: "check", ref: getOrAssignRef(box), checked: false })).toEqual({ success: true, data: { checked: false } })
      expect(box.checked).toBe(false)
    }
  })
})
