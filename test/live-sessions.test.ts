// `interceptor live`: each way of holding a conversation with an agent, against a stand-in
// agent process (test/fixtures/live-fake-agent.ts). No model, no network, no account.
import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { allowRequest, harnessById, type Found, type Harness, type HarnessKind } from "../cli/live/harnesses"
import { acpCommand, acpOutcome, acpStepLabel, acpTitle, claudeStepLabel, descendants, openSession } from "../cli/live/sessions"

const FAKE = join(import.meta.dir, "fixtures", "live-fake-agent.ts")

/** A harness of the given kind whose "binary" is bun running the stand-in agent. */
function fake(kind: HarnessKind, wire: string = kind, extra: Partial<Harness> = {}): Found {
  const harness: Harness = { id: wire, label: `Fake ${wire}`, bins: [], kind, args: () => [FAKE, wire], guard: "test", ...extra }
  return { harness, path: process.execPath, saved: {} }
}

const options = { cwd: tmpdir() }

describe("an open session answers, shows its steps, and keeps the same process", () => {
  for (const kind of ["claude", "codex", "acp", "pi"] as const) {
    test(kind, async () => {
      const session = await openSession(fake(kind), options)
      try {
        expect(session.mode).toBe("stays open")
        const steps: string[] = []
        const first = await session.ask("what app is in front", { onStep: step => steps.push(step) })
        expect(first).toMatchObject({ ok: true, text: "Finder is in front." })
        expect(first.refused).toBeUndefined()
        expect(steps.join("\n")).toContain("interceptor macos frontmost")
        // The answer is what came after the last tool step, not the "Let me check" before it.
        expect(first.text).not.toContain("Let me check")
        const second = await session.ask("and again")
        expect(second).toMatchObject({ ok: true, text: "Finder is in front." })
      } finally { session.close() }
    })
  }
})

describe("the guard answers what the agent asks", () => {
  test("Codex: an interceptor command is accepted, anything else declined and reported", async () => {
    const session = await openSession(fake("codex"), options)
    try {
      expect((await session.ask("what app is in front")).text).toBe("Finder is in front.")
      const refused = await session.ask("touch /tmp/should-not-exist")
      expect(refused.text).toBe("That was declined.")
      expect(refused.refused).toEqual(["/bin/zsh -lc 'touch /tmp/should-not-exist'"])
    } finally { session.close() }
  })

  test("ACP: allowed once, never always; anything else rejected and reported", async () => {
    const session = await openSession(fake("acp"), options)
    try {
      // The stand-in says "Finder is in front." only when the option picked was the one-time yes.
      expect((await session.ask("what app is in front")).text).toBe("Finder is in front.")
      const refused = await session.ask("touch /tmp/should-not-exist")
      expect(refused.text).toBe("Refused with no.")
      expect(refused.refused).toEqual(["touch /tmp/should-not-exist"])
    } finally { session.close() }
  })

  test("Claude: what Claude Code denied is reported", async () => {
    const session = await openSession(fake("claude"), options)
    try {
      const result = await session.ask("touch /tmp/should-not-exist")
      expect(result.refused).toEqual(["touch /tmp/should-not-exist"])
    } finally { session.close() }
  })

  test("the command of a call is the first field that holds something", () => {
    expect(acpCommand({ command: "interceptor status" })).toBe("interceptor status")
    expect(acpCommand({ CommandLine: "interceptor status" })).toBe("interceptor status")
    // An empty field does not hide one that is filled in.
    expect(acpCommand({ command: "", CommandLine: "/usr/bin/true" })).toBe("/usr/bin/true")
    expect(acpCommand({ command: null, cmd: ["/usr/bin/true"] })).toEqual(["/usr/bin/true"])
    expect(acpCommand({ command: [], cmd: "/usr/bin/true" })).toBe("/usr/bin/true")
    expect(acpCommand({ command: "" })).toBeUndefined()
    // Two fields that agree are one command. Two that disagree are refused: nobody can say which will run.
    expect(acpCommand({ command: "interceptor status", cmd: "interceptor status" })).toBe("interceptor status")
    const mixed = acpCommand({ command: [], CommandLine: "interceptor status", cmd: "/usr/bin/true" })
    expect(allowRequest({ kind: "execute", command: mixed })).toBe(false)
    expect(allowRequest({ kind: "read", command: mixed })).toBe(false)
    expect(acpCommand(undefined)).toBeUndefined()
  })

  test("a title stands in for a command only when the call carries no input at all", () => {
    expect(acpTitle({ title: "interceptor status" })).toBe("interceptor status")
    expect(acpTitle({ title: "interceptor status", rawInput: {} })).toBe("interceptor status")
    expect(acpTitle({ title: "interceptor status", rawInput: null })).toBe("interceptor status")
    for (const rawInput of ["/usr/bin/true", ["/usr/bin/true"], { args: ["/usr/bin/true"] }, { command: "", args: ["/usr/bin/true"] }, { cmd: null, args: ["x"] }, 7]) {
      expect(acpTitle({ title: "interceptor status", rawInput }), JSON.stringify(rawInput)).toBeUndefined()
    }
  })

  test("acpOutcome picks the one-time option, and cancels when none fits", () => {
    const all = [{ optionId: "a", kind: "allow_always" }, { optionId: "o", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }]
    expect(acpOutcome(all, true)).toEqual({ outcome: { outcome: "selected", optionId: "o" } })
    expect(acpOutcome(all, false)).toEqual({ outcome: { outcome: "selected", optionId: "r" } })
    // An agent that offers nothing but "always" gets no yes: a one-time answer is the only kind given.
    expect(acpOutcome([{ optionId: "a", kind: "allow_always" }], true)).toEqual({ outcome: { outcome: "cancelled" } })
    // The same for a no: with only "always" on offer the request is cancelled, which approves nothing.
    expect(acpOutcome([{ optionId: "a", kind: "allow_always" }, { optionId: "n", kind: "reject_always" }], false)).toEqual({ outcome: { outcome: "cancelled" } })
    expect(acpOutcome([{ optionId: "a", kind: "allow_always" }], false)).toEqual({ outcome: { outcome: "cancelled" } })
    expect(acpOutcome(undefined, true)).toEqual({ outcome: { outcome: "cancelled" } })
  })
})

