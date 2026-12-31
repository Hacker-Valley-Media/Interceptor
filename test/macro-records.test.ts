// Sealed records of macro runs: what is written, what is masked, and that every kind of change shows.
// Everything happens in temporary folders through INTERCEPTOR_DATA_DIR.
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { basename, join } from "node:path"
import { captureShell } from "./helpers/shell-capture"
import { runRecordsCommand } from "../cli/macro/records"
import { VERSION } from "../cli/version"
import {
  cleanup, exportRecord, keepRecord, listRecords, maskSecrets, maskUrl, readRecord, RecordWriter, recordsDir, sealLeftovers, stamp, verifyRecord, type StepEntry,
} from "../cli/macro/sealed-records"
import { readZip, writeZip } from "../shared/zip"

const TEMP = mkdtempSync(join(tmpdir(), "interceptor-records-"))
const before = process.env.INTERCEPTOR_DATA_DIR
let DATA = ""
let folders = 0
function newComputer(): string {
  DATA = join(TEMP, String(++folders))
  process.env.INTERCEPTOR_DATA_DIR = DATA
  return DATA
}
beforeEach(() => { newComputer() })
afterAll(() => {
  if (before === undefined) delete process.env.INTERCEPTOR_DATA_DIR
  else process.env.INTERCEPTOR_DATA_DIR = before
  rmSync(TEMP, { recursive: true, force: true })
})

const DAY = 86_400_000
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")

