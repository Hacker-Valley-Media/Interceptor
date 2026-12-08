// Page-world helpers shared by inject-net and inject-canvas (two bundles that
// run in the same realm). Everything a page could inspect must read as the
// browser's own. Nothing is stored on window, navigator, or a
// prototype: the bundles find each other through DOM events with per-build names.
//
// Wrappers are plain functions ("shells", extension/src/page-shells.ts) that
// V8 prints as native code in every realm. A plain function is an ordinary
// object, so the checks that catch a Proxy pass the native way: the
// cyclic-prototype test throws "Cyclic __proto__ value", Reflect.setPrototypeOf
// returns false, and builtin stack frames name the receiver "Function", not
// "Proxy". Where the shells do not print as native (Safari,
// the Bun test runtime) one masked Function.prototype.toString covers them.
//
// ponytail: a page callback that the browser runs during a wrapped call (a
// getter on fetch's init, a toString on a URL object) still sees our two
// frames under it; only errors the browser itself throws are cleaned.
import { CH } from "./page-channel"

declare const __icShells: Record<string, (impl: Function) => Function> | undefined

// Taken when the bundle starts, at document_start, before page scripts run.
export const natives = {
  apply: Reflect.apply,
  construct: Reflect.construct,
  dispatch: EventTarget.prototype.dispatchEvent,
  listen: EventTarget.prototype.addEventListener,
  CustomEvent: globalThis.CustomEvent,
  toString: Function.prototype.toString,
  slice: Array.prototype.slice,
  startsWith: String.prototype.startsWith,
  hasOwn: Object.prototype.hasOwnProperty,
  defineProperty: Object.defineProperty,
  getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
  getPrototypeOf: Object.getPrototypeOf,
  setPrototypeOf: Object.setPrototypeOf,
  ownKeys: Reflect.ownKeys,
  isArray: Array.isArray,
  Error: globalThis.Error,
  Promise: globalThis.Promise,
  promiseReject: Promise.reject,
  DOMException: (globalThis as { DOMException?: Function }).DOMException,
  captureStackTrace: (Error as unknown as { captureStackTrace?: (target: object, fn?: Function) => void }).captureStackTrace,
  // True only for real error objects (an [[ErrorData]] slot), without running
  // page code: a Proxy answers false and none of its traps run.
  isError: (Error as unknown as { isError?: (value: unknown) => boolean }).isError,
}

const doc = (): Document | undefined => (typeof document === "undefined" ? undefined : document)

export function emit(target: EventTarget | undefined, type: string, detail?: unknown, bubbles = false): void {
  if (!target) return
  try { natives.apply(natives.dispatch, target, [new natives.CustomEvent(type, { detail, bubbles })]) } catch {}
}

export function on<E extends Event = CustomEvent>(target: EventTarget | undefined, type: string, fn: (e: E) => void, capture = false): void {
  if (!target) return
  try { natives.apply(natives.listen, target, [type, fn, capture]) } catch {}
}

// The frame belongs to another site than the tab (an embedded widget, an ad, a payment frame). location.ancestorOrigins
// ends with the top frame's origin in Chromium and Safari; elsewhere reading
// top.location throws for another origin.
//
// The frame's own origin is window.origin, the document's origin: an about:srcdoc
// or about:blank child inherits its parent's, while location.origin reads "null"
// for about:srcdoc (an opaque URL), which would wrongly treat srcdoc frames as foreign.
export function isCrossOriginFrame(win: Window = window): boolean {
  try { if (win === win.top) return false } catch { return true }
  let own: string
  try { own = typeof win.origin === "string" ? win.origin : win.location.origin } catch { return true }
  try {
    const ancestors = win.location.ancestorOrigins
    if (ancestors && ancestors.length > 0) return ancestors[ancestors.length - 1] !== own
  } catch {}
  try { return win.top!.location.origin !== own } catch { return true }
}

// One install per realm: true for the first caller, false after. A page cannot
// answer the probe because it does not know the event name.
export function claimRealm(name: string): boolean {
  const d = doc()
  if (!d) return true
  const probe: { here?: boolean } = {}
  emit(d, name, probe)
  if (probe.here) return false
  on(d, name, (e: CustomEvent) => {
    const detail = e.detail as { here?: boolean } | null
    if (detail && typeof detail === "object") detail.here = true
  })
  return true
}

type Register = (wrapper: object, original: Function) => void
let register: Register | null = null

