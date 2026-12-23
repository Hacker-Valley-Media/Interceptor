// Uninstalling removes Interceptor's own files and keeps what the person made.
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { keepRecord, RecordWriter, verifyRecord } from "../cli/macro/sealed-records"

const script = readFileSync(join(import.meta.dir, "../scripts/uninstall.sh"), "utf8")
const remove = /^remove_user_folder\(\) \{[\s\S]*?^\}/m.exec(script)![0]

function uninstall(files: string[]): { left: string[]; said: string; dir: string } {
  const home = mkdtempSync(join(tmpdir(), "interceptor uninstall-")), dir = join(home, ".interceptor")
  for (const f of files) { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), "x") }
  const r = Bun.spawnSync(["/bin/bash", "-euo", "pipefail", "-c", `${remove}\nremove_user_folder "$1"`, "_", dir])
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  const left = existsSync(dir) ? readdirSync(dir).sort() : []
  rmSync(home, { recursive: true, force: true })
  return { left, said: r.stdout.toString(), dir }
}

test.skipIf(process.platform === "win32")("macros, records and saved proofs stay, everything else goes, and the person is told where they are", () => {
  const { left, said, dir } = uninstall(["macros/a.plan", "records/r1/manifest.json", "proof/r1.zip", "guide/index.html", "live.json", ".state"])
  expect(left).toEqual(["macros", "proof", "records"])
  expect(said).toContain(`macros records proof in ${dir}`)
})

test.skipIf(process.platform === "win32")("a folder with neither is removed whole, also when their folders are there but empty", () => {
  expect(uninstall(["guide/index.html"]).left).toEqual([])
  const home = mkdtempSync(join(tmpdir(), "interceptor-uninstall-")), dir = join(home, ".interceptor")
  mkdirSync(join(dir, "macros"), { recursive: true })
  Bun.spawnSync(["/bin/bash", "-euo", "pipefail", "-c", `${remove}\nremove_user_folder "$1"`, "_", dir])
  expect(existsSync(dir)).toBe(false)
  rmSync(home, { recursive: true, force: true })
})

test.skipIf(process.platform === "win32")("a folder that is a link to one kept elsewhere loses the link and nothing else", () => {
  const home = mkdtempSync(join(tmpdir(), "interceptor-uninstall-")), dir = join(home, ".interceptor"), elsewhere = join(home, "dotfiles")
  for (const f of ["macros/a.plan", "notes.txt"]) { mkdirSync(join(elsewhere, f, ".."), { recursive: true }); writeFileSync(join(elsewhere, f), "x") }
  symlinkSync(elsewhere, dir)
  expect(Bun.spawnSync(["/bin/bash", "-euo", "pipefail", "-c", `${remove}\nremove_user_folder "$1"`, "_", dir]).exitCode).toBe(0)
  expect(existsSync(dir)).toBe(false)
  expect(readdirSync(elsewhere).sort()).toEqual(["macros", "notes.txt"])
  rmSync(home, { recursive: true, force: true })
})

test("the script removes the folder no other way", () => {
  expect(script).toContain('remove_user_folder "$USER_HOME/.interceptor"')
  expect(script).not.toMatch(/rm -rf[^\n]*\.interceptor"/)
})

test.skipIf(process.platform === "win32")("a kept record still verifies, and can still be kept, after an uninstall and a reinstall", () => {
  const home = mkdtempSync(join(tmpdir(), "interceptor-uninstall-")), dir = join(home, ".interceptor")
  const before = process.env.INTERCEPTOR_DATA_DIR
  process.env.INTERCEPTOR_DATA_DIR = dir
  try {
    const w = RecordWriter.open({ kind: "run", macro: "expense", title: "Expense", text: "", level: "steps" })
    w.addStep({ n: 1, at: "", label: "Choose Meals", command: 'click "button:Meals"' })
    const { id } = w.seal({ result: "done" })
    writeFileSync(join(dir, "config.json"), "{}")
    const r = Bun.spawnSync(["/bin/bash", "-euo", "pipefail", "-c", `${remove}\nremove_user_folder "$1"`, "_", dir])
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    expect(existsSync(join(dir, "config.json"))).toBe(false)
    expect(verifyRecord(id)).toMatchObject({ ok: true, changed: [] })
    expect(keepRecord(id)).toEqual({ id, kept: true })
  } finally {
    if (before === undefined) delete process.env.INTERCEPTOR_DATA_DIR; else process.env.INTERCEPTOR_DATA_DIR = before
    rmSync(home, { recursive: true, force: true })
  }
})
