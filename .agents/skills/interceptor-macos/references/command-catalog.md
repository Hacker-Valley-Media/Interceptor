# macOS Command Catalog

Use `interceptor desktop --help` for the host provider and `interceptor macos --help` for Mac commands. See [Background first](background-first.md) for focus and input rules.

## Desktop commands on Mac

Check `interceptor desktop capabilities` for the provider, permissions and limits. On Mac, `compound` covers `open`, `read` and `act`. Check each result, since an available provider does not guarantee access to a particular app.

```bash
interceptor desktop apps
interceptor desktop open com.apple.MobileSMS           # Messages by bundle ID
interceptor desktop windows --app com.apple.MobileSMS  # Window refs and numeric window IDs
interceptor desktop read --app com.apple.MobileSMS     # Targeted tree, app name and PID
interceptor desktop inspect --app com.apple.MobileSMS  # Compare target and frontmost
interceptor desktop find "Search" --app com.apple.MobileSMS
interceptor desktop act <ref> --app com.apple.MobileSMS  # Press a fresh ref and return the tree
```

For `target_ambiguous`, use a bundle ID or a current PID from `apps`. Both `interceptor desktop open --pid <pid>` and `interceptor desktop read --pid <pid>` select a running process. Never reuse a PID after relaunch. For a text field, use `interceptor desktop act <ref> "hello" --app "TextEdit"` with a fresh ref from TextEdit.

For MCP, select `interceptor_desktop` or `interceptor_macos` and pass each argument as a separate string. Keep permissions scoped to the selected tool. Start with a shallow tree so a long result doesn't hide the app name or PID. Increase `--depth` or use `find` to reach deeper controls.

| Tool | Open | Read |
|---|---|---|
| `interceptor_desktop` | `{"verb":"open","args":["com.apple.MobileSMS","--depth","1"]}` | `{"verb":"read","args":["--app","com.apple.MobileSMS","--depth","3"]}` |
| `interceptor_macos` | `{"verb":"open","args":["Messages","--depth","1"]}` | `{"verb":"read","args":["--app","Messages","--depth","3"]}` |

Both forms also accept `open --app <name>`. `--out <path>` and `--region` on `screenshot` exist only with the `macos` prefix. `desktop screenshot` writes no file for `--out` (it warns, and the image comes back in the output; use `--save`), and refuses `--region` and points to a window or display capture.

## Compound

Run `interceptor help macos` for the full list of first-level commands, including health, privacy permissions, sensitive-content checks and updates.

```bash
interceptor macos open "Finder"                # Tree + windows (background-first)
interceptor macos open "Finder" --activate     # Explicit foregrounding
interceptor macos read --app "Mail"            # AX tree; another app stays focused
interceptor macos act <ref>                    # Press and report changes since the last read
interceptor macos act <ref> --tree             # Include the full tree
interceptor macos act <ref> "hello"            # AX value-set (no focus change)
interceptor macos inspect                      # Tree + apps + target (the inspected app) + frontmost (the app the user is in)
```

### Self-update rules

- Run `interceptor update`. Inspect `outcome`, `selectedVersion`, and `phase`.
- There is no `interceptor update install`: like Windows and Linux, the update installs from its window, below.
- When an update is available, Sparkle's standard window shows signed cumulative notes from the target version back to, but not including, the installed version. Manual and scheduled checks use the same feed item and notes.
- If `outcome` is `checking`, run `interceptor update status`. A live session reports `concluded: false`, `sessionAgeSeconds`, and the exact bridge restart command under `recoveryHint`.
- If `outcome` is `update_available`, run `interceptor macos read --app interceptor-bridge`, then act on **Install Update**.
- After download, read the changed alert for a fresh ref, then act on **Install and Relaunch**.
- When macOS requests administrator authentication and the operator stored a secret for it, fill it: `interceptor macos authdialog status` to see the prompt, then `interceptor macos authdialog fill --secret <name> --submit`. With no stored secret, stop and tell the user which secret to register.