// Fallback only: the first bundle in a realm whose shells do not print as
// native masks toString; the second hands its pairs over.
function maskRegister(): Register {
  if (register) return register
  const d = doc()
  const probe: { add?: Register } = {}
  emit(d, CH.mask, probe)
  if (typeof probe.add === "function") return (register = probe.add)
  const originals = new WeakMap<object, Function>()
  const native = natives.toString
  // A property key, not a function name: the minifier keeps it.
  const masked = ({ toString(this: unknown) {
    return natives.apply(native, originals.get(this as object) ?? this, [])
  } }).toString
  originals.set(masked, native)
  try { Function.prototype.toString = masked } catch {}
  const add: Register = (wrapper, original) => { originals.set(wrapper, original) }
  on(d, CH.mask, (e: CustomEvent) => {
    const detail = e.detail as { add?: Register } | null
    if (detail && typeof detail === "object") detail.add = add
  })
  return (register = add)
}

export function mask<T extends object>(wrapper: T, original: Function): T {
  try { maskRegister()(wrapper, original) } catch {}
  return wrapper
}

type Kind = "m" | "g" | "c"
const shellTable = typeof __icShells === "object" && __icShells !== null ? __icShells : undefined

// Same shape as a padded shell, without the padding: used when the bundle was
// not wrapped (tests) or a key is missing from page-shells.ts.
function plainShell(kind: Kind, name: string, impl: Function): Function {
  const { apply, construct } = natives
  if (kind === "g") return natives.getOwnPropertyDescriptor({ get [name]() { return apply(impl, this, arguments) } }, name)!.get!
  if (kind === "c") {
    const fn = function (this: unknown) {
      return new.target === undefined ? apply(impl, this, arguments) : construct(impl, arguments, new.target)
    }
    natives.defineProperty(fn, "name", { value: name })
    return fn
  }
  return ({ [name](this: unknown) { return apply(impl, this, arguments) } })[name]
}

function shell(kind: Kind, name: string, original: Function, impl: Function): Function {
  const make = shellTable?.[`${kind}:${name}`]
  const fn = make ? make(impl) : plainShell(kind, name, impl)
  try { natives.defineProperty(fn, "length", { value: original.length }) } catch {}
  try {
    if (natives.apply(natives.toString, fn, []) !== natives.apply(natives.toString, original, [])) mask(fn, original)
  } catch {}
  return fn
}

// Error.isError (Chrome 134+, Safari 26+) reads the [[ErrorData]] slot and runs
// no page code. Older engines fall back to instanceof, which a thrown Proxy
// can observe through its getPrototypeOf trap.
function isRealError(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false
  if (natives.isError) return natives.isError(value)
  return value instanceof natives.Error || (!!natives.DOMException && value instanceof natives.DOMException)
}

// A real error's own string property, read from its descriptor: no getter and
// no Proxy trap of the page runs. Undefined for anything else.
export function ownString(value: unknown, key: string): string | undefined {
  try {
    if (!isRealError(value)) return undefined
    const desc = natives.getOwnPropertyDescriptor(value as object, key)
    return desc && "value" in desc && typeof desc.value === "string" ? desc.value : undefined
  } catch { return undefined }
}

// An error the browser threw inside a wrapped call (a WebIDL argument or
// receiver error, a DOMException): its stack holds our frames above the page's.
// Errors a page callback threw keep their stack, and a value that is not a real
// error object is never inspected.
function fromBrowser(e: unknown): boolean {
  try {
    if (!isRealError(e) || !natives.apply(natives.hasOwn, e as object, ["stack"])) return false
    if (natives.DOMException && e instanceof natives.DOMException) return true
    const message = ownString(e, "message")
    return message !== undefined &&
      (natives.apply(natives.startsWith, message, ["Failed to "]) as boolean || message === "Illegal invocation")
  } catch { return false }
}

// Re-capture the stack from the shell's caller: the frames match a direct call
// of the native function, and the stack property keeps its native accessor.
export function cleanStack(e: unknown, fn: Function): void {
  if (!natives.captureStackTrace || !fromBrowser(e)) return
  try { natives.captureStackTrace(e as object, fn) } catch {}
}

// fetch() rejects later with an error whose stack Chrome took when fetch() was
// called, our frames included. A site captured at that moment, without them,
// supplies the frames when the rejection arrives.
export function stackSite(fn: Function): object | undefined {
  if (!natives.captureStackTrace) return undefined
  const site = {}
  try { natives.captureStackTrace(site, fn) } catch { return undefined }
  return site
}

// V8's stack header (ErrorUtils::ToString).
function stackHeader(e: object): string {
  const rawName = (e as { name?: unknown }).name
  const rawMessage = (e as { message?: unknown }).message
  const name = rawName === undefined ? "Error" : String(rawName)
  const message = rawMessage === undefined ? "" : String(rawMessage)
  if (name === "") return message
  if (message === "") return name
  return `${name}: ${message}`
}

