// The functions the page-world bundles put in place of the browser's own.
// Each name gets one padded shell, built by
// scripts/wrap-page-shells.ts around each bundle: V8 prints a function as
// `function NAME() { [native code] }` when the gap between its name and its
// "(" is longer than 65,534 characters (SharedFunctionInfo::
// SetFunctionTokenPosition stores the offset in 16 bits; JSFunction::ToString
// then prints native code). So the shells read as the browser's own in every
// realm, in error messages, and in Function.prototype.toString, with no
// toString patch and no Proxy.
//
// Keys are "<kind>:<name>": m = method, g = getter (property name), c = constructor.
// A wrapped function whose key is missing here falls back to an unpadded
// shell plus the toString mask; test/page-shells.test.ts checks the lists.
export const PAGE_SHELLS = {
  // Every frame, including frames from other sites: keep this list short,
  // each padded name costs a frame about 130 KB of heap.
  net: [
    "m:fetch", "m:open", "m:setRequestHeader", "m:send", "m:close", "m:postMessage", "m:sendBeacon",
    "c:XMLHttpRequest", "c:EventSource", "c:WebSocket", "c:BroadcastChannel",
  ],
  // The tab's own frames (inject-page.ts).
  page: [
    "m:addEventListener", "m:removeEventListener", "m:showOpenFilePicker",
    "m:requestAnimationFrame", "m:cancelAnimationFrame", "m:hasFocus",
    "g:isActive", "g:hasBeenActive", "g:visibilityState", "g:hidden",
  ],
  canvas: [
    "m:getContext", "m:beginPath", "m:moveTo", "m:lineTo", "m:stroke", "m:fill", "m:measureText",
    "m:fillText", "m:strokeText", "m:fillRect", "m:strokeRect", "m:clearRect", "m:drawImage",
  ],
} as const

export type PageBundle = keyof typeof PAGE_SHELLS

// More than V8's 65,534-character limit, whatever the name's length.
const PAD = "/*" + " ".repeat(65536) + "*/"

function shellSource(key: string): string {
  const [kind, name] = key.split(":")
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error(`bad shell name: ${key}`)
  if (kind === "m") return `"${key}":function(I){return({${name}${PAD}(){return A(I,this,arguments)}}).${name}}`
  if (kind === "g") return `"${key}":function(I){return D({get ${name}${PAD}(){return A(I,this,arguments)}},"${name}").get}`
  if (kind === "c") return `"${key}":function(I){return function ${name}${PAD}(){return new.target===void 0?A(I,this,arguments):C(I,arguments,new.target)}}`
  throw new Error(`bad shell kind: ${key}`)
}

// The bundle runs inside one strict function, so `__icShells` is a local the
// bundle reads as a free variable: nothing lands on the page's global object.
export function wrapWithShells(bundle: string, which: PageBundle): string {
  const table = PAGE_SHELLS[which].map(shellSource).join(",")
  return `(function(){"use strict";var A=Reflect.apply,C=Reflect.construct,D=Object.getOwnPropertyDescriptor;var __icShells={${table}};\n${bundle}\n})();\n`
}
