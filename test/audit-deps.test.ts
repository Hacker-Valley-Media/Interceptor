import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { inRange, judge, pastFix, requiresSignedFeed, type Accepted, type Match, type Pin } from "../scripts/audit-deps"

const root = resolve(import.meta.dir, "..")
const pin = (name: string, version: string, where = "OCR core"): Pin => ({ where, ecosystem: "commit", name, version })
const match = (p: Pin, id: string, aliases: string[] = []): Match => ({ pin: p, advisory: { id, aliases, severity: "", range: "", fixed: "", summary: "" } })
const accept = (p: Pin, id: string): Accepted => ({ where: p.where, package: p.name, version: p.version, id, reason: "no newer upstream release" })

describe("dependency audit: what an accepted entry covers", () => {
  const png = pin("libpng", "a37d48365195"), tiff = pin("libtiff", "b51bb1571232")
  const listed = [accept(png, "CVE-2025-64505"), accept(png, "CVE-2025-64506"), accept(tiff, "CVE-2022-1355")]
  const known = [match(png, "CVE-2025-64505"), match(png, "CVE-2025-64506"), match(tiff, "CVE-2022-1355")]

  test("every match listed by its own id passes", () => {
    expect(judge([png, tiff], known, listed)).toEqual({ open: [], stale: [], unused: [], exitCode: 0 })
  })

  test("a new id fails the run even when the total stays the same", () => {
    const swapped = [known[0], known[1], match(tiff, "CVE-2099-0001")]
    expect(swapped).toHaveLength(listed.length)
    const result = judge([png, tiff], swapped, listed)
    expect(result.open.map(m => m.advisory.id)).toEqual(["CVE-2099-0001"])
    expect(result.exitCode).toBe(1)
  })

  test("a listed id fails the run once its pin changed, whether or not the new version still matches", () => {
    const moved = pin("libtiff", "cccccccccccc")
    const still = judge([png, moved], [known[0], known[1], match(moved, "CVE-2022-1355")], listed)
    expect(still.open).toHaveLength(1)
    expect(still.stale).toEqual([listed[2]])
    expect(still.exitCode).toBe(1)
    expect(judge([png, moved], known.slice(0, 2), listed)).toEqual({ open: [], stale: [listed[2]], unused: [], exitCode: 1 })
  })

  test("the same id on another package, or the same package in another place, is not covered", () => {
    const elsewhere = pin("libpng", "a37d48365195", "desktop engine")
    expect(judge([png, tiff], [...known, match(tiff, "CVE-2025-64505")], listed).exitCode).toBe(1)
    expect(judge([png, tiff, elsewhere], [...known, match(elsewhere, "CVE-2025-64505")], listed).exitCode).toBe(1)
  })

  test("an entry nothing reports any more is named and does not fail the run", () => {
    expect(judge([png, tiff], known.slice(1), listed)).toEqual({ open: [], stale: [], unused: [listed[0]], exitCode: 0 })
  })

  test("a flaw reported under another of its ids is the one that was accepted", () => {
    expect(judge([png, tiff], [match(png, "GHSA-4952-h5wq-4m42", ["CVE-2025-64505"]), known[1], known[2]], listed).exitCode).toBe(0)
  })

  test("an entry without a reason is refused", () => {
    expect(() => judge([png], [], [{ ...listed[0], reason: " " }])).toThrow("reason")
  })

  test("the committed list is complete and names each match once", async () => {
    const accepted: Accepted[] = await Bun.file(join(root, "scripts/audit-deps.accepted.json")).json()
    expect(accepted.length).toBeGreaterThan(0)
    const pins = accepted.map(a => pin(a.package, a.version, a.where))
    expect(judge(pins, [], accepted).exitCode).toBe(0)
    expect(new Set(accepted.map(a => `${a.where} ${a.package} ${a.version} ${a.id}`)).size).toBe(accepted.length)
  })
})

