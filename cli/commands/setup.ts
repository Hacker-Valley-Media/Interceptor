/**
 * cli/commands/setup.ts — `interceptor setup status` and `interceptor setup install <app>`.
 *
 * One table of the AI apps a person may have, over the two installers (skills.ts, mcp/install.ts).
 * It adds only what is missing, says for each part what happened, and has no install code of its own.
 * The buttons in the pill and the extension popup run it. It never starts or asks the daemon.
 */
import { existsSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"
import type { AppStatus, InstallReport, SetupAppId } from "../../shared/setup-apps"
import { findHarness, harnessById } from "../live/harnesses"
import { applyClient, CLIENTS, serverState } from "../mcp/install"
import { adoptSkill, allTargets, discoverSkills, resolvePackDir, skillState } from "./skills"

type Env = Record<string, string | undefined>
type App = {
  id: SetupAppId
  label: string
  /** Target in skills.ts and client in mcp/install.ts. */
  skills?: string
  mcp?: string
  /** Set when only a part of the app loads the skills. */
  skillsOnlyIn?: string
}

export const SETUP_APPS: App[] = [
  // The Code tab is the only one documented to load skills from this Mac.
  { id: "claude-desktop", label: "Claude", mcp: "claude-desktop", skills: "claude", skillsOnlyIn: "Code tab" },
  { id: "claude", label: "Claude Code", mcp: "claude", skills: "claude" },
  // Only where Live has it too: on a Mac.
  ...(harnessById("chatgpt") ? [{ id: "chatgpt" as const, label: "ChatGPT", mcp: "codex", skills: "codex" }] : []),
  { id: "codex", label: "Codex", mcp: "codex", skills: "codex" },
  { id: "gemini", label: "Gemini CLI", mcp: "gemini" },
  { id: "cursor", label: "Cursor", mcp: "cursor" },
  { id: "openclaw", label: "OpenClaw", skills: "openclaw" },
  { id: "opencode", label: "OpenCode", skills: "opencode" },
]

export type SetupOptions = { home?: string; env?: Env; packDir?: string | null; execPath?: string; chatgpt?: boolean }
type Row = { app: App; ids: string[]; label: string; env: Env }

const real = (path: string) => { try { return realpathSync(path) } catch { return resolve(path) } }

/** Whether Codex has a settings folder of its own here, and not the one it shares with the ChatGPT app. */
export function ownCodexHome(home = homedir(), env: Env = process.env): boolean {
  const codexHome = join(home, ".codex")
  return real(env.CODEX_HOME || codexHome) !== real(codexHome)
}

/** The apps that are here. ChatGPT and Codex are one row while they share one settings folder. */
function rows(o: SetupOptions): Row[] {
  const home = o.home ?? homedir()
  const env = o.env ?? process.env
  const app = harnessById("chatgpt")
  const chatgpt = !!app && (o.chatgpt ?? findHarness(app, {}) !== null)
  const shared = !ownCodexHome(home, env)
  return SETUP_APPS.flatMap((app): Row[] => {
    if (app.id === "chatgpt") {
      if (!chatgpt) return []
      // The app is not started from a terminal, so it does not see a CODEX_HOME that is set there.
      return [{ app, ids: shared ? ["chatgpt", "codex"] : ["chatgpt"], label: shared ? "ChatGPT and Codex" : app.label, env: { ...env, CODEX_HOME: undefined } }]
    }
    if (app.id === "codex" && chatgpt && shared) return []
    // Its skills folder is not enough: Claude's Code tab reads that one too, and an install for Claude makes it.
    if (app.id === "claude") return existsSync(join(home, ".claude.json")) ? [{ app, ids: [app.id], label: app.label, env }] : []
    const client = CLIENTS.find(c => c.id === app.mcp)
    const target = allTargets(home, env).find(t => t.id === app.skills)
    const here = client ? client.detect(home, env) : !!target && existsSync(target.parent)
    return here ? [{ app, ids: [app.id], label: app.label, env }] : []
  })
}

/** Undefined when the app takes no skills. No skills in the list: this Interceptor came without them. */
function skillsPart(row: Row, o: SetupOptions) {
  const target = allTargets(o.home ?? homedir(), row.env).find(t => t.id === row.app.skills)
  const packDir = o.packDir === undefined ? resolvePackDir() : o.packDir
  return target && { target, skills: packDir ? discoverSkills(packDir) : [] }
}

function statusOf(row: Row, o: SetupOptions): AppStatus {
  const status: AppStatus = { id: row.app.id, ids: row.ids, label: row.label, missing: false }
  const part = skillsPart(row, o)
  if (part) {
    const states = part.skills.map(s => ({ name: s.name, state: skillState(part.target, s) }))
    const yours = states.filter(s => s.state === "yours").map(s => s.name)
    const state = !states.length ? "unavailable" : states.some(s => s.state === "missing") ? "missing" : yours.length ? "yours" : "there"
    status.skills = { state, there: states.filter(s => s.state === "there").length, total: states.length, yours, onlyIn: row.app.skillsOnlyIn }
  }
  const client = CLIENTS.find(c => c.id === row.app.mcp)
  if (client) {
    try { status.mcp = { state: serverState(client, o.home ?? homedir(), row.env) } }
    catch (err) { status.mcp = { state: "unreadable", detail: (err as Error).message } }
  }
  status.missing = status.skills?.state === "missing" || status.mcp?.state === "missing"
  return status
}

export function setupStatus(o: SetupOptions = {}): AppStatus[] {
  return rows(o).map(row => statusOf(row, o))
}

export function setupInstall(id: string, o: SetupOptions = {}): InstallReport {
  const row = rows(o).find(r => r.ids.includes(id))
  if (!row) {
    const app = SETUP_APPS.find(a => a.id === id)
    throw new Error(app ? `${app.label} is not on this computer` : `no app named '${id}'; choose one of: ${SETUP_APPS.map(a => a.id).join(", ")}`)
  }
  const before = statusOf(row, o)
  const added: string[] = [], failed: string[] = []
  const part = skillsPart(row, o)
  for (const skill of part?.skills ?? []) {
    const result = adoptSkill(part!.target, skill, false, true)
    if (result.action === "linked") added.push(`skill ${skill.name}`)
    if (result.action === "error") failed.push(`skill ${skill.name}: ${result.detail}`)
  }
  if (part && !part.skills.length) failed.push("skills: this Interceptor came without them")

  const client = CLIENTS.find(c => c.id === row.app.mcp)
  const execPath = o.execPath ?? process.execPath
  if (before.mcp?.state === "unreadable") failed.push(`MCP server: ${before.mcp.detail}`)
  if (client && before.mcp?.state === "missing" && !(isAbsolute(execPath) && /^interceptor(\.exe)?$/i.test(basename(execPath)))) {
    // An app that is not started from a terminal cannot find a program by its name alone.
    failed.push("MCP server: this is not an installed Interceptor")
  } else if (client && before.mcp?.state === "missing") {
    const result = applyClient(client, { missingOnly: true, home: o.home, env: row.env, execPath })
    if (result.action === "installed") added.push("MCP server")
    if (result.action === "error") failed.push(`MCP server: ${result.detail}`)
  }
  return { app: statusOf(row, o), added, failed, reopen: added.length > 0 }
}

function describe(app: AppStatus): string {
  const parts: string[] = []
  if (app.mcp) parts.push(`MCP server ${{ there: "is there", missing: "is missing", yours: "is your own entry", unreadable: "cannot be read" }[app.mcp.state]}${app.mcp.detail ? ` (${app.mcp.detail})` : ""}`)
  if (app.skills) {
    const { there, total, yours, onlyIn } = app.skills
    parts.push(app.skills.state === "unavailable" ? "this Interceptor came without its skills" : `${there} of ${total} skills are there${yours.length ? `, your own: ${yours.join(", ")}` : ""}${onlyIn ? ` (used in the ${onlyIn} only)` : ""}`)
  }
  return `${app.label} [${app.id}]: ${parts.join("; ")}`
}

export function runSetupCommand(filtered: string[], jsonMode: boolean): number {
  const [, sub = "status", id] = filtered
  try {
    if (sub === "status") {
      const apps = setupStatus()
      if (jsonMode) console.log(JSON.stringify({ success: true, data: { apps } }, null, 2))
      else {
        console.log(apps.length ? apps.map(describe).join("\n") : "no AI apps found on this computer")
        if (apps.some(app => app.missing)) console.log("\nAdd what is missing: interceptor setup install <app>")
      }
      return 0
    }
    if (sub !== "install" || !id) throw new Error("usage: interceptor setup [status] | interceptor setup install <app>")
    const report = setupInstall(id)
    const ok = report.failed.length === 0
    if (jsonMode) console.log(JSON.stringify({ success: ok, ...(!ok && { error: `could not add ${report.failed.join("; ")}` }), data: report }, null, 2))
    else {
      console.log(report.added.length ? `added: ${report.added.join(", ")}` : "nothing was added")
      for (const reason of report.failed) console.log(`could not add ${reason}`)
      console.log(describe(report.app))
      if (report.reopen) console.log(`\nQuit ${report.app.label} and open it again to use it.`)
    }
    return ok ? 0 : 1
  } catch (err) {
    if (jsonMode) console.log(JSON.stringify({ success: false, error: (err as Error).message }))
    else console.error(`error: ${(err as Error).message}`)
    return 1
  }
}
