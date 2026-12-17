/// <reference lib="dom" />

import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { makeRoot } from "../../../test/helpers/layout"

try { GlobalRegistrator.register() } catch { /* already registered by another test file */ }

beforeAll(() => {
  ;(globalThis as any).chrome = {
    runtime: { onMessage: { addListener() {} } },
  }
})

afterEach(() => {
  document.body.innerHTML = ""
})

async function freshSetup() {
  const reg = await import("./ref-registry")
  for (const id of Array.from(reg.refRegistry.keys())) reg.refRegistry.delete(id)
  for (const id of Array.from(reg.refMetadata.keys())) reg.refMetadata.delete(id)
  const sm = await import("./semantic-match")
  return { reg, sm }
}

describe("findBestMatch", () => {
  test("matches a div by textContent when the query uses the text: pseudo-role", async () => {
    // The matcher's role filter would otherwise skip every element whose
    // effective role is not 'text', and getEffectiveRole never returns 'text'.
    // The text: pseudo-role bypasses the role filter and scores against
    // textContent so plain elements (e.g. clickable framework cards) match.
    const { reg, sm } = await freshSetup()
    const card = makeRoot('<div tabindex="0">Target</div>').firstElementChild!
    reg.getOrAssignRef(card)

    const match = sm.findBestMatch("Target", "text")
    expect(match).not.toBeNull()
    expect(match && "element" in match && match.element).toBe(card)
  })

  test("still honors the role filter for non-text roles", async () => {
    const { reg, sm } = await freshSetup()
    const root = makeRoot('<button>Submit</button><a href="#">Submit</a>')
    const btn = root.firstElementChild!
    reg.getOrAssignRef(btn)
    const link = root.lastElementChild!
    reg.getOrAssignRef(link)

    const buttonMatch = sm.findBestMatch("Submit", "button")
    expect(buttonMatch && "element" in buttonMatch && buttonMatch.element.tagName).toBe("BUTTON")
    const linkMatch = sm.findBestMatch("Submit", "link")
    expect(linkMatch && "element" in linkMatch && linkMatch.element.tagName).toBe("A")
  })
})