function write(o: { ago?: number; steps?: number; step?: Partial<StepEntry>; video?: boolean; macro?: string; claim?: string } = {}): { id: string; dir: string } {
  let at = Date.now() - (o.ago ?? 0) * DAY
  const w = RecordWriter.open({ kind: "run", macro: o.macro ?? "file-weekly-expenses", title: "File weekly expenses", text: "# Macro: file-weekly-expenses\ninterceptor click \"button:Submit\"\n", level: o.video ? "video" : "pictures", agent: "Claude Code", app: "Harbor", now: () => new Date(at) })
  for (let n = 1; n <= (o.steps ?? 3); n++) {
    at += 1000
    writeFileSync(w.picturePath(n, "png"), Buffer.concat([PNG, Buffer.from([n])]))
    w.addStep({ n, at: new Date(at).toISOString(), label: `Step number ${n}`, command: `click "button:${n}"`, where: "https://harbor.example/expenses/new", code: 0, ms: 420, answer: "clicked", net: [{ method: "POST", url: "/api/expenses", status: 201 }], picture: { path: w.picturePath(n, "png"), kind: "window", w: 1, h: 1 }, ...o.step })
    w.addNetwork({ at: new Date(at).toISOString(), step: n, method: "POST", url: "/api/expenses", status: 201 })
  }
  if (o.video) writeFileSync(w.video({ seconds: 3, marks: [500, 1500, 2500], covered: [{ from: 1000, to: 2000 }] }), Buffer.from("not really a video"))
  return w.seal({ result: "done", confirmed: true, claim: o.claim ?? "Sent for approval. Report 2291" })
}
const manifest = (dir: string) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))
const listed = () => readFileSync(join(DATA, "records", "index.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l))
const edit = (path: string, change: (text: string) => string): void => writeFileSync(path, change(readFileSync(path, "utf8")))

describe("writing", () => {
  test("the manifest says what ran, who, when and with what, and lists every file; the id starts its hash", () => {
    const { id, dir } = write({ video: true })
    const m = manifest(dir)
    expect(m).toMatchObject({ kind: "run", macro: "file-weekly-expenses", title: "File weekly expenses", user: userInfo().username, agent: "Claude Code", app: "Harbor", level: "video", version: VERSION, result: "done", confirmed: true, claim: "Sent for approval. Report 2291", notSeen: [], steps: 3 })
    expect(m.text).toContain("interceptor click")
    expect(m.files.map((f: { path: string }) => f.path)).toEqual(["network.jsonl", "pictures/1.png", "pictures/2.png", "pictures/3.png", "steps.jsonl", "video.mp4"])
    for (const f of m.files) {
      const data = readFileSync(join(dir, f.path))
      expect([f.size, f.sha256]).toEqual([data.length, sha(data)])
    }
    const hash = sha(readFileSync(join(dir, "manifest.json")))
    expect(id).toBe(hash.slice(0, 8))
    expect(basename(dir)).toMatch(new RegExp(`^${m.start.slice(0, 10)}-\\d{6}-file-weekly-expenses-${id}$`))
    expect(listed()).toEqual([expect.objectContaining({ id, sha256: hash, folder: basename(dir) })])
    expect(readdirSync(recordsDir()).sort()).toEqual([basename(dir), "index.jsonl"])
    expect(verifyRecord(id)).toEqual({ ok: true, id, sha256: hash, checked: 7, changed: [], notes: [] })
  })

  test("two runs that did the same in the same second are two records", () => {
    const now = () => new Date("2026-12-22T10:00:00Z")
    const ids = [1, 2].map(() => RecordWriter.open({ kind: "run", macro: "m", title: "m", text: "", level: "steps", now }).seal({ result: "failed" }).id)
    expect(listRecords().records.map(r => r.id).sort()).toEqual(ids.sort())
  })

  test("every time carries its zone", () => {
    const now = new Date("2026-07-01T12:00:00.500Z")
    expect(stamp(now)).toMatch(/^2026-0\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/)
    expect(Date.parse(stamp(now))).toBe(Date.parse("2026-07-01T12:00:00Z"))
    const { dir } = write({ step: { at: "2026-07-01T12:00:00.500Z" } })
    const m = manifest(dir)
    for (const at of [m.start, m.end, m.sealedAt, readRecord(dir).steps[0].at]) expect(at).toMatch(/T\d\d:\d\d:\d\d[+-]\d\d:\d\d$/)
    expect(readRecord(dir).steps[0].at).toBe(stamp(now))
  })

  test.skipIf(process.platform === "win32")("only the person can read it, whatever the files came with", () => {
    const { dir } = write({ video: true })
    for (const d of [DATA, recordsDir(), dir, join(dir, "pictures")]) expect(statSync(d).mode & 0o777).toBe(0o700)
    for (const f of [join(DATA, "records", "index.jsonl"), ...["manifest.json", "steps.jsonl", "network.jsonl", "video.mp4", "pictures/1.png"].map(f => join(dir, f))]) expect(statSync(f).mode & 0o777).toBe(0o600)
  })

  test("a request is its method, address and status, and nothing else the caller had", () => {
    const line = { method: "POST", url: "https://a.example/x?access_token=hunter22", status: 200, headers: { cookie: "sid=hunter22" }, body: "hunter22" }
    const w = RecordWriter.open({ kind: "run", macro: "m", title: "m", text: "open https://a.example/x?access_token=hunter22", level: "steps" })
    w.addNetwork({ ...line, at: "" })
    w.addStep({ n: 1, at: "", label: "l", command: "open https://a.example/x?access_token=hunter22", where: line.url, answer: "password: hunter22", note: "token=hunter22", said: "token: hunter22", net: [line] })
    const { dir } = w.seal({ result: "done", claim: "token=hunter22" })
    for (const f of ["steps.jsonl", "network.jsonl", "manifest.json"]) expect(readFileSync(join(dir, f), "utf8")).not.toContain("hunter22")
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "network.jsonl"), "utf8")))).toEqual(["at", "method", "url", "status", "prev", "hash"])
    expect(readRecord(dir).steps[0].net).toEqual([{ method: "POST", url: "https://a.example/x?access_token=[masked]", status: 200 }])
  })

  test("an answer is cut at 2,000 characters, after it is masked", () => {
    const { dir } = write({ steps: 1, step: { answer: `${"a ".repeat(990)}password: ${"hunter22".repeat(20)} end ${"b ".repeat(900)}` } })
    const answer = readRecord(dir).steps[0].answer!
    expect(answer.length).toBe(2000)
    expect(answer).toContain("password: [masked]")
    expect(answer).not.toContain("hunter")
  })

  test("a picture or video that is not there is not claimed", () => {
    const w = RecordWriter.open({ kind: "run", macro: "m", title: "m", text: "", level: "video" })
    w.addStep({ n: 1, at: "", label: "l", command: "c", picture: { path: w.picturePath(1, "png"), kind: "window" } })
    w.addStep({ n: 2, at: "", label: "l", command: "c", picture: { path: "../../records.jsonl", kind: "window" } })
    w.video({ seconds: 3, marks: [], covered: [] })
    const r = readRecord(w.seal({ result: "done" }).id)
    expect(r.steps.map(s => [s.picture, s.note])).toEqual([[undefined, "A picture of this step could not be saved."], [undefined, "A picture of this step could not be saved."]])
    expect(r.video).toBeUndefined()
    expect(r.notSeen).toEqual(["The video could not be saved."])
  })

  test("discard deletes everything it made", () => {
    const w = RecordWriter.open({ kind: "recording", macro: "m", title: "m", text: "", level: "pictures" })
    writeFileSync(w.picturePath(1, "png"), PNG)
    w.abandon()
    expect(readdirSync(recordsDir())).toEqual([])
    expect(existsSync(join(DATA, "records", "index.jsonl"))).toBe(false)
  })
})

