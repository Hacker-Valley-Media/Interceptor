// Tree lines carry the ARIA states an agent would otherwise fetch with attr or eval.
import { expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { getRelevantAttrs } from "../extension/src/content/element-tree"
import { buildA11yTree } from "../extension/src/content/a11y-tree"
import { makeRoot } from "./helpers/layout"

const attrsOf = (html: string) => {
  document.body.innerHTML = html
  return getRelevantAttrs(document.body.firstElementChild!)
}

test("a custom checkbox, switch and tri-state box show checked", () => {
  expect(attrsOf(`<div role="checkbox" aria-checked="true">Remember</div>`)).toContain("checked=true")
  expect(attrsOf(`<div role="switch" aria-checked="false">Dark mode</div>`)).toContain("checked=false")
  expect(attrsOf(`<div role="checkbox" aria-checked="mixed">All</div>`)).toContain("checked=mixed")
})

test("a native checkbox keeps its one bare checked", () => {
  const attrs = attrsOf(`<input type="checkbox" checked aria-checked="true">`)
  expect(attrs.match(/checked/g)!.length).toBe(1)
})

test("the current nav item and a slider's value show", () => {
  expect(attrsOf(`<a href="/docs" aria-current="page">Docs</a>`)).toContain("current=page")
  expect(attrsOf(`<a href="/docs" aria-current="false">Docs</a>`)).not.toContain("current=")
  expect(attrsOf(`<div role="slider" aria-valuenow="40" aria-valuemin="0" aria-valuemax="100"></div>`)).toContain("valuenow=40")
})

test("an element with none of them prints what it printed before", () => {
  expect(attrsOf(`<button aria-expanded="true" aria-pressed="false">Menu</button>`)).toBe(`expanded=true pressed=false`)
})

const compactLine = (html: string) => buildA11yTree(makeRoot(html), 0, 15, "interactive", false, "compact").replace(/^\[e\d+\|/, "[")

test("every state the verbose line shows is in the compact line", () => {
  for (const [html, states] of [
    [`<input type="checkbox" aria-label="Native" checked disabled>`, ["checked", "disabled"]],
    [`<div role="checkbox" tabindex="0" aria-checked="mixed">All</div>`, ["checked=mixed"]],
    [`<div role="switch" tabindex="0" aria-checked="false">Dark mode</div>`, ["checked=false"]],
    [`<a href="/home" aria-current="page">Home</a>`, ["current=page"]],
    [`<div role="slider" tabindex="0" aria-label="Volume" aria-valuenow="40"></div>`, ["valuenow=40"]],
    [`<button aria-expanded="true" aria-pressed="false">Menu</button>`, ["expanded=true", "pressed=false"]],
    [`<div role="tab" tabindex="0" aria-selected="true">Tab one</div>`, ["selected"]],
    [`<input aria-label="Email" required aria-invalid="true">`, ["required", "invalid"]],
    [`<button aria-hidden="true">Icon</button>`, ["aria-hidden"]],
  ] as const) {
    const verbose = attrsOf(html), clauses = compactLine(html).slice(1, -1).split("|")
    for (const state of states) {
      expect(verbose.split(" ")).toContain(state)
      expect(clauses).toContain(state)
    }
  }
  expect(compactLine(`<input type="checkbox" aria-label="Agree" checked>`)).toBe("[checkbox|Agree|type=checkbox|value=on|checked]")
})

test("a disabled control says so once, in both forms", () => {
  for (const html of [`<input aria-label="Name" disabled>`, `<input aria-label="Name" disabled aria-disabled="true">`, `<button disabled>Name</button>`]) {
    expect(attrsOf(html).split(" ").filter(a => a === "disabled").length).toBe(1)
    expect(compactLine(html).match(/\|disabled/g)!.length).toBe(1)
  }
  expect(compactLine(`<input aria-label="Name" disabled>`)).toBe("[textbox|Name|disabled]")
})

test("words inside a value that holds quotes are not printed as states", () => {
  expect(compactLine(`<input aria-label="Search" value='"best selected shoes checked today" site:a.test'>`)).toBe("[textbox|Search|value=]")
  expect(compactLine(`<input aria-label="Hint" placeholder='Try "all required words" here'>`)).toBe("[textbox|Hint|placeholder=Try ]")
})

test("a compact line with no state is what it was", () => {
  expect(compactLine(`<a href="/docs" role="button">Docs</a>`)).toBe("[button|Docs|role=button|href=/docs]")
  expect(compactLine(`<button aria-live="polite">Save</button>`)).toBe("[button|Save|live=polite]")
  expect(compactLine(`<button>Save</button>`)).toBe("[button|Save]")
})
