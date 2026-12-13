import { safeText } from "./sensitive"
import { refRegistry } from "./ref-registry"
import { isVisible, registerInteractiveRefs } from "./element-discovery"
import { getEffectiveRole, getAccessibleName } from "./a11y-tree"

export function findBestMatch(name?: string, role?: string, text?: string): { refId: string; role: string; name: string; score: number; element: Element } | null {
  const query = (name || text || "").toLowerCase()
  const targetRole = (role || "").toLowerCase()
  // `text:<query>` is a textContent-search pseudo-role, not an ARIA role.
  // It bypasses the role filter and scores against the accessible name AND
  // the raw textContent so plain elements can be matched by visible text.
  const isTextPseudoRole = targetRole === "text"
  let best: { refId: string; role: string; name: string; score: number; element: Element } | null = null

  // The match is by role and name, so it must not depend on the page having been read first.
  registerInteractiveRefs()

  for (const [refId, weakRef] of refRegistry) {
    const el = weakRef.deref()
    if (!el || !el.isConnected || !isVisible(el)) continue

    const elRole = getEffectiveRole(el).toLowerCase()
    const elName = getAccessibleName(el).toLowerCase()
    let score = 0
    let nameScore = 0

    if (targetRole && !isTextPseudoRole && elRole !== targetRole) continue
    if (targetRole && !isTextPseudoRole && elRole === targetRole) score += 50

    if (query) {
      if (elName === query) nameScore += 100
      else if (elName.includes(query)) nameScore += 60
      const id = el.getAttribute("id")?.toLowerCase()
      if (id?.includes(query)) nameScore += 50
      const placeholder = el.getAttribute("placeholder")?.toLowerCase()
      if (placeholder?.includes(query)) nameScore += 40
      if (isTextPseudoRole) {
        const elText = safeText(el).trim().toLowerCase()
        if (elText === query) nameScore += 80
        else if (elText.includes(query)) nameScore += 50
      }
      score += nameScore
    }

    // The role alone is worth 50, above the 30 needed to match: a name that matches nothing
    // must not "find" the first element of that role and act on the wrong control.
    if (query && nameScore === 0) continue

    if (score >= 30 && (!best || score > best.score)) {
      best = { refId, role: getEffectiveRole(el), name: getAccessibleName(el), score, element: el }
    }
  }

  return best
}
