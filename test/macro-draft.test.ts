import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deleteDraft, draftPath, readDraft, saveDraft, writeDraft, type Draft } from "../cli/macro/draft"

test("a delayed draft update cannot undo discard or affect a later recording", () => {
  const data = fs.mkdtempSync(join(tmpdir(), "macro-draft-"))
  const previous = process.env.INTERCEPTOR_DATA_DIR
  const previousMacros = process.env.INTERCEPTOR_MACROS_DIR
  process.env.INTERCEPTOR_DATA_DIR = data
  process.env.INTERCEPTOR_MACROS_DIR = join(data, "macros")
  try {
    const old: Draft = {
      id: "r01234567", title: "First", app: "Test", source: "tab", keep: "steps", seconds: 1, by: "rules",
      steps: [{ n: 1, label: "Open details", ask: false }],
      text: '# Macro: recording\n\ninterceptor click "button:Details"\n',
    }
    const fresh = { ...old, id: "r12345678", title: "Second" }
    expect(writeDraft(old)).toBe(true)

    const rename = fs.renameSync
    let discardedDuringUpdate = false
    const beforeRename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === draftPath(old.id)) {
        discardedDuringUpdate = true
        deleteDraft(old.id, true)
        expect(fs.existsSync(draftPath(old.id))).toBe(false)
        expect(writeDraft(fresh)).toBe(true)
      }
      rename(from, to)
    })
    let updated: boolean
    try {
      updated = writeDraft({ ...old, title: "Late first" }, true)
    } finally {
      beforeRename.mockRestore()
    }

    expect(discardedDuringUpdate).toBe(true)
    expect(updated).toBe(false)
    expect(fs.existsSync(draftPath(old.id))).toBe(false)
    expect(readDraft(fresh.id).title).toBe("Second")
    expect(writeDraft({ ...fresh, title: "Renamed second" }, true)).toBe(true)
    expect(readDraft(fresh.id).title).toBe("Renamed second")
    expect(saveDraft(readDraft(fresh.id), "second", {}, false).name).toBe("second")
    expect(fs.existsSync(join(data, "macros", "second.plan"))).toBe(true)
    expect(fs.readdirSync(join(data, "drafts"))).toEqual([])
    expect(fs.readdirSync(join(data, "draft-updates"))).toEqual([])

    const legacy = { ...old, id: "r23456789", title: "Older recording" }
    fs.writeFileSync(draftPath(legacy.id), JSON.stringify(legacy))
    expect(writeDraft({ ...legacy, title: "Late words" }, true)).toBe(false)
    expect(readDraft(legacy.id).title).toBe("Older recording")
    expect(saveDraft(readDraft(legacy.id), "older-recording", {}, false).name).toBe("older-recording")
    expect(fs.existsSync(draftPath(legacy.id))).toBe(false)
  } finally {
    if (previous === undefined) delete process.env.INTERCEPTOR_DATA_DIR
    else process.env.INTERCEPTOR_DATA_DIR = previous
    if (previousMacros === undefined) delete process.env.INTERCEPTOR_MACROS_DIR
    else process.env.INTERCEPTOR_MACROS_DIR = previousMacros
    fs.rmSync(data, { recursive: true, force: true })
  }
})
