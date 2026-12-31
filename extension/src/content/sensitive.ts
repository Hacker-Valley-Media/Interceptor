/** Password and credential-marked controls share one DOM-output masking policy. */

// Like the ref registry, survive repeat injections into the same isolated world.
const globals = globalThis as unknown as { __interceptor_sensitiveElements?: WeakSet<Element> }
const sensitiveElements = globals.__interceptor_sensitiveElements ??= new WeakSet<Element>()

/**
 * A secret goes to the site that was checked for it. The tab can leave that site on the way here, and then this is
 * another document. A frame without an address of its own has the origin of the page that made it.
 */
export function leftSite(checked: unknown, at: { href: string; origin: string; top: boolean } = { href: location.href, origin: self.origin, top: window.top === window }): boolean {
  if (typeof checked !== "string") return false
  let host = ""
  try { host = new URL(at.top ? at.href : at.origin).hostname } catch {}
  return (host || at.href) !== checked
}

export function markSensitive(el: Element): void {
  sensitiveElements.add(el)
}

// Autofill tokens that name a credential, whatever the field's current type:
// sign-in pages keep these on a plain text field, or on a password field they
// switch to type="text" for "show password".
const CREDENTIAL_AUTOCOMPLETE = new Set(["current-password", "new-password", "one-time-code"])

function hasCredentialToken(autocomplete: string | null): boolean {
  return (autocomplete || "").toLowerCase().split(/\s+/).some(token => CREDENTIAL_AUTOCOMPLETE.has(token))
}

function isCredentialField(node: Element): boolean {
  if (node.tagName === "INPUT" && (node as HTMLInputElement).type === "password") return true
  if (node.tagName !== "INPUT" && node.tagName !== "TEXTAREA") return false
  return hasCredentialToken(node.getAttribute("autocomplete"))
}

export function isSensitive(el: Element): boolean {
  for (let node: Element | null = el; node; node = node.parentElement || (node.getRootNode() as ShadowRoot).host || null) {
    if (isCredentialField(node)) markSensitive(node)
    if (sensitiveElements.has(node)) return true
  }
  return false
}

/**
 * A page's "show password" switches the field to type="text", or drops its
 * credential autocomplete, before any read sees it as a credential. Mark the
 * field at the change, so the mask stays sticky. This sees changes made after
 * the content script is injected, in the document tree and not in shadow roots.
 */
export function watchCredentialReveals(root: Node): MutationObserver {
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (!(record.target instanceof Element)) continue
      const wasCredential = record.attributeName === "type"
        ? record.target.tagName === "INPUT" && record.oldValue?.toLowerCase() === "password"
        : hasCredentialToken(record.oldValue) && (record.target.tagName === "INPUT" || record.target.tagName === "TEXTAREA")
      if (wasCredential) markSensitive(record.target)
    }
  })
  observer.observe(root, { subtree: true, attributes: true, attributeFilter: ["type", "autocomplete"], attributeOldValue: true })
  return observer
}

export const SECURE_MASK = "***SECURE***"

// GitHub's file viewer uses aria-readonly without the native attribute.
export function isReadOnlyTextBox(el: Element): el is HTMLTextAreaElement {
  return el.tagName === "TEXTAREA" && ((el as HTMLTextAreaElement).readOnly || el.getAttribute("aria-readonly") === "true")
}

export function textBoxVisible(box: Element): boolean {
  // Unslotted content can have visible styles and no layout box.
  const rect = box.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  // A closed shadow root hides assignedSlot. The browser can still see its ancestors.
  if (box.checkVisibility?.({ opacityProperty: true, checkOpacity: true, visibilityProperty: true }) === false) return false
  // Visibility inherits, so the box's own computed value already says whether an ancestor hides it.
  const own = getComputedStyle(box).visibility
  if (own === "hidden" || own === "collapse") return false
  for (let el: Element | null = box; el; el = el.assignedSlot ?? el.parentElement ?? (el.getRootNode() as ShadowRoot).host) {
    // A textarea under closed details can retain its layout box.
    if (el.tagName === "DETAILS" && !el.hasAttribute("open") && !el.querySelector(":scope > summary")?.contains(box)) return false
    const style = getComputedStyle(el)
    if (style.display === "none" || style.getPropertyValue("content-visibility") === "hidden" || style.opacity === "0") return false
  }
  return true
}

