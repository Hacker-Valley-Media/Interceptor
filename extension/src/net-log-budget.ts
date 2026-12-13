// A net_log reply travels extension→daemon→CLI; every hop caps its frame at
// 64 MiB (native messaging, daemon WS maxPayloadLength, CLI frame guard) and
// an over-cap reply dies SILENTLY as a generic transport timeout (issue #161).
// Budget the serialized UTF-8 bytes well under those caps: newest entries
// keep their bodies, older ones past the budget are blanked with an honest
// per-entry `truncated` marker (url/status/headers/meta stay intact, so counts
// and shapes are stable unless the reply cap below is reached). `--since`
// remains the way to page full bodies.
export const NET_LOG_BODY_BUDGET_BYTES = 8 * 1024 * 1024
// The newest entry keeps its body even when it alone is over the budget, up to
// this hard cap on its serialized size (well under the 64 MiB hop caps). Without
// it a single large response (a 7.4 MB RSC page JSON-escapes to ~9.6 MB) could
// never be read, not even by filtering for its exact URL.
export const NET_LOG_SINGLE_ENTRY_MAX_BYTES = 48 * 1024 * 1024
// The whole reply stays under this, which leaves room for the envelope under the
// hop caps. Blanking a body leaves the url and headers, and those are not small
// on every page (a fetched data: URL is its own payload).
export const NET_LOG_REPLY_MAX_BYTES = 56 * 1024 * 1024
// The caps are byte caps; String.length counts UTF-16 code units, which
// undercounts multibyte bodies by up to 3x.
// Count the body separately. JSON.stringify of a 48 MiB control-character
// response could itself allocate 288 MiB before we discovered it did not fit.
// The page hook imports only the size limit. Drop this allocation there.
const utf8 = /* @__PURE__ */ new TextEncoder()
function serializedBytes(value: unknown): number {
  const entry = value as { body?: string }
  if (typeof entry?.body !== "string" || !entry.body) return utf8.encode(JSON.stringify(value)).byteLength
  const text = entry.body
  let size = utf8.encode(JSON.stringify({ ...entry, body: "" })).byteLength
  if (size + text.length > NET_LOG_SINGLE_ENTRY_MAX_BYTES) return Infinity
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + 65536, text.length)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
    size += utf8.encode(JSON.stringify(text.slice(i, end))).byteLength - 2
    if (size > NET_LOG_SINGLE_ENTRY_MAX_BYTES) return Infinity
    i = end
  }
  return size
}

export function budgetNetLogEntries(entries: unknown[], budgetBytes = NET_LOG_BODY_BUDGET_BYTES, replyMaxBytes = NET_LOG_REPLY_MAX_BYTES): unknown[] {
  const out = new Array<unknown>(entries.length)
  let used = 0
  let total = 0
  let over = false
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as Record<string, unknown>
    let kept: unknown = entry
    let size = -1
    if (!over) {
      size = serializedBytes(entry)
      used += size
      if (used > budgetBytes) {
        over = true
        if (i !== entries.length - 1 || size > NET_LOG_SINGLE_ENTRY_MAX_BYTES) size = -1
      }
    }
    if (size < 0) {
      if (typeof entry.body === "string" && entry.body.length > 0) kept = { ...entry, body: "", truncated: true }
      size = serializedBytes(kept)
    }
    total += size
    // When even the blanked entries no longer fit, the reply holds the newest ones only.
    if (total > replyMaxBytes) return out.slice(i + 1)
    out[i] = kept
  }
  return out
}
