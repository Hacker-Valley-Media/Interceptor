// What the CLI loads before it knows which command was given. Every command pays for it, and a system module costs more than
// it looks: node:http alone takes about 6 ms of a start of 45. A module only some commands need is loaded where it is used.
import { expect, test } from "bun:test"
import { join } from "node:path"

test("the CLI starts with these system modules and no others", async () => {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "../cli/index.ts")], target: "bun" })
  const code = await built.outputs.find(o => o.kind === "entry-point")!.text()
  const loaded = new Set([...code.matchAll(/^import [^\n]* from "([^"\n]+)";?$/gm)].map(m => m[1].replace(/^(?:node|bun):/, "")))
  expect([...loaded].sort()).toEqual(["child_process", "crypto", "fs", "net", "os", "path", "stream", "util"])
}, 30_000)
