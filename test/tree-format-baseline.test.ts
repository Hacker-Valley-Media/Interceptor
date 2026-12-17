// act after a read in the other tree format still has something to compare with.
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
