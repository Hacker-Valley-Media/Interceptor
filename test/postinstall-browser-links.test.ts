import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { captureShell } from "./helpers/shell-capture"

// macOS 27 denies writes into a browser's Application Support folder when that
// browser is not installed. A read-only Google folder reproduces the denial.
const home = mkdtempSync(join(tmpdir(), "postinstall-links-"))
const support = join(home, "Library/Application Support")
mkdirSync(join(support, "BraveSoftware/Brave-Browser"), { recursive: true })
mkdirSync(join(support, "Google"), { recursive: true })
chmodSync(join(support, "Google"), 0o500)
afterAll(() => {
  chmodSync(join(support, "Google"), 0o700)
  rmSync(home, { recursive: true, force: true })
})

const HOST = "NativeMessagingHosts/com.interceptor.host.json"
const SYSTEM = ["Google/Chrome", "Google/ChromeForTesting", "Application Support/Chromium", "Microsoft/Edge"]
/** This part of a script, with a folder of its own for /Library. */
const at = (part: string, library: string) => {
  const moved = part.replaceAll('"/Library', `"${library}`)
  if (part === "" || moved.replaceAll(library, "").includes("/Library/")) throw new Error("this part would touch the real /Library")
  return moved
}
const run = (input: string) => captureShell("/bin/bash", ["-s"], { input: `set -euo pipefail\nlog_install() { echo "$*" >&2; }\n${input}\necho done\n`, timeout: 5000, env: { ...process.env, RENDERED_MANIFEST: "/manifest.json" } })

test("the uninstaller takes the system links out, and only folders that are empty then", () => {
  const library = mkdtempSync(join(home, "library-"))
  for (const dir of SYSTEM) { mkdirSync(join(library, dir, "NativeMessagingHosts"), { recursive: true }); writeFileSync(join(library, dir, HOST), "{}") }
  writeFileSync(join(library, "Google/Chrome/NativeMessagingHosts/com.example.other.json"), "{}")
  const script = readFileSync(resolve(import.meta.dir, "../scripts/uninstall.sh"), "utf8")
  const start = script.indexOf('  for browser_dir in "/Library/Google/Chrome"'), last = 'rmdir "/Library/Google" "/Library/Microsoft" 2>/dev/null || true'
  const part = at(script.slice(start, script.indexOf(last) + last.length), library)
  for (let again = 0; again < 2; again++) expect(run(part)).toMatchObject({ status: 0, stdout: "done\n" })
  expect(SYSTEM.map(dir => existsSync(join(library, dir, HOST)))).toEqual([false, false, false, false])
  expect(existsSync(join(library, "Google/Chrome/NativeMessagingHosts/com.example.other.json"))).toBe(true)
  expect([join(library, "Google/ChromeForTesting"), join(library, "Application Support/Chromium"), join(library, "Microsoft")].map(dir => existsSync(dir))).toEqual([false, false, false])
  expect(existsSync(join(library, "Application Support"))).toBe(true)
})

for (const pkg of ["full", "browser"]) {
  const script = readFileSync(resolve(import.meta.dir, `../scripts/release/postinstall-${pkg}`), "utf8")
  const first = script.indexOf("# ── Link the manifest for every browser profile"), system = script.slice(first, script.indexOf("# ── Identify the installing user", first))
  const start = script.indexOf("# ── Symlink manifest into Chrome + Brave")
  const block = script.slice(start, script.indexOf("\n\n#", start))

  describe(`${pkg} postinstall native host links`, () => {
    test("every browser profile finds the host, also when nobody is logged in", () => {
      const library = mkdtempSync(join(home, "library-"))
      for (let again = 0; again < 2; again++) expect(run(at(system, library))).toMatchObject({ status: 0, stdout: "done\n", stderr: "" })
      expect(SYSTEM.map(dir => readlinkSync(join(library, dir, HOST)))).toEqual(SYSTEM.map(() => "/manifest.json"))
      expect(first).toBeGreaterThan(0)
    })

    test("a system folder that cannot be made is skipped, not fatal", () => {
      const library = mkdtempSync(join(home, "library-"))
      writeFileSync(join(library, "Google"), "")
      const result = run(at(system, library))
      expect(result).toMatchObject({ status: 0, stdout: "done\n" })
      expect(result.stderr).toContain(`skipped native host link in ${library}/Google/Chrome/NativeMessagingHosts`)
      expect(readlinkSync(join(library, "Microsoft/Edge", HOST))).toBe("/manifest.json")
    })

    test("a browser folder macOS refuses is skipped, not fatal", () => {
      const brave = join(support, "BraveSoftware/Brave-Browser/NativeMessagingHosts")
      rmSync(brave, { recursive: true, force: true })
      const result = captureShell("/bin/bash", ["-s"], {
        input: `set -euo pipefail\nlog_install() { echo "$*" >&2; }\n${block}\necho done\n`,
        timeout: 5000,
        env: { ...process.env, TARGET_HOME: home, TARGET_USER: userInfo().username, RENDERED_MANIFEST: "/manifest.json" },
      })
      expect(result.status).toBe(0)
      expect(result.stdout).toBe("done\n")
      expect(result.stderr).toContain("Google/Chrome/NativeMessagingHosts")
      expect(readlinkSync(join(brave, "com.interceptor.host.json"))).toBe("/manifest.json")
      expect(existsSync(join(support, "Google/Chrome"))).toBe(false)
    })
  })
}
