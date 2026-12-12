import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  contextsOpenLockName,
  findContextProfiles,
  focusKeeper,
  reconnectGraceMs,
  logEntries,
  pickContextProfile,
  readLevelDbValue,
  runContextsOpen,
  snappyUncompress,
  waitForContext,
  MIN_POLL_MS,
  type ContextProfile,
  type FocusControl,
} from "../cli/lib/context-profiles"
import { REPAIR_BROWSERS } from "../cli/lib/extension-repair"
import { STORE_EXTENSION_ID } from "../shared/extension-identity"

// `contexts open` finds the profile that holds a context in the extension's
// chrome.storage.local, a LevelDB. These two files were written by Chrome for
// Testing 156: contextId "fixture-ctx" was flushed into the table (snappy
// blocks), then renamed to "renamed-ctx" in the log that followed.
const CHROME_TABLE_000005_LDB_GZ_B64 =
  "H4sICHblG2sCAzAwMDAwNS5sZGIA7dzPa9NnAMfx56lJm6S1WlHKkFUIHsZQl6TfmeQ28CBehgxhIMKgtv4Af5bIuttEHYIgeBk4" +
  "BsMNFDzMCWIPImhPQ8fA80DwvMHmWC8O1G9ATBP1L3he4fXA09JDe3z3gc+fS1OtMLF6//FjnbmFzq7ZOBSKcbZ64PBC59T83Nb9" +
  "nYVqGL+xNHXg8JEjc/NxtLipFKoLz2MAAABS8F4MAgAAAFLxLAYFAAAACgAAAFAAAACAAgAAABQAAACgAACAt/o0hj31Znt7u12b" +
  "rjdq9Xo15J/YPR99s3Pjg6WpbOWidyUUY8GiNwAAJOO6f+MBAICHfAAAQAEAAAAKAAAAUAAAAIACAAAAFAAApO7Byj3vWtbMenve" +
  "92du3R7c8y7b8wYAgKTY8wYAAK/4AACAAgAAABQAAACgAAAAAAUAAAAoAABI3so971qrPd3q7XnviP98MLjnXbLnDQAASbHnDQAA" +
  "XvEBAAAFAAAAKAAAAEABAAAACgAAAFAAAJC8vj3vZlbLenvelw+deTS45z1izxsAAJJizxsAALziAwAACgAAAFAAAACAAgAAABQA" +
  "AACgAAAgeX173h+3mtO9Pe8Pf/rtzuCe97A9bwAASIo9bwAA8IoPAAAoAAAAQAEAAAAKAAAAUAAAAIACAIDk9e15Z9NZ1tvzni9e" +
  "fGPPu2jPGwAAkmLPGwAAvOIDAAAKAAAAUAAAAIACAAAAFAAAAKAAACB5fXvejVa91tvz3v3Z0O7BPe+CPW8AAEiKPW8AAPCKDwAA" +
  "KAAAAEABAAAACgAAAFAAAACAAgCA5PXtedcbze29Pe8vptZMDO55r7LnDQAASbHnDQAAXvEBAAAFAAAAKAAAAEABAAAACgAAAFAA" +
  "AJC8FXvejXa7mdV6e97nOp9UwprKifnjM3O7ZmP3e/mnemLrl0frM18de/2D4eDyj5XXX9z798ovZ4e2hPHCqwnw0VCO6/9ajGF8" +
  "ePWGUCmvX/t0MT5cfH8ylMuTpft/DzUmQyjl10vXCt3rSH598rjYvQ7n15vfjnSvxfx6+vdS91rIr4/OVeLk2vLwwfiiHEtX7o4W" +
  "1xUKJyfWjT39b2xz3Pb9hvw32ZKfHfnZm5+T+Tmfnx/yczs/v+an+zvHqz9f3vfd8ljp2vLY9Vd/4Ts/n///9YXNp3b+8RIIW1j+" +
  "hjsDAA=="
const CHROME_LOG_000004_LOG_GZ_B64 =
  "H4sICHblG2sCAzAwMDAwNC5sb2cA7dAxSgMwAEDR1ogg2AsoCBYchRZR6RGEbK4uohUErVA6dIvg5ujoniVL7+AVvECukU2KZ3DK" +
  "e/Av8G9vng5b2jkY/Blu23t8en6eLzffx+M1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPSgxpJbCkYAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA12osuaVgBAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAABdq7HkloIRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHStxpJbCkYAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA12osuaVgBAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABdq7HkloIRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHStxpJbCkYAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA12osuaVgBAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABdq7HkloIRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHStxpJbCkYA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0LUaS24pGAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA194/P742" +
  "J7tGAAAAAAAAAAD8s+nV7HI2m5xPzy8uJuPJz9Hb6WA4GvwZbtu/f12s5uvV9cNovJwv7l7mD2f3q/X4F3WOm+7ioQcA"
