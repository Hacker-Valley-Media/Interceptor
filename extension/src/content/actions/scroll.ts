import { resolveElement, staleElementError } from "../input-simulation"

type Action = { type: string; [key: string]: unknown }
type ActionResult = { success: boolean; error?: string; warning?: string; data?: unknown }

export async function handleScroll(action: Action): Promise<ActionResult> {
  const dir = action.direction as string
  const amount = (action.amount as number) || window.innerHeight * 0.8
  switch (dir) {
    case "up": window.scrollBy(0, -amount); break
    case "down": window.scrollBy(0, amount); break
    case "top": window.scrollTo(0, 0); break
    case "bottom": window.scrollTo(0, document.documentElement.scrollHeight); break
  }
  return { success: true }
}

export async function handleScrollAbsolute(action: Action): Promise<ActionResult> {
  window.scrollTo(0, action.y as number)
  return { success: true }
}

export async function handleScrollTo(action: Action): Promise<ActionResult> {
  const el = resolveElement(action.index as number | undefined, action.ref as string | undefined)
  if (!el) return staleElementError(action, "scrolled to")
  el.scrollIntoView({ block: "center", behavior: "instant" })
  // `scroll <ref>` asks whether it worked. A raw scroll_to answers as before.
  if (action.verify !== true) return { success: true }
  return inView(el)
    ? { success: true, data: "scrolled into view" }
    : { success: false, error: "the element could not be brought into view (it has no size, it is hidden, or a container hides it)" }
}

// The parent as drawn: a slotted element sits in its slot, and a shadow tree hangs from its host.
function drawnParent(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot
  if (el.parentElement) return el.parentElement
  const root = el.getRootNode()
  return root instanceof ShadowRoot ? root.host : null
}

// These make a box the containing block of fixed and absolute descendants, so its clipping applies to them.
function containsPositioned(style: CSSStyleDeclaration): boolean {
  const set = (v: string | undefined) => !!v && v !== "none" && v !== "auto" && v !== "normal"
  return set(style.transform) || set(style.translate) || set(style.rotate) || set(style.scale) || set(style.offsetPath) || style.transformStyle === "preserve-3d" || set(style.perspective) || set(style.filter) || set((style as CSSStyleDeclaration & { backdropFilter?: string }).backdropFilter)
    || /paint|layout|strict|content/.test(style.contain ?? "") || /transform|translate|rotate|scale|offset-path|perspective|filter/.test(style.willChange ?? "")
    || set((style as CSSStyleDeclaration & { containerType?: string }).containerType)
}

// Borders and clip margins are local CSS lengths. Client rects include every enclosing scale, and CSS zoom
// where the browser has currentCSSZoom.
function clipEdges(el: Element, style: CSSStyleDeclaration) {
  const box = el.getBoundingClientRect()
  const margin = style.getPropertyValue("overflow-clip-margin")
  const extra = parseFloat(margin.match(/[\d.]+px/)?.[0] ?? "0")
  const inset = (side: string, overflow: string) => {
    const width = (prop: string) => parseFloat(style.getPropertyValue(prop)) || 0
    const border = width(`border-${side}-width`)
    if (overflow !== "clip") return border
    if (margin.includes("border-box")) return -extra
    return border + (margin.includes("content-box") ? width(`padding-${side}`) : 0) - extra
  }
  let left = inset("left", style.overflowX), right = inset("right", style.overflowX)
  let top = inset("top", style.overflowY), bottom = inset("bottom", style.overflowY)
  if (!left && !right && !top && !bottom) return box
  let x = (el as Element & { currentCSSZoom?: number }).currentCSSZoom ?? 1, y = x
  for (let p: Element | null = el; p; p = drawnParent(p)) {
    const s = p === el ? style : getComputedStyle(p)
    if (s.transform && s.transform !== "none") {
      const m = new DOMMatrixReadOnly(s.transform)
      if (!m.b && !m.c) { x *= m.a; y *= m.d }
    }
    if (s.scale && s.scale !== "none") {
      const [sx, sy = sx] = s.scale.split(" ").map(Number)
      x *= sx
      y *= sy
    }
  }
  if (x < 0) [left, right] = [right, left]
  if (y < 0) [top, bottom] = [bottom, top]
  return { left: box.left + left * Math.abs(x), right: box.right - right * Math.abs(x),
    top: box.top + top * Math.abs(y), bottom: box.bottom - bottom * Math.abs(y) }
}

/**
 * Some part of the element is inside the visible area: the window, narrowed
 * per axis by every box that clips it on the way up. Two clipping boxes that
 * share no area leave nothing visible. A box clips only what it contains: a
 * fixed element answers to the window or a transformed ancestor, an absolute
 * one to its nearest positioned or transformed ancestor.
 */
export function inView(el: Element): boolean {
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return false
  // A hidden element keeps its box.
  const own = getComputedStyle(el)
  if (own.visibility === "hidden" || own.visibility === "collapse") return false
  let top = 0, left = 0, bottom = window.innerHeight, right = window.innerWidth
  let position = own.position
  for (let p = drawnParent(el); p; p = drawnParent(p)) {
    const style = getComputedStyle(p)
    const positioned = !!style.position && style.position !== "static"
    if (position === "fixed" && !containsPositioned(style)) continue
    if (position === "absolute" && !positioned && !containsPositioned(style)) continue
    position = style.position
    // Paint containment clips to the box on both axes, whatever overflow says.
    const paint = /paint|strict|content/.test(style.contain ?? "")
    const clipsY = paint || (!!style.overflowY && style.overflowY !== "visible"), clipsX = paint || (!!style.overflowX && style.overflowX !== "visible")
    if (!clipsX && !clipsY) continue
    const box = clipEdges(p, style)
    if (clipsY) { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom) }
    if (clipsX) { left = Math.max(left, box.left); right = Math.min(right, box.right) }
  }
  // Browsers place boxes in steps of 1/64 px, so on a zoomed page two edges that only touch can overlap by less than this.
  const e = 1 / 32
  return bottom > top && right > left && r.bottom > top + e && r.top < bottom - e && r.right > left + e && r.left < right - e
}

export async function handleGetPageDimensions(_action: Action): Promise<ActionResult> {
  return {
    success: true,
    data: {
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      scrollY: window.scrollY,
      scrollX: window.scrollX,
      devicePixelRatio: window.devicePixelRatio
    }
  }
}
