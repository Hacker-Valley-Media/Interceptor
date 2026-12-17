// macos screenshot --out writes the file it names; macos help and app list answer.
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { desktopScreenshotNotes, macosScreenshotOut, parseMacosCommand, screenshotNotes, strayPathAfterSave, writeScreenshotOut } from "../cli/commands/macos"
import { classify } from "../cli/mcp/tiers"
import { helpForCommand } from "../cli/help"

const dir = mkdtempSync(join(tmpdir(), "interceptor-shot-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const url = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`

describe("macos screenshot --out", () => {
  test("the path picks the format, and the action carries no path to the bridge", () => {
    const out = join(dir, "a.png")
    expect(macosScreenshotOut(["macos", "screenshot", "--app", "Finder", "--out", out])).toEqual({ out, format: "png" })
    const action = parseMacosCommand(["macos", "screenshot", "--app", "Finder", "--out", out]) as Record<string, unknown>
    expect(action).toMatchObject({ type: "macos_screenshot", app: "Finder", format: "png", save: false })
    expect(JSON.stringify(action)).not.toContain(out)
    expect(parseMacosCommand(["macos", "screenshot", "--out", join(dir, "b.jpg")])).toMatchObject({ format: "jpeg" })
  })

  test("refused before any capture: no path, bad extension, format mismatch, missing folder, existing file, --save too", () => {
    expect(() => macosScreenshotOut(["macos", "screenshot", "--out"])).toThrow("requires a file path")
    expect(() => macosScreenshotOut(["macos", "screenshot", "--out", join(dir, "x.txt")])).toThrow("must end in")
    expect(() => macosScreenshotOut(["macos", "screenshot", "--out", join(dir, "x.png"), "--format", "jpeg"])).toThrow("--format")
    expect(() => macosScreenshotOut(["macos", "screenshot", "--out", join(dir, "nope", "x.png")])).toThrow("does not exist")
    const taken = join(dir, "taken.png"); writeFileSync(taken, "old")
    expect(() => macosScreenshotOut(["macos", "screenshot", "--out", taken])).toThrow("already exists")
    expect(readFileSync(taken, "utf8")).toBe("old")
  })

  test("the returned image is written once, with the bridge's other fields and no inline copy", () => {
    const out = join(dir, "written.png")
    const data = writeScreenshotOut({ dataUrl: url("image/png", PNG), format: "png", width: 10, height: 5, originalWidth: 20, originalHeight: 10, bytes: PNG.length }, { out, format: "png" })
    expect(readFileSync(out)).toEqual(PNG)
    expect(data).toEqual({ filePath: out, format: "png", width: 10, height: 5, originalWidth: 20, originalHeight: 10, bytes: PNG.length })
    expect(() => writeScreenshotOut({ dataUrl: url("image/png", PNG) }, { out, format: "png" })).toThrow("already exists")
  })

  test("the file is this user's only, and --out=<path> reads as --out <path>", () => {
    const out = join(dir, "private.png")
    writeScreenshotOut({ dataUrl: url("image/png", PNG), bytes: PNG.length }, { out, format: "png" })
    expect(statSync(out).mode & 0o777).toBe(0o600)
    const eq = join(dir, "eq.jpg")
    expect(macosScreenshotOut(["macos", "screenshot", `--out=${eq}`])).toEqual({ out: eq, format: "jpeg" })
    expect(parseMacosCommand(["macos", "screenshot", `--out=${eq}`])).toMatchObject({ format: "jpeg", save: false })
    expect(() => macosScreenshotOut(["macos", "screenshot", "--out=", "--app", "X"])).toThrow("requires a file path")
    expect(classify("macos", "screenshot", [`--out=${eq}`]).tier).toBe("destructive")
  })

  test("a payload that is cut short, or not base64, is never written", () => {
    const out = join(dir, "short.png")
    // Four bytes that look like a PNG, where the bridge said it encoded 240.
    expect(() => writeScreenshotOut({ dataUrl: url("image/png", PNG.subarray(0, 4)), bytes: 240 }, { out, format: "png" })).toThrow("4 of 240 image bytes")
    expect(() => writeScreenshotOut({ dataUrl: `data:image/png;base64,${PNG.toString("base64")}!!not base64`, bytes: PNG.length }, { out, format: "png" })).toThrow("not base64")
    expect(() => writeScreenshotOut({ dataUrl: "data:image/png;base64,", bytes: 0 }, { out, format: "png" })).toThrow("not base64")
    // Padding that does not belong: the decoder shrugs it off, and the declared length can still match.
    const b64 = PNG.toString("base64")
    for (const bad of [`${b64}=`, `${b64}==`, b64.replace(/=+$/, ""), `${b64.slice(0, -1)}`, ` ${b64}`]) {
      if (bad === b64) continue
      expect(() => writeScreenshotOut({ dataUrl: `data:image/png;base64,${bad}`, bytes: PNG.length }, { out, format: "png" })).toThrow()
    }
    expect(existsSync(out)).toBe(false)
  })

  test("over MCP, macos app keeps its tiers: the listing clients read is macos apps", () => {
    expect(classify("macos", "apps", []).tier).toBe("read")
    expect(classify("macos", "app", ["list"]).tier).toBe(classify("macos", "app", ["somethingelse"]).tier)
    expect(classify("macos", "app", ["activate", "--app", "list"]).tier).not.toBe("read")
    expect(classify("macos", "app", ["quit", "Notes"]).tier).toBe("destructive")
  })

  test("bytes that are not the promised format are never written", () => {
    const out = join(dir, "wrong.png")
    expect(() => writeScreenshotOut({ dataUrl: url("image/jpeg", JPEG) }, { out, format: "png" })).toThrow("is not png")
    expect(() => writeScreenshotOut({ filePath: "/elsewhere.png" }, { out, format: "png" })).toThrow("no image")
    expect(existsSync(out)).toBe(false)
  })

  // 2.1.23 took --save, ignored --out and left an auto-named file somewhere else. 2.1.24 refused the pair.
  test("--save together with --out: --out wins, in either order and in the = form, and the bridge is not asked to save", () => {
    const out = join(dir, "both.jpg")
    for (const argv of [
      ["macos", "screenshot", "--app", "Brave Browser", "--window", "33191", "--save", "--format", "jpeg", "--out", out],
      ["macos", "screenshot", "--out", out, "--save"],
      ["macos", "screenshot", "--save", `--out=${out}`],
    ]) {
      expect(macosScreenshotOut(argv)).toEqual({ out, format: "jpeg" })
      const action = parseMacosCommand(argv) as Record<string, unknown>
      expect(action).toMatchObject({ type: "macos_screenshot", save: false, format: "jpeg" })
      expect(JSON.stringify(action)).not.toContain(out)
      expect(classify("macos", "screenshot", argv.slice(2)).tier).toBe("destructive")
    }
    // The same checks as --out alone: an existing file, a bad extension and a format that disagrees are refused.
    const taken = join(dir, "taken2.png"); writeFileSync(taken, "old")
    expect(() => macosScreenshotOut(["macos", "screenshot", "--save", "--out", taken])).toThrow("already exists")
    expect(() => macosScreenshotOut(["macos", "screenshot", "--save", "--out", join(dir, "x.txt")])).toThrow("must end in")
    expect(() => macosScreenshotOut(["macos", "screenshot", "--save", "--format", "png", "--out", join(dir, "z.jpg")])).toThrow("--format")
    expect(readFileSync(taken, "utf8")).toBe("old")
    // --save alone still asks the bridge to save, as always.
    expect(parseMacosCommand(["macos", "screenshot", "--save"])).toMatchObject({ save: true })
  })

  test("--format in the = form is checked against the file name like the two-word form", () => {
    expect(() => macosScreenshotOut(["macos", "screenshot", "--format=jpeg", "--out", join(dir, "eqf.png")])).toThrow("--format")
    expect(() => macosScreenshotOut(["macos", "screenshot", `--out=${join(dir, "eqf.png")}`, "--format=jpeg"])).toThrow("--format")
    expect(macosScreenshotOut(["macos", "screenshot", "--format=png", "--out", join(dir, "eqf.png")])).toEqual({ out: join(dir, "eqf.png"), format: "png" })
  })

  // Printed before the capture: the lines say what the flags mean and never that a file was written.
  test("what is said on stderr for --save and --out", () => {
    const target = { out: "/tmp/x.png" }
    expect(screenshotNotes(["macos", "screenshot", "--app", "Finder"], undefined)).toEqual([])
    expect(screenshotNotes(["macos", "screenshot", "--save"], undefined)).toEqual([])
    expect(screenshotNotes(["macos", "screenshot", "--out", "/tmp/x.png"], target)).toEqual([])
    // A path after --save, no --out: the wording 2.1.24 shipped.
    expect(screenshotNotes(["macos", "screenshot", "--save", "mine.png"], undefined)).toEqual(["warning: --save takes no path and names the file itself, in the current folder; 'mine.png' was ignored. Use --out <path> to choose the file."])
    // With --out the file is not auto-named, so the line must not say it is.
    const both = screenshotNotes(["macos", "screenshot", "--save", "mine.png", "--out", "/tmp/x.png"], target)
    expect(both).toEqual(["warning: --save takes no path; 'mine.png' was ignored. --out names the file."])
    expect(both[0]).not.toContain("names the file itself")
    const note = screenshotNotes(["macos", "screenshot", "--save", "--out", "/tmp/x.png"], target)
    expect(note).toEqual(["note: --out names the file, so --save is not needed"])
    expect(note[0]).not.toMatch(/written|saved/)
  })

  test("bare --save is unchanged, and a path after it is noticed", () => {
    expect(parseMacosCommand(["macos", "screenshot", "--save"])).toMatchObject({ type: "macos_screenshot", save: true, format: "jpeg" })
    expect(strayPathAfterSave(["macos", "screenshot", "--save"])).toBeUndefined()
    expect(strayPathAfterSave(["macos", "screenshot", "--save", "--app", "Finder"])).toBeUndefined()
    expect(strayPathAfterSave(["macos", "screenshot", "--save", "/tmp/y.png"])).toBe("/tmp/y.png")
    expect(strayPathAfterSave(["macos", "screenshot", "--app", "Finder"])).toBeUndefined()
  })

  test("the shared desktop surface takes --out as 2.1.30 did (the capture goes ahead, no file is written) and says so on stderr; its help lists neither --out nor --region", () => {
    // The same action as without the flag: callers have read the image from the output of this very command.
    const plain = parseMacosCommand(["macos", "screenshot", "--display-mode"], undefined, true)
    expect(parseMacosCommand(["macos", "screenshot", "--display-mode", "--out", join(dir, "d.png")], undefined, true)).toEqual(plain)
    expect(parseMacosCommand(["macos", "screenshot", "--window", "7", "--out=" + join(dir, "d.png")], undefined, true)).toEqual(parseMacosCommand(["macos", "screenshot", "--window", "7"], undefined, true))
    expect(existsSync(join(dir, "d.png"))).toBe(false)
    for (const argv of [["macos", "screenshot", "--out", join(dir, "d.png")], ["macos", "screenshot", "--window", "7", "--out=" + join(dir, "d.png")]]) {
      const notes = desktopScreenshotNotes(argv)
      expect(notes.length).toBe(1)
      expect(notes[0]).toStartWith("warning: desktop screenshot has no --out: no file is written at that path. The image comes back in the output; use --save for one auto-named file.")
    }
    // With --save the output carries the saved file's path and no image, and the warning says that instead.
    const saved = desktopScreenshotNotes(["macos", "screenshot", "--save", "--out", join(dir, "d.png")])
    expect(saved.length).toBe(1)
    expect(saved[0]).toStartWith("warning: desktop screenshot has no --out: no file is written at that path. --save writes one auto-named file, and its path is in the output.")
    expect(saved[0]).not.toContain("comes back in the output")
    expect(desktopScreenshotNotes(["macos", "screenshot", "--save"])).toEqual([])
    expect(desktopScreenshotNotes(["macos", "screenshot", "--window", "7"])).toEqual([])
    expect(parseMacosCommand(["macos", "screenshot", "--save"], undefined, true)).toMatchObject({ type: "macos_screenshot", save: true, format: "jpeg" })
    const desktopHelp = helpForCommand("desktop", "screenshot") ?? ""
    expect(desktopHelp).toContain("interceptor desktop screenshot --window <windowId>")
    expect(desktopHelp).not.toContain("--region")
    expect(desktopHelp).not.toContain("--out")
    expect(helpForCommand("macos", "screenshot")).toContain("--region 0,0,400,300")
  })

  test("over MCP a chosen destination is a write: refused as a read, on macos and desktop, in any flag position", () => {
    expect(classify("macos", "screenshot", ["--app", "Finder"]).tier).toBe("read")
    expect(classify("macos", "screenshot", ["--save"]).tier).toBe("read")
    expect(classify("macos", "screenshot", ["--app", "Finder", "--out", "/tmp/x.png"]).tier).toBe("destructive")
    expect(classify("macos", "screenshot", ["--out=/tmp/x.png"]).tier).toBe("destructive")
    expect(classify("desktop", "screenshot", ["--out", "/tmp/x.png"]).tier).toBe("destructive")
  })
})

describe("macos aliases", () => {
  test("app list is the apps listing, exactly; other app subcommands are untouched", () => {
    expect(parseMacosCommand(["macos", "app", "list"])).toEqual(parseMacosCommand(["macos", "apps"]))
    expect(parseMacosCommand(["macos", "app", "list", "Finder"])).toMatchObject({ type: "macos_app", subcommand: "list", app: "Finder" })
    expect(parseMacosCommand(["macos", "app", "quit", "Finder"])).toMatchObject({ type: "macos_app", subcommand: "quit", app: "Finder" })
    expect(parseMacosCommand(["macos", "app", "activate", "Finder"])).toMatchObject({ type: "macos_app", subcommand: "activate" })
    expect(parseMacosCommand(["macos", "app", "list"], undefined, true)).toMatchObject({ type: "macos_app", subcommand: "list" })
  })
  test("the alias does not change what MCP allows", () => {
    expect(classify("macos", "app", ["quit", "Finder"]).tier).toBe("destructive")
    expect(classify("macos", "apps", []).tier).toBe("read")
  })
})