const unpack = (b64: string) => Bun.gunzipSync(Buffer.from(b64, "base64"))

let root: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ctx-profiles-"))
  // Every browser points at an empty folder unless a test fills it: the real
  // profiles on the machine running the tests are never read.
  for (const b of REPAIR_BROWSERS) {
    saved[b.overrideEnv] = process.env[b.overrideEnv]
    process.env[b.overrideEnv] = join(root, b.key)
  }
})
afterEach(() => {
  for (const b of REPAIR_BROWSERS) {
    if (saved[b.overrideEnv] === undefined) delete process.env[b.overrideEnv]
    else process.env[b.overrideEnv] = saved[b.overrideEnv]
  }
  rmSync(root, { recursive: true, force: true })
})

function db(files: Record<string, Uint8Array>): string {
  const dir = mkdtempSync(join(root, "db-"))
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes)
  return dir
}

/** A one-record LevelDB log holding one write batch (puts, or deletes with value null). */
function logFile(seq: number, ops: Array<[string, string | null]>): Uint8Array {
  const body: number[] = []
  const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]
  body.push(...u32(seq), 0, 0, 0, 0, ...u32(ops.length))
  for (const [key, value] of ops) {
    body.push(value === null ? 0 : 1, key.length, ...Buffer.from(key, "latin1"))
    if (value !== null) body.push(value.length, ...Buffer.from(value))
  }
  return Uint8Array.from([0, 0, 0, 0, body.length & 255, body.length >>> 8, 1, ...body])
}

function profile(browser: string, profileDir: string, name: string, contextId: string): void {
  const userData = join(root, browser)
  mkdirSync(join(userData, profileDir, "Local Extension Settings", STORE_EXTENSION_ID), { recursive: true })
  let state: { profile: { info_cache: Record<string, { name: string }> } } = { profile: { info_cache: {} } }
  try { state = JSON.parse(require("node:fs").readFileSync(join(userData, "Local State"), "utf8")) } catch {}
  state.profile.info_cache[profileDir] = { name }
  writeFileSync(join(userData, "Local State"), JSON.stringify(state))
  writeFileSync(join(userData, profileDir, "Local Extension Settings", STORE_EXTENSION_ID, "000003.log"), logFile(1, [["contextId", JSON.stringify(contextId)]]))
}

describe("reading Chrome's extension storage", () => {
  test("the newest value wins across the table and the log", () => {
    const dir = db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64), "000004.log": unpack(CHROME_LOG_000004_LOG_GZ_B64) })
    expect(readLevelDbValue(dir, "contextId")).toBe('"renamed-ctx"')
  })

  test("a snappy-compressed table alone", () => {
    expect(readLevelDbValue(db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64) }), "contextId")).toBe('"fixture-ctx"')
  })

  test("a record that spans many 32 KiB log blocks", () => {
    const entries = logEntries(new Uint8Array(unpack(CHROME_LOG_000004_LOG_GZ_B64)))
    expect(entries.find((e) => e.key === "filler")?.value?.length).toBeGreaterThan(500_000)
  })

  test("a later deletion means no id", () => {
    const dir = db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64), "000009.log": logFile(1_000_000, [["contextId", null]]) })
    expect(readLevelDbValue(dir, "contextId")).toBeNull()
  })

  test("an older log does not override a newer table entry", () => {
    const dir = db({ "000005.ldb": unpack(CHROME_TABLE_000005_LDB_GZ_B64), "000001.log": logFile(1, [["contextId", '"stale"']]) })
    expect(readLevelDbValue(dir, "contextId")).toBe('"fixture-ctx"')
  })

  test("a damaged file is skipped, a missing folder reads as no id", () => {
    const dir = db({ "000005.ldb": Uint8Array.from([1, 2, 3]), "000006.log": logFile(7, [["contextId", '"ok"']]) })
    expect(readLevelDbValue(dir, "contextId")).toBe('"ok"')
    expect(readLevelDbValue(join(root, "nope"), "contextId")).toBeNull()
  })

  test("snappy literals and overlapping copies", () => {
    // "abcabcabcabcX": literal "abc", copy offset 3 length 9 (1-byte-offset form), literal "X".
    const src = Uint8Array.from([13, 2 << 2, 97, 98, 99, 1 | ((9 - 4) << 2), 3, 0, 88])
    expect(new TextDecoder().decode(snappyUncompress(src))).toBe("abcabcabcabcX")
    expect(() => snappyUncompress(Uint8Array.from([4, 1 | (0 << 2), 9]))).toThrow()
  })
})

