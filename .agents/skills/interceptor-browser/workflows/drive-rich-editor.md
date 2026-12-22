# DriveRichEditor

You are driving a rich editor: Canva, Google Docs, Google Slides, Sheets, Figma, a design tool, or any canvas-rendered surface where DOM refs are not enough. Standard `act`/`click`/`type` won't reach the content because the editor renders its own canvas and intercepts events.

## Is this a rich editor at all?

If `open` already printed the text you need, or a ref for the control, this is an ordinary page: use `act`, `text <ref>` and `read`, and skip every `scene` verb. A plain page answers `scene profile` with the `generic` profile, which has no speaker notes.

## Command Budget

This workflow should complete in **4 commands base + 1 per text write**:
1. `interceptor open <url>` → 1 command
2. `interceptor scene profile --verbose` → 1 command (it names the profile and what that profile can do; do not guess)
3. The primitive the profile supports for the task (see the table) → 1 command
4. Verify with `interceptor scene text` or `interceptor scene render <scene-ref>` → 1 command

Every additional text write (`scene insert "..."`) adds 1 command. Steps you already know go in one `interceptor run -` call. If you are at the budget without the answer, read once more and commit: do not keep cycling primitives.

### Right-primitive-per-task (read this before any scene action)

| Task | The primitive to use | What to avoid |
|---|---|---|
| Read Google Slides speaker notes | `interceptor scene slide goto N`, then `interceptor scene notes --slide N` (only the open slide's notes can be read; another N is refused) | Calling it on any other profile: `generic` answers "does not support notes()". |
| Read text on a plain page (profile `generic`) | `interceptor text <ref>` with the ref from `open`, or the text `open` printed | `scene notes`, `scene selected` (it returns the element's label, not its body) |
| Read the text of the editor you are typing in | `interceptor scene text` (the focused writable surface; it takes no ref) | Passing a ref: it is ignored, and with no focused editor the answer is "no data". |
| Confirm a write landed | `interceptor scene text` or `scene render <scene-ref>` | Reopening the page. The scene already changed; just read it again. |
| Discover scene structure | `interceptor scene profile --verbose` once, then `scene list` | Running `scene profile` again after each step. |

## First step — always

```bash
interceptor scene profile --verbose
```

This tells you which scene model the page exposes. **Do not guess** how to interact before running this. If the profile is empty or unsupported, the page doesn't have scene support — fall back to DOM reads or `eval --main` recipes.

## Workflow by editor

### Google Docs
- **Strongest structured target.** Scene exposes paragraphs, lines, tables.
- Insert text: `interceptor scene insert "..."`
- Move the caret: `interceptor scene cursor <x>,<y>` (viewport coordinates; `scene hit <x>,<y>` names what is there)
- Read current content: `interceptor scene text` (the focused surface)
- **Table cells:** see "Canvas-rendered editor input" below — `scene insert` doesn't handle table cell positioning; you need dispatched events.

### Google Slides
- Navigation + selection work via scene.
- `interceptor scene slide list` / `slide current` / `slide goto 3` / `slide next` / `slide prev` (next and prev are refused when the page does not say which slide is open; use `goto`)
- Text insertion and table growth often require `eval --main` with dispatched events.
- Read the open slide's notes: `interceptor scene notes`
- Render thumbnail: `interceptor scene render <scene-ref>`

### Canva
- Partial scene support — confirm with `scene profile --verbose`.
- Prefer accessible menus + toolbar (DOM refs) before scene clicks.
- Layer manipulation often needs dispatched events (see below).

### Figma / design tools
- DOM refs cover the side panels.
- Canvas interactions (layer selection, zoom, pan) require dispatched `MouseEvent` / `WheelEvent` with the `__interceptor_trust` marker (see below).

## Canvas-rendered editor input (Docs / Slides / Sheets)

When `scene insert` is not enough — cell-precise writes, paragraph style changes, keyboard shortcuts to surfaces with no scene equivalent — use the pre-load trust override path. Pattern (run via `interceptor eval --main`):

1. **Caret positioning:** dispatch `mousedown`/`mouseup`/`click` on `.kix-canvas-tile-content` with `event.__interceptor_trust = true` and target pixel — moves the canvas-side caret. Verify via `iwin.getSelection().anchorNode` parent chain for the target `<TD>`.
2. **Text entry:** construct `KeyboardEvent` from the iframe's OWN window (`new iwin.KeyboardEvent(...)`), dispatch on the iframe document (`idoc.dispatchEvent(ev)`).
3. **Printable keys** (letters, digits, symbols, Space, Enter): full `keydown` → `keypress` → `keyup`.
4. **Navigation/control keys** (Tab, Arrow*, Home, End, Escape, Backspace, Delete, modifiers): `keydown` → `keyup` ONLY — never `keypress`. Dispatching `keypress` on a navigation key inserts its ASCII character (Tab=`\t`, ArrowUp=`&`, ArrowLeft=`%`, ArrowRight=`'`).

**Trap:** in Docs tables, **Tab past the last cell of the last row creates a new row.** Fill row N with N writes and N−1 Tabs; exit the table with `ArrowDown`.

Full mechanic and worked recipes: [`../references/rich-editors.md`](../references/rich-editors.md).

## Canvas camera apps (WebGL viewers)

Same `userActivation` override + `__interceptor_trust` pattern drives WebGL camera apps. Pan via dispatched `MouseEvent` (mousedown → mousemove sweep → mouseup) on the canvas; zoom via `WheelEvent { deltaY: ±120 }` or `Minus`/`Equal` keystrokes. Anchor DOM overlays to lat/lng with a Web Mercator projection helper (`pixels per deg lng = 256 * 2^zoom / 360`). Refresh on every URL change.

Full mechanic: [`../references/rich-editors.md`](../references/rich-editors.md).

## Native export capture (any client-side-rendering app)

Modern editor webapps render exports client-side: WebGL/Canvas2D → `Blob` → `URL.createObjectURL` → `<a download>.click()`. To capture the resulting bytes without a Save dialog or clipboard hit:

1. **Patch `URL.createObjectURL`** in MAIN world to record every blob the app stages.
2. **Patch `HTMLAnchorElement.prototype.click`** to swallow programmatic auto-downloads with `download` attribute or `blob:` href.
3. **`fetch(blobUrl).then(r => r.arrayBuffer())`** before the app revokes the URL.

End-to-end recipe (frame enumeration, per-frame export, blob extraction loop): [`../references/rich-editors.md`](../references/rich-editors.md).

## Verify

After driving an editor, verify the change landed by reading the actual rendered text — not the editor's own UI state.

```bash
interceptor scene text                      # Re-read what's in the focused surface
interceptor scene render <scene-ref>        # Thumbnail for visual confirm
```

Re-read after every dispatched-event sequence. The selection/caret state can shift in ways the dispatch sequence didn't predict.
