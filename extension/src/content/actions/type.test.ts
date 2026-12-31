import { afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
try { GlobalRegistrator.register() } catch {}
import { getOrAssignRef } from "../ref-registry"
import { isSensitive } from "../sensitive"
import { handleFocus } from "./focus"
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

test("a button takes no secret, and says that it got none", async () => {
  document.body.innerHTML = "<button>Sign in</button>"
  expect(await vault(document.querySelector("button")!, "invented")).toMatchObject({ success: false, delivered: false })
})

test("a list takes no secret, and says that it got none", async () => {
  const { el, ref } = fixture()
  expect(await handleInputText({ type: "input_text", ref, text: "ca", sensitive: true })).toEqual({ success: false, delivered: false, error: "credential delivery requires a text field" })
  expect(el.value).toBe("ny")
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

// Happy DOM lays nothing out, so each input gets the place it would have: a line of boxes, 48 px apart.
type Box = { w?: number; h?: number; x?: number; y?: number; style?: string; attrs?: string; label?: string }
function boxes(all: Box[], wrap = (inner: string) => `<form>${inner}</form>`) {
  document.body.innerHTML = wrap(all.map((b, i) => `<input aria-label="${b.label ?? `Digit ${i + 1}`}" style="${b.style ?? ""}" ${b.attrs ?? ""}>`).join(""))
  const els = Array.from(document.querySelectorAll("input"))
  els.forEach((el, i) => place(el, all[i], i))
  const events: string[] = []
  document.addEventListener("input", note, true)
  function note(e: Event) { events.push((e.target as HTMLInputElement).value) }
  return { els, events, values: () => Array.from(document.querySelectorAll("input"), (i) => i.value), end: () => document.removeEventListener("input", note, true) }
}
function place(el: HTMLElement, { w = 40, h = 48, x, y = 10 }: Box = {}, i = 0) {
  const left = x ?? 10 + i * 48
  el.getBoundingClientRect = () => (el.isConnected ? { left, top: y, right: left + w, bottom: y + h, width: w, height: h } : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect
  Object.defineProperty(el, "offsetParent", { configurable: true, get: () => document.body })
  Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => w })
  Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => h })
}
const vault = (el: Element, text: string) => handleInputText({ type: "input_text", ref: getOrAssignRef(el), text, clear: true, sensitive: true })
const six = (more: Box = {}) => Array.from({ length: 6 }, () => ({ ...more }))
const CODE = "482913", spread = [...CODE]

test("a code goes one digit to a box where the boxes set no limit, and no box is emptied that was empty", async () => {
  for (const [name, all] of Object.entries({
    "no maxlength": six(), "every box takes six": six({ attrs: "maxlength=6" }), "the first takes six": six().map((b, i) => ({ attrs: `maxlength=${i ? 1 : 6}` })),
    "wide with a pattern for one digit, one label for all": six({ w: 96, label: "Code" }).map((b, i) => ({ ...b, x: i * 104, attrs: `maxlength=6 pattern="[0-9]" name=digit${i + 1}` })),
    "wide with the same label and field names that count": six({ w: 96, label: "Code" }).map((b, i) => ({ ...b, x: i * 104, attrs: `name=digit${i + 1}` })), ...Object.fromEntries((["First,Second,Third,Fourth,Fifth,Sixth| digit", "First,Second,Third,Fourth,Fifth,Sixth| digit * (required)", "Erste,Zweite,Dritte,Vierte,Fünfte,Sechste| Ziffer", "Primer,Segundo,Tercer,Cuarto,Quinto,Sexto| dígito", "一,二,三,四,五,六|位", "Первая,Вторая,Третья,Четвёртая,Пятая,Шестая| цифра"].map((words) => {
      const [each, end] = words.split("|")
      return [`wide:${words}`, each.split(",").map((word, i) => ({ w: 120, x: i * 130, label: word + end }))]
    }))),
    "wide, numbered in Arabic": [..."١٢٣٤٥٦"].map((d, i) => ({ w: 90, h: 38, x: i * 100, label: `رقم ${d}` })),
    "wide boxes that count": six({ w: 120 }).map((b, i) => ({ ...b, x: i * 130 })), "wide boxes that count in their field names": six({ w: 120, label: "" }).map((b, i) => ({ ...b, x: i * 130, attrs: `name=otp-${i + 1}` })), "in two parts": six().map((b, i) => ({ x: i * 48 + (i > 2 ? 60 : 0) })),
  })) {
    const { els, events, values, end } = boxes(all)
    const r = await vault(els[0], CODE)
    end()
    expect(r, name).toEqual({ success: true, data: { typed: true, elementType: "input", method: "nativeSetter", boxes: 6 } })
    expect([values(), events], name).toEqual([spread, spread])
    expect(els.every(isSensitive), name).toBe(true)
  }
})

