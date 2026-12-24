---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
updated: 2026-12-18
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Recovery: iOS Runner and Device

## Recovery Reflexes

- `interceptor ios` verb → "not visible to usbmuxd": the iPhone dropped off the Mac's device bus (common right after a device **reboot** — the Wi‑Fi route is cleared even though `xcrun devicectl list devices` still lists it). A brief USB cable touch reseeds it; then unplug and keep driving over Wi‑Fi.
- iOS runner launched but `did not register` while the phone is on the Mac's Wi‑Fi → iOS Local Network privacy silently denies a backgrounded runner's LAN connection while the runner's privilege is still undetermined. The daemon prefers a VPN (Tailscale) address when the Mac has one (`interceptor ios status` → `dialBackVia: vpn`); put the phone on the same VPN, or grant InterceptorRunner-Runner in Settings › Privacy & Security › Local Network once, after which LAN dial-back works with no VPN. The daemon answers the runner on its LAN or Tailscale address through a runner-only listener; no forward is needed. Away from home (cellular or another Wi-Fi) the Mac cannot launch the runner; ask for InterceptorRunner to be opened on the phone (tap its icon), and it dials back over Tailscale (on the phone and the Mac) with its saved device secret (`ios status` → `launchedBy: device`). `remoteReachable: false` means this Mac does not answer on that address; if an older setup added `tailscale serve --tcp=<port>` for this, remove it with `tailscale serve --tcp=<port> off` (it forwards the whole daemon port). A phone reboot away from home ends this until the Mac launches the runner again.
- iOS runner verbs (`tree`/`click`/`eval`) time out on `XCTestManager_IDEInterface` while Instruments verbs (`proc`/`shot`) still work → the **first XCUITest launch after a reboot** pops an on-device *"Enter iPhone Passcode for XCTest — Enable UI Automation"* dialog. That sheet is a human gate with no software input path: it blocks the runner itself, AccessibilityAudit/Inspector actions on it report unsupported, Switch Control cannot reach a digit, and iPhone Mirroring does not forward keystrokes to it. Stop and ask for a tap on the phone or a paired hardware keyboard; do not attempt accessibility, Switch Control, Mirroring, or re-signing routes. After approval, retry (a daemon restart clears the stale session).
- After a timeout, check `interceptor ios status`. While `connecting`, let the helper reconnect (10 s for Mac starts, 30 s for phone starts). Verify the screen before repeating input. If the phone reports a lock, wait for the owner to unlock it.
- Use `ios app activate <bundleId>` to open the app and `app launch` for a fresh start. Verify with `ios read`, which prints on-screen elements as plain text. `ios read --json` returns the same view as JSON. For scripts, `ios tree` returns page JSON. The default `--filter all` stops at 40,000 characters. Use `ios find` to search beyond that limit.
- An unsigned or expired runner needs `interceptor ios setup <udid>`. A setup-built runner survives package upgrades. Use `interceptor ios refresh` only for an intentional rebuild.
- For a simulator with no staged runner, run `interceptor ios setup <simulator-udid>`. It uses a separate stage and needs no signing team.
- `xcodebuild exited with code N before the runner registered` includes Xcode's reason. If Xcode cannot find the destination, connect the device by USB or put it on this Mac's network, pair it if needed, and retry.
- iOS launch fails with `this Mac does not answer on ws://…` (`ios status` → `dialBackReachable: false`) → nothing on this Mac listens at the dial-back address: check that the address still belongs to this Mac and look for an `ios runner listener` line in the daemon log. `InterceptorRunner could not reach ws://… in 6 tries: <error>` while `dialBackReachable` is true → the Mac answers but the phone cannot reach it: for a VPN address, confirm the phone is on the same tailnet; for a LAN address, see the Local Network reflex above. `a runner built before 2.1.6 does not report why` → run `interceptor ios refresh`.
- `ios runner disconnected` mid-flow → the runner dials in per session and iOS suspends its socket when it backgrounds to drive another app. Keep the phone unlocked with Auto‑Lock = Never.
