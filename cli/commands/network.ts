/**
 * cli/commands/network.ts — network on/off/log/override, net log/clear/headers, headers add/remove/clear
 */

type Action = { type: string; [key: string]: unknown }

function flagValue(filtered: string[], flag: string): string | undefined {
  const idx = filtered.indexOf(flag)
  return idx !== -1 ? filtered[idx + 1] : undefined
}

const SINCE_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/**
 * `--since` takes a duration back from now (500ms, 30s, 5m, 2h, 1d) or an
 * epoch-milliseconds timestamp. Entry timestamps are epoch ms, so a bare small
 * number would silently match everything; it is rejected instead.
 */
export function parseSince(raw: string | undefined, now = Date.now()): number | undefined {
  if (raw === undefined) return undefined
  const m = /^(\d+)(ms|s|m|h|d)$/i.exec(raw.trim())
  if (m) return now - parseInt(m[1], 10) * SINCE_UNITS[m[2].toLowerCase()]
  if (/^\d{11,}$/.test(raw.trim())) return parseInt(raw, 10)
  console.error(`error: --since takes a duration (500ms, 30s, 5m, 2h, 1d) or an epoch-ms timestamp, got '${raw}'`)
  process.exit(1)
}

function flagPresent(filtered: string[], flag: string): boolean {
  return filtered.includes(flag)
}

function splitPatterns(raw: string | undefined): string[] {
  if (!raw) return ["<all_urls>"]
  return raw.split(",").map((p) => p.trim()).filter(Boolean)
}

function pageCommPatterns(filtered: string[]): string[] {
  return splitPatterns(
    flagValue(filtered, "--pattern") ||
    flagValue(filtered, "--patterns") ||
    flagValue(filtered, "--filter")
  )
}

/**
 * A header rule for every site (the default, as always), or with
 * `--domain <host>` for that host and its subdomains only. The scoped rule is
 * a separate action type so that an older extension refuses it.
 */
function headerRule(filtered: string[], operation: "set" | "remove"): { type: string; [key: string]: unknown } {
  const i = filtered.indexOf("--domain")
  // No --domain: exactly what was always sent, whatever the words are.
  if (i === -1) return { type: "headers_modify", rules: [operation === "set" ? { operation, header: filtered[2], value: filtered[3] } : { operation, header: filtered[2] }] }
  const domain = (filtered[i + 1] ?? "").trim().toLowerCase()
  if (!/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(domain)) throw new Error("headers --domain takes a host name such as api.example.com (no scheme, port or path)")
  // A scoped rule is strict about its words: a half-read command must not set or strip the wrong header.
  const words = filtered.filter((_, at) => at !== i && at !== i + 1).slice(2)
  const usage = operation === "set" ? "headers add <name> <value> --domain <host>" : "headers remove <name> --domain <host>"
  // A word that starts with -- is a flag, never a header name or value: `add X-Test --reload` must not set "--reload".
  if (words.length !== (operation === "set" ? 2 : 1) || words.some(w => !w || w.startsWith("--"))) throw new Error(`usage: interceptor ${usage}`)
  const rule = operation === "set" ? { operation, header: words[0], value: words[1] } : { operation, header: words[0] }
  return { type: "headers_modify_scoped", domain, rules: [rule] }
}

/** Said on stderr when a header rule is set for every site. */
export const GLOBAL_HEADER_RULE_WARNING =
  "this rule changes requests to every site in this browser profile and stays after a restart, until 'interceptor headers clear'. Pass --domain <host> to limit it to one site."

/** The stderr line for a header action, or nothing: only a rule for every site is warned about. */
export function headerRuleWarning(action: { type: string; rules?: unknown }): string | undefined {
  return action.type === "headers_modify" && Array.isArray(action.rules) && action.rules.length > 0 ? `warning: ${GLOBAL_HEADER_RULE_WARNING}` : undefined
}

