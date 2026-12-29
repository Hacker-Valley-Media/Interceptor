import { afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
try { GlobalRegistrator.register() } catch {}
import { getOrAssignRef } from "../ref-registry"
import { isSensitive } from "../sensitive"
import { handleInputText, handleSelectOption } from "./type"

afterEach(() => { document.body.innerHTML = "" })
function fixture(extra = "") {
  document.body.innerHTML = `<select ${extra}><option value="ca">California</option><option value="ny" selected>New York</option><option value="">None</option><option value="no" disabled>Forbidden</option><optgroup disabled label="Off"><option value="off">Off</option></optgroup></select>`
  const el = document.querySelector("select")!
  // Happy DOM 20.9 lacks option.label, inherited :disabled, and live selectedOptions.
  // Supply those platform properties on this fixture only; the installed-browser
  // acceptance matrix also checks each behavior without these shims.
  Object.defineProperty(el, "selectedOptions", { get: () => Array.from(el.options).filter(o => o.selected) })
  const matches = el.matches.bind(el)
  el.matches = selector => selector === ":disabled" ? el.disabled || !!el.closest("fieldset[disabled]") : matches(selector)
  for (const option of Array.from(el.options)) {
    Object.defineProperty(option, "label", { get: () => option.getAttribute("label") || option.text })
    const optionMatches = option.matches.bind(option)
    option.matches = selector => selector === ":disabled" ? option.disabled || !!option.closest("optgroup[disabled]") : optionMatches(selector)
  }
  const ref = getOrAssignRef(el)
  const events: string[] = []
  for (const event of ["input", "change"]) el.addEventListener(event, () => events.push(event))
  return { el, ref, events }
}

test("exact values, unique labels, empty values, and native typing use verified selection", async () => {
  for (const [value, expected] of [["ca", "ca"], ["California", "ca"], ["", ""]]) {
    const { el, ref, events } = fixture()
    expect((await handleSelectOption({ type: "select_option", ref, value })).success).toBe(true)
    expect(el.value).toBe(expected)
    expect(events).toEqual(["input", "change"])
  }
  const { el, ref } = fixture()
  expect((await handleInputText({ type: "input_text", ref, text: "California" })).success).toBe(true)
  expect(el.value).toBe("ca")
})

test("unknown, wrong-case, disabled, and ambiguous choices preserve selection without events", async () => {
  for (const value of ["Nope", "CA", "no", "off"]) {
    const { el, ref, events } = fixture()
    expect((await handleSelectOption({ type: "select_option", ref, value })).success).toBe(false)
    expect(el.value).toBe("ny")
    expect(events).toEqual([])
  }
  const { el, ref, events } = fixture()
  const duplicate = document.createElement("option")
  duplicate.text = "California"
  duplicate.value = "duplicate"
  Object.defineProperty(duplicate, "label", { value: "California" })
  el.add(duplicate)
  expect((await handleSelectOption({ type: "select_option", ref, value: "California" })).success).toBe(false)
  expect(el.value).toBe("ny")
  expect(events).toEqual([])
  expect((await handleSelectOption({ type: "select_option", ref, value: "ca" })).success).toBe(true)
})

test("disabled controls, fieldsets, custom widgets, and missing arguments fail before mutation", async () => {
  for (const mode of ["disabled", "fieldset"]) {
    const { el, ref, events } = fixture(mode === "disabled" ? "disabled" : "")
    if (mode === "fieldset") { const parent = document.createElement("fieldset"); parent.disabled = true; document.body.append(parent); parent.append(el) }
    expect((await handleSelectOption({ type: "select_option", ref, value: "ca" })).success).toBe(false)
    expect(el.value).toBe("ny")
    expect(events).toEqual([])
  }
  const div = document.createElement("div"); div.role = "combobox"; document.body.append(div)
  expect((await handleSelectOption({ type: "select_option", ref: getOrAssignRef(div), value: "ca" })).success).toBe(false)
  expect(Object.hasOwn(div, "value")).toBe(false)
  const { ref, el } = fixture()
  expect((await handleSelectOption({ type: "select_option", ref })).success).toBe(false)
  expect(el.value).toBe("ny")
})

test("implicit values and multiple replacement work, identical choice emits no events", async () => {
  const { el, ref, events } = fixture("multiple")
  el.options[0].selected = true
  expect((await handleSelectOption({ type: "select_option", ref, value: "California" })).success).toBe(true)
  expect(Array.from(el.selectedOptions).map(o => o.value)).toEqual(["ca"])
  events.length = 0
  expect((await handleSelectOption({ type: "select_option", ref, value: "ca" })).success).toBe(true)
  expect(events).toEqual([])
  const implicit = document.createElement("option")
  implicit.text = "Green"
  Object.defineProperty(implicit, "label", { value: "Green" })
  el.add(implicit)
  expect((await handleSelectOption({ type: "select_option", ref, value: "Green" })).success).toBe(true)
  expect(el.value).toBe("Green")
})

test("several choices are set exactly, with one input and one change, and all are checked first", async () => {
  const choose = (ref: string, ...values: string[]) => handleSelectOption({ type: "select_options", ref, values })
  const { el, ref, events } = fixture("multiple"), now = () => Array.from(el.selectedOptions, o => o.value)
  // New York was chosen before. By value, by label, and one of them twice.
  expect(await choose(ref, "ca", "None", "ca")).toEqual({ success: true, data: { chosen: [{ value: "ca", label: "California" }, { value: "", label: "None" }], changed: true } })
  expect([now(), events]).toEqual([["ca", ""], ["input", "change"]])
  expect((await choose(ref, "", "ca")).data).toMatchObject({ changed: false })
  for (const [values, why] of [[["ny", "Nope"], '("Nope"); nothing was changed'], [["ny", "no"], "disabled"], [["ny", "off"], "disabled"], [[], "requires"]] as const) {
    const r = await choose(ref, ...values)
    expect(r.success).toBe(false)
    expect(r.error).toContain(why)
  }
  expect([now(), events]).toEqual([["ca", ""], ["input", "change"]])
  // One is chosen in the same way: the others go.
  expect((await choose(ref, "ny")).success).toBe(true)
  expect(now()).toEqual(["ny"])
})

test("a list that takes one choice refuses several, and a page that puts one back is noticed", async () => {
  const one = fixture()
  const r = await handleSelectOption({ type: "select_options", ref: one.ref, values: ["ca", ""] })
  expect(r).toMatchObject({ success: false, delivered: false })
  expect(r.error).toContain("takes one choice, and 2 were given")
  expect([one.el.value, one.events]).toEqual(["ny", []])
  const many = fixture("multiple")
  many.el.addEventListener("change", () => { many.el.options[0].selected = false })
  expect((await handleSelectOption({ type: "select_options", ref: many.ref, values: ["ca", ""] })).error).toContain("did not retain")
})

test("page rejection or replacement is not reported as success", async () => {
  const { el, ref } = fixture()
  el.addEventListener("change", () => { el.value = "ny" })
  expect((await handleSelectOption({ type: "select_option", ref, value: "ca" })).success).toBe(false)
  const next = fixture()
  next.el.addEventListener("change", () => next.el.remove())
  expect((await handleSelectOption({ type: "select_option", ref: next.ref, value: "ca" })).success).toBe(false)
})

test("a vault code spreads over one-digit boxes, stays masked, and ordinary typing does not spread", async () => {
  const boxes = Array.from({ length: 6 }, () => `<input maxlength="1">`).join("")
  document.body.innerHTML = `<form><input id="email"><input type="hidden">${boxes}</form><input maxlength="1">`
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('form input[maxlength="1"]'))
  const seen: string[] = []
  document.querySelector("form")!.addEventListener("input", (e) => { const t = e.target as HTMLInputElement; if (t.value) seen.push(t.value) })
  const type = (el: Element, text: string, sensitive?: boolean) => handleInputText({ type: "input_text", ref: getOrAssignRef(el), text, clear: true, ...(sensitive ? { sensitive } : {}) })

  expect(await type(inputs[0], "123456", true)).toMatchObject({ success: true, data: { boxes: 6 } })
  expect(inputs.map((i) => i.value)).toEqual(["1", "2", "3", "4", "5", "6"])
  expect(seen).toEqual(["1", "2", "3", "4", "5", "6"])
  expect(inputs.every(isSensitive)).toBe(true)

  for (const i of inputs) i.value = ""
  expect((await type(inputs[1], "123456", true)).success).toBe(false)
  expect(inputs.map((i) => i.value).join("")).toBe("")
  expect((await type(inputs[0], "12")).data).not.toHaveProperty("boxes")
})