describe("which profile holds a context", () => {
  test("finds each profile's id with the browser's profile name", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("chrome", "Profile 2", "Test", "test")
    profile("brave", "Default", "Brave", "brave-main")
    const found = findContextProfiles().map((p) => `${p.browser.key}/${p.profileDir}/${p.profileName}=${p.contextId}`).sort()
    expect(found).toEqual(["brave/Default/Brave=brave-main", "chrome/Profile 1/Work=work", "chrome/Profile 2/Test=test"])
    expect(findContextProfiles("brave").map((p) => p.contextId)).toEqual(["brave-main"])
  })

  test("one unreadable profile does not hide the browser's other profiles", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("chrome", "Profile 2", "Test", "test")
    const locked = join(root, "chrome", "Profile 1", "Local Extension Settings", STORE_EXTENSION_ID)
    chmodSync(locked, 0o000)
    try {
      const blocked: unknown[] = []
      expect(findContextProfiles(undefined, blocked as never).map((p) => p.contextId)).toEqual(["test"])
      expect(blocked.length).toBe(1)
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  test("a profile the browser no longer lists is not offered", () => {
    profile("chrome", "Profile 1", "Work", "work")
    mkdirSync(join(root, "chrome", "Profile 9", "Local Extension Settings", STORE_EXTENSION_ID), { recursive: true })
    writeFileSync(join(root, "chrome", "Profile 9", "Local Extension Settings", STORE_EXTENSION_ID, "000003.log"), logFile(1, [["contextId", '"ghost"']]))
    expect(findContextProfiles().map((p) => p.contextId)).toEqual(["work"])
  })

  test("pick: one match, two matches, none", () => {
    profile("chrome", "Profile 1", "Work", "work")
    profile("brave", "Default", "Brave", "work")
    profile("chrome", "Profile 2", "Test", "test")
    const all = findContextProfiles()
    expect((pickContextProfile("test", all) as { profile: ContextProfile }).profile.profileDir).toBe("Profile 2")
    expect((pickContextProfile("work", all) as { error: string }).error).toMatch(/more than one profile.*--browser/)
    expect((pickContextProfile("gone", all) as { error: string }).error).toMatch(/no browser profile holds context 'gone'.*test = Google Chrome profile "Test"/)
  })
})

describe("contexts open", () => {
  let openedAt = Number.POSITIVE_INFINITY
  /** `before`: what each poll sees until the open; `after`: from the open on. */
  function run(args: string[], opts: { before?: string[][]; after?: string[][]; fallback?: string; focus?: FocusControl; graceMs?: number; extra?: () => void; lock?: (name: string) => boolean; viaBridge?: (argv: string[]) => Promise<number | null>; skipProfile?: boolean }) {
    if (!opts.skipProfile) profile("chrome", "Profile 1", "Work", "work")
    opts.extra?.()
    openedAt = Number.POSITIVE_INFINITY
    const opened: string[] = []
    const out: string[] = []
    const seq = (list: string[][]) => { let i = 0; return () => list[Math.min(i++, list.length - 1)] ?? [] }
    const before = seq(opts.before ?? [[]])
    const after = seq(opts.after ?? [[]])
    const connected = async () => (openedAt === Number.POSITIVE_INFINITY ? before() : after())
    return runContextsOpen(args, false, opts.fallback, connected, {
      focus: opts.focus ?? null, // never the real front app
      graceMs: opts.graceMs ?? 0,
      viaBridge: opts.viaBridge ?? null, // never the real bridge
      lock: opts.lock ?? (() => true), // never the real state folder
      open: (p) => { opened.push(`${p.browser.key}/${p.profileDir}`); openedAt = Date.now(); return null },
      log: (l) => out.push(l),
      err: (l) => out.push(l),
    }).then((code) => ({ code, opened, out: out.join("\n") }))
  }

  test("opens the profile once and waits until the context connects", async () => {
    const r = await run(["work"], { after: [[], ["work"]] })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 1"] })
    expect(r.out).toMatch(/context 'work' is back: opened Google Chrome profile "Work"/)
  })

  test("an id that is connected opens nothing", async () => {
    const r = await run(["work"], { before: [["work"]] })
    expect(r).toMatchObject({ code: 0, opened: [] })
  })

  test("a context that reconnects by itself opens nothing", async () => {
    // Its extension was reconnecting (the daemon restarted): the profile is open.
    const r = await run(["work"], { before: [[], [], ["work"]], graceMs: 3_000 })
    expect(r).toMatchObject({ code: 0, opened: [] })
    expect(r.out).toMatch(/came back by itself/)
  })

  test("with no id it uses the --context / INTERCEPTOR_CONTEXT one", async () => {
    const r = await run([], { after: [["work"]], fallback: "work" })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 1"] })
  })

  test("a context no profile holds opens nothing", async () => {
    const r = await run(["other"], {})
    expect(r.code).toBe(1)
    expect(r.opened).toEqual([])
    expect(r.out).toMatch(/no browser profile holds context 'other'.*work = Google Chrome profile "Work"/)
  })

  test("two profiles of one browser with the same id: --profile picks one, by folder or name", async () => {
    const copy = () => profile("chrome", "Profile 3", "Copy", "work")
    const both = await run(["work"], { extra: copy })
    expect(both.code).toBe(1)
    expect(both.opened).toEqual([])
    expect(both.out).toMatch(/more than one profile.*--profile <dir>/)
    for (const pick of ["Profile 3", "Copy"]) {
      const r = await run(["work", "--profile", pick], { after: [["work"]], extra: copy })
      expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 3"] })
    }
  })

  test("a context that never connects is reported once, not retried", async () => {
    const r = await run(["work", "--timeout", "300"], {})
    expect(r.code).toBe(1)
    expect(r.opened).toEqual(["chrome/Profile 1"])
    expect(r.out).toMatch(/did not connect within 300 ms\. Do not open it again: run 'interceptor diagnose extension'/)
  })

  test("with no id and one context on this computer, that context is the one", async () => {
    const r = await run([], { after: [["work"]] })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 1"] })
  })

  test("with no id and several contexts, it names them and opens nothing", async () => {
    const r = await run([], { extra: () => profile("chrome", "Profile 2", "Test", "test") })
    expect(r.code).toBe(1)
    expect(r.opened).toEqual([])
    expect(r.out).toMatch(/name the context to open \(found: (work, test|test, work)\)/)
  })

  test("a daemon that cannot answer opens nothing", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    const out: string[] = []
    const opened: string[] = []
    const code = await runContextsOpen(["work"], false, undefined, async () => { throw new Error("connection refused") }, {
      focus: null, graceMs: 0, viaBridge: null, lock: () => true,
      open: (p) => { opened.push(p.profileDir); return null },
      log: (l) => out.push(l), err: (l) => out.push(l),
    })
    expect(code).toBe(1)
    expect(opened).toEqual([])
    expect(out.join("\n")).toMatch(/could not ask the daemon .*connection refused.*nothing was opened/)
  })

  test("a --profile that matches nothing says only that profile was searched", async () => {
    const r = await run(["work", "--profile", "Nope"], {})
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/searched only --profile "Nope"; drop it to search every profile/)
  })

  test("a second command opening the same context waits for the first, and never opens it too", async () => {
    const lockNames: string[] = []
    const r = await run(["work"], { before: [[], [], ["work"]], lock: (name) => { lockNames.push(name); return false } })
    expect(r).toMatchObject({ code: 0, opened: [] })
    expect(r.out).toMatch(/another command opened/)
    expect(lockNames).toEqual([contextsOpenLockName("work")])
  })

  test("contexts whose names differ only in punctuation get their own locks", () => {
    expect(contextsOpenLockName("a/b")).not.toBe(contextsOpenLockName("a:b"))
    expect(contextsOpenLockName("a/b")).toMatch(/^contexts-open-[0-9a-f]{32}$/)
  })

  test("with no lock to be had, nothing is opened", async () => {
    const r = await run(["work"], { lock: () => { throw new Error("EACCES: permission denied") } })
    expect(r).toMatchObject({ code: 1, opened: [] })
    expect(r.out).toMatch(/could not take the lock .*EACCES.*nothing was opened/)
  })

  test("a daemon that stops answering during the reconnect wait opens nothing", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    const out: string[] = []
    const opened: string[] = []
    let calls = 0
    const code = await runContextsOpen(["work"], false, undefined, async () => { if (calls++ === 0) return []; throw new Error("the daemon did not answer") }, {
      focus: null, graceMs: 3_000, viaBridge: null, lock: () => true,
      open: (p) => { opened.push(p.profileDir); return null },
      log: (l) => out.push(l), err: (l) => out.push(l),
    })
    expect(code).toBe(1)
    expect(opened).toEqual([])
    expect(out.join("\n")).toMatch(/could not ask the daemon whether context 'work' reconnected .*did not answer.*nothing was opened/)
  })

  test("after the open, a poll that fails only means the context is not back yet", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    let opened = false
    let polls = 0
    const code = await runContextsOpen(["work"], false, undefined, async () => {
      if (!opened) return []
      if (polls++ === 0) throw new Error("the daemon did not answer")
      return ["work"]
    }, {
      focus: null, graceMs: 0, viaBridge: null, lock: () => true,
      open: () => { opened = true; return null },
      log: () => {}, err: () => {},
    })
    expect(code).toBe(0)
  })

  test("a profile whose name starts with dashes can still be picked by name", async () => {
    const r = await run(["work", "--profile", "--Work"], { after: [["work"]], extra: () => profile("chrome", "Profile 3", "--Work", "work") })
    expect(r).toMatchObject({ code: 0, opened: ["chrome/Profile 3"] })
  })

  test("a browser whose data this process cannot read is asked through the bridge, with the same flags", async () => {
    const asked: string[][] = []
    const chromeDir = join(root, "chrome", "Profile 1", "Local Extension Settings", STORE_EXTENSION_ID)
    const r = await run(["work", "--timeout", "500"], {
      viaBridge: async (argv) => { asked.push(argv); return 0 },
      extra: () => chmodSync(chromeDir, 0o000),
    })
    chmodSync(chromeDir, 0o755)
    expect(asked).toEqual([["contexts", "open", "work", "--timeout", "500"]])
    expect(r).toMatchObject({ code: 0, opened: [] })
  })

  test("a launch that fails after it starts is reported as a failed open", async () => {
    profile("chrome", "Profile 1", "Work", "work")
    const out: string[] = []
    const code = await runContextsOpen(["work"], false, undefined, async () => [], {
      focus: null,
      graceMs: 0,
      viaBridge: null,
      lock: () => true,
      open: async () => "ENOENT: no such file or directory, posix_spawn '/usr/bin/google-chrome'",
      log: (l) => out.push(l),
      err: (l) => out.push(l),
    })
    expect(code).toBe(1)
    expect(out.join("\n")).toMatch(/could not open Google Chrome profile "Work": ENOENT/)
  })

  test("bad flags are refused before anything opens", async () => {
    for (const args of [["work", "--bogus"], ["work", "--browser", "netscape"], ["work", "--timeout", "0"], ["work", "--timeout", "Infinity"], ["work", "--timeout", "1e3"], ["work", "--timeout", "0x10"], ["work", "--timeout", "10s"], ["work", "--timeout", "9".repeat(309)], ["a", "b"], ["work", "--timeout"], ["work", "--profile"], ["work", "--browser", "--json"]]) {
      const r = await run(args, {})
      expect(r.code).toBe(1)
      expect(r.opened).toEqual([])
    }
  })

  test("the app in front goes back in front when the browser takes it", async () => {
    const term = { pid: 10, bundleId: "dev.term", name: "Term" }
    const chrome = { pid: 20, bundleId: "com.google.Chrome", name: "Google Chrome" }
    const restored: number[] = []
    // The browser comes forward right after the open.
    const focus: FocusControl = {
      front: () => (restored.length === 0 && Date.now() > openedAt ? chrome : term),
      restore: (app) => { restored.push(app.pid); return true },
    }
    const r = await run(["work"], { after: [[], ["work"]], focus })
    expect(restored).toEqual([10])
    expect(r.out).toMatch(/Google Chrome came forward; Term is back in front/)
  })

  test("nothing is restored when the browser stays behind, or when it was in front already", async () => {
    for (const before of [{ pid: 10, bundleId: "dev.term" }, { pid: 20, bundleId: "com.google.Chrome" }]) {
      const restored: number[] = []
      const r = await run(["work"], { after: [[], ["work"]], focus: { front: () => before, restore: (app) => { restored.push(app.pid); return true } } })
      expect(restored).toEqual([])
      expect(r.out).not.toMatch(/came forward/)
    }
  })
})

