// `interceptor live` when an agent does not start, is slow to start, or is chosen again: the
// loop stays open for another pick, and `live start` and `live status` say how far it is.
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { buildPrompt } from "../cli/live/harnesses"
import { ClaudeWindow } from "./fixtures/claude-window"
import { alive, liveBed, until } from "./fixtures/live-bed"

const LIMIT = 120_000
const SIGNED_OUT = "Claude Code is signed out. Sign in or pick another."
const json = (text: string) => JSON.parse(text.trim().split("\n").pop()!)

describe.skipIf(process.platform !== "darwin")("the loop", () => {
  for (const [what, modes, args, other, pill, said] of [
    ["is signed out", { claude: "signed-out" }, ["--harness", "claude"], "codex", SIGNED_OUT, `error: ${SIGNED_OUT}`],
    ["turns out to be signed out", { claude: "login-ended" }, ["--harness", "claude"], "codex", SIGNED_OUT, `error: ${SIGNED_OUT}`],
    ["is a signed-out Codex", { codex: "signed-out" }, ["--harness", "codex"], "claude", "Codex is signed out. Sign in or pick another.", "error: Codex is signed out."],
    // Whether it is gone before the first message or after depends on how busy the Mac is.
    ["exits at once", { claude: "exits" }, [], "codex", "cannot read its settings file", /error: Claude Code did not (start|answer): cannot read its settings file\n/],
    ["refuses to initialize", { codex: "refuses" }, ["--harness", "codex", "--model", "gpt-for-codex"], "claude", "could not load its configuration", "Codex did not start: could not load its configuration"],
  ] as [string, Record<string, string>, string[], string, string, string | RegExp][]) {
    test(`a first agent that ${what} leaves live open, and the next pick works`, async () => {
      await using bed = await liveBed(modes)
      const first = other === "codex" ? "claude" : "codex"
      const loop = bed.cli("live", ...args)
      await until("the error on the pill", () => bed.helper.errors().length, loop)
      // The dropdown beside the line names the agent, so the line is the reason alone.
      expect(bed.helper.errors()[0]).toBe(pill)
      await until("the loop to poll", () => bed.helper.count("next") > 0, loop)
      expect(loop.out).toMatch(said)
      expect(loop.out).not.toContain("Interceptor Live is on")
      bed.helper.say("said to the failed agent")
      await until("the loop to say nobody heard it", () => bed.helper.errors().length > 1, loop)
      bed.helper.pick(other)
      await until("the other agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
      // Flags given for the first agent are not the other one's.
      expect(loop.out + JSON.stringify(bed.starts(other))).not.toContain("gpt-for-codex")
      bed.helper.say("which app is in front")
      await until("the answer", () => loop.out.includes(`${other} heard: which app is in front`), loop)
      expect(loop.done).toBe(false)
      expect([...bed.prompts(first), ...bed.prompts(other)]).not.toContain("said to the failed agent")
    }, LIMIT)
  }

  test("signing in and choosing the same agent again starts it, with the flags of this run", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const loop = bed.cli("live", "--harness", "claude", "--model", "opus")
    await until("the error on the pill", () => bed.helper.errors().length, loop)
    bed.mode("claude", "ok")
    bed.helper.pick("claude")
    await until("the agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
    bed.helper.say("hello again")
    await until("the answer", () => loop.out.includes("claude heard: hello again"), loop)
    expect(bed.starts("claude")).toHaveLength(2)
    for (const start of bed.starts("claude")) expect(start.argv!.join(" ")).toContain("--model opus")
  }, LIMIT)

  test("trying the agent of this run again does not save it over the person's own choice", async () => {
    await using bed = await liveBed({ codex: "refuses" })
    const own = { harness: "claude", speak: true }
    bed.save(own)
    const loop = bed.cli("live", "--harness", "codex", "--no-speak")
    await until("the error on the pill", () => bed.helper.errors().length, loop)
    bed.mode("codex", "ok")
    bed.helper.pick("codex")
    await until("the agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
    bed.helper.say("hello")
    await until("the answer", () => loop.out.includes("codex heard: hello"), loop)
    expect(bed.saved()).toEqual(own)
  }, LIMIT)

  test("an agent chosen in the dropdown is saved, also when it only starts at the second try", async () => {
    await using bed = await liveBed({ codex: "refuses" })
    bed.save({ harness: "claude" })
    const loop = bed.cli("live")
    await until("the first agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
    bed.helper.pick("codex")
    await until("the error on the pill", () => bed.helper.errors().length, loop)
    expect(bed.saved()).toEqual({ harness: "claude" })
    bed.mode("codex", "ok")
    bed.helper.pick("codex")
    bed.helper.say("hello")
    await until("the answer", () => loop.out.includes("codex heard: hello"), loop)
    expect(bed.saved()).toEqual({ harness: "codex" })
    bed.helper.pick("claude")
    bed.helper.say("and back")
    await until("the first agent's answer", () => loop.out.includes("claude heard: and back"), loop)
    expect(bed.saved()).toEqual({ harness: "claude" })
  }, LIMIT)

  test("choosing the agent that is running starts nothing, and is saved as the first choice", async () => {
    await using bed = await liveBed()
    const loop = bed.cli("live")
    await until("the agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
    bed.helper.pick("claude")
    bed.helper.say("still there?")
    await until("the answer", () => loop.out.includes("claude heard: still there?"), loop)
    expect(bed.starts("claude")).toHaveLength(1)
    expect(bed.saved()).toEqual({ harness: "claude" })
  }, LIMIT)

  test("a pick made while an agent is starting ends that start", async () => {
    await using bed = await liveBed({ claude: "slow:60000" })
    const loop = bed.cli("live")
    await until("the first agent to be asked", () => bed.prompts("claude").length, loop)
    bed.helper.say("said to claude while it was starting")
    bed.helper.pick("codex")
    // The first agent would need another 60 s: only a start that was ended gets here.
    await until("the second agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
    await until("the first agent's process to go", () => !alive(bed.starts("claude")[0].pid), loop, 10_000)
    bed.helper.say("hello")
    await until("the answer", () => loop.out.includes("codex heard: hello"), loop)
    expect(bed.prompts("codex")).toEqual(["hello"])
    expect(loop.out).not.toContain("error:")
  }, LIMIT)

  test("a start that was ended leaves no timer of its first message behind", async () => {
    await using bed = await liveBed({ claude: "slow:60000" })
    const log = `${bed.dir}/timers.log`
    writeFileSync(`${bed.dir}/timers.ts`, `import { appendFileSync } from "node:fs"
      const set = globalThis.setTimeout, clear = globalThis.clearTimeout, long = new Map<unknown, number>()
      const say = (what: string, n: number) => appendFileSync(${JSON.stringify(log)}, what + " " + n + "\\n")
      globalThis.setTimeout = ((run: any, ms: number, ...rest: any[]) => { const timer = set(run, ms, ...rest); if (ms === 120_000) { long.set(timer, long.size + 1); say("set", long.size) } return timer }) as typeof setTimeout
      globalThis.clearTimeout = ((timer: any) => { if (long.has(timer)) say("clear", long.get(timer)!); clear(timer) }) as typeof clearTimeout`)
    bed.preload.push(`${bed.dir}/timers.ts`)
    const timers = () => { try { return readFileSync(log, "utf-8").trim().split("\n") } catch { return [] } }
    const loop = bed.cli("live")
    await until("the first message was sent", () => bed.prompts("claude").length && timers().includes("set 1"), loop)
    bed.helper.pick("codex")
    await until("the second agent was ready", () => loop.out.includes("Interceptor Live is on"), loop)
    expect(timers()).toContain("clear 1")
  }, LIMIT)

  test("a pick of an agent that cannot run does not end the start under way", async () => {
    await using bed = await liveBed({ claude: "slow:3000" })
    const loop = bed.cli("live")
    await until("the first agent to be asked", () => bed.prompts("claude").length, loop)
    bed.helper.pick("grok")
    await until("the reason on the pill", () => bed.helper.errors().length, loop)
    expect(bed.helper.errors()).toEqual(["Grok is not installed (looked for grok on PATH)"])
    expect(bed.helper.selected).toBe("claude")
    bed.helper.say("hello")
    await until("the answer", () => loop.out.includes("claude heard: hello"), loop)
    expect(bed.starts("claude")).toHaveLength(1)
  }, LIMIT)

  test("with no pill there is no dropdown to recover from, so a failed start ends live", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const loop = await bed.cli("live", "--harness", "claude", "--no-pill").ended()
    expect(loop.code).toBe(1)
    expect(loop.out).toContain(SIGNED_OUT)
    expect(loop.out).not.toContain("still open")
    expect(bed.helper.active).toBe(false)
  }, LIMIT)
})

describe.skipIf(process.platform !== "darwin")("with nothing chosen, an agent that says it is signed out gives way", () => {
  for (const claude of ["signed-out", "login-ended"]) {
    test(`the next one starts, the pill says who it is, and nothing is saved: ${claude}`, async () => {
      await using bed = await liveBed({ claude })
      const loop = bed.cli("live", "--model", "opus")
      await until("the next agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
      expect(loop.out).toContain("and talk to Codex")
      expect(bed.helper.selected).toBe("codex")
      expect(bed.helper.errors()).toEqual([])
      await until("the pill to say it", () => bed.helper.states().some(s => s.state === "idle" && s.text === "Claude Code is signed out, so this is Codex."), loop)
      bed.helper.say("hello")
      await until("the answer", () => loop.out.includes("codex heard: hello"), loop)
      expect(bed.prompts("claude")).not.toContain("hello")
      // The model of this run was for the first agent.
      expect(loop.out + JSON.stringify(bed.starts("codex"))).not.toContain("opus")
      expect(() => bed.saved()).toThrow()
    }, LIMIT)
  }

  test("picking the one that is shown already is a choice, and is saved without a new start", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const loop = bed.cli("live")
    await until("the next agent to be ready", () => loop.out.includes("and talk to Codex"), loop)
    expect(() => bed.saved()).toThrow()
    bed.helper.pick("codex")
    bed.helper.say("hello")
    await until("the answer", () => loop.out.includes("codex heard: hello"), loop)
    expect(bed.saved()).toEqual({ harness: "codex" })
    expect(bed.starts("codex")).toHaveLength(1)
  }, LIMIT)

  test("what is said while the first one starts is not handed to the next", async () => {
    await using bed = await liveBed({ claude: "login-ended" })
    let said = false
    bed.helper.fault = sub => { if (sub === "state" && !said) { said = true; bed.helper.say("said to claude") } return undefined }
    const loop = bed.cli("live")
    await until("the request to be turned down", () => loop.out.includes("a request spoken before the switch to Codex was not sent"), loop)
    expect([...bed.prompts("claude"), ...bed.prompts("codex")]).not.toContain("said to claude")
  }, LIMIT)

  test("live start waits for the next one and says it is on", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const { code, out, err } = await bed.cli("live", "start", "--json").ended()
    expect([code, err]).toEqual([0, ""])
    expect(json(out)).toMatchObject({ ready: true, state: "ready", error: null })
    expect(json((await bed.cli("live", "status", "--json").ended()).out)).toMatchObject({ agent: "codex" })
  }, LIMIT)

  test("when all of them are signed out the pill names them, and live stays open", async () => {
    await using bed = await liveBed({ claude: "signed-out", codex: "signed-out" })
    const loop = bed.cli("live")
    await until("the reason", () => bed.helper.errors().length, loop)
    expect(bed.helper.errors()[0]).toBe("None of your agents is signed in. Sign in to one first.")
    bed.mode("claude", "ok")
    bed.helper.pick("claude")
    await until("the picked agent is up", () => loop.out.includes("and talk to Claude Code"), loop)
    // Said before it is saved.
    await until("the choice to be saved", () => { try { return bed.saved() } catch { return false } }, loop)
    expect(bed.saved()).toEqual({ harness: "claude" })
  }, LIMIT)

  test("a saved choice is never swapped", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    bed.save({ harness: "claude" })
    const loop = bed.cli("live")
    await until("the reason", () => bed.helper.errors().length, loop)
    expect(bed.helper.errors()[0]).toBe(SIGNED_OUT)
    expect(bed.helper.selected).toBe("claude")
    expect(bed.starts("codex")).toHaveLength(0)
  }, LIMIT)

  test("an agent that cannot say whether it is signed in is used as before", async () => {
    await using bed = await liveBed({ claude: "status-broken" })
    const loop = bed.cli("live")
    await until("the agent to be ready", () => loop.out.includes("and talk to Claude Code"), loop)
    expect(bed.starts("codex")).toHaveLength(0)
  }, LIMIT)

  test("a login that ended since is said in plain words, and the request goes to nobody else", async () => {
    await using bed = await liveBed({ codex: "login-ended" })
    const loop = bed.cli("live", "--harness", "codex")
    await until("the agent to be ready", () => loop.out.includes("and talk to Codex"), loop)
    bed.helper.say("hello")
    await until("the reason", () => bed.helper.errors().length, loop)
    expect(bed.helper.errors()[0]).toBe("Codex is signed out. Sign in or pick another.")
    expect(bed.prompts("claude")).toEqual([])
  }, LIMIT)

  test("live ask: checked before the request is sent, and one that was chosen is never swapped", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const free = await bed.cli("live", "ask", "which app is in front", "--json").ended()
    expect(json(free.out)).toMatchObject({ agent: "codex", ok: true, reply: "codex heard: which app is in front" })
    expect(bed.prompts("claude")).toEqual([])
    const chosen = await bed.cli("live", "ask", "for claude only", "--harness", "claude").ended()
    expect(chosen.code).toBe(1)
    expect(chosen.err).toContain(SIGNED_OUT)
    expect(bed.prompts("codex")).not.toContain("for claude only")
  }, LIMIT)
})

describe.skipIf(process.platform !== "darwin")("with the Claude app", () => {
  test("not open: the pill has the button, and after it Live goes on by itself", async () => {
    await using bed = await liveBed()
    bed.installClaude()
    const claude = bed.helper.claude = Object.assign(new ClaudeWindow(), { running: false })
    const loop = bed.cli("live", "--harness", "claude-desktop")
    await until("the reason on the pill", () => bed.helper.errors().length, loop)
    expect(bed.helper.states().find(s => s.state === "error")).toEqual({ state: "error", text: "Claude isn't open", need: "claude" })
    claude.running = true
    bed.helper.button()
    await until("Live to be on", () => loop.out.includes("Interceptor Live is on"), loop)
    bed.helper.say("which app is in front")
    await until("the answer", () => loop.out.includes("Claude: You asked: which app is in front"), loop)
    // Not stopped and still in use: another command does not write in the same window.
    const ask = await bed.cli("live", "ask", "hello", "--harness", "claude-desktop").ended()
    expect([ask.code, ask.err]).toEqual([1, "error: Interceptor Live is using Claude now. Ask there, or close Live first\n"])
    // Quit in the middle of it. The next words go nowhere, and no other chat is opened, until the person asks for it.
    claude.running = false
    bed.helper.say("and now")
    await until("the end of the chat", () => bed.helper.errors().length > 1, loop)
    expect(bed.helper.states().at(-1)).toEqual({ state: "error", text: "Claude isn't open", need: "claude" })
    claude.running = true
    bed.helper.say("hello?")
    await until("the reason again", () => bed.helper.errors().length > 2, loop)
    expect(claude.did.filter(what => what === "menu-new")).toHaveLength(1)
    bed.helper.pick("claude-desktop")
    await until("a new chat", () => claude.did.filter(what => what === "menu-new").length === 2, loop)
    await until("the loop to be ready", () => bed.helper.states().at(-1)?.state === "idle", loop)
    bed.helper.say("once more")
    await until("the answer in it", () => loop.out.includes("Claude: You asked: once more"), loop)
    expect(existsSync(join(bed.dir, "claude-was-started"))).toBe(false)
    expect(loop.done).toBe(false)
  }, LIMIT)

  test("a helper app that was gone between two requests ends the chat, until the person picks Claude again", async () => {
    await using bed = await liveBed()
    bed.installClaude()
    const claude = bed.helper.claude = new ClaudeWindow()
    const loop = bed.cli("live", "--harness", "claude-desktop")
    await until("Live to be on", () => loop.out.includes("Interceptor Live is on"), loop)
    bed.helper.say("one")
    await until("the answer", () => loop.out.includes("Claude: You asked: one"), loop)
    await until("the loop to rest", () => bed.helper.states().at(-1)?.state === "idle", loop)
    const starts = bed.helper.count("start"), did = claude.did.length
    bed.helper.awayMs = 300
    let once = true
    bed.helper.fault = sub => sub === "next" && once ? (once = false, "restart") : undefined
    bed.helper.voice(true) // ends the poll that is waiting, and the next one meets the restart
    await until("the loop to register again", () => bed.helper.count("start") > starts, loop)
    await until("the reason on the pill", () => bed.helper.states().at(-1)?.text === "The connection to Claude was lost. Pick it again.", loop)
    bed.helper.say("two")
    await until("the reason again", () => bed.helper.errors().length > 1, loop)
    expect(claude.did).toHaveLength(did)
    bed.helper.pick("claude-desktop")
    await until("a new chat", () => claude.did.filter(what => what === "menu-new").length === 2, loop)
    await until("the loop to be ready", () => bed.helper.states().at(-1)?.state === "idle", loop)
    bed.helper.say("three")
    await until("the answer in it", () => loop.out.includes("Claude: You asked: three"), loop)
    expect(claude.chat.said).toHaveLength(2)
  }, LIMIT)

  test("the first words of the voice card go with the first request that is really sent", async () => {
    await using bed = await liveBed()
    bed.installClaude()
    const claude = bed.helper.claude = new ClaudeWindow()
    const loop = bed.cli("live", "--harness", "claude-desktop")
    await until("Live to be on", () => loop.out.includes("Interceptor Live is on"), loop)
    claude.chat.draft = "the person's own"
    bed.helper.say("one")
    await until("the reason", () => bed.helper.errors().length, loop)
    expect(bed.helper.errors()).toEqual(["Claude has an unsent message. Send or clear it first."])
    claude.chat.draft = ""
    bed.helper.say("two")
    await until("the answer", () => loop.out.includes("Claude: You asked: two"), loop)
    bed.helper.say("three")
    await until("the next one", () => loop.out.includes("Claude: You asked: three"), loop)
    const sent = claude.chat.said.filter(it => it.by === "me").map(it => it.text)
    expect(sent).toEqual([buildPrompt("two", true), buildPrompt("three", false)])
  }, LIMIT)
})

describe.skipIf(process.platform !== "darwin")("live start and live status", () => {
  test("a sign-in that fails after a while: exit 1, the agent's words, and live still open", async () => {
    await using bed = await liveBed({ claude: "slow-signed-out:1500" })
    const start = await bed.cli("live", "start", "--harness", "claude").ended()
    expect(start.code).toBe(1)
    expect(start.out).toBe("")
    expect(start.err).toContain(`error: ${SIGNED_OUT}\nInterceptor Live is still open`)
    expect(alive(bed.helper.loopPid)).toBe(true)
    const [text, data] = await Promise.all([bed.cli("live", "status").ended(), bed.cli("live", "status", "--json").ended()])
    expect(text.out).toMatch(/^live: open with no agent running \(pid \d+\), .*Claude Code is signed out\. Sign in or pick another\.\n$/)
    expect(json(data.out)).toMatchObject({ running: true, ready: false, state: "failed", error: SIGNED_OUT, active: true })
    expect((await bed.cli("live", "stop").ended()).out.trim()).toBe("live: stopped")
    expect(json((await bed.cli("live", "status", "--json").ended()).out)).toMatchObject({ running: false, ready: false, state: "off", error: null })
  }, LIMIT)

  test("a slow start returns once the agent is ready, and status says starting until then", async () => {
    await using bed = await liveBed({ claude: "slow:6000" })
    const start = bed.cli("live", "start", "--json")
    await until("the agent to be asked", () => bed.prompts("claude").length)
    const [text, data] = await Promise.all([bed.cli("live", "status").ended(), bed.cli("live", "status", "--json").ended()])
    if (!start.done) { // on a machine so busy that status took 6 s there is nothing to compare
      expect(text.out).toStartWith("live: starting (pid ")
      expect(json(data.out)).toMatchObject({ running: true, ready: false, state: "starting" })
    }
    const { out, code } = await start.ended()
    expect(code).toBe(0)
    expect(json(out)).toMatchObject({ started: true, ready: true, state: "ready", error: null, key: "ctrl+option+space", pid: bed.helper.loopPid })
    expect(bed.log()).toContain("Interceptor Live is on")
  }, LIMIT)

  test("status says starting from the moment another agent is picked, also while the old one's request is ended", async () => {
    await using bed = await liveBed({ codex: "slow:60000" })
    const loop = bed.cli("live")
    await until("the first agent was ready", () => loop.out.includes("Interceptor Live is on"), loop)
    // This agent does not honour a stop, so ending its request takes the full 4 s.
    bed.mode("claude", "slow:60000")
    bed.helper.say("something long")
    await until("the request reached the agent", () => bed.prompts("claude").includes("something long"), loop)
    bed.helper.pick("codex")
    expect(json((await bed.cli("live", "status", "--json").ended()).out)).toMatchObject({ running: true, ready: false, state: "starting", agent: "codex" })
  }, LIMIT)

  test("an agent that starts before the first look at the dropdown is not announced when another was picked", async () => {
    await using bed = await liveBed()
    let picked = false
    bed.helper.fault = sub => { if (sub === "state" && !picked) { picked = true; bed.helper.pick("claude") } return undefined }
    const loop = bed.cli("live", "--harness", "codex")
    await until("the picked agent was announced", () => loop.out.includes("and talk to Claude Code"), loop)
    expect(loop.out).not.toContain("and talk to Codex")
  }, LIMIT)

  test("live start --no-pill for a failed start says why and exits 1, also while the loop is still closing", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    bed.helper.fault = sub => sub === "stop" ? { afterMs: 3000 } : undefined
    const { code, out, err } = await bed.cli("live", "start", "--harness", "claude", "--no-pill", "--json").ended()
    expect(code).toBe(1)
    expect(err).toContain(SIGNED_OUT)
    expect(err).not.toContain("still open")
    expect(json(out)).toMatchObject({ started: false, ready: false, state: "failed", error: SIGNED_OUT })
  }, LIMIT)

  test("live start --json for a failed start says so on stdout", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const { out, code } = await bed.cli("live", "start", "--harness", "claude", "--json").ended()
    expect(code).toBe(1)
    expect(json(out)).toMatchObject({ started: true, ready: false, state: "failed", error: SIGNED_OUT })
  }, LIMIT)

  test("after 30 s it says starting, names the macOS prompts, and leaves the loop to come up", async () => {
    await using bed = await liveBed()
    // The helper app answers `start` only once the person has answered macOS.
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? { afterMs: 34_000 } : undefined
    const start = await bed.cli("live", "start").ended()
    expect(start.code).toBe(0)
    expect(start.out).toStartWith("live: starting (pid ")
    expect(start.out).toContain("asking for the microphone or for speech recognition")
    expect(start.out).not.toContain("and talk")
    await until("live to come up", () => bed.helper.active && bed.log().includes("Interceptor Live is on"))
  }, LIMIT)
})