describe("cancel stops the request in flight and the session stays usable", () => {
  for (const kind of ["claude", "codex", "acp", "pi"] as const) {
    test(kind, async () => {
      const session = await openSession(fake(kind), options)
      try {
        const running = session.ask("slow")
        await Bun.sleep(150)
        session.cancel()
        const result = await running
        expect(result.cancelled).toBe(true)
        expect((await session.ask("what app is in front")).text).toBe("Finder is in front.")
      } finally { session.close() }
    })
  }
})

describe("a stop is a stop", () => {
  for (const kind of ["codex", "acp"] as const) {
    test(`${kind}: an answer that arrives after the stop is not treated as the answer`, async () => {
      const session = await openSession(fake(kind), options)
      try {
        const running = session.ask("slow, finishes anyway")
        await Bun.sleep(150)
        session.cancel()
        const result = await running
        expect(result.cancelled).toBe(true)
        expect((await session.ask("what app is in front")).text).toBe("Finder is in front.")
      } finally { session.close() }
    })
  }

  for (const kind of ["claude", "codex", "acp", "pi"] as const) {
    test(`${kind}: a stop while the agent is being started again for a request means the request is never sent`, async () => {
      const session = await openSession(fake(kind), options)
      try {
        expect((await session.ask("what app is in front")).text).toBe("Finder is in front.")
        // End the process behind the session's back, so the next request has to start it again.
        ;(session as any).child.kill()
        await Bun.sleep(700)
        const steps: string[] = []
        let stop = false
        const running = session.ask("what app is in front", { onStep: step => steps.push(step), stopped: () => stop })
        stop = true
        expect(await running).toMatchObject({ ok: false, cancelled: true })
        expect(steps).toEqual([])
        // Nothing is carried over: the next request is asked and answered.
        expect((await session.ask("what app is in front", { stopped: () => false })).text).toBe("Finder is in front.")
      } finally { session.close() }
    })
  }

  test("a stop with nothing running does not stop the next request", async () => {
    const session = await openSession(fake("acp"), options)
    try {
      session.cancel()
      expect((await session.ask("what app is in front")).text).toBe("Finder is in front.")
    } finally { session.close() }
  })
})

describe("models", () => {
  test("ACP: a model the agent refuses leaves a note and the session still works", async () => {
    const session = await openSession(fake("acp", "acp", { modelVia: "protocol" }), { ...options, model: "no-such-model" })
    try {
      expect(session.note).toContain("did not take model no-such-model")
      expect((await session.ask("what app is in front")).ok).toBe(true)
    } finally { session.close() }
  })

  test("ACP: a model the agent accepts leaves no note", async () => {
    const session = await openSession(fake("acp", "acp", { modelVia: "protocol" }), { ...options, model: "some-model" })
    try { expect(session.note).toBeUndefined() } finally { session.close() }
  })
})

