// `interceptor live` when an agent does not start, is slow to start, or is chosen again: the
// loop stays open for another pick, and `live start` and `live status` say how far it is.
import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { alive, liveBed, until } from "./fixtures/live-bed"

const LIMIT = 120_000
const SIGNED_OUT = "Not logged in · Please run /login"
const json = (text: string) => JSON.parse(text.trim().split("\n").pop()!)

describe.skipIf(process.platform !== "darwin")("the loop", () => {
  for (const [what, modes, args, other, pill, said] of [
    ["is signed out", { claude: "signed-out" }, [], "codex", SIGNED_OUT, `Claude Code did not answer: ${SIGNED_OUT}`],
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
    const loop = bed.cli("live", "--model", "opus")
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

  test("choosing the agent that is running does nothing", async () => {
    await using bed = await liveBed()
    const loop = bed.cli("live")
    await until("the agent to be ready", () => loop.out.includes("Interceptor Live is on"), loop)
    bed.helper.pick("claude")
    bed.helper.say("still there?")
    await until("the answer", () => loop.out.includes("claude heard: still there?"), loop)
    expect(bed.starts("claude")).toHaveLength(1)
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
    const loop = await bed.cli("live", "--no-pill").ended()
    expect(loop.code).toBe(1)
    expect(loop.out).toContain(SIGNED_OUT)
    expect(loop.out).not.toContain("still open")
    expect(bed.helper.active).toBe(false)
  }, LIMIT)
})

describe.skipIf(process.platform !== "darwin")("live start and live status", () => {
  test("a sign-in that fails after a while: exit 1, the agent's words, and live still open", async () => {
    await using bed = await liveBed({ claude: "slow-signed-out:1500" })
    const start = await bed.cli("live", "start").ended()
    expect(start.code).toBe(1)
    expect(start.out).toBe("")
    expect(start.err).toContain(`error: Claude Code did not answer: ${SIGNED_OUT}\nInterceptor Live is still open`)
    expect(alive(bed.helper.loopPid)).toBe(true)
    const [text, data] = await Promise.all([bed.cli("live", "status").ended(), bed.cli("live", "status", "--json").ended()])
    expect(text.out).toMatch(/^live: open with no agent running \(pid \d+\), .*Not logged in · Please run \/login\n$/)
    expect(json(data.out)).toMatchObject({ running: true, ready: false, state: "failed", error: `Claude Code did not answer: ${SIGNED_OUT}`, active: true })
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
    const { code, out, err } = await bed.cli("live", "start", "--no-pill", "--json").ended()
    expect(code).toBe(1)
    expect(err).toContain(SIGNED_OUT)
    expect(err).not.toContain("still open")
    expect(json(out)).toMatchObject({ started: false, ready: false, state: "failed", error: `Claude Code did not answer: ${SIGNED_OUT}` })
  }, LIMIT)

  test("live start --json for a failed start says so on stdout", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const { out, code } = await bed.cli("live", "start", "--json").ended()
    expect(code).toBe(1)
    expect(json(out)).toMatchObject({ started: true, ready: false, state: "failed", error: `Claude Code did not answer: ${SIGNED_OUT}` })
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
