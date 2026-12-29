// Fixture agents for test/fixtures/live-bed.ts: `claude` (stream JSON) and `codex` (app server).
// Each reads how to behave from <dir>/<agent>.mode every time it is asked, so a sign-in can
// happen while live runs. Every start and every prompt goes to <dir>/agents.log.
//   claude: ok | signed-out | login-ended | status-broken | exits | slow:<ms> | slow-signed-out:<ms>
//   codex:  ok | signed-out | login-ended | refuses | slow:<ms>
// `login-ended`: it says it is signed in, and the first message finds out. `status-broken`: it works, but cannot say.
import { appendFileSync, readFileSync } from "node:fs"
export {}

const [agent, dir, ...argv] = process.argv.slice(2)
const log = (what: object) => appendFileSync(`${dir}/agents.log`, JSON.stringify({ agent, pid: process.pid, ...what }) + "\n")
const mode = () => { try { return readFileSync(`${dir}/${agent}.mode`, "utf-8").trim() } catch { return "ok" } }
const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n")
const lastLine = (text: string) => text.split("\n").pop()!

// `claude auth status`, as Claude Code 2.1.354 answers it. Not a start: no conversation is held.
if (argv[0] === "auth") {
  log({ event: "status", argv })
  if (mode() === "status-broken") { console.error("Preferences temporarily unavailable"); process.exit(1) }
  const loggedIn = !mode().split(":")[0].endsWith("signed-out")
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none" }))
  process.exit(loggedIn ? 0 : 1)
}

log({ event: "started", argv })
if (mode() === "exits") { console.error("cannot read its settings file"); process.exit(3) }

async function claude(message: any) {
  if (message.type === "control_request") return send({ type: "result", subtype: "error_during_execution", is_error: true, result: "" })
  const text = lastLine(message.message.content[0].text)
  log({ event: "prompt", text })
  const [now, ms] = mode().split(":")
  if (ms) await Bun.sleep(Number(ms))
  // Word for word what Claude Code 2.1.354 answers when it is signed out.
  const signedOut = now.endsWith("signed-out") || now === "login-ended"
  if (signedOut) send({ type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] } })
  send({ type: "result", subtype: "success", is_error: signedOut, result: signedOut ? "Not logged in · Please run /login" : `claude heard: ${text}` })
}

async function codex(message: any) {
  const [now, ms] = mode().split(":")
  if (message.method === "initialize") {
    if (ms) await Bun.sleep(Number(ms))
    send(now === "refuses" ? { id: message.id, error: { code: -32000, message: "could not load its configuration" } } : { id: message.id, result: { userAgent: "fixture" } })
  } else if (message.method === "account/read") {
    send({ id: message.id, result: { account: now === "signed-out" ? null : { type: "chatgpt" }, requiresOpenaiAuth: true } })
  } else if (message.method === "thread/start") send({ id: message.id, result: { thread: { id: "t" } } })
  else if (message.method === "turn/start") {
    const text = lastLine(message.params.input[0].text)
    log({ event: "prompt", text })
    send({ id: message.id, result: { turn: { id: "u" } } })
    // As measured with codex-cli 0.180.0-alpha.5.1.
    if (now === "login-ended") return send({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "failed", error: { message: "unexpected status 401 Unauthorized: {}", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } } } } })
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
