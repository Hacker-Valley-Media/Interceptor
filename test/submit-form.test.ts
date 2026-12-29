// Submit_form submits the field's form like the browser's Enter.
import { beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { handleSubmitForm, handleInputText, handleValidateForm } from "../extension/src/content/actions/type"
import { getOrAssignRef, refRegistry } from "../extension/src/content/ref-registry"

beforeEach(() => { document.body.innerHTML = ""; refRegistry.clear() })

describe("submit_form", () => {
  test("clicks the default button, the way Enter does", async () => {
    document.body.innerHTML = `<form id="f" action="/search"><input id="q" name="q"><input id="go" type="submit" value="Apply"></form>`
    let clicks = 0
    document.getElementById("go")!.addEventListener("click", (e) => { clicks++; e.preventDefault() })
    const r = await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("q")!) })
    expect(r.success).toBe(true)
    expect(clicks).toBe(1)
    expect((r.data as { submitter: string }).submitter).toBe("Apply")
  })

  test("an image button and a button outside the form count, in tree order", async () => {
    document.body.innerHTML = `<form id="f"><input id="q"><input id="img" type="image" alt="Go"><button id="late" type="submit">Later</button></form>`
    let clicked = ""
    for (const id of ["img", "late"]) document.getElementById(id)!.addEventListener("click", (e) => { clicked ||= id; e.preventDefault() })
    await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("q")!) })
    expect(clicked).toBe("img")
    document.body.innerHTML = `<form id="g"><input id="r"></form><button id="out" type="submit" form="g">Out</button>`
    let outside = false
    document.getElementById("out")!.addEventListener("click", (e) => { outside = true; e.preventDefault() })
    await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("r")!) })
    expect(outside).toBe(true)
  })

  test("a disabled default button refuses, as Enter would do nothing", async () => {
    document.body.innerHTML = `<form><input id="q"><button type="submit" disabled>Pay</button></form>`
    const r = await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("q")!) })
    expect(r.success).toBe(false)
    expect(r.error).toContain("disabled")
  })

  test("novalidate and formnovalidate skip the validity check, as the browser does", async () => {
    document.body.innerHTML = `<form novalidate><input id="q" required><button id="b" type="submit">Go</button></form>`
    document.getElementById("b")!.addEventListener("click", (e) => e.preventDefault())
    expect((await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("q")!) })).success).toBe(true)
    document.body.innerHTML = `<form><input id="r" required><button id="c" type="submit" formnovalidate>Go</button></form>`
    document.getElementById("c")!.addEventListener("click", (e) => e.preventDefault())
    expect((await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("r")!) })).success).toBe(true)
  })

  test("refuses outside a form and on invalid forms", async () => {
    document.body.innerHTML = `<input id="loose"><form><input id="req" required></form>`
    const loose = await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("loose")!) })
    expect(loose.success).toBe(false)
    expect(loose.error).toContain("not inside a form")
    const invalid = await handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(document.getElementById("req")!) })
    expect(invalid.success).toBe(false)
    expect(invalid.error).toContain("did not pass its own validation")
  })

  test("an exact named submit preserves cancellation and refuses invalid or ambiguous targets", async () => {
    document.body.innerHTML = '<form><label>Order number<input required value="A-1001"></label></form>'
    const form = document.querySelector("form")!
    const input = form.querySelector("input")!
    const events: string[] = []
    const action = { type: "submit_form", semantic: { role: "textbox", name: "Order number" } }
    for (const element of [input, form.querySelector("label")!]) {
      Object.defineProperty(element, "offsetParent", { value: document.body })
      element.getBoundingClientRect = () => DOMRect.fromRect({ width: 100, height: 20 })
    }
    form.addEventListener("submit", e => { e.preventDefault(); events.push(input.value) })
    input.addEventListener("keydown", e => events.push(e.key))
    expect((await handleSubmitForm(action)).success).toBe(true)
    expect(events).toEqual(["A-1001"])
    input.value = ""
    expect((await handleSubmitForm(action)).error).toContain("validation")
    const other = form.cloneNode(true) as HTMLFormElement
    document.body.appendChild(other)
    for (const element of Array.from(other.querySelectorAll("label, input"))) {
      Object.defineProperty(element, "offsetParent", { value: document.body })
      element.getBoundingClientRect = () => DOMRect.fromRect({ width: 100, height: 20 })
    }
    expect(await handleSubmitForm(action)).toMatchObject({ delivered: false, error: expect.stringContaining("Multiple controls") })
    expect(events).toEqual(["A-1001"])
  })

  test.each([
    ["fallback", ["P-21"]],
    ["cancel keydown", []],
    ["cancel keypress", []],
    ["page and browser submit during dispatch", ["P-21"]],
    ["keyup submits", ["P-21"]],
    ["keydown queues a submit", ["P-21"]],
    ["keyup queues a submit", ["P-21"]],
    ["keydown chains a queued submit after browser default", ["P-21"]],
    ["multiple blocking fields", []],
    ["key handler makes input invalid", []],
  ] as const)("one recorded Enter with %s", async (mode, deliveries) => {
    document.body.innerHTML = '<form><input name="order" value="  P-21  " required></form>'
    const form = document.querySelector("form")!
    const input = form.querySelector("input")!
    const keys: string[] = []
    const values: string[] = []
    const submitTwice = mode === "page and browser submit during dispatch"
    const queuedAfterDefault = mode === "keydown chains a queued submit after browser default"
    if (mode === "multiple blocking fields") form.insertAdjacentHTML("beforeend", "<input name=extra>")
    form.addEventListener("submit", event => { event.preventDefault(); values.push(input.value) })
    input.addEventListener("keydown", event => {
      keys.push(event.type)
      if (mode === "cancel keydown") event.preventDefault()
      input.value = mode === "key handler makes input invalid" ? "" : input.value.trim()
      if (submitTwice) form.requestSubmit()
      if (mode === "keydown queues a submit") queueMicrotask(() => form.requestSubmit())
      if (queuedAfterDefault) void Promise.resolve().then(() => queueMicrotask(() => form.requestSubmit()))
    })
    input.addEventListener("keypress", event => {
      keys.push(event.type)
      if (mode === "cancel keypress") event.preventDefault()
      // Model the browser's implicit submit during keypress dispatch.
      if (submitTwice || queuedAfterDefault) form.requestSubmit()
    })
    input.addEventListener("keyup", event => {
      keys.push(event.type)
      if (mode === "keyup submits") form.requestSubmit()
      if (mode === "keyup queues a submit") void Promise.resolve().then(() => form.requestSubmit())
    })
    const action = { type: "submit_form", ref: getOrAssignRef(input), keys: "Enter" }
    expect((await handleSubmitForm(action)).success).toBe(!["key handler makes input invalid", "multiple blocking fields"].includes(mode))
    if (queuedAfterDefault) await Promise.resolve()
    expect(keys).toEqual(mode === "cancel keydown" ? ["keydown", "keyup"] : ["keydown", "keypress", "keyup"])
    expect(values).toEqual(Array.from(deliveries))
    input.value = "P-22"
    form.requestSubmit()
    form.requestSubmit()
    expect(values).toEqual([...deliveries, "P-22", "P-22"])
  })
})

