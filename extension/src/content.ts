import { documentFacts } from "./content/data/page-facts"
import "./content/canvas-bridge"
import "./content/dom-observer"
import "./content/monitor"
import { getDomDirty, setDomDirty } from "./content/dom-observer"
import { isReadAction } from "./background/read-actions"
import { CH } from "./page-channel"
import { newTreeLines } from "./content/tree-lines"
import { cacheSnapshot, computeSnapshotDiff, computeTextDiff } from "./content/snapshot-diff"
import { pruneStaleRefs } from "./content/ref-registry"
import { buildA11yTree } from "./content/a11y-tree"
import { getPageState } from "./content/state"
import { dispatchClickSequence, dispatchKeySequence, resolveElement, staleElementError } from "./content/input-simulation"
import { handleClick, handleClickSelector, handleDblclick, handleRightclick, handleClickAt, handleWhatAt } from "./content/actions/click"
import { handleInputText, handleSelectOption, handleCheck, handleSubmitForm, handleValidateForm } from "./content/actions/type"
import { handleScroll, handleScrollAbsolute, handleScrollTo, handleGetPageDimensions } from "./content/actions/scroll"
import { handleWait, handleWaitFor, handleWaitStable, handleLateTimers, handleDomQuiet, handleConditionCheck } from "./content/actions/wait"
import { handleInputWatch, handleInputWatchRead } from "./content/actions/input-watch"
import { handleDrag } from "./content/actions/drag"
import { handleFileUpload, handleFileUploadChunk } from "./content/actions/file"
import { handleHover } from "./content/actions/hover"
import { handleFocus, handleBlur, handleGetFocus } from "./content/actions/focus"
import { handleExtractText, handleExtractMarkdown, handleExtractHtml } from "./content/data/extract"
import { handleQuery, handleQueryOne, handleExists, handleCount, handleTableData, handleAttrGet, handleAttrSet, handleStyleGet } from "./content/data/query"
import { handleForms, handleLinks, handleImages, handleMeta, handlePageInfo } from "./content/data/forms"
import { handlePaintedFrames } from "./content/paint"
import { handleStorageRead, handleStorageWrite, handleStorageDelete } from "./content/data/storage"
import { handleClipboardRead, handleClipboardWrite, handleSelectionGet, handleSelectionSet } from "./content/data/clipboard"
import { handleRect, handleRegions } from "./content/inspection/rect"
import { handleModals, handlePanels } from "./content/inspection/modals"
import { handleFindElement, handleSemanticResolve, handleFindAndClick, handleFindAndType, handleFindAndCheck } from "./content/find"
import { handleCanvasAction } from "./content/scene/engine"
import { handleDomScreenshot } from "./content/dom-screenshot"
import { leftSite, watchCredentialReveals } from "./content/sensitive"

type Action = { type: string; [key: string]: unknown }
type ActionResult = { success: boolean; delivered?: boolean; error?: string; warning?: string; data?: unknown; changes?: unknown }

// Idempotency guard. content.js is injected by the manifest at document_idle AND
// re-injected programmatically (chrome.scripting.executeScript) on retry / eager
// paths — e.g. `interceptor open` reading a fresh tab before document_idle fires.
// Both injections share this frame's isolated world, so without a guard the page
// accrues TWO action listeners and every action runs twice. That double-dispatch
// was historically masked (isolated-world synthetic clicks rarely drove framework
// handlers), but once clicks are bridged to the page MAIN world a doubled click
// toggles pointerdown-driven menus (Radix / Floating UI) right back shut. Register
// the action listener (and the keepalive) only on the first load in this world.
const __interceptorContentGlobal = globalThis as unknown as { __interceptorContentLoaded?: boolean }
const __interceptorContentAlreadyLoaded = __interceptorContentGlobal.__interceptorContentLoaded === true
__interceptorContentGlobal.__interceptorContentLoaded = true

if (!__interceptorContentAlreadyLoaded) watchCredentialReveals(document)