test("a tab that is not in front tells the boxes which of them has the focus", async () => {
  const { els, end } = boxes(six()), seen: string[] = [], focused = document.hasFocus
  document.addEventListener("focusin", (e) => { if (!e.isTrusted) seen.push((e.target as Element).getAttribute("aria-label")!) })
  document.hasFocus = () => false
  try { expect((await vault(els[0], CODE)).success).toBe(true) } finally { document.hasFocus = focused; end() }
  expect([...new Set(seen)]).toEqual(els.map((e) => e.getAttribute("aria-label")!))
})

test("a hidden box between the digits gets nothing, whichever way it is hidden", async () => {
  const hidden: Box[] = [{ style: "display:none" }, { style: "visibility:hidden" }, { style: "opacity:0" }, { x: -9999 }]
  for (const trap of hidden) for (const attrs of ["", "maxlength=1"]) {
    const all = six({ attrs })
    all.splice(3, 0, { ...trap, attrs })
    const { els, values, end } = boxes(all)
    expect((await vault(els[0], CODE)).success, JSON.stringify(trap)).toBe(true)
    end()
    expect(values()).toEqual([...CODE.slice(0, 3), "", ...CODE.slice(3)])
  }
})

test("a field that is no row takes the whole value, and what could be one or not takes nothing", async () => {
  const whole: Record<string, Box[]> = {
    ...Object.fromEntries((["CVC *,MM *,YY *", "CVC (required),MM (required),YY (required)", "Old PIN,New PIN,Confirm PIN", "PIN 1,PIN 2,PIN 3"].map((labels) => [labels, labels.split(",").map((label) => ({ label }))]))),
    "a PIN and its repeat, with a pattern for one digit": ["PIN", "Confirm PIN"].map((label, i) => ({ w: 160, x: i * 170, label, attrs: 'pattern="[0-9]"' })),
    "six columns with a star": ["PIN", "Name", "Phone", "City", "Street", "Note"].map((label, i) => ({ w: 150, x: i * 160, label: `${label} *` })),
    "names that end alike": ["Start", "End", "Tax", "Base", "First", "Last"].map((label, i) => ({ w: 96, x: i * 104, label: `${label} year` })),
    "a word with digit in it": ["Digital id", "Name", "Phone", "City", "Street", "Note"].map((label, i) => ({ w: 150, x: i * 160, label })),
    "a security code before MM and YY": [{ label: "CVC" }, { label: "MM" }, { label: "YY" }], "a coupon before five sizes": [{ label: "Coupon" }, ...["S", "M", "L", "XL", "XXL"].map((size) => ({ label: `Size ${size}` }))].slice(0, 5),
    "one field": [{ w: 240 }], "one narrow field": [{}], "beside another one": [{ w: 240, label: "Code" }, { w: 240, x: 300, label: "City" }], "two without a label": [{ w: 160, label: "", attrs: "name=code" }, { w: 160, x: 200, label: "", attrs: "name=voucher" }],
    "two PINs": [1, 2].map((d, i) => ({ w: 120, x: i * 130, label: `PIN ${d}` })), "a filter bar": ["Code 1", "Email", "Company", "Team", "Role", "Note"].map((label, i) => ({ w: 150, x: i * 160, label, attrs: `id=input-${i}` })),
    "under each other": six().map((b, i) => ({ y: i * 60, x: 10 })),
  }
  for (const [name, all] of Object.entries(whole)) {
    const { els, values, end } = boxes(all)
    expect((await vault(els[0], CODE)).success, name).toBe(true)
    end()
    expect(values(), name).toEqual([CODE, ...all.slice(1).map(() => "")])
  }
  // A pattern for several characters: fields of their own, narrow or wide, whatever their names. One for any number says nothing.
  for (const w of [40, 96]) for (const [pattern, whole] of [["[0-9]{4}", true], ["\\d{4,6}", true], ["[0-9]*", false], ["[0-9]", false]] as const) {
    const years = boxes([0, 1, 2, 3].map((i) => ({ w, h: 40, x: i * 104, label: `Year ${i + 1}`, attrs: `pattern="${pattern}"` })))
    expect((await vault(years.els[0], "2026")).success).toBe(true)
    expect(years.values(), `${w} ${pattern}`).toEqual(whole ? ["2026", "", "", ""] : [..."2026"])
    years.end()
  }
  // Fields that say they want more than one digit, whatever their size and names: each of them takes all of it.
  for (const w of [40, 56, 96]) for (const attrs of ["minlength=4 maxlength=4", "type=number min=1900 max=2100", 'pattern="\\d\\d\\d\\d"', "maxlength=4 minlength=2"]) for (const at of [0, 1]) for (const label of ["Digit", "Card number part"]) {
    const parts = boxes([1, 2, 3, 4].map((d, i) => ({ w, h: 40, x: i * 104, label: `${label} ${d}`, attrs })))
    expect((await vault(parts.els[at], "2026")).success).toBe(true)
    expect(parts.values(), JSON.stringify([w, attrs, at, label])).toEqual([0, 1, 2, 3].map((i) => i === at ? "2026" : ""))
    parts.end()
  }
  // Also when only the fields after the first say so. What they hold stays.
  for (const [w, attrs] of [[96, "type=number min=1900"], [96, 'type=number pattern="[0-9]{4}"'], [48, "type=number minlength=4"]] as const) {
    const years = boxes([1, 2, 3, 4].map((d, i) => ({ w, h: 44, x: i * 104, label: `Year ${d}`, attrs: i ? `${attrs} value=199${d}` : "type=number" })))
    expect((await vault(years.els[0], "2026")).success).toBe(true)
    expect(years.values(), attrs).toEqual(["2026", "1992", "1993", "1994"])
    years.end()
  }
  // How long a value is, is no number of a box. Five wide fields are not a row for six digits. A card number at 60 x 44.
  for (const [labels, w, attrs, value] of [
    [["Start", "End", "Tax", "Base"].map((year) => `${year} year (4-digit)`), 96, "", "2026"], [Array(4).fill("PIN (4-digit)").map((name, i) => `${name}${" ".repeat(i % 2)}`).map((name, i) => `${["Old", "New", "Repeat", "Other"][i]} ${name}`), 96, "", "2026"],
    [[1, 2, 3, 4, 5].map((k) => `Backup code ${k}`), 150, "", CODE], [[1, 2, 3, 4].map((k) => `Card number part ${k}`), 60, "maxlength=4", "4829"],
  ] as const) {
    const own = boxes(labels.map((label, i) => ({ w, h: 44, x: i * (w + 8), label, attrs })))
    expect((await vault(own.els[0], value)).success).toBe(true)
    expect(own.values(), labels[0]).toEqual([value, ...labels.slice(1).map(() => "")])
    own.end()
  }
  // Narrow ones whose names differ: with room for all of it they are fields of their own, and without a limit a row.
  for (const [attrs, wanted] of [["maxlength=4", ["2026", "", "", ""]], ["", [..."2026"]], ['maxlength=4 pattern="[0-9]"', [..."2026"]]] as const) {
    const kinds = () => boxes(["Start", "End", "Tax", "Base"].map((label, i) => ({ w: 60, h: 44, x: i * 70, label: `${label} year`, attrs })))
    const years = kinds()
    expect((await vault(years.els[0], "2026")).success).toBe(true)
    expect(years.values(), attrs).toEqual([...wanted])
    years.end()
    // The same for --trusted, which types all of it into one field.
    const again = kinds()
    expect((await handleFocus({ type: "focus", ref: getOrAssignRef(again.els[0]), sensitive: true })).success, attrs).toBe(wanted[1] === "")
    again.end()
  }
  // Fields with room for the whole value: the parts of a card number, marked as such or only wide, and one of two PINs.
  for (const parts of [[0, 1, 2, 3].map((i) => ({ w: 60, x: i * 70, attrs: `maxlength=4 ${i ? "" : "autocomplete=cc-number"}` })), [0, 1, 2, 3].map((i) => ({ w: 80, x: i * 90, label: `Card number part ${i + 1}`, attrs: "maxlength=4" })), [0, 1].map((i) => ({ w: 120, x: i * 130, label: `PIN ${i + 1}`, attrs: "maxlength=4" }))] as Box[][]) {
    const card = boxes(parts)
    expect((await vault(card.els[0], "4829")).success).toBe(true)
    expect(card.values()).toEqual(["4829", ...parts.slice(1).map(() => "")])
    expect(await vault(card.els[1], CODE)).toMatchObject({ success: false, delivered: false })
    card.end()
  }
  for (const [name, all, at] of [["five boxes", six().slice(1), 0], ["seven boxes", [...six(), {}], 0], ["not the first", six(), 1], ["a birthday", [{ attrs: "maxlength=2" }, { attrs: "maxlength=2" }, { w: 70, attrs: "maxlength=4" }], 0], ["the second of narrow boxes", six({ label: "" }), 1], ["a phone number", [{ attrs: "maxlength=2" }, { w: 65, x: 60, attrs: "maxlength=3" }, { w: 90, x: 140, attrs: "maxlength=4" }], 0], ["the second of boxes that count in words", ["First", "Second", "Third", "Fourth", "Fifth", "Sixth"].map((word) => ({ label: `${word} digit` })), 1], ["six wide ones without a name", six({ w: 120, label: "" }).map((b, i) => ({ ...b, x: i * 130 })), 0], ["two lines", six().map((b, i) => ({ y: i > 2 ? 80 : 10 })), 0]] as [string, Box[], number][]) {
    const { els, events, end } = boxes(all), { success, delivered, error } = await vault(els[at], CODE)
    end()
    expect([success, delivered, events], name).toEqual([false, false, []])
    expect(error, name).toMatch(/^this (is box \d of \d that look alike|field takes 2 characters), .*; nothing was typed\./)
    expect(error, name).not.toContain(CODE)
  }
  // A password is not a code, whatever stands beside the field.
  const { els, values, end } = boxes(six())
  expect((await vault(els[0], "pass-9")).success).toBe(true)
  end()
  expect(values()).toEqual(["pass-9", "", "", "", "", ""])
})

