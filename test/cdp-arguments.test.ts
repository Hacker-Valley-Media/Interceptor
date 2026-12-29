import { expect, test } from "bun:test"
import { CdpManager } from "../daemon/cdp/manager"
import { captureShell } from "./helpers/shell-capture"

// Isolate module mocks and process.exit from the rest of the CLI suite.
function cdp(...args: string[]) {
  return captureShell(process.execPath, ["-e", `
    import { mock } from "bun:test"
    const transport = await import("./cli/transport")
    mock.module("./cli/transport", () => ({ ...transport, sendCommand: async (action, _, contextId) =>
      ({ result: { success: true, data: { action, contextId } } }) }))
    mock.module("./daemon/desktop-provider", () => ({ callDesktopProvider: async () => ({ success: true }) }))
    const { runCdpCommand } = await import("./cli/commands/cdp")
    await runCdpCommand(${JSON.stringify(["macos", "cdp", ...args])}, { jsonMode: true, contextId: "app:discord" })
  `])
}

test("verb help prints the right family without dispatching, except after --", () => {
  for (const args of [["detach", "--help"], ["launch", "Slack", "--confirm", "-h"], ["app", "detach", "Slack", "--help"]]) {
    const result = cdp(...args)
    expect(result.status).toBe(0)
    expect(result.stdout).toStartWith(args[0] === "app" ? "interceptor macos cdp app <" : "interceptor macos cdp <")
    expect(result.stdout).not.toContain('"action"')
  }
  expect(JSON.parse(cdp("raw", "Example.method", "--", "--help").stdout).action.params).toBe("--help")
  expect(JSON.parse(cdp("attach", "--", "--help").stdout).action.targetId).toBe("--help")
  expect(JSON.parse(cdp("launch", "Slack", "--", "--confirm").stdout).confirmRequired).toBe(true)
})

test("launch refuses invalid explicit ports before sending and preserves omitted ports", () => {
  for (const flag of ["--port", "--inspect-port"]) {
    expect(cdp("launch", "Slack", flag + "=abc", "--confirm").status).toBe(1)
    for (const value of [[], ["abc"], ["0"], ["65536"], ["1.5"], ["1e3"]]) {
      const result = cdp("launch", "Slack", flag, ...value, "--confirm")
      expect(result.status).toBe(1)
      expect(result.stderr + result.stdout).toContain(flag)
      expect(result.stdout).not.toContain('"action"')
    }
  }
  expect(JSON.parse(cdp("launch", "Slack", "--confirm").stdout).action).toEqual({ type: "cdp_launch", app: "Slack", confirm: true })
  expect(JSON.parse(cdp("launch", "Slack", "--port", "1", "--inspect-port", "65535", "--confirm").stdout).action)
    .toMatchObject({ port: 1, inspectPort: 65535 })
})

test.each(["--port", "--inspect-port"])("launch rejects repeated %s before dispatch", flag => {
  for (const args of [[flag + "=9333", flag, "0"], [flag, "9333", flag + "=9444"],
    [flag, "9333", flag, "9333"], [flag + "=9333", flag + "=9444"]]) {
    const result = cdp("launch", "Slack", ...args, "--confirm")
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(flag)
    expect(result.stdout).not.toContain('"action"')
  }
  expect(cdp("launch", "Slack", flag + "=9333", "--confirm", "--", flag, "0").status).toBe(0)
})

test.if(process.platform === "darwin")("daemon defaults only absent launch ports to 9222", async () => {
  const manager = new CdpManager({ emit() {}, hasExtensionContext: () => false, dropExtensionContext() {}, mv2ExtensionDir: () => "", browserProof: "" })
  // A conflicting inspector port stops both cases before any process or network access.
  const launch = { type: "cdp_launch", app: "test", inspectPort: 9222, confirm: true }
  expect((await manager.handle({ ...launch, port: null })).error).toContain("debug port")
  expect((await manager.handle(launch)).error).toContain("distinct")
})

test("app detach uses the named app or falls back to the context", async () => {
  const named = JSON.parse(cdp("app", "detach", "Slack").stdout)
  expect(named).toEqual({ action: { type: "app_detach", app: "Slack" } })
  const ambient = JSON.parse(cdp("app", "detach").stdout)
  expect(ambient).toEqual({ action: { type: "app_detach", contextId: "app:discord" }, contextId: "app:discord" })
  const dropped: string[] = []
  const manager = new CdpManager({ emit() {}, hasExtensionContext: () => false, dropExtensionContext: id => dropped.push(id), mv2ExtensionDir: () => "", browserProof: "" })
  await manager.handle({ ...named.action, contextId: "app:discord" })
  await manager.handle(ambient.action)
  expect(dropped).toEqual(["app:slack", "app:discord"])
})

test("launch confirmation retains both requested ports", () => {
  const result = cdp("launch", "My App", "--port", "9333", "--inspect-port", "9229")
  expect(result.status).toBe(1)
  expect(JSON.parse(result.stdout).remediation).toBe('interceptor macos cdp launch "My App" --port 9333 --inspect-port 9229 --confirm')
})