describe("a crash", () => {
  const crashed = (): RecordWriter => {
    const w = RecordWriter.open({ kind: "run", macro: "m", title: "m", text: "", level: "steps" })
    w.notSeen("The window was covered.")
    w.addStep({ n: 1, at: "2026-12-22T10:00:00Z", label: "One", command: "c" })
    return w
  }

  test("what was written is sealed as incomplete, without the line that was cut short; a live one is left alone", () => {
    const w = crashed()
    appendFileSync(join(w.dir, "steps.jsonl"), '{"n":2,"label":"Tw')
    expect(sealLeftovers()).toEqual([]) // this process is the writer, and it runs
    writeFileSync(join(w.dir, "open.json.tmp"), "{") // it ended while it wrote this
    const [id] = sealLeftovers(() => false)
    const r = readRecord(id)
    expect(r).toMatchObject({ result: "incomplete", confirmed: false, end: stamp(new Date("2026-12-22T10:00:00Z")) })
    expect(r.steps.map(s => s.label)).toEqual(["One"])
    expect(r.notSeen).toEqual(["The window was covered.", expect.stringContaining("stopped before this record was finished")])
    expect(verifyRecord(id).ok).toBe(true)
    expect(sealLeftovers(() => false)).toEqual([])
  })

  test("a crash between the list and the rename is finished with the same id and one line", () => {
    const { id, dir } = write()
    renameSync(dir, join(recordsDir(), "2026-12-22-100000-m-1-ab.partial"))
    expect(sealLeftovers(() => false)).toEqual([id])
    expect(listed()).toHaveLength(1)
    expect(verifyRecord(id).ok).toBe(true)
  })
})