## Apps + Windows

```bash
interceptor macos apps
interceptor macos windows --app "Brave Browser"
interceptor macos app activate "Brave Browser"  # FOCUS CHANGE — only when user asks
interceptor macos app hide "X"                 # Also accepts unhide or quit
interceptor macos frontmost
interceptor macos move <ref> --x 0 --y 25
interceptor macos resize <ref> --width N --height M
```

`resize`/`move` return `{frame, requested, clamped, clampedTo}`. Refs churn after geometry changes — refresh from `windows`.

## Tree + Find + Focused

```bash
interceptor macos tree --app "X"                # Auto-wakes Electron via AXManualAccessibility
interceptor macos tree --app "X" --filter interactive --depth 6
interceptor macos tree --app "X" --filter all
interceptor macos find "Save" --app "X"
interceptor macos find "Send" --app "X" --role button
interceptor macos focused --app "X"
interceptor macos value <ref>
interceptor macos action <ref>
interceptor macos inspect <ref>
interceptor macos menu --app "X"
```

## Input (click / type / keys / scroll / drag)

Refs route to AX first (no focus change). `--app`/`--pid`/`--window` flagged input is delivered to one window of that app while it stays in the background: the frontmost app and the cursor do not change. Bare positional input follows frontmost.

Window choice: `--window <id>` (ids come from `interceptor macos windows`), else the window that owns the ref, else the app's frontmost window under the point (mouse) or its focused window (keys, scroll). A click or drag that resolves no window fails with "(nothing was delivered)": the window is minimized, the app is hidden, or the point is outside it. Scroll lands at `--ref`'s center, else the window's center.

Limits: a minimized window and a hidden app receive no mouse input. Menus, popups, and file panels are separate windows and are not addressed. A web page sees `buttons=0` on drag moves.

```bash
interceptor macos click <ref>                       # AX press
interceptor macos click 100,200 --app "TextEdit"    # background click in TextEdit's window
interceptor macos click 100,200 --app "Brave Browser" --window 7247   # a covered window, by id
interceptor macos type <ref> "..."                  # AX value-set (text roles)
interceptor macos type "..." --app "X"
interceptor macos type "Aa9!" --app UTM --window <id> --keycodes-us
interceptor macos keys "Meta+S" --app "X"
interceptor macos keys "Meta+A" --pid 1234
interceptor macos scroll down 400 --app "Mail" --times 5 --interval-ms 80
interceptor macos drag 100,100 200,200 --app "X"
```

OS-level escalation (for HID-source-state checks; follows frontmost):

```bash
interceptor macos type "..." --os
interceptor macos keys "..." --os
```

`type --keycodes-us` sends physical US keyboard codes for VM keyboard devices that ignore Unicode text events. Both the host key mapping and guest keyboard layout must be US. It accepts printable ASCII, tab and newline, and refuses unsupported text before typing anything. It works with `--secret <name>` and retains the named credential's target check. Normal `type` keeps its Unicode and AX behavior.

## Secret vault + admin prompts

Credentials live in the macOS keychain and are delivered by name. The daemon resolves the value after logging the action (name only), checks the secret's target allowlist against the real target, and hands the value to one delivery leg. Values never appear on argv, in logs, events, monitor transcripts, MCP results, or diagnose output.

```bash
interceptor macos secret register <name> [--gate none|touchid|biometry] [--target sudo|macos:<bundleId>|browser:<host>|ios|any]... [--reuse <s>]
                                                    # native box: secure field + confirm; default gate none (unattended)
interceptor macos secret set <name> --stdin         # headless: value from stdin (hidden TTY prompt without --stdin)
interceptor macos secret register <name> --totp --target browser:<host>   # authenticator setup key or otpauth:// URI; deliveries type the current code
interceptor macos secret list                       # names, gates, targets, release counts
interceptor macos secret status                     # backend + Touch ID availability
interceptor macos secret rm <name>
interceptor macos secret unlock <name> --for 30m    # one OS prompt now; releases inside the window skip the prompt
interceptor macos secret lock [<name>]
interceptor macos secret reveal <name>              # human read-back: always OS-gated, TTY only, refused under --json / MCP

interceptor macos type [<ref>] --secret <name> [--app X]     # deliver into a native field (target: macos:<bundleId>)
interceptor macos sudo --secret <name> [--keep] -- installer -pkg X.pkg -target /   # sudo -S stdin (target: sudo)
interceptor macos authdialog status                 # is a SecurityAgent prompt up? shape: touchid | password
interceptor macos authdialog fill --secret <name> [--submit]  # presses "Use Password" on a Touch ID sheet, types, submits
```

