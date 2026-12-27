/**
 * cli/macro/detach.ts: a recording or a run that lives on after the command that started it.
 *
 * The command starts this same program again on its own and waits for its first word: what it is called, or
 * why it could not start. The word comes through a file, because a pipe would close under the process that lives on.
 */
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { selfPrefix } from "../mcp/adapter"

const READY = "INTERCEPTOR_MACRO_READY"
const WAIT_MS = 25_000

type Word<T> = { ok: T } | { error: string }

/** Says the first word. Does nothing in a process nobody waits for. */
export function sayStarted(word: Word<unknown>): void {
  const path = process.env[READY]
  if (!path) return
  delete process.env[READY] // the steps it starts are not it
  try { writeFileSync(`${path}.tmp`, JSON.stringify(word), { mode: 0o600 }); renameSync(`${path}.tmp`, path) } catch {}
}

/** Starts `interceptor <args>` on its own and returns its first word. */
export async function startAlone<T>(args: string[], waitMs = WAIT_MS): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "interceptor-macro-start-"))
  const ready = join(dir, "ready")
  const [bin, ...self] = selfPrefix()
  const child = spawn(bin, [...self, ...args], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, [READY]: ready } })
  let failed: string | undefined
  child.on("error", err => { failed = err.message })
  child.unref()
  const word = (): Word<T> | undefined => { try { return JSON.parse(readFileSync(ready, "utf8")) as Word<T> } catch { return undefined } }
  try {
    for (const until = Date.now() + waitMs; Date.now() < until; await Bun.sleep(50)) {
      const gone = failed !== undefined || child.exitCode !== null || child.signalCode !== null
      const said = word()
      if (said) { if ("error" in said) throw new Error(said.error); return said.ok }
      if (gone) throw new Error(failed ?? `it ended before it started (exit code ${child.exitCode ?? child.signalCode})`)
    }
    child.kill()
    throw new Error(`it did not start within ${waitMs / 1000} seconds`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