describe("one process per request", () => {
  const echo = (prompt: string, model?: string) => ["-e", `console.log(${JSON.stringify(`${model ?? "default"}: `)} + ${JSON.stringify(prompt)})`]

  test("a harness with no open mode answers from a new process each time", async () => {
    const session = await openSession(fake("oneshot", "oneshot", { oneshot: echo, defaultModel: "m1" }), options)
    expect(session.mode).toBe("new process per request")
    expect(await session.ask("hello")).toMatchObject({ ok: true, text: "m1: hello" })
    session.close()
  })

  test("an open mode that never answers falls back, and says so", async () => {
    const started = performance.now()
    const session = await openSession(fake("acp", "silent", { oneshot: echo, startLimitMs: 400 }), options)
    expect(performance.now() - started).toBeLessThan(3000)
    expect(session.mode).toBe("new process per request")
    expect(session.note).toContain("open mode did not start")
    expect((await session.ask("hello")).text).toBe("default: hello")
    session.close()
  })

  test("an open mode that never answers and has no fallback is an error that names the harness", async () => {
    await expect(openSession(fake("acp", "silent", { startLimitMs: 300 }), options)).rejects.toThrow("Fake silent did not start")
  })

  test("a stop ends a process that ignores it, and everything it started", async () => {
    const before = new Set(descendants(process.pid))
    const session = await openSession(fake("oneshot", "stubborn", { oneshot: () => [FAKE, "stubborn"] }), options)
    const running = session.ask("hello")
    await Bun.sleep(400)
    expect(descendants(process.pid).filter(pid => !before.has(pid)).length).toBeGreaterThan(0)
    session.cancel()
    expect(await running).toMatchObject({ ok: false, cancelled: true })
    expect(descendants(process.pid).filter(pid => !before.has(pid))).toEqual([])
  }, 10_000)

  test("a failing process reports its last stderr line", async () => {
    const session = await openSession(fake("oneshot", "oneshot", { oneshot: () => ["-e", "console.error('not signed in'); process.exit(3)"] }), options)
    expect(await session.ask("hello")).toMatchObject({ ok: false, error: "not signed in" })
  })
})

describe("a harness that dies", () => {
  test("ends the request with the reason instead of hanging", async () => {
    const dying: Found = { harness: { id: "x", label: "Dying", bins: [], kind: "pi", args: () => ["-e", "await Bun.sleep(400); console.error('out of credits'); process.exit(1)"], guard: "test" }, path: process.execPath, saved: {} }
    const session = await openSession(dying, options)
    const result = await session.ask("hello")
    expect(result.ok).toBe(false)
    expect(result.error).toContain("out of credits")
    session.close()
  })
})

test("an agent that exits at once is named once, with its own words", async () => {
  const folder = mkdtempSync(join(tmpdir(), "live-exits-")), path = join(folder, "agent")
  writeFileSync(path, "#!/bin/sh\necho 'cannot read its settings file' >&2\nexit 3\n"); chmodSync(path, 0o755)
  for (const id of ["claude", "pi"]) {
    const harness = harnessById(id)!
    // On a busy Mac the process can outlive the 0.15 s look at the start; then it is opened again.
    let said: string | null = null
    while (said === null) said = await openSession({ harness, path, saved: {} }, { cwd: folder }).then(session => { session.close(); return null }, error => (error as Error).message)
    expect(said).toBe(`${harness.label} did not start: cannot read its settings file`)
  }
}, 30_000)