describe("Enter in a form with a submit button", () => {
  /** The form's default button does what the browser's does; `seen` is what the page got. */
  function form(html: string) {
    document.body.innerHTML = `<form><input name="order" value="P-21">${html}</form>`
    const it = document.querySelector("form")!, input = it.querySelector("input")!, seen: string[] = []
    input.addEventListener("keydown", e => seen.push(e.key))
    it.addEventListener("submit", e => { e.preventDefault(); seen.push("SENT") })
    for (const b of Array.from(it.querySelectorAll("button"))) b.addEventListener("click", () => seen.push(b.textContent!))
    return { it, input, seen, run: () => handleSubmitForm({ type: "submit_form", ref: getOrAssignRef(input), keys: "Enter" }) }
  }

  test("the key goes to the page and the first submit button is pressed, once", async () => {
    for (const more of ["", '<input name="mail" type="email">']) {
      const { run, seen } = form(more + '<button type="button">Help</button><button>Send</button><button>Send later</button>')
      expect(await run()).toMatchObject({ success: true, data: { submitted: true, submitter: "Send" } })
      expect(seen).toEqual(["Enter", "Send", "SENT"])
    }
  })

  test("a page that sends on the key itself, or takes the key, is not sent again", async () => {
    for (const later of [(f: () => void) => f(), (f: () => void) => queueMicrotask(f)]) {
      const { run, seen, it, input } = form("<button>Send</button>")
      input.addEventListener("keydown", () => later(() => it.requestSubmit()))
      expect((await run()).success).toBe(true)
      expect(seen).toEqual(["Enter", "SENT"])
    }
    const took = form("<button>Send</button>")
    took.input.addEventListener("keydown", e => e.preventDefault())
    expect((await took.run()).success).toBe(true)
    expect(took.seen).toEqual(["Enter"])
  })

  test("a page that presses its button on the key and saves by itself saves once", async () => {
    for (const kind of ["keydown", "keypress", "keyup"]) {
      const { run, seen, it, input } = form("<button><b>Save</b></button><button type=button>Help</button>")
      const save = it.querySelector("button")!
      save.addEventListener("click", e => e.preventDefault())
      input.addEventListener(kind, () => save.click())
      expect(await run()).toEqual({ success: true })
      expect(seen, kind).toEqual(["Enter", "Save"])
      // The same with a button that does send: once, also when the click is queued.
      for (const later of [(f: () => void) => f(), (f: () => void) => queueMicrotask(f)]) {
        const sends = form("<button>Save</button>")
        sends.input.addEventListener(kind, () => later(() => sends.it.querySelector("button")!.click()))
        expect(await sends.run()).toEqual({ success: true })
        expect(sends.seen.filter(s => s !== "Enter"), kind).toEqual(["Save", "SENT"])
      }
      // Another button is not this one.
      const help = form("<button>Save</button><button type=button>Help</button>")
      help.input.addEventListener(kind, () => help.it.querySelectorAll("button")[1].click())
      expect((await help.run()).success).toBe(true)
      expect(help.seen.filter(s => s !== "Enter"), kind).toEqual(["Help", "Save", "SENT"])
    }
  })

  test("a disabled button, a field that is not filled in and a form that Enter does not send are said, not ok", async () => {
    for (const [html, why] of [["<button disabled>Send</button>", "disabled"], ["<input required><button>Send</button>", "validation"], ['<input name="second">', "does not send this form"]]) {
      const { run, seen } = form(html), r = await run()
      expect(r.success).toBe(false)
      expect(r.error).toContain(why)
      expect(seen).toEqual(["Enter"])
    }
  })
})

