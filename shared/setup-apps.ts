/** The AI apps `interceptor setup` knows (cli/commands/setup.ts). The daemon takes no other name from the popup. */
export const SETUP_APP_IDS = ["claude-desktop", "claude", "chatgpt", "codex", "gemini", "cursor", "openclaw", "opencode"] as const
export type SetupAppId = (typeof SETUP_APP_IDS)[number]

/**
 * What the daemon says about installs when a browser registers: it does them for this one, this one has not shown that
 * it runs our extension, or the interceptor command is not beside the daemon. One from before 2.1.37 says nothing.
 */
export type SetupWord = "ready" | "unconfirmed" | "unavailable"

/** What an app has. "yours" is the person's own thing of that name, which is kept. */
export type SetupSkills = { state: "there" | "missing" | "yours" | "unavailable"; there: number; total: number; yours: string[]; onlyIn?: string }
export type SetupServer = { state: "there" | "missing" | "yours" | "unreadable"; detail?: string }
export type AppStatus = { id: SetupAppId; ids: string[]; label: string; skills?: SetupSkills; mcp?: SetupServer; missing: boolean }
/** What was done, then what is there now. `failed` holds the reasons; the rest of the parts still went ahead. */
export type InstallReport = { app: AppStatus; added: string[]; failed: string[]; reopen: boolean }

/** What the popup hears from the background. `result` is null when no answer came; nothing is sent a second time. */
export type SetupAnswer = {
  state: SetupWord | "connecting" | "old" | "none"
  result?: ({ success: boolean; error?: string; apps?: AppStatus[] } & Partial<InstallReport>) | null
}
