/**
 * daemon/passkeys.ts — passkeys held by the vault.
 *
 * The vault item is one WebAuthn credential, private key included, in the shape
 * the browser's virtual authenticator exports and accepts. It is only ever
 * handed back to that authenticator, on the site the passkey belongs to.
 *
 * Pure Node/Bun, no daemon imports, so every rule here is unit-testable.
 */

const PREFIX = "interceptor-passkey:"

export type PasskeyCredential = {
  credentialId: string
  privateKey: string
  rpId: string
  isResidentCredential: boolean
  userHandle?: string
  signCount: number
  /** Sites check that these never change, so they are kept as enrolled. */
  backupEligibility?: boolean
  backupState?: boolean
}

export function isPasskeyValue(value: string): boolean {
  return value.startsWith(PREFIX)
}

/** Copies the known fields only: the account name and display name are not needed to sign in. */
function credentialFrom(raw: unknown): PasskeyCredential {
  const c = raw as Record<string, unknown> | null
  if (!c || typeof c !== "object" || typeof c.credentialId !== "string" || !c.credentialId || typeof c.privateKey !== "string" || !c.privateKey || typeof c.rpId !== "string" || !c.rpId) {
    throw new Error("the browser returned no usable passkey")
  }
  return {
    credentialId: c.credentialId,
    privateKey: c.privateKey,
    rpId: c.rpId.toLowerCase(),
    isResidentCredential: c.isResidentCredential === true,
    ...(typeof c.userHandle === "string" ? { userHandle: c.userHandle } : {}),
    signCount: Number.isSafeInteger(c.signCount) ? c.signCount as number : 0,
    ...(typeof c.backupEligibility === "boolean" ? { backupEligibility: c.backupEligibility } : {}),
    ...(typeof c.backupState === "boolean" ? { backupState: c.backupState } : {}),
  }
}

/** The passkey the page just created. One tab enrolls one passkey. */
export function enrolledPasskey(credentials: unknown, pageHost: string): PasskeyCredential {
  const list = Array.isArray(credentials) ? credentials : []
  if (list.length === 0) throw new Error("the page has not created a passkey yet; click its create-passkey control, then save again")
  if (list.length > 1) throw new Error(`the page created ${list.length} passkeys; run 'interceptor passkey done', remove them on the site, and enroll once`)
  const credential = credentialFrom(list[0])
  if (pageHost !== credential.rpId && !pageHost.endsWith("." + credential.rpId)) throw new Error(`the passkey belongs to ${credential.rpId}, not to the current page on ${pageHost}`)
  return credential
}

export function storedPasskey(credential: PasskeyCredential): string {
  return PREFIX + JSON.stringify(credential)
}

/**
 * The credential to load for one sign-in. Sites refuse a signature counter
 * that does not grow, so it is the clock: always higher than the last sign-in,
 * with nothing to write back and nothing to lose if the browser closes.
 */
export function passkeyForSignIn(value: string, nowMs = Date.now()): PasskeyCredential {
  if (!isPasskeyValue(value)) throw new Error("the stored value is not a passkey")
  const credential = credentialFrom(JSON.parse(value.slice(PREFIX.length)))
  return { ...credential, signCount: Math.max(credential.signCount + 1, Math.floor(nowMs / 1000)) }
}