// Rebuild a rejected error's stack from the site. The structured frames are
// read with our own prepareStackTrace for a moment, so no page code runs;
// a page that set Error.prepareStackTrace gets its own formatter called with
// the page's frames, as V8 would.
export function restack(e: unknown, site: object | undefined): void {
  if (!site || !fromBrowser(e)) return
  try {
    const E = natives.Error as unknown as { prepareStackTrace?: unknown }
    const own = natives.getOwnPropertyDescriptor(E, "prepareStackTrace")
    if (own && !("value" in own)) return
    const pageFormat = own?.value
    let frames: unknown
    E.prepareStackTrace = (_e: unknown, callSites: unknown) => callSites
    try { frames = (site as { stack?: unknown }).stack } finally {
      if (own) E.prepareStackTrace = pageFormat
      else delete E.prepareStackTrace
    }
    if (!natives.isArray(frames)) return
    const target = e as { stack?: unknown }
    if (typeof pageFormat === "function") {
      target.stack = natives.apply(pageFormat, natives.Error, [e, frames])
      return
    }
    // The browser's own header line: Chrome's can differ from "name: message"
    // (a bad fetch URL reads "TypeError: Failed to parse URL from ..." while the
    // message carries a "Failed to execute 'fetch' on 'Window': " prefix). With no
    // page formatter installed, reading the stack runs no page code.
    const original = target.stack
    let text = stackHeader(e as object)
    if (typeof original === "string") {
      const cut = original.indexOf("\n    at ")
      text = cut < 0 ? original : original.slice(0, cut)
    }
    for (const frame of frames as unknown[]) text += "\n    at " + frame
    target.stack = text
  } catch {}
}

type ApplyRun<T> = (original: T, self: unknown, args: unknown[], shellFn: Function) => unknown

// A call-through wrapper: `run` gets the native function, the receiver, the
// arguments, and the shell (for stackSite).
export function wrapApply<T extends Function>(original: T, run: ApplyRun<T>, name?: string): T {
  let fn: Function
  const impl = function (this: unknown) {
    try { return run(original, this, natives.apply(natives.slice, arguments, []) as unknown[], fn) }
    catch (e) { cleanStack(e, fn); throw e }
  }
  // A bound native (some test DOMs) is named "bound fetch"; the shell takes the browser name.
  const base = name ?? original.name
  fn = shell("m", natives.apply(natives.startsWith, base, ["bound "]) ? base.slice(6) : base, original, impl)
  return fn as unknown as T
}

// A constructor wrapper. `build` must create the instance with
// natives.construct(original, args, newTarget) so subclasses keep working.
// Without `new` the native runs and throws its own error. The wrapper takes
// the native's prototype (read-only), [[Prototype]], and static constants
// (WebSocket.OPEN), and `prototype.constructor` points at it.
export function wrapConstruct<T extends Function>(original: T, build: (args: unknown[], newTarget: Function) => object): T {
  let fn: Function
  const impl = function (this: unknown) {
    const args = natives.apply(natives.slice, arguments, []) as unknown[]
    try { return new.target === undefined ? natives.apply(original, this, args) : build(args, new.target) }
    catch (e) { cleanStack(e, fn); throw e }
  }
  fn = shell("c", original.name, original, impl)
  try {
    const proto = (original as unknown as { prototype?: object }).prototype
    natives.defineProperty(fn, "prototype", { value: proto, writable: false })
    natives.setPrototypeOf(fn, natives.getPrototypeOf(original))
    for (const key of natives.ownKeys(original)) {
      if (key === "length" || key === "name" || key === "prototype") continue
      const desc = natives.getOwnPropertyDescriptor(original, key)
      if (desc) natives.defineProperty(fn, key, desc)
    }
    const desc = proto && natives.getOwnPropertyDescriptor(proto, "constructor")
    if (proto && desc && "value" in desc) natives.defineProperty(proto, "constructor", { ...desc, value: fn })
  } catch {}
  return fn as unknown as T
}

// Replace a method on the object that defines it (the nearest owner on the
// prototype chain), keeping its attributes. Assigning instead would create a
// new, enumerable own property when the method is inherited.
export function replaceMethod(obj: object, key: string, make: (original: Function) => Function): boolean {
  let owner: object | null = obj
  while (owner && !natives.apply(natives.hasOwn, owner, [key])) owner = natives.getPrototypeOf(owner)
  if (!owner) return false
  const desc = natives.getOwnPropertyDescriptor(owner, key)
  if (!desc || typeof desc.value !== "function") return false
  natives.defineProperty(owner, key, { ...desc, value: make(desc.value) })
  return true
}

// Replace an accessor's getter on the object that owns it, keeping its other attributes.
export function wrapGetter(owner: object, key: string, run: (get: () => unknown, self: unknown) => unknown): boolean {
  const desc = natives.getOwnPropertyDescriptor(owner, key)
  if (!desc || typeof desc.get !== "function") return false
  const get = desc.get
  let fn: Function
  const impl = function (this: unknown) {
    try { return run(get as () => unknown, this) } catch (e) { cleanStack(e, fn); throw e }
  }
  fn = shell("g", key, get, impl)
  natives.defineProperty(owner, key, { ...desc, get: fn as () => unknown })
  return true
}
