import { expect, test } from "bun:test"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = join(import.meta.dir, "..")

// Chrome keeps running the worker it has stored while the file name stays the same, so an update needs a new name (#393).
test.skipIf(process.platform === "win32")("the built Chromium extension names its worker file after the version", () => {
  const dir = mkdtempSync(join(tmpdir(), "interceptor-worker-name-"))
  try {
    cpSync(join(root, "extension"), join(dir, "extension"), { recursive: true, filter: (p) => !/\/extension\/(dist|src)/.test(p) })
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"))
    const { version } = JSON.parse(readFileSync(join(root, "extension/manifest.json"), "utf8"))
    // The function from the build script itself; only the bundler is a stand-in.
    const run = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `
      EXT_DEFINE=x
      bun() { if [[ "$2" == extension/src/background.ts ]]; then echo worker > extension/dist/background.js; fi; }
      eval "$(sed -n '/^build_extension() {/,/^}/p' "$1")"
      build_extension`, "test", join(root, "scripts/build.sh")], { cwd: dir, timeout: 30_000 })
    expect(run.stderr.toString()).toBe("")
    const built = JSON.parse(readFileSync(join(dir, "extension/dist/manifest.json"), "utf8"))
    expect(built.background.service_worker).toBe(`background-${version}.js`)
    expect(readFileSync(join(dir, `extension/dist/background-${version}.js`), "utf8")).toBe("worker\n")
    expect(existsSync(join(dir, "extension/dist/background.js"))).toBe(false)
    expect({ ...built, background: null }).toEqual({ ...JSON.parse(readFileSync(join(root, "extension/manifest.json"), "utf8")), background: null })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