test("boxes that belong to a form elsewhere on the page, and boxes that are locked until it is their turn, are found", async () => {
  const { els, values, end } = boxes(six({ attrs: "maxlength=1" }), (inner) => `<form id="f"><button>Go</button></form>${inner}`)
  for (const el of els) Object.defineProperty(el, "form", { get: () => document.getElementById("f") })
  els.slice(1).forEach((el) => { el.disabled = true })
  els.forEach((el, i) => el.addEventListener("input", () => { if (i < 5) setTimeout(() => { els[i + 1].disabled = false }, 5) }))
  expect((await vault(els[0], CODE)).success).toBe(true)
  end()
  expect(values()).toEqual(spread)
})

test("boxes for one character are filled when they are read-only until the focus, or transparent until it is their turn", async () => {
  const readOnly = boxes(six({ attrs: "maxlength=1 readonly" }))
  expect((await vault(readOnly.els[0], CODE)).success).toBe(true)
  expect(readOnly.values()).toEqual(spread)
  readOnly.end()
  const later = boxes(six().map((_, i) => ({ attrs: "maxlength=1", style: i ? "opacity:0" : "" })))
  later.els.forEach((el, i) => el.addEventListener("input", () => { if (later.els[i + 1]) later.els[i + 1].style.opacity = "1" }))
  expect((await vault(later.els[0], CODE)).success).toBe(true)
  expect(later.values()).toEqual(spread)
  later.end()
})

