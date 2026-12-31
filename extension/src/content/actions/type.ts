import { dispatchKeySequence, resolveElement, staleElementError, waitForMutation } from "../input-simulation"
import { assignInteractiveRefs, getShadowRoot, isVisible, walkWithShadow } from "../element-discovery"
import { getOrAssignRef } from "../ref-registry"
import { getAccessibleName, lineName } from "../a11y-tree"
import { isSensitive, markSensitive, textBoxVisible } from "../sensitive"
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

/** What an element is in, from the closest on, out of shadow roots too. */
function around(el: Element): Element[] {
  const all: Element[] = []
  for (let up: Element | null = el; (up = up.parentElement ?? (up.getRootNode() as ShadowRoot).host ?? null);) all.push(up)
  return all
}

/** Laid out, and not parked outside the page, where a trap for robots may be. One that was scrolled out of sight is not parked. */
function laidOut(i: Element): boolean {
  if (!isVisible(i)) return false
  const { right, bottom } = i.getBoundingClientRect(), left = right + scrollX, top = bottom + scrollY
  if (left > 0 && top > 0) return true
  const scrolled = around(i).filter((up) => up !== document.scrollingElement), by = (way: "scrollLeft" | "scrollTop") => scrolled.reduce((sum, up) => sum + up[way], 0)
  return left + by("scrollLeft") > 0 && top + by("scrollTop") > 0
}

/** The inputs of the form that `el` is in, or of none, in page order and inside components too. */
function siblings(el: HTMLInputElement): HTMLInputElement[] {
  const found: HTMLInputElement[] = []
  walkWithShadow(document, (i) => { if (i.tagName === "INPUT" && (i as HTMLInputElement).type !== "hidden" && (i as HTMLInputElement).form === el.form) found.push(i as HTMLInputElement) })
  return found
}

/**
 * The boxes with maxlength=1 around `el`, chosen in four ways, the strict one first: seen and enabled; locked ones too,
 * which wait for their turn; transparent ones too; and at last those that are not displayed yet.
 * The boxes of one component belong together. Only a box that is alone in its component has its neighbors in others.
 */
function singleRuns(el: HTMLInputElement): HTMLInputElement[][] {
  const near = siblings(el), own = near.filter((i) => i.getRootNode() === el.getRootNode()), all = own.filter((i) => i.maxLength === 1).length > 1 ? own : near
  const laid = laidOut(el), clear = textBoxVisible(el), shown = (i: HTMLInputElement) => laidOut(i) === laid
  const later = (i: HTMLInputElement) => !isVisible(i) && getComputedStyle(i).visibility !== "hidden"
  const ways = [(i: HTMLInputElement) => shown(i) && textBoxVisible(i) === clear && !i.matches(":disabled"), (i: HTMLInputElement) => shown(i) && textBoxVisible(i) === clear, shown, (i: HTMLInputElement) => shown(i) || later(i)]
  return ways.map((fits) => {
    const some = all.filter((i) => i === el || fits(i)), at = some.indexOf(el), end = some.findIndex((i, k) => k > at && i.maxLength !== 1)
    return some.slice(some.findLastIndex((i, k) => k < at && i.maxLength !== 1) + 1, end === -1 ? undefined : end)
  })
}

const SAYS_DIGIT = /\b(digit|ziffer|stelle|chiffre|cifra|d[ií]gito|cijfer)\b|цифр|位|桁|자리/i
/** "4-digit" says how long a value is, and not which of the digits this is. */
const LENGTH = /\p{Nd}+[-\u2010-\u2013] ?(digit|ziffer|stell|chiffre|cifra|d[ií]gito|cijfer|цифр)\p{L}*/giu
/** Names of one row: every one says "digit", or they are the same once their numbers are left out. */
const alikeNames = (names: string[]) => names.every((name) => SAYS_DIGIT.test(name)) || new Set(names.map((name) => name.replace(/\p{Nd}+/gu, ""))).size === 1
const counts = (names: string[]) => names.every((name) => SAYS_DIGIT.test(name)) || (alikeNames(names) && /\p{Nd}/u.test(names[0]))