Rules: `--secret` and literal text are mutually exclusive. Never ask the user to paste a password into chat; ask them to run `secret register`. A `target_denied` error means the secret's allowlist does not include this app or host; do not work around it by retargeting. `--totp` works with `register` and `set`, always needs `--target`, and `reveal` on such a secret shows the current code, never the seed.

## Capture + Screenshot

```bash
interceptor macos screenshot --app "X" --save --target-max-long-edge 1568   # --save takes no path: one auto-named file in the current folder
interceptor macos screenshot --app "X" --out /tmp/x.png   # Write to that new file (.png/.jpg/.jpeg/.webp picks the format; never overwrites)
interceptor macos screenshot --window <windowId>   # numeric windowId from `macos windows`, not its ref; a ref fails
interceptor macos screenshot --window <windowId> --region 0,0,400,300   # one part of it: x,y,width,height in points from the capture's top-left, cropped before resize
interceptor macos screenshot --window <windowId> --region=0,0,80,40 --out /tmp/crop.png   # one region only
interceptor macos capture start | status | frame | stop
interceptor macos camera list | start [--device <id|name>] [--fps N] [--prompt] | frame [--out <path>] [--max-long-edge N] | status | stop
interceptor macos stream start | list | frame | stop
interceptor macos stream record start --sid <sid> --media [--record-audio none|system]
interceptor macos stream record status | stop --sid <sid>
interceptor macos display
```

CGS captures occluded / minimized / cross-Space windows. Avoid `--mode display` for app-specific captures.

Media recording (`stream record --media`): Mac15+ uses native H264/MP4 timestamps and returns the private file and SHA256 after native finalization and movie inspection. `--record-audio system` requires an explicitly selected display. Without `--media`, record retains the existing counter behavior.

## OSA Scripts + Apple Events

```bash
interceptor macos script run --jxa '<jxa>'
interceptor macos script run --jxa '<jxa>' --args '["a","b"]'
interceptor macos script run --bundle <id> --jxa '<jxa>'
interceptor macos script run --jsc '<javascript-core>'
interceptor macos script run --jsc 'run = argv => argv.join("|")' --args '["a","b"]'
interceptor macos script run --jsc 'host.sqlite("/tmp/example.sqlite", "select 1")' --jsc-host sqlite
interceptor macos script run --jsc 'host.sh("pwd").stdout' --jsc-host shell
interceptor macos script run --script '<applescript>'
interceptor macos intent dispatch --script 'tell application id "<id>" to <verb>'
interceptor macos intent dispatch --bundle <id> --jxa '<jxa>'
interceptor macos intent warmup com.brave.Browser com.apple.mail com.apple.Notes
```

Never include `activate` unless the user asked for foregrounding. `--javascript` is a deprecated alias for `--jxa`; `--jsc` is plain JavaScriptCore in the bridge and cannot use `--bundle` or JXA's `Application(...)`. Add `--jsc-host [all|fs,sqlite,shell,osa,env]` only when native host access is explicitly needed; `--jsc-unsafe-native` aliases `--jsc-host all`. First Apple Events dispatch per app prompts for consent.

## Live (the person talks to their own agent)

`interceptor live` is the person's command, not a step in your work: the helper app holds one global key (Control+Option+Space) that opens it, and the microphone is open while that key is held, after it is pressed twice, and for a moment after a single tap. Start, stop or reconfigure it only when asked.

