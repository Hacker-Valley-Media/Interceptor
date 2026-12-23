// Writes one stopped monitor session for the macro tests: a person opened a
// group page, sorted by newest and searched. Run as a child so the session
// lands in the monitor-sessions folder the CLI under test reads, whatever other
// test files loaded first in the same process.
//   bun run test/helpers/record-macro-session.ts <sid> <startedAtMs> [active|stopped] [secret]
// `secret` adds a masked password field to the recording, as the recorder writes one; `values` types text that is awkward
// to put on a command line (a leading dash, a newline, quotes, a backslash, `$` and a backtick).
import { appendSessionEvent, writeSessionMeta } from "../../shared/monitor-artifacts"

const [sid, started, status = "stopped", flavor] = process.argv.slice(2)
const startedAt = Number(started)
const url = "https://groups.example.test/g/knitting"
const VALUES = ["--append", "line one\nline two", 'say "hi" \\ back', "cost $5 `date`", "-x"]
const events = [
  { event: "mon_start", t: startedAt, url, ins: "sort by newest" },
  { event: "click", t: startedAt + 100, r: "link", n: "Discussion" },
  { event: "click", t: startedAt + 200, r: "button", n: "Sort by newest" },
  { event: "input", t: startedAt + 300, r: "textbox", n: "Search", v: "yarn" },
  ...(flavor === "secret" ? [{ event: "input", t: startedAt + 350, r: "textbox", n: "Password", v: "***9***" }] : []),
  ...(flavor === "values" ? VALUES.map((v, i) => ({ event: "input", t: startedAt + 360 + i, r: "textbox", n: `Field${i}`, v })) : []),
  { event: "mon_stop", t: startedAt + 400, dur: 400 },
]
for (const e of events) appendSessionEvent(sid, { sid, ...e })
writeSessionMeta({ sessionId: sid, startedAt, endedAt: startedAt + 400, status, url } as never)
