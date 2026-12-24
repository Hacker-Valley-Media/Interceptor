---
name: interceptor-ios
description: "Drive any installed app on an owned, unlocked, Developer-Mode iPhone via interceptor ios *: ref-tagged element trees, native element actions, coordinate taps, reliable text entry (type/keys), scroll, drag, multi-touch gestures (gesture), hardware buttons (press), screenshots, a continuous JPEG frame stream (stream/frame), installed-app listing, and app launch/activate/terminate. The phone runs an on-device XCUITest runner (InterceptorRunner) that dials into the daemon over WiFi, with no cable once paired and no WebDriverAgent. Address a phone with --on <name> or ios:<udid>; phones auto-connect on the first verb. Use for iPhone app automation. Not for the iOS Simulator UI of a Mac app, and not for content inside a browser tab (use interceptor-browser) or a macOS app (use interceptor-macos)."
metadata:
  short-description: Drive apps on a real iPhone via the interceptor CLI; device dials in over WiFi
---

# Interceptor iOS

Agent-operator skill for the iOS surface of Interceptor. Use the `interceptor ios *` CLI to drive **any installed app on an owned, unlocked, Developer-Mode iPhone**: ref-tagged accessibility trees, native element actions, coordinate taps, reliable text entry, scroll/drag, hardware buttons, screenshots, and app lifecycle.

The phone runs Interceptor's own on-device **XCUITest runner** (InterceptorRunner — *not* WebDriverAgent). The runner **dials into the daemon** over a WebSocket, exactly like the browser extension; the daemon drives it from there. Once the phone is paired over WiFi, no cable is needed. For content inside a browser tab load `interceptor-browser`; for a macOS app load `interceptor-macos`.

This installed skill is self-contained. Source checkouts also have `AGENTS.md`, but packaged users may only have the skill directory below `/Library/Application Support/Interceptor/skills`.

## Fast Path

Find a bundle ID with `ios apps --all`. It lists every installed app, including Apple and App Store apps. Add `--json` for full records. Plain `ios apps` lists apps built on this Mac as JSON.

Use `ios app activate <bundleId> --on phone` for an ordinary open. Use `ios app launch` for a fresh start. Check the screen after either.

`ios read` prints the on-screen elements as plain text, about 6,000 characters. Use `ios read --json` for the same view as JSON. Scripts can use `ios tree` for the page as JSON. The default `--filter all` stops at 40,000 characters. `ios find --label "General"` searches beyond that limit. After a timeout check `ios status` and read the screen before repeating any input.

```bash
interceptor ios devices                        # 1. Phones with the agent installed (+ aliases)
interceptor ios status                          # 2. Per-phone connection state
interceptor ios read --on phone                 # 3. Auto-connects and shows refs on screen
interceptor ios find --label "Slack" --on phone # 4. Locate an element by label/role
interceptor ios click e29 --on phone            # 5. Native tap when the helper and ref support it
interceptor ios type e243 "hello" --on phone    # 6. Focus the field, then type
interceptor ios screenshot --on phone           # 7. Capture the screen (VLM-budget resized)
```

Omit `--on <name>` when only one phone is set up — it's used by default. Set an alias once with `interceptor ios name <udid> phone`, then always use `--on phone`.

Treat `eN` refs as short-lived. **Run `interceptor ios read` again after navigation or layout changes.** Click accepts `e12` or `[e12]`. Current runners can scroll a unique target into view for a tap, then check its identity and hittability again. Missing, ambiguous, disabled, or still covered targets refuse. Coordinate taps apply to explicit points, WDA, refs without a native target or helpers that lack the element action. `ios capabilities` reports native operations. Ref typing taps and types in separate steps, and refuses before the tap when the helper on the phone predates 2.1.32: run `interceptor ios setup` once.

Use `ios element <ref> slider 0.5`, `picker "Value"`, `swipe up --velocity 1000`, `pinch 2`, or `rotate 1.57` for native control and gestures. `ios key Delete` sends one key; `ios keys` types literal text. Modified keys such as `ios key a --modifiers command` require physical iOS 27+ in this runner. Check `keyboardShortcuts` in capabilities; unverified runtimes refuse modifiers before input. `ios device` controls URLs, appearance, orientation, runner GPS, and Siri. Check `siri` in capabilities: physical iOS 27 currently refuses recognition requests because validation lost the reply and reconnected the runner. `ios audit` returns structured accessibility issues. `ios authorization reset` explicitly resets a named app permission. `ios voiceover` requires iOS 27; unmodified keys and the other admitted native operations support iOS 26. Device controls can change the phone's visible UI.

Apps with no usable tree (games, canvases): `click`, `drag`, and `scroll` also take screen points, `drag X,Y X,Y --duration 2` is a long press, and `interceptor macos vision text --image <screenshot>` reads the screen. For a loop that needs a fresh look every few hundred milliseconds, `ios stream start --out <path>` has the runner push JPEG frames over Wi-Fi and rewrite that one file, and `ios gesture` presses with several fingers at once (a held pedal plus a tapped arrow). The recipes and the box-to-point conversion are in the [command catalog](references/command-catalog.md).

