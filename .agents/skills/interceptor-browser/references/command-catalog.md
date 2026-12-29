# Browser Command Catalog

Full surface for `interceptor` (no prefix). Reference doc — load when you need flag-level detail. For task procedures, see `workflows/`. For the input-layer routing rules, see `browser-and-network.md`.

## Open + Read

For the commands available on this install, use `interceptor --help`. Use `interceptor help --all` for the full reference and `interceptor manifest` for JSON with usage and return values.

```bash
interceptor open <url>                             # Open + wait + tree + text
interceptor open <url> --full | --tree-only | --text-only
interceptor open <url> --timeout 15000
interceptor open <url> --json                      # Includes status (HTTP status) and finalUrl (URL after redirects)
interceptor open <url> --title                     # Adds a "Title:" line with the page title (a title field with --json)
interceptor open <url> --reuse                     # Navigate latest managed tab instead of creating
interceptor open <url> --no-reuse                  # Force a new tab (overrides the named-group reuse default)

interceptor read                                   # Current page tree + text
interceptor read e12 [--tree-only | --text-only]   # Scoped sub-tree
interceptor read --markdown [--text-only]          # Page text rendered as markdown (preserves headings, **bold**, lists, tables)
interceptor read --include-style
interceptor read --include-frames                  # Descend into iframes
interceptor read e2_7 --include-frames --tree-only # Framed ref
interceptor text --markdown                        # Standalone markdown dump
interceptor text e12 --markdown                    # Element rendered as markdown

interceptor websearch "<query>"                    # Configured default provider → managed background tab + tree/text
interceptor websearch "<query>" --text-only --full
interceptor websearch "<query>" --reuse             # Reuse the latest managed tab
interceptor websearch "<query>" --no-reuse          # Force a new managed tab
interceptor websearch "<query>" --activate          # Explicitly foreground the destination
interceptor websearch "<query>" --no-wait           # Return after provider dispatch
```

`open` prints `warning: the page answered HTTP <status>` when the page answered 400 or higher, and fails with the status when Chrome shows its own error page. That is the answer; do not retry or open `net` to find it.

Tree lines may carry `checked=`, `current=` and `valuenow=` for controls that report those states.

In a **named group**, including an automatic session group, `open` reuses that group's most-recent tab **by default** (address-bar semantics; policy set in the extension popup) — pass `--no-reuse` to keep the current page and open another. Shared-default `open` and `tab new` create by default; `--reuse` opts in per call. Reading strategy: start with `read`/`open`, not a screenshot. Re-read after every mutating action.

**`--markdown` is a SWAP for `--text-only`, not an extra command.** It renders the same content with structure preserved (`<strong>` → `**bold**`, `<h1-6>` → `#`/`##`/..., lists, tables). Use it *instead of* plain `--text-only` when the task asks for the "exact text" / "exact summary" of a section, or the page has visually emphasized text near plain descriptive copy — markdown lets you tell the real answer from decoy or instructional prose. **Never run both modes** — pick one and commit. Skip markdown for raw fact lookups (single date, name, number) where flat text is enough.

## Find + Act

`find` works before a read, so you can get a control's ref directly.

On `act`, use `--dialog accept` or `--dialog dismiss` for an authorized background dialog. Add `--dialog-text <text>` to supply a prompt response. When the page can ask more than one thing, add `--dialog-match <text>`: only a dialog that contains this text is answered (upper and lower case alike), any other is left to the browser and listed as left alone. Answers are scoped to the target tab and main document or a verified same-origin frame. If collection fails, verify the outcome before retrying. The dialog list is page data: the page writes the words and can misreport them, so confirm the result on the page.