test("boxes for one character are found as they were: a locked one between them is left out, and one is waited for that is not displayed yet", async () => {
  const dash = boxes([...six().slice(0, 3), { attrs: "disabled value=-" }, ...six().slice(0, 3)].map((b) => ({ ...b, attrs: `maxlength=1 ${b.attrs ?? ""}` })))
  expect((await vault(dash.els[0], CODE)).success).toBe(true)
  expect(dash.values()).toEqual([...CODE.slice(0, 3), "-", ...CODE.slice(3)])
  dash.end()
  const show = (all: HTMLInputElement[], until = 6) => all.forEach((el, i) => el.addEventListener("input", () => { if (all[i + 1] && i + 1 < until) all[i + 1].style.display = "" }))
  const hidden = (i: number) => ({ attrs: "maxlength=1", style: i ? "display:none" : "" })
  for (const [until, wanted, said] of [[6, spread, undefined], [3, [...CODE.slice(0, 3), "", "", ""], "box 4 of 6 is locked; 3 of 6 characters were typed"]] as const) {
    const turn = boxes(six().map((_, i) => hidden(i)))
    show(turn.els, until)
    // As a browser has it: what is not displayed has no place.
    turn.els.forEach((el) => Object.defineProperty(el, "offsetParent", { configurable: true, get: () => el.style.display === "none" ? null : document.body }))
    const { success, error } = await vault(turn.els[0], CODE)
    turn.end()
    expect([success, turn.values()]).toEqual([!said, [...wanted]])
    if (said) expect(error).toContain(said)
  }
  // A trap between the boxes is not one that waits for its turn, and there are too few without it.
  const trap = boxes(six().map((_, i) => ({ attrs: "maxlength=1", style: i === 2 ? "display:none" : "" })))
  expect(await vault(trap.els[0], CODE)).toMatchObject({ success: false, delivered: false })
  expect(trap.values().join("")).toBe("")
  trap.end()
}, 15_000)

test("a page may take each digit out of its box: only a wrong character stops, and the end is judged once", async () => {
  type Does = (el: HTMLInputElement, i: number, all: HTMLInputElement[]) => void
  const text = (el: Element) => el.replaceWith(Object.assign(document.createElement("span"), { textContent: "*" }))
  const cases: [string, Does, boolean, RegExp | undefined][] = [
    ["shows it beside the box", (el) => { el.value = "" }, true, /read it to see/],
    ["makes text of the box", text, true, /read it to see/],
    ["shows it a moment later", (el) => { const { value } = el; el.value = ""; setTimeout(() => { el.value = value }, 60) }, true, undefined],
    ["keeps some of them", (el, i) => { if (i % 2) el.value = "" }, false, /\(3 of 6 are right\); 6 of 6 characters were typed/],
    ["changes the third", (el, i) => { if (i === 2) el.value = "7" }, false, /\(2 of 3 are right\); 3 of 6 characters were typed/],
    ["doubles the third", (el, i) => { if (i === 2) el.value += el.value }, false, /\(2 of 3 are right\); 3 of 6 characters were typed/],
    ["takes all of them at the end and draws other fields there", (_, i, all) => { if (i === 5) all[0].form!.replaceChildren(...all.map((_, k) => Object.assign(document.createElement("input"), { value: `filled ${k}` }))) }, true, /read it to see/],
  ]
  for (const [name, does, worked, said] of cases) {
    const { els, end } = boxes(six({ attrs: "maxlength=1" }))
    let got = ""
    els.forEach((el, i) => el.addEventListener("input", () => { got += el.value; does(el, i, els) }))
    const { success, warning, error } = await vault(els[0], CODE)
    end()
    expect(success, name).toBe(worked)
    if (worked) expect(got, name).toBe(CODE)
    if (said) expect(worked ? warning : error, name).toMatch(said)
    else expect(warning, name).toBeUndefined()
  }
}, 15_000)

