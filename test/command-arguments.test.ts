import { expect, test } from "bun:test"
import { parseActionsCommand } from "../cli/commands/actions"
import { parseBrowserCommand } from "../cli/commands/browser"
import { normalizeArgsSplit } from "../cli/normalize"
import { macroBed } from "./helpers/macro-bed"
import { captureShell } from "./helpers/shell-capture"

function rejects(args: string[], message: string) {
  const result = captureShell(process.execPath, ["-e", `
    import { normalizeArgsSplit } from "./cli/normalize"
    import { parseActionsCommand } from "./cli/commands/actions"
    const { argv, positionalCount } = normalizeArgsSplit(${JSON.stringify(args)})
    parseActionsCommand(argv, positionalCount)
  `])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(message)
  expect(result.stderr).not.toContain("TypeError")
}

test("type rejects both credential sources in either order", () => {
  rejects(["type", "e1", "--secret", "work", "--browser-login", "example.com"], "mutually exclusive")
  rejects(["type", "e1", "--browser-login=example.com", "--secret=work", "--trusted"], "mutually exclusive")
})

test("pointer actions require two finite coordinates for each supplied flag", () => {
  for (const [verb, flag] of [["click", "--at"], ["hover", "--from"], ["drag", "--from"], ["drag", "--to"]]) {
    for (const value of [[], ["1,foo"], [",2"], ["1,2,3"], ["Infinity,1"]]) {
      rejects([verb, "e1", flag, ...value], `${flag} requires`)
    }
  }
  expect(parseActionsCommand(["click", "e1", "--at", "0,-1.5"])).toMatchObject({ x: 0, y: -1.5 })
  expect(parseActionsCommand(["drag", "e1", "--from", "1,2", "--to", "3,4"]))
    .toMatchObject({ fromX: 1, fromY: 2, toX: 3, toY: 4 })
})

test("browser creds normalizes filters before choosing the verb", () => {
  const parse = (...args: string[]) => parseBrowserCommand(normalizeArgsSplit(["browser", "creds", ...args]).argv)
  expect(parse("list", "--host=github.com", "--browser=chrome"))
    .toEqual({ type: "browser_creds", sub: "list", host: "github.com", browser: "chrome" })
  expect(parse("--browser", "chrome", "status")).toEqual({ type: "browser_creds", sub: "status", browser: "chrome" })
  expect(() => parse("--hots=github.com")).toThrow("unknown flag")
})

test("a macro's flags are read with = as with a space, and before the subcommand as after it", () => {
  const words = (...args: string[]) => normalizeArgsSplit(["macro", ...args]).argv
  const plain = ["macro", "run", "expenses", "--url", "https://a.test/?x=1", "--set", "note=--fast", "--here"]
  for (const same of [plain.slice(1), ["run", "expenses", "--url=https://a.test/?x=1", "--set=note=--fast", "--here"], ["--url=https://a.test/?x=1", "--set", "note=--fast", "--here", "run", "expenses"]]) expect(words(...same)).toEqual(plain)
  expect(() => words("--hear", "run", "x")).toThrow("unknown flag '--hear' for 'macro'")
  expect(() => words("run", "x", "--here=yes")).toThrow("does not take a value")
})

test("select takes one choice or several, and a choice that looks like a flag behind --", () => {
  const parse = (...args: string[]) => { const { argv, positionalCount } = normalizeArgsSplit(["select", ...args]); return parseActionsCommand(argv, positionalCount) }
  expect(parse("e1", "New York")).toMatchObject({ type: "select_option", ref: "e1", value: "New York" })
  expect(parse("listbox:Teams", "a", "b")).toEqual({ type: "select_options", semantic: { role: "listbox", name: "Teams" }, values: ["a", "b"] })
  expect(parse("e1", "--", "-1", "--all")).toMatchObject({ values: ["-1", "--all"] })
})

test("keys --times takes a whole number from 1 to 100, and each press is answered before the next is sent", async () => {
  for (const times of [["0"], ["101"], ["-1"], ["1.5"], ["many"], []]) rejects(["keys", "ArrowDown", "--times", ...times], times.length ? "nothing was pressed" : "--times")
  const bed = await macroBed()
  try {
    let under = 0, most = 0, pressed = 0
    bed.page.also = a => a.type !== "send_keys" ? undefined : (async () => {
      expect(a).toEqual({ type: "send_keys", keys: "ArrowDown", group: "presses" })
      most = Math.max(most, ++under)
      await Bun.sleep(20)
      under--
      return ++pressed > 5 ? { success: false, error: "the page went away" } : { success: true, tabId: 7 }
    })()
    const keys = (...more: string[]) => bed.cli(["keys", "ArrowDown", ...more, "--context", "macro-bed", "--group", "presses"])
    expect(await keys("--times", "3")).toMatchObject({ code: 0, out: "ok\n" })
    expect([pressed, most]).toEqual([3, 1])
    expect((await keys()).code).toBe(0)
    const failed = await keys("--times=4")
    expect([failed.code, pressed]).toEqual([1, 6])
    expect(failed.all).toContain("the page went away (1 of 4 presses were sent before)")
    // Another action with a field of that name is one action, and keeps it.
    const got: unknown[] = []
    bed.page.also = a => a.type === "scroll" ? (got.push(a), { success: true }) : undefined
    expect((await bed.cli(["raw", JSON.stringify({ type: "scroll", direction: "down", times: 4 }), "--context", "macro-bed", "--group", "presses"])).code).toBe(0)
    expect(got).toEqual([{ type: "scroll", direction: "down", times: 4, group: "presses" }])
  } finally { await bed.close() }
}, 40_000)