if (!__interceptorContentAlreadyLoaded) chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "execute_action") {
    handleAction(msg.action)
      // `open --title`: the title is taken with the read itself, so both are one document.
      // `withPage`: so are the document's own HTTP status and address (data/page-facts.ts).
      .then(result => sendResponse(result?.success && (msg.action?.withTitle === true || msg.action?.withPage === true)
        ? { ...result, ...(msg.action.withTitle === true ? { title: document.title } : {}), ...(msg.action.withPage === true ? documentFacts() : {}) }
        : result))
      .catch((err: Error) => sendResponse({ success: false, error: err.message }))
    return true
  }
  if (msg.type === "get_state") {
    try {
      sendResponse(getPageState(msg.full))
    } catch (err) {
      sendResponse({ success: false, error: (err as Error).message })
    }
    return true
  }
})

async function handleAction(action: Action): Promise<ActionResult> {
  if (leftSite(action.checkedSite)) return { success: false, delivered: false, error: "the page changed to another site; nothing was typed" }
  // The stale-refs note only matters to an input aimed at a ref or index
  // picked from an earlier read. On reads it was noise on nearly every call
  // (478 hits in 119 sessions).
  const warnDirty = getDomDirty() && !isReadAction(action.type) && (action.ref !== undefined || action.index !== undefined)
  // Anything but a read is Interceptor acting in this frame: from now on the
  // page world reports user activation (reads leave the page untouched).
  if (!isReadAction(action.type)) {
    try { document.dispatchEvent(new CustomEvent(CH.act)) } catch {}
  }
  const wantChanges = !!(action.changes)
  if (wantChanges) cacheSnapshot()
  const result = await executeAction(action)
  // Append the page-state note; never replace the action's own warning (a
  // replaced "no DOM change" hid every missed click after the first, 2026-09-07).
  const note = warnDirty ? "DOM has changed since last state read" : null
  if (note && result.success) result.warning = result.warning ? `${result.warning}; ${note}` : note
  if (wantChanges && result.success) {
    const diffResult = computeSnapshotDiff()
    if (diffResult.success) (result as Record<string, unknown>).changes = diffResult.data
  }
  return result
}

