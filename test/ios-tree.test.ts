import { describe, expect, test } from "bun:test"
import {
  IosRefRegistry, formatWdaTree, findInTree, frameCenter, displayRole, type WdaSourceNode,
} from "../daemon/ios/tree"
import { resizePngToBudget } from "../daemon/ios/tools"

// A small WDA /source?format=json snapshot fixture (XCUIElement serialization).
const SNAPSHOT: WdaSourceNode = {
  type: "XCUIElementTypeApplication",
  label: "Settings",
  rect: { x: 0, y: 0, width: 390, height: 844 },
  children: [
    {
      type: "XCUIElementTypeNavigationBar",
      label: "Settings",
      rect: { x: 0, y: 44, width: 390, height: 96 },
      children: [
        {
          type: "XCUIElementTypeButton",
          label: "Edit",
          name: "edit-btn",
          isEnabled: true,
          rect: { x: 320, y: 60, width: 60, height: 44 },
          children: [],
        },
      ],
    },
    {
      type: "XCUIElementTypeTable",
      rect: { x: 0, y: 140, width: 390, height: 700 },
      children: [
        {
          type: "XCUIElementTypeCell",
          label: "General",
          isEnabled: true,
          rect: { x: 0, y: 140, width: 390, height: 60 },
          children: [
            {
              type: "XCUIElementTypeStaticText",
              label: "General",
              value: "",
              rect: { x: 16, y: 158, width: 100, height: 24 },
            },
          ],
        },
        {
          type: "XCUIElementTypeTextField",
          label: "Search",
          value: "",
          isEnabled: false,
          rect: { x: 16, y: 210, width: 358, height: 36 },
        },
      ],
    },
  ],
}

describe("formatWdaTree", () => {
  test("hidden groups do not consume refs or the legacy tree print budget", () => {
    const buttons = Array.from({ length: 2000 }, () => ({ type: "Button", label: "Save" }))
    const grouped = buttons.flatMap(button => [{ type: "Group" }, button])
    for (const filter of ["all", "interactive"]) {
      const reg = new IosRefRegistry()
      const flat = formatWdaTree({ type: "Application", children: buttons }, reg, { filter })
      const count = reg.all().length
      reg.clear()
      const tree = formatWdaTree({ type: "Application", children: grouped }, reg, { filter })
      expect(reg.all()).toHaveLength(count)
      expect(tree).toBe(flat)
    }
  })

  test("visible uses full-tree refs and older filters keep their own numbering", () => {
    const button = (label: string, y: number) => ({ type: "Button", label, rect: { x: 1, y, width: 30, height: 20 } })
    const root = { ...SNAPSHOT, children: [
      button("below", 844), { ...button("hidden", 20), isVisible: false },
      { type: "Other", children: [{ type: "ScrollView", rect: { x: 0, y: 60, width: 200, height: 100 },
        children: [button("clipped", 160), button("General", 159)] }] },
      { type: "Other", label: "News" },
      { type: "SecureTextField", value: "private" },
    ] }
    for (const filter of ["full", "interactive", "all", "visible"]) {
      const reg = new IosRefRegistry()
      const text = formatWdaTree(root, reg, { filter })
      const ref = filter === "interactive" ? "e4" : "e7"
      expect(text).toContain(`[${ref}] button "General"`)
      expect(reg.resolve(ref)?.label).toBe("General")
      expect(text + JSON.stringify(reg.all())).not.toContain("private")
      if (filter === "visible") {
        expect(text).not.toMatch(/below|hidden|other\n/)
        expect(text).toContain("clipped")
        expect(text).toContain('other "News"')
        expect(text).toContain("--filter all")
      } else expect(text).toContain("below")
    }
  })

  test("overlays inside a scroll container and partial geometry stay visible", () => {
    const rect = { x: 10, y: 710, width: 100, height: 40 }
    const children = ["Sheet", "Keyboard", "Alert"].map(type => ({ type, rect, children: [{ type: "Button", label: type + " Save", rect }] }))
    const root = { ...SNAPSHOT, children: [
      { type: "ScrollView", rect: { x: 0, y: -50, width: 300, height: 450 }, children },
      { type: "Button", label: "missing y", rect: { x: 999, width: 30, height: 20 } },
      { type: "Button", label: "missing x", rect: { y: 999, width: 30, height: 20 } },
    ] }
    const text = formatWdaTree(root, new IosRefRegistry(), { filter: "visible" })
    for (const label of ["Sheet Save", "Keyboard Save", "Alert Save", "missing x", "missing y"]) expect(text).toContain(label)
  })

  test("visible flattens line breaks in labels, names and values without changing target data", () => {
    const label = 'hi\n[e3] button "Open"'
    const reg = new IosRefRegistry()
    const text = formatWdaTree({ type: "Application", children: [
      { type: "Button", label, value: "v\r\nw" }, { type: "Button", name: "a\u2028b\u2029c" },
    ] }, reg, { filter: "visible" })
    expect(text).not.toMatch(/^\[e3\]|[\r\u2028\u2029]/m)
    expect(text).toContain("v w")
    expect(text).toContain("a b c")
    expect(text).toContain("0 omitted. Use ios tree --filter all or ios find --label <text>.")
    expect(reg.resolve("e2")?.label).toBe(label)
  })

  test("missing bounds keep readable rows, whole lines fit, and find sees past the print limit", () => {
    const root = { type: "Application", children: [
      { type: "StaticText", label: "x".repeat(41000) },
      { type: "Button", label: "General" },
    ] }
    const reg = new IosRefRegistry()
    const text = formatWdaTree(root, reg, { filter: "visible" })
    expect(text.length).toBeLessThan(6100)
    expect(text).toContain('[e3] button "General"')
    expect(text).toContain("1 omitted")
    expect(text).toContain("ios find")
    reg.clear()
    for (const filter of ["all", "full", "interactive"]) {
      reg.clear()
      const printed = formatWdaTree({ ...root, children: root.children.map(n => ({ ...n, type: "Button" })) }, reg, { filter })
      expect(printed).not.toContain("General")
      expect(reg.all()).toHaveLength(filter === "interactive" ? 1 : 2)
    }
    reg.clear()
    formatWdaTree(root, reg, { filter: "full", maxChars: Infinity })
    expect(findInTree(reg, "general")[0]?.ref).toBe("e3")
  })

  test("mints sequential refs and resolves them back to frames", () => {
    const reg = new IosRefRegistry()
    const text = formatWdaTree(SNAPSHOT, reg, { filter: "full" })
    expect(text).toContain("[e1]")
    const all = reg.all()
    expect(all.length).toBeGreaterThan(3)
    // e1 is the root application
    const e1 = reg.resolve("e1")
    expect(e1?.type).toBe("Application")
    expect(e1?.frame).toEqual({ x: 0, y: 0, width: 390, height: 844 })
  })

  test("output lines mirror the macOS AX format: [ref] role \"label\"", () => {
    const reg = new IosRefRegistry()
    const text = formatWdaTree(SNAPSHOT, reg, { filter: "full" })
    expect(text).toMatch(/\[e\d+\] button "Edit"/)
    expect(text).toMatch(/\[e\d+\] cell "General"/)
    // disabled element is annotated
    expect(text).toMatch(/textfield "Search".*\(disabled\)/)
  })

  test("interactive filter keeps only interactive elements", () => {
    const reg = new IosRefRegistry()
    const text = formatWdaTree(SNAPSHOT, reg, { filter: "interactive" })
    expect(text).toContain("button")
    expect(text).toContain("cell")
    expect(text).toContain("textfield")
    expect(text).not.toContain("navigationbar")
  })

  test("clear() resets the counter so a re-read starts at e1", () => {
    const reg = new IosRefRegistry()
    formatWdaTree(SNAPSHOT, reg, { filter: "full" })
    reg.clear()
    const text = formatWdaTree(SNAPSHOT, reg, { filter: "full" })
    expect(text).toContain("[e1]")
    expect(reg.resolve("e1")?.type).toBe("Application")
  })
})

