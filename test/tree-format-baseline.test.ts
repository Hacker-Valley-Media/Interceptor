// act after a read in the other tree format still has something to compare with.
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "bun:test"
import { newTreeLines } from "../extension/src/content/tree-lines"
import { formatActOutput } from "../cli/commands/compound"
import { parseStateCommand } from "../cli/commands/state"
import { normalizeArgsSplit } from "../cli/normalize"

// One page, drawn both ways. `menu` adds a control; `upload` changes an existing ref's line.
const verbose = (o: { menu?: boolean; upload?: boolean } = {}) => [
  `[e1] link "Home" href="/"`,
  `  [e2] button "Open menu"${o.upload ? " upload-target" : ""}`,
  ...(o.menu ? [`    [e9] menuitem "Delete"`] : []),
  `[e3_2] textbox "Framed"`,
  `banner`,
].join("\n")
const compact = (o: { menu?: boolean; upload?: boolean } = {}) => [
  `[e1|link|Home|href=/]`,
  `>[e2|button|Open menu${o.upload ? "|upload-target" : ""}]`,
  ...(o.menu ? [`>>[e9|menuitem|Delete]`] : []),
  `[e3_2|textbox|Framed]`,
  `banner`,
].join("\n")
const page = (o: { menu?: boolean; upload?: boolean }) => (format: string) => format === "compact" ? compact(o) : verbose(o)
let n = 0
const scope = () => `interactive|false|${n++}`

describe("new tree lines across formats", () => {
  test("no earlier read: nothing to compare with", () => {
    expect(newTreeLines(scope(), "verbose", verbose())).toBeNull()
  })

  test("same format: a line is new when its text is", () => {
    const s = scope()
    newTreeLines(s, "verbose", verbose())
    expect(newTreeLines(s, "verbose", verbose({ menu: true }), page({ menu: true }))).toEqual([`[e9] menuitem "Delete"`])
    expect(newTreeLines(s, "verbose", verbose({ menu: true }), page({ menu: true }))).toEqual([])
  })

  test("compact open, then a verbose read with nothing changed: no new lines, and not the whole tree", () => {
    const s = scope()
    newTreeLines(s, "compact", compact())
    expect(newTreeLines(s, "verbose", verbose(), page({}))).toEqual([])
  })

  test("compact open, then a verbose read that revealed a control: that control, in verbose", () => {
    const s = scope()
    newTreeLines(s, "compact", compact())
    expect(newTreeLines(s, "verbose", verbose({ menu: true }), page({ menu: true }))).toEqual([`[e9] menuitem "Delete"`])
  })

  test("the reverse: verbose first, compact after", () => {
    const s = scope()
    newTreeLines(s, "verbose", verbose())
    expect(newTreeLines(s, "compact", compact({ menu: true }), page({ menu: true }))).toEqual([`>>[e9|menuitem|Delete]`])
  })

  test("an existing ref whose line changed is reported across formats too", () => {
    const s = scope()
    newTreeLines(s, "compact", compact())
    expect(newTreeLines(s, "verbose", verbose({ upload: true }), page({ upload: true }))).toEqual([`[e2] button "Open menu" upload-target`])
  })

  test("alternating formats: a menu left open is not new again, a reopened one is", () => {
    const s = scope()
    newTreeLines(s, "compact", compact())                                                                   // menu closed
    expect(newTreeLines(s, "verbose", verbose({ menu: true }), page({ menu: true }))).toHaveLength(1)        // opened
    expect(newTreeLines(s, "compact", compact({ menu: true }), page({ menu: true }))).toEqual([])            // still open
    expect(newTreeLines(s, "verbose", verbose(), page({}))).toEqual([])                                      // closed
    expect(newTreeLines(s, "compact", compact({ menu: true }), page({ menu: true }))).toEqual([`>>[e9|menuitem|Delete]`]) // reopened
  })

  test("another filter or viewport is another scope", () => {
    newTreeLines("interactive|false|x", "compact", compact())
    expect(newTreeLines("all|false|x", "verbose", verbose(), page({}))).toBeNull()
    expect(newTreeLines("interactive|true|x", "verbose", verbose(), page({}))).toBeNull()
  })

  test("an extension without the renderer falls back to no baseline", () => {
    const s = scope()
    newTreeLines(s, "compact", compact())
    expect(newTreeLines(s, "verbose", verbose())).toBeNull()
  })
})

