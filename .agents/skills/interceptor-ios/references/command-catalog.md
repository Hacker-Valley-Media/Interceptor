# Interceptor iOS — command catalog

Every command is `interceptor ios <sub> [args] [--on <name>] [--json]`. A phone is
addressed by alias (`--on phone`), by udid (`ios:<udid>`), or omitted when only one
phone is set up. Phones auto-connect on the first drive verb.

## Setup (one-time)

| Command | What it does |
|---|---|
| `interceptor ios setup [<device>] [--team <id>]` | Xcode builds and launches the runner. A phone uses the Apple ID signed into Xcode. A simulator UDID uses a separate build and needs no signing team. |
| `interceptor ios login` | Unsupported compatibility command. Fails before password input and points to `ios setup`. |
| `interceptor ios logout` | Remove legacy stored Apple-ID data. |
| `interceptor ios refresh [<device>]` | Re-sign the installed runner now (also automatic before certificate expiry). |
| `interceptor ios install [<device>]` | Reinstall a runner already signed by `ios setup`. Refuses the unsigned release input. |
| `interceptor ios devices` | Phones with the agent installed, plus aliases, transport (USB/network), and iOS version. |
| `interceptor ios discover` | Full device discovery with toolchain + readiness notes. |
| `interceptor ios status` | Per-phone connection state: `connected` while the resident runner is dialed in, with its registration time; `disconnected` when it is not (the next drive verb auto-connects). |
| `interceptor ios name <device> <alias>` | Alias a phone so you can use `--on <alias>` (e.g. `--on phone`). |

## Drive verbs

