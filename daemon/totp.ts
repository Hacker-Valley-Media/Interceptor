/**
 * daemon/totp.ts — authenticator codes for the vault (RFC 6238 over RFC 4226).
 *
 * The vault stores the seed; only `totpCode` output ever leaves the daemon.
 * Errors here never quote the input: it is the seed.
 *
 * Pure Node/Bun, no daemon imports, so every rule here is unit-testable.
 */

import { createHmac } from "node:crypto"

export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512"
export type TotpParams = { key: Buffer; algorithm: TotpAlgorithm; digits: number; period: number }

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
/** A code with less life than this is likely to expire before the page submits it. */
const MIN_CODE_LIFE_MS = 3_000

function decodeBase32(raw: string): Buffer {
  const text = raw.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase()
  const out: number[] = []
  let bits = 0, acc = 0
  for (const ch of text) {
    const v = BASE32.indexOf(ch)
    if (v === -1) throw new Error("authenticator setup key is not base32 (letters A-Z and digits 2-7)")
    acc = (acc << 5) | v
    bits += 5
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); acc &= (1 << bits) - 1 }
  }
  // Short enough to accept the 80-bit keys real sites issue, long enough to
  // refuse a 6-digit code or a word pasted by mistake.
  if (out.length < 10) throw new Error("authenticator setup key is too short (paste the setup key or otpauth:// URI, not a code)")
  return Buffer.from(out)
}

function encodeBase32(key: Buffer): string {
  let out = "", bits = 0, acc = 0
  for (const byte of key) {
    acc = (acc << 8) | byte
    bits += 8
    while (bits >= 5) { bits -= 5; out += BASE32[(acc >> bits) & 31] }
    acc &= (1 << bits) - 1
  }
  return bits > 0 ? out + BASE32[(acc << (5 - bits)) & 31] : out
}

/**
 * What to tell the person about a setup key that is stored, "" for a whole one. A key that lost a character still
 * gives codes, and all of them are wrong. A key of letters picked at random can look the same, so nothing is refused.
 */
export function keyWarning(raw: string): string {
  const key = (isOtpauthUri(raw) ? new URL(raw.trim()).searchParams.get("secret") ?? "" : raw).replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase()
  return encodeBase32(decodeBase32(key)) === key ? "" : "the setup key may be cut off: its end does not fit a whole key. If the site refuses the code, copy the key again, all of it, and store it again"
}

export function isOtpauthUri(raw: string): boolean {
  return /^\s*otpauth(-migration)?:/i.test(raw)
}

/** Accepts an `otpauth://totp/...` URI (what the QR code holds) or the bare base32 setup key. */
export function parseTotp(raw: string): TotpParams {
  if (!isOtpauthUri(raw)) return { key: decodeBase32(raw), algorithm: "SHA1", digits: 6, period: 30 }
  let uri: URL
  try { uri = new URL(raw.trim()) } catch { throw new Error("authenticator URI is not valid") }
  if (uri.protocol === "otpauth-migration:") throw new Error("this is a Google Authenticator bulk export; store each account's own otpauth:// URI or setup key")
  if (uri.host.toLowerCase() !== "totp") throw new Error("only time-based codes are supported (otpauth://totp/...)")
  const secret = uri.searchParams.get("secret")
  if (!secret) throw new Error("authenticator URI has no secret parameter")
  const algorithm = (uri.searchParams.get("algorithm") ?? "SHA1").toUpperCase().replace("-", "")
  if (algorithm !== "SHA1" && algorithm !== "SHA256" && algorithm !== "SHA512") throw new Error("authenticator algorithm must be SHA1, SHA256 or SHA512")
  const integer = (name: string, fallback: number, min: number, max: number) => {
    const text = uri.searchParams.get(name) ?? String(fallback)
    const n = /^\d+$/.test(text) ? Number(text) : NaN
    if (!(n >= min && n <= max)) throw new Error(`authenticator ${name} must be ${min} to ${max}`)
    return n
  }
  return { key: decodeBase32(secret), algorithm, digits: integer("digits", 6, 6, 8), period: integer("period", 30, 10, 300) }
}

/** The one form the vault stores. The account label and issuer are dropped: delivery never needs them. */
export function canonicalTotp(raw: string): string {
  const p = parseTotp(raw)
  return `otpauth://totp/interceptor?secret=${encodeBase32(p.key)}&algorithm=${p.algorithm}&digits=${p.digits}&period=${p.period}`
}

export function totpCode(p: TotpParams, nowMs: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / p.period)))
  const mac = createHmac(p.algorithm.toLowerCase(), p.key).update(counter).digest()
  const offset = mac[mac.length - 1] & 0x0f
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** p.digits).padStart(p.digits, "0")
}

export type TotpClock = { now: () => number; sleep: (ms: number) => Promise<unknown> }

/**
 * The current code, or the next one when the current one is about to expire.
 * `afterWait` runs only when it waited: the destination may have changed.
 */
export async function freshTotpCode(stored: string, clock: TotpClock = { now: Date.now, sleep: Bun.sleep }, afterWait?: () => Promise<void>): Promise<string> {
  const p = parseTotp(stored)
  const life = p.period * 1000 - (clock.now() % (p.period * 1000))
  if (life < MIN_CODE_LIFE_MS) {
    await clock.sleep(life)
    await afterWait?.()
  }
  return totpCode(p, clock.now())
}
