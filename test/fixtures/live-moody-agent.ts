// Fixture agents for test/fixtures/live-bed.ts: `claude` (stream JSON) and `codex` (app server).
// Each reads how to behave from <dir>/<agent>.mode every time it is asked, so a sign-in can
// happen while live runs. Every start and every prompt goes to <dir>/agents.log.
//   claude: ok | signed-out | exits | slow:<ms> | slow-signed-out:<ms>
//   codex:  ok | refuses | slow:<ms>
import { appendFileSync, readFileSync } from "node:fs"
export {}

const [agent, dir, ...argv] = process.argv.slice(2)
const log = (what: object) => appendFileSync(`${dir}/agents.log`, JSON.stringify({ agent, pid: process.pid, ...what }) + "\n")
const mode = () => { try { return readFileSync(`${dir}/${agent}.mode`, "utf-8").trim() } catch { return "ok" } }
const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n")
const lastLine = (text: string) => text.split("\n").pop()!

log({ event: "started", argv })
if (mode() === "exits") { console.error("cannot read its settings file"); process.exit(3) }

async function claude(message: any) {
  if (message.type === "control_request") return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "" })
  const text = lastLine(message.message.content[0].text)
  log({ event: "prompt", text })
  const [now, ms] = mode().split(":")
  if (ms) await Bun.sleep(Number(ms))
  // Word for word what Claude Code 2.1.354 answers when it is signed out.
  const signedOut = now.endsWith("signed-out")
  send({ type: "result", subtype: "success", is_error: signedOut, result: signedOut ? "Not logged in · Please run /login" : `claude heard: ${text}` })
}

async function codex(message: any) {
  const [now, ms] = mode().split(":")
  if (message.method === "initialize") {
    if (ms) await Bun.sleep(Number(ms))
    send(now === "refuses" ? { id: message.id, error: { code: -32000, message: "could not load its configuration" } } : { id: message.id, result: { userAgent: "fixture" } })
  } else if (message.method === "thread/start") send({ id: message.id, result: { thread: { id: "t" } } })
  else if (message.method === "turn/start") {
    const text = lastLine(message.params.input[0].text)
    log({ event: "prompt", text })
    send({ id: message.id, result: { turn: { id: "u" } } })
    send({ method: "item/completed", params: { threadId: "t", item: { type: "agentMessage", text: `codex heard: ${text}` } } })
    send({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } })
  }
}

const decoder = new TextDecoder(), reader = Bun.stdin.stream().getReader()
let buffer = ""
while (true) {
  const { done, value } = await reader.read()
  if (done) break
  buffer += decoder.decode(value, { stream: true })
  let end: number
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) await (agent === "claude" ? claude : codex)(JSON.parse(line))
  }
}
