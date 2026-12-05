import { test, expect } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

for (const scenario of ["setup", "missing", "mixed", "wrong-platform", "adhoc", "device"] as const) {
  test(`Xcode runner setup and staging: ${scenario}`, () => {
    const root = mkdtempSync(join(tmpdir(), "ios-simulator-setup-"))
    try {
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures/ios-simulator-setup.ts"), root, scenario], {
        timeout: 6000, env: { ...process.env, INTERCEPTOR_NO_XCODE: "", INTERCEPTOR_IOS_TEAM: "", DEVELOPMENT_TEAM: "",
          INTERCEPTOR_RUNNER_DIR: join(root, "override"), INTERCEPTOR_IOS_SECRETS_PATH: join(root, "secrets.json"),
          INTERCEPTOR_IOS_STATE_PATH: join(root, "state.json") },
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}
