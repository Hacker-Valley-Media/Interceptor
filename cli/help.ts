// Curated, full-contract help for commands whose flags/semantics don't fit the
// one-line auto-extraction below. The primary consumer here is an AI agent that
// runs `interceptor <cmd> --help` mid-task — often without the skill reference
// loaded — so this block carries everything needed to form a correct invocation
// in one shot (flags, accepted inputs, response shape, an example).
import { COMMAND_SPECS, visibleCommands, type ListingSurfaces } from "./manifest"
import { filterDesktopHelp, hostDesktopOs } from "../shared/desktop-support"

const COMMAND_HELP: Record<string, string> = {
  update: [
    "interceptor update: check Interceptor releases",
    "",
    "  interceptor update             Check now; reports selected release, eligibility or observed error",
    "  interceptor update status      Read the retained check lifecycle, feed and schedule",
    "",
    "Notes:",
    "  - Full installs check once a day. A newer release opens the update window: Skip This",
    "    Version, Remind Me Later, Install Update. Nothing downloads or installs until you click;",
    "    after the download, Install and Relaunch installs it. A slow check returns 'checking'",
    "    and status records its result.",
    "  - macOS: the window is Sparkle's, in the bridge app; browser-only installs get",
    "    'interceptor upgrade --full' guidance instead.",
    "  - Windows/Linux Full: the provider reads the signed feed on updates.hackervalley.media and",
    "    verifies the installer (signed SHA-256 and length; Authenticode on Windows). An agent finds",
    "    a button with 'interceptor desktop find \"Install Update\" --app interceptor-desktop' (Linux:",
    "    --app interceptor-overlay) and presses it with 'interceptor desktop click <ref>'.",
    "  - INTERCEPTOR_AUTO_UPDATE=off in the provider's login environment stops the daily checks.",
    "  - Browser-only Windows/Linux installs update by running a newer installer.",
  ].join("\n"),
  daemon: [
    "interceptor daemon — local daemon lifecycle control",
    "",
    "  interceptor daemon stop [--reason installer|manual] [--timeout 10000]",
    "",
    "The stop command never auto-starts a daemon. It authenticates with the current-user lock token,",
    "waits for the locked PID to exit and both loopback ports to close, and never prints the token.",
  ].join("\n"),
  save: [
    "interceptor save — write page-produced bytes to disk (no downloads shelf, Save dialog, clipboard, or CDP)",
    "",
    "  interceptor save --out <abs-path> <expr>     evaluate <expr> in the page, stream its bytes to <abs-path>",
    "",
    '<expr> may return: Blob | File | ArrayBuffer | typed array | "blob:..." URL string | { url | blobUrl | href }',
    "",
    "Flags:",
    "  --out <path>      required; absolute path (writes anywhere the daemon user can write)",
    "  --isolated        evaluate <expr> in the ISOLATED world (default: MAIN)",
    "  --chunk-size <n>  stream chunk size in bytes (default: 1048576)",
    "  --json            structured result: { success, path, bytes, chunks, sha256 }",
    "  --context <id>    target browser context when multiple are connected",
    "  --tab <id>        target a specific tab",
    "",
    "Notes:",
    "  - `save` must be the first token so the CLI routes over the WebSocket sink.",
    "  - Other flags may appear in any position; they are kept out of <expr>.",
    "  - Integrity-checked: a byte-count mismatch discards the file and fails.",
    "  - Works on strict-CSP / Trusted-Types pages (same bypass as `eval`).",
    "",
    "Example:",
    '  interceptor save --json --context main --tab 123 --out /tmp/clip.webm "window.__out.video"',
  ].join("\n"),
}

// Per-command help — a curated COMMAND_HELP block when present, otherwise
// extracted from the HELP string below by matching lines that begin with
// "  interceptor <cmd> ". User types `interceptor <cmd> --help` (or `-h`) and
// gets exactly the slice for that command.
export function helpForCommand(cmd: string, sub?: string): string | null {
  // The voice loop exists on a Mac only: elsewhere it is not a command, so it has no page.
  if (cmd === "live" && process.platform !== "darwin") return null
  if ((cmd === "desktop" || cmd === "macos") && sub === "stream") return [
    `interceptor ${cmd} stream start [--app <name> | --window <native-id> | --display <native-id>]`,
    `interceptor ${cmd} stream record start [--sid <sid>] --media [--record-audio none|system]`,
    `interceptor ${cmd} stream record status|stop [--sid <sid>]`,
    "Media source candidate: Mac15+ native H264/MP4; Windows/Linux MJPEG/Matroska with measured frame-arrival times. Finalized replies include an exclusive private file, source identity and SHA256.",
    "Counter-only record syntax remains available without --media. Mac system audio requires an explicit display; portable audio synchronization is unavailable. Current grouped tests and installed qualification remain open.",
  ].join("\n")
  if (cmd === "desktop") {
    if (["status", "capabilities", "providers"].includes(sub ?? "")) return "interceptor desktop status|capabilities|providers: negotiated native provider, version, session, permissions and operation capabilities."
    if (sub === "files") return [
      "interceptor desktop files watch <absolute-path>",
      "interceptor desktop files unwatch <absolute-path>",
      "interceptor desktop files recent [--limit 0..1000]",
      "interceptor desktop files open [--pid <positive-pid>] [--limit 0..100]",
      "Watch keeps the original file/directory object, observes direct changes, and returns watching/eventPath. Events may coalesce. Unwatch returns path/removed.",
      "Recent returns ordered path/timestamp/event records (default 20). History ends when the provider exits; 64 watches, 1000 entries/1MiB history, private 4MiB rolling event log.",
      "Open returns files/count/partial/scope and coverage counts (default 100), with a five-second deadline. Accessible current-user paths only; Windows/Linux also require the current graphical login. Coverage is partial.",
      "Unsupported filters, extra selectors, unknown flags and malformed integers refuse before native calls. Read-only recent/open and mutating watch/unwatch retain the same MCP policy.",
    ].join("\n")
    const native = helpForCommand("macos", sub)
    if (sub && !native) return null
    const page = ["interceptor desktop status|capabilities|providers", "Available operations depend on the installed native provider and target. Inspect capabilities before acting.", native?.split("\n").filter(l => !/macos screenshot .*--(out|region)\b/.test(l)).join("\n").replaceAll("interceptor macos", "interceptor desktop") ?? ""].join("\n") // --out is the Mac CLI's; desktop providers save with --save
    // Windows and Linux leave out the commands their provider does not have (shared/desktop-support.json).
    const os = hostDesktopOs()
    return os ? filterDesktopHelp(page, os) : page
  }
  const footer = `Run 'interceptor help --all' for the full command list, or 'interceptor ${cmd} -h' is an alias for --help.`
  // per-verb returns semantics from the manifest spec, so an
  // agent forming an invocation also learns exactly what comes back.
  const spec = COMMAND_SPECS.find(s => s.name === cmd)
  const semantics: string[] = []
  if (spec) {
    semantics.push("", `Returns: ${spec.returns}`)
    if (spec.example) semantics.push(`Example: ${spec.example}`)
  }
  const curated = COMMAND_HELP[cmd]
  if (curated && !sub) {
    return [curated, ...semantics, "", footer].join("\n")
  }
  // A curated page that documents the sub-verb answers for it too
  // (`help update status`).
  if (curated && sub && curated.includes(`interceptor ${cmd} ${sub}`)) {
    return [curated, ...semantics, "", footer].join("\n")
  }
  // `help macos tree` / `help ios click`: only that sub-verb's lines. The
  // unknown-flag error tells agents to run `help <cmd>`; a page that answers
  // "no help" for a listed verb sent them guessing (106+ results, 2026-09-10).
  const lines = HELP.split("\n")
  const matched: string[] = []
  for (const line of lines) {
    const m = line.match(/^\s+interceptor\s+(\S+)(?:\s+(\S+))?/)
    // Grouped sub-verbs (`interceptor ios tree|find|inspect …`) match any of
    // their alternatives, so `help ios tree` finds the line.
    if (m && m[1] === cmd && (!sub || (m[2] ?? "").split("|").includes(sub))) {
      matched.push(line)
    }
  }
  if (matched.length) {
    return [
      `interceptor ${cmd}${sub ? ` ${sub}` : ""} — usage`,
      "",
      ...matched,
      ...semantics,
      "",
      footer,
    ].join("\n")
  }
  // Manifest fallback: verbs the HELP text never listed line-by-line but the
  // machine-readable manifest describes (usage, flags, what comes back).
  if (spec && !sub) {
    const flags = (spec.flags ?? []).map(f => `  ${f.name}${f.value ? ` <${f.value}>` : ""}  ${f.description}`)
    return [
      `interceptor ${cmd} — ${spec.summary}`,
      "",
      `  ${spec.usage}`,
      ...(flags.length ? ["", "Flags:", ...flags] : []),
      ...semantics,
      "",
      footer,
    ].join("\n")
  }
  return null
}

// ── progressive disclosure ─────────────────────────────────────
// Tier 0 (shortHelp): bare `interceptor`, `interceptor --help`, `interceptor help`.
//   A CAPABILITY MAP, not a teaser — EVERY verb on every installed surface, one
//   line each, so an AI agent with no skill pack loaded learns the full
//   out-of-box surface in a single read. Flags/response-shapes live one level
//   down (`help <cmd>` / `manifest`) so the map stays scannable but hides nothing.
// Tier 1: `interceptor help <cmd>` / `interceptor <cmd> --help` (helpForCommand).
// Tier 2 (`help --all`): the exhaustive per-flag dump, filtered to installed surfaces.