/** A field that says itself that it wants more than one digit. */
function wantsMore(i: HTMLInputElement): boolean {
  if (i.minLength > 1 || Number(i.min) > 9 || Number(i.max) > 9) return true
  try { return !!i.pattern && ![..."0123456789"].some((digit) => new RegExp(`^(?:${i.pattern})$`, "v").test(digit)) } catch { return false }
}

/**
 * The inputs beside `el` that look like it and stand on its line, `el` among them. `boxes`: they take one character each,
 * and `sure`: they say so themselves. `wide`: wider than one character needs, without a limit and with names that are alike.
 * `split`: how many there are when a narrow window broke the row into lines.
 */
function rowOf(el: HTMLInputElement): { row: HTMLInputElement[]; alike: boolean; boxes: boolean; sure: boolean; wide: boolean; split: number } {
  const laid = laidOut(el), clear = textBoxVisible(el), all = siblings(el).filter((i) => laidOut(i) === laid && textBoxVisible(i) === clear)
  const { offsetWidth: w, offsetHeight: h } = el, { top } = el.getBoundingClientRect()
  const same = (i: HTMLInputElement) => i.type === el.type && Math.abs(i.offsetWidth - w) <= w * 0.15 && Math.abs(i.offsetHeight - h) <= h * 0.15
  const run = (fits: (i: HTMLInputElement) => boolean) => {
    let first = all.indexOf(el), end = first + 1
    while (first > 0 && fits(all[first - 1])) first--
    while (end < all.length && fits(all[end])) end++
    return all.slice(first, end)
  }
  const fieldOf = (i: HTMLInputElement) => (i.name || i.id).replace(LENGTH, ""), nameOf = (i: HTMLInputElement) => getAccessibleName(i).replace(LENGTH, "") || fieldOf(i)
  const row = run((i) => same(i) && Math.abs(i.getBoundingClientRect().top - top) < h / 2), names = row.map(nameOf), alike = alikeNames(names)
  // Sure: with maxlength=1 or a pattern for one digit. The first may have room for a pasted code.
  const single = (i: HTMLInputElement) => i.maxLength === 1 || /^\^?(\\d|\[0-9\]|\[\\d\])(\{1\})?\$?$/.test(i.pattern)
  const sure = row.every((i) => single(i) || i === el && i.maxLength > 1)
  const own = row.some((i) => (i.maxLength !== 1 && wantsMore(i)) || /\bcc-/.test(i.autocomplete))
  const narrow = !own && w <= h * (el.maxLength > 1 ? 1.2 : 1.5), wide = !own && w > h * 1.5 && el.maxLength < 0 && alike
  // No code has two or three digits: so few fields are fields of their own, like MM, YY and CVC, or a PIN and its repeat.
  const boxes = !own && row.length > 3 && (sure || narrow || (wide && (counts(names) || counts(row.map(fieldOf)))))
  const lines = narrow && (row.length === 2 || row.length === 3) ? run(same) : []
  return { row, alike, boxes, sure, wide, split: lines.length > 3 && alikeNames(lines.map(nameOf)) ? lines.length : 0 }
}

/** How many boxes for one character each stand in the row of this field; 0 when it is not in one. */
export function codeRowSize(el: Element): number {
  if (el.tagName !== "INPUT") return 0
  const box = el as HTMLInputElement
  if (box.maxLength === 1) {
    return singleRuns(box).find((run) => run.length > 1)?.length ?? 0
  }
  const { row, alike, boxes, sure, split } = rowOf(box)
  return boxes && (alike || (row[0] === box && (sure || box.maxLength < row.length))) ? row.length : split
}

/**
 * The boxes that take `text` one character each, beginning at `el`. Undefined for a field that takes all of it, and an
 * error where neither is sure. Only a value of 4 to 8 digits is spread over boxes that do not say maxlength=1 themselves.
 */