// The content script itself, in a child: importing it here would leave its listeners in the shared test DOM.
describe("the read before act used other settings", () => {
  test("a styled or shallower read lists nothing unchanged as new, nor a control that only changed color; an added one is listed", () => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      const { GlobalRegistrator } = await import("@happy-dom/global-registrator")
      GlobalRegistrator.register()
      const listeners = []
      globalThis.chrome = { runtime: { id: "x", getURL: p => p, sendMessage: async () => ({}), connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }), onMessage: { addListener: f => listeners.push(f) } }, storage: { local: { get: async () => ({}), set: async () => {} } } }
      const { makeRoot } = await import("./test/helpers/layout")
      await import("./extension/src/content.ts")
      const send = action => new Promise(ok => { for (const f of listeners) if (f({ type: "execute_action", action }, {}, ok) === true) return })
      const act = { type: "get_a11y_tree", depth: 15, filter: "interactive" }
      const html = '<button id="top">Top</button><main><nav aria-label="Rows"><button>Deep one</button></nav></main>'
      const out = {}
      for (const [name, first] of Object.entries({ same: {}, styled: { includeStyle: true }, shallow: { depth: 1 }, deeper: { depth: 30 }, styledCompact: { includeStyle: true, treeFormat: "compact" }, shallowCompact: { depth: 1, treeFormat: "compact" } })) {
        makeRoot(html)
        await send({ ...act, ...first })
        const untouched = (await send(act)).treeAdded
        makeRoot(html)
        await send({ ...act, ...first })
        document.getElementById("top").style.color = "red"
        const recolored = (await send(act)).treeAdded
        await send({ ...act, ...first })
        document.body.insertAdjacentHTML("beforeend", "<button>Fresh</button>")
        const fresh = document.body.lastElementChild
        Object.defineProperty(fresh, "offsetParent", { value: document.body })
        fresh.getBoundingClientRect = () => new DOMRect(0, 0, 200, 46)
        out[name] = { untouched, recolored, added: (await send(act)).treeAdded.map(l => l.replace(/e\\d+/, "eN")) }
      }
      console.log(JSON.stringify(out))
      process.exit(0)
    `], { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 45_000 })
    const err = child.stderr.toString()
    expect(child.exitCode, err).toBe(0)
    const seen = JSON.parse(child.stdout.toString())
    for (const name of ["same", "styled", "shallow", "deeper", "styledCompact", "shallowCompact"]) {
      expect(seen[name], name).toEqual({ untouched: [], recolored: [], added: [`[eN] button "Fresh"`] })
    }
  }, 60_000)
})

// The page draws the button below the depth the first read asked for. It must not make act say that nothing changed.
describe("a control revealed below the depth of the read before act", () => {
  test("it is listed, alone: not the nested controls that were there all along, and not a diff line for them", () => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      const { GlobalRegistrator } = await import("@happy-dom/global-registrator")
      GlobalRegistrator.register()
      const listeners = []
      globalThis.chrome = { runtime: { id: "x", getURL: p => p, sendMessage: async () => ({}), connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} }), onMessage: { addListener: f => listeners.push(f) } }, storage: { local: { get: async () => ({}), set: async () => {} } } }
      const { makeRoot } = await import("./test/helpers/layout")
      await import("./extension/src/content.ts")
      const { formatActOutput } = await import("./cli/commands/compound.ts")
      const send = action => new Promise(ok => { for (const f of listeners) if (f({ type: "execute_action", action }, {}, ok) === true) return })
      const act = { type: "get_a11y_tree", depth: 15, filter: "interactive" }
      const html = '<button>More</button><main><nav aria-label="Rows"><section aria-label="Row"><button>Edit</button><button id="del" aria-label="Delete" style="display:none"></button></section></nav></main>'
      const out = {}
      for (const [name, first] of Object.entries({ depth1: { depth: 1 }, depth1compact: { depth: 1, treeFormat: "compact" }, depth2: { depth: 2 }, depth1styled: { depth: 1, includeStyle: true }, full: {} })) {
        for (const reveal of [true, false]) {
          makeRoot(html)
          const printed = (await send({ ...act, ...first })).data
          if (reveal) document.getElementById("del").style.display = ""
          // The order act asks in.
          const diffResult = await send({ type: "diff" })
          const read = await send(act)
          const text = formatActOutput({ treeData: read.data, diffResult, textContent: "", submit: false, wantTree: false, treeAdded: read.treeAdded })
          out[name + (reveal ? " revealed" : " untouched")] = { printedNested: /Edit/.test(printed), text: text.replace(/e\\d+/g, "eN") }
        }
      }
      console.log(JSON.stringify(out))
      process.exit(0)
    `], { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 45_000, env: { ...process.env, INTERCEPTOR_NO_SKILLS_HINT: "1" } })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    const seen = JSON.parse(child.stdout.toString()) as Record<string, { printedNested: boolean; text: string }>
    const same = "\n\n(same page: refs from your last read still work; pass --tree for the whole tree)"
    for (const name of ["depth1", "depth1compact", "depth2", "depth1styled", "full"]) {
      // The premise: only the full read printed the nested controls.
      expect(seen[`${name} revealed`].printedNested, name).toBe(name === "full")
      expect(seen[`${name} revealed`].text, name).toBe(`--- changes ---\nnew on the page:\n  [eN] button "Delete"${same}`)
      expect(seen[`${name} untouched`].text, name).toBe(`--- changes ---\nno visible changes${same}`)
    }
  }, 60_000)
})