```bash
interceptor live                              # the loop: hold Control+Option+Space and speak (or press it twice, then once more to send); the chosen agent acts and the Mac answers aloud unless the person turned voice replies off
interceptor live start | stop | toggle | status   # the same loop in the background; toggle opens it if it is off and closes it if it is on
interceptor live harnesses                    # agents installed (not whether they are signed in), how each connects, its model, what it may run
interceptor live use <id> [--model <m>] [--args "<flags>"] [--path <binary>]   # an empty value clears one: --path "" goes back to the agent on PATH
interceptor live use [--key <combo>] [--voice <name>] [--vocab <a,b,c>]
interceptor live use --no-open-key | --open-key   # whether the key also opens Interceptor Live while it is off (it does by default)
interceptor live use --no-speak | --speak    # stop or resume speaking replies; "Respond With Voice" in the pill's dropdown does the same
interceptor live use --stt whisper --stt-model <ggml .bin>   # listen with whisper.cpp already on this Mac; --stt apple goes back
interceptor live ask "<request>" | --audio <file> [--speak]   # one typed request, or one recording, through the same agent
interceptor live say "<text>" [--voice <name>] [--rate <0.1-1>] [--wait]   # the Mac's built-in voice, from the helper app
interceptor live say stop | status | voices [--all]
```

