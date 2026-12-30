/**
 * daemon/passkeys.ts — a WebAuthn authenticator for passkeys held in the vault.
 *
 * Chrome hands the extension each create/get request as JSON
 * (chrome.webAuthenticationProxy). The extension relays it here, this module
 * answers it, and the private key never leaves the daemon.
 */

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"

const PREFIX = "interceptor-passkey:"
const ES256 = -7
const USER_PRESENT = 0x01, USER_VERIFIED = 0x04, ATTESTED_DATA = 0x40

export type Passkey = {
  credentialId: string
  /** PKCS#8 DER, base64url. */
  privateKey: string
  rpId: string
  userHandle: string
}

/** The answer Chrome expects: a response, or the DOMException the page sees. */
export type PasskeyReply = { responseJson: string } | { error: { name: string; message: string } }

export class PasskeyError extends Error {
  constructor(message: string, readonly domName = "NotAllowedError") { super(message) }
}

type Request = Record<string, unknown>

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest()
const text = (value: unknown) => typeof value === "string" ? value : ""
const record = (value: unknown): Request => value && typeof value === "object" && !Array.isArray(value) ? value as Request : {}

export function isPasskeyValue(value: string): boolean {
  return value.startsWith(PREFIX)
}

export function storedPasskey(passkey: Passkey): string {
  return PREFIX + JSON.stringify(passkey)
}

export function readPasskey(value: string): Passkey {
  if (!isPasskeyValue(value)) throw new PasskeyError("the stored value is not a passkey")
  let p: Request = {}
  try { p = record(JSON.parse(value.slice(PREFIX.length))) } catch {}
  if (!text(p.credentialId) || !text(p.privateKey) || !text(p.rpId)) throw new PasskeyError("the stored passkey is damaged; enroll again")
  return { credentialId: text(p.credentialId), privateKey: text(p.privateKey), rpId: text(p.rpId), userHandle: text(p.userHandle) }
}

/**
 * Chrome sets the page's real origin on the request, so it decides who is
 * asking. Only the page the caller was cleared for gets an answer, and never a
 * frame that another site embeds.
 */
function approvedOrigin(request: Request, rpId: string, host: string): string {
  const caller = record(record(request.extensions).remoteDesktopClientOverride)
  const origin = text(caller.origin)
  let from = ""
  try { from = new URL(origin).hostname } catch {}
  if (!from || from !== host) throw new PasskeyError(`the request came from ${from || "an unknown page"}, not from ${host}`)
  if (caller.sameOriginWithAncestors !== true) throw new PasskeyError("the request came from a frame inside another site")
  if (!rpId || (from !== rpId && !from.endsWith("." + rpId))) throw new PasskeyError(`${from} may not use a passkey for ${rpId || "an unknown site"}`)
  return origin
}

function clientData(type: "webauthn.create" | "webauthn.get", request: Request, origin: string): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge: text(request.challenge), origin, crossOrigin: false }))
}

/** The counter is always 0: a site skips the counter check when it never moves, so nothing has to be written back. */
function authenticatorData(rpId: string, flags: number, attested: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([sha256(rpId), Buffer.from([flags]), Buffer.alloc(4), attested])
}

function cborBytes(bytes: Buffer): Buffer {
  const head = bytes.length < 24 ? [0x40 | bytes.length] : bytes.length < 256 ? [0x58, bytes.length] : [0x59, bytes.length >> 8, bytes.length & 0xff]
  return Buffer.concat([Buffer.from(head), bytes])
}

const cborText = (value: string) => Buffer.concat([Buffer.from([0x60 | value.length]), Buffer.from(value)])

/** COSE_Key: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y} */
function coseKey(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: "jwk" })
  const x = Buffer.from(jwk.x!, "base64url"), y = Buffer.from(jwk.y!, "base64url")
  return Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]), cborBytes(x), Buffer.from([0x22]), cborBytes(y)])
}

