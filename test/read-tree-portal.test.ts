/// <reference lib="dom" />

import { describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { makeRoot } from "./helpers/layout"
import { buildA11yTree } from "../extension/src/content/a11y-tree"

try { GlobalRegistrator.register() } catch { /* already registered */ }

describe("buildA11yTree — portal / out-of-flow visibility", () => {
  test("descends into a zero-area FIXED portal wrapper and emits its menuitems", () => {
    // Mirrors a Radix DropdownMenu: the popper wrapper is position:fixed and,
    // for the first frame, reports a 0x0 box (data-zero-area). Its menu items
    // are fully real. The old walker bailed at the wrapper and dropped them.
    const root = makeRoot(`
      <div id="app"><button>App action</button></div>
      <div data-zero-area="true" style="position: fixed;">
        <div role="menu">
          <div role="menuitem">Impersonate</div>
          <div role="menuitem">Set plan</div>
          <div role="menuitem">Pending invitations</div>
        </div>
      </div>
    `)
    const out = buildA11yTree(root, 0, 15, "interactive")
    expect(out).toContain("Impersonate")
    expect(out).toContain("Set plan")
    expect(out).toContain("Pending invitations")
    // The invisible wrapper itself is not emitted (it is not interactive and
    // not visible), only its visible descendants.
    expect(out).toContain("App action")
  })

  test("does NOT descend into an in-flow (static) invisible wrapper — no bloat regression", () => {
    // A collapsed / empty in-flow container that reports zero area must still be
    // pruned, so we don't surface hidden in-flow content (accordions, etc.).
    const root = makeRoot(`
      <div id="app"><button>Visible button</button></div>
      <div data-zero-area="true">
        <button>Hidden in-flow button</button>
      </div>
    `)
    const out = buildA11yTree(root, 0, 15, "interactive")
    expect(out).toContain("Visible button")
    expect(out).not.toContain("Hidden in-flow button")
  })

  test("display:none stops the subtree even when out-of-flow", () => {
    const root = makeRoot(`
      <div id="app"><button>Shown</button></div>
      <div data-zero-area="true" style="position: fixed; display: none;">
        <div role="menuitem">Should not appear</div>
      </div>
    `)
    const out = buildA11yTree(root, 0, 15, "interactive")
    expect(out).toContain("Shown")
    expect(out).not.toContain("Should not appear")
  })
})

describe("buildA11yTree: visibility:hidden hides one element, not what is inside it", () => {
  test("a visible control in a hidden parent is listed; its hidden sibling and the parent itself are not", () => {
    const root = makeRoot(`
      <button>Top</button>
      <nav aria-label="Menu" style="visibility: hidden;">
        <h2>Hidden title</h2>
        <button>Hidden sibling</button>
        <div><button style="visibility: visible;">Pay now</button></div>
      </nav>
    `)
    for (const filter of ["interactive", "all"]) {
      const out = buildA11yTree(root, 0, 15, filter)
      expect(out.replace(/e\d+/g, "eN")).toBe(`[eN] button "Top"\n[eN] button "Pay now"`)
    }
  })

  test("display:none inside the hidden parent still stops the walk", () => {
    const root = makeRoot(`
      <div style="visibility: hidden;"><div style="display: none;"><button style="visibility: visible;">Not drawn</button></div></div>
    `)
    expect(buildA11yTree(root, 0, 15, "all")).toBe("")
  })

  test("a hidden shadow host prints nothing, unless something in it is visible", () => {
    const root = makeRoot(`<div id="quiet" style="visibility: hidden;"></div><div id="host" style="visibility: hidden;"></div>`)
    for (const [id, style] of [["quiet", ""], ["host", "visibility: visible;"]]) {
      const shadow = document.getElementById(id)!.attachShadow({ mode: "open" })
      shadow.innerHTML = `<button style="${style || "visibility: hidden;"}">In ${id}</button>`
      const button = shadow.firstElementChild!
      Object.defineProperty(button, "offsetParent", { value: document.body })
      button.getBoundingClientRect = () => new DOMRect(0, 0, 200, 46)
    }
    expect(buildA11yTree(root, 0, 15, "interactive").replace(/e\d+/g, "eN")).toBe(`  shadow-root\n    [eN] button "In host"`)
  })

  test("a hidden block is searched once, however many hidden wrappers are nested in it", () => {
    let inside = '<button style="visibility: visible;">Last</button>'
    for (let i = 0; i < 200; i++) inside = `<div>${"<i></i>".repeat(5)}${i === 100 ? '<button style="visibility: visible;">Middle</button>' : ""}${inside}</div>`
    const root = makeRoot(`<div style="visibility: hidden;">${inside}</div>`), nodes = root.querySelectorAll("*").length, real = globalThis.getComputedStyle
    let reads = 0
    globalThis.getComputedStyle = ((el: Element) => { reads++; return real(el) }) as typeof getComputedStyle
    try { expect(buildA11yTree(root, 0, 1000, "interactive").replace(/e\d+/g, "eN")).toBe('[eN] button "Middle"\n[eN] button "Last"') } finally { globalThis.getComputedStyle = real }
    expect(reads).toBeLessThan(nodes * 3)
  })
})