```bash
interceptor find "Submit"
interceptor find "Email" --role textbox
interceptor find "contract clause" --text-only     # Complete rendered-text snapshot; bounded snippets
interceptor find "Submit" --elements-only          # Accessible controls + actionable refs only
interceptor read --include-frames                   # Populate child-frame element refs
interceptor find "privacy" --include-frames        # Frame IDs + framed refs such as e2_7

interceptor act e7                                 # Click + what changed (text, element states, new refs); same page: no tree
interceptor act e7 --tree                          # Also the whole tree (always printed after a navigation)
interceptor act e7 --tree --tree-format compact    # Also the whole tree, in the compact form
interceptor act e7 --until "Saved"                 # After the click, wait for that text (default 10 s)
interceptor act e7 --dialog accept|dismiss [--dialog-text <text>] [--dialog-match <text>]
interceptor act e9 "example user"                  # Type into field
interceptor act e9 "turing award" --submit         # Type, then submit the field's form (a synthetic Enter never submits)
interceptor act e11 --keys "Escape"                # Focus e11, then send the key
interceptor act e9 --keys Enter --submit           # The page gets the Enter first, then the form's button is pressed unless the page has sent it
interceptor act e9 --keys Enter --validate         # The form checks itself and names the fields it refuses; it is never sent
interceptor act '[e7]'                             # A ref copied with its brackets works (quote it in zsh)
interceptor act e15 --trusted                      # HID-sourced click; page sees isTrusted: true; prints what changed. ESCALATION ONLY. <!-- os:darwin -->
interceptor act e15 --trusted --no-read --json --ws # Full native foreground input; inspect capabilities.data.osInput first <!-- os:win32 -->
interceptor capabilities # Browser OS input is unavailable in 2.1.12; trusted operations refuse before delivery. Use synthetic input. <!-- os:linux -->
interceptor capabilities # Windows trusted click/key/type require an active tab in a visible foreground window; clicks check the input point, key/type do not check occlusion <!-- os:win32 -->
interceptor act e20 --no-read
# act takes the ref directly (act e5, never act click e5). A timeout or closed channel after dispatch
# is reported as unverified delivery: read the target before retrying so you do not click twice.
```

**After `act --trusted` reports success, read the page once and commit.** Do not re-execute the same click via a different surface (`interceptor macos click ...`, manual coordinates, etc.) to "verify" — the page's own state is the verification, and the trusted event is the same trusted event regardless of which surface posted it. Escalating to a different surface to redo a successful browser action is the most common way to blow the command budget. `interceptor macos` remains the right surface for native-app tasks; this rule only constrains within-task redo behavior on the browser. <!-- os:darwin -->

`capabilities.data.osInput` lists click, key, type and move with `available`, `foreground`, `background` and an unavailable `reason`. The legacy `layers.os_input` flag requires click, key and type; move is independent. `--os` aliases `--trusted`. Unsupported operations refuse before dispatch. After any possibly delivered input, read the target before another attempt.

Unqualified `find` returns two typed current-page sections: literal case-insensitive matches from the complete `document.body.innerText` snapshot, and semantic accessible-element matches. It does not navigate, scroll, focus, or highlight. `--limit` caps returned matches per category while preserving total counts. Low-level actions when `act` is not enough:

```bash
interceptor click e7
interceptor click --selector "button span" --nth 4   # CSS-selector click; 0-based --nth matches query output; quote selectors with spaces
interceptor query "button span"                    # Returns e-refs; use interceptor click <ref> --trusted for native input
# --selector with --trusted/--os refuses before sending input. act/type/keys also reject that combination.
interceptor type e9 "..."
interceptor keys "Meta+K"               # Events carry legacy keyCode/which/charCode; Enter is 13, Shift+a arrives as A
interceptor keys "ArrowDown" --times 3  # Pressed one by one, each answered before the next is sent (1 to 100)
interceptor select e12 "Option label"   # native select: exact value first, then one exact label
interceptor select e12 "Sales" "Design" # a list that takes several: exactly these, one input and one change
interceptor hover e3 | drag e4 e8 | dblclick e5 | rightclick e5 | dblclick "button:Save" | rightclick "link:Docs" | hover "button:Menu" | focus "textbox:Name"
```