/** Answer navigator.credentials.create(). The caller keeps the passkey until the person's site confirms it. */
export function createPasskey(request: Request, host: string): { passkey: Passkey; responseJson: string } {
  // Chrome fills rp.id in with the page's host when the site leaves it out.
  const rpId = (text(record(request.rp).id) || host).toLowerCase()
  const origin = approvedOrigin(request, rpId, host)
  const algorithms = Array.isArray(request.pubKeyCredParams) ? request.pubKeyCredParams.map((p) => record(p).alg) : []
  if (algorithms.length > 0 && !algorithms.includes(ES256)) throw new PasskeyError("the site does not accept ES256 passkeys", "NotSupportedError")

  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const id = randomBytes(32)
  const attested = Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, coseKey(publicKey)])
  const authData = authenticatorData(rpId, USER_PRESENT | USER_VERIFIED | ATTESTED_DATA, attested)
  const attestationObject = Buffer.concat([
    Buffer.from([0xa3]), cborText("fmt"), cborText("none"), cborText("attStmt"), Buffer.from([0xa0]), cborText("authData"), cborBytes(authData),
  ])
  const credentialId = b64(id)
  return {
    passkey: { credentialId, privateKey: b64(privateKey.export({ format: "der", type: "pkcs8" })), rpId, userHandle: text(record(request.user).id) },
    responseJson: JSON.stringify({
      id: credentialId, rawId: credentialId, type: "public-key", authenticatorAttachment: "platform",
      response: {
        clientDataJSON: b64(clientData("webauthn.create", request, origin)),
        attestationObject: b64(attestationObject),
        authenticatorData: b64(authData),
        publicKey: b64(publicKey.export({ format: "der", type: "spki" })),
        publicKeyAlgorithm: ES256,
        transports: ["internal"],
      },
      clientExtensionResults: record(request.extensions).credProps === true ? { credProps: { rk: true } } : {},
    }),
  }
}

/** Answer navigator.credentials.get(). */
export function signInWithPasskey(passkey: Passkey, request: Request, host: string): { responseJson: string } {
  const rpId = (text(request.rpId) || host).toLowerCase()
  const origin = approvedOrigin(request, rpId, host)
  if (rpId !== passkey.rpId) throw new PasskeyError(`the site asked for a ${rpId} passkey, and this one is for ${passkey.rpId}`)
  const allowed = Array.isArray(request.allowCredentials) ? request.allowCredentials.map((c) => text(record(c).id)) : []
  if (allowed.length > 0 && !allowed.includes(passkey.credentialId)) throw new PasskeyError("the site does not list this passkey for the account it is signing in")

  const client = clientData("webauthn.get", request, origin)
  const authData = authenticatorData(rpId, USER_PRESENT | USER_VERIFIED)
  const key = createPrivateKey({ key: Buffer.from(passkey.privateKey, "base64url"), format: "der", type: "pkcs8" })
  return {
    responseJson: JSON.stringify({
      id: passkey.credentialId, rawId: passkey.credentialId, type: "public-key", authenticatorAttachment: "platform",
      response: {
        clientDataJSON: b64(client),
        authenticatorData: b64(authData),
        signature: b64(sign("sha256", Buffer.concat([authData, sha256(client)]), key)),
        ...(passkey.userHandle ? { userHandle: passkey.userHandle } : {}),
      },
      clientExtensionResults: {},
    }),
  }
}

// ── one ceremony at a time per browser profile ───────────────────────────────

/** How long the profile's own passkeys may stay out of reach while a click is awaited. */
export const ARMED_MS = 60_000
/** How long a created passkey waits for `save` after the page has it. */
export const UNSAVED_MS = 10 * 60_000

export type Ceremony = {
  token: string
  contextId?: string
  name: string
  /** The page host the person or the vault policy cleared. */
  host: string
  mode: "enroll" | "use"
  /** Set for `use` until the sign-in, and for `enroll` once the page created it. */
  passkey?: Passkey
  outcome: "waiting" | "answered" | "expired"
  /** Why the last request was refused; the page only sees NotAllowedError. */
  refused?: string
  timer?: ReturnType<typeof setTimeout>
}