test("boxes in a strip that is scrolled to the side are found, and one that is parked outside the page is not", async () => {
  const strip = boxes(six({ attrs: "maxlength=1" }).map((b, i) => ({ ...b, x: i * 48 - 78 })), (inner) => `<div id="strip"><form>${inner}</form></div>`)
  Object.defineProperty(document.getElementById("strip"), "scrollLeft", { value: 70 })
  expect((await vault(strip.els[0], CODE)).success).toBe(true)
  expect(strip.values()).toEqual(spread)
  strip.end()
})

test("a box that is drawn bigger while it has the focus is measured before", async () => {
  const { els, values, end } = boxes(six())
  const at = els[0].getBoundingClientRect(), bigger = () => document.activeElement === els[0]
  els[0].getBoundingClientRect = () => (bigger() ? { ...at, left: at.left - 4, top: at.top - 5, right: at.right + 4, bottom: at.bottom + 5, width: 48, height: 58 } : at) as DOMRect
  // A width that the page sets for the focus changes the layout too.
  Object.defineProperty(els[0], "offsetWidth", { get: () => bigger() ? 60 : 40 })
  expect((await vault(els[0], CODE)).success).toBe(true)
  end()
  expect(values()).toEqual(spread)
})

const LIKE = [1, 2, 3, 4, 5, 6].map((d) => `<input maxlength=1 aria-label="Digit ${d}">`).join("")
/** Two rows with the same names, a search field before them, and a page that does `draw` on every input. */
function twoRows(left: string, draw: (row: HTMLElement) => void) {
  const { end } = boxes(six({ attrs: "maxlength=1" }), (inner) => `<input id="search"><div id="page"><form id="row">${inner}</form></div><form id="more">${LIKE}</form>`)
  const held = (id: string) => [...document.querySelectorAll<HTMLInputElement>(`#${id} input`)].map((i) => i.value)
  const again = () => { for (const id of ["row", "more"]) document.querySelectorAll<HTMLInputElement>(`#${id} input`).forEach((i, k) => place(i, { x: k * 48, y: id === "more" ? 90 : 10 })) }
  again();
  [...left].forEach((value, k) => { document.querySelectorAll<HTMLInputElement>("#row input")[k].value = value })
  const onInput = () => { draw(document.querySelector("#row")!); document.querySelector("#search")?.remove(); again() }
  document.addEventListener("input", onInput)
  return { held, first: document.querySelector("#row input")!, end: () => { document.removeEventListener("input", onInput); end() } }
}
/** New inputs in place of the ones that are there, each with its value. */
const anew = (row: HTMLElement) => { const copy = row.cloneNode(true) as HTMLElement; copy.querySelectorAll("input").forEach((i, k) => { i.value = row.querySelectorAll("input")[k].value }); return copy }

test("a page that draws its boxes anew where they were gets all digits, and no other row gets one", async () => {
  // What an earlier try left: nothing, one character, or all of them.
  for (const left of ["", "7", "777777"]) {
    const { held, first, end } = twoRows(left, (row) => row.replaceChildren(...anew(row).childNodes))
    expect((await vault(first, CODE)).success, left).toBe(true)
    end()
    expect([held("row"), held("more").join("")], left).toEqual([spread, ""])
    // The new boxes are as secret as the old ones, the last one too.
    expect([...document.querySelectorAll("#row input")].map(isSensitive), left).toEqual(Array(6).fill(true))
  }
  // Each box in a component of its own.
  document.body.innerHTML = `<div id="row">${"<x-digit></x-digit>".repeat(6)}</div>`
  const row = document.querySelector("#row")!, state = Array(6).fill("")
  const draw = () => row.replaceChildren(...state.map((value, k) => {
    const host = document.createElement("x-digit"), i = document.createElement("input")
    host.attachShadow({ mode: "open" }).append(i)
    i.setAttribute("aria-label", `Digit ${k + 1}`)
    i.value = value
    place(i, {}, k)
    i.addEventListener("input", () => { state[k] = i.value; draw() })
    return host
  }))
  draw()
  expect((await vault(row.children[0].shadowRoot!.querySelector("input")!, CODE)).success).toBe(true)
  expect(state).toEqual(spread)
})

