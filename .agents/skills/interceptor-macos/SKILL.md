---
name: interceptor-macos
description: "Use interceptor macos and interceptor desktop on Mac to open, read and control native apps in the background. Covers AX trees, click/type/keys/drag/scroll, occluded or minimized window capture, browser chrome, URL bars, OS dialogs, Apple Events, trusted OS input, monitor/replay, overlays, vision, speech, NLP, JSC host utilities, Electron app web content via interceptor macos cdp, and in-process app control via interceptor macos runtime. Use for native apps, named browser app routing, window control, cross-app work, and system UI. Use interceptor-browser for content inside browser pages."
metadata:
  short-description: Drive native macOS apps via the interceptor CLI; background-first
---

# Interceptor macOS

Use this skill for both `interceptor desktop` and `interceptor macos` on a Mac. Keep the requested prefix. Both reach the Swift bridge, but argument parsing and output differ. Use `interceptor macos cdp` for Electron app web contents, `interceptor macos runtime` for in-process native control, and `interceptor-browser` for browser pages.

The macOS bridge is a Swift daemon launched as a LaunchAgent / `.app` bundle. It uses Apple frameworks including Accessibility, ScreenCaptureKit, AVFoundation, Speech and Vision. Some existing capture and runtime paths also use private CGS symbols or injected runtime access. Check the surface reference and actual capability result; public framework support does not guarantee every private path works on every OS release.

This installed skill is self-contained. Source checkouts also have `AGENTS.md`, but packaged users may only have the skill directory below `/Library/Application Support/Interceptor/skills`.

> Installed extensions may add capabilities under `interceptor macos <prefix> <cmd>`. Each carries its own skill (`interceptor-ext-<name>`); this skill does not describe them. Run `interceptor extensions list` to see what is installed.

## Fast Path

```bash
interceptor status                       # Confirm Full mode and a running bridge
interceptor macos trust --no-prompt      # Check permissions without asking for them
interceptor desktop capabilities         # Check the host provider and its limits
interceptor desktop apps                 # Running names, bundle IDs and PIDs
interceptor desktop open "Finder"        # Open only when asked. Returns app, PID, windows and tree
interceptor desktop read --app "Finder"  # Read this app even if another app is in front
```

For an already running app, start with a targeted read. A bare `read` targets the frontmost app. Use the name, bundle ID or PID from `apps`. If `desktop` reports `target_ambiguous`, use the bundle ID or `--pid <pid>` even if the list shows only one matching name. Confirm the returned app and PID before acting.

For “iMessage” or “iMessages”, the Mac app is **Messages**. Its bundle ID is `com.apple.MobileSMS`. The desktop examples use it because `desktop open "Messages"` can match multiple processes.

| Task | Desktop on Mac | macOS |
|---|---|---|
| Open in the background | `interceptor desktop open com.apple.MobileSMS --depth 1` | `interceptor macos open "Messages" --depth 1` |
| Check windows | `interceptor desktop windows --app com.apple.MobileSMS` | `interceptor macos windows --app "Messages"` |
| Read controls | `interceptor desktop read --app com.apple.MobileSMS` | `interceptor macos read --app "Messages"` |
| Find a control | `interceptor desktop find "Search" --app com.apple.MobileSMS` | `interceptor macos find "Search" --app "Messages"` |
| Press a control | `interceptor desktop act <ref> --app com.apple.MobileSMS` | `interceptor macos act <ref> --app "Messages"` |

Put the name directly after `open`. `open --app <name>` and `open --pid <pid>` also work with either prefix. If `open` answers `no target app found`, check the spelling against `apps` before retrying.

Use `--depth 1` for a quick identity check. If a large tree gets cut off, narrow the read or use `find` for the control. Use the latest ref from the target app. To fill a field, put the quoted text immediately after the ref. `desktop act` returns the action, ref and fresh tree. Omit `--tree` on this path. If the outcome is unknown, read the target again before any further input.

`macos act` waits until the app stops sending accessibility notifications (100 ms quiet, 1 s cap) and prints what changed since your last read (`added`, `removed`, `changed` lines with refs), not the whole tree; `--tree` adds it. The first act on an app prints the tree as the baseline. `macos type "<text>" --app <name>` sends up to 20 characters per key event; add `--per-char` for an app that drops chunked text. Check a native result with `interceptor verify --app <name> --ax-text "<text>"` or `--window-title "<text>"`.

## The One Rule

**Only two commands move focus:** `app activate <app>` and `open <app> --activate`, with either prefix. Everything else stays in the background by contract: `open` without `--activate`, every input verb, reads, capture, menus, scroll, drag, vision and overlays. If any other command changes the user's frontmost app, that is a bug: report it.