export class Ceremonies {
  private byContext = new Map<string, Ceremony>()

  /** `release` detaches the browser; it runs when the time limit ends a ceremony that nobody answered. */
  constructor(private release: (c: Ceremony) => void, private armedMs = ARMED_MS, private unsavedMs = UNSAVED_MS) {}

  start(fields: Pick<Ceremony, "contextId" | "name" | "host" | "mode" | "passkey">): Ceremony {
    this.end(fields.contextId)
    const c: Ceremony = { ...fields, token: randomBytes(24).toString("base64url"), outcome: "waiting" }
    this.byContext.set(fields.contextId ?? "", c)
    c.timer = setTimeout(() => { c.outcome = "expired"; c.passkey = undefined; this.release(c) }, this.armedMs)
    c.timer.unref?.()
    return c
  }

  get(contextId?: string): Ceremony | undefined {
    return this.byContext.get(contextId ?? "")
  }

  /** The enrollment under this name, whichever browser it runs in. A name that two browsers enroll needs the browser named. */
  enrolling(name: string): Ceremony | undefined {
    const found = this.enrollments(name), live = found.filter((c) => c.outcome !== "expired")
    const created = live.filter((c) => c.passkey)
    // The one that the page created, before one that waits, before one that timed out.
    const [only, another] = created.length === 1 ? created : live.length ? live : found
    return another ? undefined : only
  }

  enrollments(name: string): Ceremony[] {
    return [...this.byContext.values()].filter((c) => c.mode === "enroll" && c.name === name)
  }

  /** What the person is told while another name in this browser still waits for its click. The same name starts over. */
  busy(contextId: string | undefined, name: string): string | undefined {
    const c = this.get(contextId)
    return c?.outcome === "waiting" && c.name !== name ? `the passkey '${c.name}' is waiting for its click in this browser, and only one can. Wait until its time is over, ${ARMED_MS / 1000} seconds at most. If it is your own, 'interceptor passkey done' ends it` : undefined
  }

  end(contextId?: string): Ceremony | undefined {
    const c = this.get(contextId)
    if (c) { clearTimeout(c.timer); this.byContext.delete(contextId ?? "") }
    return c
  }

  /**
   * Answer one relayed request. The token was given to the extension only, so
   * another local client that speaks to the daemon cannot ask for a signature.
   */
  answer(event: { token?: unknown; kind?: unknown; details?: unknown }): { ceremony: Ceremony; reply: PasskeyReply; done: boolean } | undefined {
    const c = [...this.byContext.values()].find((it) => it.token === event.token)
    if (!c) return undefined
    const refuse = (err: unknown) => {
      const known = err instanceof PasskeyError
      c.refused = known ? err.message : "the request could not be read"
      return { ceremony: c, reply: { error: { name: known ? err.domName : "NotAllowedError", message: "Interceptor did not answer this request" } }, done: false }
    }
    try {
      if (c.outcome !== "waiting") throw new PasskeyError("nothing is waiting for a passkey request")
      if (event.kind !== (c.mode === "enroll" ? "create" : "get")) throw new PasskeyError(c.mode === "enroll" ? "the page asked to sign in, not to create a passkey" : "the page asked to create a passkey, not to sign in")
      const request = record(JSON.parse(text(event.details)))
      let responseJson: string
      if (c.mode === "enroll") {
        const made = createPasskey(request, c.host)
        c.passkey = made.passkey
        responseJson = made.responseJson
      } else {
        responseJson = signInWithPasskey(c.passkey!, request, c.host).responseJson
        c.passkey = undefined
      }
      c.outcome = "answered"
      c.refused = undefined
      clearTimeout(c.timer)
      c.timer = setTimeout(() => { if (this.get(c.contextId) === c) this.end(c.contextId) }, this.unsavedMs)
      c.timer.unref?.()
      return { ceremony: c, reply: { responseJson }, done: true }
    } catch (err) { return refuse(err) }
  }
}
