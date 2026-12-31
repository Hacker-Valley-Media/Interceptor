/**
 * shared/mask.ts: secret-looking values in addresses and in text. No imports: the extension's recorder uses it too,
 * so that such a value is never written down in the first place.
 */

const MASK = "[masked]"
const NAME = "passw(?:or)?d|passcode|passphrase|pwd|secret|token|(?:api|private|access)[_ -]?key|credential|csrf|xsrf|jwt|session[_-]?id|signature"
/** A name in an address whose value is a secret. Short names count only as the whole name. */
const SECRET_PARAM = new RegExp(`${NAME}|auth(?!or)|\\b(?:key|code|sig|sid|pass|pin|otp|session|cookie)$`, "i")
/** A place in an address after which a long random part lets anyone in: /reset/<it>, hooks.slack.com/services/<it> */
const SECRET_PLACE = /reset|invit|token|magic|verif|confirm|activat|hook|auth|login|signin|session|share|unsubscribe/i
/** Too long and too mixed to be a word. Ids with dashes (UUIDs) and page names pass. */
const RANDOM = /(?<![A-Za-z0-9])(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{20,}|(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]{20,}/
/** A UUID passes as a page id, but after a secret place it is the key itself, so it is hidden there. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KNOWN_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\b(?:eyJ[\w-]{8,}\.[\w.-]+|sk[-_][\w-]{16,}|gh[a-z]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|A[KS]IA[A-Z0-9]{16}|AIza[\w-]{30,}|ya29\.[\w-]{10,})/g
const ADDRESS = /(?:\b[a-z][\w+.-]{0,20}:\/\/|(?<![\w:/.])\/)[^\s"'<>\\]+/gi
// JSON inside a JSON string writes a quote in the value as \\\" and a backslash as \\\\.
const QUOTED = String.raw`\\["'](?:\\{4}|\\{3}["']|(?!\\["']).)*(?:\\["'])?|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?`
const field = (names: string, bare: string): RegExp => new RegExp(String.raw`((?:${names})(?:\\?["'])?\s*[:=]\s*)(?!\s*\[masked\])(${QUOTED}|${bare})`, "gi")
const HEADER = field("authorization|cookie", String.raw`[^\r\n"']+`) // the rest of the line
const BARE = String.raw`[^\s"'\\,;&<>)}\]]+`
const FIELD = field(`(?:${NAME})[\\w-]*`, BARE)
/** JSON in JSON in JSON: every level doubles the backslashes before a quote, and the value ends at the same number of them. */
const DEEP_FIELD = new RegExp(String.raw`((?:(?:${NAME})[\w-]*|authorization|cookie)\\{2,}["']\s*[:=]\s*)(?!\[masked\])(?:(\\{2,}["'])[\s\S]*?(?:(?<!\\)\2|$)|${BARE})`, "gi")

function decoded(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** Works on whole, relative and broken addresses alike, and leaves the rest of the address as it was. */
export function maskUrl(url: string): string {
  if (/^data:/i.test(url)) return `data:${MASK}` // the address is the content
  const cut = url.search(/[?#]/)
  let secretPlace = false
  const path = (cut < 0 ? url : url.slice(0, cut)).replace(/\/\/[^/]*@/, `//${MASK}@`).split("/").map(part => {
    if (secretPlace && (RANDOM.test(part) || UUID.test(part))) return MASK
    secretPlace ||= SECRET_PLACE.test(part)
    return part
  }).join("/")
  const rest = (cut < 0 ? "" : url.slice(cut)).replace(/([?&;#])([^=&;#]*)(?:=([^&;#]*))?/g, (all, sep: string, key: string, value?: string) => {
    if (value === undefined) return RANDOM.test(key) ? sep + MASK : all
    const plain = decoded(value)
    return value && (SECRET_PARAM.test(decoded(key)) || RANDOM.test(plain) || maskSecrets(plain) !== plain) ? `${sep}${key}=${MASK}` : all
  })
  return (path + rest).replace(KNOWN_KEY, MASK)
}

/** Secret-looking values in any text: addresses, `password: x`, `"token":"x"`, cookie lines, known key formats. */
export function maskSecrets(text: string): string {
  const hide = (_: string, name: string, value: string): string => {
    const quote = /^\\?["']/.exec(value)?.[0] ?? ""
    return name + quote + MASK + quote
  }
  return text.replace(KNOWN_KEY, MASK).replace(ADDRESS, a => maskUrl(a)).replace(HEADER, hide).replace(FIELD, hide)
    .replace(/\b(bearer|basic)\s+(?=\S*\d)[\w.~+/=-]{8,}/gi, `$1 ${MASK}`)
    .replace(DEEP_FIELD, `$1$2${MASK}$2`)
}