/** Mask before truncation, including snapshots that may outlive the value. */
export function safeValue(el: Element): string {
  if (isReadOnlyTextBox(el) && !textBoxVisible(el)) return ""
  // <li>, <meter> and <progress> have a numeric value.
  const value = String((el as HTMLInputElement).value || "")
  const sensitive = isSensitive(el)
  return value && sensitive ? SECURE_MASK : value
}

/** Preserve rendered spacing while removing text-backed credential contents. */
export function redactSensitiveText(text: string, root: Element): string {
  for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
    if (!isSensitive(el)) continue
    // Input.value is not rendered text. Replacing it here would corrupt ordinary
    // page text for short passwords; value reads are masked by safeValue instead.
    for (const value of [el.textContent, (el as HTMLElement).innerText]) {
      if (value) text = text.replaceAll(value, SECURE_MASK)
    }
  }
  return text
}

// `innerText` is layout-dependent, and a tab that has never been rendered
// (a container's only state) can answer "" for a body full of text, so
// `text`, `find`, and `state` reported an empty page. `??` did not catch this:
// the value is an empty string, not null.
//
// The fallback is not raw `textContent`, which would hand back stylesheet
// rules, script source, and hidden text that no reader sees. It walks text
// nodes the way a renderer would show them: non-rendered tags are skipped,
// elements hidden by computed style are skipped, and whitespace is collapsed.
// `innerText` still wins whenever it has content, so nothing changes where
// layout exists.
const NON_RENDERED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"])

function hiddenByStyle(el: Element): boolean {
  const style = getComputedStyle(el)
  return style.display === "none" || style.visibility === "hidden"
}

/** Text nodes in document order, minus what a renderer would not show. */
export function walkRenderedText(root: Element): string {
  const parts: string[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) { parts.push(node.textContent ?? ""); return }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as Element
    if (NON_RENDERED_TAGS.has(el.tagName) || hiddenByStyle(el)) return
    for (const child of Array.from(el.childNodes)) walk(child)
  }
  walk(root)
  // ponytail: one collapse rule for every element; per-element white-space
  // handling (pre, nowrap) only matters if this fallback ever runs on a
  // page where innerText also works, and it cannot.
  return parts.join(" ").replace(/\s+/g, " ").trim()
}

function renderedText(el: Element): string {
  const rendered = (el as HTMLElement).innerText
  if (rendered && rendered.trim()) return rendered
  return walkRenderedText(el)
}

export function safeText(el: Element, rendered = false): string {
  const text = rendered ? renderedText(el) : el.textContent || ""
  if (isSensitive(el)) return text ? SECURE_MASK : ""
  return redactSensitiveText(text, el)
}

/** Clone only for serialization; never blank a field in the live page. */
export function safeHtml(el: Element): string {
  const clone = el.cloneNode(true) as Element
  const originals = [el, ...Array.from(el.querySelectorAll("*"))]
  const copies = [clone, ...Array.from(clone.querySelectorAll("*"))]
  for (let i = 0; i < originals.length; i++) {
    const original = originals[i], copy = copies[i]
    if (!isSensitive(original)) continue
    if (copy.hasAttribute("value")) copy.setAttribute("value", copy.getAttribute("value") ? SECURE_MASK : "")
    if (original.tagName !== "INPUT" && (original.textContent || (original as HTMLTextAreaElement).value)) copy.textContent = SECURE_MASK
  }
  return clone.outerHTML
}