async function executeAction(action: Action): Promise<ActionResult> {
  try {
    switch (action.type) {
      case "get_state":           return getPageState(action.full as boolean)
      case "click":               return handleClick(action)
      case "click_selector":      return handleClickSelector(action)
      case "dblclick":            return handleDblclick(action)
      case "rightclick":          return handleRightclick(action)
      case "drag":                return handleDrag(action)
      case "file_upload":         return handleFileUpload(action)
      case "file_upload_chunk":   return handleFileUploadChunk(action)
      case "input_text":          return handleInputText(action)
      case "submit_form":         return handleSubmitForm(action)
      // An action of its own: an extension that knows only the one above would send the form.
      case "validate_form":       return handleValidateForm(action)
      case "select_option":
      // An action of its own: an extension that knows only the one above would choose one and say nothing.
      case "select_options":      return handleSelectOption(action)
      case "check":               return handleCheck(action)
      case "scroll":              return handleScroll(action)
      case "scroll_absolute":     return handleScrollAbsolute(action)
      case "get_page_dimensions": return handleGetPageDimensions(action)
      case "scroll_to":           return handleScrollTo(action)
      case "send_keys": {
        const keys = action.keys as string
        // `act <ref> --keys` names its target; bare `keys` goes to the focused element.
        const named = action.ref !== undefined || action.index !== undefined
        const el = named ? resolveElement(action.index as number | undefined, action.ref as string | undefined) as HTMLElement | null : null
        if (named && !el) return staleElementError(action, "sent keys to")
        el?.focus()
        const target = el || document.activeElement || document.body
        dispatchKeySequence(target, keys)
        return { success: true }
      }
      case "wait":                return handleWait(action)
      case "wait_for":            return handleWaitFor(action)
      case "extract_text":        return handleExtractText(action)
      case "extract_markdown":    return handleExtractMarkdown(action)
      case "extract_html":        return handleExtractHtml(action)
      case "focus":               return handleFocus(action)
      case "blur":                return handleBlur(action)
      case "hover":               return handleHover(action)
      case "query":               return handleQuery(action)
      case "query_one":           return handleQueryOne(action)
      case "attr_get":            return handleAttrGet(action)
      case "attr_set":            return handleAttrSet(action)
      case "style_get":           return handleStyleGet(action)
      case "forms":               return handleForms(action)
      case "links":               return handleLinks(action)
      case "images":              return handleImages(action)
      case "meta":                return handleMeta(action)
      case "storage_read":        return handleStorageRead(action)
      case "storage_write":       return handleStorageWrite(action)
      case "storage_delete":      return handleStorageDelete(action)
      case "clipboard_read":      return handleClipboardRead(action)
      case "clipboard_write":     return handleClipboardWrite(action)
      case "selection_get":       return handleSelectionGet(action)
      case "selection_set":       return handleSelectionSet(action)
      case "rect":                return handleRect(action)
      case "exists":              return handleExists(action)
      case "count":               return handleCount(action)
      case "table_data":          return handleTableData(action)
      case "page_info":           return handlePageInfo(action)
      case "painted_frames":      return handlePaintedFrames(action)
      case "get_a11y_tree": {
        const FULL_DEPTH = 15 // what act, open and read ask for
        const maxDepth = (action.depth as number) || FULL_DEPTH
        const filter = (action.filter as string) || "interactive"
        const maxChars = (action.maxChars as number) || 50000
        const includeStyle = action.includeStyle === true
        const treeFormat: "verbose" | "compact" = action.treeFormat === "compact" ? "compact" : "verbose"
        const wantsTarget = action.index !== undefined || action.ref !== undefined
        pruneStaleRefs()
        const root = wantsTarget
          ? resolveElement(action.index as number | undefined, action.ref as string | undefined)
          : document.body
        if (wantsTarget && !root) return staleElementError(action, "read")
        const treeOutput = buildA11yTree(root || document.body, 0, maxDepth, filter, includeStyle, treeFormat, { viewport: action.viewport === true })
        const truncated = treeOutput.length > maxChars
          ? treeOutput.slice(0, maxChars) + `\n... (tree truncated at ${maxChars} chars: pass --viewport for what is on screen, scope with 'read e<ref>', or raise INTERCEPTOR_TREE_MAX_CHARS)`
          : treeOutput
        // What the next `act` compares with: the page as `act` reads it, at full
        // depth and without styles, whatever this read printed. So a control
        // that a shallow read left out is not new later, one revealed below its
        // depth is, and one that only changed color is not.
        const draw = (format: string) =>
          buildA11yTree(document.body, 0, FULL_DEPTH, filter, false, format === "compact" ? "compact" : "verbose", { viewport: action.viewport === true })
        const remembered = wantsTarget || (maxDepth === FULL_DEPTH && !includeStyle) ? treeOutput : draw(treeFormat)
        // A tree read is a state read: refs are fresh again. After the draw
        // above, which hands out refs that the snapshot must know.
        setDomDirty(false)
        cacheSnapshot()
        // Ref lines new since the previous whole-page read of the same scope,
        // so `act` can report a revealed control without printing the whole
        // tree. Null when there is no comparable read.
        const treeAdded = wantsTarget ? null : newTreeLines(`${filter}|${action.viewport === true}`, treeFormat, remembered, draw)
        return { success: true, data: truncated, ...(treeAdded ? { treeAdded } : {}) }
      }
      case "diff": {
        // Text first: it is compared even when no element changed (the DOM
        // observer does not see text-node edits).
        // Always compare elements: a checkbox tick, a typed value or an
        // aria-expanded toggle adds no child node, so the old dirty-flag
        // short-circuit reported them as no change.
        const textDiff = computeTextDiff() ?? {}
        const diffResult = computeSnapshotDiff()
        if (diffResult.success && typeof diffResult.data === "string") {
          const lines = diffResult.data === "no changes" ? [] : (diffResult.data as string).split("\n")
          const added = lines.filter(l => l.startsWith("+ "))
          const removed = lines.filter(l => l.startsWith("- "))
          const changed = lines.filter(l => l.startsWith("~ "))
          return { success: true, data: { changes: lines.length, added, removed, changed, total: lines.length, ...textDiff } }
        }
        return diffResult
      }
      case "find_element":        return handleFindElement(action)
      case "dom_screenshot":      return handleDomScreenshot(action as Parameters<typeof handleDomScreenshot>[0])
      case "modals":              return handleModals(action)
      case "panels":              return handlePanels(action)
      case "click_at":            return handleClickAt(action)
      case "what_at":             return handleWhatAt(action)
      case "regions":             return handleRegions(action)
      case "get_focus":           return handleGetFocus(action)
      case "semantic_resolve":    return handleSemanticResolve(action)
      case "find_and_click":      return handleFindAndClick(action)
      case "find_and_type":       return handleFindAndType(action)
      case "find_and_check":      return handleFindAndCheck(action)
      case "scene_list":
      case "scene_click":
      case "scene_dblclick":
      case "scene_select":
      case "scene_hit":
      case "scene_selected":
      case "scene_text":
      case "scene_insert":
      case "scene_cursor_to":
      case "scene_cursor":
      case "scene_slide_list":
      case "scene_slide_goto":
      case "scene_slide_current":
      case "scene_notes":
      case "scene_render":
      case "scene_zoom":
      case "scene_profile":
        return await handleCanvasAction(action)
      case "wait_stable":         return handleWaitStable(action)
      case "late_timers":         return handleLateTimers()
      case "dom_quiet":           return handleDomQuiet(action)
      case "condition_check":     return handleConditionCheck(action)
      case "input_watch":         return handleInputWatch(action)
      case "input_watch_read":    return handleInputWatchRead()
      case "batch": {
        const actions = action.actions as Array<Action>
        if (!actions || !Array.isArray(actions)) return { success: false, error: "batch requires actions array" }
        if (actions.length > 100) return { success: false, error: "batch limited to 100 sub-actions" }
        const stopOnError = !!(action.stopOnError)
        const batchTimeout = (action.timeout as number) || 30000
        const batchStart = Date.now()
        const results: Array<{ action: string; success: boolean; data?: unknown; error?: string; warning?: string }> = []
        for (const subAction of actions) {
          if (Date.now() - batchStart > batchTimeout) {
            results.push({ action: subAction.type, success: false, error: "batch timeout exceeded" })
            break
          }
          try {
            const subResult = await executeAction(subAction)
            results.push({ action: subAction.type, success: subResult.success, data: subResult.data, error: subResult.error, warning: subResult.warning })
            if (!subResult.success && stopOnError) break
          } catch (err) {
            results.push({ action: subAction.type, success: false, error: (err as Error).message })
            if (stopOnError) break
          }
        }
        return { success: true, data: { results, elapsed: Date.now() - batchStart } }
      }
      case "evaluate":
        return { success: false, error: "evaluate is handled by background script — this should not be reached" }
      default:
        return { success: false, error: `unknown action type: ${action.type}` }
    }
  } catch (err) {
    return { success: false, error: (err as Error).message }
  }
}

// --- SW Keepalive Heartbeat (leader-elected, zero network) ---
let _swKeepaliveLeader = true
if (!__interceptorContentAlreadyLoaded) setInterval(() => {
  if (!_swKeepaliveLeader) return
  try {
    chrome.runtime.sendMessage({ type: "sw_keepalive" })
      .then((resp: { leader?: boolean } | undefined) => {
        if (resp && resp.leader === false) _swKeepaliveLeader = false
      })
      .catch(() => {})
  } catch {}
}, 25_000)
