/**
 * daemon/setup.ts — the popup's look at the AI apps on this computer, and its install into one of them.
 *
 * The installed `interceptor setup` does the work (cli/commands/setup.ts), started without a shell and with fixed
 * arguments, so the right program lands in an app's config. Who may ask is decided in index.ts.
 */
import { basename, dirname, isAbsolute, join } from "node:path"
import type { SetupAppId } from "../shared/setup-apps"

const LIMIT_MS = 20_000

/** The installed command, by the places the packages put it. A daemon run from source has none, unless it is named. */
export function interceptorCli(daemon = process.execPath, named = process.env.INTERCEPTOR_SETUP_CLI): string | undefined {
  const name = process.platform === "win32" ? "interceptor.exe" : "interceptor", here = dirname(daemon)
  const places = named ? [named] : !basename(daemon).startsWith("interceptor-daemon") ? [] : [
    join(here, name),               // Linux Full
    join(here, "..", name),         // Windows
    join(here, "..", "dist", name), // Linux Browser-only, and an install from source
    ...(process.platform === "darwin" ? ["/usr/local/bin/interceptor"] : []),
  ]
  // Bun.which on a full path is null for a folder: on a Mac the second place is our own folder in another spelling.
  return places.find(path => isAbsolute(path) && basename(path) === name && Bun.which(path))
}

let last: Promise<unknown> = Promise.resolve()

/** One at a time, so that two presses never write the same file together. */
export function runSetup(cli: string, install?: SetupAppId): Promise<object> {
  const run = last.then(async (): Promise<object> => {
    const child = Bun.spawn([cli, "setup", ...(install ? ["install", install] : ["status"]), "--json"], {
      cwd: dirname(cli), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: LIMIT_MS,
    })
    const said = await new Response(child.stdout).text()
    await child.exited
    const { data, ...answer } = JSON.parse(said)
    return { ...answer, ...data }
  }).catch(err => ({ success: false, error: `setup did not answer: ${(err as Error).message}` }))
  last = run
  return run
}