function codeBoxes(el: HTMLInputElement, text: string): HTMLInputElement[] | { error: string } | undefined {
  const n = text.length
  if (el.maxLength === 1 && n > 1) {
    const laid = laidOut(el)
    for (const run of singleRuns(el).map((it) => it.slice(it.indexOf(el)).slice(0, n))) {
      // One that is not displayed waits for its turn behind the others. Between them it is a trap for robots.
      if (run.length === n && !run.some((i, k) => k > 0 && laidOut(i) === laid && laidOut(run[k - 1]) !== laid)) return run
    }
    return { error: `this box takes one character and is not the first of ${n} boxes; nothing was typed` }
  }
  if (!/^\d{4,8}$/.test(text)) return undefined
  const { row, alike, boxes, sure, wide, split } = rowOf(el), here = row.indexOf(el)
  // A field with a name of its own takes all of it when it says that there is room.
  if (boxes && row.length === n && here === 0 && (sure || alike || el.maxLength < n)) return row
  const unclear = split === n || (alike && boxes && el.offsetWidth <= el.offsetHeight * 1.5) || (wide && row.length === n)
  if (!unclear && (el.maxLength < 0 || el.maxLength >= n)) return undefined
  return { error: `${row.length === 1 ? `this field takes ${el.maxLength} characters, and the value has ${n}` : `this is box ${here + 1} of ${row.length} that look alike, and it is not clear which of them take the ${n} digits`}; nothing was typed. Name the first box of a row with one box for each digit, or the field that takes the whole value` }
}

/** One character in each box. The page may lock the next box, draw its boxes anew, or not keep what it got. */
async function typeOneEach(boxes: HTMLInputElement[], text: string): Promise<ActionResult> {
  const laid = laidOut(boxes[0])
  let typed = 0, cleared = 0
  // A page may show another sign for the character, or keep an invisible mark beside it. Another letter or digit is wrong.
  const left = (box: HTMLInputElement) => [...box.value.replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "")]
  const shows = (box: HTMLInputElement, k: number) => {
    const [only, more] = left(box)
    return box.value === text[k] || (!!only && !more && (only.toLowerCase() === text[k].toLowerCase() || !/[a-z0-9]/i.test(only)))
  }
  const right = (box: HTMLInputElement, k: number) => box.isConnected && shows(box, k)
  const wrong = (box: HTMLInputElement, k: number) => box.isConnected && left(box).length > 0 && !shows(box, k)
  // Boxes that are drawn anew are looked for in the closest element around them, at their old places, and nowhere else.
  const holder = around(boxes[0]).find((el) => boxes.every((box) => around(box).includes(el)))!
  const inside = () => {
    const found: HTMLInputElement[] = [], own = getShadowRoot(holder)
    for (const root of own ? [own, holder] : [holder]) walkWithShadow(root, (i) => { if (i.tagName === "INPUT") found.push(i as HTMLInputElement) })
    return found
  }
  // Numbers are left out, except from a name that is nothing else.
  const names = (i: HTMLInputElement) => [getAccessibleName(i), i.name].map((name) => name.replace(/\p{Nd}+/gu, "") || name)
  const before = inside(), places = boxes.map((box) => before.indexOf(box)), was = boxes.map((box) => ({ type: box.type, names: names(box) }))
  // It takes one character as before, or has its label or its field name, or has neither as before.
  const again = (it: HTMLInputElement, { type, names: had }: typeof was[0]) => it.type === type && (it.maxLength === 1 || names(it).some((name, n) => name && name === had[n]) || !(names(it).join("") || had.join("")))
  const find = () => {
    if (!holder.isConnected || boxes.every((box) => box.isConnected)) return
    const now = inside()
    // A new input does not know that what it shows of the code is secret, a box or not.
    for (const it of now) {
      const shown = left(it).join("")
      if (shown && !before.includes(it) && text.slice(0, typed).includes(shown)) markSensitive(it)
    }
    if (now.length !== before.length) return
    const there = places.map((at) => now[at]), next = boxes.map((box, k) => box.isConnected || !again(there[k], was[k]) ? box : there[k])
    // Other fields in their place hold something else.
    if (!next.slice(0, typed).some(wrong)) boxes = next
    there.forEach((it, k) => { if (it === boxes[k] || (k < typed && shows(it, k))) markSensitive(it) })
  }
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
  /** False when the page took the box away as it got the focus, or drew one that cannot be filled. Nothing was typed then. */
  const put = async (k: number, value: string): Promise<boolean> => {
    let el = boxes[k]
    markSensitive(el)
    el.focus()
    // Chrome sends no focus events in a tab that is not in front, and some components learn from them which box is meant.
    if (!document.hasFocus()) for (const name of ["focus", "focusin"]) el.dispatchEvent(new FocusEvent(name, { bubbles: name === "focusin", composed: true }))
    find()
    if (!el.isConnected) {
      if (!ready(k)) return false
      el = boxes[k]
    }
    setValue.call(el, value)
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
    markDocumentEdited()
    await untilNextTask()
    if (value) typed++
    else cleared++
    find()
    return true
  }
  const stopped = (why: string): ActionResult => ({ success: false, ...(typed ? {} : { delivered: false }), error: `${why}; ${typed ? `${typed} of ${text.length} characters were typed. Read the page and clear the boxes before another try` : cleared ? "old characters were cleared, and no character was typed. Read the page before another try" : "nothing was typed"}` })
  const redrawn = "the page drew its boxes anew or took them away", unkept = (some: HTMLInputElement[]) => `the page did not keep one character in each box (${some.filter(right).length} of ${some.length} are right)`
  const single = boxes.every((box) => box.maxLength === 1)
  const ready = (k: number) => boxes[k].isConnected && !boxes[k].matches(":disabled") && (!laid || laidOut(boxes[k]))
  // What an earlier try left goes first, and only that: some components count an emptied empty box as a character.
  for (const k of boxes.keys()) if (boxes[k].value && ready(k)) await put(k, "")
  for (const k of [...text].keys()) {
    for (const end = Date.now() + 2000; !ready(k) && holder.isConnected && Date.now() < end; find()) await waitForMutation(100)
    if (!ready(k)) return stopped(boxes[k].isConnected ? `box ${k + 1} of ${boxes.length} is locked` : redrawn)
    if (!(await put(k, text[k]))) return stopped(redrawn)
    if (typed === text.length) break
    // A page may take a digit out of its box, or show it a moment later. Where the boxes do not say that they take one
    // character each, a box that stays empty says that they are none.
    const kept = boxes.slice(0, typed)
    if (single ? kept.some(wrong) : !kept.every(right)) return stopped(kept.some((box) => !box.isConnected) ? redrawn : unkept(kept))
  }
  for (const end = Date.now() + 500; !boxes.every(right) && boxes.some((box) => box.isConnected) && Date.now() < end; find()) await waitForMutation(50)
  const data = { typed: true, elementType: "input", method: "nativeSetter", boxes: boxes.length }
  if (boxes.every(right)) return { success: true, data }
  // On the last character a page may send the code by itself.
  if (boxes.every((box) => !box.isConnected || !left(box).length)) return { success: true, warning: "the page took or emptied its boxes after the last character; read it to see whether the code was accepted", data }
  return stopped(unkept(boxes))
}