describe("waiting for a context", () => {
  test("each poll gets only the time left, so a slow answer cannot run past the deadline", async () => {
    const asked: number[] = []
    const started = Date.now()
    const back = await waitForContext("work", 300, async (ms) => {
      asked.push(ms ?? Number.POSITIVE_INFINITY)
      await new Promise((r) => setTimeout(r, Math.min(ms ?? 0, 120)))
      return []
    }, 50)
    expect(back).toBe(false)
    expect(asked.length).toBeGreaterThan(1)
    expect(Math.max(...asked)).toBeLessThanOrEqual(300)
    expect(Math.min(...asked)).toBeGreaterThanOrEqual(MIN_POLL_MS)
    expect(asked.every((ms, i) => i === 0 || ms < asked[i - 1])).toBe(true)
    expect(Date.now() - started).toBeLessThan(450)
  })

  test("an answer that names the context after the deadline does not count", async () => {
    let polls = 0
    const back = await waitForContext("work", 200, async (ms) => {
      polls++
      await new Promise((r) => setTimeout(r, (ms ?? 0) + 30)) // a daemon slower than the probe's own limit
      return ["work"]
    }, 50)
    expect(back).toBe(false)
    expect(polls).toBe(1)
  })

  test("no poll starts with less than the least poll time left", async () => {
    let polls = 0
    expect(await waitForContext("work", MIN_POLL_MS - 1, async () => { polls++; return ["work"] })).toBe(false)
    expect(polls).toBe(0)
  })
})