const MAP_HEADER = `interceptor: ${process.platform === "darwin" ? "drive a real browser, macOS, and iPhone" : "drive a real browser and supported desktop apps"}
  Start with 'interceptor open <url>'. Add --text-only for facts. Stop once answered.
  interceptor help <command>     Usage, flags and results
  interceptor help --all         Full command reference
  interceptor manifest           Machine-readable command list (JSON)
  interceptor skills adopt       Install playbooks for your AI runtime`

const MAP_BROWSER = `BROWSER — a signed-in Chrome/Brave profile, background tabs by default:
  Compound   open <url> for refs → act <ref> ["text"] clicks or types and shows changes · read [ref] · inspect
  Read text  text (visible innerText) · text --markdown (keeps headings/tables) · html <ref> (raw markup)
  Structure  tree (a11y refs) · find "<q>" (current-page text + elements) · state · diff · read --viewport (only what is on screen)
  Web        websearch "<q>" (configured default provider → managed background tab + page read)
  Extract    table · links · images · forms · query <css> · exists · count · attr · style  structured JSON; query returns at most 20 plus count/returned/truncated
  Act        act <ref> · click · type · select · focus · hover · drag · dblclick · rightclick · check · keys · scroll
  Navigate   navigate <url> · back · forward · scroll · wait --text|--gone|--url "<t>" · wait --selector <css> · wait <ms> · wait-stable
  Check      verify --text|--url|--selector … (page) · verify --file <path>${process.platform === "darwin" ? ` · verify --app <name> --ax-text "<t>"` : ""}   passed / failed / unverifiable, exit 0/1/2
             run -   many commands in one call, one per line; 'expect <verify flags>' lines check results; stops at the first failure
  Tabs       tabs · tab new|close|switch · window · frames · session · group (per-agent isolation) · contexts
  Network    net (passive log → HAR/pcapng) · headers · override (rewrite requests) · sse
  Capture    screenshot [--element <ref>] · canvas · ocr · save --out <path> <expr> (page bytes to disk) · eval <js> [--main]
  Data       cookies · storage · history · bookmarks · downloads · clipboard · clear
  Record     monitor (record → replay) · scene (canvas / rich editors) · batch (many actions, one call) · brand`

const MAP_MACOS = `MACOS — native apps via the accessibility tree, background-first (no focus steal unless you pass --activate):
  Compound   macos open <app> · macos read · macos act <ref> ["text"] · macos inspect
  AX+input   macos tree · find · value · action · focused · windows · move · resize · click · type · keys · scroll · drag
  Apps       macos apps · app activate|hide|quit|launch · frontmost · menu "<path>"
  Capture    macos screenshot (occluded/minimized windows too) · capture · stream · display
  Scripts    macos script run --jxa|--jsc|--script · intent dispatch (Apple Events, no foregrounding)
  System     macos clipboard · notifications · files · fs read|write|search · url · log query
  Media/AI   macos vision (OCR any window or image file) · listen (speech-to-text) · nlp · ai prompt · audio · sounds
  Docs/data  macos pdf · detect · translate · thumbnail · calendar · reminders · contacts · photos · location · music · maps · share
  Electron   macos cdp discover|connect|app attach     drive an Electron/Chromium app's web contents
  Runtime    macos runtime enable|tree|read|eval|mutate     in-process control of a running native app
  Trust      macos trust     permission status + Accessibility/Screen/Microphone prompts`

const MAP_IOS = `iOS — automate a physical iPhone over WiFi (on-device XCUITest runner, no cable once paired):
  Drive      ios read · tree · find · inspect    on-screen text or a JSON tree with refs (auto-connects on first verb)
  Input      ios click · type · keys · scroll · drag · press · gesture   trusted XCUITest input (gesture = multi-touch)
  Apps       ios screenshot · stream · frame · apps · app launch|activate|terminate · devices · name
  Setup      ios install | login | setup     one-time: put the InterceptorRunner on the phone
  Use an owned, unlocked Developer Mode phone paired to this Mac over WiFi.
  'ios devices' showing "connected: false" means the runner has not dialed in, not that it is broken.
  'ios tree --on <name>' auto-connects. 'ios unlock' needs a connected runner. Keep the phone awake:
  auto-lock drops the runner. See 'interceptor help ios' / 'ios help' for setup and troubleshooting.`

const MAP_DESKTOP = `NATIVE: desktop apps through the installed provider
  interceptor desktop capabilities    Check available operations and permissions first
  interceptor help desktop            App windows, accessibility trees, input, capture and files`

const MAP_UPGRADE = `macOS + iPhone control are NOT enabled on this browser-only install:
  interceptor upgrade --full     Add native macOS + iPhone control (macOS host only)`

const MAP_FOOTER = `LOCAL (no browser needed):
  status · init · daemon stop · skills (adopt packs into Claude Code / Codex / ~/.agents) · manifest · research · upgrade · help
  update: Full checks for releases and opens the update window; 'update status' shows state and schedule

GLOBAL FLAGS (any command, any position — flag order never changes meaning):
  --json  --context <id>  --tab <id>  --group <label>  --frame <id>  --all-surfaces
  e.g. 'open --text-only <url>' ≡ 'open <url> --text-only'
  unknown flags are rejected (exit 1) on browser commands; INTERCEPTOR_LAX_FLAGS=1 downgrades to a warning
  env defaults, set once per lane: INTERCEPTOR_CONTEXT=<id> (browser profile when several are connected),
  INTERCEPTOR_GROUP=<label> (tab group), INTERCEPTOR_TREE_MAX_CHARS / INTERCEPTOR_TEXT_MAX_CHARS (open/read output budget),
  INTERCEPTOR_DEBUG=1 (print request-trace lines when stderr is not a terminal)

Docs & issues: https://github.com/Hacker-Valley-Media/Interceptor`

/** Tier-0 capability map, gated to the surfaces this install actually has. */
export function shortHelp(surfaces: ListingSurfaces): string {
  const commands = visibleCommands(surfaces)
  const names = commands.map(c => c.name)
  const parts = [MAP_HEADER, MAP_BROWSER]
  if (names.includes("macos")) parts.push(MAP_MACOS)
  if (names.includes("ios")) parts.push(MAP_IOS)
  if (names.includes("desktop") && process.platform !== "darwin") parts.push(MAP_DESKTOP)
  if (!names.includes("desktop")) parts.push(process.platform === "darwin" ? MAP_UPGRADE : "Install the Full package for native desktop control.")
  // `macro` and `setup` are left to `help --all` and the skills: this card is at its size limit and every session reads it.
  parts.push(MAP_FOOTER, "Commands: " + names.filter(n => n !== "macro" && n !== "setup").sort().join(" "))
  return parts.join("\n\n")
}

// Static all-surfaces fallback for callers/tests that don't detect surfaces.
export const SHORT_HELP = shortHelp({ macos: true, ios: true })