export async function handleInputText(action: Action): Promise<ActionResult> {
  const el = resolveElement(action.index as number | undefined, action.ref as string | undefined) as HTMLElement | null
  if (!el) return staleElementError(action, "typed")
  if (el.tagName === "SELECT") {
    if (action.sensitive === true) return { success: false, delivered: false, error: "credential delivery requires a text field" }
    return handleSelectOption({ ...action, value: action.text })
  }
  // issue #244: a vault delivery marks the field so the monitor masks its value.
  if (action.sensitive === true || isSensitive(el)) markSensitive(el)
  const text = action.text as string
  const tag = el.tagName
  // The value setter ignores maxlength, so a vault value sent to one box of a split code field would all land in that
  // box. The boxes are measured before the focus, which can change how one of them is drawn.
  const boxes = action.sensitive === true && tag === "INPUT" ? codeBoxes(el as HTMLInputElement, text) : undefined
  if (boxes) return "error" in boxes ? { success: false, delivered: false, ...boxes } : typeOneEach(boxes, text)
  el.focus()
  const isContentEditable = el.getAttribute("contenteditable") === "true" || el.isContentEditable
  const isStandardInput = tag === "INPUT" || tag === "TEXTAREA"

  if (isStandardInput) {
    const inputEl = el as HTMLInputElement | HTMLTextAreaElement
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

  return { success: false, delivered: false, error: `element is <${tag.toLowerCase()}${isContentEditable ? " contenteditable" : ""}> — unsupported input type` }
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
