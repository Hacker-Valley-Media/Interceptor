import { expect, test } from "bun:test"
import { parseActionsCommand } from "../cli/commands/actions"
import { parseBrowserCommand } from "../cli/commands/browser"
import { normalizeArgsSplit } from "../cli/normalize"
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
