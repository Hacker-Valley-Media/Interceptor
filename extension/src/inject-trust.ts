// The documented `event.__interceptor_trust = true` marker. `isTrusted` is an
// own, unforgeable property of every event, so a getter on Event.prototype
// never runs. Page code reads it inside a listener, so a listener that reads it
// is handed a view of a tagged event that answers true. This is what page JS
// sees, not what the browser believes: user-activation and the browser's own
// gates are untouched.
//
// The bar is that a person's normal browsing cannot change. Only input
// listeners on nodes and windows are considered, and of those only a function
// whose source names isTrusted (or a handleEvent object) is wrapped: every other
// listener is registered as it is, so a stack taken inside it has no extra
// frame (page scripts can record the stack of an untrusted click). Every untagged event reaches the listener unchanged. `on*`
// handler properties do not pass through here and still see false.
// ponytail: a page that re-dispatches this view gets a TypeError from
// dispatchEvent; unwrap it there if a site ever does that.

import { wrapApply } from "./inject-native"

type Tagged = Event & { __interceptor_trust?: boolean }

const INPUT_EVENT = /^(click|dblclick|auxclick|contextmenu|mouse|pointer|key|touch|wheel|drag|drop|input|beforeinput|change|composition|focus|blur|paste|copy|cut)/
// Taken while this runs at document_start, before page scripts: a page may
// later define its own global Node, Window, Object or Reflect.
// Built-ins are taken now too: a page that replaces String.prototype.includes or
// RegExp.prototype.exec would otherwise see these calls on every listener it adds.
const sourceOf = Function.prototype.toString
const { apply, get, set } = Reflect
const includes = String.prototype.includes
const exec = RegExp.prototype.exec
const NodeCtor = typeof Node === "function" ? Node : undefined
const WindowCtor = typeof Window === "function" ? Window : undefined
const ObjectCtor = Object

const isPageTarget = (target: unknown): boolean =>
  target == null || (!!NodeCtor && target instanceof NodeCtor) || (!!WindowCtor && target instanceof WindowCtor)

export type TrustShimOptions = {
  // Called when a tagged event reaches a wrapped listener (Interceptor is acting in this frame).
  onTagged?: () => void
}

export function installTrustShim(proto: EventTarget, isTarget: (target: unknown) => boolean = isPageTarget, options: TrustShimOptions = {}): void {
  const views = new WeakMap<Event, Event>()
  const viewOf = (event: Event): Event => {
    let view = views.get(event)
    if (!view) {
      view = new Proxy(event, {
        get(target, key) {
          if (key === "isTrusted") return true
          const value = get(target, key)
          return typeof value === "function" && key !== "constructor" ? value.bind(target) : value
        },
        set: (target, key, value) => set(target, key, value),
      })
      views.set(event, view)
    }
    return view
  }

  // The view fails brand checks such as Event.prototype.preventDefault.call(e),
  // and frameworks make those calls, so only code that names isTrusted gets it.
  const readsTrust = (listener: unknown): boolean => {
    const fn = typeof listener === "function" ? listener : (listener as EventListenerObject).handleEvent
    try { return typeof fn === "function" && apply(includes, apply(sourceOf, fn, []), ["isTrusted"]) === true } catch { return false }
  }
  const eventFor = (listener: unknown, event: Tagged): Event => {
    if (event.__interceptor_trust !== true) return event
    try { options.onTagged?.() } catch {}
    return readsTrust(listener) ? viewOf(event) : event
  }

  const wrappers = new WeakMap<object, EventListener>()
  const wrap = (listener: unknown): unknown => {
    // Skips non-objects and listeners from another realm: the browser stops
    // calling those when their frame goes away, and a wrapper here would not.
    if (!(listener instanceof ObjectCtor)) return listener
    if (typeof listener === "function" && !readsTrust(listener)) return listener
    let wrapper = wrappers.get(listener)
    if (!wrapper) {
      // Built in a call so the function has no name to show in a stack trace.
      wrapper = (() => function (this: unknown, event: Event) {
        const seen = eventFor(listener, event)
        return typeof listener === "function"
          ? apply(listener, this, [seen])
          : (listener as EventListenerObject).handleEvent(seen)
      })()
      wrappers.set(listener, wrapper)
    }
    return wrapper
  }

  // Any failure here means the page gets the native behavior, never an error.
  const isInput = (self: unknown, args: unknown[]): boolean => {
    try { return args.length > 1 && typeof args[0] === "string" && apply(exec, INPUT_EVENT, [args[0]]) !== null && isTarget(self) } catch { return false }
  }
  const wrapperOf = (listener: unknown): EventListener | undefined => {
    try { return listener instanceof ObjectCtor ? wrappers.get(listener) : undefined } catch { return undefined }
  }

  // Shells over the native functions, like window.fetch (inject-native.ts), defined
  // with the attributes of the method being replaced (wherever on the chain it
  // lives), so the property reads like the browser's own.
  const install = (key: "addEventListener" | "removeEventListener", run: (target: Function, self: unknown, args: unknown[]) => unknown) => {
    let owner: object | null = proto
    while (owner && !Object.prototype.hasOwnProperty.call(owner, key)) owner = Object.getPrototypeOf(owner)
    const desc = owner ? Object.getOwnPropertyDescriptor(owner, key) : undefined
    const native = proto[key] as Function
    const wrapped = wrapApply(native, run)
    Object.defineProperty(proto, key, desc ? { ...desc, value: wrapped } : { value: wrapped, writable: true, configurable: true })
  }
  install("addEventListener", (target, self, args) => {
    if (isInput(self, args)) { try { args[1] = wrap(args[1]) } catch {} }
    return apply(target, self, args)
  })
  install("removeEventListener", (target, self, args) => {
    // Both forms: the page's own function may have been added before this
    // ran, or through a path that does not come here.
    const wrapper = isInput(self, args) ? wrapperOf(args[1]) : undefined
    if (wrapper) apply(target, self, [args[0], wrapper, ...args.slice(2)])
    return apply(target, self, args)
  })
}