describe("dependency audit: published ranges", () => {
  // Every spelling below is one a publisher of something we pin has used.
  test.each([
    ["4.13.23", ">= 4.0.0, < 4.13.27", true], ["4.13.27", ">= 4.0.0, < 4.13.27", false], ["0.60.1", "< 0.60.1", false],
    ["0.53.0", "<= 0.60.0", true], ["2.9.6", "All", true], ["8.4.2", ">=8.0.0<=8.3.0", false], ["1.2", "= 1.2.0", true],
    ["2.0.0", "< 1.5.0 || >= 2.0.0, < 2.1.0", true], ["4.13.27", "4.13.20 - 4.13.28", true], ["4.13.27", ">= 4.13.20, <= 4.13.28", true],
    ["4.13.29", "4.13.20 - 4.13.28", false], ["0.11.2", "0.11.0 - 0.11.6", true], ["2.13.0", "1.0.0-1.14.1, 2.0.0-2.13.0", true],
    ["2.14.0", "1.0.0-1.14.1, 2.0.0-2.13.0", false], ["1.19.1", "1.0.0..<1.19.2", true], ["1.19.2", "1.0.0..<1.19.2", false],
    ["0.2.8", "0.2.2 through 0.2.8", true], ["1.4.0", "1.3.0 ... 1.4.0", true], ["0.4.2", "0.4.1, 0.4.2", true], ["0.4.3", "0.4.1, 0.4.2", false],
    ["0.8.0", "<= 0.7.3, 0.8.0", true], ["3.1.4", "4.0.0 < 4.1.2; 3.0.0 < 3.1.5; < 2.4.4", true], ["3.1.9", "4.0.0 < 4.1.2; 3.0.0 < 3.1.5; < 2.4.4", false],
    ["8.23.0", "< 5.2.9, >= 6.0.0 < 6.2.8, >= 7.0.0 < 7.5.15, >= 8.0.0 < 8.23.2", true], ["8.23.4", "< 5.2.9, >= 6.0.0 < 6.2.8, >= 7.0.0 < 7.5.15, >= 8.0.0 < 8.23.2", false],
    ["1.5.0", "< 2.3.0, >= 1.0.0", true], ["2.5.0", "< 2.3.0, >= 1.0.0", false], ["2.0.0-rc.1", "2.0.0-beta.1+", true], ["1.16.2", "2.0.0-beta.1+", false],
    ["1.0.0-rc.2", ">= 0.9.0, < 1.0.0", true], ["2.4.3", "<= 2.4", true], ["10.0.26100.8249", "< 10.0.26100.9000", true], ["10.0.26100.9001", "< 10.0.26100.9000", false],
    ["b13004", "<= b7991", false], ["b7000", "<= b7991", true],
  ] as const)("%s in %p is %p", (version, range, want) => { expect(inRange(version, range)).toBe(want) })

  test.each([
    ["chromium/7881", "< 1"], ["1.0.0", "see the notes"], ["1.0.0", ""], ["1.0.0", "none"], ["b13004", "<= 55d4206c8"], ["b13004", "< 1.8.4"], ["1.53.3", "1.7.0>=, < 1.24.0"],
    ["2.7.0", "<2.6.1, <3.0.0-beta.9"], ["1.0.0", "[0.9.0, 2.0.0)"], ["1.0.0", "2.0.0, or earlier"], ["1.0.0", "~> 0.9"], ["1.0.0", "1.x"], ["1.0.0", "<= 0.5 or so; < 0.2"], ["1.0.0", "< 2.0.0, >= 2.0.0"], ["1.0.0", ">= 2.0.0, < 2.0.0"], ["1.0.0", "< 2.0.0, < 1.5.0, >= 0.5.0"],
  ])("%s in %p is left for a person", (version, range) => { expect(inRange(version, range)).toBe("review") })

  test.each([
    ["4.13.27", ">= 4.12.0", "4.13.27", true], ["4.13.26", ">= 4.12.0", "4.13.27", false], ["5.0.1", ">= 4.12.0", "4.13.27", true],
    ["4.13.27", ">= 4.0.0, < 5", "4.13.27", false], ["1.9.0", ">= 1.0.0", "1.8.2, 2.3.0", false], ["2.1.0", ">= 1.0.0", "1.8.2, 2.3.0", false],
    ["1.0.0", ">= 0.1.0", "", false], ["2.3.0", ">= 2.0.0", "<= 2.3.0", false], ["0.103.16", ">= 0.101.0", ">= 0.103.12, >= 0.104.0-alpha.6", true],
    ["1.9.1", ">= 1.0.0", "1.8.2, 1.9.5", false], ["1.8.3", ">= 1.0.0", "1.8.2, 1.9.5", true], ["3.0.0", ">= 1.0.0", "not in 2.0.0", false], ["2.0.0", "see the notes", "1.0.0", false],
  ] as const)("%s with range %p fixed in %p is past the fix: %p", (version, range, fixed, want) => {
    expect(pastFix(version, range, fixed)).toBe(want)
  })
})

