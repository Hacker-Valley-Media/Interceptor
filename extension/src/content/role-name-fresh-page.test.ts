/// <reference lib="dom" />
// A role:name target must find its element on a page nobody has read yet: a recorded macro replays in a
// fresh tab with no `read` step before each click, so the match registers the page's elements itself.
import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* already registered by another test file */ }
beforeAll(() => { ;(globalThis as any).chrome = { runtime: { onMessage: { addListener() {} } } } })
afterEach(() => { document.body.innerHTML = ""; delete (document as any).__interceptorEdited })

// happy-dom has no layout; the visibility checks need a rendered box.
function render(html: string): void {
  document.body.innerHTML = html
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    Object.defineProperty(el, "offsetParent", { get: () => document.body, configurable: true })
    el.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, toJSON() {} })
  }
}

describe("role:name on a page that was never read", () => {
  test("dblclick and rightclick find the named control and fire only its handlers", async () => {
    const { handleDblclick, handleRightclick } = await import("./actions/click")
    render('<button id="a">Archive</button><button id="b">Delete</button>')
    const fired: string[] = []
    for (const id of ["a", "b"]) {
      const el = document.getElementById(id)!
      el.addEventListener("dblclick", () => fired.push(`dblclick:${id}`))
      el.addEventListener("contextmenu", () => fired.push(`contextmenu:${id}`))
    }
    expect((await handleDblclick({ type: "dblclick", role: "button", name: "Delete" })).success).toBe(true)
    expect((await handleRightclick({ type: "rightclick", role: "button", name: "Archive" })).success).toBe(true)
    expect(fired).toEqual(["dblclick:b", "contextmenu:a"])
  })

  test("a name that matches nothing fails with the role:name it looked for", async () => {
    const { handleDblclick } = await import("./actions/click")
    render("<button>Archive</button>")
    const r = await handleDblclick({ type: "dblclick", role: "button", name: "Nope" })
    expect(r).toMatchObject({ success: false, error: "no element matching button:Nope" })
  })

  test("the shape the CLI sends for dblclick role:name reaches the control", async () => {
    const { handleDblclick } = await import("./actions/click")
    const { parseActionsCommand } = await import("../../../cli/commands/actions")
    render('<button id="a">Archive</button><button id="b">Delete</button>')
    const fired: string[] = []
    for (const id of ["a", "b"]) document.getElementById(id)!.addEventListener("dblclick", () => fired.push(id))
    expect((await handleDblclick(parseActionsCommand(["dblclick", "button:Delete"], 1))).success).toBe(true)
    expect(fired).toEqual(["b"])
  })

  test("focus, hover and drag reach the named control as the CLI sends it, and say so when there is none", async () => {
    const { handleFocus } = await import("./actions/focus"), { handleHover } = await import("./actions/hover"), { handleDrag } = await import("./actions/drag")
    const { parseActionsCommand } = await import("../../../cli/commands/actions")
    render('<button id="a">Archive</button><button id="b">Delete</button>')
    const fired: string[] = []
    for (const id of ["a", "b"]) for (const type of ["focus", "mouseover", "mousedown"]) document.getElementById(id)!.addEventListener(type, () => fired.push(`${type}:${id}`))
    const drag = ["--from", "1,1", "--to", "9,1"]
    expect((await handleFocus(parseActionsCommand(["focus", "button:Delete"], 1))).success).toBe(true)
    expect((await handleHover(parseActionsCommand(["hover", "button:Archive"], 1))).success).toBe(true)
    expect((await handleDrag(parseActionsCommand(["drag", "button:Delete", ...drag], 1))).success).toBe(true)
    expect(fired).toEqual(["focus:b", "mouseover:a", "mousedown:b"])
    for (const [act, argv] of [[handleFocus, ["focus"]], [handleHover, ["hover"]], [handleDrag, ["drag"]]] as const) {
      expect(await act(parseActionsCommand([...argv, "button:Nope", ...(argv[0] === "drag" ? drag : [])], 1))).toMatchObject({ success: false, error: "no element matching button:Nope" })
      expect((await act(parseActionsCommand([...argv, "e99", ...(argv[0] === "drag" ? drag : [])], 1))).error).toContain("stale element [e99]")
    }
  })

  test("select finds a list by its name, as the CLI sends it, and refuses anything else of that name", async () => {
    const { handleSelectOption } = await import("./actions/type")
    const { parseActionsCommand } = await import("../../../cli/commands/actions")
    render('<select aria-label="Meal"><option value="">Pick one</option><option value="ml">Meals</option></select><button>Archive</button>')
    // happy-dom has no live selectedOptions, as in actions/type.test.ts.
    const list = document.querySelector("select")!
    Object.defineProperty(list, "selectedOptions", { get: () => Array.from(list.options).filter(o => o.selected) })
    expect(await handleSelectOption(parseActionsCommand(["select", "combobox:Meal", "ml"], 1))).toMatchObject({ success: true, data: { value: "ml", changed: true } })
    expect(list.value).toBe("ml")
    expect(await handleSelectOption(parseActionsCommand(["select", "combobox:Lunch", "ml"], 1))).toMatchObject({ success: false, error: "no element matching combobox:Lunch" })
    expect((await handleSelectOption(parseActionsCommand(["select", "button:Archive", "ml"], 1))).error).toContain("requires a native <select>")
  })

  test("two controls with one name are refused, not guessed", async () => {
    const { handleDblclick, handleRightclick } = await import("./actions/click")
    render("<button>Delete</button><button>Delete</button>")
    let fired = 0
    for (const type of ["dblclick", "contextmenu"]) document.body.addEventListener(type, () => fired++, { once: true })
    for (const act of [handleDblclick, handleRightclick]) {
      const r = await act({ type: "dblclick", role: "button", name: "Delete" })
      expect(r.success).toBe(false)
      expect(r.error).toContain("Multiple buttons match")
    }
    expect(fired).toBe(0)
  })

  test("find_and_click and find_and_type work without a read first", async () => {
    const { handleFindAndClick, handleFindAndType } = await import("./find")
    render('<button id="go">Go</button><input id="q" aria-label="Query">')
    let clicks = 0
    document.getElementById("go")!.addEventListener("click", () => clicks++)
    expect((await handleFindAndClick({ type: "find_and_click", role: "button", name: "Go" })).success).toBe(true)
    expect(clicks).toBe(1)
    expect((await handleFindAndType({ type: "find_and_type", role: "textbox", name: "Query", inputText: "yarn", clear: true })).success).toBe(true)
    expect((document.getElementById("q") as HTMLInputElement).value).toBe("yarn")
  })
})
