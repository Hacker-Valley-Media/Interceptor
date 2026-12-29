/**
 * cli/manifest.ts — interceptor manifest
 *
 * Machine-readable capability discovery for AI agents: what each verb does,
 * what it RETURNS (the load-bearing part — innerText vs textContent vs
 * markdown vs a11y tree are different answers to "get me the text"), which
 * surfaces exist on this install, and skill-pack adoption state. An agent
 * that never loaded a skill can ask the binary itself in one structured call
 * instead of grepping a 33KB help dump.
 *
 * The returns: strings are verified against the extension implementation
 * (extension/src/content/data/extract.ts, cli/commands/*.ts) — keep them in
 * lockstep when extraction semantics change.
 */

import { VERSION, BUILD_SHA } from "./version"
import { detectSurfaces } from "./lib/surfaces"
import { skillsStatusSummary } from "./commands/skills"

export type FlagSpec = { name: string; value?: string; description: string }
export type CommandSpec = {
  name: string
  aliases?: { name: string; deprecated?: boolean }[]
  surface: "browser" | "macos" | "desktop" | "ios" | "local"
  usage: string
  summary: string
  returns: string
  flags?: FlagSpec[]
  example?: string
}

export const COMMAND_SPECS: CommandSpec[] = [
  // ── compound (agent-optimized) ──────────────────────────────────────────────
  {
    name: "open", surface: "browser",
    usage: "interceptor open <url> [--tree-only|--text-only] [--title] [--markdown] [--full] [--reuse|--no-reuse] [--activate] [--no-wait] [--timeout <ms>]",
    summary: "Open URL in a background tab, wait for stability, return a11y tree + page text",
    returns: "tree: a11y tree (interactive elements + e<n> refs). text: document.body.innerText (visible rendered text), capped at 8,000 chars unless --full (200K). --markdown swaps text for a structure-preserving markdown render.",
    flags: [
      { name: "--tree-only", description: "skip text" },
      { name: "--text-only", description: "skip tree" },
      { name: "--markdown", description: "render text as markdown (headings/bold/lists/tables preserved)" },
      { name: "--full", description: "lift the 8K text cap (up to 200K)" },
      { name: "--reuse", description: "navigate the most recent managed tab instead of opening a new one (the DEFAULT for --group calls, per the extension's tab-lifecycle policy)" },
      { name: "--no-reuse", description: "force a new tab (overrides the named-group reuse default)" },
      { name: "--activate", description: "foreground the tab (default is background-first)" },
      { name: "--no-wait", description: "return immediately after tab creation" },
      { name: "--timeout", value: "<ms>", description: "wait-stable timeout (default 5000)" },
    ],
    example: "interceptor open https://example.com --text-only",
  },
  {
    name: "read", surface: "browser",
    usage: "interceptor read [e<ref>] [--tree-only|--text-only] [--markdown] [--full] [--filter <mode>] [--tree-format compact|verbose] [--include-style] [--include-frames]",
    summary: "Tree + text for the active tab (or an element subtree)",
    returns: "Same shapes as open. With e<ref>: element-scoped — element text uses textContent (INCLUDES display:none text, unlike page-level innerText).",
    flags: [
      { name: "--tree-only", description: "a11y tree only (the way to find refs for act)" },
      { name: "--text-only", description: "visible text only (innerText; flattens headings into prose)" },
      { name: "--markdown", description: "text with structure: use when headings/tables matter" },
      { name: "--full", description: "lift the 8K text cap" },
      { name: "--filter", value: "interactive|all", description: "tree filter (default interactive)" },
      { name: "--tree-format", value: "compact|verbose", description: "compact saves agent context" },
      { name: "--include-frames", description: "walk all reachable frames (refs become e<frameId>_<n>)" },
    ],
    example: "interceptor read --markdown --full",
  },
  {
    name: "act", surface: "browser",
    usage: "interceptor act <ref> [value…] [--submit | --validate] [--keys <combo>] [--until <text>] [--dialog accept|dismiss [--dialog-text <text>] [--dialog-match <text>]] [--tree] [--tree-format compact|verbose] [--trusted] [--append] [--no-read] [--timeout <ms>]",
    summary: "Click (no value) or type (with value) on a ref, wait, return what changed",
    returns: "Same page: a '--- changes ---' block of plain lines (text added/removed, elements changed, new refs on the page) and no tree; refs from your last read still work. After a navigation, or with --tree: the a11y tree first, and the new page's text after a navigation. --json keeps {tree, diff, text}.",
    flags: [
      { name: "--keys", value: "<combo>", description: "focus the target and send a key or chord (e.g. Escape, cmd+shift+p). Pair synthetic Enter with --submit to send the form as the browser's Enter does" },
      { name: "--tree", description: "also print the whole tree on a same-page action" },
      { name: "--until", value: "<text>", description: "after the action, wait (default 10 s, or --timeout above 2 s) for that text to appear" },
      { name: "--submit", description: "submit the target's form, optionally after typing into a ref. With --keys Enter and no value or --trusted, the page gets the Enter first and then the form's submit button is pressed, unless the page has sent it already" },
      { name: "--validate", description: "with --keys Enter alone: the form gets the key and checks itself, and the fields it refuses are named. It is never sent, and one that is filled in by now does not get the key" },
      { name: "--trusted", description: "HID-sourced input — page sees isTrusted: true; on a full install it reaches a background window, and a tab that is not showing gets a background window of its own and goes back (never moves focus); elsewhere it needs the tab active in the OS-focused window" },
      { name: "--dialog-match", value: "<text>", description: "with --dialog: answer only a dialog that contains this text (upper and lower case alike); any other is left to the browser and listed as left alone" },
      { name: "--append", description: "type without clearing the field first" },
      { name: "--no-read", description: "skip the post-action tree read" },
    ],
    example: "interceptor act e5 \"hello world\"",
  },
  {
    name: "inspect", surface: "browser",
    usage: "interceptor inspect [--net-only] [--limit <n>] [--filter <pattern>] [--tree-format compact|verbose]",
    summary: "Tree + text + network log + request headers in one call",
    returns: "a11y tree, 2,000-char text summary, recent network entries, request headers.",
    example: "interceptor inspect --net-only --filter api",
  },
  // ── reading & finding ───────────────────────────────────────────────────────
  {
    name: "text", surface: "browser",
    usage: "interceptor text [e<ref>] [--markdown]",
    summary: "Page or element text",
    returns: "Page: document.body.innerText (visible only). Element: textContent (includes hidden text). --markdown preserves headings/lists/tables — 'get the headings' means --markdown or tree, NOT plain text.",
  },
  {
    name: "html", surface: "browser",
    usage: "interceptor html e<ref>",
    summary: "Raw markup for an element",
    returns: "outerHTML of the element subtree (raw markup — harder for agents to parse than rendered text; prefer text/read unless you need attributes).",
  },
  {
    name: "tree", surface: "browser",
    usage: "interceptor tree [--filter interactive|all] [--depth <n>] [--max-chars <n>] [--tree-format compact|verbose] [--native]",
    summary: "Accessibility tree with e<n> refs",
    returns: "Indented a11y tree; refs are the input to act/click/type. filter=all includes headings and static text — use it to see document structure.",
  },
  {
    name: "find", surface: "browser",
    usage: "interceptor find \"<term>\" [--text-only|--elements-only] [--role <role>] [--include-frames] [--limit <n>]",
    summary: "Find rendered passages and accessible elements on the current page",
    returns: "Typed text and element sections. Text scans the complete document.body.innerText snapshot (not read's 8K output cap) and returns bounded literal, case-insensitive snippets plus total/returned/truncated counts. Elements preserve accessible-name/ID/placeholder/value scoring and actionable refs.",
    flags: [
      { name: "--text-only", description: "return rendered-text snippets only" },
      { name: "--elements-only", description: "return accessible element matches only" },
      { name: "--role", value: "<role>", description: "element-only mode filtered by accessibility role" },
      { name: "--include-frames", description: "aggregate all reachable frames and emit framed refs" },
      { name: "--limit", value: "<n>", description: "maximum returned matches per enabled category (default 10); totals remain truthful" },
    ],
  },
  {
    name: "websearch", aliases: [{ name: "search", deprecated: true }], surface: "browser",
    usage: "interceptor websearch \"<query>\" [--tree-only|--text-only] [--markdown] [--full] [--reuse|--no-reuse] [--activate] [--no-wait] [--timeout <ms>]",
    summary: "Search via the browser's configured default provider in a managed tab",
    returns: "Managed tab ID/group/reuse metadata, actual provider URL/title, then the same a11y-tree and document.body.innerText shapes as open. Background by default; no hard-coded provider fallback.",
    flags: [
      { name: "--tree-only", description: "skip provider-page text" },
      { name: "--text-only", description: "skip provider-page tree" },
      { name: "--markdown", description: "render provider-page text as markdown" },
      { name: "--full", description: "lift the normal 8K returned-text cap" },
      { name: "--reuse", description: "reuse the most recent managed tab" },
      { name: "--no-reuse", description: "force a new managed tab" },
      { name: "--activate", description: "foreground the results tab (default is background-first)" },
      { name: "--no-wait", description: "return managed tab metadata after search dispatch" },
      { name: "--timeout", value: "<ms>", description: "provider-page stability timeout (default 5000)" },
    ],
    example: "interceptor websearch \"Bun WebSocket documentation\" --text-only",
  },
  {
    name: "state", surface: "browser",
    usage: "interceptor state [--full]",
    summary: "Current page URL/title/status snapshot",
    returns: "Structured page state (url, title, readyState, counts).",
  },
  { name: "diff", surface: "browser", usage: "interceptor diff", summary: "What changed since the last tree read", returns: "Added/removed/changed tree entries." },
  // ── structured extraction ───────────────────────────────────────────────────
  { name: "table", surface: "browser", usage: "interceptor table [selector]", summary: "Extract table data", returns: "Structured rows/columns as JSON — prefer over scraping markdown for tabular data." },
  { name: "links", surface: "browser", usage: "interceptor links", summary: "All links on the page", returns: "Array of {text, href}." },
  { name: "images", surface: "browser", usage: "interceptor images", summary: "All images", returns: "Array of {alt, src}." },
  { name: "forms", surface: "browser", usage: "interceptor forms", summary: "All forms and fields", returns: "Form structure with field names/types/values." },
  { name: "query", surface: "browser", usage: "interceptor query <css-selector>", summary: "Query elements by CSS selector", returns: "Total count, returned count, truncation flag, and up to 20 elements with clickable e<ref>s." },
  { name: "exists", surface: "browser", usage: "interceptor exists <css-selector>", summary: "Does a selector match?", returns: "Boolean." },
  { name: "count", surface: "browser", usage: "interceptor count <css-selector>", summary: "How many elements match", returns: "Number." },
  { name: "attr", surface: "browser", usage: "interceptor attr e<ref> <name> | attr set e<ref> <name> <value>", summary: "Get/set an attribute", returns: "Attribute value." },
  { name: "style", surface: "browser", usage: "interceptor style e<ref> <property> | style inject --css \"<rules>\" | style remove <handle>", summary: "Computed style / stylesheet injection", returns: "Computed value, or an injection handle." },
  // ── actions ─────────────────────────────────────────────────────────────────
  { name: "click", surface: "browser", usage: "interceptor click e<ref> | --selector <css> [--nth N]", summary: "Click an element by a11y ref, index, or CSS selector", returns: "ok / error." },
  { name: "type", surface: "browser", usage: "interceptor type e<ref> <text…>", summary: "Type into a field", returns: "ok / error." },
  { name: "select", surface: "browser", usage: "interceptor select e<ref> <value> [<value> ...]", summary: "Select an option, or exactly these in a list that takes several", returns: "ok / error." },
  { name: "keys", surface: "browser", usage: "interceptor keys <combo> [--times <n>]", summary: "Send a keyboard shortcut, up to 100 times", returns: "ok / error." },
  { name: "scroll", surface: "browser", usage: "interceptor scroll up|down|top|bottom [--amount <px>] | interceptor scroll <ref>", summary: "Scroll the page, or bring one element into view", returns: "ok for a direction. For a ref: 'scrolled into view', or an error (exit 1) when the element cannot be shown. Any other word is an error (exit 1), which stops a run batch." },
  { name: "hover", surface: "browser", usage: "interceptor hover <ref|role:name>", summary: "Hover an element", returns: "ok." },
  { name: "drag", surface: "browser", usage: "interceptor drag <ref|role:name> [--from x,y --to x,y --steps <n>]", summary: "Drag an element or coordinates", returns: "ok." },
  { name: "upload", surface: "browser", usage: "interceptor upload e<ref> <path> [--dropzone] [--picker]", summary: "Attach a local file to an <input type=file>, drag-and-drop dropzone, or File System Access picker (--picker). Up to 100 MB — large files auto-chunk, bigger ones are refused up front. No CDP.", returns: "ok with {method, fileName, size, verified}. method: input | dropzone-trusted | dropzone-isolated | picker-staged." },
  { name: "keepawake", surface: "browser", usage: "interceptor keepawake on|off [--display]", summary: "Keep the machine awake for an unattended run (chrome.power)", returns: "ok with {on, level}." },
  { name: "idle", surface: "browser", usage: "interceptor idle state [--interval <sec>]", summary: "Query user idle state: active | idle | locked (chrome.idle)", returns: "ok with {state}." },
  { name: "delegate", surface: "browser", usage: "interceptor delegate log [--since <ms>] [--follow]", summary: "Read human→agent delegation intents (right-click menu / hotkey)", returns: "list of delegation_intent events." },
  { name: "click-at", surface: "browser", usage: "interceptor click-at <x,y>", summary: "Click page coordinates", returns: "ok." },
  { name: "navigate", surface: "browser", usage: "interceptor navigate <url>", summary: "Navigate the active tab", returns: "ok." },
  { name: "wait", surface: "browser", usage: "interceptor wait <ms> | wait --text <t> | --gone <t> | --url <t> | --selector <css> [--count <n>] | --gone-selector <css> [--timeout <ms>]", summary: "Sleep, or wait for text, a URL or elements", returns: "ok for <ms>; for a condition {met, elapsed, observed}, or an error naming what it last saw when the timeout (default 10000) passes." },
  { name: "verify", surface: "browser", usage: `interceptor verify [--text <t>] [--gone <t>] [--url <t>] [--selector <css> [--count <n>]] [--file <path> [--contains <t>] [--min-bytes <n>] [--modified-within <s>]]${process.platform === "darwin" ? " [--app <name> --ax-text <t> | --window-title <t>]" : ""} [--timeout <ms>]`, summary: `Check a result on the page${process.platform === "darwin" ? ", in a file, or in a native app" : " or in a file"}`, returns: "One line per check: passed, failed or unverifiable (the surface could not be read), then a total. Exit 0 all passed, 1 a check failed, 2 none failed but some could not be checked. --json: {status, checks:[{check, status, observed}]}." },
  { name: "wait-stable", surface: "browser", usage: "interceptor wait-stable [--ms <n>] [--timeout <ms>]", summary: "Wait for DOM stability", returns: "ok when the DOM stops mutating." },
  // ── tabs / network / capture / data ─────────────────────────────────────────
  { name: "tabs", surface: "browser", usage: "interceptor tabs   (or: interceptor tab list)", summary: "List managed tabs", returns: "Tab list (id, url, title)." },
  {
    name: "tab", surface: "browser",
    usage: "interceptor tab new [url] [--reuse|--no-reuse] [--activate] | tab list | tab close [id] | tab switch <id> | tab keepalive <id> [--off]",
    summary: "Create, reuse, activate, keep rendering, or close managed tabs",
    returns: "Tab metadata for creation, or ok / error for exact-ID lifecycle actions; keepalive returns the flag state and its limits.",
    flags: [
      { name: "--reuse", description: "reuse the most recent tab in the caller's managed group" },
      { name: "--no-reuse", description: "force creation of a new managed tab" },
      { name: "--activate", description: "activate the created or reused tab (default is background-first)" },
      { name: "--off", description: "tab keepalive: clear the flag so the page reads its real visibility again" },
    ],
  },
  {
    name: "run", surface: "local",
    usage: "interceptor run <file> | run - [--keep-going] [--full]",
    summary: "Run one interceptor command per line in one call; 'expect <verify flags>' lines check results",
    returns: "Per step: a header with exit status and time, then its output (1500 chars per step except the last unless --full). Then one summary line. Stops at the first failure unless --keep-going; exits with the failed step's code. --json: {completed, total, steps}.",
  },
  {
    name: "macro", surface: "local",
    usage: `interceptor macro record start ${process.platform === "darwin" ? "[--tab front|<id>|--window front|<id>|--screen] [--mic] [--network] [--also <list>]" : "[--tab front|<id>] [--network]"} [--keep <level>] | record pause|resume|stop|discard|status | save <name> [<recording id>|<sid>] [--force] | list | show <name> | set <name> [--title|--goal|--done-when <text>] [--keep <level>] [--browser <context>|--no-browser] [--ask|--no-ask|--input|--no-input|--drop <n>] | run <name> [--url <url> | --here] [--set <input>=<value>] [--yes] [--from <n>] [--keep <level>] [--keep-going] [--detach] | pause|resume|stop [<runId>] | status [<runId>] | rename <old> <new> | rm <name> | records [<name>] | record show <id> | verify <id|folder|zip> | export <id> [--out <path>] | keep <id>`,
    summary: "Record a task once, keep it by name and run it again; every run leaves a sealed record",
    returns: "record stop: the steps in plain words, each with its command, and the recording's id. save: the saved name and step count (refuses an existing name without --force). list: name, start site, step count, saved date. show: the plan text. run: the same per-step output as 'run', then one summary line; a failed step stops the run and names its line. A step that sends, buys, deletes or runs code waits for a person, and no flag passes it; with nobody to ask the run ends with exit code 3. Exit 0 done, 2 stopped, 4 finished but its finish text is not there. Every run leaves a sealed record: records lists them, verify exits 1 and names what changed. --url swaps the opening 'tab new' URL, --here drops that line and acts on the current target tab. pause/resume/stop act between steps (the step in flight finishes) on the one active run, or the <runId> given. Names use a-z, 0-9 and hyphens, 1 to 64 characters.",
    flags: [
      { name: "--tab", value: "front|<id>", description: "record start: the tab in front, or one by id; one outside Interceptor's groups also needs --any-tab" },
      ...(process.platform === "darwin" ? [{ name: "--mic", description: "record start: also take what is said, as notes on the steps; the sound is not kept" }] : []),
      { name: "--network", description: "record start, run, set: also list requests as method, address and status, never headers or bodies" },
      { name: "--url", description: "run: open this http(s) URL instead of the macro's recorded start URL" },
      { name: "--here", description: "run: skip the opening tab and run on the current target tab" },
      { name: "--keep-going", description: "run: continue after a failed step" },
      { name: "--set", value: "<input>=<value>", description: "run: the value of one input, typed exactly as given" },
      { name: "--yes", description: "run: take the saved value of every input not set; never passes a step that asks first" },
      { name: "--from", value: "<n>", description: "run: go on at this step in the tab an earlier run left" },
      { name: "--keep", value: process.platform === "darwin" ? "steps|pictures|video" : "steps|pictures", description: "run, set: how much a run's record holds" },
      { name: "--detach", description: "run: answer at once with the run's id" },
      { name: "--browser", value: "<context>", description: "set: the connected browser it runs in when none is named; a recording fills it in" },
      { name: "--done-when", value: "<text>", description: "set: text that is on the page when the macro worked" },
      { name: "--force", description: "save: overwrite an existing macro of that name" },
    ],
  },
  {
    name: "update", surface: "local",
    usage: "interceptor update [status|check]",
    summary: "Update Interceptor itself: checks the update feed and reports its selected version or no-update result. A newer release opens the update window and installs when the user clicks Install Update (Sparkle on macOS). Full install only.",
    returns: "check: started, concluded, outcome, phase, selected/latest version or error, and feed. status: the same observed lifecycle plus lastCheck, nextCheckAt, automaticChecks, checkInterval, canCheckForUpdates, sessionInProgress and the last install (lastInstallVersion, lastInstallOutcome, lastInstallAt).",
    example: "interceptor update",
  },
  { name: "network", surface: "browser", usage: "interceptor net [log] [--filter <pattern>] [--limit <n>] [--format har|json|pcapng --out <path>]", summary: "Passive network log (bare 'net' is 'net log')", returns: "Recent requests (method, url, status, type); exportable to HAR/pcapng." },
  { name: "headers", surface: "browser", usage: "interceptor headers add <name> <value> [--domain <host>] | remove <name> [--domain <host>] | clear", summary: "Set, strip or clear request-header rules (to read the headers a page sent: net headers)", returns: "ok for a rule on every site (with a warning on stderr); 'header rule set for <host> and its subdomains' with --domain; 'all header rules cleared' for clear." },
  { name: "screenshot", surface: "browser", usage: "interceptor screenshot [--element <ref>] [--out <path> | --save] [--format png|jpeg|webp] [--quality <n>]", summary: "Screenshot page/element", returns: "Image file. Without --out or --save the image is written under $TMPDIR/interceptor/screenshots; --out <path> writes that file (the extension picks the format; the folder must exist); --save writes one auto-named file in the current directory. Each prints 'saved: <path>' on stderr and filePath in the result. --data-url (or --json) carries the image inline as dataUrl instead." },
  { name: "eval", surface: "browser", usage: "interceptor eval <expr> [--main] [--frame <id>] [--no-reload]", summary: "Evaluate JS in the requested frame and world (isolated by default)", returns: "Expression result. Isolated eval needs userScripts support when extension CSP blocks eval. MAIN CSP recovery can reload the tab and returns {value,cspBypassApplied,originalError}; never switches world or frame. --no-reload refuses that reload and returns the CSP error instead. Use it on a stateful page a reload would destroy." },
  { name: "save", surface: "browser", usage: "interceptor save --out <abs-path> <expr>", summary: "Stream page-produced bytes (Blob/File/ArrayBuffer) to disk", returns: "{path, bytes, sha256} — integrity-checked." },
  { name: "cookies", surface: "browser", usage: "interceptor cookies [domain] | cookies set/delete …", summary: "Read/write cookies", returns: "Cookie list." },
  { name: "storage", surface: "browser", usage: "interceptor storage [key] | storage delete <key>", summary: "localStorage access", returns: "Values." },
  { name: "override", surface: "browser", usage: "interceptor override <sub> …", summary: "Request/response overrides", returns: "Override state." },
  { name: "monitor", surface: "browser", usage: "interceptor monitor start|stop|status|tail|export … | task create <objective> | task checkpoint <id> --file <json> | task resume|verify|complete <id>", summary: "Record activity or persist task constraints, resume state and declared browser checks", returns: "Recording session id or task JSON with revision, explicit target, scoped lessons and observed check results. task complete runs fresh predicates; false, missing or stale checks exit nonzero. task verify/complete execute authored JS and require MCP arbitrary-exec allowance. Verification never reloads the page." },
  { name: "scene", surface: "browser", usage: "interceptor scene <sub> …", summary: "Scene-graph automation for canvas/rich editors", returns: "Scene nodes / action results." },
  // ── local (no daemon) ───────────────────────────────────────────────────────
  {
    name: "skills", surface: "local",
    usage: "interceptor skills [list|status|show <name>|adopt …|unadopt [names…] [--into targets] [--all] --owned-root <path>]",
    summary: "List installed skill packs, link them into AI runtimes, or remove only installer-owned links",
    returns: "Adoption state per runtime; adopt creates links; unadopt returns per-target removed/missing/foreign/not-link/error results and never deletes a real directory.",
    example: "interceptor skills adopt --into claude",
  },
  {
    name: "daemon", surface: "local",
    usage: "interceptor daemon stop [--reason installer|manual] [--timeout 10000]",
    summary: "Stop the current-user daemon through an authenticated local control frame without auto-spawning",
    returns: "Text or JSON indicating stopped/alreadyStopped and the verified PID; shutdown tokens are never rendered.",
  },
  {
    name: "manifest", surface: "local",
    usage: "interceptor manifest",
    summary: "This machine-readable capability manifest",
    returns: "JSON: {name, version, surfaces, commands[{name,usage,summary,returns,flags}], skills}.",
  },
  { name: "status", surface: "local", usage: "interceptor status [--verbose]", summary: "Daemon/bridge/extension health + skills adoption", returns: "Status report." },
  {
    name: "diagnose", surface: "local",
    usage: "interceptor diagnose [--context <id>] [--json] | interceptor diagnose extension [--fix | --prompt | --welcome] [--json]",
    summary: "Post-failure snapshot: daemon binary, per-context connection state, NMH binary-mismatch detection, browser profiles that lose Interceptor at every start",
    returns: "Text report or JSON {daemon, binaryMismatches, extensionProblems[], extensionBlocked[], contexts[], monitor}. Never auto-spawns the daemon; use after a command fails ('status' is the pre-flight check). 'diagnose extension' lists browser profiles where Interceptor cannot load (old-ID entry sharing a folder, old ID only, a --load-extension load that lasts one session, two copies), JSON {problems[{kind,state,browser,profile,autoFix,steps}]}. '--fix' quits and restarts each affected Brave, Vivaldi or Chromium on macOS (hidden one-time start, then the same windows); everything else gets exact steps by hand. '--welcome' (macOS, run by a first pkg install) opens a window that finds a copy already in a browser or helps add one: the Chrome Web Store in the chosen browser, Load unpacked with a local step-by-step guide, or the Safari package.",
  },
  { name: "init", surface: "local", usage: "interceptor init [--verbose]", summary: "Bootstrap the daemon and report status", returns: "Status report." },
  { name: "research", surface: "local", usage: "interceptor research [init|log|status|…]", summary: "Deep-research methodology + on-disk source ledger", returns: "Playbook guidance / ledger state." },
  { name: "upgrade", surface: "local", usage: "interceptor upgrade --full", summary: "Promote browser-only install to full computer-use mode (macOS)", returns: "Installer output." },
  { name: "back", surface: "browser", usage: "interceptor back", summary: "Go back in tab history", returns: "Navigation result." },
  { name: "batch", surface: "browser", usage: "interceptor batch '<json-array>' [--stop-on-error] [--timeout <ms>]", summary: "Execute a list of actions", returns: "Per-action results in order." },
  { name: "blur", surface: "browser", usage: "interceptor blur", summary: "Remove focus from the active element", returns: "Focus action result." },
  { name: "bookmarks", surface: "browser", usage: "interceptor bookmarks <query> | bookmarks tree | bookmarks add <title> <url> | bookmarks delete <id>", summary: "Search or manage bookmarks", returns: "Matching bookmarks, the tree, or an edit result." },
  { name: "brand", surface: "browser", usage: "interceptor brand tab-group --title <label> [--color <color>]", summary: "Set the managed tab group appearance", returns: "Group branding result." },
  { name: "browser", surface: "browser", usage: "interceptor browser creds list|status [--host <host>] [--browser <key>]", summary: "Inspect saved-login metadata", returns: "Browser status or matching account metadata. Passwords are excluded." },
  { name: "passkey", surface: "browser", usage: "interceptor passkey enroll <name> | save <name> [--gate none|touchid|biometry] | use <name> | done", summary: "Enroll and use vault passkeys", returns: "Readiness and the next step, or the stored passkey's policy; never the key" },
  { name: "canvas", surface: "browser", usage: "interceptor canvas list|status|model|routes | canvas log|objects [N] [--kind <kind>] | canvas ocr N | canvas read N [--format png] [--region X,Y,W,H] [--webgl] | canvas diff <url1> <url2> [--threshold <n>] [--image]", summary: "Inspect page canvases", returns: "Canvas descriptors, image data, text or a comparison." },
  { name: "capabilities", surface: "browser", usage: "interceptor capabilities", summary: "Inspect available browser capabilities", returns: "Feature availability and input support." },
  { name: "capture", surface: "browser", usage: "interceptor capture start|frame|stop", summary: "Capture the active tab", returns: "Capture state or the requested frame." },
  { name: "check", surface: "browser", usage: "interceptor check <ref|role:name> [true|false]", summary: "Set a native checkbox or radio button", returns: "The checked state; a custom switch or box is refused with a note to click it." },
  { name: "clear", surface: "browser", usage: "interceptor clear <type...> [--since <ms>]", summary: "Clear selected browsing data", returns: "Removal result." },
  { name: "clipboard", surface: "browser", usage: "interceptor clipboard [write <text...>]", summary: "Read or write the clipboard", returns: "Clipboard text or write confirmation." },
  { name: "contexts", surface: "local", usage: "interceptor contexts [--verbose] | contexts default [<name>|--clear] | contexts rename <name>", summary: "List or manage connected contexts", returns: "Context IDs and optional connection details, or configuration status." },
  { name: "dblclick", surface: "browser", usage: "interceptor dblclick <index|ref|role:name> [--at X,Y]", summary: "Double-click an element", returns: "Pointer action result." },
  { name: "downloads", surface: "browser", usage: "interceptor downloads [<query>] | downloads start <url> [name] | downloads cancel <id>", summary: "List or manage browser downloads", returns: "Download records or the requested action result." },
  { name: "events", surface: "local", usage: "interceptor events [--tail] [--since <ms>]", summary: "Read the daemon event log", returns: "Timestamped event records." },
  { name: "extensions", surface: "local", usage: "interceptor extensions list|sync", summary: "List or synchronize Interceptor capability packs", returns: "Installed packs or sync status." },
  { name: "focus", surface: "browser", usage: "interceptor focus <ref|role:name>", summary: "Focus a page element", returns: "Focus action result." },
  { name: "forward", surface: "browser", usage: "interceptor forward", summary: "Go forward in tab history", returns: "Navigation result." },
  { name: "frames", surface: "browser", usage: "interceptor frames", summary: "List frames in the current tab", returns: "Frame identifiers for --frame." },
  { name: "group", surface: "browser", usage: "interceptor group list | group close [<label>] | group prune [<label>...] [--dry-run] [--app <name>] [--brand <title>] [--allow-frontmost]", summary: "Inspect or manage tab groups", returns: "Group records or the result of the requested operation." },
  { name: "help", surface: "local", usage: "interceptor help [<command> [<topic>]|--all]", summary: "Read the installed CLI reference", returns: "Command map, topic page or full reference." },
  { name: "history", surface: "browser", usage: "interceptor history <query> [max] | history delete <url>", summary: "Search or remove browser history", returns: "Matching visits or deletion result." },
  { name: "mcp", surface: "local", usage: "interceptor mcp install|status|uninstall|serve", summary: "Manage the MCP integration", returns: "Runtime registration status or the stdio server." },
  { name: "setup", surface: "local", usage: "interceptor setup [status] | interceptor setup install <app>", summary: "See and add what the AI apps on this computer are missing (skills and MCP server)", returns: "Per app: which skills and which MCP entry are there, missing or the person's own. install adds only what is missing and never replaces anything." },
  { name: "meta", surface: "browser", usage: "interceptor meta", summary: "Read page metadata", returns: "Meta tags from the current page." },
  { name: "modals", surface: "browser", usage: "interceptor modals", summary: "Find open dialogs", returns: "Visible dialogs on the page." },
  { name: "net", surface: "browser", usage: "interceptor net [log] [--filter <pattern>] [--since <time>] [--limit <n>] [--format json|har|pcapng --out <path>] [--redact-auth] | net capture --tab <id> --out <absolute-path> [--filter <substring>] [--domain <host>] [--mime <type>] [--max-bytes <n>] [--timeout <ms>] | net clear | net monitor on [--reload] | net monitor off|status | net page-comm log [--type <type>] | net page-comm clear | net headers [--filter <pattern>]", summary: "Inspect the tab's network captures", returns: "Captured traffic, export status, capture settings or a saved file with byte count and SHA-256." },
  { name: "notify", surface: "browser", usage: "interceptor notify <title> <message...>", summary: "Post a browser notification", returns: "Notification creation result." },
  { name: "ocr", surface: "browser", usage: "interceptor ocr <css-selector> | ocr --region X,Y,W,H | ocr --element <ref>", summary: "Read text from a rendered page region", returns: "Recognized text and OCR source." },
  { name: "page_info", aliases: [{ name: "info" }], surface: "browser", usage: "interceptor page_info", summary: "Inspect the current page", returns: "Page title, URL and document metadata." },
  { name: "panels", surface: "browser", usage: "interceptor panels", summary: "Find side panels and drawers", returns: "Panel elements on the page." },
  { name: "raw", surface: "browser", usage: "interceptor raw '<json-action>'", summary: "Submit a single action object", returns: "The action's response." },
  { name: "regions", surface: "browser", usage: "interceptor regions", summary: "Find landmark regions", returns: "Landmark roles, names and refs." },
  { name: "reload", surface: "browser", usage: "interceptor reload", summary: "Reload the targeted extension", returns: "Reload or store update status." },
  { name: "rightclick", surface: "browser", usage: "interceptor rightclick <index|ref|role:name> [--at X,Y]", summary: "Right-click an element", returns: "Pointer action result." },
  { name: "session", surface: "local", usage: "interceptor session start|end", summary: "Mark the start or end of a CLI session", returns: "Session status." },
  { name: "sessions", surface: "browser", usage: "interceptor sessions [count] | sessions restore <id> [--activate]", summary: "List or restore closed tabs and windows", returns: "Recently closed records or the restored session." },
  { name: "sse", surface: "browser", usage: "interceptor sse log [--filter <pattern>] [--limit N] | sse streams | sse tail [--filter <pattern>] [--timeout <ms>]", summary: "Inspect server-sent events", returns: "Stream records or delivered chunks." },
  { name: "wait_for", surface: "browser", usage: "interceptor wait_for <css> [timeout-ms]", summary: "Wait for a matching element", returns: "Match result or a timeout." },
  { name: "what-at", surface: "browser", usage: "interceptor what-at <x,y>", summary: "Inspect the element at viewport coordinates", returns: "Element ref, role, name and bounds." },
  { name: "window", surface: "browser", usage: "interceptor window [list] | window new [url|--tab <id>] [--activate] | window close|focus <id> | window resize [<id>] [<w> <h> | --left N --top N --width N --height N | --state <state>]", summary: "List or manage browser windows", returns: "Window records or the requested operation result." },
  // ── other surfaces (verbs enumerated via their own --help) ──────────────────
  { name: "desktop", surface: "desktop", usage: "interceptor desktop <verb> …", summary: "Shared desktop commands backed by the host native provider", returns: "Per operation. desktop capabilities reports current provider, permissions, limits and availability." },
  { name: "macos", surface: "macos", usage: "interceptor macos <verb> … (see: interceptor help macos)", summary: "Native macOS control: AX trees, background input, windows, screenshots, Apple Events, Electron CDP, app runtime", returns: "Per-verb; background-first — only 'app activate'/'open --activate' move focus." },
  { name: "live", surface: "macos", usage: "interceptor live [start|stop|toggle|status|harnesses|use <id>|ask \"<request>\"|say \"<text>\"] [--harness <id>] [--model <m>] [--args \"<flags>\"] [--key <combo>]", summary: "Hold Control+Option+Space and speak, or press it twice to talk hands-free; your own agent does it through Interceptor and answers aloud", returns: "The loop prints one line per event: what it heard, each step and the reply. start answers once the agent is ready (or failed, or still starting after 30 s); with --json it and status carry ready, state and error. ask prints the reply. harnesses lists each installed agent, how it connects, its model and what it may run." },
  { name: "ios", surface: "ios", usage: "interceptor ios <verb> … (see: interceptor help ios)", summary: "iPhone automation via on-device XCUITest runner over WiFi", returns: "Per-verb: element trees, taps, typing, screenshots, app lifecycle. NOTE: 'ios devices' → connected:false means the runner is not dialed in; the next drive verb auto-connects ('ios unlock' needs it already connected). Keep the phone unlocked & awake." },
]