describe("the ChatGPT app", () => {
  /** `live ask` in a home of its own, with a stand-in engine inside an app there and a `codex` on PATH that must not be started. */
  async function ask(engine: string) {
    const home = mkdtempSync(join(tmpdir(), "live-chatgpt-"))
    const inside = join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS")
    for (const dir of [inside, join(home, "bin")]) mkdirSync(dir, { recursive: true })
    const program = (path: string, lines: string) => { writeFileSync(path, `#!/bin/sh\n${lines}\n`); chmodSync(path, 0o755) }
    program(join(inside, "codex"), engine)
    program(join(home, "bin", "codex"), `touch "${join(home, "path-codex-ran")}"; exit 1`)
    const run = `
      const { runLiveCommand } = await import("./cli/commands/live")
      process.exit(await runLiveCommand(["live", "ask", "what app is in front", "--harness", "chatgpt"], { jsonMode: true }, () => null))`
    const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "helpers/no-apps.ts"), "-e", run], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: home, PATH: `${join(home, "bin")}:${process.env.PATH}`, CODEX_HOME: join(home, "from-the-terminal"), INTERCEPTOR_CONFIG: join(home, "config.json"), INTERCEPTOR_TEMP: home },
    })
    const [out, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { home, out, errors, code }
  }

  test("answers through its own engine, without the CODEX_HOME of a terminal", async () => {
    if (process.platform !== "darwin") return
    const { home, out, errors, code } = await ask(`echo "home:$CODEX_HOME" >> "$HOME/seen"; tee "$HOME/sent" | "${process.execPath}" "${FAKE}" codex`)
    expect(code, errors).toBe(0)
    expect(JSON.parse(out)).toMatchObject({ agent: "chatgpt", ok: true, reply: "Finder is in front." })
    expect(readFileSync(join(home, "seen"), "utf-8")).toBe("home:\n")
    // The app lists the chat, by the person's words and not by the line Interceptor puts before them.
    const sent = readFileSync(join(home, "sent"), "utf-8").trim().split("\n").map(line => JSON.parse(line))
    expect(sent.filter(message => message.method === "thread/name/set").map(message => message.params.name)).toEqual(["Interceptor Live: what app is in front"])
    expect(existsSync(join(home, "path-codex-ran"))).toBe(false)
  }, 30_000)

  test("an engine that does not start is said to be ChatGPT, and the Codex on PATH is not started", async () => {
    if (process.platform !== "darwin") return
    const { home, errors, out, code } = await ask("echo 'this build has expired' >&2; exit 3")
    expect(code).not.toBe(0)
    expect(out + errors).toContain("ChatGPT")
    expect(out + errors).toContain("this build has expired")
    expect(existsSync(join(home, "path-codex-ran"))).toBe(false)
  }, 30_000)
})

describe("closing a session", () => {
  test("ends a harness that ignores SIGTERM and a closed stdin, so nothing outlives the command", async () => {
    const before = new Set(descendants(process.pid))
    const session = await openSession(fake("pi", "stubborn"), options)
    expect((await session.ask("hello")).text).toBe("Still here.")
    const started = descendants(process.pid).filter(pid => !before.has(pid))
    expect(started.length).toBeGreaterThan(0)
    session.close()
    const left = descendants(process.pid).filter(pid => !before.has(pid))
    expect(left).toEqual([])
  })
})

describe("step labels", () => {
  test("Claude: the command, the skill, or Interceptor's MCP tool spelled as a command", () => {
    expect(claudeStepLabel("Bash", { command: "interceptor open https://example.com" })).toBe("interceptor open https://example.com")
    expect(claudeStepLabel("Skill", { skill: "interceptor-macos" })).toBe("skill interceptor-macos")
    expect(claudeStepLabel("mcp__interceptor__interceptor_macos", { verb: "frontmost", args: [] })).toBe("interceptor macos frontmost")
    expect(claudeStepLabel("Read", {})).toBe("Read")
  })

  test("ACP: Antigravity's CommandLine, OpenCode's late rawInput, and a bare tool name waits", () => {
    expect(acpStepLabel({ title: "interceptor macos frontmost", rawInput: { CommandLine: "interceptor macos frontmost" } })).toBe("interceptor macos frontmost")
    expect(acpStepLabel({ title: "skill", rawInput: { name: "interceptor" } })).toBe("skill interceptor")
    expect(acpStepLabel({ title: "bash", rawInput: {} })).toBe("")
    expect(acpStepLabel({ title: "File ../skills/interceptor/SKILL.md", rawInput: {} })).toBe("File ../skills/interceptor/SKILL.md")
  })
})

test("the real table starts each harness in its open mode with the right flags", () => {
  expect(harnessById("claude")!.args("sonnet")).toEqual(expect.arrayContaining(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", "sonnet", "--allowedTools", "Bash(interceptor *)"]))
  expect(harnessById("claude")!.args()).not.toContain("--model")
  expect(harnessById("codex")!.args("gpt-6.1-terra")).toEqual(["app-server"])
  expect(harnessById("antigravity")!.args("gemini-helium-high")).toEqual(["acp"])
  expect(harnessById("gemini")!.args("m")).toEqual(["--acp", "-m", "m"])
  expect(harnessById("grok")!.args("grok-4.7")).toEqual(["agent", "-m", "grok-4.7", "stdio"])
  expect(harnessById("qwen")!.args()).toEqual(["--experimental-acp"])
  expect(harnessById("pi")!.args("x")).toEqual(["--mode", "rpc", "--no-session", "--model", "x"])
  expect(harnessById("cursor")!.oneshot!("hi", "m")).toEqual(["-p", "hi", "--output-format", "text", "--trust", "--model", "m"])
  expect(harnessById("grok")!.oneshot!("hi")).toEqual(["-p", "hi", "--output-format", "plain", "--allow", "Bash(interceptor *)"])
})
