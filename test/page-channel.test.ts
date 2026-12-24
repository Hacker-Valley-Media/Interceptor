import { describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import { CH } from "../extension/src/page-channel"
import { isCrossOriginFrame } from "../extension/src/inject-native"
import { isReadAction } from "../extension/src/background/read-actions"

// the event channel shared by the page-world scripts, the content
// script, and the background; how the page-world bundles are built; and the
// check that keeps Interceptor out of other sites' frames.

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const buildSh = readFileSync(`${ROOT}scripts/build.sh`, "utf8")

describe("page channel", () => {
  test("every extension bundle in a build gets the same channel define", () => {
    const lines = buildSh.split("\n").filter((l) => /\bbun build extension\/src\//.test(l))
    expect(lines.length).toBeGreaterThanOrEqual(10)
    for (const line of lines) expect(line).toContain(`"$EXT_DEFINE"`)
    expect(buildSh.match(/^EXT_DEFINE=/gm)?.length).toBe(1)
  })

  test("the page-world bundles are IIFEs with minified identifiers", () => {
    for (const entry of ["inject-net", "inject-canvas"]) {
      const line = buildSh.split("\n").find((l) => l.includes(`bun build extension/src/${entry}.ts`))
      expect(line).toContain("--format=iife")
      expect(line).toContain("--minify-identifiers")
    }
  })

  test("stack frames through a wrapper carry no descriptive names", async () => {
    for (const entry of ["inject-net", "inject-canvas"]) {
      const result = await Bun.build({ entrypoints: [`${ROOT}extension/src/${entry}.ts`], target: "browser", format: "iife", minify: { identifiers: true } })
      const js = await result.outputs[0].text()
      for (const name of ["patchedFetch", "loadEmitter", "markActed", "replaceMethod", "wrapApply", "wrapConstruct", "isCrossOriginFrame", "claimRealm", "installTrustShim", "installRenderKeepalive", "patch2DPrototype", "patchGetContext"]) {
        expect(js).not.toContain(name)
      }
    }
  })

  test("names are distinct, share one prefix, and do not name the product", () => {
    const names = Object.values(CH)
    expect(new Set(names).size).toBe(names.length)
    const prefix = names[0].split(".")[0]
    for (const name of names) {
      expect(name.startsWith(`${prefix}.`)).toBe(true)
      expect(name.toLowerCase()).not.toContain("interceptor")
    }
  })

  test("the build define replaces the prefix in every name", async () => {
    const result = await Bun.build({ entrypoints: [`${ROOT}extension/src/inject-net.ts`], target: "browser", format: "iife", define: { __INTERCEPTOR_CHANNEL__: '"qzxwvut"' } })
    expect(result.success).toBe(true)
    const js = await result.outputs[0].text()
    expect(js).toContain("qzxwvut")
    expect(js).not.toContain("icdev")
  })

  test("an ESM bundle run as a classic script leaks its top-level names; the IIFE leaks none", async () => {
    const leaked = async (format: "esm" | "iife", entry = "inject-net") => {
      const result = await Bun.build({ entrypoints: [`${ROOT}extension/src/${entry}.ts`], target: "browser", format })
      const ctx = vm.createContext({})
      // Hoisted declarations land on the global before the first statement runs, even though this bare context throws.
      try { vm.runInContext(await result.outputs[0].text(), ctx) } catch {}
      return Object.keys(ctx)
    }
    expect(await leaked("esm")).toContain("wrapApply")
    expect(await leaked("iife")).toEqual([])
    expect(await leaked("esm", "inject-page")).toContain("installTrustShim")
    expect(await leaked("iife", "inject-page")).toEqual([])
  })
})

describe("cross-origin frame check", () => {
  // `origin` is the document's origin (window.origin); `locationOrigin` defaults to it.
  const frame = (origin: string, opts: { ancestors?: string[]; top?: unknown; locationOrigin?: string } = {}) => {
    const win: Record<string, unknown> = { origin, location: { origin: opts.locationOrigin ?? origin, ancestorOrigins: opts.ancestors } }
    win.top = opts.top === undefined ? win : opts.top
    return win as unknown as Window
  }

  test("the top frame is never cross-origin", () => {
    expect(isCrossOriginFrame(frame("https://app.example.com"))).toBe(false)
  })

  test("a sandboxed third-party frame inside the page is cross-origin", () => {
    const top = { location: { origin: "https://app.example.com" } }
    expect(isCrossOriginFrame(frame("https://widget.vendor.example", { ancestors: ["https://app.example.com", "https://app.example.com"], top }))).toBe(true)
  })

  test("a same-origin child (about:blank, srcdoc) keeps the hooks", () => {
    const top = { location: { origin: "https://www.upwork.com" } }
    expect(isCrossOriginFrame(frame("https://www.upwork.com", { ancestors: ["https://www.upwork.com"], top }))).toBe(false)
  })

  test("an about:srcdoc child keeps the hooks although location.origin reads \"null\"", () => {
    const top = { location: { origin: "https://page.test" } }
    expect(isCrossOriginFrame(frame("https://page.test", { locationOrigin: "null", ancestors: ["https://page.test"], top }))).toBe(false)
    expect(isCrossOriginFrame(frame("https://page.test", { locationOrigin: "null", top }))).toBe(false)
  })

  test("an opaque-origin sandboxed frame is cross-origin", () => {
    expect(isCrossOriginFrame(frame("null", { ancestors: ["https://page.test"], top: {} }))).toBe(true)
  })

  test("without ancestorOrigins, a throwing top.location means cross-origin", () => {
    const top = { get location() { throw new Error("SecurityError") } }
    expect(isCrossOriginFrame(frame("https://ad.example", { top }))).toBe(true)
    expect(isCrossOriginFrame(frame("https://page.test", { top: { location: { origin: "https://page.test" } } }))).toBe(false)
  })
})

describe("activation marking", () => {
  test("the background's own settle and input-watch probes are reads, so they never mark the frame as acted", () => {
    for (const type of ["dom_quiet", "input_watch", "input_watch_read", "wait_stable", "extract_text", "get_a11y_tree"]) expect(isReadAction(type)).toBe(true)
    for (const type of ["click", "input_text", "send_keys", "scroll", "file_upload"]) expect(isReadAction(type)).toBe(false)
  })
})
