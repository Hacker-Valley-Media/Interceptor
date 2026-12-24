// The last whole-page tree per read scope (filter and viewport), as trimmed
// ref lines in the format that read used. content.ts always passes the page at
// full depth and without styles, whatever the read itself printed.
// Its own module: content.ts is a classic content script and must export nothing.
type TreeRead = { format: string; lines: Set<string> }
const lastTreeRead = new Map<string, TreeRead>()
const REF_LINE = /\[e\d+(?:_\d+)?[\]|]/
const refOf = (line: string): string | undefined => /\[(e\d+(?:_\d+)?)[\]|]/.exec(line)?.[1]
const refLines = (tree: string): string[] => tree.split("\n").map(l => l.trim()).filter(l => REF_LINE.test(l))

/**
 * Ref lines new since the previous whole-page read of the same scope; null
 * when there is none.
 *
 * Same format as that read: a line is new when its text is. Another format (an
 * `open --tree-format compact` followed by `act`, which reads verbose):
 * `inFormat` renders the page in the earlier read's format, the comparison is
 * made there, and what comes back is this read's lines for those refs. Reads
 * in different formats used to be kept apart, so the first `act` after a
 * compact `open` found nothing to compare with and printed the whole tree
 * (50,242 characters against 216 on one Wikipedia page).
 */
export function newTreeLines(scope: string, format: string, tree: string, inFormat?: (format: string) => string): string[] | null {
  const lines = refLines(tree)
  const prior = lastTreeRead.get(scope)
  lastTreeRead.set(scope, { format, lines: new Set(lines) })
  if (!prior) return null
  if (prior.format === format) return lines.filter(l => !prior.lines.has(l))
  if (!inFormat) return null
  const fresh = new Set(refLines(inFormat(prior.format)).filter(l => !prior.lines.has(l)).map(refOf))
  return lines.filter(l => fresh.has(refOf(l)))
}
