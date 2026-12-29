/**
 * What the document says about itself, taken together with a read (`withPage`),
 * so the status, the address and the text all belong to one document.
 *
 * The HTTP status comes from the document's own navigation entry. The worker
 * used to keep it from request events, per tab; a page a service worker
 * supplied then inherited the 500 of the page before it, and no matching of
 * request events to navigation events survives every order Chrome may send
 * them in (2026-12-16). The document's own entry cannot be another page's:
 * it stays with the document through back/forward, and a download or a 204
 * that leaves the page in place leaves it alone. A browser without
 * `responseStatus` (Safari) reports none.
 *
 * `pageId` is the document's time origin, different for every document. Two
 * reads with different ids read two documents (the page changed in between),
 * and then neither one's status or address is the other's.
 *
 * `hidden`: the tab is not showing, and its timers run about once a second.
 */
export function documentFacts(
  doc: { location: { href: string }; hidden?: boolean } = document,
  perf: { timeOrigin?: number; getEntriesByType?: (type: string) => unknown[] } = performance
): { pageUrl: string; pageId?: number; httpStatus?: number; hidden?: true } {
  let status: unknown
  try { status = (perf.getEntriesByType?.("navigation")[0] as { responseStatus?: unknown } | undefined)?.responseStatus } catch {}
  return {
    pageUrl: doc.location.href,
    ...(typeof perf.timeOrigin === "number" && Number.isFinite(perf.timeOrigin) ? { pageId: perf.timeOrigin } : {}),
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus: status } : {}),
    ...(doc.hidden === true ? { hidden: true as const } : {}),
  }
}