describe("act output with compact lines", () => {
  const diff = (changed: string[]) => ({ success: true, data: { changes: changed.length, added: [], removed: [], changed } })
  test("a ref the diff already lists as changed is not listed again as new, at any depth", () => {
    const out = formatActOutput({
      treeData: "", diffResult: diff([`~ e2 states: collapsed → expanded`]), textContent: "", submit: false, wantTree: false,
      treeAdded: [`>[e2|button|Open menu|expanded=true]`, `>>[e9|menuitem|Delete]`],
    })
    expect(out).toContain("new on the page:")
    expect(out).toContain(">>[e9|menuitem|Delete]")
    expect(out).not.toContain(">[e2|button|Open menu|expanded=true]")
  })
  // A click that opens a menu and reveals a file input: the ref's state changed, and its line now says how to upload.
  test("a changed ref whose line gains an upload target keeps that line, in both formats", () => {
    const c = formatActOutput({
      treeData: "", diffResult: diff([`~ e2 states: collapsed → expanded`]), textContent: "", submit: false, wantTree: false,
      treeAdded: [`>[e2|button|Attach|expanded=true|upload]`, `>[e4|button|Other|expanded=true]`],
    })
    expect(c).toContain(">[e2|button|Attach|expanded=true|upload]")
    expect(c).toContain("[e4|button|Other")
    const d = formatActOutput({
      treeData: "", diffResult: diff([`~ e2 states: collapsed → expanded`, `~ e4 states: collapsed → expanded`]), textContent: "", submit: false, wantTree: false,
      treeAdded: [`>[e2|button|Attach|expanded=true|upload]`, `>[e4|button|Other|expanded=true]`],
    })
    expect(d).toContain(">[e2|button|Attach|expanded=true|upload]")
    expect(d).not.toContain("[e4|button|Other")
    const v = formatActOutput({
      treeData: "", diffResult: diff([`~ e2 states: collapsed → expanded`]), textContent: "", submit: false, wantTree: false,
      treeAdded: [`[e2] button "Attach" expanded upload="interceptor upload e2 <path>"`],
    })
    expect(v).toContain(`upload="interceptor upload e2 <path>"`)
  })
  test("no comparable read still prints the tree, as before", () => {
    const out = formatActOutput({ treeData: "[e1] link \"Home\"", diffResult: diff([]), textContent: "", submit: false, wantTree: false, treeAdded: undefined })
    expect(out.startsWith("[e1] link")).toBe(true)
  })
  test("an empty comparison prints the short form", () => {
    const out = formatActOutput({ treeData: "[e1] link \"Home\"", diffResult: diff([]), textContent: "", submit: false, wantTree: false, treeAdded: [] })
    expect(out).not.toContain("[e1] link")
    expect(out).toContain("(same page: refs from your last read still work; pass --tree for the whole tree)")
  })
})

describe("tree --tree-format", () => {
  test("compact reaches the page; verbose and no flag send nothing new", () => {
    expect(parseStateCommand(["tree", "--tree-format", "compact"])).toMatchObject({ type: "get_a11y_tree", treeFormat: "compact" })
    expect(parseStateCommand(["tree", "--tree-format", "verbose"])).not.toHaveProperty("treeFormat")
    expect(parseStateCommand(["tree"])).toEqual({ type: "get_a11y_tree", depth: 15, filter: "interactive", maxChars: 50000 })
  })
  test("another value is refused, and --native is untouched", () => {
    expect(() => parseStateCommand(["tree", "--tree-format", "tiny"])).toThrow("compact or verbose")
    expect(parseStateCommand(["tree", "--native"])).toEqual({ type: "cdp_tree", depth: undefined })
  })
  test("the flag's value is not read as a positional on tree, act or inspect", () => {
    for (const cmd of ["tree", "inspect"]) expect(normalizeArgsSplit([cmd, "--tree-format", "compact"]).positionalCount).toBe(0)
    const act = normalizeArgsSplit(["act", "e5", "--tree-format", "compact"])
    expect(act.argv.slice(0, act.positionalCount + 1)).toEqual(["act", "e5"])
  })
})