describe("how long contexts open waits for a reconnect first", () => {
  const now = 1_000_000
  test("not at all when the browser is not running: nothing can be reconnecting", () => {
    expect(reconnectGraceMs(false, now - 1_000, now)).toBe(0)
  })
  test("until the daemon has been up for the whole reconnect backoff", () => {
    expect(reconnectGraceMs(true, now - 2_000, now)).toBe(38_000)
    expect(reconnectGraceMs(true, now + 5_000, now)).toBe(40_000) // a clock step never waits longer
  })
  test("a few seconds once the daemon is old, or when its start is unknown", () => {
    expect(reconnectGraceMs(true, now - 600_000, now)).toBe(3_000)
    expect(reconnectGraceMs(true, null, now)).toBe(3_000)
    expect(reconnectGraceMs(true, Number.NaN, now)).toBe(3_000)
  })
})

describe("the focus keeper never fights the person", () => {
  const term = { pid: 10, bundleId: "dev.term", name: "Term" }
  const chrome = { pid: 20, bundleId: "com.google.Chrome" }
  const other = { pid: 30, bundleId: "dev.notes" }
  function keeper(fronts: Array<typeof term | typeof chrome>, restoreWorks = true, clock = { t: 0 }) {
    let i = 0
    const restored: number[] = []
    const focus: FocusControl = { front: () => fronts[Math.min(i++, fronts.length - 1)], restore: (app) => { restored.push(app.pid); return restoreWorks } }
    return { k: focusKeeper(focus, "com.google.Chrome", () => clock.t), restored, clock }
  }

  test("at most twice, however often the browser comes forward", () => {
    const { k, restored } = keeper([term, chrome])
    for (let n = 0; n < 6; n++) k.check()
    expect(restored).toEqual([10, 10])
    expect(k.watching).toBe(false)
  })

  test("a restore that fails is not tried again", () => {
    const { k, restored } = keeper([term, chrome], false)
    for (let n = 0; n < 4; n++) k.check()
    expect(restored).toEqual([10])
    expect(k.state).toBe("lost")
  })

  test("not after the first seconds: a person who picks the browser keeps it", () => {
    const { k, restored, clock } = keeper([term, chrome])
    clock.t = 60_000
    k.check()
    expect(restored).toEqual([])
    expect(k.watching).toBe(false)
  })

  test("the first seconds count from when the open returned, not from before it", () => {
    const { k, restored, clock } = keeper([term, chrome])
    clock.t = 10_000 // a slow launch
    k.started()
    k.check()
    expect(restored).toEqual([10])
  })

  test("not once the person moved to another app", () => {
    const { k, restored } = keeper([term, other, chrome])
    k.check()
    k.check()
    expect(restored).toEqual([])
  })
})
