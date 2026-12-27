// scroll <ref> and open --title.
import { beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { parseNavigationCommand } from "../cli/commands/navigation"
import { titleOfRead } from "../cli/commands/compound"
import { normalizeArgsSplit } from "../cli/normalize"
import { handleScrollTo, inView } from "../extension/src/content/actions/scroll"
import { getOrAssignRef, refRegistry } from "../extension/src/content/ref-registry"

const rect = (top: number, left: number, w: number, h: number) => () => ({ x: left, y: top, top, left, right: left + w, bottom: top + h, width: w, height: h, toJSON: () => ({}) })

beforeEach(() => { document.body.innerHTML = ""; refRegistry.clear() })

describe("scroll parser", () => {
  test("the four directions send what they always sent", () => {
    expect(parseNavigationCommand(["scroll", "down"])).toEqual({ type: "scroll", direction: "down", amount: undefined })
    expect(parseNavigationCommand(["scroll", "up", "--amount", "300"])).toEqual({ type: "scroll", direction: "up", amount: 300 })
    expect(parseNavigationCommand(["scroll", "top"])).toMatchObject({ type: "scroll", direction: "top" })
    expect(parseNavigationCommand(["scroll", "bottom"])).toMatchObject({ type: "scroll", direction: "bottom" })
  })
  test("a ref scrolls that element into view; bracketed and framed refs work", () => {
    expect(parseNavigationCommand(["scroll", "e5"])).toEqual({ type: "scroll_to", ref: "e5", verify: true })
    expect(parseNavigationCommand(["scroll", "[e5]"])).toEqual({ type: "scroll_to", ref: "e5", verify: true })
    expect(parseNavigationCommand(["scroll", "e2_7"])).toEqual({ type: "scroll_to", ref: "e7", frameId: 2, verify: true })
  })
  test("anything else is refused and names the forms, instead of printing ok", () => {
    for (const bad of ["to", "sideways", "Benchmark Target", "5", "button:Save", ""]) {
      expect(() => parseNavigationCommand(["scroll", bad])).toThrow("up, down, top or bottom, or a ref")
    }
    for (const bad of ["dwon", "Up", "page-down"]) expect(() => parseNavigationCommand(["scroll", bad])).toThrow("up, down, top or bottom, or a ref")
    expect(() => parseNavigationCommand(["scroll", "e5", "--amount", "100"])).toThrow("takes no --amount")
  })
})

describe("scroll forms that an app driven over CDP scrolls down for", () => {
  // daemon/cdp/translate.ts treats a missing or unknown direction as down. These two went through before and still do.
  test("bare scroll and a flag first send exactly what they always sent", () => {
    expect(parseNavigationCommand(["scroll"])).toEqual({ type: "scroll", direction: undefined, amount: undefined })
    expect(parseNavigationCommand(["scroll", "--amount", "300"])).toEqual({ type: "scroll", direction: "--amount", amount: 300 })
  })
})

describe("in view", () => {
  const box = (id: string, style: string, r: [number, number, number, number], parent: Element = document.body) => {
    const el = document.createElement("div"); el.id = id; el.setAttribute("style", style); el.getBoundingClientRect = rect(...r); parent.append(el); return el
  }
  test("inside one clipping box: visible; outside it: not", () => {
    const panel = box("p", "overflow-y:auto", [100, 0, 400, 200])
    expect(inView(box("a", "", [150, 10, 100, 20], panel))).toBe(true)
    expect(inView(box("b", "", [900, 10, 100, 20], panel))).toBe(false)
  })
  test("two clipping boxes with no area in common leave nothing visible, though the element overlaps each", () => {
    const outer = box("o", "overflow-x:hidden;overflow-y:hidden", [0, 0, 300, 100])
    const inner = box("i", "overflow-x:hidden;overflow-y:hidden", [200, 0, 300, 100], outer)
    expect(inView(box("t", "", [50, 10, 100, 200], inner))).toBe(false)
  })
  test("a box that clips one axis does not hide what sticks out on the other", () => {
    const row = box("r", "overflow-x:auto;overflow-y:visible", [100, 0, 300, 50])
    expect(inView(box("t", "", [160, 10, 50, 20], row))).toBe(true)
    expect(inView(box("u", "", [110, 500, 50, 20], row))).toBe(false)
  })
  test("a fixed element is not clipped by the boxes around it; an absolute one is clipped by its containing block only", () => {
    const panel = box("p", "overflow-x:hidden;overflow-y:hidden", [0, 0, 100, 100])
    expect(inView(box("f", "position:fixed", [300, 300, 50, 50], panel))).toBe(true)
    const holder = box("h", "position:relative;overflow-x:hidden;overflow-y:hidden", [0, 0, 200, 200])
    const plain = box("s", "overflow-x:hidden;overflow-y:hidden", [0, 0, 50, 50], holder)
    expect(inView(box("a", "position:absolute", [120, 120, 20, 20], plain))).toBe(true)
    expect(inView(box("z", "position:absolute", [320, 320, 20, 20], plain))).toBe(false)
  })
  test("a hidden element keeps its box and is still not in view; its own visibility decides", () => {
    for (const visibility of ["hidden", "collapse"]) {
      expect(inView(box(`h-${visibility}`, `visibility:${visibility}`, [10, 10, 50, 50]))).toBe(false)
      const parent = box(`p-${visibility}`, `visibility:${visibility}`, [0, 0, 300, 300])
      expect(inView(box(`c-${visibility}`, "", [10, 10, 50, 50], parent))).toBe(false)
      expect(inView(box(`v-${visibility}`, "visibility:visible", [10, 10, 50, 50], parent))).toBe(true)
    }
  })
  test("a transformed box is the containing block of a fixed or absolute element inside it, and clips it", () => {
    const moved = box("m", "transform:translateX(0);overflow-x:hidden;overflow-y:hidden", [0, 0, 100, 100])
    expect(inView(box("f", "position:fixed", [300, 300, 50, 50], moved))).toBe(false)
    expect(inView(box("g", "position:fixed", [10, 10, 50, 50], moved))).toBe(true)
    const plain = box("s", "", [0, 0, 100, 100], moved)
    expect(inView(box("a", "position:absolute", [300, 300, 20, 20], plain))).toBe(false)
  })
  test("paint containment clips on both axes with overflow left visible", () => {
    for (const contain of ["paint", "strict", "content", "layout paint"]) {
      const card = box(`c-${contain}`, `contain:${contain}`, [0, 0, 100, 100])
      expect(inView(box("in", "", [10, 10, 20, 20], card))).toBe(true)
      expect(inView(box("below", "", [300, 10, 20, 20], card))).toBe(false)
      expect(inView(box("aside", "", [10, 300, 20, 20], card))).toBe(false)
    }
    const sized = box("size", "contain:size", [0, 0, 100, 100])
    expect(inView(box("free", "", [300, 10, 20, 20], sized))).toBe(true)
  })
  test("clipping carries across a shadow root and through a slot", () => {
    const host = box("host", "overflow-x:hidden;overflow-y:hidden", [0, 0, 100, 100])
    const root = host.attachShadow({ mode: "open" })
    const inner = document.createElement("div"); inner.getBoundingClientRect = rect(0, 0, 100, 100); root.append(inner)
    expect(inView(box("in", "", [10, 10, 20, 20], inner))).toBe(true)
    expect(inView(box("out", "", [400, 10, 20, 20], inner))).toBe(false)
  })
  test("off the window, or with no size: not visible", () => {
    expect(inView(box("x", "", [-500, 0, 50, 50]))).toBe(false)
    expect(inView(box("y", "", [10, 10, 0, 0]))).toBe(false)
  })
})

describe("scroll_to in the page", () => {
  const setup = () => {
    document.body.innerHTML = `<div id="panel" style="overflow-y:auto"><p id="target">Benchmark Target</p></div>`
    const panel = document.getElementById("panel")!, target = document.getElementById("target")!
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 })
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 })
    panel.getBoundingClientRect = rect(100, 0, 400, 200)
    let scrolled = false
    target.scrollIntoView = () => { scrolled = true }
    // Below the panel's box until scrolled, inside it after.
    target.getBoundingClientRect = () => (scrolled ? rect(180, 0, 400, 20)() : rect(900, 0, 400, 20)())
    return { panel, target, ref: getOrAssignRef(target), wasScrolled: () => scrolled }
  }

  test("verify: the element ends inside its scrolling panel and the viewport", async () => {
    const { ref, target, wasScrolled } = setup()
    expect(inView(target)).toBe(false)
    expect(await handleScrollTo({ type: "scroll_to", ref, verify: true })).toEqual({ success: true, data: "scrolled into view" })
    expect(wasScrolled()).toBe(true)
    expect(inView(target)).toBe(true)
    expect(document.activeElement).toBe(document.body)
  })

  test("verify: an element hidden since the read is a failure that says so", async () => {
    const { ref, target } = setup()
    target.style.visibility = "hidden"
    const r = await handleScrollTo({ type: "scroll_to", ref, verify: true })
    expect(r.success).toBe(false)
    expect(r.error).toContain("it is hidden")
  })

  test("verify: an element that stays outside its panel is a failure, not ok", async () => {
    const { ref, target } = setup()
    target.scrollIntoView = () => {}
    const r = await handleScrollTo({ type: "scroll_to", ref, verify: true })
    expect(r.success).toBe(false)
    expect(r.error).toContain("could not be brought into view")
  })

  test("verify: an element with no size is a failure", async () => {
    const { ref, target } = setup()
    target.getBoundingClientRect = rect(100, 0, 0, 0)
    expect((await handleScrollTo({ type: "scroll_to", ref, verify: true })).success).toBe(false)
  })

  test("a raw scroll_to without verify answers as it always did", async () => {
    const { ref, target } = setup()
    target.scrollIntoView = () => {}
    expect(await handleScrollTo({ type: "scroll_to", ref })).toEqual({ success: true })
  })

  test("a ref that is gone is a stale-element error", async () => {
    const r = await handleScrollTo({ type: "scroll_to", ref: "e999", verify: true })
    expect(r.success).toBe(false)
    expect(r.error).toContain("stale element")
  })
})