const HELP_BROWSER = `interceptor — browser control CLI

Flags:
  -V, --version                       Print version, build SHA, and build date
  --json                              Output as JSON
  --context <id>                      Target a specific browser context (see: interceptor contexts; env: INTERCEPTOR_CONTEXT)
  --group <label>                     Hard-scope this command to a named tab group (env: INTERCEPTOR_GROUP).
                                      Agent shells default to a soft per-session group, labeled s-<hash16>,
                                      using INTERCEPTOR_SESSION_ID or a verified Maestro, Claude Code, or Codex id.
                                      Concurrent lanes need unique --group labels or INTERCEPTOR_SESSION_ID values.
  --shared-group                      Suppress automatic session scope and use Interceptor's shared default group;
                                      INTERCEPTOR_GROUP= (empty) is the per-environment equivalent.
  --group-color <color>               Color for the group when it is first created (default: auto from label)

Compound (agent-optimized):
  interceptor open <url>                     Open URL in a background tab (default), wait, return tree + text
  interceptor open <url> --activate          Foreground the new tab (explicit opt-in; background-first contract)
  interceptor open <url> --tree-only         Skip text, return only tree
  interceptor open <url> --text-only         Skip tree, return only text
  interceptor open <url> --title             Add a "Title:" line with the page title (with --json, a title field); left out when the extension is older than this CLI
  interceptor open <url> --full              Full text (200K cap) instead of the 8000-char summary
  interceptor open <url> --tree-format compact   Compact tree; INTERCEPTOR_TREE_MAX_CHARS / INTERCEPTOR_TEXT_MAX_CHARS cap open/read output
  interceptor open <url> --timeout <ms>      Override wait-stable timeout (default 5000)
  interceptor open <url> --no-wait           Return immediately after tab creation
  interceptor open <url> --reuse             Navigate the most recent managed tab instead of opening a new one (cleans up long automation runs)
  interceptor open <url> --no-reuse          Force a new tab (overrides the named-group reuse default)
  interceptor open <url> --reuse --activate  Navigate the reused tab and bring it to the foreground
                                             With --group <label>, open reuses that group's most-recent tab BY DEFAULT (policy: extension popup)
  interceptor read                           Tree + text for active tab
  interceptor read <ref>                     Tree + text for element subtree
  interceptor read --tree-only               Skip text
  interceptor read --text-only               Skip tree
  interceptor read --markdown                Render page text as markdown (preserves headings/bold/lists/tables)
  interceptor read --include-style           Inline computed styles per element
  interceptor read --include-frames          Walk all reachable frames (non-top refs are e<frameId>_<n>)
  interceptor read --tree-format compact     Compact tree (>-depth + [ref|role|name|attr=val|state], states such as disabled or expanded=false after the attributes)
  interceptor read --tree-format verbose     Indented legacy tree (default; humans prefer this)
  interceptor read --viewport                Only refs on screen now, plus a count of refs above and below (also on open, tree)
  interceptor style inject --css "<rules>"  Inject a stylesheet; returns a handle (all frames by default)
  interceptor style inject --css "<rules>" --top-only   Inject only into the top frame
  interceptor style remove <handle>          Remove a previously injected stylesheet
  interceptor act <ref>                      Click + wait + what changed (text, element states, new refs); same page: no tree, your refs still work
  interceptor act <ref> "value"              Type into field + wait + what changed
  interceptor act <ref> --tree               Also print the whole tree (always printed after a navigation)
  interceptor act <ref> --tree --tree-format compact   Also print the whole tree, in the compact form
  interceptor act <ref> --until "<text>"     After the action, wait (default 10 s) for that text to appear
  interceptor act <ref> --dialog accept      Answer the confirm/prompt/alert this action triggers (or: dismiss; --dialog-text "<t>" fills a prompt; --dialog-match "<t>" answers only a dialog that contains that text and leaves any other to the browser) and list each one; a background tab otherwise gets Cancel from the browser with no trace
  interceptor act <ref> "value" --submit     Type, then submit the field's form (what Enter would do); 'act <ref> --submit' submits only
  interceptor act '[e5]'                     A ref copied with its brackets works too (quote it: zsh treats [..] as a pattern)
  interceptor act <ref> --trusted            Native OS input; inspect capabilities.data.osInput for click/key/type/move support. ${process.platform === "darwin" ? "Full reaches covered and hidden Chromium tabs without moving focus. Safari requires a showing tab in a non-minimized window. Browser-only keeps permission-qualified foreground input." : process.platform === "win32" ? "Requires Full and an active tab in a visible foreground window. Clicks also check the input point; key and type do not check occlusion. Hidden and minimized targets refuse before delivery." : "Browser OS input is unavailable in 2.1.12 because native browser window identity was not qualified. Use synthetic input; trusted requests refuse before delivery."}
                                             --os is an alias. Unsupported operations refuse before delivery; read the page before retrying
  interceptor act <ref> --keys "Enter"       Focus the ref and send a key or chord
  interceptor act <target> --keys Enter --submit   Send synthetic Enter, then what the browser does with one: press the form's submit button, or send a form that has one field and no button
  interceptor act <target> --keys Enter --validate   Send synthetic Enter to a form that is not filled in, let it check itself and name the fields it refuses; never sends the form
  interceptor act <ref> --no-read            Skip post-action tree read
  interceptor inspect                        Tree + text + network log + headers
  interceptor inspect --net-only             Skip tree/text, return only network data
  interceptor inspect --tree-format compact  The tree in the compact form

Research (deep-research mode — local, no daemon, no browser):
  interceptor research                       Print the one-screen deep-research playbook + rubric
  interceptor research --full                Print the extended playbook + verb cookbook
  interceptor research init <slug>           Scaffold a source ledger (links.json, insights.md, sources/)
  interceptor research init <slug> --effort quick|standard|exhaustive   Set the breadth floor (8 / 20 / 40)
  interceptor research use <slug>            Make <slug> the current ledger (init does this; add/note/status use it when several exist)
  interceptor research add <url> --note "..."  Append a lead to the ledger
  interceptor research note "<insight>"      Append a running insight
  interceptor research status [<slug>]       Rubric readout: sources vs floor, domains, saturation, verdict

State:
  interceptor state                          Current page DOM tree + metadata
  interceptor state --full                   Include static text content
  interceptor tree                           Semantic accessibility tree
  interceptor tree --filter all              Include landmarks + headings
  interceptor tree --depth N --max-chars N   Limit depth and output size
  interceptor tree --viewport                Only refs on screen now, plus a count of refs above and below
  interceptor tree --tree-format compact     The compact form ([e5|button|Save], or [e5|button|Save|disabled]), as open and read take it
  interceptor diff                           Changes since last state/tree read
  interceptor find "query"                   Find current-page text + accessible elements
  interceptor find "query" --text-only       Return bounded rendered-text snippets only
  interceptor find "query" --elements-only   Return actionable element refs only
  interceptor find "query" --role button     Element-only, filtered by role
  interceptor find "query" --include-frames  Aggregate reachable frames
  interceptor websearch "query"              Search default provider in a managed background tab
  interceptor search "query"                 Deprecated alias for websearch (one release)
  interceptor text                           All visible text
  interceptor text <index|ref>               Text from specific element
  interceptor text --markdown                All visible text rendered as markdown
  interceptor text <ref> --markdown          Element text rendered as markdown
  interceptor html <index|ref>               HTML of specific element

Page meta and data (one call each):
  interceptor info                           Page URL, title, viewport, readyState
  interceptor page_info                      Page metadata (info is an alias)
  interceptor upload e<ref> <path> [--dropzone] [--picker]   Attach a local file (up to 100 MB)
  interceptor click-at <x,y>                 Click viewport coordinates
  interceptor count <css-selector>           Count matching elements
  interceptor delegate log [--since <ms>] [--follow]   Read delegation events
  interceptor idle state [--interval <sec>]  Query idle state
  interceptor keepawake on|off [--display]   Set the wake lock
  interceptor storage [key] | storage set <key> <value> | storage delete <key> [--session]   Read or change browser storage
  interceptor update [status|check]          Check for updates or inspect update status
  interceptor upgrade --full                 Show or run the host's Full installation path
  interceptor meta                           <meta> tags of the current page
  interceptor capabilities                   What this extension can do here: userScripts (eval --main), debugger, OS input layer
  interceptor modals                         Open dialogs / modals on the page
  interceptor panels                         Side panels / drawers on the page
  interceptor regions                        Landmark regions (header, nav, main, aside, footer) with refs
  interceptor frames                         List frames in the active tab (ids for --frame <id>)
  interceptor what-at <x,y>                  Element under viewport coordinates (ref, role, name, rect)
  interceptor check <ref|role:name> [true|false]  Set a native checkbox or radio button (false unchecks); "checkbox:Remember me" targets by role and name; a custom switch or box is refused, so click it with act
  interceptor blur                           Remove focus from the active element
  interceptor wait_for <css> [timeout-ms]    Wait until a selector matches (default 10000 ms)
  interceptor reload                         Reload the extension (an unpacked copy picks up installed files; a store copy asks the store for an update; Safari refuses)
  interceptor notify <title> <message...>    Post a browser notification
  interceptor events [--tail] [--since <ms>] Daemon event log (request timings, timeouts)
  interceptor sessions [max]                 Recently closed tabs / windows (chrome.sessions)
  interceptor sessions restore <id>          Reopen a closed tab/window in the background, in your group
  interceptor sessions restore <id> --activate   Browser's own restore (keeps history; brings the tab to the front)
  interceptor session start|end              Mark a CLI session (advisory; enables batch hints)
  interceptor history "<query>" [max]        Search browser history
  interceptor history delete <url>           Remove a history entry
  interceptor bookmarks "<query>"            Search bookmarks
  interceptor bookmarks add <title> <url>    Create a bookmark
  interceptor bookmarks delete <id>          Delete a bookmark
  interceptor bookmarks tree                 Full bookmark tree
  interceptor downloads ["<query>"]          List downloads
  interceptor downloads start <url> [name]   Start a download
  interceptor downloads cancel <id>          Cancel a download
  interceptor clipboard                      Read the clipboard
  interceptor clipboard write <text...>      Write the clipboard
  interceptor clear <type...> [--since <ms>] Clear browsing data (cache, cookies, history, localStorage, ...)
  interceptor raw '<json action>'            Send one raw action object to the extension (debugging)
  interceptor extensions list|sync           Interceptor extension packs (the capability fabric), not browser extensions
  interceptor mcp install|status|uninstall   Register / inspect / remove Interceptor as an MCP server in installed AI runtimes
  interceptor mcp serve                      Run the MCP server on stdio (what the runtimes launch)
  interceptor setup [status]                 The AI apps on this computer, and which skills and MCP server each one has
  interceptor setup install <app>            Add what that app is missing; nothing that is there is replaced

Actions:
  interceptor click <index|ref>              Click element (e.g. interceptor click e5)
  interceptor click --selector "<css>" [--nth N]  Click by CSS selector (0-based --nth matches query output; quote selectors with spaces)
  --selector with --trusted/--os refuses before input. Run interceptor query "<css>" for e-refs, then interceptor click <ref> --trusted.
  A click with no DOM change returns a warning. No trusted click follows automatically; --trusted sends one.
  interceptor click <index> --at X,Y        Click at coordinates on element
  interceptor dblclick <index|role:name>    Double-click an element (--at X,Y for coordinates)
  interceptor rightclick <index|role:name>  Right-click an element (--at X,Y for coordinates)
  interceptor type <index|ref> <text>        Type into element (clears first)
  interceptor type <index|ref> <text> --append  Type without clearing
  interceptor type "role:name" <text>        Use the full accessible name, ignoring case (e.g. "textbox:Notes"). A placeholder works for an unnamed field.
  interceptor act "button:Save"              If several buttons match, use read and act on the intended ref.
                                             A name that matches no control exactly sends nothing: use the full name, or the ref.
  interceptor type <index|ref> --secret <name>   Type a vault secret by name (resolved in daemon; tree/forms reads mask it)
                                             A secret stored with --totp types its current code. One box per digit: name the first box${process.platform === "darwin" ? ", without --trusted" : ""}.
  interceptor type <index|ref> --browser-login <host> [--user] [--browser <key>]   Fill a saved login from any installed Chromium browser (password, or username with --user)
  interceptor passkey enroll <name>          Get ready to create a passkey the vault will hold; then click the site's create-passkey control
  interceptor passkey save <name> [--gate none|touchid|biometry]   Move the new passkey into the vault
  interceptor passkey use <name>             Load it for one sign-in on its own site; then click the site's passkey control
  interceptor passkey done                   Give passkeys back to the browser early, and say what happened (an answered request and a 60-second limit also give them back)
                                             To enroll, the tab must be showing in its window: interceptor window new --tab <id> keeps that in the background.
                                             A part of that window has to be visible on the screen, not covered by other windows.
  interceptor browser creds list [--host <host>] [--browser <key>]   List saved logins across installed Chromium browsers (host + username + browser; no passwords)
  interceptor browser creds status               List installed Chromium browsers and the profiles that hold a Login Data store
  interceptor click "text:<query>"            Click first element whose textContent matches (e.g. "text:Save")
  interceptor select <index|ref|role:name> <value> [<value> ...]  Select native option by exact value or unique label; rejects invalid/disabled choices. Several values set exactly these in a list that takes several; one that takes one choice refuses them
  interceptor focus <ref|role:name>          Focus element
  interceptor hover <ref|role:name>          Hover over element
  interceptor hover <ref|role:name> --from X,Y  Hover with mouse path
  interceptor drag <ref|role:name> --from X,Y --to X,Y  Drag gesture on element
  interceptor drag <ref|role:name> ... --steps 20  Number of intermediate moves
  interceptor drag <ref|role:name> ... --duration 500  Spread over milliseconds
  interceptor keys <combo> [--times <n>]     Keyboard shortcut (e.g. "Control+A"); --times presses it up to 100 times, each answered before the next

Navigation:
  interceptor navigate <url>                 Go to URL
  interceptor back                           History back
  interceptor forward                        History forward
  interceptor scroll <up|down|top|bottom>    Scroll page (--amount <px> for up/down)
  interceptor scroll <ref>                   Bring that element into view, also inside a scrolling panel (refs for unlisted elements: query "<css>")
  interceptor wait <ms>                      Wait milliseconds
  interceptor wait --text "<t>"              Wait until the page text contains it (case-insensitive; --timeout <ms>, default 10000)
  interceptor wait --gone "<t>"              Wait until that text is gone
  interceptor wait --url "<t>"               Wait until the tab URL contains it (survives navigation)
  interceptor wait --selector <css> [--count N]   Wait until N (default 1) elements match (shadow roots included)
  interceptor wait --gone-selector <css>     Wait until no element matches

Extract (structured JSON, usually one fast call instead of an eval scraper):
  interceptor table [selector]               Table rows and columns
  interceptor links                          Every link: text and full href
  interceptor forms                          Forms and their fields (password values masked)
  interceptor images                         Images: src, alt, size
  interceptor query <css>                    Elements matching a selector, with refs (at most 20, plus count)
  interceptor exists <css> | count <css>     Whether / how many elements match
  interceptor attr <ref> <name>              One attribute of an element
  interceptor style <ref> <prop>             One computed style value
  interceptor meta                           <meta> tags of the page

Verify and script:
  interceptor verify --text "<t>" | --gone "<t>" | --url "<t>" | --selector <css>   Check the page now
  interceptor verify --file <path> [--contains "<t>"] [--min-bytes N] [--modified-within <s>]   Check a saved file
${process.platform === "darwin" ? `  interceptor verify --app <name> --ax-text "<t>" | --window-title "<t>"   Check a native app
` : ""}                                             Each check prints passed, failed or unverifiable; exit 0 all passed, 1 a check failed, 2 unverifiable
  interceptor run <file> | run -             Run one command per line (no 'interceptor' prefix); 'expect <verify flags>' lines check results
  interceptor run - --keep-going             Run every step even after a failure (default: stop at the first)
  interceptor run - --full                   Print every step's whole output (default: 1500 chars per step except the last)
${process.platform === "darwin" ? `  interceptor macro record start [--tab front|<id> | --window front|<id> | --screen]   Show Interceptor a task once; a tab outside its groups needs --any-tab; a window or the screen needs the full install
  interceptor macro record start [--mic] [--network] [--also clipboard,files,notifications,console] [--keep steps|pictures|video]   What to take besides the steps
