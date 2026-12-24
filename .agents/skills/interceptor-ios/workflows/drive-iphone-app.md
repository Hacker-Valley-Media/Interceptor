---
author: agent
generated_by: codex (Maestro)
created: 2026-09-05
updated: 2026-12-18
status: final
reviewed: false
source: daemon/ios/manager.ts; resident-runner unlock contract
---

# Workflow: drive an app on a real iPhone

You are completing a task inside an app on the user's physical iPhone. The phone is
paired and the runner is installed (`interceptor ios devices` lists it).

## Procedure

1. **Confirm the phone.** `interceptor ios devices`. Note the alias (set one with
   `interceptor ios name <udid> phone` if missing). Use `--on phone` from here on.

2. **Open the target app.** `interceptor ios app activate <bundleId> --on phone`.
   Find the bundle ID with `interceptor ios apps --all --on phone`. Plain `ios apps` lists only apps built on this Mac.
   Activate can restore the previous screen. Use `app launch` for a fresh start.

3. **Read the screen.** `interceptor ios read --on phone` shows on-screen elements
   as plain text. Use `ios read --json` for that view as JSON. Scripts can use
   `ios tree` for page JSON. The default `--filter all` stops at 40,000 characters.
   Use `ios find` to search beyond the limit.

4. **Locate what you need.** `interceptor ios find --label "..." [--role button] --on phone`
   returns refs with frames. Or read the ref directly from the tree.

5. **Act.**
   - Tap with `interceptor ios click <ref> --on phone`. A native tap can scroll
     to a unique row, then checks it again. If the screen moved, read a fresh tree.
     WDA, explicit points and refs without native element support use coordinates.
   - Enter text with `interceptor ios type <ref> "text" --on phone`. The helper
     taps the field, then sends keys in a separate step. Check the result.
   - Scroll: `interceptor ios scroll down --on phone`.

6. **Verify.** Re-read with `interceptor ios read` (refs change after navigation) or
   `interceptor ios screenshot --on phone` and inspect the image. Never assume an
   action landed — confirm from a fresh read.

## Pitfalls

- **Stale refs.** Each `read`, `tree` or `find` can reuse the same `eN` refs. Re-read after any
  navigation before acting.
- **Timeout.** Check `interceptor ios status` and read the screen before repeating
  input. A timeout alone says nothing about lock state. If the phone reports a
  lock, wait for the owner to unlock it.
- **`keys` vs `type`.** `keys` types into the focused field. Prefer `type <ref>`
  when the field is known. Focus can still change between the tap and typing.
- **Resident unlock only.** A connected runner can attempt `ios unlock --secret
  ios-passcode`; success requires an observed unlocked state. `--probe` reports
  state without typing. A disconnected runner cannot launch on a locked phone,
  so unlock once and connect with `ios tree` first. Face ID and Apple Pay approvals
  remain user-present actions.
- **"Enter iPhone Passcode for XCTest — Enable UI Automation" on the phone.** This
  is a human gate, not a bug to route around. The runner is the process it blocks,
  and every Mac-side path (AccessibilityAudit, Accessibility Inspector, Switch
  Control, iPhone Mirroring) cannot enter a digit. Report the sheet, ask for the passcode to be tapped
  on the phone (or typed by a paired hardware keyboard), restart the daemon, retry.