describe("open --title: the title comes back with the read", () => {
  test("a read that carried a title gives it, also an empty one", () => {
    expect(titleOfRead({ success: true, data: "text", title: "A page" } as never)).toBe("A page")
    expect(titleOfRead({ success: true, data: "text", title: "" } as never)).toBe("")
  })
  test("an older extension's read, a failed read or no read: no title", () => {
    expect(titleOfRead({ success: true, data: "text" })).toBeUndefined()
    expect(titleOfRead({ success: false, error: "content script unavailable", title: "stale" } as never)).toBeUndefined()
    expect(titleOfRead({ success: true, data: "text", title: 5 } as never)).toBeUndefined()
    expect(titleOfRead(undefined)).toBeUndefined()
  })
})

describe("open --title", () => {
  test("--title is a flag of open, not a URL or a value", () => {
    const n = normalizeArgsSplit(["open", "https://example.com", "--title", "--text-only"])
    expect(n.argv.slice(0, n.positionalCount + 1)).toEqual(["open", "https://example.com"])
    expect(n.argv).toContain("--title")
  })
  test("read and act do not take it", () => {
    expect(() => normalizeArgsSplit(["read", "--title"])).toThrow("unknown flag")
    expect(() => normalizeArgsSplit(["act", "e5", "--title"])).toThrow("unknown flag")
  })
})
