import { dispatchKeySequence, resolveElement, staleElementError } from "../input-simulation"
import { assignInteractiveRefs, getShadowRoot } from "../element-discovery"
import { getOrAssignRef } from "../ref-registry"
import { getAccessibleName, lineName } from "../a11y-tree"
import { isSensitive, markSensitive } from "../sensitive"
import { markDocumentEdited } from "../document-edits"
import { findBestMatch } from "../semantic-match"
import { targetOf } from "./click"

type Action = { type: string; [key: string]: unknown }
type ActionResult = { success: boolean; error?: string; warning?: string; data?: unknown; delivered?: boolean }

/**
 * A field whose form an agent most likely wants to submit next: a search box,
 * or any field in a form that has a submit control. Feeds the act --submit
 * hint; agents used --submit 0 times in 126 commands.
 */
export function isSubmittableField(el: HTMLInputElement | HTMLTextAreaElement): boolean {
  if (el.tagName === "TEXTAREA") return false
  const type = (el.getAttribute("type") || "text").toLowerCase()
  if (type === "search" || el.getAttribute("role") === "searchbox") return true
  const form = el.form
  if (!form) return false
  if (form.getAttribute("role") === "search") return true
  return !!form.querySelector("button:not([type]), button[type=submit], input[type=submit], input[type=image]")
}

/** The run of one-character boxes that starts at `el`: a code form with one input per digit. */
function codeBoxes(el: HTMLInputElement, count: number): HTMLInputElement[] {
  const root = el.form ?? (el.getRootNode() as Document | ShadowRoot)
  const inputs = Array.from(root.querySelectorAll("input")).filter((i) => i.type !== "hidden" && !i.disabled)
  const run = inputs.slice(inputs.indexOf(el), inputs.indexOf(el) + count)
  return run.every((i) => i.maxLength === 1) ? run : []
}

export async function handleInputText(action: Action): Promise<ActionResult> {
  const el = resolveElement(action.index as number | undefined, action.ref as string | undefined) as HTMLElement | null
  if (!el) return staleElementError(action, "typed")
  if (el.tagName === "SELECT") {
    if (action.sensitive === true) return { success: false, error: "credential delivery requires a text field" }
    return handleSelectOption({ ...action, value: action.text })
  }
  // issue #244: a vault delivery marks the field so the monitor masks its value.
  if (action.sensitive === true || isSensitive(el)) markSensitive(el)
  el.focus()
  const text = action.text as string
  const tag = el.tagName
  const isContentEditable = el.getAttribute("contenteditable") === "true" || el.isContentEditable
  const isStandardInput = tag === "INPUT" || tag === "TEXTAREA"

  if (isStandardInput) {
    const inputEl = el as HTMLInputElement | HTMLTextAreaElement
    // The value setter ignores maxlength, so a vault value sent to one box of a
    // split code field would all land in that box.
    if (action.sensitive === true && tag === "INPUT" && inputEl.maxLength === 1 && text.length > 1) {
      const boxes = codeBoxes(inputEl as HTMLInputElement, text.length)
      if (boxes.length !== text.length) return { success: false, error: `this box takes one character and is not the first of ${text.length} boxes; nothing was typed` }
      for (const [i, box] of boxes.entries()) {
        const typed = await handleInputText({ type: "input_text", ref: getOrAssignRef(box), text: text[i], clear: true, sensitive: true })
        if (!typed.success) return typed
      }
      return { success: true, data: { typed: true, elementType: "input", method: "nativeSetter", boxes: boxes.length } }
    }
    if (action.clear) {
      inputEl.value = ""
      inputEl.dispatchEvent(new Event("input", { bubbles: true }))
    }
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
      "value"
    )?.set
    if (nativeInputValueSetter) {
      nativeInputValueSetter.call(inputEl, (action.clear ? "" : inputEl.value) + text)
    } else {
      inputEl.value = (action.clear ? "" : inputEl.value) + text
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }))
    inputEl.dispatchEvent(new Event("change", { bubbles: true }))
    markDocumentEdited()
    return { success: true, data: { typed: true, elementType: "input", method: "nativeSetter", ...(isSubmittableField(inputEl) ? { submittable: true } : {}) } }
  }

  if (isContentEditable) {
    if (action.clear) {
      document.execCommand("selectAll", false)
      document.execCommand("delete", false)
    } else {
      // --append: focus() leaves the caret at the start of an editor with no
      // selection inside it, so the text was prepended.
      const selection = window.getSelection()
      if (selection) {
        const range = document.createRange()
        range.selectNodeContents(el)
        range.collapse(false)
        selection.removeAllRanges()
        selection.addRange(range)
      }
    }
    if (document.execCommand("insertText", false, text)) markDocumentEdited()
    el.dispatchEvent(new Event("input", { bubbles: true }))
    return { success: true, data: { typed: true, elementType: "contenteditable", method: "execCommand" } }
  }

  const shadowRoot = getShadowRoot(el)
  if (shadowRoot) {
    const innerInput = shadowRoot.querySelector("input, textarea, [contenteditable='true']") as HTMLElement | null
    if (innerInput) {
      return handleInputText({ type: "input_text", ref: getOrAssignRef(innerInput), text, clear: action.clear, sensitive: action.sensitive })
    }
  }

  const role = el.getAttribute("role")
  if (role === "textbox" || role === "combobox") {
    if (action.clear) {
      el.textContent = ""
    }
    el.textContent = (action.clear ? "" : (el.textContent || "")) + text
    markDocumentEdited()
    el.dispatchEvent(new Event("input", { bubbles: true }))
    return { success: true, data: { typed: true, elementType: `role=${role}`, method: "textContent" } }
  }

  return { success: false, error: `element is <${tag.toLowerCase()}${isContentEditable ? " contenteditable" : ""}> — unsupported input type` }
}