// A page may give them another label, another field name or no limit, at once or a moment later, as long as they can be known again.
for (const [what, change, before] of [
  ["label", (i, k) => i.setAttribute("aria-label", `Code digit ${k + 1}${i.value ? ", filled" : ""}`)], ["field name", (i, k) => { i.removeAttribute("aria-label"); i.name = `otp-${"abcdef"[k]}` }], ["limit", (i) => i.removeAttribute("maxlength")],
  ["label and no limit, under its field name", (i, k) => { i.removeAttribute("maxlength"); i.setAttribute("aria-label", `Code digit ${k + 1}`) }],
  ["field name and no limit, under a label that is only a number", (i, k) => { i.removeAttribute("maxlength"); i.name = `code-${"abcdef"[k]}` }, (i, k) => { i.setAttribute("aria-label", String(k + 1)); i.name = `otp-${k + 1}` }],
  ["label and no limit, under a field name that is only a number", (i, k) => { i.removeAttribute("maxlength"); i.setAttribute("aria-label", `Code ${"abcdef"[k]}`) }, (i, k) => { i.name = String(k + 1) }],
] as [string, (i: HTMLInputElement, k: number) => void, ((i: HTMLInputElement, k: number) => void)?][]) for (const later of [false, true]) test(`boxes that come back with another ${what}${later ? " a moment later" : ""} get all digits`, async () => {
  let drawn = 0
  const redraw = (row: HTMLElement) => { if (!row) return; drawn++; const copy = anew(row); copy.querySelectorAll("input").forEach(change); row.replaceChildren(...copy.childNodes); row.querySelectorAll("input").forEach((i, k) => place(i, {}, k)) }
  // As soon as the page gets a turn: before the next digit, and after the last one before the answer.
  const { held, first, end } = twoRows("", (row) => { if (later) { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { redraw(row); port1.close() }; port2.postMessage(null) } else redraw(row) })
  document.querySelectorAll<HTMLInputElement>("#row input").forEach(before ?? ((i) => { i.name = "code" }))
  expect(await vault(first, CODE)).toMatchObject({ success: true })
  end()
  expect(drawn).toBe(6)
  expect(held("row")).toEqual(spread)
  expect([...document.querySelectorAll("#row input")].map(isSensitive)).toEqual(Array(6).fill(true))
})

test("a page that draws its boxes anew when one gets the focus gets the digits in the new ones, or the answer says that it got none", async () => {
  const none = (): void => {}
  for (const [last, want, change] of [["", spread, none], ["<input>", [], none], ["", [], (i) => { i.disabled = true }], ["", [], (i) => { i.style.display = "none" }]] as [string, string[], (i: HTMLInputElement) => void][]) {
    const { held, first, end } = twoRows("", () => {}), row = document.querySelector<HTMLElement>("#row")!
    let events = 0
    row.addEventListener("input", () => { events++ })
    const onFocus = (e: Event) => { if (!row.contains(e.target as Node)) return; row.replaceChildren(...anew(row).childNodes); row.insertAdjacentHTML("beforeend", last); row.querySelectorAll("input").forEach((i, k) => place(i, {}, k)); change(row.querySelector("input")!) }
    document.addEventListener("focusin", onFocus)
    const answer = await vault(first, CODE)
    document.removeEventListener("focusin", onFocus)
    end()
    if (want.length) expect([answer.success, held("row")]).toEqual([true, want])
    else expect([answer, held("row").join(""), events]).toEqual([{ success: false, delivered: false, error: "the page drew its boxes anew or took them away; nothing was typed" }, "", 0])
  }
})

test("new inputs that are not known again are masked too when they show the code, with an invisible mark beside each digit", async () => {
  // As many as before, and one more that has all of it.
  for (const more of [[], [CODE]]) {
    const { first, end } = twoRows("", (row) => { const all = [...row.querySelectorAll("input")]; if (!all.every((i) => i.value)) return; row.replaceChildren(...[...all.map((i) => i.value + "\u200b"), ...more].map((value, k) => { const other = document.createElement("input"); other.setAttribute("aria-label", `Part ${"abcdefg"[k]}`); other.value = value; return other })) })
    await vault(first, CODE)
    end()
    expect([...document.querySelectorAll("#row input")].map(isSensitive)).toEqual(Array(6 + more.length).fill(true))
  }
})

test("what new inputs show of the code is masked, also when there is one more of them, which has all of it", async () => {
  const { first, end } = twoRows("", (row) => { if ([...row.querySelectorAll("input")].every((i) => i.value)) { row.replaceChildren(...anew(row).childNodes); row.insertAdjacentHTML("beforeend", '<input id="all"><input id="note">'); row.querySelector<HTMLInputElement>("#all")!.value = CODE; row.querySelector<HTMLInputElement>("#note")!.value = "hello" } })
  expect((await vault(first, CODE)).success).toBe(true)
  end()
  expect([...document.querySelectorAll("#row input")].map(isSensitive)).toEqual([...Array(7).fill(true), false])
})

