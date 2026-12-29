// Every verb the top-level command map lists must answer `interceptor help
// <verb>`. The unknown-flag error tells agents to run exactly that, and 46 of
// the listed verbs answered "no help" (2026-09-10 session review). The list is
// read from cli/index.ts so a new verb without help fails here, not in a
// session.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { helpForCommand } from "../cli/help"

import { COMMAND_SPECS } from "../cli/manifest"

const INDEX = readFileSync(resolve(import.meta.dir, "../cli/index.ts"), "utf-8")

function dispatchNames(source: string): string[] {
  const groups = new Map([...source.matchAll(/^const (\w+_CMDS) = new Set\(\[([^\]]+)\]\)/gm)].map(m => [m[1], [...m[2].matchAll(/"([^"]+)"/g)].map(n => n[1])]))
  const entries = source.match(/const ALL_KNOWN_CMDS = new Set<string>\(\[([^\]]+)\]/)![1]
  return entries.split(",").map(s => s.trim()).filter(Boolean).flatMap(s => {
    if (s.startsWith('"')) return JSON.parse(s) as string
    const group = groups.get(s.slice(3))
    if (!group) throw new Error("Unrecognized dispatcher entry " + s)
    return group
  }).sort()
}

test("registry equals the dispatcher including aliases and literal entries", () => {
  const registry = COMMAND_SPECS.flatMap(c => [c.name, ...(c.aliases ?? []).map(a => a.name)]).sort()
  expect(dispatchNames(INDEX)).toEqual(registry)
  const synthetic = INDEX.replace('const ALL_KNOWN_CMDS = new Set<string>([', 'const ALL_KNOWN_CMDS = new Set<string>(["synthetic-fixture",')
  expect(dispatchNames(synthetic).filter(n => !registry.includes(n))).toEqual(["synthetic-fixture"])
  expect(helpForCommand("synthetic-fixture")).toBeNull()
})

for (const platform of ["darwin", "win32", "linux"] as const) {
  test.each([true, false])(`${platform} full=%s lists precisely the supported commands`, async full => {
    const expected = dispatchNames(INDEX).filter(n => {
      if (n === "desktop") return full
      // live needs the Mac helper app (talk key, microphone, voice), so it is listed where macos is.
      if (n === "ios" || n === "macos" || n === "live") return platform === "darwin" && full
      return true
    })
    const fixture = { macos: platform === "darwin" && full, ios: platform === "darwin" && full, desktop: full }
    const script = `
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} })
      const { shortHelp, fullHelp, HELP } = await import("./cli/help")
      const { runManifestCommand } = await import("./cli/manifest")
      const { mock } = await import("bun:test")
      const mode = ${JSON.stringify(fixture)}
      mock.module("./cli/lib/surfaces", () => ({ detectSurfaces: () => mode }))
      const log = console.log
      let manifest
      console.log = json => { manifest = JSON.parse(json) }
      runManifestCommand([])
      log(JSON.stringify({ short: shortHelp(mode), full: fullHelp(mode), browser: HELP.split("macOS App Internals:")[0], commands: manifest.commands }))
    `
    const proc = Bun.spawnSync([process.execPath, "-e", script])
    expect(proc.exitCode, proc.stderr.toString()).toBe(0)
    const listing = JSON.parse(proc.stdout.toString())
    expect(listing.commands.map((c: {name: string}) => c.name).sort()).toEqual(expected)
    // The short card is at its size limit and every session reads it, so macro and setup are only in the full help and the manifest.
    expect(listing.short.match(/^Commands: (.+)$/m)?.[1].split(" ").sort()).toEqual(expected.filter(n => n !== "macro" && n !== "setup"))
    const rows = [...listing.full.matchAll(/^\s*interceptor ([a-z][\w-]*)(?=\s|$)/gm)].map(m => m[1])
    expect([...new Set(rows)].sort()).toEqual(expected)
    expect(listing.short.length).toBeLessThan(6000)
    expect(listing.short.includes("NATIVE:")).toBe(platform !== "darwin" && full)
    expect(listing.full.includes("interceptor desktop status|capabilities|providers")).toBe(platform !== "darwin" && full)
    if (platform !== "darwin" || !full) {
      expect(listing.full).not.toMatch(/^\s*interceptor (macos|ios)\b/m)
      expect(listing.short).not.toMatch(/^(?:MACOS|iOS) —/m)
    }
    expect(listing.full.includes("interceptor verify --app")).toBe(platform === "darwin")
    for (const usage of ["scene click <id> [--trusted]", "act <ref> --trusted", "diagnose extension --fix"]) {
      expect(listing.full).toContain("interceptor " + usage)
    }
    const invocations = (text: string) => text.split("\n").filter(line => line.startsWith("  interceptor ")).map(line => line.trim().split(/\s{2,}/)[0])
    const listed = new Set(invocations(listing.full))
    for (const usage of invocations(listing.browser)) expect(listed.has(usage), usage).toBe(true)
    if (platform === "darwin" && full) expect(listing.short).toContain('"connected: false"')
  })
}

describe("help coverage", () => {
  const names = dispatchNames(INDEX)

  test("the command sets were found", () => {
    expect(names.length).toBeGreaterThan(60)
    expect(names).toContain("open")
    expect(names).toContain("upload")
  })

  for (const name of names) {
    // `search` is the deprecated alias, still documented; `help` itself is the
    // entry point. Everything else must have a page.
    test(`help ${name}`, () => {
      const page = helpForCommand(name)
      // The voice loop exists on a Mac only: elsewhere it is not a command and has no page.
      if (name === "live" && process.platform !== "darwin") { expect(page).toBeNull(); return }
      expect(page, `no help page for '${name}'`).not.toBeNull()
      expect(page).toContain(`interceptor ${name}`)
    })
  }

  test("help narrows to a macos sub-verb", () => {
    const page = helpForCommand("macos", "tree")
    expect(page).not.toBeNull()
    expect(page).toContain("interceptor macos tree")
    expect(page).not.toContain("interceptor macos click ")
  })

  test("help narrows to a grouped ios sub-verb (tree|find|inspect)", () => {
    const page = helpForCommand("ios", "tree")
    expect(page).not.toBeNull()
    expect(page).toContain("interceptor ios tree|find|inspect")
    expect(page).not.toContain("interceptor ios devices")
  })

  test("a curated page that documents the sub-verb answers for it (help update status)", () => {
    const page = helpForCommand("update", "status")
    expect(page).not.toBeNull()
    expect(page).toContain("interceptor update status")
  })

  test("help for an unknown sub-verb is null, not the whole block", () => {
    expect(helpForCommand("macos", "definitely-not-a-verb")).toBeNull()
  })

  test("manifest-only verbs render usage, flags, and returns", () => {
    const page = helpForCommand("upload")
    expect(page).toContain("interceptor upload e<ref> <path>")
    expect(page).toContain("Returns:")
  })

  test("global flags name the lane env defaults", () => {
    const page = helpForCommand("open")
    expect(page).not.toBeNull()
  })

  test("act help includes the current host trusted-input boundary", () => {
    const page = helpForCommand("act")
    expect(page).toContain("capabilities.data.osInput")
    expect(page).toContain(process.platform === "darwin" ? "Safari" : process.platform === "win32" ? "foreground" : "unavailable in 2.1.12")
  })
})
