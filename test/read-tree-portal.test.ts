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