/** Fields in which Enter sends the form. */
export const ENTER_SENDS = new Set(["text", "search", "tel", "url", "email", "password", "date", "month", "week", "time", "datetime-local", "number"])

/** The field an action names, and the form it is in. */
function fieldInForm(action: Action): { el: Element; form: HTMLFormElement } | ActionResult {
  const semantic = action.semantic as { role?: unknown; name?: unknown } | undefined
  let el: Element | null
  if (semantic) {
    const role = typeof semantic.role === "string" ? semantic.role.trim().toLowerCase() : ""
    if (!role || role === "text" || typeof semantic.name !== "string" || !semantic.name.trim()) {
      return { success: false, delivered: false, error: "submitting by name requires an exact role and name" }
    }
    assignInteractiveRefs()
    const match = findBestMatch(semantic.name, role, undefined, true)
    if (!match) return { success: false, delivered: false, error: "no control has that exact role and name; nothing was submitted" }
    if ("error" in match) return match
    el = match.element
  } else {
    el = resolveElement(action.index as number | undefined, action.ref as string | undefined)
  }
  if (!el) return staleElementError(action, "submitted")
  const form = (el as HTMLInputElement).form ?? el.closest("form")
  if (!form) {
    return { success: false, error: "this element is not inside a form, so there is nothing to submit; click the page's search or submit button instead (or use --keys Enter --trusted)" }
  }
  return { el, form }
}

/**
 * The button Enter presses: the first submit button in tree order whose form is this one. form.elements leaves out image
 * buttons, and a button can sit outside the form through its form attribute.
 */
function defaultButton(form: HTMLFormElement, root: ParentNode): HTMLButtonElement | HTMLInputElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input[type=submit], input[type=image]")).find(e => e.form === form && (e.type === "submit" || e.type === "image"))
}

/** All that a page's listeners do at once on a key, up to the next task. */
async function untilNextTask(): Promise<void> {
  const { port1, port2 } = new MessageChannel()
  await new Promise<void>(resolve => { port1.onmessage = () => resolve(); port2.postMessage(null) })
  port1.close()
  port2.close()
}

/**
 * An Enter that the form refused, for a replay: the key, and then the form's own check, as the browser does it. It never
 * sends the form. One that would be sent by now does not get the key either, since a page can send on that by itself.
 */
