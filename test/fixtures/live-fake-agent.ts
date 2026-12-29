// A stand-in agent for test/live-sessions.test.ts. One process, one of five wire formats:
//   bun live-fake-agent.ts claude | codex | acp | pi | silent
// It answers the way the real harness does for the handful of messages `interceptor live`
// sends, so the adapters can be tested without a model, a network or an account.
//
// What the request text asks for:
//   "touch ..."   the agent wants to run that shell command and asks first (codex, acp)
//   "slow"        the agent stays busy until it is told to stop
//   "slow, finishes anyway"   told to stop, it answers as if it had finished (codex, acp)
//   anything else it runs `interceptor macos frontmost` and answers.
export {}

const kind = process.argv[2]
const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n")

async function* lines(): AsyncGenerator<any> {
  const decoder = new TextDecoder()
  let buffer = ""
  const reader = Bun.stdin.stream().getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) return
    buffer += decoder.decode(value, { stream: true })
    let end: number
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (line) yield JSON.parse(line)
    }
  }
}

const wants = (text: string) => text.match(/touch \S+/)?.[0]

if (kind === "silent") {
  // Reads and never answers: an open mode that does not come up.
  for await (const _ of lines()) { /* nothing */ }
} else if (kind === "claude") {
  for await (const message of lines()) {
    if (message.type === "control_request") {
      send({ type: "result", subtype: "error_during_execution", is_error: true, result: "" })
      continue
    }
    const text: string = message.message.content[0].text
    if (text.includes("slow")) continue
    const command = wants(text)
    send({ type: "system", subtype: "init", model: "fake" })
    send({ type: "assistant", message: { content: [{ type: "text", text: "Let me check." }, { type: "tool_use", name: "Bash", input: { command: command ?? "interceptor macos frontmost" } }] } })
    send({ type: "assistant", message: { content: [{ type: "text", text: command ? "It did not run." : "Finder is in front." }] } })
    send({
      type: "result", subtype: "success", is_error: false, result: command ? "It did not run." : "Finder is in front.",
      permission_denials: command ? [{ tool_name: "Bash", tool_input: { command } }] : [],
    })
  }
} else if (kind === "codex") {
  let approval: ((decision: string) => void) | undefined
  let busy = false
  let anyway = false
  for await (const message of lines()) {
    if (message.jsonrpc !== undefined) throw new Error("the Codex app server does not take a jsonrpc tag")
    if (message.id !== undefined && message.method === undefined) { approval?.(message.result?.decision); continue }
    if (message.method === "initialize") send({ id: message.id, result: { userAgent: "fake" } })
    // A version that does not know this, as the real one answers.
    else if (message.method === "account/read") send({ id: message.id, error: { code: -32600, message: "Invalid request: unknown variant" } })
    else if (message.method === "thread/start") send({ id: message.id, result: { thread: { id: "thread-1" }, model: message.params.model, sandbox: message.params.sandbox, approvalPolicy: message.params.approvalPolicy } })
    else if (message.method === "turn/interrupt") {
      send({ id: message.id, result: {} })
      if (busy && anyway) send({ method: "item/completed", params: { threadId: "thread-1", item: { type: "agentMessage", text: "Done anyway." } } })
      if (busy) { busy = false; send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: anyway ? "completed" : "interrupted" } } }) }
    } else if (message.method === "turn/start") {
      const text: string = message.params.input[0].text
      send({ id: message.id, result: { turn: { id: "turn-1" } } })
      send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1" } } })
      if (text.includes("slow")) { busy = true; anyway = text.includes("finishes anyway"); continue }
      const command = `/bin/zsh -lc '${wants(text) ?? "interceptor macos frontmost"}'`
      send({ method: "item/agentMessage/delta", params: { threadId: "thread-1", delta: "…" } })
      send({ id: 900, method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-1", itemId: "exec-1", command } })
      // The rest of the turn runs when the answer arrives; waiting here would stop this loop
      // from reading it.
      approval = decision => {
        if (decision === "accept") send({ method: "item/started", params: { threadId: "thread-1", item: { type: "commandExecution", id: "exec-1", command } } })
        send({ method: "item/completed", params: { threadId: "thread-1", item: { type: "agentMessage", phase: "commentary", text: "Checking." } } })
        send({ method: "item/completed", params: { threadId: "thread-1", item: { type: "agentMessage", text: decision === "accept" ? "Finder is in front." : "That was declined." } } })
        send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } })
      }
    }
  }
} else if (kind === "acp") {
  let answer: ((outcome: any) => void) | undefined
  let slow: number | undefined
  let anyway = false
  for await (const message of lines()) {
    if (message.jsonrpc !== "2.0") throw new Error("ACP messages carry jsonrpc 2.0")
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result })
    if (message.id !== undefined && message.method === undefined) { answer?.(message.result?.outcome); continue }
    if (message.method === "initialize") reply({ protocolVersion: 1, agentInfo: { name: "fake" }, authMethods: [] })
    else if (message.method === "session/new") reply({ sessionId: "session-1" })
    else if (message.method === "session/set_model") {
      if (message.params.modelId === "no-such-model") send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "unknown model" } })
      else reply({})
    } else if (message.method === "session/cancel") {
      if (slow !== undefined && anyway) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done anyway." } } } })
      if (slow !== undefined) { send({ jsonrpc: "2.0", id: slow, result: { stopReason: anyway ? "end_turn" : "cancelled" } }); slow = undefined }
    } else if (message.method === "session/prompt") {
      const text: string = message.params.prompt[0].text
      const update = (body: unknown) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update: body } })
      if (text.includes("slow")) { slow = message.id; anyway = text.includes("finishes anyway"); continue }
      const command = wants(text) ?? "interceptor macos frontmost"
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check. " } })
      // Named first, command second: the way OpenCode announces a tool.
      update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "bash", kind: "execute", status: "pending", rawInput: {} })
      update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", title: "bash", kind: "execute", status: "in_progress", rawInput: { command } })
      send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: {
        sessionId: "session-1", toolCall: { toolCallId: "call-1", title: "bash", kind: "execute", rawInput: { command } },
        options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "once", name: "Once", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }],
      } })
      answer = outcome => {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: outcome?.optionId === "once" ? "Finder is in front." : `Refused with ${outcome?.optionId ?? outcome?.outcome}.` } })
        reply({ stopReason: "end_turn" })
      }
    }
  }
} else if (kind === "stubborn") {
  // Like Codex's app server: stays alive after stdin closes and ignores SIGTERM.
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1000)
  for await (const message of lines()) {
    if (message.type !== "prompt") continue
    send({ id: message.id, type: "response", command: "prompt", success: true })
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Still here." } })
    send({ type: "agent_end", messages: [], willRetry: false })
  }
} else if (kind === "pi") {
  for await (const message of lines()) {
    if (message.type === "abort") { send({ type: "agent_end", messages: [], willRetry: false }); continue }
    if (message.type !== "prompt") continue
    send({ id: message.id, type: "response", command: "prompt", success: true })
    if (String(message.message).includes("slow")) continue
    send({ type: "agent_start" })
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Let me check." } })
    send({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "interceptor macos frontmost" } })
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Finder is " } })
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "in front." } })
    send({ type: "agent_end", messages: [], willRetry: false })
  }
} else {
  console.error(`unknown fake agent: ${kind}`)
  process.exit(2)
}