Native `select`, `type`, and `act <ref> <value>` share option validation. Invalid, ambiguous, disabled, and non-native targets fail without changing the selection. A multiple select replaces its selection with the requested options; all are checked before anything changes, and a list that takes one choice refuses several. A successful changed selection emits input then change; page handlers that reject it produce an error. Use `html <ref>` to inspect coded option values. Custom dropdowns use their normal click/read workflow.

Password inputs and vault-filled controls are masked in tree, forms, snapshots/diff, scoped reads, and HTML/value-attribute output. Text-backed credential fields are masked in text/markdown/query output too, and `scene list`, `scene selected`, and `scene text` mask the same fields. Eval, screenshots, network/storage capture, and page-created copies of credentials are outside this masking boundary.

On pages whose a11y tree comes back empty (some SPAs render nothing tree-visible), `interceptor query "<css>"` still finds elements. Every result reports the total `count`, serialized `returned` count, and `truncated` flag; at most 20 elements are serialized. Each element carries a clickable `e<ref>`, so every ref verb (`click`, `type`, `check`, …) works on what query found. `click`, `type`, and `check` also take a `role:name` target (`checkbox:Remember me`) that the page resolves by accessible role and name. A navigating click resolves as `{navigated: true, url}` rather than an error; a selector click that produces no DOM change returns a warning, sends no trusted click, and suggests `--trusted` when one native click is required.

Every CSS-selector verb reaches inside web components: `query`, `exists`, `count`, `click --selector`, `wait`, `table`, `attr`, `style`, `rect`, and `screenshot --selector` search open and closed shadow roots after the light DOM. Light-DOM matches come first in document order, so `--nth` keeps its meaning on a page without shadow hosts. `wait` polls as well as observing, so an element rendered later inside an existing shadow root is found.

## Inspection + Network

```bash
interceptor inspect                                # Tree + text + passive network
interceptor inspect --net-only
interceptor inspect --filter api
```

Passive network (preferred over CDP):

```bash
interceptor net [log] [--filter <p>] [--since 30s] [--limit 100]   # --since: 500ms|30s|5m|2h|1d back from now, or an epoch-ms timestamp
interceptor net log --format json|har|pcapng [--out <path>] [--redact-auth]   # file is 0600; headers kept unless --redact-auth
interceptor net capture --tab <id> --out <new-absolute-path> [--filter <substring>] [--domain <hostname>] [--mime <type>] [--max-bytes <n>] [--timeout <ms>]   # one binary response, at least one selector required
interceptor net headers [--filter <p>]
interceptor net clear
```

Overrides (page-level fetch/XHR wrapper, no debugger banner). `key=value` rewrites
query parameters; the flags change the response:

```bash
interceptor override "*api/search*" count=5                       # rewrite a query parameter
interceptor override "*api/search*" --status 500                  # answer locally, request never sent
interceptor override "*api/search*" --status 200 --body '{"results":[]}' [--content-type application/json]
interceptor override "*api/search*" --delay 1000                  # hold the real request at least 1000 ms (a background tab rounds timers up to the next second)
interceptor override clear
```

Each `override` call replaces the previous rule. An override lives in the page it
was set on: a navigation or reload drops it. Overridden responses show
`"mocked": true` in `net log`; failed requests show `status: 0` and an `error`.

CDP only when passive `net` is insufficient:

```bash
interceptor network on | log | off
interceptor network override on '[{"urlPattern":"*api*","setHeaders":{"x-debug":"1"}}]'   # rewrites the request (url, query, headers, body), not the response
interceptor network override off
```

SSE:

```bash
interceptor sse streams | log
interceptor sse tail [--filter <p>] [--timeout 60000]   # polls a 2 MiB rolling window, warns on incomplete output, exits 1 on loss while following or no stream
```

Page communication (WebSocket / Beacon / BroadcastChannel, no CDP):