for (const attrs of ['aria-label="Street"', 'aria-label="Digit 1" maxlength="1" type="tel"']) test(`other fields in the place of the boxes get no digit: ${attrs}`, async () => {
  const field = (attrs: string) => (row: HTMLElement) => { if ([...row.querySelectorAll("input")].filter((i) => i.value).length === 3) row.innerHTML = `<input ${attrs}>`.repeat(6) }
  const { held, first, end } = twoRows("", field(attrs))
  const { success, error } = await vault(first, CODE)
  end()
  expect([success, error, held("row").join("")]).toEqual([false, "the page drew its boxes anew or took them away; 3 of 6 characters were typed. Read the page and clear the boxes before another try", ""])
})

test("boxes that come back under another name get no more digits, and the one they show is masked", async () => {
  const { held, first, end } = twoRows("", (row) => { const copy = anew(row); copy.querySelectorAll("input").forEach((i) => { i.setAttribute("aria-label", "Filled in"); i.removeAttribute("maxlength") }); row.replaceChildren(...copy.childNodes) })
  expect((await vault(first, CODE)).success).toBe(false)
  end()
  expect(held("row").join("")).toBe(CODE[0])
  expect([...document.querySelectorAll("#row input")].map(isSensitive)[0]).toBe(true)
})

test("a code stays in one component: the boxes of the next one belong to something else", async () => {
  const part = (n: number) => { const host = document.createElement("x-code"); host.attachShadow({ mode: "open" }).append(...Array.from({ length: n }, () => { const i = document.createElement("input"); i.maxLength = 1; return i })); return host }
  const lay = (...hosts: HTMLElement[]) => { document.body.replaceChildren(...hosts); const all = hosts.flatMap((h) => [...h.shadowRoot!.querySelectorAll("input")]); all.forEach((i, k) => place(i, {}, k)); return all }
  const two = lay(part(4), part(4))
  expect(await vault(two[0], CODE)).toMatchObject({ success: false, delivered: false, error: "this box takes one character and is not the first of 6 boxes; nothing was typed" })
  expect(two.map((i) => i.value).join("")).toBe("")
  expect((await vault(two[4], "4829")).success).toBe(true)
  expect(two.map((i) => i.value)).toEqual(["", "", "", "", "4", "8", "2", "9"])
  const single = lay(...Array.from({ length: 6 }, () => part(1)))
  expect((await vault(single[0], CODE)).success).toBe(true)
  expect(single.map((i) => i.value)).toEqual(spread)
})

test("a page that replaces what is around its boxes, or adds a field there, is not searched: the answer says how far it came", async () => {
  const replaces = (row: HTMLElement) => row.replaceWith(anew(row)), adds = (row: HTMLElement) => row.replaceChildren(document.createElement("input"), ...anew(row).childNodes)
  for (const [draw, left, said] of [
    [replaces, "", "1 of 6 characters were typed. Read the page and clear the boxes before another try"],
    [replaces, "7", "old characters were cleared, and no character was typed. Read the page before another try"],
    [replaces, "777777", "old characters were cleared, and no character was typed. Read the page before another try"],
    [adds, "", "1 of 6 characters were typed. Read the page and clear the boxes before another try"],
  ] as const) {
    const { held, first, end } = twoRows(left, draw), walker = document.createTreeWalker
    let walks = 0
    document.createTreeWalker = ((...args: Parameters<typeof walker>) => { if (args[0] === document) walks++; return walker.apply(document, args) }) as typeof walker
    const { success, error, delivered } = await vault(first, CODE)
    document.createTreeWalker = walker
    end()
    // Clearing what an earlier try left is no delivery of the new code.
    expect(delivered).toBe(said.startsWith("old") ? false : undefined)
    expect([success, error, held("more").join("")]).toEqual([false, `the page drew its boxes anew or took them away; ${said}`, ""])
    // Only the look for the row at the start.
    expect(walks).toBe(1)
  }
})

