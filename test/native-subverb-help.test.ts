// `macos <sub> --help` prints that sub-verb, not the whole macOS page.
import { expect, test } from "bun:test"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { IOS_AUTOMATION_OPS } from "../shared/ios-automation"
import { desktopFamilyUnavailable, hostDesktopOs } from "../shared/desktop-support"

const cli = join(import.meta.dir, "..", "cli", "index.ts")
const run = (...args: string[]) => Bun.spawnSync([process.execPath, cli, ...args], { env: { ...process.env, INTERCEPTOR_ALL_SURFACES: "1" } }).stdout.toString()

test("macos click --help is the click slice", () => {
  const out = run("macos", "click", "--help")
  expect(out).toContain("interceptor macos click — usage")
  expect(out).not.toContain("interceptor macos tree")
  expect(out.length).toBeLessThan(2000)
})

test("bare macos --help still prints the whole page", () => {
  expect(run("macos", "--help").length).toBeGreaterThan(5000)
})

test.each(["macos", "desktop", "ios"])("%s topics include all first-level dispatcher verbs", surface => {
  const source = (name: string) => readFileSync(join(import.meta.dir, "../cli/commands", name + ".ts"), "utf8")
  const src = source(surface === "ios" ? "ios" : "macos")
  const verbs = [...src.matchAll(/^    case "([\w-]+)":/gm)].map(m => m[1])
  if (surface === "ios") {
    for (const group of src.matchAll(/const IOS_\w+_SUBCOMMANDS = new Set\(\[([^\]]+)/g)) {
      verbs.push(...[...group[1].matchAll(/"([^"]+)"/g)].map(m => m[1]))
    }
    verbs.push(...IOS_AUTOMATION_OPS, "web", "help")
  } else {
    verbs.push("cdp", "runtime")
    if (surface === "desktop") verbs.push("status", "capabilities", "providers")
  }
  const os = hostDesktopOs()
  const page = run("help", surface)
  const names = new Set([...page.matchAll(new RegExp("^\\s*interceptor " + surface + " ([a-z][a-z|-]*)", "gm"))].flatMap(m => m[1].split("|")))
  expect(verbs.filter(v => !(os && surface === "desktop" && desktopFamilyUnavailable(v, os)) && !names.has(v))).toEqual([])
})