describe("dependency audit: the run itself", () => {
  test("the bridge meets the settings half of the Sparkle advisory, and a comment or a false value does not", async () => {
    const script = await Bun.file(join(root, "scripts/build-bridge.sh")).text(), on = /<key>SURequireSignedFeed<\/key>\s*<true\/>/
    expect(requiresSignedFeed(script)).toBe(true)
    expect(requiresSignedFeed(script.replace(on, "<key>SURequireSignedFeed</key><false/>"))).toBe(false)
    expect(requiresSignedFeed(script.replace(on, found => `<!-- ${found} -->`))).toBe(false)
  })

  test("a checkout it cannot read exits 2, not 1", () => {
    const empty = mkdtempSync(join(tmpdir(), "interceptor-audit-"))
    try {
      const run = Bun.spawnSync([process.execPath, join(root, "scripts/audit-deps.ts"), empty], { env: { ...process.env, GITHUB_TOKEN: "unused" }, stdout: "pipe", stderr: "pipe" })
      expect(run.exitCode).toBe(2)
      expect(run.stderr.toString()).toContain("INCOMPLETE")
    } finally { rmSync(empty, { recursive: true, force: true }) }
  }, 30_000)
})

// The whole script on this repository's own pins, against the canned sources in fixtures/audit-deps-sources.ts.
describe.skipIf(process.platform === "win32")("dependency audit: sources", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "interceptor-audit-sources-"))
    for (const path of ["bun.lock", ".bun-version", "interceptor-desktop/Cargo.lock", "interceptor-bridge/Package.resolved", "scripts/build-bridge.sh", "scripts/fetch-desktop-engines.ts", "scripts/installer/windows-toolchain.lock.json", "ios/InterceptorCompanion/Scripts/fetch-idevice.sh"]) {
      mkdirSync(dirname(join(dir, "tree", path)), { recursive: true })
      copyFileSync(join(root, path), join(dir, "tree", path))
    }
    mkdirSync(join(dir, "tree/.github/workflows"), { recursive: true })
    writeFileSync(join(dir, "tree/.github/workflows/ci.yml"), `      - uses: actions/checkout@${"c".repeat(40)}\n`)
    writeFileSync(join(dir, "tree/scripts/audit-deps.accepted.json"), "[]")
    mkdirSync(join(dir, "bin"))
    writeFileSync(join(dir, "bin/git"), `#!/bin/sh\nprintf '${"c".repeat(40)}\\trefs/tags/v4.3.1\\n'\n`, { mode: 0o755 })
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  let runs = 0
  const audit = (answers: Record<string, unknown>, cached?: string, where = ".cache") => {
    const home = join(dir, `home-${runs++}`)
    for (const at of ["tmp", join(where, "interceptor-audit-github")]) mkdirSync(join(home, at), { recursive: true })
    if (cached) writeFileSync(join(home, where, "interceptor-audit-github", new Bun.CryptoHasher("sha256").update(cached).digest("hex") + ".json"), "null")
    const run = Bun.spawnSync([process.execPath, "--preload", join(root, "test/fixtures/audit-deps-sources.ts"), join(root, "scripts/audit-deps.ts"), join(dir, "tree")], {
      env: { ...process.env, HOME: home, TMPDIR: join(home, "tmp"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_TOKEN: "unused", AUDIT_CASE: JSON.stringify(answers) }, stdout: "pipe", stderr: "pipe",
    })
    return { code: run.exitCode, text: run.stdout.toString() + run.stderr.toString() }
  }
  const publisher = (repo: string) => `repos/${repo}/security-advisories`
  const advisory = (name: string, range: string) => [{ ghsa_id: "GHSA-test-only", severity: "low", summary: "canned", vulnerabilities: [{ package: { name }, vulnerable_version_range: range, patched_versions: "" }] }]
  const unlisted = { responses: [], nextPageToken: "" }
  const npm = publisher("pub/hono"), rust = publisher("pub/proc-macro2"), swift = publisher("apple/swift-nio"), actions = publisher("actions/checkout")

  test("empty answers from every source pass", () => {
    const { code, text } = audit({})
    expect(text).toContain("RESULT: nothing open")
    expect(code).toBe(0)
  }, 60_000)

  test.each([
    ["an npm publisher", { [npm]: 404 }, "GitHub has nothing at repos/pub/hono/"], ["a Rust publisher", { [rust]: 404 }, "GitHub has nothing at repos/pub/proc-macro2/"],
    ["a Swift publisher", { [swift]: 404 }, "GitHub has nothing at repos/apple/swift-nio/"], ["an action's publisher", { [actions]: 404 }, "GitHub has nothing at repos/actions/checkout/"],
    ...["npm", "rust", "swift", "nuget", "actions", "maven"].map(e => [`GitHub's reviewed ${e} list`, { [`ecosystem=${e}`]: 404 }, `GitHub has nothing at advisories?per_page=100&ecosystem=${e}`] as const),
    ["deps.dev on a package", { versionbatch: unlisted, "api.deps.dev/v3/": 404 }, "api.deps.dev answered 404 for /v3/systems/"],
    ["part of OSV's answer", { querybatch: { results: [] } }, "OSV answered 0 of"],
    ["part of NVD's answer", { "nvd.nist.gov": { vulnerabilities: [], totalResults: 3 } }, "NVD sent 0 of 3"],
  ] as [string, Record<string, unknown>, string][])("a missing answer from %s exits 2", (_, answers, reason) => {
    const { code, text } = audit(answers)
    expect(text).toContain(`INCOMPLETE: ${reason}`)
    expect(code).toBe(2)
  }, 60_000)

  // The answer arrives, but the field that a later check starts from is not in it.
  const release = { published_at: "2026-06-10T00:00:00Z", body: `https://pdfium.googlesource.com/pdfium/+/${"d".repeat(40)}` }
  test.each([
    ["a PDFium release with an empty body and no date", { "/releases/tags/": { published_at: null, body: "" } }, "the answer names no commit for PDFium"],
    ["a PDFium release without a date", { "/releases/tags/": { ...release, published_at: null } }, "the answer gives no publish date for PDFium"],
    ["a PDFium release dated in the future", { "/releases/tags/": { ...release, published_at: "2999-01-01T00:00:00Z" } }, "the answer gives no publish date for PDFium"],
    ["a tag without its commit", { "repos/oven-sh/bun/commits/": {} }, "the answer names no commit for oven-sh/bun"],
    ["a codec list that was cut off", { "/git/trees/third": { truncated: true, tree: [{ type: "commit", path: "zlib", sha: "b".repeat(40) }] } }, "GitHub cut off the file list"],
    ["an iPhone archive lock file with no crates", { "raw.githubusercontent.com": '[[package]]\nname = "companion"\nversion = "1.0.0"\n' }, "iOS companion: its lock file lists no crates"],
    ["a package record without its links", { versionbatch: unlisted, "/versions/": {} }, "deps.dev's answer for"],
    ["a reviewed record that names nothing", { "ecosystem=npm": [{ ghsa_id: "GHSA-test-only", vulnerabilities: [] }] }, "GitHub's reviewed record GHSA-test-only"],
    ["an NVD answer without its records", { "nvd.nist.gov": {} }, "NVD sent undefined of undefined"],
  ] as [string, Record<string, unknown>, string][])("%s exits 2", (_, answers, reason) => {
    const { code, text } = audit(answers)
    expect(text).toContain(`INCOMPLETE: ${reason}`)
    expect(code).toBe(2)
  }, 60_000)

  test("a cached \"not found\" exits 2 as well", () => {
    const { code, text } = audit({}, "repos/pub/hono/security-advisories?per_page=100&state=published")
    expect(text).toContain("INCOMPLETE: GitHub has nothing at repos/pub/hono/")
    expect(code).toBe(2)
  }, 60_000)

  test("an answer that somebody left in the temp folder is not read", () => {
    expect(audit({}, "repos/pub/hono/security-advisories?per_page=100&state=published", "tmp").code).toBe(0)
  }, 60_000)

  test.each([
    ["npm, a hyphen range", { [npm]: advisory("hono", "0.0.1 - 999.0.0") }],
    ["npm, ranges run together", { [npm]: advisory("hono", "< 0.0.1, >= 0.0.2 < 999.0.0") }],
    ["npm, a range nobody can parse", { [npm]: advisory("hono", "2.0.0, or earlier") }],
    ["Rust, a hyphen range", { [rust]: advisory("proc-macro2", "0.0.1 - 999.0.0") }],
    ["Rust, the crate spelled with an underscore", { [rust]: advisory("proc_macro2", "< 999.0.0") }],
    ["Rust, no package named", { [rust]: advisory("", "< 999.0.0") }],
    ["npm, a release deps.dev does not list yet", { versionbatch: unlisted, [npm]: advisory("hono", "< 999.0.0") }],
    ["Rust, a release deps.dev does not list yet", { versionbatch: unlisted, [rust]: advisory("proc-macro2", "< 999.0.0") }],
    ["npm, a record that lists nothing it affects", { [npm]: [{ ghsa_id: "GHSA-test-only", summary: "canned", vulnerabilities: [] }] }],
    ["Swift, a record without that list", { [swift]: [{ ghsa_id: "GHSA-test-only", summary: "canned", vulnerabilities: null }] }],
    ["Swift, its own range form", { [swift]: advisory("swift-nio", "0.0.1..<999.0.0") }],
    ["Swift, a hyphen range", { [swift]: advisory("github.com/apple/swift-nio", "0.0.1 - 999.0.0") }],
    ["an action, a hyphen range", { [actions]: advisory("actions/checkout", "0.0.1 - 999.0.0") }],
    ["NuGet's reviewed list, a hyphen range", { "ecosystem=nuget": advisory("Microsoft.Windows.SDK.BuildTools", "0.0.1 - 999.0.0.0") }],
    ["PDFium, no Chrome version stated", { "nvd.nist.gov": { totalResults: 1, vulnerabilities: [{ cve: { id: "GHSA-test-only", descriptions: [{ value: "A flaw in PDFium allowed a remote attack." }] } }] } }],
  ])("a match is not lost: %s", (_, answers) => {
    const { code, text } = audit(answers)
    expect(text).toMatch(/^OPEN .*GHSA-test-only/m)
    expect(code).toBe(1)
  }, 60_000)

  test("the same record outside the pinned version passes", () => {
    expect(audit({ [npm]: advisory("hono", "0.0.1 - 0.0.2"), [swift]: advisory("swift-nio", "0.0.1..<0.0.2") }).code).toBe(0)
  }, 60_000)
})
