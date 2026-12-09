/**
 * daemon/macro-cli.ts — how the daemon starts `interceptor` for macro saves and runs.
 */
import { statSync } from "node:fs"
import { dirname, join } from "node:path"
import { SESSION_ID_ENV_KEYS } from "../cli/parse"

/** Where the macOS installer puts the CLI. The daemon sits in the support folder, the CLI does not. */
export const MACOS_PKG_CLI_PATHS = ["/usr/local/bin/interceptor", "/Library/Application Support/Interceptor/interceptor"]

export type CliLookup = {
  env?: Record<string, string | undefined>
  execPath?: string
  argv1?: string
  platform?: string
  isFile?: (path: string) => boolean
}

const regularFile = (path: string): boolean => { try { return statSync(path).isFile() } catch { return false } }

/**
 * The command that starts the CLI, or undefined. Only regular files count: on a
 * case-insensitive disk `<support folder>/../interceptor` is the `Interceptor`
 * folder itself, not the CLI.
 */
export function cliCommand(o: CliLookup = {}): string[] | undefined {
  const env = o.env ?? process.env
  const execPath = o.execPath ?? process.execPath
  const argv1 = "argv1" in o ? o.argv1 : process.argv[1]
  const platform = o.platform ?? process.platform
  const isFile = o.isFile ?? regularFile
  if (env.INTERCEPTOR_CLI_BIN) return [env.INTERCEPTOR_CLI_BIN]
  if (argv1 && (argv1.endsWith(".ts") || argv1.endsWith(".js"))) return [execPath, join(dirname(argv1), "..", "cli", "index.ts")]
  const dir = dirname(execPath)
  const name = platform === "win32" ? "interceptor.exe" : "interceptor"
  const candidates = [join(dir, "..", name), join(dir, name), join(dir, "..", "dist", name), ...(platform === "darwin" ? MACOS_PKG_CLI_PATHS : [])]
  const found = candidates.find(isFile)
  return found ? [found] : undefined
}

// Agent-shell scope that a daemon started from that shell would otherwise pass on:
// a session id puts runs in that agent's soft tab group, IN_RUN makes every run
// refuse as nested, MCP marks the caller as model-driven.
const INHERITED_SCOPE_KEYS = [...SESSION_ID_ENV_KEYS, "INTERCEPTOR_GROUP", "INTERCEPTOR_CONTEXT", "INTERCEPTOR_IN_RUN", "INTERCEPTOR_MCP"]

/** The environment for a run or save the extension asked for: the daemon's, minus the scope of whoever started the daemon. */
export function macroChildEnv(base: Record<string, string | undefined>, extra: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !INHERITED_SCOPE_KEYS.includes(k)) out[k] = v
  return { ...out, ...extra }
}