` : `  interceptor macro record start [--tab front|<id>] [--network] [--keep steps|pictures]   Show Interceptor a task once; a tab outside its groups needs --any-tab
`}  interceptor macro record pause|resume|stop|discard|status   stop prints the steps it wrote and the recording's id
  interceptor macro save <name> [<recording id>] [--force] [the flags of macro set]   Keep a recording as a macro; without an id, your own last one
  interceptor macro save <name> <sid> [--force]   Save a stopped monitor session as a named macro
  interceptor macro list | show <name>       Saved macros: name, start site, steps, saved date, last run; or one macro's plan text
  interceptor macro set <name> [--input <n> | --no-input <n>] [--ask <n> | --no-ask <n>] [--drop <n>]   Change a step; <n> is its number, waits and the opening page not counted
  interceptor macro set <name> [--done-when "<text>" | --no-done-when] [--title "<t>"] [--goal "<t>"] [--keep ${process.platform === "darwin" ? "steps|pictures|video" : "steps|pictures"}] [--network | --no-network] [--browser <context> | --no-browser]   --done-when: text that is there when it worked; --browser: the connected browser it runs in, at first the one it was recorded in
  interceptor macro run <name> [--url <url> | --here] [--keep-going]   Replay a macro; --url changes its start page, --here runs on the current tab
  interceptor macro run <name> [--set <input>=<value>] [--yes]   Give an input its value; --yes takes the saved value of the rest
                                             A step that sends, buys, deletes, runs code or presses a control without a name waits for a person; --yes does not pass it
  interceptor macro run <name> [--from <n>] [--keep <level>] [--network] [--detach]   Go on at step <n> in the tab a failed run left (--tab <id> for another one); how much its record holds, --network adds each step's requests; answer at once with the run's id
  interceptor macro pause|resume|stop [<runId>]   Steer a run between steps; a second stop also ends the step in flight; macro status lists runs
  interceptor macro rename <old> <new> | rm <name>
  interceptor macro records [<name>]         What runs left behind, newest first, and the space it takes
  interceptor macro record show <id>         One record: each step, when, where, and what came of it
  interceptor macro verify <id|folder|zip>   Whether a record is as it was sealed; exit 1 names what changed
  interceptor macro export <id> [--out <path>]   One zip with the record and a page that opens without a network
  interceptor macro keep <id>                Exempt a record from cleanup (pictures go after 30 days, records after a year)

Tabs:
  interceptor tabs                           List all tabs ('tab list' does the same)
  interceptor tab new [url]                  Open new tab in background (creates by default; --reuse opts in)
  interceptor tab new [url] --activate       Open new tab and foreground it (explicit opt-in)
  interceptor tab new [url] --reuse          Navigate the group's most-recent tab instead of creating
  interceptor tab close [id]                 Close tab
  interceptor tab keepalive <id> [--off]     Make a hidden managed tab read as visible and run its animation frames (no focus change)
  interceptor tab switch <id>                Switch to tab (explicit focus move; 'tab switch' back to the tab that was showing is allowed)
  interceptor window new [url]               Open a background window and move your tab group into it (your own window: its tab paints, and 'tab switch' there never touches the user's view)
  interceptor window new --tab <id>          The same, built around a tab you already have; the page and its state stay
  interceptor window new [url] --activate    Open a new browser window and focus it (explicit opt-in)
  interceptor window list                    List all browser windows
  interceptor window close <id>              Close a browser window
  interceptor window focus <id>              Focus a browser window (explicit focus move)
  interceptor window resize <id> <w> <h>     Resize a browser window
  interceptor window resize <id> --left N --top N --width N --height N
                                             Move and resize a browser window
  interceptor window resize --state maximized
                                             Change current window state; don't combine maximized/fullscreen/minimized with geometry

Capture:
  interceptor screenshot                     Full-page DOM-render screenshot (default — works without focus); saved to a file under $TMPDIR/interceptor/screenshots, result has filePath
  interceptor screenshot --data-url          Print the image inline as a data URL instead (--json always carries dataUrl)
  interceptor screenshot --selector "h1"    Capture only the matching element
  interceptor screenshot --element N         Capture element by ref (off-screen elements supported)
  interceptor screenshot --region X,Y,W,H   Capture page region (rendered + cropped)
  interceptor screenshot --scale 2           Override pixel ratio (e.g. retina from 1x display)
  interceptor screenshot --pixel             Pixel-true compositor capture (captureVisibleTab — the tab's window must be on screen; the browser need not be focused; a fully covered Chrome window can return a stale frame)
  interceptor screenshot --out <path>        Save to that file (.png/.jpg/.jpeg/.webp picks the format; the folder must exist)
  interceptor screenshot --save              Save one auto-named file in cwd; takes no path value
  interceptor screenshot --format png        Output format: png (default), jpeg, or webp
  interceptor screenshot --quality 80        Encode quality 0-100 (defaults: png 92, jpeg 92, webp 85)
  interceptor screenshot --target-max-long-edge 1568   Clamp output long edge in pixels (auto-resize at capture)
  interceptor screenshot --clip X,Y,W,H     [deprecated alias for --region]
  interceptor ocr "<css>"                    OCR text from an element (bundled Tesseract — offline, cross-platform, no Mac)
  interceptor ocr --region X,Y,W,H           OCR a page region
  interceptor ocr --element N                OCR an element by ref
  interceptor eval <code>                    Run JS in isolated world
  interceptor eval <code> --main             Run JS in page context
  interceptor eval <code> --main --no-reload Never reload the tab to beat page CSP
    --frame <id>                             Target exactly that frame; missing frames fail
    Isolated eval may require Allow User Scripts. MAIN CSP recovery discloses a tab reload, which can discard unsaved page state.
  interceptor save --out <path> <expr>       Stream page bytes (Blob/ArrayBuffer/blob: URL) to disk; no downloads/CDP — see 'save --help'

Cookies:
  interceptor cookies <domain>               List cookies
  interceptor cookies set <json>             Set cookie
  interceptor cookies delete <url> <name>    Delete cookie

Network (CDP — explicit opt-in):
  interceptor network on [patterns...]       Start intercepting (attaches debugger)
  interceptor network off                    Stop intercepting
  interceptor network log                    Print captured requests (CDP)
  interceptor network override on '<json>'   Rewrite matching requests before they leave the browser
  interceptor network override off           Disable request rewriting

Request Override (passive, no CDP):
  interceptor override "*pattern*" key=value   Override query param on matching requests
  interceptor override "*pattern*" --status 500 [--body <text>] [--content-type <type>]
                                              Answer matching fetch/XHR locally (never sent; net log marks it mocked)
  interceptor override "*pattern*" --delay 1500  Hold matching requests at least 1500 ms before sending (combines with the above)
  interceptor override "*api*" limit=50 offset=0  Multiple params
  interceptor override clear                  Remove all overrides

Passive Network (always-on, no CDP):
  interceptor net log                        Passively captured fetch/XHR traffic (bare 'interceptor net' does the same)
  interceptor net log --filter <pattern>     Filter by URL substring
  interceptor net log --since <30s|5m|ts>    Entries from the last 30s/5m/2h/1d, or after an epoch-ms timestamp
  interceptor net log --limit <n>            Max entries (default 100)
  interceptor net capture --tab <id> --out <new-absolute-path>   Save one binary fetch or XHR from the top document. Wait for "Capture ready" on stderr before triggering the request.
  interceptor net capture --filter <substring> --domain <host> --mime <type>   Supply at least one selector. All must match the final URL (case-sensitive substring, exact host) and MIME (audio/* or exact).
  interceptor net capture --max-bytes <n> --timeout <ms>   Defaults 67108864 bytes and 30000 ms. Maximums 134217728 and 120000. The timeout covers the wait and the transfer. Output contains unredacted bytes.
  interceptor net log --format json|har|pcapng --out <path>   Export the buffer (file is created mode 600)
  interceptor net log --format har --out <path> --redact-auth Same, credential headers replaced with [redacted]
  interceptor net clear                      Flush passive capture buffer
  interceptor net monitor on [--reload]      Arm WebSocket/Beacon/BroadcastChannel capture
  interceptor net monitor off                Disable dynamic page-communication capture
  interceptor net monitor status             Show dynamic capture config
  interceptor net page-comm log              Captured WebSocket/Beacon/BroadcastChannel events
  interceptor net page-comm log --type ws    Filter by ws|beacon|broadcast
  interceptor net page-comm clear            Flush page-communication buffer
  interceptor net headers                    Show captured request headers (CSRF, auth)
  interceptor net headers --filter <pattern> Filter headers by URL

SSE Stream Capture:
  interceptor sse log [--filter <pattern>] [--limit N]   Show completed SSE streams
  interceptor sse streams                                  List active SSE streams
  interceptor sse tail [--filter <pattern>] [--timeout ms] Wait for a stream, print it to its last chunk

Headers:
  interceptor headers add <name> <value>     Set that request header on EVERY site, until 'headers clear' (it survives a browser restart)
  interceptor headers add <name> <value> --domain <host>   The same for one host and its subdomains only
  interceptor headers remove <name> [--domain <host>]      Strip that request header (a rule of its own; it does not undo 'headers add')
  interceptor headers clear                  Clear all header rules

Canvas:
  interceptor canvas list                    Discover <canvas> elements
  interceptor canvas status                  Summary of canvases, host signals, and observer state
  interceptor canvas log [N]                 Read captured canvas operations (optionally for canvas N)
  interceptor canvas log --kind fillText     Filter log by kind (comma-separated)
  interceptor canvas objects [N]             Read derived canvas objects (optionally for canvas N)
  interceptor canvas objects --kind text     Filter derived objects by kind
  interceptor canvas model                   Inspect host-state and app-model signals
  interceptor canvas routes                  Inspect candidate first-party canvas-related routes
  interceptor canvas ocr N                   Native canvas text (aria/fallback + semantic model; no pixel OCR)
  interceptor canvas read N                  Read canvas as data URL
  interceptor canvas read N --format png     PNG format
  interceptor canvas read N --region X,Y,W,H  Read pixel region
  interceptor canvas read N --webgl          WebGL canvas readPixels
  interceptor canvas diff <url1> <url2>      Pixel diff between images
  interceptor canvas diff --threshold 10     Per-channel tolerance
  interceptor canvas diff --image            Return diff visualization

Stream Capture:
  interceptor capture start                  Begin tabCapture stream
  interceptor capture frame                  Get current frame
  interceptor capture stop                   Stop capture

Batch:
  interceptor batch '<json_array>'           Execute multiple actions in one call
  interceptor batch '...' --stop-on-error    Halt on first failure
  interceptor batch '...' --timeout 30000    Batch timeout in ms
  interceptor wait-stable                    Wait for DOM stability (200ms default)
  interceptor wait-stable --ms 500           Custom debounce duration
  interceptor wait-stable --timeout 3000     Custom hard timeout

Scene Graph (Rich Editors):
  interceptor scene profile                    Detect the active editor strategy/profile
  interceptor scene profile --verbose          Include active capabilities and strategy details
  interceptor scene list                       List scene objects on the current editor surface
  interceptor scene list --type shape          Filter by type (image|shape|text|page|embed|slide)
  interceptor scene click <id> [--trusted]     Click a scene object by its scene id (--trusted posts OS-level input)
  interceptor scene dblclick <id>              Double-click a scene object
  interceptor scene select <id>                Click + verify selection change
  interceptor scene hit <x>,<y>                Identify the scene object at viewport coordinates
  interceptor scene selected                   Read current selection (host-aware)
  interceptor scene text                       Read text from the active editor surface when supported
  interceptor scene text --with-html           Include inline HTML when supported
  interceptor scene insert "<text>"            Insert text into the focused editor-owned writable surface
  interceptor scene cursor <x>,<y>             Move cursor to viewport coordinates (no argument reads it)
  interceptor scene slide list                 List all slides in a Google Slides deck
  interceptor scene slide current              Show the currently-displayed slide
  interceptor scene slide goto <index>         Navigate to slide N (0-indexed)
  interceptor scene slide next|prev            Move one slide from the open one; refused when the page does not say which slide is open
  interceptor scene notes [--slide N]          Read the open slide's speaker notes; --slide N is refused unless slide N is open ('scene slide goto N' first)
  interceptor scene render <id> [--save]       Render a scene object as PNG
  interceptor scene zoom                       Read current editor zoom factor
  interceptor scene ... --profile <name>       Force a profile (bypasses detection)

Recording (Session Monitor):
  interceptor monitor start ["<instruction>"]   Start recording user actions on active tab
    --instruction "..."                  Annotate with task intent for replay
    --task "..."                         Create/attach a task-scoped monitor envelope
    --mode human-observe|human-teach|agent-record|mixed
  interceptor monitor stop [<sessionId>]        End that recording and emit summary (no id: --tab's, or the only one in your group)
  interceptor monitor stop --task <taskId>      Stop a task envelope, preserving source artifacts
  interceptor monitor pause [<sessionId>]       Stop emitting events without ending session
  interceptor monitor resume [<sessionId>]      Resume an active paused session
  interceptor monitor status [--all]            Show status of current/all monitor sessions
  interceptor monitor status --task <taskId>    Show task envelope status
  interceptor monitor task create "<objective>" Create a durable agent task (no recording needed)
  interceptor monitor task checkpoint <taskId> --file <json> Save revisioned constraints, target and checks
  interceptor monitor task resume <taskId>       Read compact task state and scoped lessons
  interceptor monitor task verify <taskId>       Record current predicate results; preserve lifecycle status
  interceptor monitor task complete <taskId>     Complete an active task only after fresh checks all return true
    Completed/stopped tasks must be checkpointed before another completion attempt.
    A completed task may have a newer failed verification; status records completion history.
    Checkpoint schema: interceptor-browser/workflows/task-state.md. Verification never reloads pages.
  interceptor monitor task attach <taskId> <sid> Attach an existing source session
  interceptor monitor task snapshot <taskId|name>  Snapshot source artifacts under the task root
  interceptor monitor task quality <taskId|name>   Show task capture readiness gates (synthesizes a missing transcript first)
  interceptor monitor task compile-blueprint <taskId>  Enforce blueprint-readiness gate
  interceptor monitor list                      List all sessions in the event log
  interceptor monitor tail [--raw] [--current]  Live tail current session (pretty by default)
  interceptor monitor export <sessionId>        Render a session as aligned text
  interceptor monitor export --task <taskId>    Render task JSON/timeline/transcript/segments/quality
    --json                               Raw JSONL for the session
    --plan                               Emit a 'interceptor ...' replay script
    --with-bodies                        (P1) Merge cached response bodies

Meta:
  interceptor contexts [--verbose]           List connected browser contexts (verbose: version, store/unpacked, id, transports)
  interceptor contexts rename <name>         Name the targeted context (what the popup does); use --context <id> to pick it
  interceptor contexts default <name>        Save the context to use when a command names none and several are connected
  interceptor contexts default [--clear]     Show or remove the saved default (~/.interceptor/config.json, or $INTERCEPTOR_CONFIG)
  interceptor init                           First-run preflight: verify daemon, bridge, and extension are reachable
  interceptor init --verbose                 Same as 'init', plus a per-component reachability breakdown
  interceptor status                         Check daemon status (local — no connection needed)
  interceptor status --verbose               Daemon + bridge + extension probe with per-component diagnostics
  interceptor status --explain               Alias for --verbose with extra rationale per component
  interceptor diagnose                       Post-failure snapshot: daemon binary, all contexts, tabs, elements, monitor
  interceptor diagnose --context <id>        Probe a specific browser context only
  interceptor diagnose --json                Same snapshot as JSON
  interceptor diagnose extension             Browser profiles where Interceptor cannot load (lost at every start, old ID only, one session only, running twice)
  interceptor diagnose extension --fix       Repair what a browser restart can (closes and reopens Brave/Vivaldi/Chromium on macOS); prints the rest as steps
  interceptor diagnose extension --prompt    Same, behind a dialog; the installers run this after each update
  interceptor diagnose extension --welcome   macOS first-install window: finds a copy already in a browser, else helps add one (Chrome Web Store, Load unpacked with a guide, or Safari)
  interceptor daemon stop [--reason manual] [--timeout 10000]
                                             Authenticated local stop; never auto-spawns the daemon
  interceptor help [<command>|--all]         Concise help / one command's contract / the full reference
  interceptor manifest                       Machine-readable capability manifest (verbs, flags, returns, skills)
  interceptor skills list                    Skill packs shipped with this install + adoption state
  interceptor skills status                  Per-runtime link state (linked / stale-copy / foreign / name-collision / missing)
  interceptor skills show <name>             One skill's purpose + which text verb returns what
  interceptor skills adopt [names…] [--into claude,codex,agents] [--all] [--force]
                                             Symlink skill packs into AI runtimes (junctions on Windows)
  interceptor skills unadopt [names…] [--into claude,codex,agents] [--all] --owned-root <path>
                                             Remove only links proven to target the owned installed skill root

Branding:
  interceptor brand tab-group --title <label> [--color <color>]
                                             White-label the Chrome tab-group label/color at runtime (no rebuild)

Tab groups (per-agent isolation):
  interceptor open <url> --group <label>     Open into the named group "<brand>-<label>" (created on first use)
  interceptor group list                     All live tab groups: label, title, color, tab count; "own": true marks yours
  interceptor group close <label>            Atomically close every tab in a named group and delete the group (other groups untouched)
  interceptor group close                    Close your own group (your session group, or the --group you run under)
  interceptor group prune [--dry-run]        Delete every closed saved group Interceptor left on the bookmarks bar (Full install; on Linux it only names them)
  interceptor group prune <label>...         Delete only those groups' closed saved copies (a delete syncs and cannot be undone)
  interceptor group prune --app <name>       One browser only (default: every running Chromium browser)
  interceptor group prune --brand <title>    Also match this brand title (default: interceptor, plus what connected profiles report)
  interceptor group prune --allow-frontmost  Run even when the browser is the frontmost app (its open menu takes the keyboard)`

