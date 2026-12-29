// `interceptor live` while the helper app or the daemon goes away: registering is tried again
// when the connection was lost, and only then, and one loop comes out of it.
import { describe, expect, test } from "bun:test"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { connectionLost, BridgeError } from "../cli/commands/live"
import { DaemonGoneError } from "../cli/transport"
import { alive, liveBed, until } from "./fixtures/live-bed"

const LIMIT = 120_000

test("only a lost connection is asked again: everything else is final", () => {
  expect(connectionLost(new BridgeError("closed", "bridge_lost"))).toBe(true)
  expect(connectionLost(new BridgeError("away", "bridge_unreachable"))).toBe(true)
  expect(connectionLost(new DaemonGoneError("connection closed before response"))).toBe(true)
  expect(connectionLost(new BridgeError("Microphone access is off for Interceptor.", "permission_denied"))).toBe(false)
  expect(connectionLost(new BridgeError("nope is not a key combination"))).toBe(false)
  expect(connectionLost(new Error("invalid response from daemon"))).toBe(false)
  expect(connectionLost(Object.assign(new Error("Operation timed out"), { code: "ETIMEDOUT" }))).toBe(false)
  expect(connectionLost(new Error("timeout: no response for 'macos_live' after 100s. The macOS bridge may be waiting on a TCC permission prompt"))).toBe(false)
})

