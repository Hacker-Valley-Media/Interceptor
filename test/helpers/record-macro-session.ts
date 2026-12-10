// Writes one stopped monitor session for the macro tests: a person opened a
// group page, sorted by newest and searched. Run as a child so the session
// lands in the monitor-sessions folder the CLI under test reads, whatever other
// test files loaded first in the same process.
//   bun run test/helpers/record-macro-session.ts <sid> <startedAtMs>
import { appendSessionEvent, writeSessionMeta } from "../../shared/monitor-artifacts"

const [sid, started] = process.argv.slice(2)
const startedAt = Number(started)
const url = "https://groups.example.test/g/knitting"
const events = [
  { event: "mon_start", t: startedAt, url, ins: "sort by newest" },
  { event: "click", t: startedAt + 100, r: "link", n: "Discussion" },
  { event: "click", t: startedAt + 200, r: "button", n: "Sort by newest" },
  { event: "input", t: startedAt + 300, r: "textbox", n: "Search", v: "yarn" },
  { event: "mon_stop", t: startedAt + 400, dur: 400 },
]
for (const e of events) appendSessionEvent(sid, { sid, ...e })
writeSessionMeta({ sessionId: sid, startedAt, endedAt: startedAt + 400, status: "stopped", url } as never)