const HELP_MACOS = `macOS App Internals:
  interceptor macos cdp connect <port> [--host H] [--app NAME] [--url HINT]
                                             Attach to an Electron/Chromium app debug port
  interceptor macos cdp discover             List running Electron/Chromium apps + CDP/debug-port status
  interceptor macos cdp launch <app> [--port N] --confirm
                                             Quit + relaunch with --remote-debugging-port (loses unsaved state)
  interceptor macos cdp targets|attach|detach|status|raw ...
                                             Manage cdp:<id> contexts
  interceptor macos cdp app discover         List Electron apps + extension attach state
  interceptor macos cdp app attach <app> [--pid N] [--inspect-port N] [--allow-sigusr1]
                                             SIGUSR1 + loadExtension path, registering app:<name>
  interceptor macos cdp app detach|status ... Manage app:<name> extension contexts
  interceptor macos runtime discover|enable|disable|status|signid
                                             Manage in-process runtime agents for runtime:<app> contexts
  interceptor macos runtime tree|read|eval|mutate|intercept|screenshot ...
                                             Drive an enabled runtime:<app> context

macOS Bridge (full install only):
  Background-first by contract (mirrors the browser surface in 'Tabs' and 'open' above):
  the only verbs that move the user's frontmost window or active tab are
  'macos app activate', 'macos open --activate', 'open --activate',
  'tab new --activate', 'window new --activate', 'tab switch <id>', and 'window focus <id>'.
  Every other 'macos *' verb and every routine 'open'/'tab new'/'window new' leaves focus alone.
  The user is usually working on this Mac: never take focus to make your own work easier.
  A page that will not render in a background tab: 'tab keepalive <id>'. If it needs a real paint,
  'window new [url]' gives your tab group its own background window; 'tab switch' only inside that window.

  Compound (agent-optimized):
  interceptor macos open <app>               Tree + windows + app info (no foregrounding)
  interceptor macos open <app> --activate    Explicit foregrounding opt-in
  interceptor macos read [--app <name>]      Tree + frontmost app info
  interceptor macos act <ref>                Click ref via AX press → no focus change
  interceptor macos act <ref> "<text>"       Type via AX value-set → no focus change
                                             Waits until the app stops sending AX notifications (100 ms quiet, 1 s cap), then prints what changed since your last read; no tree
  interceptor macos act <ref> --tree         Also print the whole tree (printed anyway when there is no earlier read)
  interceptor macos inspect [--app <name>]   Tree + apps snapshot + frontmost info
  interceptor macos inspect <ref>            Full attributes for a ref

  Accessibility (AX):
  interceptor macos tree [--app <name>]      AX tree for app (or frontmost)
  interceptor macos tree --filter interactive|all   Filter (default interactive)
  interceptor macos tree --depth N --max-chars N    Limit depth and output size
  interceptor macos find "<query>" [--role button] [--app <name>]
  interceptor macos value <ref> ["<text>"]   Read or set element value
  interceptor macos text <ref> [--selection|--visible]   Text of an element: all of it, the selection, or the visible part
  interceptor macos vm list|get|inspect [<name>]              Local virtual machines and their state
  interceptor macos vm start <name> [--headless] [--wait-for-agent] [--detach] | stop <name> [--force] [--timeout <ms>]
  interceptor macos vm clone <src> <dst> | delete <name> | pause|resume|reset <name> | snapshot|restore <name> <tag>
  interceptor macos vm exec <name> <cmd> [args...] | cp <src> <dst> (one side <vm>:<guest-path>) | mount <name> <tag> <guest-path>
  interceptor macos vm screenshot <name> | type <name> <text> | click <name> <x,y> | keys <name> <keys> | read-ax <name> | logs <name>
  interceptor macos action <ref> press|increment|decrement|...
  interceptor macos focused [--app <name>]   Currently focused element
  interceptor macos windows [--app <name>]   All windows with frames and window ids
  interceptor macos move <ref> --x N --y N
  interceptor macos resize <ref> --width N --height N

  Input (AX-first, PID-routed CGEvent fallback):
    Refs route through AX. --app/--pid/--window deliver to one window of that app in the
    background (no focus change, cursor stays put) and refuse when no window resolves.
    Bare coordinates fall back to system HID tap (legacy: follows frontmost).
    --window <id> names the window (ids: interceptor macos windows) when another
    window of the same app covers the point.
  interceptor macos click <ref>              AX press
  interceptor macos click X,Y --app <name> [--window <id>]   Coordinate click in that app's window
  interceptor macos click X,Y                Coordinate click via system HID (legacy)
  interceptor macos click <ref> --double|--right
  interceptor macos type <ref> "<text>"      AX value-set on text-bearing role
  interceptor macos type "<text>" --app <name> [--window <id>]   Type into that app's window (up to 20 characters per key event)
  interceptor macos type "<text>" --app <name> --per-char        One character per key event, for an app that drops chunked text
  interceptor macos type [<ref>] --secret <name> Type a vault secret by name (allowlisted per app)
  interceptor macos keys "Meta+A" [--app <name>|--pid N] [--window <id>]
  interceptor macos scroll up|down|left|right N [--app <name>] [--ref <ref>] [--window <id>] [--times N] [--interval-ms N]
  interceptor macos drag <fromRef> <toRef> [--app <name>]
  interceptor macos drag X1,Y1 X2,Y2 [--app <name>] [--window <id>]

  Apps & Windows:
  interceptor macos apps                     List running apps with PIDs
  interceptor macos app activate <name>      Foreground an app (explicit opt-in)
  interceptor macos app hide|unhide|quit <name>
  interceptor macos app launch <bundleId>    Launch by bundle id (background-first)
  interceptor macos frontmost                Currently frontmost app

  Menu Traversal:
  interceptor macos menu [--app <name>]                   List menu bar
  interceptor macos menu "Window" "Bring All to Front"    Invoke menu path

  Capture (works on occluded / minimized / cross-Space windows):
  interceptor macos screenshot [--app <name>] [--display N] [--save] [--format jpeg|png|webp]
  interceptor macos screenshot --window <windowId>        Use the numeric windowId from 'interceptor macos windows'. --window=<windowId> and --app=<name> also work.
  interceptor macos screenshot --target-max-long-edge 1568   Resize at capture
  interceptor macos screenshot --window <windowId> --region 0,0,400,300   One part of the capture: x,y,width,height in points from its top-left
  interceptor macos screenshot --mode display              Full-screen
  interceptor macos screenshot --out <path>                Write the image to that new file (.png/.jpg/.jpeg/.webp picks the format; the folder must exist; never overwrites)
  interceptor macos screenshot --save                      One auto-named file in the current folder; takes no path. Result payload key is "filePath" (not "path")
  interceptor macos capture start [--app <name>]
  interceptor macos capture frame [--timeout-ms 3000]      Block briefly for first frame; default 3000ms
  interceptor macos capture stop

  Camera (no window on screen; the camera grant belongs to interceptor-bridge):
  interceptor macos camera list                           Built-in, Continuity, Desk View, USB cameras
  interceptor macos camera start [--device <id|name>] [--fps 10] [--prompt]
                                                          --prompt shows the macOS camera prompt once, then returns focus
  interceptor macos camera frame [--out <path>] [--max-long-edge N] [--quality 85] [--timeout-ms 3000]
  interceptor macos camera status                         active, device, frame age, frame count, authorization
  interceptor macos camera stop

  Scripts and Apple Events (cross-app routing without raising):
  interceptor macos script run --jxa '<jxa>'
  interceptor macos script run --jxa '<jxa>' --args '["a","b"]'
  interceptor macos script run --bundle <id> --jxa '<jxa>'
  interceptor macos script run --jsc '<javascript-core>'
  interceptor macos script run --jsc 'run = argv => argv.join("|")' --args '["a","b"]'
  interceptor macos script run --jsc 'host.sqlite("/tmp/example.sqlite", "select 1")' --jsc-host sqlite
  interceptor macos script run --jsc 'host.sh("pwd").stdout' --jsc-host shell
  interceptor macos script run --script '<applescript>'
  interceptor macos intent dispatch --bundle <id> --script '<applescript>'
  interceptor macos intent dispatch --bundle <id> --jxa '<jxa>'
  interceptor macos intent warmup <bundleId>...
  Note: --javascript is deprecated and aliases --jxa.

  System & Filesystem:
  interceptor macos clipboard read|write|tail
  interceptor macos notifications tail --name <exact-distributed-name>
  interceptor macos notifications untail --name <exact-distributed-name>
  interceptor macos notifications log [--app <pat>] [--limit N]   Buffered distributed notifications
  interceptor macos files recent [--limit 0..1000]                 Ordered file_change history (default20)
  interceptor macos files watch <path>                            Watch the original file/directory; events may coalesce
  interceptor macos files unwatch <path>                          Cancel the owned watch
  interceptor macos files open [--pid N] [--limit 0..100]         Bounded lsof-derived path array; partial inventory
  interceptor macos fs read|write|search <path|query>
  interceptor macos url get|post <url> [--header "K: V"] [--body <data>]
  interceptor macos log query --predicate '...' [--since <ts>] [--limit N]

  Audio / Speech / Vision / NLP / AI:
  interceptor macos listen status|start|stop [--device <name>]
  interceptor macos vad status|start|stop
  interceptor macos sounds status|start|stop [--filter <pat>]
  interceptor macos audio output|input start|stop [--app <name>] [--save]
  interceptor macos vision text|faces|hands|bodies|classify|saliency [--app <name> | --image <path>]
  interceptor macos nlp entities|language|sentiment|tokens "<text>"
  interceptor macos nlp similar "<word1>" "<word2>"
  interceptor macos ai status|prompt "<prompt>"

  Talk to your own agent (voice):
  interceptor live                           Hold Control+Option+Space and speak, or press it twice to talk hands-free: your agent does it through Interceptor and answers aloud
  interceptor live start|stop|toggle|status  Run the loop in the background, stop it, flip it, or see whether it is starting, on, or open with no agent running. start waits about 30 s: exit 0 when the agent is ready or still starting, exit 1 with the reason when it did not start (Live stays open for another pick). With --no-pill Live ends then. For an agent that gets a new process per request (live harnesses says which), ready means only that it is installed; for Pi, and for Claude Code with --no-warm, that its program was started
  interceptor live harnesses                 Agents installed on this Mac, how each connects, its model and what it may run. Installed does not mean signed in: sign in with the agent's own command, then pick it again in the pill's dropdown, or pick another there. From a terminal: live stop, then live --harness <id> for one run, or live use <id> to keep it
  interceptor live use <id> [--model <m>] [--args "<flags>"] [--path <binary>]   Choose the agent; save its model, extra flags and program. An empty value clears one: --path "" goes back to the agent on PATH
  interceptor live use [--key <combo>] [--voice <name>] [--vocab <a,b,c>]     Save the key, the voice, and names to listen for
  interceptor live use --no-open-key | --open-key   Stop or resume the key opening Interceptor Live while it is off (it opens it by default)
  interceptor live use --no-speak | --speak  Stop or resume speaking replies; "Respond With Voice" on the pill does the same
  interceptor live use --stt whisper --stt-model <ggml .bin>   Listen with whisper.cpp already on this Mac (slower, and audio is never sent to Apple); --stt apple goes back
  interceptor live ask "<request>" | --audio <file> [--speak]   One typed request, or one recording, through the same agent
  interceptor live say "<text>" [--voice <name>] [--rate <0.1-1>] [--wait]   Speak in the Mac's built-in voice; say stop|status|voices [--all]
  interceptor live --harness <id> --model <m> --args "<flags>" --key <combo> --stt apple|whisper --no-speak --no-pill --no-warm --cwd <dir> --device <mic id>

  Recording & Replay:
  interceptor macos monitor start [--instruction "<intent>"]
                                  [--task "<task|taskId>"] [--mode human-observe|human-teach|agent-record|mixed]
                                  [--app <name>|<bundleId>] [--apps a,b,c] [--all-apps]
                                  [--include input|files|clipboard|network|notifications|log|speech]
                                  [--exclude key|mouse-moved]
                                  [--frames <fps>] [--vision-text]
                                  [--frame-format jpeg|png|webp]   # default jpeg
                                  [--frame-quality 0..100]         # default 80
                                  [--frame-max-long-edge <px>]     # resize at capture
                                  [--tap]                          # CGEventTap fallback
                                  [--watch-path <path>] [--watch-paths p1,p2,...]
                                  [--log-predicate "<NSPredicate format>"]
  interceptor macos monitor stop | pause | resume | status [--sid <sid>]
  interceptor macos monitor stop --task <taskId|name>       Stop the task envelope: snapshot + transcript + quality grade
  interceptor macos monitor tail [--sid <sid>] [--limit N] [--raw]
  interceptor macos monitor list
  interceptor macos monitor export <sid> [--plan|--json] [--limit N]
                                  Permissions: Accessibility always required;
                                               --frames adds Screen Recording;
                                               --include speech adds Microphone.
                                  Multi-session: N concurrent sessions supported;
                                               disambiguate with --sid <sid> on
                                               stop/pause/resume/status/tail.

  Display / Stream / Container / Overlays:
  interceptor macos display list|set <resolution> [--id N] [--hidpi] [--hz N]
  interceptor macos stream start|status|stop [--sid N] [--app <name>] [--virtual <res>]
  interceptor macos stream record start [--sid <sid>] --media [--record-audio none|system]
  interceptor macos stream record status|stop [--sid <sid>]
  interceptor macos container run <image> [--cmd "..."] [--env K=V] [--volume host:container[:mode]]
  interceptor macos overlay start|stop|list|status|eval|ctl|verbs

  Trust & Permissions (status vocabulary: granted | denied | not_determined | restricted):
  interceptor macos trust                    Permission snapshot. Top-level fields
                                             accessibility / screenRecording / microphone
                                             are status strings; permissions[] carries the
                                             same status plus 'limitation' on AX / Screen.
  interceptor macos trust --no-prompt        Force read-only — overrides every prompt flag.
  interceptor macos trust --prompt           Fire all three TCC prompts (non-blocking — Mic
                                             returns 'not_determined' + pending_user_action
                                             until user answers; re-poll trust to observe).
  interceptor macos trust --walkthrough      Prompt all three + open the next missing pane.
  interceptor macos trust --accessibility-prompt   Prompt only Accessibility (returns Bool only;
                                                   not_determined unobservable per Apple API).
  interceptor macos trust --screen-prompt    Prompt only Screen Recording (same Apple constraint).
  interceptor macos trust --microphone-prompt   Prompt only Microphone (only surface where Apple
                                                exposes notDetermined / restricted).

  Personal data, distribution, and document domains:

  Documents (no TCC):
  interceptor macos pdf info|text|outline|annotations|forms|images|find|attributes|permissions|annotate|strip|merge|split <path>
  interceptor macos pdf forms set <path> --field <name> --value <string> [--out <out>]
  interceptor macos pdf find <path> "<query>" [--case-sensitive]
  interceptor macos pdf merge <p1> <p2> ... --out <out>
  interceptor macos pdf split <path> --pages <range> --out <out>
  interceptor macos detect types | run "<text>" | file <path>            (NSDataDetector + DDMatch* on macOS 12+)
  interceptor macos detect run "<text>" [--types link,phone,address,email,calendarEvent,money,flight,shipping]
  interceptor macos translate status|languages|availability|prepare|text|batch|file|stop    (Translation, macOS 15+)
  interceptor macos translate text "<text>" --from <bcp47> --to <bcp47>
  interceptor macos thumbnail <path> [--size N|WxH] [--scale N] [--types icon,thumbnail,lowQuality] [--save] [--out <path>] [--format png|jpeg|heic]
  interceptor macos thumbnail batch <p1> <p2> ... [--size N]

  Personal data (TCC-gated):
  interceptor macos auth status|confirm|invalidate|domain-state                   (LocalAuthentication)
  interceptor macos auth confirm "<reason>" [--policy biometry|any|biometry-or-watch] [--reuse <seconds>]

  Secret vault (keychain-backed; values stay off argv; output masking depends on the command):
  interceptor macos secret register <name> [--gate none|touchid|biometry] [--target sudo|macos:<bundleId>|browser:<host>|ios|any]... [--reuse <s>]
                                             Opens the native box (secure field + confirm). Default gate: none (unattended).
  interceptor macos secret set <name> --stdin [same flags]   Headless: value from stdin (hidden TTY prompt without --stdin)
                                             --totp (register or set; needs --target): the value is an authenticator setup key or
                                             otpauth:// URI, and every delivery types the current code. The seed is never shown again.
  interceptor macos secret list | status     Names, gates, targets, release counts; backend + Touch ID availability
  interceptor macos secret rm <name>
  interceptor macos secret unlock <name> --for 30m          One OS prompt now, releases inside the window without prompts
  interceptor macos secret lock [<name>]
  interceptor macos secret reveal <name>     Human read-back: always OS-gated, TTY only, refused under --json / MCP
  interceptor macos sudo --secret <name> [--keep] -- <command...>   Run as root; the password goes to sudo -S stdin
  interceptor macos authdialog status        Whether an administrator prompt (SecurityAgent) is showing
  interceptor macos authdialog fill --secret <name> [--submit]   Fill the macOS administrator prompt (SecurityAgent),
                                             pressing "Use Password" first on a Touch ID sheet
  interceptor macos calendar status|request|list|default|sources|create-calendar|delete-calendar|events|event|create|update|delete|move|refresh-sources|reset|tail   (EventKit events)
  interceptor macos calendar create --title "..." --start <ISO8601> --end <ISO8601> [--calendar <id>] [--all-day] [--alarm <offset|absolute>]
  interceptor macos reminders status|request|lists|default|all|incomplete|completed|create|update|complete|uncomplete|delete   (EventKit reminders)
  interceptor macos contacts status|request|containers|groups|list|contact|me|find|create|update|delete|vcard|import-vcard|current-token|changes
  interceptor macos contacts find "<query>" | --email <addr> | --phone <num>
  interceptor macos photos status|request|albums|album|assets|asset|export|export-video|export-live|thumbnail|favorite|hide|delete|add-to-album|remove-from-album|import|import-video|current-token|changes
  interceptor macos photos export <id> --out <path> [--size N] [--format jpeg|png]   Originals are HEIC; --format transcodes
  interceptor macos photos thumbnail <id> [--size N] [--out <path>]                  --out writes a file; without it, returns a base64 dataUrl
  interceptor macos location status|request|request-temporary-accuracy|current|monitor|significant|visits|heading|geocode|reverse|distance|postal-geocode
  interceptor macos location current                                              (one-shot CLLocationManager.requestLocation)
  interceptor macos location reverse <lat,lng>
  interceptor macos music status|request|subscription|library|library-search|search|search-suggest|charts|recommendations|song|album|artist|playlist|play|pause|resume|stop|next|previous|seek|queue|repeat|shuffle|now-playing
  interceptor macos music library-search "<term>" [--types song,album,artist,playlist]   (your library)
  interceptor macos music search "<term>" [--types ...] [--limit N] [--offset N] [--top]   (Apple Music catalog, Mac only; needs the MusicKit App Service on the bridge's App ID, the refusal says so)
  interceptor macos music search-suggest "<term>" | charts [--limit N] | recommendations | song|album|artist|playlist <catalog id>
  interceptor macos music library --type song|album|artist|playlist|track [--filter ...] [--sort ...]

  Distribution:
  interceptor macos appintent list|registered|donate|update-parameters|supports   (AppIntents — macOS 13+)
  interceptor macos maps search "<query>" [--region lat,lng,latSpan,lngSpan] [--types address,pointOfInterest,physicalFeature]
  interceptor macos maps directions --from "<addr>" --to "<addr>" [--transport auto|walking|transit|any]
  interceptor macos maps eta --from "<addr>" --to "<addr>"
  interceptor macos share services [--for <path>]
  interceptor macos share airdrop <path> [--recipient "<handle>"]
  interceptor macos share email <path> [--to a@x,b@y] [--subject "..."] [--body "..."]
  interceptor macos share message <path> [--to <handle>] [--body "..."]
  interceptor macos share named <service-name> <path>

  Notifications (UN extension to existing notifications domain):
  interceptor macos notifications status|request|settings|post|schedule-after|schedule-at|schedule-cron|cancel|cancel-all|pending|delivered|dismiss|dismiss-all
  interceptor macos notifications post --title "..." --body "..." [--sound default] [--badge N] [--category <id>]
  interceptor macos notifications categories list|register|clear
  interceptor macos health                   Inspect device health
  interceptor macos sensitive check|monitor   Check content sensitivity
  interceptor macos tcc status               Inspect privacy permission status
  interceptor macos update [status|check]     Inspect or check for updates`

