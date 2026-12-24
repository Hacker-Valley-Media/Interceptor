---
author: agent
generated_by: Claude Code
created: 2026-12-14
status: active
reviewed: false
source: interceptor-browser SKILL.md as installed with Interceptor 2.1.22, moved here word for word
---

# Passwords and passcodes

Read this before filling any password, passcode or other credential field.

- Passwords and passcodes are typed by name from the keychain-backed vault: `interceptor type <ref> --secret <name>`. The daemon checks the tab's host against the secret's allowlist (`browser:<host>`) and the monitor and tree/forms reads use `***SECURE***`. Password fields are masked regardless of their source. A marked element stays sensitive until the document is replaced; a new plain-text DOM node does not inherit that marker. Never put a credential in a literal `type` call or ask the user to paste one into chat; ask them to run `interceptor macos secret register <name> --target browser:<host>`. <!-- os:darwin -->
- Passwords and passcodes are typed by name from Interceptor's vault, which lives in the system credential store: `interceptor type <ref> --secret <name>`. The daemon checks the tab's host against the secret's allowlist (`browser:<host>`) and the monitor and tree/forms reads use `***SECURE***`. Password fields are masked regardless of their source. A marked element stays sensitive until the document is replaced; a new plain-text DOM node does not inherit that marker. Never put a credential in a literal `type` call or ask the user to paste one into chat; ask them to run `interceptor desktop secret register <name> --target browser:<host>`. <!-- os:win32,linux -->
- If the password is already saved in a Chromium browser (Chrome, Brave, Vivaldi, Edge, Chromium, Arc), skip registration and fill it straight from that browser's store: `interceptor type <ref> --browser-login <host> [--user] [--browser <key>]` (password by default, username with `--user`; `--browser` restricts to one browser, default searches all installed). The daemon reads and decrypts the saved login; the requested host must match the live tab, so a page only ever fills its own credential. `interceptor browser creds list [--host <host>] [--browser <key>]` shows which hosts have a saved login (host + username + browser only, no passwords). macOS only; the value is kept off argv and delivery logs, and tree, forms, and scene reads mask it. This does not redact arbitrary eval, screenshots, network/storage capture, or credentials copied elsewhere by page code. <!-- os:darwin -->