describe("masking", () => {
  test("addresses: secret names, long random values, logins; the rest stays readable", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc-DEF_123"
    for (const [url, want] of [
      ["https://a.example/x?page=2&access_token=abc#top", "https://a.example/x?page=2&access_token=[masked]#top"],
      ["/api/x?X-Amz-Signature=ab12&X-Amz-Date=20261222", "/api/x?X-Amz-Signature=[masked]&X-Amz-Date=20261222"],
      ["https://a.example/cb?code=SplxlOBe&state=ok", "https://a.example/cb?code=[masked]&state=ok"],
      ["https://a.example/#/cb?id_token=x&a=b", "https://a.example/#/cb?id_token=[masked]&a=b"],
      ["https://maya:pw@a.example/x", "https://[masked]@a.example/x"],
      ["https://a.example/x?s=9f8e7d6c5b4a39281706f5e4d3c2b1a0", "https://a.example/x?s=[masked]"],
      ["https://a.example/x?9f8e7d6c5b4a39281706f5e4d3c2b1a0", "https://a.example/x?[masked]"],
      ["https://a.example/go?to=https%3A%2F%2Fb.example%2F%3Ftoken%3Dabc", "https://a.example/go?to=[masked]"],
      ["https://a.example/reset/9f8e7d6c5b4a39281706f5e4d3c2b1a0", "https://a.example/reset/[masked]"],
      ["https://a.example/reset/3f2504e0-4f89-41d3-9a0c-0305e82c3301", "https://a.example/reset/[masked]"],
      ["https://a.example/share/3F2504E0-4F89-41D3-9A0C-0305E82C3301", "https://a.example/share/[masked]"],
      ["https://hooks.slack.com/services/T01/B02/a1B2c3D4e5F6a1B2c3D4e5F6", "https://hooks.slack.com/services/T01/B02/[masked]"],
      [`https://a.example/s/${jwt}`, "https://a.example/s/[masked]"],
      ["data:text/plain,hunter22", "data:[masked]"],
    ]) expect(maskUrl(url)).toBe(want)
    for (const same of [
      "https://harbor.example/expenses/new?page=2&author=maya&passengers=2#top",
      "https://docs.example/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit",
      "/invoices/3f2504e0-4f89-41d3-9a0c-0305e82c3301?q=weekly-report-for-2026",
    ]) expect(maskUrl(same)).toBe(same)
  })

  /** JSON packed as text inside JSON, `depth` levels in all. */
  const packed = (o: object, depth: number): string => depth === 1 ? JSON.stringify(o) : JSON.stringify({ body: packed(o, depth - 1) })

  test("text: fields, JSON, cookie lines, bearer values and known keys; ordinary words stay", () => {
    for (const [text, want] of [
      ["password: hunter22, next", "password: [masked], next"],
      ['{"token":"a\\"b c","page":2}', '{"token":"[masked]","page":2}'],
      ['"{\\"api_key\\":\\"abc d\\"}"', '"{\\"api_key\\":\\"[masked]\\"}"'],
      // JSON in a JSON string, with a quote and with a backslash in the value.
      [JSON.stringify(JSON.stringify({ token: 'pre"suffix-stays-hidden', page: 2 })), '"{\\"token\\":\\"[masked]\\",\\"page\\":2}"'],
      [JSON.stringify(JSON.stringify({ token: "ends\\", page: 2 })), '"{\\"token\\":\\"[masked]\\",\\"page\\":2}"'],
      // Three levels deep, and two levels in the output of a step with --json, which is a level of its own.
      [packed({ row: 1, password: 'pre"suffix-stays-hidden', page: 2 }, 3), packed({ row: 1, password: "[masked]", page: 2 }, 3)],
      [JSON.stringify({ success: true, data: packed({ api_key: "abc d", page: 2 }, 2) }), JSON.stringify({ success: true, data: packed({ api_key: "[masked]", page: 2 }, 2) })],
      [packed({ cookie: "a=b; c=d", authorization: "Basic abc" }, 6), packed({ cookie: "[masked]", authorization: "[masked]" }, 6)],
      ['{\\\"token\\\":\\\"cut sho', '{\\\"token\\\":\\\"[masked]\\\"'],
      ["Cookie: a=b; c=d\nHost: x", "Cookie: [masked]\nHost: x"],
      ["Authorization: Basic abc", "Authorization: [masked]"],
      ["sent Bearer abc123def456", "sent Bearer [masked]"],
      ["key sk-abcdefghijklmnop1234 ok", "key [masked] ok"],
      ["opened https://a.example/?token=abc now", "opened https://a.example/?token=[masked] now"],
      ['secret="cut sho', 'secret="[masked]"'],
      ["-----BEGIN PRIVATE KEY-----\nabc", "[masked]"],
    ]) {
      expect(maskSecrets(text)).toBe(want)
      expect(maskSecrets(want)).toBe(want)
    }
    for (const same of ['type "textbox:Password" "x"', 'type "textbox:Amount" "18.40"', "basic information here", "key: Enter", "exit code: 0", "Sent for approval. Report 2291"]) expect(maskSecrets(same)).toBe(same)
  })

  test("a page that wants to be slow is masked in time", () => {
    const start = performance.now()
    for (const hostile of ["a.", "token", "a", "/", "\\\"", "eyJ", "'", "https://", "\\", 'token\\\\\\":\\\\\\"x', 'token\\\\\\"']) maskSecrets(hostile.repeat(Math.ceil(20_000 / hostile.length)))
    for (const before of ["", "token", 'token\\\\\\":', 'token\\\\\\":\\\\\\"']) maskSecrets(before + "\\".repeat(50_000) + '"x')
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

describe("verify", () => {
  const why = (target: string, file: string): string => {
    const v = verifyRecord(target)
    expect(v.ok).toBe(false)
    return v.changed.find(c => c.file === file)?.why ?? `not named: ${JSON.stringify(v.changed)}`
  }

  test("names a changed, a missing and an added file", () => {
    const { id, dir } = write()
    writeFileSync(join(dir, "pictures/1.png"), PNG)
    rmSync(join(dir, "pictures/2.png"))
    writeFileSync(join(dir, "pictures/3.png"), Buffer.concat([PNG, Buffer.from([7])])) // the same size
    writeFileSync(join(dir, "pictures/9.png"), PNG)
    expect(verifyRecord(id).changed).toEqual([
      { file: "pictures/1.png", why: `changed after it was sealed (${PNG.length + 1} bytes then, ${PNG.length} now)` },
      { file: "pictures/2.png", why: "missing, and this computer's list does not say that cleanup deleted it" },
      { file: "pictures/3.png", why: `changed after it was sealed (${PNG.length + 1} bytes then, ${PNG.length + 1} now)` },
      { file: "pictures/9.png", why: "added after the record was sealed" },
    ])
  })

  test.skipIf(process.platform === "win32")("a link in place of a file does not pass, even to the same bytes", () => {
    const { id, dir } = write()
    renameSync(join(dir, "pictures/1.png"), join(TEMP, "elsewhere.png"))
    symlinkSync(join(TEMP, "elsewhere.png"), join(dir, "pictures/1.png"))
    expect(why(id, "pictures/1.png")).toContain("not a plain file")
  })

  test("names the entry that was edited, taken out or moved", () => {
    for (const change of [
      (t: string) => t.replace("Step number 2", "Step number 7"),
      (t: string) => t.split("\n").toSpliced(1, 1).join("\n"),
      (t: string) => { const l = t.split("\n"); return [l[0], l[2], l[1], ""].join("\n") },
    ]) {
      const { id, dir } = write()
      edit(join(dir, "steps.jsonl"), change)
      expect(why(id, "steps.jsonl")).toContain("entry 2 was changed")
    }
    const { id, dir } = write()
    edit(join(dir, "steps.jsonl"), t => t.split("\n").slice(0, 2).join("\n") + "\n") // the chain alone cannot see a cut end
    expect(why(id, "steps.jsonl")).toContain("changed after it was sealed")
  })

  test("the chain is checked even when the manifest was made to fit", () => {
    const edited = write().dir, longer = write().dir
    edit(join(edited, "steps.jsonl"), t => t.replace("Step number 2", "Step number 7"))
    expect(why(reseal(edited), "steps.jsonl")).toContain("entry 2")
    appendFileSync(join(longer, "steps.jsonl"), JSON.stringify({ n: 4, label: "Paid" }))
    expect(why(reseal(longer), "steps.jsonl")).toContain("entry 4")
  })

  /** What someone with the source code would do: change the record, then make manifest, id and folder fit. */
  function reseal(dir: string): string {
    const m = manifest(dir)
    for (const f of m.files) { const data = readFileSync(join(dir, f.path)); f.size = data.length; f.sha256 = sha(data) }
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m))
    const to = dir.slice(0, -8) + sha(readFileSync(join(dir, "manifest.json"))).slice(0, 8)
    renameSync(dir, to)
    return to
  }

  test("a changed manifest and a renamed folder show against the id", () => {
    const { dir } = write()
    edit(join(dir, "manifest.json"), t => t.replace("Report 2291", "Report 9999"))
    expect(why(dir, "manifest.json")).toContain("changed after it was sealed")
  })

  test("a record changed and sealed again shows against the outside list, in place and in a copy", () => {
    const { id, dir } = write()
    writeFileSync(join(dir, "pictures/1.png"), PNG)
    const again = reseal(dir)
    expect(why(again, "manifest.json")).toContain(`its list has ${id}`)
    const copy = join(TEMP, basename(again))
    cpSync(again, copy, { recursive: true })
    expect(why(copy, "manifest.json")).toContain(`its list has ${id}`)
  })

  test("the list holds the whole hash, not only the id", () => {
    const { id } = write()
    edit(join(DATA, "records", "index.jsonl"), t => t.replace(/("sha256":"[0-9a-f]{8})[0-9a-f]/, "$1x"))
    expect(why(id, "manifest.json")).toContain("not what this computer sealed")
  })

  test("a record in the records folder must be on the list", () => {
    const { id } = write()
    rmSync(join(DATA, "records", "index.jsonl"))
    expect(why(id, "manifest.json")).toContain("not on its list")
  })

  test("a record whose folder is gone, and one that never was, are told apart", () => {
    const { id, dir } = write()
    rmSync(dir, { recursive: true })
    expect(() => verifyRecord(id)).toThrow("its folder is gone and cleanup did not delete it")
    expect(() => verifyRecord("00000000")).toThrow("no record '00000000'")
  })

  test("what a file browser drops into an opened folder is not a change", () => {
    const { id, dir } = write()
    writeFileSync(join(dir, ".DS_Store"), "x")
    expect(verifyRecord(id).ok).toBe(true)
  })
})

describe("cleanup", () => {
  test("pictures and video go after 30 days, a year takes the record, and verify says so without an alarm", () => {
    const recent = write({ ago: 29, video: true }), month = write({ ago: 31, video: true }), year = write({ ago: 366 })
    cleanup()
    expect(verifyRecord(recent.id)).toMatchObject({ ok: true, notes: [] })
    expect(existsSync(join(recent.dir, "video.mp4"))).toBe(true)

    expect(readdirSync(join(month.dir, "pictures"))).toEqual([])
    expect(existsSync(join(month.dir, "video.mp4"))).toBe(false)
    expect(existsSync(join(month.dir, "steps.jsonl"))).toBe(true)
    expect(verifyRecord(month.id)).toMatchObject({ ok: true, notes: [expect.stringContaining("4 of its pictures and videos removed after 30 days")] })
    const r = readRecord(month.id)
    expect([r.steps[0].picture, r.video]).toEqual([undefined, undefined])
    expect(r.notSeen.at(-1)).toContain("no longer here")

    expect(existsSync(year.dir)).toBe(false)
    expect(() => verifyRecord(year.id)).toThrow("deleted by cleanup")
  })

  test("it runs when a record is sealed, and never touches a kept one", () => {
    const old = write({ ago: 400 }), kept = write({ ago: 400 })
    expect(keepRecord(kept.id)).toEqual({ id: kept.id, kept: true })
    write()
    expect(existsSync(old.dir)).toBe(false)
    expect(verifyRecord(kept.id)).toMatchObject({ ok: true, notes: [] })
    expect(listRecords().records.map(r => r.kept)).toEqual([false, true])
  })

  test("it excuses nothing else: a file lost or changed earlier, a deletion by hand, a date before cleanup was due", () => {
    const old = write({ ago: 40 })
    rmSync(join(old.dir, "pictures/1.png"))
    writeFileSync(join(old.dir, "pictures/2.png"), PNG)
    cleanup()
    expect(verifyRecord(old.id).changed).toEqual([
      { file: "pictures/1.png", why: expect.stringContaining("missing") },
      { file: "pictures/2.png", why: expect.stringContaining("had been changed already when cleanup deleted it") },
    ])
    rmSync(join(old.dir, "steps.jsonl"))
    expect(verifyRecord(old.id).changed.map(c => c.file)).toContain("steps.jsonl")

    const fresh = write()
    rmSync(join(fresh.dir, "pictures/1.png"))
    for (const at of [new Date(), new Date(Date.now() + 60 * DAY)]) {
      appendFileSync(join(DATA, "records", "index.jsonl"), `${JSON.stringify({ id: fresh.id, sha256: verifyRecord(fresh.id).sha256, at: stamp(at), removed: ["pictures/1.png"] })}\n`)
      expect(verifyRecord(fresh.id).changed).toEqual([{ file: "pictures/1.png", why: expect.stringContaining("missing") }])
    }
  })

  test("a record that is changed, or a lost list, means nothing is deleted", () => {
    const a = write({ ago: 29 }), b = write({ ago: 29 })
    edit(join(a.dir, "manifest.json"), t => `${t} `)
    cleanup(new Date(Date.now() + 5 * DAY))
    expect([readdirSync(join(a.dir, "pictures")).length, readdirSync(join(b.dir, "pictures")).length]).toEqual([3, 0])
    const c = write({ ago: 29 })
    rmSync(join(DATA, "records", "index.jsonl"))
    cleanup(new Date(Date.now() + 500 * DAY))
    expect(readdirSync(join(c.dir, "pictures")).length).toBe(3)
  })
})

describe("what became of the steps", () => {
  test("after a crash the rest is not in the record, which is not the same as not run; a recording counts its steps", () => {
    const w = RecordWriter.open({ kind: "run", macro: "m", title: "M", text: "", level: "steps", total: 3 })
    w.addStep({ n: 1, outcome: "done", at: "", label: "One", command: "c" })
    sealLeftovers(() => false)
    expect(readRecord(listRecords().records[0].id)).toMatchObject({ result: "incomplete", tally: "1 of 3 steps done, 2 steps not in this record" })
    const r = RecordWriter.open({ kind: "recording", macro: "r", title: "R", text: "", level: "steps" })
    r.addStep({ n: 1, at: "", label: "One", command: "c" })
    const seen = readRecord(r.seal({ result: "recorded" }).id)
    expect([seen.tally, seen.steps[0].status]).toEqual(["1 step", undefined])
  })

  test("a reason is masked and kept short, and a changed outcome breaks the seal", () => {
    const w = RecordWriter.open({ kind: "run", macro: "m", title: "M", text: "", level: "steps", total: 1 })
    w.addStep({ n: 1, outcome: "failed", why: `password: hunter22 ${"x ".repeat(400)}`, at: "", label: "One", command: "c" })
    const { id, dir } = w.seal({ result: "failed" }), [step] = readRecord(id).steps
    expect(step.status).toStartWith("Failed: password: [masked]")
    expect(step.why!.length).toBeLessThanOrEqual(300)
    edit(join(dir, "steps.jsonl"), t => t.replace('"outcome":"failed"', '"outcome":"done"'))
    expect(verifyRecord(id).changed.map(c => c.file)).toEqual(["steps.jsonl"])
  })
})

describe("list", () => {
  test("newest first, by macro, with the space used and the last picture", () => {
    const a = write({ ago: 2 }), b = write({ macro: "other" })
    const all = listRecords()
    expect(all.records.map(r => r.id)).toEqual([b.id, a.id])
    expect(all.bytes).toBe(all.records[0].bytes + all.records[1].bytes)
    expect(all.records[1].bytes).toBe(manifest(a.dir).files.reduce((n: number, f: { size: number }) => n + f.size, 0) + statSync(join(a.dir, "manifest.json")).size)
    expect(all.records[0]).toMatchObject({ kind: "run", steps: 3, level: "pictures", kept: false, picture: join(b.dir, "pictures", "3.png") })
    expect(listRecords("other").records.map(r => r.id)).toEqual([b.id])
  })
})

describe("export", () => {
  test("one zip that unzip accepts, with the page and every file, and verify accepts it on another computer", () => {
    const { id, dir } = write({ video: true })
    const { path, bytes } = exportRecord(id)
    expect(path).toBe(join(DATA, "proof", `file-weekly-expenses-${manifest(dir).start.slice(0, 10)}-${id}.zip`))
    expect(bytes).toBe(statSync(path).size)
    if (process.platform !== "win32") expect([statSync(path).mode & 0o777, statSync(join(DATA, "proof")).mode & 0o777]).toEqual([0o600, 0o700])
    expect([...readZip(path).keys()].sort()).toEqual(["index.html", ...["manifest.json", "network.jsonl", "pictures/1.png", "pictures/2.png", "pictures/3.png", "steps.jsonl", "video.mp4"].map(f => `${basename(dir)}/${f}`)].sort())
    expect(verifyRecord(path)).toMatchObject({ ok: true, id, checked: 7, notes: [] })
    if (existsSync("/usr/bin/unzip")) {
      const t = captureShell("/usr/bin/unzip", ["-t", path])
      expect([t.status, t.stdout]).toEqual([0, expect.stringContaining("No errors detected")])
      const out = join(TEMP, "unpacked")
      expect(captureShell("/usr/bin/unzip", ["-q", path, "-d", out]).status).toBe(0)
      expect(verifyRecord(join(out, basename(dir))).ok).toBe(true)
    }
    newComputer()
    expect(verifyRecord(path)).toMatchObject({ ok: true, id, notes: [expect.stringContaining("not on this computer's list")] })
  })

  test("a change inside the zip is named; the page counts too", () => {
    const { id, dir } = write()
    const { path } = exportRecord(id)
    const pack = (change: (files: Map<string, Uint8Array>) => void): string => {
      const files = readZip(path)
      change(files)
      const to = join(TEMP, "changed.zip")
      writeZip(to, [...files].map(([n, d]) => [n, () => d]), new Date())
      return to
    }
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
    const folder = basename(dir)
    expect(verifyRecord(pack(f => f.set(`${folder}/pictures/2.png`, PNG))).changed.map(c => c.file)).toEqual(["pictures/2.png"])
    expect(verifyRecord(pack(f => f.set("notes.txt", PNG))).changed).toEqual([{ file: "notes.txt", why: "added after the record was sealed" }])
    expect(verifyRecord(pack(f => f.set("index.html", enc(new TextDecoder().decode(f.get("index.html")).replace("Report 2291", "Report 9999"))))).changed).toEqual([{ file: "index.html", why: "not the page Interceptor writes for this record" }])
    expect(verifyRecord(pack(f => f.delete("index.html"))).changed.map(c => c.file)).toEqual(["index.html"])
    // A page by another version cannot be compared. That is said, never passed over.
    expect(verifyRecord(pack(f => f.set("index.html", enc('<meta name="generator" content="Interceptor 9.9.9">'))))).toMatchObject({ ok: true, notes: [expect.stringContaining("did not check it")] })
  })

  test("a record that was changed is not exported, and a named file is not overwritten", () => {
    const { id, dir } = write()
    const out = join(TEMP, "mine.zip")
    expect(exportRecord(id, out).path).toBe(out)
    expect(() => exportRecord(id, out)).toThrow("already exists")
    expect(exportRecord(id, TEMP).path).toEndWith(`-${id}.zip`)
    writeFileSync(join(dir, "pictures/1.png"), PNG)
    expect(() => exportRecord(id)).toThrow("pictures/1.png: changed after it was sealed")
    expect(existsSync(join(DATA, "proof"))).toBe(false)
  })
})

describe("zip", () => {
  const path = join(TEMP, "z.zip")
  const make = (names: string[]): Buffer => { writeZip(path, names.map(n => [n, () => Buffer.from(n)]), new Date()); return readFileSync(path) }

  test("a name that points outside the folder is refused", () => {
    for (const bad of ["../x", "a/../../x", "/etc/x", "C:/x", "a\\..\\x", "a//x", "./x", "a/"]) {
      make(["ok.txt", bad])
      expect(() => readZip(path)).toThrow("points outside its own folder")
      expect(verifyRecord(path)).toMatchObject({ ok: false, changed: [{ file: "z.zip" }] })
    }
  })

  test("only a zip exactly as written is read: no second name, no hidden bytes, no cut end", () => {
    const good = make(["a.txt", "b.txt"])
    expect([...readZip(path)].map(([n, d]) => [n, Buffer.from(d).toString()])).toEqual([["a.txt", "a.txt"], ["b.txt", "b.txt"]])
    const inList = Buffer.from(good); inList[good.lastIndexOf("a.txt")] = 0x7a
    const inHeader = Buffer.from(good); inHeader[8] = 8
    for (const bad of [inList, inHeader, good.subarray(0, -1), good.subarray(0, 40), Buffer.concat([good, Buffer.from("x")]), Buffer.concat([Buffer.from("x"), good]), Buffer.alloc(0)]) {
      writeFileSync(path, bad)
      expect(() => readZip(path)).toThrow("not a zip as Interceptor wrote it")
    }
    make(["a.txt", "a.txt"])
    expect(() => readZip(path)).toThrow("not a zip as Interceptor wrote it")
  })

  test("more than 4 GB is refused and leaves nothing behind", () => {
    const dir = join(TEMP, "big")
    mkdirSync(dir)
    expect(() => writeZip(join(dir, "big.zip"), [["a", () => ({ length: 2 ** 32 }) as Uint8Array]], new Date())).toThrow("4 GB")
    expect(readdirSync(dir)).toEqual([])
  })
})

describe("the page", () => {
  test("hostile text stays text: no tag, no attribute, no script, nothing from a network", async () => {
    const evil = `"><script>alert(1)</script><img src=https://evil.example/x onerror=alert(1)>' onload='x\u202e</pre></title></style>`
    const { id } = write({ steps: 1, video: true, claim: evil, step: { label: evil, answer: evil, where: evil, said: evil, note: evil, command: evil, net: [{ method: evil, url: `javascript:alert(1)//${evil}`, status: 200 }] } })
    const r = readRecord(id)
    const page = new TextDecoder().decode(readZip(exportRecord(id).path).get("index.html"))
    const tags = new Set<string>()
    const attributes: Array<[string, string]> = []
    let csp = ""
    new HTMLRewriter().on("*", { element(e) {
      tags.add(e.tagName)
      for (const [k, v] of e.attributes) attributes.push([k, v])
      if (e.getAttribute("http-equiv")) csp = e.getAttribute("content")!.replaceAll("\&#39;", "'")
    } }).transform(page)
    for (const tag of ["script", "iframe", "object", "embed", "link", "a", "form", "base"]) expect(tags.has(tag)).toBe(false)
    expect(attributes.filter(([k]) => /^on|^style$|^href$/.test(k))).toEqual([])
    const folder = basename(r.folder)
    expect(attributes.filter(([k]) => k === "src").map(([, v]) => v)).toEqual([`${folder}/pictures/1.png`, `${folder}/video.mp4`, `${folder}/pictures/1.png`])
    expect(page).not.toContain("\u202e")
    expect(page).toContain("&#60;script&#62;")
    expect(csp).toStartWith("default-src 'none';")
    expect(csp).not.toMatch(/unsafe|script-src|https?:/)
    expect(csp).toContain(`'sha256-${createHash("sha256").update(/<style>([\s\S]*?)<\/style>/.exec(page)![1]).digest("base64")}'`)
  })

  test("it shows the finish, time, address, person, steps, requests, video, and what the seal does and does not cover", () => {
    const { id, dir } = write({ video: true })
    const page = new TextDecoder().decode(readZip(exportRecord(id).path).get("index.html"))
    for (const text of ["Sent for approval. Report 2291", "https://harbor.example/expenses/new", userInfo().username, "Step number 3", "POST /api/expenses, 201 Created", "<video controls", "where the strip is gold", `Sealed `, `, ${id}.`, "it does not cover this page", sha(readFileSync(join(dir, "manifest.json")))]) expect(page.toLowerCase()).toContain(text.toLowerCase())
    expect(page.toLowerCase()).not.toContain("certif")
  })

  test("an unconfirmed finish never looks like a confirmed one", () => {
    const w = RecordWriter.open({ kind: "run", macro: "m", title: "m", text: "", level: "steps" })
    const page = new TextDecoder().decode(readZip(exportRecord(w.seal({ result: "finished", claim: "Sent" }).id).path).get("index.html"))
    expect(page).toContain("Finished, not confirmed: Sent")
    expect(page).not.toContain('class="claim yes"')
  })
})

describe("commands", () => {
  async function run(...args: Parameters<typeof runRecordsCommand>): Promise<{ code: number; out: string }> {
    const log = console.log
    let out = ""
    console.log = (s: string) => { out += `${s}\n` }
    try { return { code: await runRecordsCommand(...args), out } } finally { console.log = log }
  }

  test("each prints the contract's JSON or plain words, and verify answers with its exit code", async () => {
    expect((await run("records", [], {}, false)).out).toContain("no records")
    const { id, dir } = write({ step: { label: "Red \u001b[31m" } })
    expect(JSON.parse((await run("records", [], {}, true)).out)).toMatchObject({ success: true, data: { records: [{ id, folder: dir }] } })
    expect((await run("records", ["file-weekly-expenses"], {}, false)).out).toContain(`${id}  `)
    expect(JSON.parse((await run("show", [id], {}, true)).out).data).toMatchObject({ id, folder: dir, confirmed: true, steps: [{ n: 1, picture: { path: join(dir, "pictures", "1.png"), kind: "window" } }, {}, {}] })
    expect((await run("show", [id], {}, false)).out).not.toContain("\u001b")
    expect((await run("keep", [id], {}, true)).code).toBe(0)
    const out = join(TEMP, "cli.zip")
    expect(JSON.parse((await run("export", [id], { out }, true)).out).data).toEqual({ path: out, bytes: statSync(out).size })
    expect(await run("verify", [id], {}, false)).toMatchObject({ code: 0, out: expect.stringContaining("unchanged") })
    writeFileSync(join(dir, "pictures/1.png"), PNG)
    expect(await run("verify", [id], {}, true)).toMatchObject({ code: 1, out: expect.stringContaining('"ok": false') })
    expect(run("verify", [], {}, false)).rejects.toThrow("needs a record id")
  })
})