export function parseNetworkCommand(filtered: string[]): Action {
  const cmd = filtered[0]

  switch (cmd) {
    case "network":
      switch (filtered[1]) {
        case "on":
          return { type: "network_intercept", patterns: filtered.slice(2), enabled: true }
        case "off":
          return { type: "network_intercept", patterns: [], enabled: false }
        case "log":
          return {
            type: "network_log",
            since: parseSince(flagValue(filtered, "--since")),
            limit: filtered.includes("--limit") ? parseInt(filtered[filtered.indexOf("--limit") + 1]) : undefined
          }
        case "override":
          if (filtered[2] === "on") {
            return { type: "network_override", enabled: true, rules: JSON.parse(filtered[3] || "[]") }
          }
          if (filtered[2] === "off") {
            return { type: "network_override", enabled: false, rules: [] }
          }
          console.error("error: unknown network override subcommand. Use: on, off")
          process.exit(1)
          break
        default:
          console.error("error: unknown network subcommand. Use: on, off, log, override")
          process.exit(1)
      }
      break

    case "net":
      // Bare `net` (flags only) means `net log`: every round-2 trial error
      // "unknown net subcommand" was a bare `net`.
      switch (filtered[1] && !filtered[1].startsWith("-") ? filtered[1] : "log") {
        case "monitor": {
          const sub = filtered[2]
          if (sub === "on") {
            return {
              type: "page_comm_enable",
              reload: flagPresent(filtered, "--reload") || flagPresent(filtered, "--from-start"),
              patterns: pageCommPatterns(filtered),
              persistAcrossSessions: flagPresent(filtered, "--persist")
            }
          }
          if (sub === "off") return { type: "page_comm_disable" }
          if (sub === "status") return { type: "page_comm_status" }
          console.error("error: unknown net monitor subcommand. Use: on, off, status")
          process.exit(1)
        }
        case "page-comm": {
          const sub = filtered[2]
          if (sub === "log") {
            return {
              type: "page_comm_log",
              filter: flagValue(filtered, "--filter"),
              entryType: flagValue(filtered, "--type"),
              since: parseSince(flagValue(filtered, "--since")),
              limit: flagValue(filtered, "--limit") ? parseInt(flagValue(filtered, "--limit")!) : undefined
            }
          }
          if (sub === "clear") return { type: "page_comm_clear" }
          console.error("error: unknown net page-comm subcommand. Use: log, clear")
          process.exit(1)
        }
        case "log": {
          const formatRaw = filtered.includes("--format") ? filtered[filtered.indexOf("--format") + 1] : undefined
          const allowedFormats = new Set(["text", "json", "har", "pcapng"])
          if (formatRaw && !allowedFormats.has(formatRaw)) {
            console.error(`error: --format must be one of text|json|har|pcapng (got '${formatRaw}')`)
            process.exit(1)
          }
          return {
            type: "net_log",
            filter: filtered.includes("--filter") ? filtered[filtered.indexOf("--filter") + 1] : undefined,
            since: parseSince(flagValue(filtered, "--since")),
            limit: filtered.includes("--limit") ? parseInt(filtered[filtered.indexOf("--limit") + 1]) : undefined,
            format: formatRaw,
            out: filtered.includes("--out") ? filtered[filtered.indexOf("--out") + 1] : undefined,
            // exports keep captured auth headers by default; this opt-in
            // strips credentials from the encoded output (issue #160).
            redactAuth: filtered.includes("--redact-auth") || undefined
          }
        }
        case "clear":
          return { type: "net_clear" }
        case "headers":
          return {
            type: "net_headers",
            filter: filtered.includes("--filter") ? filtered[filtered.indexOf("--filter") + 1] : undefined
          }
        default:
          console.error(`error: unknown net subcommand '${filtered[1]}'. Use: log (the default), capture, clear, headers, monitor, page-comm`)
          process.exit(1)
      }
      break

    case "headers":
      switch (filtered[1]) {
        case "add":
          return headerRule(filtered, "set")
        case "remove":
          return headerRule(filtered, "remove")
        case "clear":
          // It removes every header rule. Taking a host here would read as "only that host" and still clear them all.
          if (filtered.includes("--domain")) throw new Error("headers clear removes every header rule and takes no --domain")
          return { type: "headers_modify", rules: [] }
        default:
          console.error("error: unknown headers subcommand. Use: add, remove, clear")
          process.exit(1)
      }
      break

    default:
      console.error(`error: unknown network command '${cmd}'`)
      process.exit(1)
  }
  // TypeScript requires a return — unreachable after process.exit
  throw new Error("unreachable")
}
