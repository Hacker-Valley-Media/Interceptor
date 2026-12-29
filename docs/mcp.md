# Interceptor over MCP (`interceptor mcp serve`)

Interceptor exposes its whole surface (browser, macOS, iOS, local) to any
MCP-native client — Claude Desktop, Cursor, Zed, Windsurf, custom agents — as a
small set of typed, safety-gated tools. The MCP server runs **inside** the
`interceptor` binary and shells back out to it for every call, so nothing is
re-implemented and the CLI stays the source of truth.

## Install (one command)

After the pkg is installed, `interceptor` is on your PATH. Register it into every
AI runtime on the machine with:

```sh
interceptor mcp install
```

This auto-detects **Claude Code, Codex, Gemini CLI, Cursor, and Claude Desktop**
and writes the correct config into each — no manual JSON/TOML editing. It's
idempotent (safe to re-run), and because Interceptor is a local binary already on
PATH there's no `npx`, no remote URL, and no auth step. Then restart the client.
Only Interceptor's own entry is ever changed: a config that cannot be changed without
losing something else in it is left as it is, and the command says so.

```sh
interceptor mcp install --allow destructive,arbitrary-exec  # opt in to risky verbs up front
interceptor mcp install --into claude,codex,gemini          # target specific clients
interceptor mcp install --print                             # just print config snippets, write nothing
interceptor mcp status                                      # show where it's configured
interceptor mcp uninstall                                   # remove the registration
```

`interceptor setup` shows, per AI app on this computer, which skills and MCP entry it has, and
`interceptor setup install <app>` adds only what is missing there. It never replaces an entry,
file, folder or link of the person's own. The extension popup does the same with one button, **Add
what is missing**, for people who do not use a terminal.

`interceptor mcp serve` is what the clients run under the hood (speaks MCP over stdio).

## Tools

| Tool | What it drives |
|---|---|
| `interceptor_browser` | the signed-in browser (DOM, network, tabs, editors, screenshots) |
| `interceptor_macos` | native macOS apps + OS (AX, input, capture, Apple Events, VM, runtime, personal data) |
| `interceptor_desktop` | neutral desktop commands, with availability reported by the installed platform provider |
| `interceptor_ios` | an owned, unlocked, Developer-Mode iPhone |
| `interceptor_read` | read-only observation across surfaces (auto-approvable, `readOnlyHint`) |
| `interceptor_local` | daemon-free meta (`status`, `manifest`, `diagnose`, `extensions`, …) |
| `interceptor_raw` | verbatim `interceptor` argv — **off unless** the operator allows `raw` |

On Windows and Linux the server registers five of these: `interceptor_macos`, `interceptor_ios` and their help resources exist only on a Mac. There, the `interceptor_desktop` menu and `interceptor://help/desktop` leave out what that OS's provider does not have (`shared/desktop-support.json`).

Each router takes a `verb` (from a menu folded into the tool description) and an
`args` string array of sub-verbs/flags passed verbatim to the CLI. Exact flags,
sub-verbs, and return shapes live in the discovery resources:
`interceptor://manifest`, `interceptor://help/macos`, `interceptor://help/desktop`, `interceptor://desktop/capabilities`, `interceptor://help/ios`,
`interceptor://extensions`, and `interceptor://help/{verb}`.

`interceptor_browser` also takes `steps: [{verb, args}]` in place of `verb` to run
several browser commands in one call. Each step passes the same tier check as a
single call, the first refused or failed step stops the list, and the result
holds every step's output. Use `verify` as a step to check a result: it is a
read-tier verb and also appears in the `interceptor_read` menu. The CLI's `run`
verb is arbitrary-exec over MCP, because its child steps would not pass through
the tier check; use `steps` instead.

Neutral `desktop` calls request the CLI's JSON contract after the operator
permission check. `structuredContent` preserves native refusal codes, delivery
details and image metadata, including errors marked `isError: true`. An input
delivery followed by a failed read remains `timeout_unknown_outcome`; the MCP
adapter does not replay it. This also applies to `interceptor_read` with
`surface: "desktop"` and authorized `interceptor_raw` desktop calls.

Captured trees returned by compound `act` and `open` calls use the same text
fence as reads. Native error text is fenced because its details can contain
target-provided content. Structured values retain the native contract and must
also be treated as captured data. `INTERCEPTOR_MCP_FENCE=off` remains an operator
choice. The legacy `macos` CLI output and operator allowlist rules are preserved.

## Safety — the operator controls the boundary, not the model

Every call is classified into a tier: **read**, **mutate**, **destructive**, or
**arbitrary-exec**. By default **read + mutate run**; **destructive + exec are
refused** until the operator opts in via an environment variable. A model-set
`confirm:true` is only a secondary speed-bump — it can never enable a tier the
operator did not allow.

| Env | Effect |
|---|---|
| `INTERCEPTOR_MCP_ALLOW` | comma list of `destructive`, `arbitrary-exec`, `raw`, `all`, or `surface:verb` (e.g. `macos:vm`). Unset ⇒ only read+mutate. |
| `INTERCEPTOR_MCP_FENCE` | `on` (default) wraps captured page/file/network content in an untrusted-data fence; `off` disables. |
| `INTERCEPTOR_MCP_GROUP` | tab-group for browser isolation (default `mcp-<pid>`). |

Examples:

```sh
# safe default — reads + UI input, nothing irreversible
interceptor mcp serve

# allow irreversible acts (vm delete, app quit, calendar CRUD, share) — each still needs confirm:true
INTERCEPTOR_MCP_ALLOW=destructive interceptor mcp serve

# full power incl. eval / script / runtime / raw passthrough
INTERCEPTOR_MCP_ALLOW=all,raw interceptor mcp serve
```

## Manual client config (if you skip `mcp install`)

`interceptor mcp install` writes all of these for you. They're here only for
reference or unsupported clients (`interceptor mcp install --print` emits them too).

**Claude Code CLI one-liner:** `claude mcp add --scope user interceptor -- interceptor mcp serve`

**Claude Desktop** (`claude_desktop_config.json` in `~/Library/Application Support/Claude` on a Mac, `%APPDATA%\Claude` on Windows (the package from Anthropic keeps it in `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude`), `~/.config/Claude` on Linux):

```json
{
  "mcpServers": {
    "interceptor": {
      "command": "interceptor",
      "args": ["mcp", "serve"],
      "env": { "INTERCEPTOR_MCP_ALLOW": "" }
    }
  }
}
```

**Cursor** (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "interceptor": { "command": "interceptor", "args": ["mcp", "serve"] }
  }
}
```

To enable destructive/exec verbs, set `"env": { "INTERCEPTOR_MCP_ALLOW": "destructive,arbitrary-exec" }`.