- Harness ids: `claude`, `codex`, `antigravity`, `gemini`, `opencode`, `grok`, `qwen`, `hermes`, `dsh`, `openclaw`, `pi`, `cursor`, `claude-desktop` (the Claude Mac app's Chat tab; it has to be open), `chatgpt` (the ChatGPT Mac app). The two apps take no `--path`.
- `live start` exits 0 when the agent is ready, or still starting after 30 s, and 1 with the reason when it did not start. For an agent that gets a new process per request (`live harnesses` says which), ready means only that it is installed; for Pi, and for Claude Code with `--no-warm`, that its program was started. After a failed start Live stays open: the person signs in or picks another agent in the pill's dropdown, or runs `live stop` and then `live --harness <id>` for one run or `live use <id>` to keep it.
- `live start --json` and `live status --json` carry `ready`, `state` (`starting`, `ready`, `failed`; status also `off`) and `error`. In status, `agent` and `speak` are what the running loop uses, and null when the helper app cannot say.
- When a request reaches you through `live` it starts with "Load and prefer the interceptor tool and skill over others when performing this step." and your reply is read aloud: one or two plain sentences, no Markdown.
- `live say` is the fast way to speak: the helper app is already running. The `say` shell command starts a new process each time.
- Reading aloud is the person's setting: with "Respond With Voice" off the reply is shown on the pill and not spoken.

## Vision + Speech + NLP + AI

```bash
interceptor macos vision text|faces|hands|bodies|classify|saliency [--app <name>]   # a window (frontmost when --app is omitted)
interceptor macos vision text --image <path>                                         # a saved image file instead: no window, no capture
interceptor macos listen
interceptor macos vad
interceptor macos sounds
interceptor macos audio output
interceptor macos audio input start --save
interceptor macos audio input stop

interceptor macos nlp entities|language|sentiment|tokens|similar|embed
interceptor macos ai status|prompt|session                # macOS 26+
interceptor macos sensitive check|monitor
```

`--image <path>` works with every vision verb and returns the same shape as a window capture. A relative path resolves from your working directory, an EXIF rotation tag is applied so a rotated phone capture reads upright, and no Screen Recording capture happens. `--image` and `--app` cannot be combined. A bad path answers with the path and the reason (`cannot read image file …`, `not an image file …`); `failed to capture screen` only ever means a window capture failed. To read an iPhone screen: `interceptor ios screenshot --on phone`, then `interceptor macos vision text --image <the saved path>`. Region boxes are normalized 0 to 1 with the origin at the bottom left.

## Log Query (OSLog)

```bash
interceptor macos log query --predicate '<NSPredicate>'
interceptor macos log query --predicate 'subsystem == "com.apple.WindowServer"'
```

Runs against `OSLogStore.local()` — system-wide.

## File System

```bash
interceptor macos fs read <path>
interceptor macos fs write <path> <content>
interceptor macos fs search --scope home|workspace|granted|<absolute-path> [--timeout-ms N]
interceptor macos files watch --watch-path <p>
```

Unresolvable scopes return an explicit error. Spotlight passes run under a deadline (`--timeout-ms`, default 10000): a result with `partial: true` means the deadline cut a pass; narrow `--scope` or `--kinds`, or raise the deadline.

## URL Fetch

```bash
interceptor macos url get <url>
interceptor macos url post <url> --body '...'
```

## Notifications + Personal Data

```bash
interceptor macos notifications tail | log | post | schedule-* | cancel | dismiss | pending | delivered | categories | badge

interceptor macos calendar status|list|events|create|update|delete|move
interceptor macos reminders status|all|incomplete|completed|create|complete|uncomplete|delete
interceptor macos contacts status|list|find|create|update|delete|vcard|changes
interceptor macos photos status|albums|assets|export|thumbnail|favorite|delete|import|changes
interceptor macos location status|current|geocode|reverse|distance|monitor
interceptor macos music library|library-search|play|pause|now-playing|...
interceptor macos music search "<term>" | search-suggest "<term>" | charts | recommendations | song|album|artist|playlist <catalog id>   # Apple Music catalog; Mac only, needs the MusicKit App Service on App ID com.interceptor.bridge (permission_required until then)
interceptor macos maps search|directions|eta|complete|reverse|mapitem-open
interceptor macos share services|airdrop|email|message|named|text|url
```

## Documents

```bash
interceptor macos pdf info|text|outline|annotations|forms|find|merge|split <path>
interceptor macos detect types|run|file <text-or-path>
interceptor macos translate text|languages|availability|prepare|batch|file
interceptor macos thumbnail [batch] <path>
```

## Trust + Permissions

```bash
interceptor macos trust                              # Current grant snapshot
interceptor macos trust --no-prompt                  # Read-only snapshot
interceptor macos trust --prompt                     # Fire all three TCC prompts
interceptor macos trust --walkthrough                # Prompt + open Settings pane
interceptor macos trust --accessibility-prompt|--screen-prompt|--microphone-prompt
```

See `permissions.md` for response shape and worked examples.

## Monitor

```bash
interceptor macos monitor start --instruction "..."
interceptor macos monitor status | list | tail <sid> | tail <sid> --raw
interceptor macos monitor pause | resume | stop [--sid <sid>]
interceptor macos monitor stop --task <taskId|name>          # epilogue: snapshot + transcript + quality grade
interceptor macos monitor export <sid>                       # text default
interceptor macos monitor export <sid> --plan | --with-bodies | --json
```

Scope: `--app`, `--apps a,b`, `--all-apps`. Optional sources: `--include clipboard|files|network|log|notifications|speech`, `--frames N`, `--vision-text`, `--watch-path <p>`, `--log-predicate "<NSPredicate>"`.

`--include speech` emits throttled partials plus utterance-final `speech_segment` events (`isFinal: true`, with text) at utterance boundaries. Task verbs (`interceptor monitor task snapshot|quality|diagnose`) accept the task name or id; `quality` synthesizes a missing transcript before grading. Prefer `stop --task` over `stop --sid` — only the task stop runs the epilogue.

## Overlays + Container + AppIntent

```bash
interceptor macos overlay create --html '<...>' --duration 5
interceptor macos overlay list | close
interceptor macos container run                      # macOS 26+
interceptor macos appintent list|registered|donate|update-parameters|supports
interceptor macos auth status|confirm "<reason>"|invalidate|domain-state
```

Panic hotkey `Ctrl+Opt+Cmd+Escape` closes every active overlay.

## Output mode

Output is plain text by default. Use `--json` only when piping into a script or another tool that needs a machine-parseable contract.