describe.skipIf(process.platform !== "darwin")("a loop registering with the helper app", () => {
  /** The loop is up, once, and one request reaches the agent once. */
  async function works(bed: Awaited<ReturnType<typeof liveBed>>, loop: ReturnType<typeof bed.cli>) {
    await until("the loop polled", () => bed.helper.active && bed.helper.count("next") > 0, loop)
    bed.helper.say("read me the heading")
    await until("the request reached the agent", () => bed.prompts("codex").length > 0, loop)
    await Bun.sleep(300)
    expect(bed.prompts("codex")).toEqual(["read me the heading"])
    expect(alive(bed.helper.loopPid)).toBe(true)
    expect(new Set(bed.helper.calls.filter(call => call.sub === "start").map(call => call.action.pid)).size).toBe(1)
  }

  test("a connection closed before the first start is registered is tried again", async () => {
    await using bed = await liveBed()
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "close" : undefined
    await works(bed, bed.cli("live", "--harness", "codex"))
    expect(bed.helper.count("start")).toBe(2)
  }, LIMIT)

  test("an answer lost after the helper app registered the loop ends in one loop with the same pid", async () => {
    await using bed = await liveBed()
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "answer lost" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await works(bed, loop)
    expect(bed.helper.loopPid).toBe(loop.proc.pid)
  }, LIMIT)

  test("an agent picked after the start whose answer was lost is the one that comes up", async () => {
    await using bed = await liveBed({ claude: "slow:1500" })
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "answer lost" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the loop registered", () => bed.helper.active, loop)
    bed.helper.pick("claude")
    bed.helper.voice(false)
    bed.helper.say("hello")
    await until("the picked agent answered", () => loop.out.includes("claude heard: hello"), loop)
    expect(bed.prompts("codex")).toEqual([])
    // The agent of the command line is not started and announced on the way.
    expect(loop.out).not.toContain("Starting Codex")
    expect(loop.out).not.toContain("talk to Codex")
    expect(JSON.parse((await bed.cli("live", "status", "--json").ended()).out)).toMatchObject({ state: "ready", agent: "claude", speak: false })
  }, LIMIT)

  test("the helper app hears of a CODEX_HOME of this terminal, which it does not see itself", async () => {
    await using bed = await liveBed()
    for (const own of [undefined, true]) {
      if (own) Object.assign(bed.env, { CODEX_HOME: join(bed.dir, "elsewhere") })
      const before = bed.helper.count("start")
      const loop = bed.cli("live", "--harness", "codex")
      await until("the registration", () => bed.helper.count("start") > before, loop)
      expect(bed.helper.calls.findLast(call => call.sub === "start")!.action.ownCodexHome).toBe(own)
      await bed.cli("live", "stop").ended()
      await loop.ended()
    }
  }, LIMIT)

  test("one pick after a lost answer starts the agent once, also when it fails", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "answer lost" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the loop registered", () => bed.helper.active, loop)
    bed.helper.pick("claude")
    await until("the picked agent failed", () => bed.helper.errors().length, loop)
    // Said after the pick: once the loop has answered this, it has read everything before it.
    bed.helper.say("hello")
    await until("the loop said nobody is there", () => loop.out.includes("Claude Code is not running"), loop)
    expect(bed.starts("claude")).toHaveLength(1)
    expect(bed.starts("codex")).toHaveLength(0)
  }, LIMIT)

  for (const [what, choose, said] of [
    ["an agent picked", bed => bed.helper.pick("claude"), "agent: Claude Code"],
    ["the voice switched off", bed => bed.helper.voice(false), "voice replies: off"],
  ] as [string, (bed: Awaited<ReturnType<typeof liveBed>>) => void, string][]) {
    test(`${what} while the connection is lost is not forgotten, also when its event is`, async () => {
      await using bed = await liveBed()
      // The helper app holds a poll whose loop will never read the answer: it swallows one event.
      bed.helper.fault = (sub, nth) => sub === "next" && nth === 1 ? "answer lost" : undefined
      const loop = bed.cli("live", "--harness", "codex")
      await until("the first poll", () => bed.helper.count("next") === 1, loop)
      choose(bed)
      await until("the loop caught up", () => loop.out.includes(said), loop)
      bed.helper.say("hello")
      await until("the agent shown answered", () => loop.out.includes(`${bed.helper.selected} heard: hello`), loop)
    }, LIMIT)
  }

  // (A choice that goes down with the poll and is not told by the next registration either is lost, as in 2.1.33.)
  for (const [where, poll] of [["still waits in the helper app", "close"]] as const) {
    /** A poll is lost, the person chooses, and the answer to the registration that follows is lost too. */
    const twiceLost = async (choose: (helper: Awaited<ReturnType<typeof liveBed>>["helper"]) => void) => {
      const bed = await liveBed()
      bed.helper.fault = (sub, nth) => sub === "next" && nth === 1 ? poll : sub === "start" && nth === 2 ? "answer lost" : undefined
      const loop = bed.cli("live", "--harness", "codex")
      await until("the first poll", () => bed.helper.count("next") === 1, loop)
      choose(bed.helper)
      await until("the second registration", () => bed.helper.count("start") >= 2, loop)
      bed.helper.say("hello")
      return { bed, loop }
    }

    test(`two lost answers: the voice switched off is heard of when it ${where}`, async () => {
      const { bed, loop } = await twiceLost(helper => helper.voice(false))
      await using _ = bed
      await until("the answer was shown", () => bed.helper.states().some(s => s.state === "idle" && s.text.includes("codex heard: hello")), loop)
      expect(bed.helper.calls.filter(call => call.sub === "macos_speak" && call.action.sub === "say")).toEqual([])
      expect(loop.out.match(/voice replies: off/g)).toHaveLength(1)
    }, LIMIT)

    test(`two lost answers: the agent picked is started, once, when the pick ${where}`, async () => {
      const { bed, loop } = await twiceLost(helper => helper.pick("claude"))
      await using _ = bed
      await until("the picked agent answered", () => loop.out.includes("claude heard: hello"), loop)
      expect(bed.starts("claude")).toHaveLength(1)
      expect(bed.prompts("codex")).toEqual([])
    }, LIMIT)
  }

  for (const [what, control, sign] of [
    ["the voice switched off", helper => helper.voice(false), "voice replies: off"],
    ["a stop", helper => helper.tap(), "stopped"],
  ] as [string, (helper: Awaited<ReturnType<typeof liveBed>>["helper"]) => void, string][]) {
    test(`${what} reaches a request that is being answered while the connection is lost, twice`, async () => {
      await using bed = await liveBed({ claude: "slow:3000" })
      // The poll after the request goes, and so does the answer to the registration that follows.
      bed.helper.fault = (sub, nth) => sub === "next" && nth === 2 ? "close" : sub === "start" && nth === 2 ? "answer lost" : undefined
      const loop = bed.cli("live", "--harness", "claude", "--no-warm")
      await until("the first poll", () => bed.helper.count("next") === 1, loop)
      bed.helper.say("hello")
      await until("the poll that is lost", () => bed.helper.count("next") === 2 && bed.prompts("claude").length === 1, loop)
      control(bed.helper)
      await until("the loop heard of it", () => loop.out.includes(sign), loop)
      // Before the agent is done, which takes 3 s: the loop did not wait for the next registration.
      expect(loop.out).not.toContain("claude heard: hello")
      await Bun.sleep(3000) // past the time the agent needs
      expect(bed.helper.calls.filter(call => call.sub === "macos_speak" && call.action.sub === "say")).toEqual([])
    }, LIMIT)
  }

  test("an agent picked during a start comes up, and is shown, when the helper app restarts before its event is read", async () => {
    await using bed = await liveBed({ codex: "slow:3000" })
    bed.helper.awayMs = 300
    // The helper app goes at the first poll, which is the one that would have read the pick.
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 1 ? "restart" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the start", () => bed.starts("codex").length === 1, loop)
    bed.helper.pick("claude")
    await until("the picked agent is up", () => bed.helper.count("start") >= 2 && loop.out.includes("talk to Claude Code"), loop)
    expect(bed.helper.selected).toBe("claude")
    bed.helper.say("hello")
    await until("it answered", () => loop.out.includes("claude heard: hello"), loop)
  }, LIMIT)

  test("a pick lost with the connection, twice, is made up for by the next request", async () => {
    await using bed = await liveBed()
    // The poll swallows the pick, and the answer to the registration that follows is lost too.
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 1 || sub === "start" && nth === 2 ? "answer lost" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the first poll", () => bed.helper.count("next") === 1, loop)
    bed.helper.pick("claude")
    await until("the loop polls again", () => bed.helper.count("start") >= 2 && bed.helper.count("next") >= 2, loop)
    bed.helper.say("hello")
    await until("the agent shown is up", () => bed.starts("claude").length === 1 && bed.helper.states().at(-1)?.state === "idle", loop)
    // Not kept for the agent that comes up: a stop said meanwhile could not take it back.
    expect(loop.out).toContain("spoken before the switch to Claude Code was not sent")
    bed.helper.say("again")
    await until("the agent shown answered", () => loop.out.includes("claude heard: again"), loop)
    expect(bed.prompts("codex")).toEqual([])
    expect(bed.prompts("claude")).not.toContain("hello")
  }, LIMIT)

  test("switching away and back stops the request, also when the switch away was lost with the connection", async () => {
    await using bed = await liveBed({ claude: "slow:4000" })
    // The poll after the request swallows the switch away.
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 2 ? "answer lost" : undefined
    const loop = bed.cli("live", "--harness", "claude", "--no-warm")
    await until("the first poll", () => bed.helper.count("next") === 1, loop)
    bed.helper.say("hello")
    await until("the poll that is lost", () => bed.helper.count("next") === 2 && bed.prompts("claude").length === 1, loop)
    bed.helper.pick("codex")
    await Bun.sleep(300)
    bed.helper.pick("claude")
    await until("the request was stopped", () => loop.out.includes("stopped"), loop)
    await Bun.sleep(3500)
    expect(bed.helper.calls.filter(call => call.sub === "macos_speak" && call.action.sub === "say")).toEqual([])
  }, LIMIT)

  test("an agent picked while the first registration is retried comes up, also when the helper app restarts before the first poll", async () => {
    await using bed = await liveBed()
    bed.helper.awayMs = 300
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "answer lost" : sub === "next" && nth === 1 ? "restart" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the loop registered", () => bed.helper.active, loop)
    bed.helper.pick("claude")
    await until("the picked agent is up", () => loop.out.includes("talk to Claude Code"), loop)
    bed.helper.say("hello")
    await until("it answered", () => loop.out.includes("claude heard: hello"), loop)
  }, LIMIT)

  test("live start reports the agent picked meanwhile, not the one that failed before it", async () => {
    await using bed = await liveBed({ claude: "slow-signed-out:2500" })
    const start = bed.cli("live", "start", "--harness", "claude")
    await until("the first agent is asked", () => bed.prompts("claude").length === 1)
    await Bun.sleep(2300) // just before it fails, and less than one look at the dropdown away from that
    bed.helper.pick("codex")
    const { code, out, err } = await start.ended()
    expect([code, err]).toEqual([0, ""])
    expect(out).toContain("live: on")
    await bed.cli("live", "stop").ended()
  }, LIMIT)

  test("live start does not report a failure of the agent the dropdown has left", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    // Picked in the moment the loop says "failed". Its next poll takes a second, so that is what `live start` finds.
    // And the first answer about the dropdown is lost.
    const says = () => { try { return readFileSync(join(bed.dir, "run/interceptor-live.pid"), "utf-8") } catch { return "" } }
    let picked = false, lost = false
    bed.helper.fault = (sub, nth) => {
      if (!picked && says().includes("failed claude")) { picked = true; bed.helper.pick("codex") }
      if (sub === "status" && picked && !lost) { lost = true; return "close" }
      return sub === "next" && nth === 1 ? { afterMs: 1000 } : undefined
    }
    const { code, out, err } = await bed.cli("live", "start", "--harness", "claude").ended()
    expect([code, err]).toEqual([0, ""])
    expect(out).toContain("live: on")
    await bed.cli("live", "stop").ended()
  }, LIMIT)

  test.each([
    ["a tap", "stopped", []],
    ["a tap, and no word from the helper app afterwards,", "stopped", []],
    ["nothing", "codex heard: order the shoes", ["order the shoes"]],
    ["nothing, and the helper app started again,", "codex heard: order the shoes", ["order the shoes"]],
  ])("%s while a request is transcribed and the connection is gone", async (what, said, sent) => {
    await using bed = await liveBed()
    const model = join(bed.dir, "model.bin"), wav = join(bed.dir, "said.wav")
    for (const file of [model, wav]) writeFileSync(file, "")
    writeFileSync(join(bed.dir, "bin/whisper-cli"), "#!/bin/sh\nsleep 1\necho 'order the shoes'\n", { mode: 0o755 })
    const loop = bed.cli("live", "--harness", "codex", "--stt", "whisper", "--stt-model", model, "--no-speak")
    await until("the first poll", () => bed.helper.count("next") === 1, loop)
    // The poll after the request never arrives, so what the person does now waits until the loop has registered again.
    const tap = what.startsWith("a tap"), silent = what.includes("no word")
    bed.helper.awayMs = 200
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 2 ? (what.includes("started again") ? "restart" : "close") : sub === "status" && silent && bed.helper.count("next") > 1 ? "close" : undefined
    bed.helper.stoppedAt = performance.now() // a stop before the request is not for it
    bed.helper.say("", wav)
    await until("the connection was lost", () => bed.helper.count("next") >= 2, loop)
    if (tap) bed.helper.tap()
    await until("the request was over", () => loop.out.includes(said), loop)
    await until("the loop registered again", () => bed.helper.count("start") === 2, loop)
    if (tap) await until("the loop read what waited", () => bed.helper.count("next") > 3, loop)
    expect(bed.prompts("codex")).toEqual(sent)
  }, LIMIT)

  test("the reason on the pill is said again when the first time was lost, and a pick does not wait for a lost answer", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    let lost = false
    bed.helper.fault = sub => { if (sub === "state" && !lost && bed.helper.errors().length) { lost = true; return "close" } return undefined }
    const loop = bed.cli("live", "--harness", "claude")
    await until("the reason was said again", () => bed.helper.errors().length === 2, loop)
    bed.mode("claude", "ok")
    bed.helper.pick("claude")
    await until("the agent is up", () => loop.out.includes("Interceptor Live is on"), loop)
    // The question asked before an answer is spoken gets no answer.
    bed.helper.fault = sub => sub === "status" && bed.helper.states().at(-1)?.state === "speaking" ? { afterMs: 60_000 } : undefined
    bed.helper.say("hello")
    await until("the answer is about to be spoken", () => bed.helper.states().at(-1)?.state === "speaking", loop)
    await Bun.sleep(150)
    const at = performance.now()
    bed.helper.fault = undefined
    bed.helper.pick("codex")
    await until("the picked agent starts", () => bed.starts("codex").length === 1, loop)
    expect(performance.now() - at).toBeLessThan(1500)
  }, LIMIT)

  test("a tap while the connection is gone also stops a request that waits for the one before it to end", async () => {
    await using bed = await liveBed()
    const loop = bed.cli("live", "--harness", "claude", "--no-speak")
    await until("the first poll", () => bed.helper.count("next") === 1, loop)
    bed.mode("claude", "slow:700")
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 3 ? "close" : undefined
    bed.helper.say("the first")
    await until("the first request reached the agent", () => bed.prompts("claude").includes("the first") && bed.helper.count("next") === 2, loop)
    bed.helper.say("the second")
    await until("the connection was lost", () => bed.helper.count("next") === 3, loop)
    bed.helper.tap()
    await until("the loop read the tap", () => bed.helper.count("next") > 4, loop)
    await Bun.sleep(500)
    expect(bed.prompts("claude")).not.toContain("the second")
  }, LIMIT)

  const acts: [string, (bed: any) => void, number][] = [["a tap", bed => bed.helper.tap(), 0], ["the voice switched off", bed => bed.helper.voice(false), 0], ["another agent", bed => bed.helper.pick("codex"), 0], ["nothing", () => {}, 1]]
  test.each([false, true].flatMap(late => acts.map(([what, act, spoken]) => [what, late ? "about to speak" : "still answering", act, spoken, late] as const)))("%s while the connection is gone and the agent is %s: what is spoken", async (_what, _when, act, spoken, late) => {
    await using bed = await liveBed()
    const loop = bed.cli("live", "--harness", "claude")
    await until("the first poll", () => bed.helper.count("next") === 1, loop)
    bed.mode("claude", "slow:500")
    // Late: while the pill is being told that the answer is about to be spoken.
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 2 ? "close" : late && sub === "state" && bed.helper.states().at(-1)?.state === "speaking" ? { afterMs: 200 } : undefined
    bed.helper.say("hello")
    await until("the connection was lost", () => bed.helper.count("next") === 2, loop)
    if (late) await until("the pill says speaking", () => bed.helper.states().some(s => s.state === "speaking"), loop)
    act(bed)
    await until("the agent answered", () => loop.out.includes("claude heard: hello"), loop)
    await until("the loop registered again", () => bed.helper.count("start") === 2, loop)
    expect(bed.helper.calls.filter(call => call.sub === "macos_speak" && call.action.sub === "say")).toHaveLength(spoken)
  }, LIMIT)

  test("live start invites to talk only once the helper app holds the loop again", async () => {
    await using bed = await liveBed({ codex: "slow:1200" })
    bed.helper.awayMs = 300
    // The helper app restarts while the agent starts, and has the loop back 1.5 s after the poll that finds out.
    bed.helper.fault = (sub, nth) => sub === "state" && nth === 1 ? "restart" : undefined
    const start = await bed.cli("live", "start", "--harness", "codex").ended()
    expect(start.out).toContain("live: on")
    expect(bed.helper.active).toBe(true)
    expect(bed.helper.count("start")).toBe(2)
    await bed.cli("live", "stop").ended()
  }, LIMIT)

  test.each([["nothing is being answered", false], ["a request is being answered", true]])("picking another agent while %s leaves speech that is not Interceptor Live's alone", async (_when, busy) => {
    await using bed = await liveBed({ claude: "slow:2500" })
    const loop = bed.cli("live", "--harness", "claude", "--no-warm", "--no-speak")
    await until("the first poll", () => bed.helper.count("next") === 1, loop)
    if (busy) { bed.helper.say("hello"); await until("the request", () => bed.prompts("claude").length === 1, loop) }
    bed.helper.pick("codex")
    await until("the picked agent is up", () => bed.starts("codex").length === 1 && bed.helper.states().at(-1)?.state === "idle", loop)
    expect(bed.helper.calls.filter(call => call.sub === "macos_speak" && call.action.sub === "stop")).toEqual([])
  }, LIMIT)

  test("with no agent running, words said to it and silence leave the reason on the pill", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const loop = bed.cli("live", "--harness", "claude")
    await until("the reason", () => bed.helper.errors().length === 1, loop)
    bed.helper.say("hello")
    await until("the reason again", () => bed.helper.errors().length === 2, loop)
    bed.helper.silence()
    await until("the reason again after silence", () => bed.helper.errors().length === 3, loop)
    expect(new Set(bed.helper.errors()).size).toBe(1)
    expect(bed.helper.states().at(-1)?.state).toBe("error")
  }, LIMIT)

  test("with no agent running, a tap leaves the reason on the pill", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    const loop = bed.cli("live", "--harness", "claude")
    await until("the reason", () => bed.helper.errors().length === 1 && bed.helper.count("next") === 1, loop)
    bed.helper.tap()
    await until("the reason again", () => bed.helper.errors().length === 2, loop)
    expect(bed.helper.states().at(-1)).toEqual({ state: "error", text: "Claude Code is signed out. Sign in or pick another." })
  }, LIMIT)

  test("with no agent running, the reason is on the pill again after the loop registered again", async () => {
    await using bed = await liveBed({ claude: "signed-out" })
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 1 ? "close" : undefined
    const loop = bed.cli("live", "--harness", "claude")
    await until("the second registration", () => bed.helper.count("start") >= 2, loop)
    await until("the reason", () => bed.helper.calls.slice(bed.helper.calls.findLastIndex(call => call.sub === "start")).some(call => call.sub === "state" && call.action.state === "error" && call.action.text === "Claude Code is signed out. Sign in or pick another."), loop)
  }, LIMIT)

  test("a helper app that is away for a few seconds is waited for", async () => {
    await using bed = await liveBed()
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "restart" : undefined
    await works(bed, bed.cli("live", "--harness", "codex"))
  }, LIMIT)

  test("a daemon that goes away during the first start is started again, and the loop comes up", async () => {
    await using bed = await liveBed()
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "daemon gone" : undefined
    await works(bed, bed.cli("live", "--harness", "codex"))
  }, LIMIT)

  test.each([
    ["an answer that cannot be read", () => "not JSON", "invalid response from daemon"],
    ["an answer with nothing in it", (id: string) => JSON.stringify({ id, result: { success: true } }), "without saying which key it holds"],
  ])("%s is final: the request was answered, so it is not sent again", async (_name, answer, why) => {
    await using bed = await liveBed()
    // A stand-in daemon on the same socket, for this one answer.
    bed.helper.onDaemonGone()
    const asked: string[] = []
    const daemon = Bun.listen({ unix: `${bed.dir}/run/interceptor.sock`, socket: { data: (socket, raw) => {
      const request = JSON.parse(Buffer.from(raw).subarray(4).toString())
      asked.push(request.action.sub)
      // Past the first, a refusal: a loop that asks again has to end somewhere.
      const body = Buffer.from(asked.length > 1 ? JSON.stringify({ id: request.id, result: { success: false, error: "asked again" } }) : answer(request.id)), head = Buffer.alloc(4)
      head.writeUInt32LE(body.length)
      socket.write(Buffer.concat([head, body]))
    } } })
    try {
      await Bun.write(`${bed.dir}/run/interceptor.pid`, String(process.pid))
      const loop = await bed.cli("live", "--harness", "codex").ended()
      expect(loop.code).toBe(1)
      expect(asked.filter(sub => sub === "start")).toEqual(["start"])
      expect(loop.err).toContain(why)
    } finally {
      daemon.stop(true)
      for (const file of ["pid", "sock"]) rmSync(`${bed.dir}/run/interceptor.${file}`, { force: true }) // the pid is this test's own
    }
  }, LIMIT)

  test("live stop ends a loop that is waiting for the helper app, and it does not come up afterwards", async () => {
    await using bed = await liveBed()
    bed.helper.fault = sub => sub === "start" ? "gone" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the first start", () => bed.helper.count("start") === 1)
    const stop = await bed.cli("live", "stop").ended()
    expect(stop.out.trim()).toBe("live: stopped")
    await loop.ended()
    bed.helper.up()
    await Bun.sleep(2_500)
    expect(bed.helper.count("start")).toBe(1)
  }, LIMIT)

  test("live stop ends a loop whose start has not been answered: macOS is asking the person", async () => {
    await using bed = await liveBed()
    bed.helper.fault = sub => sub === "start" ? { afterMs: 60_000 } : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the first start", () => bed.helper.count("start") === 1)
    expect(JSON.parse((await bed.cli("live", "status", "--json").ended()).out)).toMatchObject({ running: true, ready: false, state: "starting", agent: null, speak: null })
    expect((await bed.cli("live", "stop").ended()).out.trim()).toBe("live: stopped")
    await loop.ended()
  }, LIMIT)

  test("closed while it waits to ask again, a loop takes back the registration whose answer was lost", async () => {
    await using bed = await liveBed()
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "answer lost" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the helper app held the loop", () => bed.helper.active, loop)
    // What the X on the pill does.
    process.kill(bed.helper.loopPid, "SIGTERM")
    await loop.ended()
    expect(bed.helper.active).toBe(false)
    expect(bed.helper.count("start")).toBe(1)
    expect(await Bun.file(`${bed.dir}/run/interceptor-live.pid`).exists()).toBe(false)
  }, LIMIT)

  test("a helper app that does not answer does not keep a closed loop", async () => {
    await using bed = await liveBed()
    bed.helper.fault = (sub, nth) => sub === "start" && nth === 1 ? "answer lost" : sub === "stop" ? { afterMs: 60_000 } : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the helper app held the loop", () => bed.helper.active, loop)
    process.kill(bed.helper.loopPid, "SIGTERM")
    // Longer than the 1.5 s to the next try: a loop that is leaving must not register again.
    await until("the loop left", () => loop.done, undefined, 15_000)
    expect(bed.helper.count("stop")).toBe(1)
    expect(bed.helper.count("start")).toBe(1)
  }, LIMIT)

  test("a refusal, with or without a code, is asked once and leaves no pid file behind", async () => {
    await using bed = await liveBed()
    for (const refusal of [
      { success: false, code: "permission_denied", error: "Microphone access is off for Interceptor." },
      { success: false, error: "nope is not a key combination" },
    ]) {
      const before = bed.helper.count("start")
      bed.helper.fault = sub => sub === "start" ? refusal : undefined
      const loop = await bed.cli("live", "--harness", "codex").ended()
      expect(loop.code).toBe(1)
      expect(loop.err).toContain(refusal.error)
      expect(bed.helper.count("start") - before).toBe(1)
      expect(await Bun.file(`${bed.dir}/run/interceptor-live.pid`).exists()).toBe(false)
    }
  }, LIMIT)

  test("a loop whose daemon was stopped starts another and keeps polling", async () => {
    await using bed = await liveBed()
    bed.helper.fault = (sub, nth) => sub === "next" && nth === 1 ? "daemon gone" : undefined
    const loop = bed.cli("live", "--harness", "codex")
    await until("the first poll", () => bed.helper.count("next") === 1)
    await until("it polled again", () => bed.helper.count("next") > 1, loop)
    await works(bed, loop)
  }, LIMIT)
})
