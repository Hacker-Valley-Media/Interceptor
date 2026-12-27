import { afterAll, describe, test, expect } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* shared test DOM already registered */ }

import { parseSceneCommand } from "../cli/commands/scene"
// The scene engine reaches for the document and chrome as it loads.
const realChrome = (globalThis as { chrome?: unknown }).chrome
Object.assign(globalThis, { chrome: { runtime: { onMessage: { addListener() {} } } } })
const { handleCanvasAction } = await import("../extension/src/content/scene/engine")
Object.assign(globalThis, { chrome: realChrome })

describe("interceptor scene CLI parser", () => {
  test("scene profile returns the right action", async () => {
    const a = await parseSceneCommand(["scene", "profile"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_profile")
    expect(a!.verbose).toBeFalsy()
  })

  test("scene profile --verbose flags verbose", async () => {
    const a = await parseSceneCommand(["scene", "profile", "--verbose"], false)
    expect(a).not.toBeNull()
    expect(a!.verbose).toBe(true)
  })

  test("scene list --type shape filters", async () => {
    const a = await parseSceneCommand(["scene", "list", "--type", "shape"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_list")
    expect(a!.filter).toBe("shape")
  })

  test("scene click requires id", async () => {
    const a = await parseSceneCommand(["scene", "click", "LBabcdef01234567"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_click")
    expect(a!.id).toBe("LBabcdef01234567")
  })

  test("scene click --os sets os flag", async () => {
    const a = await parseSceneCommand(["scene", "click", "LBabcdef01234567", "--os"], false)
    expect(a).not.toBeNull()
    expect(a!.os).toBe(true)
  })

  test("scene text with --with-html flag", async () => {
    const a = await parseSceneCommand(["scene", "text", "--with-html"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_text")
    expect(a!.withHtml).toBe(true)
  })

  test("scene insert joins text arguments", async () => {
    const a = await parseSceneCommand(["scene", "insert", "hello", "from", "interceptor"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_insert")
    expect(a!.text).toBe("hello from interceptor")
  })

  test("scene slide list returns slide_list action", async () => {
    const a = await parseSceneCommand(["scene", "slide", "list"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_slide_list")
  })

  test("scene slide goto takes a numeric index", async () => {
    const a = await parseSceneCommand(["scene", "slide", "goto", "5"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_slide_goto")
    expect(a!.index).toBe(5)
  })

  test("scene slide <n> is shorthand for goto <n>", async () => {
    const a = await parseSceneCommand(["scene", "slide", "7"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_slide_goto")
    expect(a!.index).toBe(7)
  })

  test("scene notes with --slide override", async () => {
    const a = await parseSceneCommand(["scene", "notes", "--slide", "3"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_notes")
    expect(a!.slideIndex).toBe(3)
  })

  test("scene render requires id", async () => {
    const a = await parseSceneCommand(["scene", "render", "page-0"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_render")
    expect(a!.id).toBe("page-0")
  })

  test("scene zoom returns scene_zoom action", async () => {
    const a = await parseSceneCommand(["scene", "zoom"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_zoom")
  })

  test("scene selected returns scene_selected action", async () => {
    const a = await parseSceneCommand(["scene", "selected"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_selected")
  })

  test("scene hit takes comma coordinates", async () => {
    const a = await parseSceneCommand(["scene", "hit", "400,500"], false)
    expect(a).not.toBeNull()
    expect(a!.type).toBe("scene_hit")
    expect(a!.x).toBe(400)
    expect(a!.y).toBe(500)
  })

  test("scene --profile override propagates", async () => {
    const a = await parseSceneCommand(["scene", "list", "--profile", "canva"], false)
    expect(a).not.toBeNull()
    expect(a!.profile).toBe("canva")
  })
})

// A stand-in for a Google Slides page: the thumbnails, the address and the notes our profile reads.
describe("slide commands act only when the page says which slide is open", () => {
  afterAll(() => { document.body.innerHTML = ""; location.hash = "" })
  const deck = (open: string) => {
    document.body.innerHTML = `<svg>${[0, 1, 2].map(i => `<g class="punch-filmstrip-thumbnail" data-slide-page-id="gd_${i}"><g id="filmstrip-slide-${i}-gd_${i}"><rect width="80" height="40"/></g></g>`).join("")}</svg><div id="speakernotes-i0-paragraph-0">Notes of the open slide</div>`
    location.hash = `#slide=id.${open}`
  }
  const run = async (...args: string[]) => handleCanvasAction((await parseSceneCommand(["scene", ...args, "--profile", "google-slides"], false))!) as Promise<{ success: boolean; error?: string; data?: unknown }>

  test("notes for the open slide, by number or not, are read", async () => {
    deck("gd_1")
    expect(await run("notes")).toMatchObject({ success: true, data: "Notes of the open slide" })
    expect(await run("notes", "--slide", "1")).toMatchObject({ success: true, data: "Notes of the open slide" })
  })

  test("notes for a slide that is not open are refused, and the way there is named", async () => {
    deck("gd_1")
    for (const n of ["0", "2", "9"]) {
      const r = await run("notes", "--slide", n)
      expect(r.success).toBe(false)
      expect(r.data).toBeUndefined()
      expect(r.error).toContain("slide 1 is open")
      expect(r.error).toContain(`scene slide goto ${n}`)
    }
  })

  test("the open slide unknown: --slide 0 is refused, plain notes still answer", async () => {
    deck("gd_unknown")
    const r = await run("notes", "--slide", "0")
    expect(r.success).toBe(false)
    expect(r.error).toContain("cannot tell which slide is open")
    expect(await run("notes")).toMatchObject({ success: true, data: "Notes of the open slide" })
  })

  test("next and prev move one slide from the open one, and stop at the ends", async () => {
    deck("gd_1")
    expect(await run("slide", "next")).toMatchObject({ success: true, data: { index: 2 } })
    expect(location.hash).toBe("#slide=id.gd_2")
    expect(await run("slide", "next")).toMatchObject({ success: false, error: "slide index 3 out of range: the page has slides 0, 1, 2 loaded" })
    expect(location.hash).toBe("#slide=id.gd_2")
    await run("slide", "prev"); await run("slide", "prev")
    expect(location.hash).toBe("#slide=id.gd_0")
    expect((await run("slide", "prev")).success).toBe(false)
    expect(location.hash).toBe("#slide=id.gd_0")
  })

  test("the open slide unknown: next and prev are refused and nothing moves; goto works", async () => {
    for (const word of ["next", "prev"]) {
      deck("gd_unknown")
      const r = await run("slide", word)
      expect(r.success).toBe(false)
      expect(r.error).toContain("scene slide goto")
      expect(location.hash).toBe("#slide=id.gd_unknown")
    }
    expect(await run("slide", "goto", "2")).toMatchObject({ success: true, data: { index: 2 } })
    expect(location.hash).toBe("#slide=id.gd_2")
  })
})

// The shape of real decks: 15 of 16 public ones have page ids that are not gd-something, every shape on a slide carries the
// slide's index too, layout shapes repeat on every slide, and thumbnails are drawn one after another.
describe("slides of a real deck, whatever its page ids look like", () => {
  afterAll(() => { document.body.innerHTML = ""; location.hash = "" })
  const run = async (...args: string[]) => handleCanvasAction((await parseSceneCommand(["scene", ...args, "--profile", "google-slides"], false))!) as Promise<{ success: boolean; error?: string; data?: any }>
  const thumbnail = (page: string, i: number, drawn = true) => `<g class="punch-filmstrip-thumbnail" data-slide-page-id="${page}">${drawn ? `<linearGradient id="gradient-${i}"></linearGradient><g id="filmstrip-slide-${i}-${page}"><g id="filmstrip-slide-${i}-${page}-bg"></g><g id="filmstrip-slide-${i}-gd400d95397ceaa_23"></g><g id="filmstrip-slide-${i}-${page}_i385"></g><g id="filmstrip-slide-${i}-${page}_i385-paragraph-0"></g></g>` : ""}</g>`
  const deck = (pages: string[], open: string, o: { undrawn?: number[]; notes?: string[] } = {}) => {
    document.body.innerHTML = `<svg>${pages.map((p, i) => thumbnail(p, i, !o.undrawn?.includes(i))).join("")}</svg><div id="speakernotes-container"><div id="speakernotes">${(o.notes ?? ["First line", "Second line"]).map((t, i) => `<div id="speakernotes-g550345e1c6_0_78-paragraph-${i}">${t}</div>`).join("")}</div></div>`
    location.hash = `#slide=id.${open}`
  }
  const pageOpen = () => location.hash.replace("#slide=id.", "")

  test.each([
    ["g and a hex digit", ["ge63a4b4_1_0", "g1a37d32afb5_1_7", "g359e4e196ca_0_1021", "g35f391192_00"]],
    ["p, then g", ["p", "g2ba9bc0e31b_0_32", "gd400d95397ceaa_0", "g360ec328e45_0_1"]],
    ["p1, p2, p3 and p10", ["p1", "p2", "p3", "p10"]],
    ["ids a program chose", ["SLIDES_API123_0", "my-slide:1", "my-slide:10", "slide_4"]],
  ])("%s: list, current, goto, next, prev and notes", async (_name, pages) => {
    deck(pages, pages[0])
    const list = await run("slide", "list")
    expect(list.data.map((s: any) => [s.index, s.id])).toEqual(pages.map((p, i) => [i, `filmstrip-slide-${i}-${p}`]))
    expect((await run("slide", "current")).data).toMatchObject({ index: 0, current: true })
    expect(await run("slide", "goto", "2")).toMatchObject({ success: true, data: { index: 2 } })
    expect(pageOpen()).toBe(pages[2])
    expect((await run("slide", "current")).data).toMatchObject({ index: 2, current: true })
    await run("slide", "next"); expect(pageOpen()).toBe(pages[3])
    await run("slide", "prev"); expect(pageOpen()).toBe(pages[2])
    expect(await run("notes", "--slide", "2")).toMatchObject({ success: true, data: "First line\nSecond line" })
    const other = await run("notes", "--slide", "0")
    expect(other.success).toBe(false)
    expect(other.error).toContain("slide 2 is open")
    // The way out it names works.
    expect((await run("slide", "goto", "0")).success).toBe(true)
    expect((await run("notes", "--slide", "0")).success).toBe(true)
  })

  test("a thumbnail not drawn yet leaves a gap: the others keep their own index, and the gap is named", async () => {
    const pages = ["p", "g1_0", "g2_0", "g3_0", "g4_0"]
    deck(pages, "g1_0", { undrawn: [2] })
    expect((await run("slide", "list")).data.map((s: any) => s.index)).toEqual([0, 1, 3, 4])
    expect((await run("slide", "goto", "3")).success).toBe(true)
    expect(pageOpen()).toBe("g3_0")
    location.hash = "#slide=id.g1_0"
    const next = await run("slide", "next")
    expect(next).toMatchObject({ success: false, error: "slide index 2 out of range: the page has slides 0, 1, 3, 4 loaded" })
    expect(pageOpen()).toBe("g1_0")
  })

  test("the page called p is the open one wherever it stands; in a deck without one, id.p means the first", async () => {
    deck(["g1_0", "g2_0", "p"], "p")
    expect((await run("slide", "current")).data).toMatchObject({ index: 2, current: true })
    expect((await run("notes", "--slide", "0")).success).toBe(false)
    deck(["g1_0", "g2_0", "g3_0"], "p")
    expect((await run("slide", "current")).data).toMatchObject({ index: 0, current: true })
  })

  test("no thumbnails: goto says so", async () => {
    document.body.innerHTML = ""
    expect(await run("slide", "goto", "0")).toMatchObject({ success: false, error: "slide index 0 out of range: the page has no slides loaded" })
  })
})
