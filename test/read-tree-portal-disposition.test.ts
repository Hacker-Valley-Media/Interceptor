/// <reference lib="dom" />

import { describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { makeRoot } from "./helpers/layout"
import { buildA11yTree } from "../extension/src/content/a11y-tree"

try { GlobalRegistrator.register() } catch { /* already registered */ }

describe("buildA11yTree — out-of-flow disposition (absolute vs sticky)", () => {
  test("descends into a zero-area ABSOLUTE wrapper and emits its menuitems", () => {
    const root = makeRoot(`
      <div id="app"><button>App action</button></div>
      <div data-zero-area="true" style="position: absolute;">
        <div role="menu">
          <div role="menuitem">Absolute item A</div>
          <div role="menuitem">Absolute item B</div>
        </div>
      </div>
    `)
    const out = buildA11yTree(root, 0, 15, "interactive")
    expect(out).toContain("Absolute item A")
    expect(out).toContain("Absolute item B")
    expect(out).toContain("App action")
  })

  test("does NOT descend into a zero-area STICKY wrapper — sticky is in-flow", () => {
    const root = makeRoot(`
      <div id="app"><button>App action</button></div>
      <div data-zero-area="true" style="position: sticky;">
        <div role="menu">
          <div role="menuitem">Sticky should not appear</div>
        </div>
      </div>
    `)
    const out = buildA11yTree(root, 0, 15, "interactive")
    expect(out).toContain("App action")
    expect(out).not.toContain("Sticky should not appear")
  })
})
