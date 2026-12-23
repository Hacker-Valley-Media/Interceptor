/**
 * shared/plan-words.ts — how one line of a replay plan splits into words, and
 * how a recorded value is written back as one word. `interceptor run`, the
 * saved-macro checks and `monitor export --plan` all go through here, so what
 * the exporter writes is exactly what the runner reads.
 */

const ANSI_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", "\"": "\"" }
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/

/**
 * Shell-style words: whitespace splits, '...' is literal, "..." allows \" \\ \$ and \`,
 * $'...' reads \n \r \t \\ \' \" and \xHH (the form for a value with a line break),
 * and \ escapes the next character outside quotes.
 */
export function splitLine(line: string): string[] {
  const out: string[] = []
  let cur = "", inWord = false, quote: "'" | "\"" | "$'" | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue }
    if (quote === "$'") {
      if (ch === "'") { quote = null; continue }
      if (ch === "\\") {
        const next = line[i + 1]
        const hex = /^x([0-9a-fA-F]{2})/.exec(line.slice(i + 1, i + 4))
        if (hex) { cur += String.fromCharCode(parseInt(hex[1], 16)); i += 3 }
        else if (next in ANSI_ESCAPES) { cur += ANSI_ESCAPES[next]; i++ }
        else cur += ch
        continue
      }
      cur += ch
      continue
    }
    if (quote === "\"") {
      if (ch === "\"") quote = null
      else if (ch === "\\" && ["\"", "\\", "$", "`"].includes(line[i + 1])) cur += line[++i]
      else cur += ch
      continue
    }
    if (ch === "$" && line[i + 1] === "'") { quote = "$'"; inWord = true; i++; continue }
    if (ch === "'" || ch === "\"") { quote = ch; inWord = true; continue }
    if (ch === "\\" && i + 1 < line.length) { cur += line[++i]; inWord = true; continue }
    if (/\s/.test(ch)) { if (inWord) { out.push(cur); cur = ""; inWord = false } continue }
    cur += ch; inWord = true
  }
  if (quote) throw new Error(`unterminated ${quote} quote`)
  if (inWord) out.push(cur)
  return out
}

/** Escapes a value for the inside of a "..." word. */
export function escapeArg(s: string): string {
  return s.replace(/[\\"$`]/g, "\\$&")
}

/**
 * One word for a recorded value. A line break or other control character cannot
 * sit in a one-line plan inside "...", so such a value is written as $'...'.
 */
export function quoteArg(value: string): string {
  return CONTROL.test(value) ? ansiWord(value) : `"${escapeArg(value)}"`
}

/** A value as $'...', which reads back exactly, line breaks and outer spaces included. */
export function ansiWord(value: string): string {
  let out = ""
  for (const ch of value) {
    if (ch === "\\") out += "\\\\"
    else if (ch === "'") out += "\\'"
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (CONTROL.test(ch)) {
      const code = ch.charCodeAt(0)
      // U+2028 and U+2029 are above \xFF, so they stay as the character; they are still line breaks to some readers, which is why they need $'...' at all.
      out += code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : ch
    } else out += ch
  }
  return `$'${out}'`
}
