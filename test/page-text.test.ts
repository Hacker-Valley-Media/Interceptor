// Text reads show code viewers: read-only text box values in, line-number gutters out.
import { beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { dropLineNumberGutters, readableText } from "../extension/src/content/data/page-text"
import { handleExtractText } from "../extension/src/content/data/extract"
import { findAccessibleElements, handleFindElement } from "../extension/src/content/find"
import { refRegistry } from "../extension/src/content/ref-registry"
import { buildA11yTree, getAccessibleName } from "../extension/src/content/a11y-tree"
import { safeValue } from "../extension/src/content/sensitive"
import { makeRoot } from "./helpers/layout"
const { handleConditionCheck } = await import("../extension/src/content/actions/wait")

beforeEach(() => {
  document.body.innerHTML = ""
  refRegistry.clear()
})

describe("line-number gutters", () => {
  test("a run of five or more counting lines is dropped, the code stays", () => {
    const text = "README.md\n1\n2\n3\n4\n5\n6\nconst a = 1\nconst b = 2"
    expect(dropLineNumberGutters(text)).toBe("README.md\nconst a = 1\nconst b = 2")
  })

  test("short runs and numbers that do not count upward stay", () => {
    expect(dropLineNumberGutters("1\n2\n3\nend")).toBe("1\n2\n3\nend")
    expect(dropLineNumberGutters("10\n20\n30\n40\n50\n60")).toBe("10\n20\n30\n40\n50\n60")
    expect(dropLineNumberGutters("2019\n2020\n2021\n2022")).toBe("2019\n2020\n2021\n2022")
  })

  test("an inline run needs ten numbers, so a sentence that counts stays", () => {
    expect(dropLineNumberGutters("steps 1 2 3 4 5 6 done")).toBe("steps 1 2 3 4 5 6 done")
    expect(dropLineNumberGutters("file 1 2 3 4 5 6 7 8 9 10 11 12 const a")).toBe("file const a")
  })

  test("text with no gutter comes back untouched", () => {
    const text = "Price: 42\n\nTotal 3 items"
    expect(dropLineNumberGutters(text)).toBe(text)
  })
})

describe("read-only text boxes", () => {
  test("a closed slot can hide a positive-area field with no public assignedSlot", async () => {
    const root = makeRoot('<div><textarea readonly></textarea></div>')
    const shadow = root.querySelector("div")!.attachShadow({mode: "closed"})
    shadow.innerHTML = '<section><slot></slot></section>'
    const box = root.querySelector("textarea")!
    box.value = "closed slot source"
    const wrapper = shadow.querySelector("section")!
    // Happy DOM only walks parentElement. Supply the browser's composed visibility result.
    box.checkVisibility = options => !options?.opacityProperty || wrapper.style.opacity !== "0"
    for (const visible of [false, true, false]) {
      wrapper.style.opacity = visible ? "1" : "0"
      expect(safeValue(box)).toBe(visible ? box.value : "")
      expect(readableText(root, true).includes(box.value)).toBe(visible)
      const found = await handleFindElement({type: "find_element", query: box.value})
      expect(found.data).toMatchObject({text: {total: visible ? 1 : 0}, elements: {total: visible ? 1 : 0}})
      expect(handleConditionCheck({type: "condition_check", kind: "text", text: box.value}).data).toMatchObject({met: visible})
    }
  })

  test("zero-area and unslotted read-only values stay out of text, search, fields and conditions", async () => {
    const root = makeRoot('<p>Public</p><textarea readonly data-zero-area aria-hidden="true"></textarea><div id="host"><textarea aria-readonly="true" data-zero-area></textarea></div><textarea readonly></textarea>')
    root.querySelector("#host")!.attachShadow({mode: "open"}).innerHTML = "<p>No slot</p>"
    const [zero, unslotted, visible] = root.querySelectorAll("textarea")
    zero.value = "zero area draft"
    unslotted.value = "unslotted draft"
    visible.value = "visible source"
    const read = String((await handleExtractText({type: "extract_text"})).data)
    for (const box of [zero, unslotted, visible]) {
      const shown = box === visible
      expect(read.includes(box.value)).toBe(shown)
      expect(safeValue(box)).toBe(shown ? box.value : "")
      const found = await handleFindElement({type: "find_element", mode: "text", query: box.value})
      expect(found.data).toMatchObject({text: {total: shown ? 1 : 0}})
      for (const kind of ["text", "gone"]) {
        expect(handleConditionCheck({type: "condition_check", kind, text: box.value}).data)
          .toMatchObject({met: kind === "text" ? shown : !shown})
      }
    }
    visible.getBoundingClientRect = () => new DOMRect(0, 0, 0, 20)
    expect(safeValue(visible)).toBe("")
  })

  test("a nonzero field assigned to an invisible slot stays out of the page", () => {
    const root = makeRoot('<div><textarea readonly></textarea></div>')
    const shadow = root.querySelector("div")!.attachShadow({mode: "open"})
    shadow.innerHTML = '<section style="opacity:0"><slot></slot></section>'
    const box = root.querySelector("textarea")!
    // Happy DOM does not implement slot assignment.
    Object.defineProperty(box, "assignedSlot", {value: shadow.querySelector("slot")})
    box.value = "slot source"
    expect(safeValue(box)).toBe("")
    shadow.querySelector("section")!.style.opacity = "1"
    expect(safeValue(box)).toBe("slot source")
  })

  test("numbers in a box called gutter stay unless code is right beside them", () => {
    const lines = [11, 12, 13, 14, 15].map(n => `<div>${n}</div>`).join("\n"), seats = `<div class="gutter">${lines}</div>`
    const reads = (html: string) => { document.body.innerHTML = ""; makeRoot(html); return readableText(document.body, true).includes("13") }
    for (const page of [
      `<h2>Free seats</h2>${seats}`,
      `<div>${seats}<p>Room list</p></div><pre>npm test</pre>`,
      `<div>${seats}<article><p>How to book</p><pre>book it</pre></article></div>`,
      `<div>${seats}<p>Type <code>book</code></p></div>`,
      `<div>${seats}<textarea>window seat</textarea></div>`,
      `<div>${seats}<span class="code">Zip code</span></div>`,
      `<div>${seats}<div><label>Notes</label><textarea readonly>terms</textarea></div></div>`,
    ]) expect([page, reads(page)]).toEqual([page, true])
    for (const viewer of [
      `<table><tr><td class="gutter">${lines}</td><td class="code"><div>let a</div></td></tr></table>`,
      `<table><tr><td class="gutter gl"><pre>${lines}</pre></td><td class="code"><pre>let a</pre></td></tr></table>`,
      `<pre>${seats}<code>let a</code></pre>`,
      `<div>${seats}<div class="code"><div>let a</div><div>let b</div></div></div>`,
      `<div><div>${seats}</div><div><pre><code>let a</code></pre></div></div>`,
      `<div><pre>let a</pre>${seats}</div>`,
      `<div>${seats}<textarea readonly>let a</textarea></div>`,
      `<div>${seats}<textarea>let a\nlet b</textarea></div>`,
      `<div><div class="line-numbers">${lines}</div><p>a viewer's own name needs no code beside it</p></div>`,
    ]) expect([viewer, reads(viewer)]).toEqual([viewer, false])
  })

  test("a hidden gutter cannot erase the only visible copy of a rating or years", async () => {
    for (const [cls, numbers] of [["line-numbers", "1 2 3 4 5 6 7 8 9 10"], ["gutter", "2021\n2022\n2023\n2024\n2025"]]) {
      const root = makeRoot(`<main><pre>${numbers}</pre><div class="${cls}" style="display:none">${numbers}</div></main>`)
      const hidden = root.querySelector("div")!
      // Browsers omit hidden descendants from body.innerText but return their text when read directly.
      Object.defineProperty(root, "innerText", {configurable: true, get: () => numbers})
      Object.defineProperty(hidden, "innerText", {get: () => numbers})
      try {
        expect(readableText(root, true)).toBe(numbers)
        const found = await handleFindElement({type: "find_element", mode: "text", query: numbers})
        expect(found.data).toMatchObject({text: {total: 1}})
        expect(handleConditionCheck({type: "condition_check", kind: "text", text: numbers}).data).toMatchObject({met: true})
      } finally {
        Reflect.deleteProperty(root, "innerText")
      }
    }
  })

  test("collapsed boxes with a layout rectangle stay out of trees, element search and value reads", () => {
    makeRoot('<details><summary>Files</summary><textarea aria-readonly="true"></textarea></details>')
    const details = document.querySelector("details")!
    const box = document.querySelector("textarea")!
    box.value = "concealed note"
    box.textContent = "html initial private"
    for (const open of [false, true, false]) {
      details.open = open
      expect(getAccessibleName(details)).toBe("Files")
      for (const format of ["compact", "verbose"] as const) {
        const tree = buildA11yTree(document.body, 0, 15, "interactive", false, format)
        expect(tree.includes("concealed note")).toBe(open)
        if (!open) expect(tree).not.toContain("html initial private")
      }
      if (!open) expect(findAccessibleElements("html initial private", "").matches).toHaveLength(0)
      expect(findAccessibleElements("concealed note", "").matches.length).toBe(open ? 1 : 0)
      expect(safeValue(box)).toBe(open ? "concealed note" : "")
    }
  })

  test("condition checks see read-only values only while visible and never examine editable drafts", () => {
    makeRoot("<details><summary>Files</summary><textarea readonly></textarea></details><textarea></textarea>")
    const boxes = document.querySelectorAll("textarea")
    boxes[0].value = "Visible when open"
    boxes[1].value = "unfinished draft"
    const check = (text: string, kind = "text") => (handleConditionCheck({ type: "condition_check", kind, text }).data as { met: boolean }).met
    expect(check("visible when open")).toBe(false)
    document.querySelector("details")!.open = true
    expect(check("visible when open")).toBe(true)
    expect(check("visible when open", "gone")).toBe(false)
    expect(check("unfinished draft")).toBe(false)
  })

  test("only the first summary is visible inside closed details", () => {
    makeRoot("<details><summary><textarea readonly></textarea></summary><textarea readonly></textarea></details>")
    const boxes = document.querySelectorAll("textarea")
    boxes[0].value = "visible summary"
    boxes[1].value = "collapsed draft"
    expect(readableText(document.body, true)).toContain("visible summary")
    expect(readableText(document.body, true)).not.toContain("collapsed draft")
    document.querySelector("details")!.open = true
    expect(readableText(document.body, true)).toContain("collapsed draft")
  })

  test("reads and find preserve real numeric lists even next to a code viewer", async () => {
    makeRoot("<h2>Fiscal years</h2>" + [2021, 2022, 2023, 2024, 2025].map(y => `<div>${y}</div>`).join("\n") +
      '<p>Rating 1 2 3 4 5 6 7 8 9 10</p><div class="gutter">11 12 13 14 15 16 17 18 19 20</div><textarea readonly></textarea>')
    document.querySelector("textarea")!.value = "let value = 1"
    const text = String((await handleExtractText({ type: "extract_text" })).data)
    expect(text).toContain("2023")
    expect(text).toContain("Rating 1 2 3 4 5 6 7 8 9 10")
    expect(text).not.toContain("11 12 13 14 15")
    const found = await handleFindElement({ type: "find_element", query: "2023", mode: "text" })
    expect((found.data as { text: { total: number } }).text.total).toBe(1)
  })

  test("a read-only value cannot leak from a hidden ancestor", () => {
    for (const attr of ['style="display:none"', 'style="visibility:hidden"', 'hidden style="display:none"', 'style="content-visibility:hidden"']) {
      makeRoot(`<p>visible</p><aside ${attr}><textarea readonly></textarea></aside>`)
      document.querySelector("textarea")!.value = "hidden draft"
      expect(readableText(document.body, true)).not.toContain("hidden draft")
    }
  })

  test("a read-only text box's value is part of the page text, with its name", () => {
    makeRoot(`<main><h1>demo.ts</h1><p>2 lines</p><textarea readonly aria-label="file content"></textarea></main>`)
    document.querySelector("textarea")!.value = "export const a = 1\nexport const b = 2"
    const text = readableText(document.body, true)
    expect(text).toContain("demo.ts")
    expect(text).toContain(`[read-only text box "file content"]\nexport const a = 1\nexport const b = 2`)
  })

  test("aria-readonly counts as read-only (GitHub's file view leaves the readonly attribute off)", () => {
    makeRoot(`<p>2420 lines</p><textarea aria-readonly="true" aria-label="file content"></textarea>`)
    document.querySelector("textarea")!.value = "# SPDX-License-Identifier: GPL-2.0"
    expect(readableText(document.body, true)).toContain(`[read-only text box "file content"]\n# SPDX-License-Identifier: GPL-2.0`)
  })

  test("an editable text box, a hidden one and a credential one stay out", () => {
    makeRoot(`<p>form</p>
      <textarea id="draft"></textarea>
      <textarea id="hidden" readonly style="display:none"></textarea>
      <textarea id="otp" readonly autocomplete="one-time-code"></textarea>`)
    for (const id of ["draft", "hidden", "otp"]) (document.getElementById(id) as HTMLTextAreaElement).value = `secret-${id}`
    const text = readableText(document.body, true)
    expect(text).not.toContain("secret-draft")
    expect(text).not.toContain("secret-hidden")
    expect(text).not.toContain("secret-otp")
  })

  test("a value the page already renders is not printed twice", () => {
    // One line: the test DOM drops the newline inside <pre>, a browser keeps it.
    makeRoot(`<pre>const answer = 42</pre><textarea readonly></textarea>`)
    document.querySelector("textarea")!.value = "const  answer = 42\n"
    const text = readableText(document.body, true)
    expect(text.match(/answer/g)!.length).toBe(1)
    expect(text).not.toContain("[read-only text box")
  })

  test("a value that is only a piece of a longer word or number is still printed", () => {
    for (const [page, value] of [["Order 1482199", "4821"], ["Subscribe", "sub"], ["my_token_1", "token"], ["10.5 percent", ".5"], ["prénom", "nom"],
      // Neighbors that take two UTF-16 units, on either side, and letters written with a separate accent or vowel sign.
      ["𝟙4821", "4821"], ["4821𝟙", "4821"], ["𠮷田", "田"], ["田𠮷", "田"], ["吉田", "田"], ["cafe\u0301", "cafe"], ["e\u0301cole", "cole"], ["हिन्दी", "हिन"]]) {
      makeRoot(`<p>${page}</p><textarea readonly aria-label="code"></textarea>`)
      document.querySelector("textarea")!.value = value
      expect(readableText(document.body, true)).toContain(`[read-only text box "code"]\n${value}`)
    }
  })

  test("a value the page also shows as words of its own is not repeated, even after a glued match", () => {
    for (const page of ["Order 1482199, code 4821.", "4821", "(4821)", "code:4821", "𝟙4821 (4821)", "😀4821😀"]) {
      makeRoot(`<p>${page}</p><textarea readonly></textarea>`)
      document.querySelector("textarea")!.value = "4821"
      expect(readableText(document.body, true)).not.toContain("[read-only text box")
    }
  })

  test("a box that is visible inside a hidden parent is read; a hidden one beside it is not", () => {
    makeRoot(`<p>Keys</p><div style="visibility:hidden"><textarea id="shown" readonly style="visibility:visible"></textarea><textarea id="not" readonly></textarea></div>`)
    // This DOM's checkVisibility gives up at a hidden parent. A browser's does not.
    Object.defineProperty(document.getElementById("shown")!, "checkVisibility", { value: undefined })
    ;(document.getElementById("shown") as HTMLTextAreaElement).value = "drawn on screen"
    ;(document.getElementById("not") as HTMLTextAreaElement).value = "never drawn"
    const text = readableText(document.body, true)
    expect(text).toContain("drawn on screen")
    expect(text).not.toContain("never drawn")
  })

  test("extract_text and find both see the file, and the gutter is gone", async () => {
    const gutter = Array.from({ length: 40 }, (_, i) => `<div class="ln">${i + 1}</div>`).join("\n")
    makeRoot(`<header>repo / src / demo.ts</header>\n<div class="gutter">\n${gutter}\n</div>\n<textarea readonly aria-label="file content"></textarea>`)
    document.querySelector("textarea")!.value = "function findMe() {\n  return 42\n}"
    const read = await handleExtractText({ type: "extract_text" })
    const text = String(read.data)
    expect(text).toContain("function findMe()")
    expect(text).not.toMatch(/\b17\s+18\s+19\b/)
    const found = await handleFindElement({ type: "find_element", query: "findMe", mode: "text" })
    expect((found.data as { text: { total: number } }).text.total).toBe(1)
  })

  test("reading the text box by ref returns its value once", async () => {
    makeRoot(`<textarea readonly></textarea>`)
    const box = document.querySelector("textarea")!
    box.value = "only once"
    expect(readableText(box).match(/only once/g)!.length).toBe(1)
  })
})

// Only a document that cannot run page script is exempt from the hidden-tab wait.
describe("what a read of a hidden tab carries back", () => {
  const { hiddenRead } = require("../extension/src/content/data/extract") as typeof import("../extension/src/content/data/extract")
  const doc = (hidden: boolean, readyState: DocumentReadyState, contentType: string) => ({ hidden, readyState, contentType }) as unknown as Document

  test("a JSON or plain-text reply is marked as a plain document and keeps the hidden mark", () => {
    for (const type of ["application/json", "application/problem+json", "text/plain", "text/csv", "Application/JSON"]) {
      expect(hiddenRead(doc(true, "complete", type))).toEqual({ hidden: true, plainDocument: true })
    }
    expect(hiddenRead(doc(true, "interactive", "application/json"))).toEqual({ hidden: true, plainDocument: true })
  })

  test("an HTML page is never marked, however bare: an onload attribute or a script that removed itself can still fill it in", () => {
    for (const type of ["text/html", "application/xhtml+xml", "image/svg+xml", "application/xml", "text/xml", ""]) {
      expect(hiddenRead(doc(true, "complete", type))).toEqual({ hidden: true })
    }
  })

  test("a reply that is still arriving, and a visible page, are not marked", () => {
    expect(hiddenRead(doc(true, "loading", "application/json"))).toEqual({ hidden: true })
    expect(hiddenRead(doc(false, "complete", "application/json"))).toEqual({})
    expect(hiddenRead(doc(false, "complete", "text/html"))).toEqual({})
  })

  test("a text read of a bare HTML page with no script element carries the hidden mark only", async () => {
    const hide = (value: boolean) => Object.defineProperty(document, "hidden", { configurable: true, get: () => value })
    try {
      hide(true)
      document.body.innerHTML = "<input><p></p>"
      for (const old of Array.from(document.querySelectorAll("script"))) old.remove()
      const bare = await handleExtractText({ type: "extract_text" }) as { hidden?: boolean; plainDocument?: boolean }
      expect(bare.hidden).toBe(true)
      expect(bare.plainDocument).toBeUndefined()
    } finally {
      hide(false)
    }
  })
})