export async function handleValidateForm(action: Action): Promise<ActionResult> {
  const found = fieldInForm(action)
  if ("success" in found) return found
  const { el, form } = found, root = form.getRootNode() as Document | ShadowRoot
  if (!(el instanceof HTMLInputElement) || el.form !== form || !ENTER_SENDS.has(el.type) || el.matches(":disabled")) {
    return { success: false, delivered: false, error: "--validate requires an enabled field in which Enter sends the form" }
  }
  const refused = () => form.noValidate || defaultButton(form, root)?.formNoValidate ? []
    : (Array.from(form.elements) as HTMLInputElement[]).filter(e => e.willValidate && !e.validity.valid)
  if (!refused().length) return { success: true, data: { pressed: false, refused: [] } }
  const scope = root === form.ownerDocument ? form.ownerDocument.defaultView ?? root : root
  let checked = false
  const hold = (event: Event) => {
    if (event.type === "invalid") checked ||= (event.target as HTMLInputElement | null)?.form === form
    else if (event.target === form) { event.preventDefault(); event.stopImmediatePropagation() }
  }
  for (const type of ["submit", "invalid"]) scope.addEventListener(type, hold, true)
  try {
    el.focus()
    const uncancelled = dispatchKeySequence(el, "Enter")
    await untilNextTask()
    const fields = uncancelled ? refused() : []
    if (fields.length && !checked) form.reportValidity()
    const more = Math.max(fields.length - 10, 0)
    return { success: true, data: { pressed: true, ...(more ? { more } : {}), refused: fields.slice(0, 10).map(e => ({ name: lineName(getAccessibleName(e)).slice(0, 80) || e.name || e.type, message: e.validationMessage.slice(0, 200) })) } }
  } finally {
    for (const type of ["submit", "invalid"]) scope.removeEventListener(type, hold, true)
  }
}

/**
 * Submit the form that holds a field, the way the
 * browser's own Enter would (implicit submission clicks the default button).
 * With `keys` the page gets the Enter first, and then what the browser does with one of its own: it presses the form's
 * button, or sends a form without one that has a single field. A page that sent the form on the key is not sent again.
 */
export async function handleSubmitForm(action: Action): Promise<ActionResult> {
  const semantic = action.semantic
  const found = fieldInForm(action)
  if ("success" in found) return found
  const { el, form } = found
  const enter = action.keys === "Enter"
  const root = form.getRootNode() as Document | ShadowRoot
  if (enter) {
    if (!(el instanceof HTMLInputElement) || el.form !== form || !["text", "search"].includes(el.type) || el.matches(":disabled")) {
      return { success: false, delivered: false, error: "recorded form Enter requires an enabled text or search field" }
    }
    const button = defaultButton(form, root)
    let attempted = false, pressed = false
    let invalid = false
    const scope = root === form.ownerDocument ? form.ownerDocument.defaultView ?? root : root
    const observe = (event: Event) => {
      if (event.type === "click") {
        // A page can press its own button on the key. Then it is not pressed again, whether a submit follows or not.
        pressed ||= !!button?.contains(event.target as Node)
      } else if (event.target === form) {
        // WebKit can submit during synthetic keypress, even after a key listener submitted.
        if (event.type === "submit" && attempted) {
          event.preventDefault()
          event.stopImmediatePropagation()
        }
        attempted = true
      } else if (event.type === "invalid" && (event.target as HTMLInputElement | null)?.form === form) {
        invalid = true
      }
    }
    const events = ["submit", "formdata", "invalid", "click"]
    for (const type of events) scope.addEventListener(type, observe, true)
    try {
      el.focus()
      if (el.form !== form || root.activeElement !== el) {
        return { success: false, delivered: false, error: "the recorded form field could not be focused" }
      }
      const uncancelled = dispatchKeySequence(el, "Enter")
      // A key listener can queue microtasks that submit before the next task.
      await untilNextTask()
      if (!uncancelled || attempted || pressed) return { success: true }
      if (invalid) return { success: false, error: "the form did not pass its own validation" }
    } finally {
      for (const type of events) scope.removeEventListener(type, observe, true)
    }
    if (el.form !== form || root.activeElement !== el || el.matches(":disabled") || !["text", "search"].includes(el.type)) return { success: true }
  }
  const submitter = defaultButton(form, enter ? root : form.ownerDocument)
  if (enter && !submitter && Array.from(form.elements).some(field => field !== el && field instanceof HTMLInputElement && ENTER_SENDS.has(field.type))) {
    return { success: false, error: "Enter was pressed, but it does not send this form: the form has more than one field and no submit button. Nothing was sent; use --submit without --keys to send it" }
  }
  if (submitter?.matches(":disabled")) {
    return { success: false, error: "the form's submit button is disabled, so Enter would not submit it; read the page for what it is waiting on" }
  }
  if (!form.noValidate && !submitter?.formNoValidate && !form.checkValidity()) {
    const invalid = Array.from(form.elements).find(e => (e as HTMLInputElement).validity && !(e as HTMLInputElement).validity.valid) as HTMLInputElement | undefined
    return { success: false, error: `the form did not pass its own validation${invalid ? `: ${invalid.validationMessage || "a field is invalid"}` : ""}` }
  }
  if (submitter) submitter.click()
  else if (typeof HTMLFormElement.prototype.requestSubmit === "function") HTMLFormElement.prototype.requestSubmit.call(form)
  else if (semantic || enter) return { success: false, delivered: false, error: "this browser cannot submit the form with its submit handlers" }
  else form.submit()
  return { success: true, data: { submitted: true, action: form.getAttribute("action") ?? "", method: (form.getAttribute("method") || "get").toLowerCase(), submitter: submitter ? (submitter.value || submitter.textContent || "").trim() : null } }
}

