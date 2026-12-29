import { safeText } from "./sensitive"
import { refRegistry } from "./ref-registry"
import { isVisible } from "./element-discovery"
import { buttonText, getEffectiveRole, getAccessibleName, lineName } from "./a11y-tree"

type Match = { refId: string; role: string; name: string; score: number; element: Element }

export function findBestMatch(name?: string, role?: string, text?: string, requireUnique = false): Match | { success: false; error: string; delivered: false } | null {
  const query = lineName(name || text || "").toLowerCase()
  if ((name !== undefined || text !== undefined) && !query) return null
  const targetRole = (role || "").toLowerCase()
  // `text:<query>` is a textContent-search pseudo-role, not an ARIA role.
  // It bypasses the role filter and scores against the accessible name AND
  // the raw textContent so plain elements can be matched by visible text.
  const isTextPseudoRole = targetRole === "text"
  let best: Match | null = null

  for (const [refId, weakRef] of refRegistry) {
    const el = weakRef.deref()
    if (!el || !el.isConnected || !isVisible(el)) continue

    const elRole = getEffectiveRole(el).toLowerCase()
    if (targetRole && !isTextPseudoRole && elRole !== targetRole) continue
    const accessibleName = getAccessibleName(el)
    const elName = lineName(accessibleName).toLowerCase()
    let score = 0

    if (targetRole && !isTextPseudoRole) {
      // A partial match can turn "Save" into "Do not save".
      const label = elName || lineName(el.getAttribute("placeholder") || "").toLowerCase()
      if (query && label !== query) continue
      score = query ? (elName ? 150 : 90) : 50
      if (best && requireUnique) {
        return { success: false, delivered: false, error: "Multiple controls match; nothing was sent. Read the page and use a specific ref." }
      }
      if (best && targetRole === "button" && query && elName && best.score === score) {
        return { success: false, delivered: false, error: `Multiple buttons match; nothing was sent. Read the page and use a specific ref (matches include ${best.refId} and ${refId}).` }
      }
    } else if (query) {
      if (elName === query) score += 100
      else if (elName.includes(query)) score += 60
      if (isTextPseudoRole) {
        const elText = lineName(elRole === "button" ? buttonText(el) : safeText(el)).toLowerCase()
        if (elText === query) score += 80
        else if (elText.includes(query)) score += 50
      } else {
        if (el.getAttribute("id")?.toLowerCase().includes(query)) score += 50
        if (el.getAttribute("placeholder")?.toLowerCase().includes(query)) score += 40
      }
    }

    if (score >= 30 && (!best || score > best.score)) {
      best = { refId, role: getEffectiveRole(el), name: accessibleName, score, element: el }
    }
  }

  return best
}