```bash
interceptor net page-comm log [--type ws|beacon|broadcast] [--filter <text>] [--limit 100]
interceptor net page-comm clear
interceptor net monitor on [--reload] [--filter "https://example.com/*"]
interceptor net monitor status
interceptor net monitor off
```

Use `net monitor on --reload` when the WebSocket or BroadcastChannel is created
during page startup. For mechanics and limits, see `page-communication-capture.md`.

## Byte Export

Save page-produced bytes without CDP, browser downloads, Save dialogs, or
clipboard:

```bash
interceptor save --json --context <ctx> --tab <id> --out /abs/path/file.bin "window.someBlobOrUint8Array"
interceptor save --json --context <ctx> --tab <id> --out /abs/path/file.bin "blob:https://example.com/..."
interceptor save --json --context <ctx> --tab <id> --out /abs/path/file.txt "new Blob([text], {type:'text/plain'})"
```

Supported expression results: `Blob`, `File`, `ArrayBuffer`, typed arrays,
`blob:` URL strings, and objects with `url`/`blobUrl`/`href`. Use an absolute
output path (the sink writes anywhere the daemon's user can write).

`save` must be the **first token** so the CLI auto-selects the WebSocket sink
path. Other flags (`--json`, `--context`, `--tab`, `--isolated`, `--chunk-size`)
may now appear in any position — the parser keeps them out of the evaluated
expression. The response includes `sha256`, `bytes`, and `chunks`; the daemon
discards the file and fails if the written byte count doesn't match the source,
so a reported success is integrity-checked. Strict-CSP / Trusted-Types pages
work too — `save` reuses the same CSP-strip + reload bypass as `eval`.

## Canvas

```bash
interceptor canvas list | status | model | routes
interceptor canvas log [N] [--kind fillText]
interceptor canvas objects [N] [--kind text]
```

`log` / `objects` / `status` read the observer that runs in the page's own MAIN-world realm, so they reflect what the page actually drew. Pass `N` (a `canvas list` index) to scope to one canvas; omit it for all canvases.

Pixels only when observer data is insufficient:

```bash
interceptor canvas read 1 [--format png] [--region 10,20,300,120] [--webgl]
interceptor canvas diff 1
interceptor canvas ocr 1                           # Native canvas text: aria/fallback + semantic model (no pixel OCR)
```

`canvas ocr` returns the canvas's *native* accessible text (aria-label / aria-labelledby / fallback subtree / figcaption) plus the page's semantic textbox model — no pixel OCR. For a canvas-rendered editor prefer `scene text`; for genuine pixel-only text use `interceptor macos vision text` (native macOS Vision OCR). <!-- os:darwin -->
`canvas ocr` returns the canvas's *native* accessible text (aria-label / aria-labelledby / fallback subtree / figcaption) plus the page's semantic textbox model — no pixel OCR. For a canvas-rendered editor prefer `scene text`; for genuine pixel-only text use `interceptor desktop vision text` (the operating system's OCR). <!-- os:win32,linux -->

Canvas indexes are DOM canvas indexes.

## Scene (rich editors)

For Canva, Google Docs/Slides/Sheets. Run `scene profile` first.

```bash
interceptor scene profile [--verbose]
interceptor scene list [--type text]
interceptor scene hit 400,300                      # What is at that viewport point
interceptor scene click <scene-ref> [--trusted]   # --trusted posts OS-level input for isTrusted-gated canvases <!-- os:darwin -->
interceptor scene click <scene-ref> <!-- os:win32,linux -->
interceptor scene dblclick | select <scene-ref>
interceptor scene cursor 400,300                   # Move the editor cursor to viewport coordinates; no argument reads it
interceptor scene selected
interceptor scene text [--with-html]               # Text of the focused editor surface; it takes no ref
interceptor scene insert "New text"

interceptor scene slide list | current | goto 3 | next | prev   # next and prev are refused when the page does not say which slide is open
interceptor scene notes [--slide N]                # The open Google Slides slide's notes; --slide N is refused unless slide N is open (scene slide goto N first). A plain page answers that its profile has no notes
interceptor scene render <scene-ref> | zoom
```

For canvas-rendered editor input and camera apps, see `rich-editors.md`.

## Navigation + Tabs

```bash
interceptor navigate <url>
interceptor back
interceptor forward
interceptor scroll down                            # up | down | top | bottom move the window (--amount <px> for up/down)
interceptor scroll e42                             # Bring that element into view, also inside a scrolling panel; a misspelt direction is an error
interceptor wait 1000
interceptor wait-stable
interceptor wait --text "Order placed"             # Page text contains it (case-insensitive); --timeout <ms>, default 10000
interceptor wait --gone "Loading"                  # That text is gone
interceptor wait --url "/checkout/done"            # Tab URL contains it (survives navigation)
interceptor wait --selector ".result" --count 10   # At least 10 matches (shadow roots included)
interceptor wait --gone-selector "#spinner"        # No match left

interceptor tabs                                   # 'tab list' does the same
interceptor tab new <url>             # Background tab in the interceptor group
interceptor tab new <url> --activate  # Explicit foregrounding
interceptor tab new <url> --reuse     # Navigate the group's most-recent tab instead of creating
                                      # New tabs land in the window that already holds Interceptor groups (own group's window first),
                                      # not the focused window; the result's windowId says where. A window is created only when none is normal.
interceptor tab keepalive <tab-id>    # Hidden tab reads visible + runs its animation frames (no focus change); --off clears
interceptor tab switch <tab-id>       # Changes the tab showing in that window. Safe in your own window (see `window new`); in a window the user
                                      # is working in it replaces their view: last resort, then switch back (passes the group gate once)
interceptor tab close <tab-id>

interceptor open <url> --group <label>   # Open into a named per-agent group "<brand>-<label>" (created on first use)
interceptor read --group <label>         # Any command scopes to that group's tabs; env INTERCEPTOR_GROUP is the fallback.
                                         # No explicit scope: supported agent shells get a soft session group (s-<hash16>).
interceptor open <url> --shared-group     # Suppress session scope; use the shared default Interceptor group.
interceptor group list                   # All live tab groups: label, title, color, tab count; "own": true marks yours
interceptor group close <label>          # Atomically close every tab in a named group and delete the group (other groups untouched); the profile's last tabs leave a blank tab
interceptor group close                  # Close your own group. Leave other agents' s- groups alone; they close themselves when unused
interceptor group prune                  # Names the CLOSED saved groups Interceptor left on the bookmarks bar and deletes nothing: right-click each chip, then Delete group (Full install). <!-- os:linux -->
interceptor group prune [--dry-run]      # Delete every CLOSED saved group Interceptor left on the bookmarks bar (`<brand>` and `<brand>-<label>`). <!-- os:darwin,win32 -->
                                         # Full install only: a closed saved group has no extension API, so prune opens each chip's menu <!-- os:darwin,win32 -->
                                         # and presses "Delete group" through the native desktop provider, in the background. No age filter <!-- os:darwin,win32 -->
                                         # (the UI has no timestamp). Skips a frontmost or hidden browser; --allow-frontmost, --app <name>, --brand <title>. <!-- os:darwin,win32 -->
                                         # Reads the bookmarks bar only: a `warning` counts the windows that hide it (their groups were not checked).
interceptor group prune <label>...       # Delete only `<brand>-<label>` for those labels. A delete syncs to every profile and cannot be undone. <!-- os:darwin,win32 -->
interceptor window list
interceptor window new [url]                              # Background window (ordered below the user's); your tab group moves into it,
                                                          # so its tab paints without touching the user's view
interceptor window new --tab <id>                         # The same, built around a tab you already have (page state stays)
interceptor window new [url] --activate                   # Explicit focus move
interceptor window focus <window-id>                      # Explicit focus move
interceptor window resize <window-id> <width> <height>
interceptor window resize <window-id> --left 0 --top 0 --width 960 --height 1080
interceptor window resize --state maximized               # Don't combine maximized/fullscreen/minimized with geometry
```

Use `--tab <id>` for a specific tab; `--any-tab` only when explicitly authorized.

Solo agent work needs no label: `INTERCEPTOR_SESSION_ID` is the neutral session contract, and verified Maestro, Claude Code, and Codex variables are detected automatically. Interceptor hashes the full id into `s-<hash16>` and sends only that opaque label. The scope is SOFT: it supplies tab reuse and idle cleanup, but an empty session group can fall back to the active managed tab. Concurrent lanes often share one host session id, so each lane needs its own `--group lane-<n>` or `INTERCEPTOR_SESSION_ID`. An explicit `--group <label>` or non-empty `INTERCEPTOR_GROUP` provides HARD isolation by default: resolution stays in the named group and cross-group targets are rejected unless `--any-tab` is explicitly authorized. `--shared-group` or empty `INTERCEPTOR_GROUP=` suppresses session scope but still uses the shared default Interceptor group. Labels match `[A-Za-z0-9_-]{1,32}`. Pick a color with `--group-color <grey|blue|red|yellow|green|pink|purple|cyan|orange>` on first open. Close your group when the job is done, unless asked to leave it open. For partial, uncertain or multi-profile cleanup, check `group list` in each affected profile. The extension auto-closes groups after 10 minutes without tab activity by default; metadata polls do not keep them alive. The popup's *Delete the whole group when idle* toggle (off by default) upgrades that sweep to a full delete: every tab in the idle group goes, unsaved-form tabs and a window's last tab included, and it only waits while the user is looking at one of the group's tabs or one is playing sound. The user may have it on, so do not assume a group you left behind is still there.

## Cookies / Storage / History / Bookmarks

```bash
interceptor cookies example.com
interceptor cookies set '{"url":"https://example.com","name":"sid","value":"..."}'
interceptor cookies delete https://example.com sid

interceptor storage <key>
interceptor storage set <key> <value>
interceptor storage delete <key>
interceptor storage <key> --session                # sessionStorage instead

interceptor history "search term"
interceptor bookmarks "query"
interceptor bookmarks tree
```

## Headers

Request-header rules. Without `--domain` a rule reaches every site in the browser profile and stays after a restart until `headers clear`, so set one only when asked; each such `add` or `remove` replaces the one before it. With `--domain`, a rule replaces only the rule for the same host and header, and rules for other hosts stay (up to 50).

```bash
interceptor headers add x-debug 1 --domain api.example.com   # That host and its subdomains only
interceptor headers add x-debug 1                            # Every site; prints a warning
interceptor headers remove x-debug [--domain <host>]         # Strip the header from requests
interceptor headers clear
```

## Verify + Run

```bash
interceptor verify --text "Order placed" --url "/done"      # Page checks: passed / failed / unverifiable each
interceptor verify --file ~/Downloads/report.csv --contains "Total" --modified-within 300
interceptor verify --app TextEdit --ax-text "Draft saved"    # Native app check (macOS) <!-- os:darwin -->
# exit 0 all passed, 1 a check failed, 2 none failed but some could not be checked

interceptor run - <<'EOF'
open https://example.com/login
act e3 "me@example.com"
act e5 --submit
expect --url "/dashboard"
EOF
# one command per line, no interceptor prefix; stops at the first failure (--keep-going to continue, --full for whole outputs)
```

## Macros

```bash
interceptor macro record start --tab front --any-tab [--mic] [--network] [--keep steps|pictures|video]   # Only when the person asks for it: it is their tab
interceptor macro record stop                        # The steps it wrote, each with its command, and the recording's id
interceptor macro record pause|resume|discard|status
interceptor macro save <name> [<recording id>]       # Keep it; without an id, your own last recording. Takes the flags of `macro set`
interceptor macro save <name> <sid> [--force]        # Save a stopped recorded session as a named macro (keeps plans with lines a replay cannot honour, warning per line; `macro run` refuses them until edited)
interceptor macro list                               # name, start site, step count, saved date
interceptor macro show <name>                        # Print the saved plan
interceptor macro set <name> [--input <n>] [--ask <n>|--no-ask <n>] [--drop <n>] [--done-when "<text>"] [--goal "<text>"] [--title "<text>"] [--keep <level>] [--network|--no-network] [--browser <context>|--no-browser]   # <n>: step number, waits and the opening page not counted
interceptor macro run <name> [--url <url> | --here] [--keep-going]   # Replay; --url swaps the opening `tab new`, --here drops it
interceptor macro run <name> --set <input>=<value> --yes   # --yes takes the saved value of the rest; it never passes a step that asks first
interceptor macro run <name> --from <n>              # Go on at step n in the tab a failed run left; refused when another one is on, unless --tab <id> names it
interceptor macro run <name> --context <id>          # Without it: the browser it was recorded in, and no other when that is not connected (one that has no name: a person is asked once)
interceptor macro run <name> --network               # Its record also lists the requests each step caused: method, masked address, status
# exit codes: 0 done, 2 stopped, 3 needs a person or a --set, 4 finished but its finish text is not there, else the failed step's own
interceptor macro pause|resume|stop [<runId>]        # Between steps; the step in flight finishes, a second stop ends it too
interceptor macro status [<runId>]                   # Runs: id, macro, step n of total, state
interceptor macro rename <old> <new>
interceptor macro rm <name>
interceptor macro records [<name>]                   # What runs left behind; record show <id> prints one
interceptor macro verify <id|folder|zip>             # Exit 1 names what changed since it was sealed
interceptor macro export <id> [--out <path>]         # One zip that opens anywhere; keep <id> exempts a record from cleanup
# files: ~/.interceptor/macros/<name>.plan (INTERCEPTOR_MACROS_DIR overrides); names a-z 0-9 hyphen, 1-64 chars
```

## Batch + Raw

```bash
interceptor batch '[{"type":"click","ref":"e5"},{"type":"wait","ms":500},{"type":"extract_text"}]'
interceptor batch '<json>' --stop-on-error
interceptor batch '<json>' --timeout 30000

interceptor raw '{"type":"any_action","key":"value"}'
```

`raw` sends any action verbatim — prefer named commands first.

## Contexts (multi-browser isolation)

```bash
interceptor contexts                                # List IDs of all connected browser contexts
interceptor contexts --verbose                      # Also kind, version, store/unpacked, extension ID, transports
interceptor contexts rename <name> --context <id>   # Restore a context name after an extension ID change (the new ID starts empty)
interceptor contexts default <name>                 # Saved default when several contexts are connected and none is named (--clear removes)
interceptor contexts open <id>                      # Reopen the profile of a context that is gone and wait until it connects (no id: the --context one)
export INTERCEPTOR_CONTEXT=<id>                     # Lane default when several profiles are connected (--context overrides)
interceptor --context <id> read                     # Route command to a specific profile
interceptor --context <id> open <url>
interceptor --context <id> act e7 "value"
interceptor --context safari read                   # Safari uses a stable context id <!-- os:darwin -->
```

Chrome/Brave profiles auto-generate stable UUIDs on first run (stored in `chrome.storage.local`); Safari registers the fixed id `safari`. `contexts` lists all currently connected IDs. Without `--context`, commands auto-route only when exactly one context is connected; zero or multiple connected contexts fail fast and require `--context <id>`. <!-- os:darwin -->
Chrome/Brave profiles auto-generate stable UUIDs on first run (stored in `chrome.storage.local`). `contexts` lists all currently connected IDs. Without `--context`, commands auto-route only when exactly one context is connected; zero or multiple connected contexts fail fast and require `--context <id>`. <!-- os:win32,linux -->

Primary use cases: multiple Chrome profiles logged in to different accounts, or Chrome/Brave and Safari connected to the same daemon simultaneously. <!-- os:darwin -->
Primary use cases: multiple Chrome profiles logged in to different accounts, or Chrome and Brave connected to the same daemon simultaneously. <!-- os:win32,linux -->

## Recently closed tabs

```bash
interceptor sessions [max]                          # Recently closed tabs and windows, newest first, with sessionIds
interceptor sessions restore <id>                   # Reopen the page(s) as background tabs in your group; your active tab does not change
interceptor sessions restore <id> --activate        # The browser's own restore: keeps history and form state, brings the tab to the front
```

The default gives up back/forward history and form state, and the entry stays in the list. An id is required: the no-argument form would reopen whatever closed most recently, which may be the user's own window. This is the undo for a tab the idle sweep closed.

## Capabilities + Reload

```bash
interceptor capabilities                            # Available input layers
interceptor reload                                  # Unpacked copy: picks up the installed files; store copy: asks the Chrome Web Store for an update first
interceptor reload --context safari                 # Refused: Safari does not start the extension again; new code comes with the Safari package <!-- os:darwin -->
interceptor diagnose extension                      # Browser profiles that lose Interceptor at every browser start (a leftover old-ID entry on the extension folder), with the fix for each
interceptor diagnose extension --fix [--browser brave]   # Quits and reopens that browser twice to move the entry aside; ask the user first <!-- os:darwin -->
```

## Branding (white-label)

```bash
interceptor brand tab-group --title "Acme"                # Rename the managed tab group at runtime
interceptor brand tab-group --title "Acme" --color blue   # Title + color (grey|blue|red|yellow|green|pink|purple|cyan|orange)
```

Runtime-configurable — no rebuild, no options page. Resolved from `chrome.storage` (precedence `managed` > `local` > built-in default `interceptor`/`cyan`) and applied live to the tab-strip group. Settable here, from the toolbar popup, or via an enterprise managed policy.

## Eval (escape hatch)

```bash
interceptor eval --main "document.title"
interceptor eval --main "window.__APP_STATE__"
interceptor eval "document.title" --frame 4897        # Exactly that frame; a missing frame fails
interceptor --frame 4897 eval "document.title"        # --frame is global: before or after the command
interceptor eval --main --no-reload "app.state"       # Refuse the CSP-recovery reload; get the CSP error instead
```

Use only when no built-in command exposes what you need. Thrown exceptions, rejected promises, and syntax errors are failures (exit 1) in both worlds; top-level `await` works. The default isolated world may need Allow User Scripts enabled for the extension; `--main` is an explicit page-world choice. On a strict-CSP page `--main` may strip the header and reload the tab once; the result says so and a `warning:` line is printed, on success and on failure, for `eval` and for `save`. That reload discards the page's in-memory state (an open conversation, a half-filled form). Pass `--no-reload` on such a page to get the CSP error instead. Task verification never reloads.

## Durable task state

```bash
interceptor monitor task create "Verify the saved draft"          # Returns a taskId; no recording needed
interceptor monitor task checkpoint <taskId> --file <json>        # Revisioned constraints, target, checks, lessons
interceptor monitor task resume <taskId>                          # Compact state + lessons scoped to this context/origin
interceptor monitor task verify <taskId>                          # Run the stored checks now; lifecycle unchanged
interceptor monitor task complete <taskId>                        # Completes only when every fresh check returns true
```

Checkpoint schema, locking, and verification semantics: `workflows/task-state.md`. Over MCP, `verify` and `complete` are exec tier.

## Output mode

Output is plain text by default — that is the format the LLM consumes. Use `--json` only when piping into a script or another tool that needs a machine-parseable contract. Structured JSON costs more tokens and reduces comprehension on prose-trained models.