describe("validate_form", () => {
  /** What reached the page, in order. */
  function form(html: string, novalidate = "") {
    document.body.innerHTML = `<form ${novalidate}>${html}</form>`
    const it = document.querySelector("form")!, seen: string[] = []
    for (const field of Array.from(it.querySelectorAll("input"))) field.addEventListener("invalid", () => seen.push(`invalid ${field.name}`))
    it.addEventListener("submit", e => { e.preventDefault(); seen.push("SENT") })
    const first = it.querySelector("input")!
    first.addEventListener("keydown", e => seen.push(e.key))
    return { it, first, seen, run: () => handleValidateForm({ type: "validate_form", ref: getOrAssignRef(first), keys: "Enter" }) }
  }

  test("the page gets the key and its invalid events once, and hears which fields were refused", async () => {
    const { run, seen } = form('<input name="name" aria-label="Your name" required><input name="mail" type="email" value="nope"><input name="fine" value="x"><button>Send</button>')
    const r = await run()
    expect(r).toMatchObject({ success: true, data: { pressed: true, refused: [{ name: "Your name" }, { name: "mail" }] } })
    expect(seen).toEqual(["Enter", "invalid name", "invalid mail"])
  })

  test("with more than ten refused fields the rest are counted", async () => {
    const { run, seen } = form(Array.from({ length: 12 }, (_, i) => `<input name="row${i}" required>`).join(""))
    const { data } = await run() as { data: { refused: unknown[]; more?: number } }
    expect([data.refused.length, data.more, seen.length]).toEqual([10, 2, 13])
  })

  test("a form that is filled in by now, or checks nothing, is not even given the key", async () => {
    for (const [html, novalidate] of [['<input name="name" required value="Ann"><button>Send</button>', ""], ['<input name="name" required>', "novalidate"], ['<input name="name" required><button formnovalidate>Send</button>', ""]]) {
      const { run, seen, first } = form(html, novalidate)
      first.addEventListener("keydown", () => first.form!.requestSubmit())
      expect(await run()).toEqual({ success: true, data: { pressed: false, refused: [] } })
      expect(seen).toEqual([])
    }
  })

  test("a page that fills the field on the key and sends by itself does not get through", async () => {
    for (const later of [(f: () => void) => f(), (f: () => void) => queueMicrotask(f)]) {
      const { run, seen, first, it } = form('<input name="name" required>')
      first.addEventListener("keydown", () => { first.value = "Ann"; later(() => it.requestSubmit()) })
      expect(await run()).toMatchObject({ success: true, data: { pressed: true, refused: [] } })
      expect(seen).toEqual(["Enter"])
      // Afterwards the form is the person's again.
      it.requestSubmit()
      expect(seen).toEqual(["Enter", "SENT"])
    }
  })

  test("a page that takes the key itself is not checked, and a check by the browser itself is not repeated", async () => {
    const took = form('<input name="name" required>')
    took.first.addEventListener("keydown", e => e.preventDefault())
    expect((await took.run()).data).toEqual({ pressed: true, refused: [] })
    expect(took.seen).toEqual(["Enter"])
    const browser = form('<input name="name" required>')
    browser.first.addEventListener("keypress", () => { browser.it.reportValidity() })
    expect((await browser.run()).data).toMatchObject({ refused: [{ name: "name" }] })
    expect(browser.seen).toEqual(["Enter", "invalid name"])
  })

  test("it refuses what Enter does not send", async () => {
    document.body.innerHTML = '<form><input type="checkbox" required><input disabled required><textarea required></textarea></form><input id="loose">'
    for (const el of Array.from(document.querySelectorAll("input, textarea"))) expect((await handleValidateForm({ type: "validate_form", ref: getOrAssignRef(el), keys: "Enter" })).success).toBe(false)
  })
})

describe("type --append on a contenteditable appends", () => {
  test("text goes at the end, not at the caret's start position", async () => {
    document.body.innerHTML = `<div id="ed" contenteditable="true">Editor Lab baseline text</div>`
    const el = document.getElementById("ed")!
    const ref = getOrAssignRef(el)
    // happy-dom has no editing commands: stand in for insertText, which
    // inserts at the live selection exactly as the browser does.
    const doc = document as unknown as { execCommand?: (cmd: string, ui: boolean, value?: string) => boolean }
    const saved = doc.execCommand
    doc.execCommand = (cmd, _ui, value) => {
      if (cmd !== "insertText") return false
      const range = window.getSelection()!.getRangeAt(0)
      range.insertNode(document.createTextNode(value ?? ""))
      return true
    }
    // Start with the caret at the beginning, where focus() leaves it.
    const start = document.createRange()
    start.setStart(el.firstChild!, 0)
    start.collapse(true)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(start)
    try {
      const r = await handleInputText({ type: "input_text", ref, text: " + x", clear: false })
      expect(r.success).toBe(true)
      expect(el.textContent).toBe("Editor Lab baseline text + x")
    } finally {
      doc.execCommand = saved
    }
  })
})
