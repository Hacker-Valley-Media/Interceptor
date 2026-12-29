// Tests write and delete monitor events. They do it in a folder of their own, not in the log of the Interceptor that
// runs on this machine. shared/platform.ts reads the two variables once, when it is loaded, and all test files share
// what is loaded, so this comes before the first of them.
import { afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "interceptor-test-log-"))
const own = { INTERCEPTOR_EVENTS_PATH: join(dir, "events.jsonl"), INTERCEPTOR_MONITOR_SESSIONS_DIR: join(dir, "sessions") }
const before = Object.fromEntries(Object.keys(own).map(name => [name, process.env[name]]))
Object.assign(process.env, own)
await import("../../shared/platform")
// Out again: the daemons and commands that tests start have folders of their own, and this would win over them.
for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value
afterAll(() => rmSync(dir, { recursive: true, force: true }))
