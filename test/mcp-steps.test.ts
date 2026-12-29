// MCP steps run in order, each gated like a single call.
import { expect, test } from "bun:test"
import { runSteps } from "../cli/mcp/server"
import { classify } from "../cli/mcp/tiers"

const session = { group: "mcp-test", allowEnv: undefined, fence: true }

test("steps run in order and the first error stops the list", async () => {
  const ran: string[] = []
  const fake = async (_s: string, verb: string) => {
    ran.push(verb)
    return verb === "click" ? { content: [{ type: "text" as const, text: "error: stale element" }], isError: true } : { content: [{ type: "text" as const, text: `${verb} ok` }] }
  }
  const r = await runSteps([{ verb: "open", args: ["https://example.com"] }, { verb: "click", args: ["e5"] }, { verb: "read" }], session, {}, fake as never)
  expect(ran).toEqual(["open", "click"])
  expect(r.isError).toBe(true)
  const text = r.content.map(c => (c as { text?: string }).text).join("\n")
  expect(text).toContain("[1/3] open https://example.com")
  expect(text).toContain("[2/3] click e5  (failed)")
  expect(text).toContain("stopped at step 2 of 3")
})

test("desktop callers can request typed steps without losing warnings or the first refusal", async () => {
  const fake = async (_surface: string, verb: string) => verb === "screenshot"
    ? { content: [{ type: "text" as const, text: "warning: cropped" }], structuredContent: { width: 80 } }
    : { content: [{ type: "text" as const, text: "refused" }], isError: true }
  const steps = [{ verb: "screenshot" }, { verb: "click" }, { verb: "read" }]
  const legacy = await runSteps(steps, session, {}, fake, "desktop")
  const typed = await runSteps(steps, session, { structuredSteps: true }, fake, "desktop")
  expect(legacy.structuredContent).toBeUndefined()
  expect(typed.content).toEqual(legacy.content)
  expect(typed.isError).toBe(true)
  expect(typed.structuredContent?.steps).toEqual([
    { verb: "screenshot", isError: false, result: { width: 80 } },
    { verb: "click", isError: true, result: null },
  ])
  expect(typed.structuredContent?.text).toContain("warning: cropped")
  expect(typed.structuredContent?.text).toContain("stopped at step 2 of 3")
})

test("an exec-tier step is refused by the real gate and nothing after it runs", async () => {
  const r = await runSteps([{ verb: "eval", args: ["1+1"] }, { verb: "tabs" }], session, {})
  expect(r.isError).toBe(true)
  const text = r.content.map(c => (c as { text?: string }).text).join("\n")
  expect(text).toContain("[1/2] eval 1+1  (failed)")
  expect(text).not.toContain("[2/2]")
})

test("verify is read tier; run is exec tier so it cannot bypass step gating", () => {
  expect(classify("browser", "verify", ["--text", "x"]).tier).toBe("read")
  expect(classify("local", "run", ["-"]).tier).toBe("exec")
  expect(classify("browser", "run", ["-"]).tier).toBe("exec")
})

// The native tools batch the same way the browser tool does.
test("macOS, desktop and iOS steps run as that surface's sub-commands, in order", async () => {
  for (const surface of ["macos", "desktop", "ios"] as const) {
    const seen: string[][] = []
    const fake = async (s: string, _verb: string, _args: string[], _session: unknown, _flags: unknown, cliArgs: string[]) => {
      seen.push([s, ...cliArgs])
      return { content: [{ type: "text" as const, text: "ok" }] }
    }
    const r = await runSteps([{ verb: "tree", args: ["--app", "Finder"] }, { verb: "screenshot" }], session, {}, fake as never, surface)
    expect(r.isError).toBeUndefined()
    expect(seen).toEqual([[surface, surface, "tree", "--app", "Finder"], [surface, surface, "screenshot"]])
    const text = r.content.map(c => (c as { text?: string }).text).join("\n")
    expect(text).toContain("[1/2] tree --app Finder")
    expect(text).toContain("2/2 steps ok")
  }
})

test("a native step the gate refuses stops the list before anything runs", async () => {
  // `script` is exec tier on macOS: refused without operator allowance, so no process is spawned.
  const r = await runSteps([{ verb: "script", args: ["--jsc", "1+1"] }, { verb: "windows" }], session, {}, undefined, "macos")
  expect(r.isError).toBe(true)
  const text = r.content.map(c => (c as { text?: string }).text).join("\n")
  expect(text).toContain("[1/2] script --jsc 1+1  (failed)")
  expect(text).toContain("stopped at step 1 of 2")
  expect(text).not.toContain("[2/2]")
})

test("the native tools publish steps, and verb is no longer required", async () => {
  const { buildServer } = await import("../cli/mcp/server")
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
  const server = buildServer("darwin")
  const client = new Client({ name: "steps-fixture", version: "1" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(a)
    await client.connect(b)
    const { tools } = await client.listTools()
    for (const name of ["interceptor_macos", "interceptor_desktop", "interceptor_ios"]) {
      const schema = tools.find(t => t.name === name)!.inputSchema as { properties: Record<string, any>; required?: string[] }
      expect(schema.properties.steps.items.properties.verb.enum).toEqual(schema.properties.verb.enum)
      expect(schema.required ?? []).not.toContain("verb")
      expect("structuredSteps" in schema.properties).toBe(name === "interceptor_desktop")
    }
    const none = await client.callTool({ name: "interceptor_macos", arguments: {} })
    expect(none.isError).toBe(true)
    expect(JSON.stringify(none.content)).toContain("needs a verb, or steps")
  } finally {
    await client.close()
    await server.close()
  }
})
