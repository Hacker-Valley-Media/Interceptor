---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# File Uploads (browser)

`interceptor upload <ref> <path>` attaches a local file to any web upload area — no OS dialog, no CDP. It covers `<input type=file>`, drag-and-drop dropzones, and File System Access pickers (`--picker`). Files up to 100 MB work: files past the single-frame limit are chunked and reassembled automatically; a larger file is refused up front with the cap in the error. The result reports the `method` used and a `verified` flag.

- Prefer `upload` over clicking an upload control. A raw click can raise a native OS file panel the browser surface cannot drive.
- `read` tags an uploadable element with `upload="interceptor upload <ref> <path>"`. Target that ref; resolution is forgiving of which sub-node of the dropzone you name.
- Some sites create the hidden file input only in response to a real click (it is absent on first paint). If no file input exists yet, `interceptor click` the upload button first — the trusted pointer sequence materializes it — then `upload`.
- For page-produced bytes (`Blob`, `ArrayBuffer`, typed arrays, or `blob:` URLs), use `interceptor save --json --context <id> --tab <id> --out <absolute-path> <expr>` instead of CDP, browser downloads, Save dialogs, or clipboard.
