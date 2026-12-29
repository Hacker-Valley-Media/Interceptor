/**
 * What a click or an edit acted on, in the words a replay finds it by.
 *
 * A plain monitor session describes the exact node under the pointer. A macro recording has to be played again, so it
 * asks here for the control that node belongs to, and tries at once, on the page as it is, whether its role and full
 * name lead back to that same control. If they do not (no name, or another control has it too), it gives a CSS selector.
 */
import { buttonText, getAccessibleName, getEffectiveRole, lineName } from "./a11y-tree"
import { queryAllDeep } from "./deep-query"
import { assignInteractiveRefs, INTERACTIVE_ROLES, INTERACTIVE_TAGS, isInteractive } from "./element-discovery"
import { buildSelector } from "./element-tree"
import { getOrAssignRef } from "./ref-registry"
import { findBestMatch } from "./semantic-match"

/** Long enough for any text a person types in one go. The ordinary monitor keeps 120. */
export const REPLAY_VALUE_MAX = 2000
const NAME_MAX = 400
/** How long the answer for one field is used again while the person types in it. */
const REUSE_MS = 5000

function parentOf(el: Element): Element | null {
  return el.parentElement ?? ((el.getRootNode() as ShadowRoot).host ?? null)
}

/** The control a node belongs to: itself, or the nearest thing around it that can be used. */
export function controlOf(target: Element): Element | null {
  for (let el: Element | null = target; el && el !== document.body && el !== document.documentElement; el = parentOf(el)) {
    if (isInteractive(el, INTERACTIVE_TAGS, INTERACTIVE_ROLES, getComputedStyle(el))) {
      // A label stands for its field.
      if (el instanceof HTMLLabelElement && el.control) return el.control
      return el
    }
  }
  return target.closest("label")?.control ?? null
}

/** The buttons that send the form a field is in: Enter there presses the first one. */
function formButtons(el: Element): string[] {
  const form = (el as HTMLInputElement).form ?? el.closest("form")
  if (!form) return []
  // A button can sit outside the form and belong to it by its form attribute.
  return Array.from((form.getRootNode() as Document).querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input[type="submit"], input[type="image"]'))
    .filter(b => b.form === form && (!(b instanceof HTMLButtonElement) || b.type === "submit"))
    .map(b => lineName(getAccessibleName(b) || (b instanceof HTMLButtonElement ? buttonText(b) : "")).slice(0, NAME_MAX)).filter(Boolean).slice(0, 5)
}

const nameOf = (el: Element): string => lineName(getAccessibleName(el)).slice(0, NAME_MAX)

function describe(el: Element): Record<string, unknown> {
  const role = getEffectiveRole(el), name = nameOf(el)
  const out: Record<string, unknown> = { ref: getOrAssignRef(el), r: role }
  if (name) out.n = name
  assignInteractiveRefs()
  const words = name || lineName(el.getAttribute("placeholder") ?? "")
  const match = role && words ? findBestMatch(words, role) : null
  if (match && !("error" in match) && match.element === el) out.q = `${role}:${words}`
  else {
    const selector = buildSelector(el)
    const nth = queryAllDeep(selector).indexOf(el)
    if (nth >= 0) { out.sel = selector; if (nth) out.nth = nth }
  }
  return out
}

let last: { el: Element; at: number; said: Record<string, unknown> } | null = null

/** `{ni: true}`: the click was on nothing that can be used, such as the page's background. */
export function replayTarget(target: EventTarget | null, now = Date.now()): Record<string, unknown> {
  if (!(target instanceof Element)) return { ni: true }
  const el = controlOf(target)
  if (!el) return { ni: true }
  const fresh = last && last.el === el && now - last.at < REUSE_MS && (last.said.n ?? "") === nameOf(el) ? last.said : describe(el)
  last = { el, at: now, said: fresh }
  const box = el.getBoundingClientRect()
  return { ...fresh, box: [box.x, box.y, box.width, box.height, innerWidth, innerHeight, outerWidth - innerWidth, outerHeight - innerHeight, screenX, screenY].map(Math.round) }
}

/** What an edit needs to be played again besides its value. */
export function replayEdit(target: Element): Record<string, unknown> {
  if (target instanceof HTMLSelectElement) {
    const chosen = Array.from(target.selectedOptions, o => lineName(o.textContent ?? ""))
    // A run chooses by these values, and takes the first entry that has one. None are given where that would be another entry.
    const all = Array.from(target.options), vals = Array.from(target.selectedOptions, o => o.value)
    const exact = vals.join("").length <= REPLAY_VALUE_MAX && Array.from(target.selectedOptions).every(o => all.find(x => x.value === o.value) === o)
    return { opt: chosen.join(", ").slice(0, NAME_MAX), kind: "select", ...(target.multiple ? { many: chosen.length, vals: exact ? vals : [] } : {}) }
  }
  if (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) return { kind: target.type }
  if (target instanceof HTMLInputElement && target.type === "file") return { kind: "file", v: Array.from(target.files ?? []).map(f => f.name).join(", ") }
  return {}
}

export const replayKey = (key: string, target: EventTarget | null): Record<string, unknown> => {
  const buttons = key === "Enter" && target instanceof Element && !(target instanceof HTMLButtonElement) ? formButtons(target) : []
  return buttons.length ? { fb: buttons } : {}
}

export const forgetTarget = (): void => { last = null }