## The Model

- **The device dials in.** Ordinary runner verbs auto-launch on an unlocked phone and connect back over the network. The daemon hands the runner a VPN (Tailscale) address when the Mac has one, because iOS silently denies a backgrounded runner's LAN connection until the user has granted it Local Network access (Settings › Privacy & Security › Local Network), and a VPN address is exempt from that check; `interceptor ios status` shows the address as `dialBack` / `dialBackVia`. Put the phone on the same VPN, or grant that switch once and LAN dial-back works too. Unlock and its probe require an already connected resident runner and do not auto-launch.
- **Away from home, the phone starts the runner.** The Mac cannot launch it when the phone is not on its network or USB. Ask for InterceptorRunner to be opened on the phone (tap its icon, or a Shortcut that opens it): it dials the Mac's Tailscale address saved at its last Mac launch, proves its device secret, checks the Mac's proof, and steps aside to the Home Screen; then drive it as usual. `interceptor ios status` shows `deviceStartReady: true` once a launch from this Mac has saved the connection on the phone, `launchedBy: device` while the phone-started runner is connected, plus `remoteDialBack` / `remoteReachable` (false means this Mac does not answer on that address; if an older setup added `tailscale serve --tcp=<port>` for this, remove it with `tailscale serve --tcp=<port> off`, because it forwards the whole daemon port). No forward is needed: the daemon answers the runner on its LAN and Tailscale addresses through a runner-only listener, so Tailscale on the phone and the Mac is enough, and LAN dial-back works without a VPN once Local Network access is granted. It needs a runner built by `ios setup` / `ios refresh` on 2.1.5 or later, one ordinary verb at home after that, and no phone reboot since then (a reboot unmounts the developer disk image). If it closes right away without connecting, a system alert was covering the screen (XCTest error 10300, "Failed to background test runner"): dismiss the alert and open it again. `ios disable` stops it.
- **Unlocked + foreground matters.** A locked phone refuses app launches. While the runner is connected and resident, `interceptor ios unlock --secret ios-passcode` attempts vault-backed passcode entry; success requires an observed unlocked state. `ios unlock --probe` checks without typing and can succeed while reporting `locked: true`. Both commands fail immediately when disconnected, without trying to launch XCTest on a locked phone. Unlock once and run `ios tree` to connect the runner first. Keep Auto-Lock off while working.
- **Passcodes come from the vault, never from chat.** Nothing can fake Face ID or Apple Pay. On a Face ID sheet tap "Enter Passcode" and verify the focused field. `interceptor ios type <ref> --secret ios-passcode` stays in the native ref’s app. Only unbound typing, such as `ios keys --secret ios-passcode` without `--bundle`, can retry in SpringBoard if the app refuses input. Register once with `interceptor macos secret register ios-passcode --target ios`.
- **The XCTest authorization sheet is a human gate. Stop and ask.** The first XCUITest launch after a reboot, and any later re-authorization, shows *"Enter iPhone Passcode for XCTest — Enable UI Automation"* on the phone; a runner verb then fails with `Not authorized for performing UI testing actions` or times out on `XCTestManager_IDEInterface`. Nothing on the Mac can enter it: the runner is the process it blocks, so `ios unlock` and `keys --secret` cannot help; AccessibilityAudit and Accessibility Inspector can read the sheet but every action on it reports unsupported and leaves the field at 0 of 6; Switch Control cannot target a digit; iPhone Mirroring does not forward keystrokes to it; re-signing Apple's tools strips the private entitlements they need. When you see the sheet, report it and ask for the passcode to be tapped on the phone (or typed by a paired hardware keyboard), then restart the daemon and retry. Do not spend time on accessibility, Switch Control, Mirroring, or re-signing routes.
- **Setup uses Xcode.** `interceptor ios setup` builds, signs, installs, and launches a team-scoped runner using the Apple Developer team configured in Xcode. `interceptor ios login` is unavailable and fails before password input. A background timer reruns Xcode setup before the certificate expires. Once registered, the runner stays resident for the XCUITest session; later verbs reuse it without a 30-second lease or relaunch.

## Workflows

| Workflow | When to invoke |
|---|---|
| [`workflows/drive-iphone-app.md`](workflows/drive-iphone-app.md) | Open an app and complete a task on a real iPhone. Activate → read → find → click/type → verify. |

## References

| File | Topic |
|---|---|
| [`references/command-catalog.md`](references/command-catalog.md) | Full `interceptor ios` command surface — setup, drive verbs, flags, addressing |

## When To Switch Surfaces

- Target is **content inside a browser tab** (DOM, network, SPA state) → load `interceptor-browser`.
- Target is a **native macOS app** (or the browser chrome / OS dialogs on the Mac) → load `interceptor-macos`.
- Target is an **app on the physical iPhone** → this skill.

## Do Not Default To Troubleshooting

- User wants an iPhone task completed → run `interceptor ios *` commands.
- User wants Interceptor's iOS support fixed, installed, or explained → that's a separate task; ask before diving into repo state.
- Inside the Interceptor repo, use this skill for live device validation, not as the primary source of repo-development instructions.
