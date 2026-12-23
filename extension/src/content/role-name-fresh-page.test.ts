/// <reference lib="dom" />
// A role:name target must find its element on a page nobody has read yet: a recorded macro replays in a
// fresh tab with no `read` step before each click, so the match registers the page's elements itself.
import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

try { GlobalRegistrator.register() } catch { /* already registered by another test file */ }
beforeAll(() => { ;(globalThis as any).chrome = { runtime: { onMessage: { addListener() {} } } } })
afterEach(() => { document.body.innerHTML = "" })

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