const HELP_IOS = `  iOS — automate your iPhone (Xcode-signed device runner):
  interceptor ios setup [<device>]           Build and launch on a phone or simulator UDID. Simulators need no signing team.
  interceptor ios install [<device>]         Reinstall a runner previously signed by setup
  interceptor ios devices                     Phones with the agent (+ names)
  interceptor ios name <device> <alias>       Rename a phone (then use --on <alias>)
  interceptor ios tree|find|inspect|read [--on <name>]              read shows on-screen text, tree returns JSON (auto-connects)
  interceptor ios scroll [up|down|left|right] [--x N --y N] | ios scroll [<ref>] [--dir up|down|left|right]
  interceptor ios click|type|keys|drag|press [--on <name>]   Trusted XCUITest input
  interceptor ios type <ref> -- <text> | keys -- <text>       Type text that starts with --; flags such as --on go before the --
  interceptor ios gesture <finger> [<finger>...] [--hold ms]        Multi-touch: x,y[@ms][>x,y@ms...] per finger
  interceptor ios stream start|stop|status [--fps N] [--out <path>] Continuous JPEG frames from the phone
  interceptor ios frame [--out <path>]                              Save the newest streamed frame
  interceptor ios type <ref> --secret <name> | keys --secret <name> | unlock --secret <name>   Vault-backed passcode entry
  interceptor ios screenshot [--on <name>]                          One JPEG of the screen (VLM-budget resized)
  interceptor ios capabilities [--on <name>]                        Native operations and OS availability
  interceptor ios element <ref> tap|double-tap|two-finger-tap|reveal | swipe <direction> | pinch <scale> | rotate <radians> | slider <0..1> | picker <value> [--velocity N]
  interceptor ios key <key> [--modifiers command,shift]             Single key; modifiers on physical iOS 27+
  interceptor ios device open <url> [--app <bundle>] (a bare host or host:port gets https://; write an app link as scheme://…) | appearance light|dark|unspecified | orientation portrait|portrait-upside-down|landscape-left|landscape-right | location <lat> <lon>|clear | siri "text" | present
  interceptor ios audit [--app <bundle>]                            Structured accessibility issues (iOS 17+)
  interceptor ios authorization reset <bundle> <resource>           Reset one permission (destructive)
  interceptor ios voiceover status|enable|disable|next|previous|in|out|speech  iOS 27+ only
  interceptor ios apps [--on <name>]                                Apps built on this Mac, as JSON
  interceptor ios apps --all [--json] [--on <name>]                 Find bundle IDs for all installed apps. --json returns full records.
  interceptor ios app launch|activate|terminate <bundle-id> [--on <name>]   App lifecycle
  interceptor ios status                                            Live device contexts and the runner's dial-back address (dialBack, dialBackVia). dialBackReachable checks whether this Mac's own listener answers.
  interceptor ios discover                                          Phones this Mac can see
  interceptor ios refresh [<device>] [--team <id>]                  Re-sign the runner now (also automatic before expiry)
  interceptor ios login|logout                                      login is unavailable (use setup); logout removes legacy stored Apple-ID data
  interceptor ios unlock --secret <name> | --probe [--on <name>]    Type the passcode into the lock screen (runner must be resident)
  interceptor ios eval "<js>" | --file <f.js> [--on <name>]         Run a JS program in the on-device brain (Interceptor.tree/tap/type/sleep/log)
  interceptor ios web targets|attach|eval ... [--on <name>]         Web content on the phone; run 'interceptor ios web' for the full list
  interceptor ios proc|top|gpu [--follow] [--on <name>]             Processes, per-process CPU/memory, FPS/GPU samples (Instruments, no runner)
  interceptor ios spawn|kill <bundle> [--env K=V] [--arg X] | <pid> Launch an app with env/args, or kill a process by pid
  interceptor ios location set <lat> <lon> | location clear         Simulate or clear GPS
  interceptor ios shot|screen [<out.png>] | [--out <dir>] [--seconds N] [--fps F]   One screenshot, or live frames from the runner
  interceptor ios backup|axtree [--on <name>]                       mobilebackup2 handshake info, or the runner-free accessibility probe
  interceptor ios diag [battery|gestalt|ioreg|all] [--key <k>]  Device diagnostics
  interceptor ios logs [--filter <re>] [--follow]  Device log stream
  interceptor ios fs ls|pull|push ...         Device file operations
  interceptor ios crash list|pull ...         Inspect crash reports
  interceptor ios profiles                   Installed provisioning profiles
  interceptor ios notify observe|post <name>  Device notification service
  interceptor ios springboard icons|wallpaper Inspect the home screen
  interceptor ios ps                         Process list (alias of proc)
  interceptor ios enable [<device>]           Connect a device runner
  interceptor ios disable [<device>]          Disconnect a device runner
  interceptor ios fgdebug                    Foreground application diagnostics
  interceptor ios tunnel                     Device tunnel diagnostics
  interceptor ios help                       Device setup and driving playbook`

// Back-compat: the complete dump (all surfaces), used by helpForCommand's
// line-grep and by `help --all` on full installs.
export const HELP = [HELP_BROWSER, HELP_MACOS, HELP_IOS].join("\n\n")

/** Tier-2 help filtered to the surfaces present on this install. */
export function fullHelp(surfaces: ListingSurfaces): string {
  const mac = process.platform === "darwin"
  const commands = visibleCommands(surfaces)
  const parts = [HELP_BROWSER]
  if (mac && surfaces.macos) parts.push(HELP_MACOS)
  if (mac && surfaces.ios) parts.push(HELP_IOS)
  if (!mac && commands.some(c => c.name === "desktop")) parts.push(helpForCommand("desktop")!)
  if (!commands.some(c => c.name === "desktop")) parts.push(mac ? MAP_UPGRADE : "Install the Full package for native desktop control.")
  const curated = new Set([...parts.join("\n").matchAll(/^\s*interceptor ([\w-]+)/gm)].map(m => m[1]))
  parts.push(commands.filter(c => !curated.has(c.name)).map(c => `  ${c.usage}  ${c.summary}`).join("\n"))
  return parts.join("\n\n")
}
