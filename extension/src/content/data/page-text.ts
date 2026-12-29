import { isReadOnlyTextBox, isSensitive, safeText, textBoxVisible } from "../sensitive"
import { getAccessibleName } from "../a11y-tree"

// A gutter is a run of integers that only count upward. On their own lines five
// in a row is enough; inside a line of other words it takes ten, so "steps 1 2 3"
// in a sentence stays.
const GUTTER_MIN_OWN_LINES = 5
const GUTTER_MIN_INLINE = 10

/**
 * Drop a code viewer's line-number gutter from rendered text. GitHub's file
 * view printed "1 2 3 … 1000" ahead of the code and used up the default text
 * budget before the first line of the file (bench P3/P6, 2026-12-13).
 */
export function dropLineNumberGutters(text: string): string {
  // Even slots are tokens, odd slots the whitespace between them.
  const parts = text.split(/(\s+)/)
  const drop = new Set<number>()
  let run: number[] = []
  let next = NaN
  const flush = () => {
    if (run.length >= GUTTER_MIN_OWN_LINES) {
      const ownLines = run.slice(1).every(i => parts[i - 1].includes("\n"))
      if (ownLines || run.length >= GUTTER_MIN_INLINE) {
        // The whitespace before the run stays, so the text around it stays apart.
        for (const i of run) { drop.add(i); drop.add(i + 1) }
      }
    }
    run = []
  }
  for (let i = 0; i < parts.length; i += 2) {
    const token = parts[i]
    const n = /^\d{1,7}$/.test(token) ? Number(token) : NaN
    if (Number.isNaN(n)) { flush(); continue }
    if (run.length && n !== next) flush()
    run.push(i)
    next = n + 1
  }
  flush()
  if (!drop.size) return text
  // The gutter's lines leave a stack of blank ones behind; two are enough.
  return parts.filter((_, i) => !drop.has(i)).join("").replace(/\n{3,}/g, "\n\n")
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim()

/** `value` is in `text` as words of its own, not as a piece of a longer word or number. */
function rendersWhole(text: string, value: string): boolean {
  // An accent or vowel sign (\p{M}) belongs to the letter it sits on.
  const glue = /[\p{L}\p{M}\p{N}_]/u
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
    // Two units hold the whole neighbor on each side: characters like 𠮷 and 𝟙 take both.
    const end = at + value.length
    const before = Array.from(text.slice(Math.max(0, at - 2), at)).pop() ?? ""
    const after = Array.from(text.slice(end, end + 2))[0] ?? ""
    if (!glue.test(before) && !glue.test(after)) return true
  }
  return false
}

export function readOnlyTextBoxes(root: Element): HTMLTextAreaElement[] {
  const boxes = root.tagName === "TEXTAREA" ? [root as HTMLTextAreaElement] : Array.from(root.querySelectorAll("textarea"))
  return boxes.filter(box => isReadOnlyTextBox(box) && !isSensitive(box) && textBoxVisible(box) && box.value.trim())
}

// These names are only used by code viewers.
const LINE_NUMBERS = ".react-line-numbers, .line-numbers, .cm-lineNumbers"
const CODE = "pre, code, textarea, td.code, div.code"

/** Nothing but code. A text box somebody writes in is code only when it has lines to number. */
function isCode(el: Element | null): boolean {
  const code = el?.matches(CODE) ? el : el?.querySelector(CODE)
  if (!el || !code || squash(el.textContent ?? "") !== squash(code.textContent ?? "")) return false
  return code.tagName !== "TEXTAREA" || isReadOnlyTextBox(code) || (code as HTMLTextAreaElement).value.includes("\n")
}

/** `.gutter` is an ordinary layout name too, so it holds line numbers only inside code or right beside it. */
function besideCode(gutter: Element): boolean {
  if (gutter.closest("pre, code")) return true
  let own = gutter
  while (own.parentElement?.childElementCount === 1) own = own.parentElement
  return isCode(own.previousElementSibling) || isCode(own.nextElementSibling)
}

/**
 * The text a reader gets from a page: `safeText`, minus line-number gutters,
 * plus the value of each read-only text box. `innerText` leaves a text box's
 * value out, and code viewers keep the whole file in one (GitHub's "file
 * content"), so a read of a file page ended before the code.
 */
export function readableText(root: Element, rendered = false): string {
  let text = safeText(root, rendered)
  // A sequence alone can be real data. Only strip a unique, number-only gutter.
  for (const gutter of Array.from(root.querySelectorAll(`${LINE_NUMBERS}, .gutter`))) {
    if (!gutter.matches(LINE_NUMBERS) && !besideCode(gutter)) continue
    // A hidden gutter's own innerText can match unrelated visible data.
    if (!textBoxVisible(gutter)) continue
    const numbers = safeText(gutter, rendered).trim()
    if (!numbers || !/^[\d\s]+$/.test(numbers) || dropLineNumberGutters(numbers).trim()) continue
    const start = text.indexOf(numbers)
    if (start < 0 || start !== text.lastIndexOf(numbers)) continue
    const end = start + numbers.length
    if (/\d/.test(text[start - 1] ?? "") || /\d/.test(text[end] ?? "")) continue
    text = text.slice(0, start) + text.slice(end)
  }
  const seen = squash(text)
  for (const box of readOnlyTextBoxes(root)) {
    // Lines the page also renders are already in the text.
    if (rendersWhole(seen, squash(box.value))) continue
    const name = getAccessibleName(box).replace(/\s+/g, " ").trim().slice(0, 60)
    text += `${text.trim() ? "\n\n" : ""}[read-only text box${name ? ` "${name}"` : ""}]\n${box.value}`
  }
  return text
}
