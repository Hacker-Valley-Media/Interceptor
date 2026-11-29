---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Browser field safety

- Trusted browser input must be qualified by `capabilities.data.osInput`: click, key, type and move each report availability, foreground/background support and a reason for any limit. `layers.os_input` requires click/key/type; move is independent. Portable requests use the Full native provider's qualified graphical-session routes after the browser target and receipt gates. Windows click/key/type require the visible foreground tab; covered, hidden and minimized targets refuse before delivery. Linux browser OS input is unavailable in 2.1.12 because native browser window identity was not qualified; use synthetic input. A connection alone, an absent provider or older-peer metadata never enables portable input. Implicit native escalation stays off; never retry possibly delivered input.
- Native `select`, `type`, and `act <ref> <value>` accept an exact option value or unique exact label. Invalid, ambiguous, disabled, and custom-widget targets return failure. Read after a selection to verify application state.
- Tree, forms, text/HTML, query, snapshot, and scene reads (`scene list`, `scene selected`, `scene text`) mask password inputs and credential-marked controls (`autocomplete` of `current-password`, `new-password` or `one-time-code`, whatever the type). After injection the observer remembers credential attribute changes in the document tree. Earlier changes, detached controls and shadow-root changes are outside its reach. `tree --native` masks the text of every editable field. Eval, screenshots, network/storage capture, and page-created credential copies are outside this masking boundary.