export type ListingSurfaces = { macos: boolean; ios: boolean; desktop?: boolean }

export function visibleCommands(surfaces: ListingSurfaces, platform: NodeJS.Platform = process.platform): CommandSpec[] {
  const mac = platform === "darwin"
  return COMMAND_SPECS.filter(spec => {
    if (spec.surface === "desktop") return surfaces.desktop ?? surfaces.macos
    if (spec.surface === "macos" || spec.surface === "ios") return mac && surfaces[spec.surface]
    return true
  }).flatMap(spec => {
    return [spec, ...(spec.aliases ?? []).map(alias => ({
      ...spec, aliases: undefined, name: alias.name, usage: spec.usage.replace("interceptor " + spec.name, "interceptor " + alias.name),
      summary: (alias.deprecated ? "Deprecated alias for " : "Alias for ") + spec.name + ".",
    }))]
  })
}

export function runManifestCommand(argv: string[]): null {
  const surfaces = detectSurfaces(argv)
  const commands = visibleCommands(surfaces)
  let skills: ReturnType<typeof skillsStatusSummary> | { packDir: null } = { packDir: null }
  try { skills = skillsStatusSummary() } catch {}
  console.log(JSON.stringify({
    name: "interceptor",
    version: VERSION,
    sha: BUILD_SHA,
    surfaces,
    commands,
    skills,
  }, null, 2))
  return null
}