/** One choice, or with `select_options` exactly these in a list that takes several. */
export async function handleSelectOption(action: Action): Promise<ActionResult> {
  const found = targetOf(action, "selected")
  if (!(found instanceof Element)) return found
  const el = found as HTMLSelectElement
  if (el.tagName !== "SELECT") return { success: false, error: "select requires a native <select>; use click/read for a custom dropdown" }
  const values: unknown = action.type === "select_options" ? action.values : [action.value]
  if (!Array.isArray(values) || !values.length || values.some(v => typeof v !== "string")) return { success: false, error: "select requires an option value or label" }
  if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") return { success: false, error: "select is disabled" }
  if (values.length > 1 && !el.multiple) return { success: false, delivered: false, error: `this list takes one choice, and ${values.length} were given; nothing was changed. Quote a choice of several words` }
  const options = Array.from(el.options)
  const chosen = new Set<HTMLOptionElement>()
  for (const value of values) {
    const exact = options.find(option => option.value === value)
    const labels = exact ? [] : options.filter(option => option.label === value)
    const option = exact || (labels.length === 1 ? labels[0] : undefined)
    if (!option) return {
      success: false,
      error: (labels.length > 1 ? "option label is ambiguous; use its exact value" : "no matching option; use an exact value or unique label") +
        `${values.length > 1 ? ` (${JSON.stringify(String(value).slice(0, 160))}); nothing was changed` : ""}. Available options: ${JSON.stringify(options.slice(0, 30).map(o => ({ value: o.value.slice(0, 160), label: o.label.slice(0, 160) })))}${options.length > 30 ? " (first 30)" : ""}`,
      data: { options: options.slice(0, 30).map(o => ({ value: o.value.slice(0, 160), label: o.label.slice(0, 160), disabled: o.matches(":disabled") })), total: options.length, truncated: options.length > 30 }
    }
    if (option.matches(":disabled")) return { success: false, error: "option or its optgroup is disabled" }
    chosen.add(option)
  }
  const said = Array.from(chosen, o => ({ value: o.value, label: o.label }))
  const data = values.length > 1 ? { chosen: said } : said[0]
  const previous = Array.from(el.selectedOptions)
  const asWanted = () => el.selectedOptions.length === chosen.size && Array.from(el.selectedOptions).every(o => chosen.has(o))
  if (asWanted()) return { success: true, data: { ...data, changed: false } }
  if (values.length > 1) for (const option of options) option.selected = chosen.has(option)
  else el.selectedIndex = options.indexOf([...chosen][0])
  el.dispatchEvent(new Event("input", { bubbles: true }))
  el.dispatchEvent(new Event("change", { bubbles: true }))
  await Promise.resolve()
  if (!el.isConnected || !asWanted()) {
    if (!el.isConnected || el.selectedOptions.length !== previous.length || previous.some(o => !o.selected)) markDocumentEdited()
    return { success: false, error: "page did not retain the selected option; read the dropdown before retrying" }
  }
  markDocumentEdited()
  return { success: true, data: { ...data, changed: true } }
}

export async function handleCheck(action: Action): Promise<ActionResult> {
  const el = resolveElement(action.index as number | undefined, action.ref as string | undefined) as HTMLInputElement | null
  if (!el) return staleElementError(action, "toggled")
  // Setting .checked on anything else makes up a property and changes nothing.
  if (el.tagName !== "INPUT" || (el.type !== "checkbox" && el.type !== "radio")) {
    return { success: false, delivered: false, error: "check sets native checkboxes and radio buttons only; nothing was changed. Click this control instead: interceptor act <ref>" }
  }
  const target = action.checked !== undefined ? !!(action.checked) : !el.checked
  if (el.checked !== target) {
    el.checked = target
    if (el.checked === target) markDocumentEdited()
    el.dispatchEvent(new Event("change", { bubbles: true }))
    el.dispatchEvent(new Event("input", { bubbles: true }))
  }
  return { success: true, data: { checked: el.checked } }
}
