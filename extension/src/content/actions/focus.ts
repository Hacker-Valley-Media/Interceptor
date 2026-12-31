import { staleElementError } from "../input-simulation"
import { targetOf } from "./click"
import { codeRowSize } from "./type"
import { getOrAssignRef } from "../ref-registry"
import { getEffectiveRole, getAccessibleName } from "../a11y-tree"
import { markSensitive } from "../sensitive"
import { getShadowRoot } from "../element-discovery"

type Action = { type: string; [key: string]: unknown }
type ActionResult = { success: boolean; error?: string; warning?: string; data?: unknown }

/** The system types a whole value as one key, so at a row of boxes all of it would go to one of them. */
function rowRefusal(el: Element): ActionResult | undefined {
  const boxes = codeRowSize(el)
  if (boxes) return { success: false, error: `this is one of ${boxes} boxes that take one character each, and --trusted types the whole value into one; nothing was typed. Leave out --trusted: a row in one line is filled then` }
}

export async function handleFocus(action: Action): Promise<ActionResult> {
  const focusedSensitive = action.focused === true && action.sensitive === true
  const found = focusedSensitive ? document.activeElement : targetOf(action, "focused")
  if (!found) return staleElementError(action, "focused")
  if (!(found instanceof Element)) return found
  const el = found as HTMLElement
  if (action.sensitive === true) {
    if (el === document.body || el === document.documentElement) return { success: false, error: "no focused credential field" }
    // Before the focus, which can change how a box is drawn.
    const refused = rowRefusal(el)
    if (refused) return refused
  }
  if (!focusedSensitive) el.focus()
  if (action.sensitive === true) {
    let active = document.activeElement
    let focused = active === el
    while (active && getShadowRoot(active)?.activeElement) {
      active = getShadowRoot(active)!.activeElement
      focused ||= active === el
    }
    if (!focused) return { success: false, error: "credential target did not receive focus; nothing typed" }
    // The keys would go to the field that has the focus in there, on a site nobody checked.
    if (/^(I?FRAME|FENCEDFRAME|OBJECT|EMBED)$/.test(active!.tagName)) return { success: false, error: "the focus is inside a frame; nothing typed. Name the field by its ref" }
    const refused = active !== el && rowRefusal(active!)
    if (refused) return refused
    markSensitive(focusedSensitive ? active! : el)
  }
  return { success: true }
}

export async function handleBlur(_action: Action): Promise<ActionResult> {
  (document.activeElement as HTMLElement)?.blur()
  return { success: true }
}

export async function handleGetFocus(_action: Action): Promise<ActionResult> {
  const active = document.activeElement as HTMLElement | null
  if (!active || active === document.body || active === document.documentElement) {
    return { success: true, data: { focused: null } }
  }
  const focusRef = getOrAssignRef(active)
  const focusRole = getEffectiveRole(active)
  const focusName = getAccessibleName(active)
  const isEditable = active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable || active.getAttribute("role") === "textbox"
  return {
    success: true,
    data: {
      focused: {
        ref: focusRef,
        tag: active.tagName.toLowerCase(),
        role: focusRole,
        name: focusName,
        type: (active as HTMLInputElement).type || undefined,
        editable: isEditable
      }
    }
  }
}
