// Tree lines carry the ARIA states an agent would otherwise fetch with attr or eval.
import { expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { getRelevantAttrs } from "../extension/src/content/element-tree"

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