**Opening and showing an app are separate requests.** Plain `open` leaves a running app where it is. If the user explicitly asks to bring it forward, use `app activate <app>` or `open <app> --activate` with the same prefix, then check `frontmost`. For Messages, use `interceptor desktop open com.apple.MobileSMS --activate` followed by `interceptor desktop frontmost`. The opt-in `camera start --prompt` shows a permission prompt and returns focus.

**The user is on this Mac too.** Assume the person is working while you work. Never run either focus command to make your own work easier or to test something. Use one only when the user asks for the app to come forward, or when the action truly cannot be done in the background, and then say so first, keep it to one fast batch, and put back the frontmost app and the cursor.

What is truly foreground-only today: launching an app that is not running (it can come forward even from `open` without `--activate`, and an app updater can raise a password prompt), and a click or drag on a minimized window or hidden app. Everything else has a background route: refs, `--app` / `--pid` / `--window`, and `interceptor click <ref> --trusted` for a page in an unfocused browser window.

Full contract + verb inventory + worked examples + pitfalls: [`references/background-first.md`](references/background-first.md).

## Workflows

Each workflow is a complete self-contained "you are doing X" procedure. Open the file when the task matches.

| Workflow | When to invoke |
|---|---|
| [`workflows/capture-backgrounded-app.md`](workflows/capture-backgrounded-app.md) | Screenshot an occluded / minimized / cross-Space window — without activating it |
| [`workflows/drive-backgrounded-app.md`](workflows/drive-backgrounded-app.md) | Click / type / keys / drag / scroll against a non-frontmost app via AX refs or window-addressed delivery (`--app`, `--window`) |
| [`workflows/dispatch-apple-event.md`](workflows/dispatch-apple-event.md) | Apple Events to a named bundle id — open URL in Brave, read active tab, etc. |
| [`workflows/read-ax-tree.md`](workflows/read-ax-tree.md) | `tree --app` of any app, with automatic Electron wake-up |
| [`workflows/record-and-replay-mac-flow.md`](workflows/record-and-replay-mac-flow.md) | `macos monitor` record + export + replay native UI flows |
| [`workflows/trusted-input-gate.md`](workflows/trusted-input-gate.md) | Satisfy an OS-level trusted-input gate that filters synthetic CGEvents |
| [`workflows/clear-human-verification-gate.md`](workflows/clear-human-verification-gate.md) | Clear a CAPTCHA / human-verification gate (reCAPTCHA, Turnstile, hCaptcha, generic) in the user's own signed-in session with a trusted click delivered to the browser window in the background |

## References

| File | Topic |
|---|---|
| [`references/background-first.md`](references/background-first.md) | Full Background-First contract, verb inventory, reflexes-to-drop, pitfalls |
| [`references/accessibility-and-input.md`](references/accessibility-and-input.md) | AX tree mechanics, input routing, window control, credential delivery by name (`--secret`) |
| [`references/capture-and-vision.md`](references/capture-and-vision.md) | ScreenCaptureKit + CGS capture, Vision OCR, audio intelligence |
| [`references/advanced-domains.md`](references/advanced-domains.md) | Apple Events, container runtime, OS log, fs, URL fetch, file watch |
| [`references/jsc-host.md`](references/jsc-host.md) | Plain JavaScriptCore host capabilities, flags, scope rules, and pitfalls |
| [`references/monitor-and-replay.md`](references/monitor-and-replay.md) | Native monitor sessions, replay plans, event sources |
| [`references/command-catalog.md`](references/command-catalog.md) | Desktop commands on Mac, MCP arguments, macOS flags and examples |
| [`references/permissions.md`](references/permissions.md) | TCC permissions, microphone re-poll, Dock-icon notes |
| [`references/cdp-app.md`](references/cdp-app.md) | Electron/Chromium desktop apps via `interceptor macos cdp` / `interceptor macos cdp app` |
| [`references/native-agent.md`](references/native-agent.md) | In-process native app runtime control via `interceptor macos runtime` |

## When To Switch Surfaces

If the target is **inside a browser page** (DOM, network, SPA state, browser monitor, scene graph of a rich editor) - load `interceptor-browser` instead.

If the target is **inside an Electron/Chromium desktop app's web contents** (Slack, VS Code, Notion, Descript, etc.) - use [`references/cdp-app.md`](references/cdp-app.md), not AX screenshots.

If the target is **inside a native app's runtime** (AppKit/SwiftUI object graph, selector calls, rendered text changes, hooks, MapKit state) - use [`references/native-agent.md`](references/native-agent.md). AX is still the fallback projection when the in-process agent is unavailable.

## Do Not Default To Troubleshooting

- User wants a macOS task completed → run Interceptor commands.
- User wants Interceptor fixed, installed, or explained → that's a separate task; ask before diving into repo state.
- Inside the Interceptor repo, use this skill for live macOS validation, not as the primary source of repo-development instructions.