| Command | What it does |
|---|---|
| `interceptor ios read [--json]` | On-screen elements as plain text, about 6,000 characters, then omissions and count. Use `--json` for the visible tree and count as JSON. |
| `interceptor ios tree [--filter interactive\|all\|full\|visible] [--all] [--json]` | Page tree and count as JSON for scripts. The default `--filter all` stops at 40,000 characters. `--all` includes wrappers. `--filter visible` matches `ios read --json`. |
| `interceptor ios find --label "Send" [--role button]` | Search the whole tree, including rows outside the print limit. Returns refs and frames. |
| `interceptor ios inspect <ref>` | Element details (type, label, enabled, frame). |
| `interceptor ios click <ref> \| --x N --y N` | Accepts `e12` or `[e12]`. A native tap can scroll to a unique target and check it again. Explicit points, WDA and refs without native element support use coordinate taps. |
| `interceptor ios type <ref> "text"` | Tap the field and send keys in two steps. Focus can change between them. Missing, ambiguous, disabled, or non-hittable native targets refuse. A helper set up before 2.1.32 cannot check which app receives the text, so typing by ref (with `--secret` too) is refused before the tap: run `interceptor ios setup` once. Text that starts with `--` goes after `--`: `ios type e5 -- --help`. |
| `interceptor ios keys "text"` / `ios keys Enter\|Return\|Tab` | Type into whatever is already focused (append); `Enter`, `Return`, or `Tab` as the whole argument presses that key (a real newline character does the same; the two characters `\n` are typed literally). Text that starts with `--` goes after `--`: `ios keys -- --help`. |
| `interceptor ios type <ref> --secret <name>` / `ios keys --secret <name>` | The daemon resolves the vault secret by name. A native ref binds typing to its app and to the element it named when the command started: if another tree read gives the ref to a different element during the approval, nothing is typed, so read again and retry. An explicit `--bundle` also prevents fallback. Only unbound typing, such as `ios keys` without `--bundle`, can retry in SpringBoard if the app refuses input. Register once with `interceptor macos secret register ios-passcode --target ios`. |
| `interceptor ios unlock --secret <name>` / `ios unlock --probe` | Lock screen: wake, swipe up, type the passcode into SpringBoard's passcode field, wait for unlock. Needs the runner resident (it cannot start on a locked phone). `--probe` reports lock state + whether the passcode field appeared, without typing. |
| `interceptor ios scroll [up\|down\|left\|right]` or `interceptor ios scroll [<ref> \| --x N --y N] [--dir up\|down\|left\|right]` | Swipe 250 points from the ref's center, from a screen point, or (bare) from the screen center. `--dir` defaults to `down`. A ref that no longer resolves, or `--x` without `--y`, is an error: no gesture is sent. |
| `interceptor ios drag <from> <to> [--duration s]` | Drag between two ends; each is a ref (frame center) or a screen point written `x,y` (`120,330`), and the two kinds can be mixed. `--duration` is the press time in seconds before the move (default 0.6, fractions allowed, at most 55: the gesture deadline is 60 s). |
| `interceptor ios drag 200,400 200,400 --duration 2` | Long press: the same point twice. Use it for context menus and press-and-hold controls. It returns once the press has played, whether or not the surface settles (the Home Screen's icon menu, a browser's animating new-tab page). Run `interceptor ios refresh` after upgrading to 1.0.19 so the phone gets the expanded idle-wait patch; `ios fgdebug` lists the patched methods. |
| `interceptor ios press home\|lock\|volume-up\|volume-down\|action\|camera` | Device button; Home uses a calibrated edge gesture on physical iPadOS 26. Let orientation changes settle before input. Action/Camera check device support first. `lock` locks the phone (avoid mid-flow, it blocks launches). |
| `interceptor ios screenshot [--out <path>]` | Save a resized screenshot at the given path or in the current directory. |
| `interceptor ios stream start\|stop\|status [--fps N] [--scale S] [--quality Q] [--out <path>]` | Continuous frames without a cable: the runner captures, downscales (default half size), JPEG-encodes (default quality 0.3), and pushes each frame over its own Wi-Fi socket at up to `--fps` (default 10, max 30). The daemon keeps the newest frame and, with `--out`, rewrites that file atomically for every frame, so a perception loop reads one path whenever it wants a look. `status` reports frames received, `ageMs` of the newest, `receivedFps`, frame `width`/`height` in pixels, and the runner's `lastCaptureMs`/`lastEncodeMs`. Runs alongside `click`, `gesture`, and `tree`. Not the Instruments `ios screen` poll. |
| `interceptor ios frame [--out <path>]` | Save the newest streamed frame (default `interceptor-ios-frame-<seq>.jpg` in the working directory) and print its seq, age, and size. No device round trip; an error when no stream has delivered a frame. |
| `interceptor ios gesture <finger> [<finger>...] [--hold ms]` | Multi-touch in one record, up to 10 fingers. Each positional is one finger written `x,y[@ms][>x,y@ms...]`: the first sample presses, later samples move, the last lifts. A lone `x,y` presses at 0 and lifts at `--hold` (default 100 ms). Points are in the app's own coordinate space, the same as `click`, `drag`, and the frames in `tree`; for a landscape app (a wider-than-tall app frame) the runner maps them to the screen and reports `orientation` (1 portrait; 3 the landscape with the camera cutout on the left, 4 on the right) and `orientationSource` (`app` when the app named the landscape side, `frame` otherwise). A phone lying on its side turns rotating apps such as Safari landscape too, so read `tree` or `find` frames for the current layout before choosing points. Returns when the record has played (`elapsedMs`, about 250 ms over the record length). The runner plays the timeline as written and applies no tap or long-press threshold; the app decides what a hold means (UIKit long-press recognizers want about 500 ms, so a short `--hold` reads as a tap). The last offset is at most 55,000 ms. Uses XCTest's private event record; on an SDK without it the error names the missing symbol. |
| `interceptor ios apps [--json]` | List apps built on this Mac as JSON. Add `--json` for compact output. Neither list starts the helper. |
| `interceptor ios apps --all [--json]` | Find a bundle ID among all installed apps, including Apple and App Store apps. Each line gives the name, a tab and the bundle ID. Add `--json` for full records. |
| `interceptor ios app activate\|launch\|terminate <bundleId>` | Use `app activate` to open an app, `app launch` for a fresh start, and `app terminate` to close it. |

### Apps with no element tree (games, canvases)