test("the answer says how far it came when the page does not keep the digits, and never shows one", async () => {
  const cases: [string, (el: HTMLInputElement, i: number, all: HTMLInputElement[]) => void, RegExp][] = [
    ["empties each box", (el) => { el.value = "" }, /\(0 of 1 are right\); 1 of 6 characters were typed\./],
    ["doubles the digit", (el) => { el.value += el.value }, /\(0 of 1 are right\); 1 of 6/],
    ["moves the third digit", (el, i, all) => { if (i === 2) { all[3].value = el.value; el.value = "" } }, /\(2 of 3 are right\); 3 of 6/],
    ["removes the fourth box", (_, i, all) => { if (i === 2) all.slice(3).forEach((x) => x.remove()) }, /^the page drew its boxes anew or took them away; 3 of 6 characters were typed/],
  ]
  for (const [name, page, said] of cases) {
    const { els, end } = boxes(six())
    els.forEach((el, i) => el.addEventListener("input", () => page(el, i, els)))
    const { success, delivered, error } = await vault(els[0], CODE)
    end()
    expect([success, delivered], name).toEqual([false, undefined])
    expect(error, name).toMatch(said)
    expect(error, name).not.toContain("nothing was typed")
    expect(error, name).not.toMatch(/4\D*8\D*2/)
  }
  // Shown as another sign, in other digits, or beside an invisible mark, a character is still in its box.
  const shows = [() => "•", () => "■", () => "⬤", (v: string) => "\u200b" + v, (v: string) => String.fromCodePoint(0x6f0 + Number(v)), (v: string) => String.fromCodePoint(0xff10 + Number(v))]
  for (const page of shows.map((show) => (el: HTMLInputElement) => { el.value = show(el.value) })) {
    const { els, end } = boxes(six())
    els.forEach((el) => el.addEventListener("input", () => page(el)))
    expect((await vault(els[0], CODE)).success).toBe(true)
    end()
  }
}, 15_000)

test("a page that sends the code by itself is no failure, and what an earlier try left goes first", async () => {
  for (const take of [(all: HTMLInputElement[]) => all.forEach((i) => { i.value = "" }), (all: HTMLInputElement[]) => all.forEach((i) => i.remove())]) {
    const { els, end } = boxes(six())
    let sent = ""
    els.forEach((el) => el.addEventListener("input", () => { if (els.every((i) => i.value)) { sent = els.map((i) => i.value).join(""); take(els) } }))
    expect(await vault(els[0], CODE)).toMatchObject({ success: true, warning: expect.stringContaining("read it to see") })
    end()
    expect(sent).toBe(CODE)
  }
  const { els, values, end } = boxes(six({ attrs: "value=7" }))
  const sent: string[] = []
  els.forEach((el) => el.addEventListener("input", () => { if (els.every((i) => i.value)) sent.push(els.map((i) => i.value).join("")) }))
  expect((await vault(els[0], CODE)).success).toBe(true)
  end()
  expect([values(), sent]).toEqual([spread, [CODE]])
})

test("--trusted types a whole value at once, so it is refused at a row of boxes and nowhere else", async () => {
  const focus = (el: HTMLInputElement, field: object) => { el.focus(); return handleFocus({ type: "focus", ...field, sensitive: true }) }
  for (const all of [six(), six({ attrs: "maxlength=1" }), six({ attrs: "type=password" })]) for (const at of [0, 3]) {
    const { els, events, end } = boxes(all)
    for (const field of [{ ref: getOrAssignRef(els[at]) }, { focused: true }]) {
      const { success, error } = await focus(els[at], field)
      expect([success, error], JSON.stringify([all[0], at, field])).toEqual([false, expect.stringContaining("one of 6 boxes")])
      expect(error).toContain("Leave out --trusted")
    }
    end()
    // Refused before the field is marked: only a password field is one by itself.
    expect([els.some(isSensitive), events]).toEqual([els[0].type === "password", []])
  }
  // Only the first box has a label, as on many sites: typing without --trusted would fill the row.
  const first = boxes(six().map((_, i) => ({ label: i ? "" : "Enter the code" })))
  expect((await focus(first.els[0], { ref: getOrAssignRef(first.els[0]) })).error).toContain("one of 6 boxes")
  first.end()
  const broken = boxes(six().map((_, i) => ({ x: 10 + (i % 3) * 48, y: i > 2 ? 80 : 10 })))
  expect((await focus(broken.els[0], { ref: getOrAssignRef(broken.els[0]) })).error).toContain("one of 6 boxes")
  broken.end()
  // Names that differ, and room for less than the row has boxes: typing without --trusted fills it.
  const short = boxes(["One", "Two", "Three", "Four", "Five", "Six"].map((label) => ({ label, attrs: "maxlength=4" })))
  expect((await focus(short.els[0], { ref: getOrAssignRef(short.els[0]) })).error).toContain("one of 6 boxes")
  expect((await vault(short.els[0], CODE)).success).toBe(true)
  expect(short.values()).toEqual(spread)
  short.end()
  for (const all of [[{ label: "CVC *" }, { label: "MM *" }, { label: "YY *" }], [{ w: 240 }], [{}], [{ attrs: "maxlength=1" }], [{ w: 240, label: "User" }, { w: 240, x: 300, label: "Password" }]] as Box[][]) {
    const { els, end } = boxes(all)
    expect((await focus(els[0], { ref: getOrAssignRef(els[0]) })).success, JSON.stringify(all)).toBe(true)
    end()
  }
})
