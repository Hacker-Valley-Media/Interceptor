import { expect, test } from "bun:test"
import { handleEvaluateActions } from "../extension/src/background/capabilities/evaluate"
import * as sessionRules from "../extension/src/background/session-rules"

test("Safari returns the page's CSP error without attempting a rule or reloading", async () => {
  // Each extension worker sets this once. Give the Safari test its own worker lifetime.
  if (process.env.INTERCEPTOR_TEST_SAFARI_WORKER !== "1") {
    const child = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, INTERCEPTOR_TEST_SAFARI_WORKER: "1" }, timeout: 10_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    return
  }
  sessionRules.disableTabScopedSessionRules()
  const error = "Evaluating a string violates Content Security Policy script-src unsafe-eval"
  let executions = 0
  let ruleOrTabAccesses = 0
  const unexpected = () => { ruleOrTabAccesses++; throw Error("Safari attempted a rule or reload") }
  globalThis.chrome = {
    scripting: { executeScript: async () => {
      executions++
      return [{ frameId: 0, result: { success: false, error } }]
    } },
    get tabs() { return unexpected() },
    get declarativeNetRequest() { return unexpected() },
  } as unknown as typeof chrome
  const result = await handleEvaluateActions({ type: "evaluate", world: "MAIN", code: "true" }, 21)
  expect(result.success).toBe(false)
  expect(result.error).toContain(error)
  expect(result.error).toContain("Safari")
  expect(executions).toBe(1)
  expect(ruleOrTabAccesses).toBe(0)
})