Coordinates are screen points, the same space as the frames in `ios tree` (the root element's frame is the screen size). When the tree is empty or useless, read the screen with the Mac's Vision framework and act by coordinate:

```bash
interceptor ios screenshot --on phone                               # prints the saved path
interceptor macos vision text --image <that path>                   # regions: text plus a normalized box
interceptor ios click --x 196 --y 412 --on phone                    # tap
interceptor ios drag 196,412 196,412 --duration 2 --on phone        # long press
interceptor ios scroll down --x 196 --y 600 --on phone        # swipe from a point
```

A driving game wants a pedal held while an arrow is tapped, and a fresh look every few hundred milliseconds. Stream frames to one file and read that file; hold and tap in one gesture:

```bash
interceptor ios stream start --fps 5 --out /tmp/phone.jpg --on phone    # best effort: the runner sends what it captures; the file is rewritten atomically
interceptor macos vision text --image /tmp/phone.jpg                      # read the HUD from the newest frame
interceptor ios gesture "380,700@0>380,700@600" "120,650@100>120,650@300" --on phone   # gas held 600 ms, steer tapped 100 to 300 ms
interceptor ios stream status --on phone                                  # frames, ageMs, receivedFps, capture and encode ms
interceptor ios stream stop --on phone
```

Frame pixels map to screen points by the frame size over the screen size (`ios inspect e1` gives the screen frame in points): `x_pt = x_px * W_pt / width`. Frames follow the app's orientation (a landscape game gives a 1434x660 frame for a 956x440 point space), and capture is slower while a game renders (about 500 ms per frame against 100 ms on a static app), so ask for 3 to 5 fps in a game and 10 on ordinary apps.

Vision boxes are normalized 0 to 1 with the origin at the bottom left, so for a screen `W` by `H` points the center of a region is `x = (box.x + box.width / 2) * W` and `y = (1 - box.y - box.height / 2) * H`.

## Runner-free lanes (Instruments / DTX / telemetry)

These reach the device over the RemoteXPC tunnel **without** the XCUITest runner, so
they work even when the runner is idle or asleep. Routed before the runner fallback.

| Command | What it does |
|---|---|
| `interceptor ios proc` | Live process list (Instruments deviceinfo). |
| `interceptor ios top [--follow]` | Per-process CPU/mem + per-core load (sysmontap). First real sample lands ~1.2 s in. |
| `interceptor ios gpu [--follow]` | FPS / GPU sampling (graphics.opengl). |
| `interceptor ios spawn <bundle> [--env K=V ...] [--arg X ...]` | Launch an app with env/args (processcontrol) → returns pid. |
| `interceptor ios kill <pid>` | Kill a process by pid. |
| `interceptor ios location set <lat> <lon>` / `location clear` | Simulate / clear the device GPS fix. |
| `interceptor ios shot [<out.png>]` | One-shot screenshot via Instruments (runner-free; falls back to the runner). |
| `interceptor ios backup` | mobilebackup2 handshake + protocol info. |
| `interceptor ios screen [--out <dir>] [--seconds N] [--fps F]` | Live screen frames (via the runner). |
| `interceptor ios axtree` | Runner-free accessibility probe (axAuditDaemon). |

## On-device JS brain

| Command | What it does |
|---|---|
| `interceptor ios eval "<js>" \| --file <f.js>` | Run JavaScript inside the helper. Use `Interceptor.tree()`, `tap(x,y)`, `type(text)`, `sleep(ms)`, `log(msg)` and `foreground()` on the same global. The helper has no web page DOM. Uncaught exceptions exit 1. |

## Other lanes

- `interceptor ios web <targets\|attach\|read\|text\|find\|eval\|call\|console\|network\|...>` — inspect/drive Safari & WKWebView content (WebInspector). `interceptor ios web --help`.
- `interceptor ios <logs\|diag\|fs\|crash\|profiles\|notify\|springboard>` — runner-free classic-Lockdown device services (diagnostics, syslog, AFC files, crash reports, profiles, Darwin notifications, SpringBoard). `interceptor ios <sub> --help`.

## Addressing

- `--on <alias>` — the friendly name set with `interceptor ios name`.
- `--context ios:<udid>` — explicit context id; also how `interceptor contexts` lists the phone.
- Omit both when exactly one phone is set up.

## Notes

- **Refs are short-lived element references.** Each `read`, `tree` or `find` rebuilds
  the registry and can reuse ref names. Discard previous refs after each read.
  Current runner `click` and `type` resolve a unique current native element;
  `drag` and `scroll` use the ref's snapshot frame center as a coordinate origin.
  Coordinate fallback applies if the ref lacks a native target, the helper lacks the element operation or the connection uses WDA.
  Re-read after navigation or a layout change. Native matching can select a
  replacement with the same type, identifier, and label; refs are not persistent handles.
- **Unlocked + foreground.** A locked phone refuses app launches. Keep Auto-Lock off so
  the runner stays resident; while connected, `ios unlock --secret <name>` attempts
  passcode entry and requires an observed unlocked state for success. Disconnected unlock
  and `--probe` fail immediately. Unlock once and run `ios tree` to connect first.
- **Passcodes come from the vault.** Nothing can fake Face ID or Apple Pay. A passcode sheet
  is typed with `ios type <ref> --secret <name>` / `ios keys --secret <name>`; never put a
  passcode in a literal `type` call. Register it once with
  `interceptor macos secret register <name> --target ios`.
- **After a device reboot.** The phone drops off usbmux (its Wi‑Fi route is cleared even though `xcrun devicectl list devices` still lists it) → a brief USB cable touch reseeds it. The first runner launch also pops an on-device *"Enter iPhone Passcode for XCTest — Enable UI Automation"* dialog. Runner-free lanes (`proc`/`shot`) keep working through all of this.
- **The XCTest authorization sheet cannot be entered from the Mac. Stop and ask.** It blocks the runner itself, so `ios unlock` / `keys --secret` cannot reach it; AccessibilityAudit and Accessibility Inspector read it but every action on it reports unsupported (field stays `0 of 6`); Switch Control cannot target a digit; iPhone Mirroring does not forward keystrokes to it; re-signed copies of Apple's tools lose the private entitlements. Report the sheet and ask for a tap on the phone (or a paired hardware keyboard), then restart the daemon (drops the stale testmanagerd session) and retry.
- **Unsigned or stale staged runner.** A drive verb now fails in under a second with the signing reason and `run: interceptor ios setup <udid>` instead of a two-minute "did not register" timeout; an early `xcodebuild` exit is reported with its exit code and reason. Run `interceptor ios setup` for signing failures. If Xcode cannot find the device, connect it by USB or put it on the Mac's network and pair it, then retry. A runner that gives up on the Mac fails the launch in about 15 s with its own reason, `InterceptorRunner could not reach ws://… in 6 tries: <error>`; a runner built before 2.1.6 cannot say why, and the error says to run `interceptor ios refresh`. A runner that `ios setup` built is kept across package upgrades (the bundled unsigned build no longer replaces it); run `interceptor ios refresh` to rebuild on a newer bundled runner.
- **Timeout or dropped socket.** Check `ios status`. While `connecting`, allow 10 s for a Mac-started helper or 30 s for a phone-started one to reconnect. Verify the screen before repeating any input.
- **Runner never registers (`did not register within 120s`).** The error names the address the runner was handed and the rung that chose it (`ios status` → `dialBack` / `dialBackVia`). Before launching, the daemon checks that this Mac answers on a LAN or VPN dial-back address and refuses with `this Mac does not answer on ws://…` when it does not; `dialBackReachable` reports whether this Mac's own listener answered. The phone's route is a separate check. The usual cause is an address that no longer belongs to this Mac, or a runner listener that could not bind (an `ios runner listener` line in the daemon log). A local-network address (rungs `interface`, `subnet`, `default-route`, `first`) is silently denied while the runner's Local Network privilege is still undetermined: XCTest backgrounds the runner before it dials, and iOS denies a backgrounded app's local-network connection without showing the alert (TN3179). Once Settings › Privacy & Security › Local Network shows InterceptorRunner-Runner switched on, LAN dial-back registers in about 10 s. Fixes: grant that switch, or put the phone and Mac on the same VPN (Tailscale), which the daemon prefers automatically (`dialBackVia: vpn`). `INTERCEPTOR_WS_URL` overrides the ladder.
- **Away from home (cellular or another Wi-Fi).** The Mac cannot launch the runner: launching needs the phone on its network or USB, and on cellular the phone refuses lockdown (62078) and RemotePairing (49152) over the VPN. Open InterceptorRunner on the phone instead (tap its icon). Every launch from the Mac saves the device secret and the Mac's Tailscale URL in the runner, so the phone-started runner dials back, registers with a proof of that secret (`ios status` → `launchedBy: device`), and runner verbs work as usual. Requirements: a runner built by `ios setup` / `ios refresh` on 2.1.5 or later; `ios status` → `deviceStartReady: true` (a launch from this Mac saved the connection on a runner that keeps it); Tailscale on the phone and the Mac (no forward: the daemon answers the runner on its Tailscale and LAN addresses through a runner-only listener); `ios status` → `remoteReachable: true` (false means this Mac does not answer on that address; if an older setup added `tailscale serve --tcp=<port>` for this, remove it with `tailscale serve --tcp=<port> off`, because it forwards the whole daemon port); one verb at home after `ios setup`/`ios refresh`; no phone reboot since then, because a reboot unmounts the developer disk image and only the Mac (or Xcode) mounts it again. It re-dials on its own (1 s back-off up to 30 s) and stops on `ios disable`. If it closes at once without registering, XCTest could not start it (error 10300, "Failed to background test runner within 30.0s"), which a system alert covering the screen causes: dismiss the alert, then open InterceptorRunner again. Runner-free lanes (`proc`, `shot`, `logs`, `web`) still need the phone on the Mac's network.
- Add `--json` to any command for machine-readable output.

## Native automation

Run `interceptor ios capabilities --on phone` after refreshing the runner. Native controls support iOS 26; VoiceOver requires iOS 27. Missing private APIs return an error. Capability fields ending in `Selector` or `Selectors` describe symbol presence, not a successful operation or hardware performance.

```bash
interceptor ios element e12 tap --on phone
interceptor ios element e12 double-tap --on phone
interceptor ios element e12 two-finger-tap --on phone
interceptor ios element e12 reveal --on phone
interceptor ios element e12 swipe up --velocity 1000 --on phone
interceptor ios element e12 pinch 0.5 --velocity 2 --on phone
interceptor ios element e12 rotate 1.57 --velocity 2 --on phone
interceptor ios element e12 slider 0.5 --on phone
interceptor ios element e12 picker "June" --on phone
interceptor ios key Delete --on phone
interceptor ios key Escape --on phone
interceptor ios key a --modifiers command --on phone
interceptor ios key Left --modifiers shift --on phone
interceptor ios device open example.com --on phone  # a bare host or host:port gets https://; write an app link as scheme://…
interceptor ios device appearance dark --on phone
interceptor ios device orientation landscape-left --on phone
interceptor ios device location 12.5 -45.25 --on phone
interceptor ios device location clear --on phone
interceptor ios device siri "What time is it?" --on phone  # only when capabilities reports siri:true
interceptor ios device present --on phone
interceptor ios audit --app com.example.app --on phone
interceptor ios authorization reset com.example.app camera --on phone
interceptor ios voiceover status --on phone
interceptor ios voiceover next --on phone
interceptor ios press action --on phone
interceptor ios press camera --on phone
```

Swipe directions are finger directions, velocity is pixels/second. Pinch uses a positive scale (0 to 10, excluding 0) and speed magnitude in scale/second; rotation uses signed radians (-4pi to 4pi) and a positive speed magnitude in radians/second. Sliders use 0..1; pickers require an exact value. Read a fresh tree after a UI change. Named ref actions refuse if the app changed or the target no longer resolves uniquely. Explicit coordinates remain available for unnamed canvas content. Permission reset is destructive in MCP; it cannot grant a permission. VoiceOver enable/disable and navigation change the phone's accessibility state, so restore it after a test. `present` requests user presence once; it does not promise to disable Auto-Lock. Action and Camera presses refuse on unsupported hardware.

Modified keys accept `command,shift,control,option` and require a physical iOS 27+ device in this runner. Six editing checks passed on the iPhone, including selection, deletion, and cursor movement. Simulator checks dropped shortcuts, so Simulator and physical iOS 26 report `keyboardShortcuts:false` and refuse modifiers before input until their editing behavior is verified. Literal `keys` and unmodified named keys remain available on iOS 26.

Check the `siri` capability before recognition requests. Physical iOS 27 currently refuses before input: the assistant displayed the answer during validation, but the command timed out and the runner reconnected. Do not replay an uncertain Siri request. Other system controls remain available.

At stream scale 1 the runner tries direct JPEG bytes and validates JPEG format, dimensions, and upright orientation. Rotated/mirrored frames and downscaled streaming use the existing renderer so the frame pixels agree with the reported dimensions. Unavailable or failed direct capture also falls back to that renderer. The screenshot PNG wire contract is unchanged.