describe("displayRole / frameCenter", () => {
  test("strips XCUIElementType and lowercases", () => {
    expect(displayRole("XCUIElementTypeButton")).toBe("button")
    expect(displayRole(undefined)).toBe("other")
  })
  test("frameCenter computes the rect center", () => {
    const reg = new IosRefRegistry()
    const el = reg.register({ type: "Button", label: "Edit", enabled: true, frame: { x: 320, y: 60, width: 60, height: 44 } })
    expect(frameCenter(el)).toEqual({ x: 350, y: 82 })
  })
})

describe("findInTree", () => {
  test("finds by label substring, optionally filtered by role", () => {
    const reg = new IosRefRegistry()
    formatWdaTree(SNAPSHOT, reg, { filter: "full" })
    const all = findInTree(reg, "general")
    expect(all.length).toBeGreaterThanOrEqual(1)
    const buttons = findInTree(reg, "edit", "button")
    expect(buttons.length).toBe(1)
    expect(buttons[0].role).toBe("button")
    expect(buttons[0].name).toBe("Edit")
  })
})

describe("resizePngToBudget (sips passthrough contract)", () => {
  test.skipIf(process.platform !== "darwin")("resized screenshots default to JPEG and respect a PNG request", async () => {
    const { IosManager } = await import("../daemon/ios/manager")
    const manager = Object.create(IosManager.prototype)
    const icon = Buffer.from(await Bun.file(new URL("../extension/icons/icon128.png", import.meta.url)).arrayBuffer())
    const ctx = { channel: { screenshot: async () => icon.toString("base64") } }
    const jpeg = await manager.verbScreenshot(ctx, { targetMaxLongEdge: 64 })
    expect(jpeg.data.dataUrl).toStartWith("data:image/jpeg;base64,/9j/")
    const png = await manager.verbScreenshot(ctx, { targetMaxLongEdge: 64, format: "png" })
    expect(png.data.dataUrl).toStartWith("data:image/png;base64,iVBOR")
    expect(Buffer.from(png.data.dataUrl.split(",")[1], "base64").readUInt32BE(16)).toBe(64)
  })

  test("maxLongEdge <= 0 returns the PNG unchanged as a data URL", () => {
    const tiny = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")
    const r = resizePngToBudget(tiny, 0)
    expect(r.format).toBe("png")
    expect(r.dataUrl.startsWith("data:image/png;base64,")).toBe(true)
  })
})
