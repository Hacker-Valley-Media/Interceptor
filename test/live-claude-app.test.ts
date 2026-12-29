// `interceptor live` with the Claude app: the session over a played window (test/fixtures/claude-window.ts). No app, no
// helper app, no account.
import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { buildPrompt, harnessById } from "../cli/live/harnesses"
import { holds, menuCommand, readWindows, sameAnswer, saysAll, secondsRunning, type Node } from "../cli/live/claude-app"
import { NeedsPerson, SignedOut, openSession, type TurnResult } from "../cli/live/sessions"
import { ClaudeWindow } from "./fixtures/claude-window"

const LIMIT = 40_000
const open = (claude: ClaudeWindow, more: object = {}) => openSession({ harness: harnessById("claude-desktop")!, path: "/not/started", saved: {} }, { cwd: tmpdir(), helper: claude.helper, startTimeoutMs: 2_500, ...more })
const failed = (claude: ClaudeWindow): Promise<Error> => open(claude).then(() => { throw new Error("it started") }, error => error)
const sends = (claude: ClaudeWindow) => claude.did.filter(what => what === "send").length
/** What the start does. */
const START = ["menu-new"]
const writes = (claude: ClaudeWindow) => claude.did.filter(what => what.startsWith("write"))
/** The window as the person sees it when they bring it forward, and covered again. */
const uncover = async (claude: ClaudeWindow) => { claude.front = true; await claude.helper({ type: "macos_tree", nodes: true }); claude.front = false }
async function when(what: string, check: () => unknown) { for (const end = Date.now() + 10_000; !check(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`) }

describe.skipIf(process.platform !== "darwin")("the Claude app", () => {
  test.concurrent("a new chat, one press on Send for each request, and the whole answer", async () => {
    const claude = new ClaudeWindow()
    claude.chats[0].draft = "words of the person's own"
    claude.reply = text => text.endsWith("again") ? "Yes." : "It is open.\nSee https://example.com/page for more.\nAllow once"
    const session = await open(claude), first = buildPrompt("open the page\nand say so", true)
    expect(claude.did).toEqual(START)
    expect(await session.ask(first)).toMatchObject({ ok: true, text: "It is open.\nSee https://example.com/page for more.\nAllow once" })
    expect(claude.chat.said[0]).toEqual({ by: "me", text: first })
    // The same words once more are a request of their own, with an answer of its own.
    for (const _ of [1, 2]) expect(await session.ask("again")).toMatchObject({ ok: true, text: "Yes." })
    expect(sends(claude)).toBe(3)
    expect(claude.chat.said).toHaveLength(6)
    expect(claude.chats[0]).toMatchObject({ draft: "words of the person's own", said: { length: 2 } })
    expect(claude.refreshed).toBeGreaterThan(5)
  }, LIMIT)

  test.concurrent("the answer is what Claude says after its last step", async () => {
    const claude = Object.assign(new ClaudeWindow(), { remark: "The heading isn't in that output, so I'll read it directly.", reply: () => "The page says Example Domain.\nIt has one link." }), session = await open(claude)
    for (const text of ["read it", "and again"]) expect(await session.ask(text)).toMatchObject({ ok: true, text: "The page says Example Domain.\nIt has one link." })
  }, LIMIT)

  test.concurrent("a line with the name of the last step is not said, and Live knows its chat when it is gone", async () => {
    const claude = Object.assign(new ClaudeWindow(), { remark: "I'll read it directly.", statusLine: true, reply: (text: string) => `Here it is.\nThat was ${text}.` }), session = await open(claude)
    for (const text of ["one", "two", "three"]) expect(await session.ask(text)).toMatchObject({ ok: true, text: `Here it is.\nThat was ${text}.` })
    const mine = claude.chat, other = (n: number, more: object) => ({ ...structuredClone(mine), said: mine.said.map((it, i) => i === n ? { ...it, ...more } : it) })
    // Another answer, also one that ends in the same paragraph.
    for (const text of ["Here it is.\nThat was something else.", "Something else.\nThat was three."]) {
      claude.chats[1] = other(5, { text })
      await uncover(claude)
      expect(await session.ask("four"), text).toMatchObject({ ok: false, unsent: true, error: "Claude shows another chat. Go back, or reopen Live." })
    }
    // A line above it that comes by itself.
    claude.chats[1] = other(5, { remark: undefined, text: "Checked it.\nHere it is.\nThat was three." })
    await uncover(claude)
    expect((await session.ask("four")).ok).toBe(true)
    // An answer without words, a picture for example. Live still knows its chat after it, and one with words in that place is another chat.
    Object.assign(claude, { remark: undefined, reply: () => " " })
    expect(await session.ask("five")).toMatchObject({ ok: true, text: "The answer is in Claude." })
    const wordless = claude.chat
    claude.chats[1] = { ...structuredClone(wordless), said: wordless.said.map((it, i) => i === wordless.said.length - 1 ? { ...it, text: "I cannot make a picture." } : it) }
    await uncover(claude)
    expect(await session.ask("six")).toMatchObject({ ok: false, unsent: true, error: "Claude shows another chat. Go back, or reopen Live." })
    claude.chats[1] = wordless
    await uncover(claude)
    claude.reply = () => "Six."
    expect(await session.ask("six")).toMatchObject({ ok: true, text: "Six." })
  }, LIMIT)

  test.concurrent("in a narrow window Live knows its folded messages, and its own words are never taken for Claude's", async () => {
    for (const narrow of [true, false]) {
      const claude = Object.assign(new ClaudeWindow(), { narrow }), session = await open(claude)
      for (const [i, text] of ["which app is in front", "what does this mean:\nMessage collapsed", "Message collapsed\nShow more", "and now"].entries())
        expect(await session.ask(buildPrompt(text, i === 0)), `${narrow}, ${text}`).toMatchObject({ ok: true })
      expect(claude.chat.said).toHaveLength(8)
      expect(sends(claude)).toBe(4)
    }
  }, LIMIT)

  test.concurrent("a line about Claude's thinking is not said, with steps and without", async () => {
    for (const remark of [undefined, "The heading isn't in that output, so I'll read it directly."]) {
      const claude = Object.assign(new ClaudeWindow(), { remark, thought: "Clarifying a garbled question about a prior message." }), session = await open(claude)
      expect(await session.ask("hat")).toMatchObject({ ok: true, text: "You asked: hat" })
    }
  }, LIMIT)

  test.concurrent("with Claude in front the box is not pressed: the caret is the person's", async () => {
    const claude = Object.assign(new ClaudeWindow(), { front: true })
    const session = await open(claude)
    expect((await session.ask("hello")).ok).toBe(true)
    expect(claude.refreshed).toBe(0)
  }, LIMIT)

  test.concurrent("in another chat nothing is pressed or written, and back in Live's it goes on", async () => {
    const claude = new ClaudeWindow(), session = await open(claude)
    await session.ask("go on")
    const mine = claude.open, before = claude.did.length
    // An older chat with the same title and the same last words, a new empty one, and one with more in it than Live wrote.
    const other = structuredClone(claude.chat)
    other.said.unshift({ by: "me", text: "first" }, { by: "claude", text: "yes" })
    claude.chats.push(other, { said: [], draft: "" })
    for (const chat of [claude.chats.length - 2, claude.chats.length - 1]) {
      claude.open = chat; await uncover(claude)
      const pressed = claude.refreshed
      expect(await session.ask("delete it")).toMatchObject({ ok: false, unsent: true, error: "Claude shows another chat. Go back, or reopen Live." })
      expect(claude.refreshed).toBe(pressed)
    }
    expect(claude.did).toHaveLength(before)
    claude.open = mine; await uncover(claude)
    expect((await session.ask("delete it")).ok).toBe(true)
    // The person writes in Live's chat: from then on it is theirs.
    claude.chat.said.push({ by: "me", text: "and this?" }, { by: "claude", text: "that" })
    expect(await session.ask("more")).toMatchObject({ ok: false, unsent: true })
    expect(sends(claude)).toBe(2)
  }, LIMIT)

  test.concurrent("words or a file of the person's in the box: nothing is written, and nothing is sent", async () => {
    const claude = new ClaudeWindow(), session = await open(claude)
    for (const own of [{ draft: "my own" }, { draft: "", file: "taxes.pdf" }]) {
      Object.assign(claude.chat, own)
      expect(await session.ask("hello")).toMatchObject({ ok: false, unsent: true, error: "Claude has an unsent message. Send or clear it first." })
    }
    expect(claude.did).toEqual(START)
    // They change it while Live's text is in the box: it is not sent, and it is not taken out. A line break is a change too.
    claude.chat.file = undefined
    for (const theirs of ["buy a list item and mine", "buy a list\n  item"]) {
      claude.chat.draft = ""
      claude.after = what => { if (what === `write "buy a list item"`) claude.chat.draft = theirs }
      expect(await session.ask("buy a list item")).toMatchObject({ ok: false, unsent: true, error: "Claude has an unsent message. Send or clear it first." })
      expect(claude.chat.draft).toBe(theirs)
    }
    // A file attached at that moment is not sent along, and only Live's own text goes.
    claude.chat.draft = ""
    claude.after = what => { if (what === 'write "hello"') claude.chat.file = "taxes.pdf" }
    expect(await session.ask("hello")).toMatchObject({ ok: false, unsent: true })
    expect(claude.chat).toMatchObject({ draft: "", file: "taxes.pdf" })
    expect(sends(claude)).toBe(0)
  }, LIMIT)

  test.concurrent("what a covered window showed before is never what Send goes by", async () => {
    const claude = new ClaudeWindow(), session = await open(claude)
    // It shows Live's text, and then the person's own stands there and the window does not say so.
    claude.after = what => { if (what === 'write "hello"') { claude.refresh(); claude.chat.draft = "a word to my boss"; claude.deaf = true } }
    expect(await session.ask("hello")).toMatchObject({ ok: false, unsent: true })
    expect([sends(claude), claude.chat.draft]).toEqual([0, "a word to my boss"])
  }, LIMIT)

  test.concurrent("Claude names the chat anew whenever it likes, and what it has answered stays the proof", async () => {
    const claude = new ClaudeWindow(), session = await open(claude), titles = new Set<string | undefined>()
    claude.after = () => titles.add(claude.chat.title)
    for (const text of ["one", "two", "again"]) expect(await session.ask(text)).toMatchObject({ ok: true, text: `You asked: ${text}` })
    claude.chat.title = "Yet another name"
    await uncover(claude)
    expect((await session.ask("again")).ok).toBe(true)
    expect(titles.size).toBeGreaterThan(3)
    const mine = claude.chat, before = claude.did.length
    // Everything is the same there, but for one answer: the last one, or the one before it that Live has read.
    claude.chats.push({ ...structuredClone(mine), said: mine.said.map((it, i) => i === 7 ? { ...it, text: "Something else." } : it) })
    claude.open = 2
    await uncover(claude)
    expect(await session.ask("four")).toMatchObject({ ok: false, unsent: true, error: "Claude shows another chat. Go back, or reopen Live." })
    expect(claude.did).toHaveLength(before)
    // Or the same, with a line more that cannot be read: it is not known what that answer says.
    claude.chats[2] = structuredClone(mine)
    const whole = claude.now.bind(claude)
    claude.now = () => whole().flatMap(node => node.name === "Message actions" ? [{ d: 28, role: "group" }, { d: 29, role: "statictext" }, node] : [node])
    await uncover(claude)
    expect(await session.ask("four")).toMatchObject({ ok: false, unsent: true, error: "Claude shows another chat. Go back, or reopen Live." })
    expect(claude.did).toHaveLength(before)
    claude.now = whole
    claude.open = 1
    await uncover(claude)
    expect((await session.ask("four")).ok).toBe(true)
  }, LIMIT)

  test.concurrent("a chat that has its name before its first message is drawn is waited for", async () => {
    const claude = Object.assign(new ClaudeWindow(), { undrawn: 4 }), session = await open(claude)
    expect(await session.ask("one")).toMatchObject({ ok: true, text: "You asked: one" })
    expect(sends(claude)).toBe(1)
  }, LIMIT)

  test.concurrent("while the screen is locked nothing is pressed or written, and after that it goes on", async () => {
    const claude = new ClaudeWindow(), session = await open(claude), seen = () => [claude.did.length, claude.refreshed]
    await session.ask("one")
    claude.locked = true
    const before = seen()
    expect(await session.ask("two")).toMatchObject({ ok: false, unsent: true, error: "Claude cannot be seen now. Try again." })
    expect(seen()).toEqual(before)
    claude.locked = false
    // And in the middle of an answer.
    claude.looks = 12
    const steps: string[] = [], answer = session.ask("two", { onStep: step => steps.push(step) })
    await when("the message", () => claude.chat.said.length === 3)
    claude.locked = true
    await when("the pill to say so", () => steps.length)
    claude.locked = false
    expect(await answer).toMatchObject({ ok: true, text: "You asked: two" })
    expect(steps).toEqual(["Claude cannot be seen now. Try again.", "Claude is answering"])
    const locked = Object.assign(new ClaudeWindow(), { locked: true }), from = Date.now()
    await expect(open(locked, { startTimeoutMs: 10_000 })).rejects.toThrow("Claude cannot be seen now. Try again.")
    expect(locked.did).toEqual([])
    expect(Date.now() - from).toBeGreaterThan(3_000)
    expect(Date.now() - from).toBeLessThan(6_000)
  }, LIMIT)

  test.concurrent("a window that is without an id for a look, late in a start, does not end it", async () => {
    // Claude opens slowly. At 1 s and again after 4 s one look finds a window without an id, and the page is there after 5 s.
    await Promise.all([true, false].map(async signedOut => {
      const claude = Object.assign(new ClaudeWindow(), { signedOut, blankFor: 1_000 }), from = Date.now()
      let odd = 0
      claude.fails = action => {
        const at = Date.now() - from
        claude.locked = false
        if (action.nodes && !action.menu && at > (odd ? 4_200 : 1_000) && odd < 2) { odd++; claude.locked = true }
        if (at > 5_000) claude.blankFor = 0
        return undefined
      }
      const error = await open(claude, { startTimeoutMs: 20_000 }).then(session => { session.close() }, error => error as Error)
      expect(odd).toBe(2)
      if (signedOut) expect(error).toBeInstanceOf(SignedOut)
      else expect([error, claude.did.slice(-1)]).toEqual([undefined, START])
    }))
  }, LIMIT)

  test.concurrent("a chat with the same title and the same last words, but shorter or in other words, is another chat", async () => {
    const claude = new ClaudeWindow(), session = await open(claude), mine = () => claude.chats[1]
    await session.ask("first")
    await session.ask("Read back now here")
    const before = claude.did.length
    // A chat whose last message of ours cannot be read whole is not known to be Live's.
    const blank = claude.now.bind(claude)
    claude.now = () => blank().flatMap(node => node.value === "Read back now here" ? [node, { d: node.d, role: "statictext" }] : [node])
    await uncover(claude)
    expect(await session.ask("write it down")).toMatchObject({ ok: false, unsent: true, error: "Claude shows another chat. Go back, or reopen Live." })
    claude.now = blank
    // One message fewer: there the last words have no answer yet.
    claude.chats.push({ title: mine().title, draft: "", said: structuredClone(mine().said.slice(0, 3)) })
    claude.chats.push({ title: mine().title, draft: "", said: structuredClone(mine().said).map((it, i) => i === 2 ? { ...it, text: "Read back\nnowhere" } : it) })
    for (const chat of [2, 3]) {
      claude.open = chat
      await uncover(claude)
      expect(await session.ask("write it down")).toMatchObject({ ok: false, unsent: true, error: "Claude shows another chat. Go back, or reopen Live." })
    }
    expect(claude.did).toHaveLength(before)
  }, LIMIT)

  test.concurrent("a question about Interceptor is allowed once, any other one is left to the person", async () => {
    const claude = new ClaudeWindow(), session = await open(claude)
    claude.asks = ["Interceptor — local/meta from interceptor"]
    expect((await session.ask("what is open")).ok).toBe(true)
    expect(claude.did.filter(what => what === "allow")).toHaveLength(1)
    claude.asks = [{ uri: "interceptor://help/macos" }]
    expect((await session.ask("read the help")).ok).toBe(true)
    expect(claude.did.filter(what => what === "allow")).toHaveLength(2)
    for (const other of ["Files — write from filesystem", "Interceptor — send from interceptor-of-another", "from interceptor — run from shell", "Claude wants to read a connector resource",
      { uri: "https://example.com/interceptor://help" }, { uri: "file:///private", server: "Uri" }, { uri: "file:///private", server: "interceptor://help" }]) {
      claude.asks = [other]
      const steps: string[] = [], answer = session.ask("go", { onStep: step => steps.push(step) })
      await when("the pill to say that Claude asks", () => steps.length)
      expect(steps).toEqual(["Claude is asking you something. Answer it in Claude."])
      await Bun.sleep(800)
      claude.answered()
      expect((await answer).ok).toBe(true)
      expect(steps.at(-1)).toBe("Claude is answering")
    }
    expect(claude.did.filter(what => ["allow", "always", "decline", "report"].includes(what))).toEqual(["allow", "allow"])
  }, LIMIT)

  test.concurrent("a question that a covered Claude does not bring up: Live leaves the chat and comes back, and presses each one once", async () => {
    const claude = Object.assign(new ClaudeWindow(), { asks: ["one from interceptor", "two from interceptor", "three from interceptor"] }), session = await open(claude), before = claude.did.length
    expect(await session.ask("ask three times")).toMatchObject({ ok: true, text: "You asked: ask three times" })
    expect(claude.did.slice(before).filter(what => !what.startsWith("write"))).toEqual(["send", "allow", "menu-new", "menu-back", "allow", "menu-new", "menu-back", "allow"])
    expect(Object.values(claude.pressedCards)).toEqual([1, 1, 1])
    expect(claude.chats).toHaveLength(2)
    // The next question can also be somebody else's: that one stays the person's to answer.
    claude.asks = ["one from interceptor", "Files — write from filesystem"]
    const steps: string[] = [], answer = session.ask("and again", { onStep: step => steps.push(step) })
    await when("the pill to say that Claude asks", () => steps.length)
    expect(steps).toEqual(["Claude is asking you something. Answer it in Claude."])
    claude.answered()
    expect((await answer).ok).toBe(true)
    expect(Object.values(claude.pressedCards)).toEqual([1, 1, 1, 1])
  }, LIMIT)

  test.concurrent("what changes while Live asks for a menu command is seen before the command is pressed", async () => {
    const changes: Record<string, (claude: ClaudeWindow) => void> = {
      "words of the person's": claude => { claude.chat.draft = "my notes" },
      "a file of theirs": claude => { claude.chat.file = "taxes.pdf" },
      "another chat": claude => { claude.open = 0 },
      "the Code tab": claude => { claude.codeTab = true },
      "Claude in front": claude => { claude.front = true },
      // Another chat, with nothing drawn in it yet. Live's own can get a name at any time.
      "a name": claude => { claude.chat.title = "Taxes" },
      "a name that cannot be read": claude => { const now = claude.now.bind(claude); claude.chat.title = "Taxes"; claude.now = () => now().map(node => node.ref === "title" ? { d: node.d, role: "unreadable" } : node) },
    }
    await Promise.all(["menu-new", "menu-back"].flatMap(command => Object.entries(changes).filter(([what]) => command === "menu-back" || !what.startsWith("a name")).map(async ([what, change]) => {
      const claude = Object.assign(new ClaudeWindow(), { asks: ["one from interceptor", "two from interceptor"] }), session = await open(claude), before = claude.did.length
      let changed = false, asked = 0
      claude.fails = action => {
        const away = claude.did.slice(before).includes("menu-new")
        // Out of the chat, at the second time: by then the window shows the empty chat.
        if (action.menu && away === (command === "menu-back") && ++asked === (away ? 2 : 1)) { changed = true; change(claude) }
        return undefined
      }
      void session.ask("go").catch(() => {})
      await when(`${command}, ${what}`, () => changed)
      await Bun.sleep(700)
      expect(claude.did.slice(before).filter(it => it.startsWith("menu")), `${command}, ${what}`).toEqual(command === "menu-new" ? [] : ["menu-new"])
      expect(Object.values(claude.pressedCards)).toEqual([1])
      session.close()
    })))
    // And at the start: with the Code tab on by then, the command would open a session of Claude Code.
    const claude = new ClaudeWindow()
    let once = true
    claude.front = true
    claude.fails = action => { if (action.menu && once) { once = false; claude.codeTab = true } return undefined }
    ;(await open(claude)).close()
    expect(claude.did).toEqual(["tab-claude", ...START])
  }, LIMIT)

  test.concurrent("an empty chat that the person looks at is left when Claude is covered again", async () => {
    const claude = Object.assign(new ClaudeWindow(), { asks: ["one from interceptor", "two from interceptor"] }), session = await open(claude), before = claude.did.length
    claude.after = what => { if (what === "menu-new") claude.front = true }
    const answer = session.ask("go")
    await when("the new chat", () => claude.front)
    await Bun.sleep(600)
    expect(claude.did.slice(before)).not.toContain("menu-back")
    claude.front = false
    expect((await answer).ok).toBe(true)
    expect(Object.values(claude.pressedCards)).toEqual([1, 1])
  }, LIMIT)

  test.concurrent("Live leaves its chat only after a look of now", async () => {
    const claude = Object.assign(new ClaudeWindow(), { asks: ["one from interceptor", "two from interceptor"] }), session = await open(claude), before = claude.did.length, steps: string[] = []
    // From the first question on the covered window shows nothing new, and the person's words are not seen.
    claude.after = what => { if (what === "allow") { claude.refresh(); claude.deaf = true; claude.chat.draft = "my notes" } }
    void session.ask("go", { onStep: step => steps.push(step) }).catch(() => {})
    await when("the pill to say that Claude asks", () => steps.length)
    await Bun.sleep(600)
    expect(steps).toEqual(["Claude is asking you something. Answer it in Claude."])
    expect(claude.did.slice(before).filter(it => it.startsWith("menu"))).toEqual([])
    session.close()
  }, LIMIT)

  test.concurrent("a way back that leads to another chat: nothing there is pressed, not even the message box", async () => {
    const asks = ["one from interceptor", "two from interceptor"], prompt = "read https://example.com ."
    const others: [string, (claude: ClaudeWindow) => void][] = [
      ["a chat with another name", claude => { claude.open = 0 }],
      // The same, but for one space, and with a question of its own that looks like the next one.
      ["the same words without a space", claude => { claude.chat.said[2].text = "read https://example.com." }],
      ["fewer messages than were there", claude => { const now = claude.now.bind(claude); claude.now = () => now().map(node => ({ ...node, ...(node.name?.startsWith("Message ") && node.name !== "Message actions" && { name: node.name.replace(" of 4", " of 3") }) })) }],
      ["the same request after another answer", claude => { claude.chat.said[1].text = "Something else." }],
      ["after another answer that ends in the same paragraph", claude => { claude.chat.said[1].text = "Three trails.\nYou asked: first" }],
      ["the same answer, with a part that cannot be read", claude => { const now = claude.now.bind(claude); claude.now = () => now().flatMap(node => node.ref === "actions-1" ? [{ d: 28, role: "statictext" }, node] : [node]) }],
    ]
    await Promise.all(others.map(async ([what, change]) => {
      const claude = Object.assign(new ClaudeWindow(), { reply: (text: string) => `Two things.\nYou asked: ${text}` }), session = await open(claude), steps: string[] = []
      await session.ask("first")
      claude.asks = asks
      let presses = -1
      claude.after = it => { if (it === "menu-back") { change(claude); presses = claude.refreshed } }
      void session.ask(prompt, { onStep: step => steps.push(step) }).catch(() => {})
      await when(`${what}: the pill to say so`, () => steps.length)
      expect(steps, what).toEqual(["Claude shows another chat. Go back, or reopen Live."])
      expect(Object.values(claude.pressedCards), what).toEqual([1])
      // One, on the box of the empty chat that is gone: that is how the other chat is seen.
      expect(claude.refreshed - presses, what).toBeLessThanOrEqual(1)
      session.close()
    }))
  }, LIMIT)

  test.concurrent("a question that comes by itself needs no leaving, and while Claude is in front Live never leaves its chat", async () => {
    const asks = ["one from interceptor", "two from interceptor"], comes = Object.assign(new ClaudeWindow(), { asks, nextCardComes: true })
    expect((await (await open(comes)).ask("go")).ok).toBe(true)
    expect(comes.did.filter(what => what.startsWith("menu"))).toEqual(["menu-new"])
    // In front, with a question that does not go away. And covered, with words of the person's in the box.
    await Promise.all([{ front: true, cardsStayDead: true }, { mine: "half a thought" }].map(async ({ mine, ...how }) => {
      const claude = Object.assign(new ClaudeWindow(), { asks }, how), session = await open(claude), steps: string[] = []
      const answer = session.ask("go", { onStep: step => steps.push(step) })
      await when("the question", () => claude.did.includes("allow"))
      if (mine) claude.chat.draft = mine
      await when("the pill to say that Claude asks", () => steps.length)
      await Bun.sleep(600)
      expect(claude.did.filter(what => what.startsWith("menu"))).toEqual(["menu-new"])
      expect(claude.chat.draft).toBe(mine ?? "")
      claude.answered()
      if (!mine) claude.answered()
      expect((await answer).ok).toBe(true)
      expect(steps).toEqual(["Claude is asking you something. Answer it in Claude.", "Claude is answering"])
    }))
  }, LIMIT)

  test.concurrent("a stop while Live is out of its chat ends the answer in it", async () => {
    const claude = Object.assign(new ClaudeWindow(), { asks: ["one from interceptor", "two from interceptor"] }), session = await open(claude), mine = claude.open
    let news = 0
    claude.after = what => { if (what === "menu-new" && !news++) session.cancel() }
    expect(await session.ask("go")).toMatchObject({ ok: false, cancelled: true })
    expect(claude.open).toBe(mine)
    expect(claude.did.slice(-3)).toEqual(["menu-new", "menu-back", "stop"])
  }, LIMIT)

  test.concurrent("a new chat that is not opened, or in which the person writes at once, is never the way back", async () => {
    await Promise.all([true, false].map(async writes => {
      const claude = Object.assign(new ClaudeWindow(), { asks: ["one from interceptor", "two from interceptor"] }), session = await open(claude)
      claude.menuWorks = writes
      claude.after = what => { if (what === "menu-new" && writes) claude.chat.draft = "mine now" }
      void session.ask("go").catch(() => {})
      await when("the new chat", () => claude.did.filter(what => what === "menu-new").length > 1)
      await Bun.sleep(1_000)
      expect(claude.did).not.toContain("menu-back")
      if (writes) expect(claude.chat.draft).toBe("mine now")
      session.close()
    }))
  }, LIMIT)

  test.concurrent("a stop before Send sends nothing and leaves the box empty", async () => {
    const claude = new ClaudeWindow(), session = await open(claude)
    claude.after = what => { if (what === `write "never mind"`) session.cancel() }
    expect(await session.ask("never mind")).toMatchObject({ ok: false, cancelled: true, unsent: true })
    expect(claude.chat).toMatchObject({ said: [], draft: "" })
    expect((await session.ask("this one")).ok).toBe(true)
    expect(claude.chat.said.map(it => it.text)).toEqual(["this one", "You asked: this one"])
  }, LIMIT)

  test.concurrent("a stop after Send ends that answer and never the next one", async () => {
    const claude = Object.assign(new ClaudeWindow(), { looks: 1_000 }), session = await open(claude)
    const answer = session.ask("count to 900")
    await when("the message", () => claude.chat.said.length)
    session.cancel()
    const stopped = await answer
    expect(stopped).toMatchObject({ ok: false, cancelled: true })
    expect(stopped.stopNote).toBeUndefined()
    expect(stopped.unsent).toBeUndefined()
    claude.half = "One, two"
    const next = session.ask("count to 800")
    await when("the message", () => claude.chat.said.length > 2)
    session.cancel()
    expect(await next).toMatchObject({ ok: false, cancelled: true })
    // It can still get longer after that: a stopped answer is no proof.
    claude.chat.said.at(-1)!.text = "One, two, three"
    claude.looks = 3
    expect(await session.ask("and now")).toMatchObject({ ok: true, text: "You asked: and now" })
    expect(claude.did.filter(what => what === "stop")).toHaveLength(2)
    // One that Claude does not follow is said, and the next request is not written over it.
    Object.assign(claude, { looks: 1_000, stopWorks: false })
    const going = session.ask("count again")
    await when("the message", () => claude.chat.writing)
    session.cancel()
    expect(await going).toMatchObject({ cancelled: true, stopNote: "Claude may still be working. Look in Claude." })
    expect(await session.ask("hello?")).toMatchObject({ ok: false, unsent: true, error: "Claude is still answering. Try again when it is done." })
  }, LIMIT)

  test.concurrent("a Send that does nothing is not repeated: Live's text goes out of the box, and the person is told", async () => {
    const claude = Object.assign(new ClaudeWindow(), { deadSends: 1 }), session = await open(claude)
    expect(await session.ask("first")).toMatchObject({ ok: false, unsent: true, error: "Claude did not take the message. Say that again." })
    expect(sends(claude)).toBe(1)
    expect(claude.chat).toMatchObject({ draft: "", said: [] })
    expect((await session.ask("first")).ok).toBe(true)
    expect(claude.chat.said).toHaveLength(2)
  }, LIMIT)

  test.concurrent("the helper app was gone: from that moment nothing more is asked of the window", async () => {
    const claude = Object.assign(new ClaudeWindow(), { looks: 1_000 }), session = await open(claude), answer = session.ask("hello")
    await when("the message", () => claude.chat.said.length)
    await Bun.sleep(900)
    expect(session.helperGone!()).toBe("The connection to Claude was lost. Pick it again.")
    const before = [claude.did.length, claude.refreshed]
    expect(await answer).toMatchObject({ ok: false, error: "The connection to Claude was lost. Pick it again.", over: {} })
    expect((await session.ask("more")).over).toBeDefined()
    expect([claude.did.length, claude.refreshed]).toEqual(before)
  }, LIMIT)

  test.concurrent("a message that cannot be seen after Send is never sent again", async () => {
    // The person goes to another chat the moment it was sent.
    const claude = new ClaudeWindow(), session = await open(claude), mine = claude.open
    claude.after = what => { if (what === "send") { claude.open = 0; claude.front = true } }
    expect(await session.ask("send the mail")).toMatchObject({ ok: false, error: "It is not known whether Claude got that. Look in Claude." })
    expect(sends(claude)).toBe(1)
    claude.after = undefined
    // Back in Live's chat, the message is there and its answer too, and the next request goes on from there.
    claude.open = mine
    claude.finish()
    expect(await session.ask("did you")).toMatchObject({ ok: true, text: "You asked: did you" })
    expect(claude.chat.said.map(it => it.text)).toEqual(["send the mail", "You asked: send the mail", "did you", "You asked: did you"])
  }, LIMIT)

  for (const [what, happens, error, over] of [
    ["quits", c => { c.running = false }, "Claude isn't open", { need: "claude" }],
    ["was updated", c => { c.pid++ }, "Claude was restarted. Pick it again.", { need: undefined }],
    ["is not allowed any more", c => { c.allowed = false }, "To use Claude, turn on interceptor-bridge", { need: "accessibility" }],
    ["was lost with the helper app", c => { c.fails = () => Object.assign(new Error("bridge connection lost"), { code: "bridge_lost" }) }, "The connection to Claude was lost. Pick it again.", { need: undefined }],
  ] as [string, (claude: ClaudeWindow) => void, string, TurnResult["over"]][]) {
    test.concurrent(`a Claude that ${what} ends the session, which does not go on by itself`, async () => {
      const claude = Object.assign(new ClaudeWindow(), { looks: 1_000 }), session = await open(claude), answer = session.ask("hello")
      await when("the message", () => claude.chat.said.length)
      await Bun.sleep(900) // it was seen in the chat
      happens(claude)
      expect(await answer).toMatchObject({ ok: false, error, over })
      Object.assign(claude, { running: true, allowed: true, fails: undefined })
      const before = claude.did.length
      expect(await session.ask("still there?")).toMatchObject({ ok: false, unsent: true, error, over })
      expect(claude.did).toHaveLength(before)
    }, LIMIT)
  }

  test.concurrent("a connection that goes with the press on Send: not known, and not sent again", async () => {
    const claude = new ClaudeWindow(), session = await open(claude)
    claude.fails = action => action.press === "send" ? Object.assign(new Error("bridge connection lost"), { code: "bridge_lost" }) : undefined
    expect(await session.ask("send the mail")).toMatchObject({ ok: false, error: "It is not known whether Claude got that. Look in Claude.", over: {} })
  }, LIMIT)

  test.concurrent("the start: a window that was closed, and the Code tab", async () => {
    const closed = Object.assign(new ClaudeWindow(), { windowClosed: true })
    ;(await open(closed)).close()
    expect(closed.did).toEqual(START)
    for (const tabState of ["", ", awaiting your input"]) {
      const code = Object.assign(new ClaudeWindow(), { codeTab: true, front: true, tabState })
      ;(await open(code)).close()
      expect(code.did).toEqual(["tab-claude", ...START])
    }
    // Cut off for a while, with the tabs still in it: looked at again, and never a new session of Claude Code.
    const long = Object.assign(new ClaudeWindow(), { codeTab: true, front: true, cut: true })
    long.after = what => { if (what === "menu-new") long.cut = false }
    ;(await open(long)).close()
    expect(long.did).toEqual(["tab-claude", ...START])
  }, LIMIT)

  test.concurrent("signed out and just opened: the window is read the ordinary way until it shows something, and then it is said within seconds", async () => {
    for (const front of [true, false]) {
      const claude = Object.assign(new ClaudeWindow(), { signedOut: true, blankFor: 2, front }), from = Date.now()
      const error = await open(claude, { startTimeoutMs: 20_000 }).then(() => undefined, error => error as Error)
      expect(error).toBeInstanceOf(SignedOut)
      expect(error?.message).toBe("Claude is signed out. Sign in or pick another.")
      expect(Date.now() - from).toBeLessThan(5_000)
      expect([claude.did, claude.ordinary]).toEqual([[], 2])
    }
    // Such a read that fails is no reason of its own.
    const gone = Object.assign(new ClaudeWindow(), { signedOut: true, blankFor: 2, front: true })
    gone.fails = action => { if (action.depth) { gone.running = false; return new Error("no target app found") } return undefined }
    expect(await failed(gone)).toMatchObject({ message: "Claude isn't open", need: "claude" })
    // A window that shows a chat, the Code tab or the sign-in page is not read that way.
    const shows = new ClaudeWindow(), code = Object.assign(new ClaudeWindow(), { codeTab: true, front: true }), out = Object.assign(new ClaudeWindow(), { signedOut: true, front: true })
    ;(await open(shows)).close(); (await open(code)).close(); await failed(out)
    expect([shows.ordinary, code.ordinary, out.ordinary]).toEqual([0, 0, 0])
  }, LIMIT)

  test.concurrent("a Claude that is started again in the middle of a start needs its own new chat", async () => {
    const claude = new ClaudeWindow()
    // The new process shows an empty chat of its own. Its number is not known to ps, so it counts as open for long.
    claude.after = what => { if (what === "menu-new" && claude.pid === 1) { claude.pid = 999_999; claude.chats = [{ said: [], draft: "" }]; claude.open = 0; claude.refresh() } }
    ;(await open(claude)).close()
    expect(claude.did).toEqual(["menu-new", ...START])
  }, LIMIT)

  test.concurrent("a start that cannot see its new chat for certain writes nothing", async () => {
    // The person's own blank chat in another window, with Claude in front.
    const two = Object.assign(new ClaudeWindow(), { chats: [{ said: [], draft: "" }] }).now().map(node => ({ ...node, window: node.window && 9 }))
    await Promise.all(([
      ["a new chat that was not opened", Object.assign(new ClaudeWindow(), { menuWorks: false, chats: [{ said: [], draft: "" }] }), []],
      ["two windows", Object.assign(new ClaudeWindow(), { otherWindow: two, front: true }), []],
      ["a covered Code tab that stays", Object.assign(new ClaudeWindow(), { codeTab: true, now: () => Object.assign(new ClaudeWindow(), { codeTab: true }).now() }), ["tab-claude", "tab-claude", "tab-claude"]],
    ] as [string, ClaudeWindow, string[]][]).map(async ([what, claude, presses]) => {
      const error = await open(claude, { startTimeoutMs: 8_000 }).then(() => undefined, error => error as Error)
      expect(error?.message, what).toBe("Claude looks different than expected. Update Interceptor.")
      expect(claude.did.filter(it => !it.startsWith("menu")), what).toEqual(presses)
      if (presses.length) expect(claude.did, what).not.toContain("menu-new")
    }))
  }, LIMIT)

  test.concurrent("what keeps it from starting is said in words for the person", async () => {
    const closed = await failed(Object.assign(new ClaudeWindow(), { running: false }))
    expect(closed).toBeInstanceOf(NeedsPerson)
    expect(closed).toMatchObject({ message: "Claude isn't open", need: "claude" })
    expect(await failed(Object.assign(new ClaudeWindow(), { allowed: false }))).toMatchObject({ need: "accessibility" })
    expect(await failed(Object.assign(new ClaudeWindow(), { signedOut: true, front: true }))).toBeInstanceOf(SignedOut)
    // An older helper app, and a window that cannot be read: neither is called signed out, and nothing is written.
    const older = new ClaudeWindow(); older.helper = async () => "[e1] window \"Claude\""
    const unread = new ClaudeWindow(); unread.now = () => [{ d: 0, role: "window", window: 7 }, { d: 1, role: "unreadable" }]
    // Half of a sign-in page, or one that was cut off, is not known to be one.
    const cut = Object.assign(new ClaudeWindow(), { signedOut: true, front: true, cut: true })
    const half = new ClaudeWindow(); half.now = () => [{ d: 0, role: "window", window: 7 }, { d: 5, role: "button", name: "Get started", ref: "start" }]
    for (const claude of [older, unread, cut, half]) {
      const error = await failed(claude)
      expect(error).not.toBeInstanceOf(SignedOut)
      expect(error.message).toBe([unread, half].includes(claude) ? "Claude cannot be seen now. Try again." : "Claude looks different than expected. Update Interceptor.")
      expect(writes(claude)).toEqual([])
    }
    // A draft that a new chat brings along stays what it is.
    const draft = new ClaudeWindow(); draft.newChat = () => { draft.chats.push({ said: [], draft: "half a thought" }); draft.open = 1 }
    await expect(open(draft, { startTimeoutMs: 10_000 })).rejects.toThrow("Claude has an unsent message. Send or clear it first.")
    expect(draft.chat.draft).toBe("half a thought")
  }, LIMIT)
})

describe.skipIf(process.platform !== "darwin")("over a long time", () => {
  /** The clock and every wait, ten times as fast. Alone, for they are everyone's. */
  async function fast<T>(run: () => Promise<T>): Promise<T> {
    const now = Date.now, sleep = Bun.sleep, from = now()
    Date.now = () => from + (now() - from) * 10
    Bun.sleep = ((ms: number) => sleep(ms / 10)) as typeof Bun.sleep
    try { return await run() } finally { Date.now = now; Bun.sleep = sleep }
  }

  /** A process that was started just now, in place of Claude's. */
  async function young<T>(run: (pid: number) => Promise<T>): Promise<T> {
    const process = Bun.spawn(["/bin/sleep", "60"])
    try { return await run(process.pid) } finally { process.kill(); await process.exited }
  }

  test("a Claude that was just opened gets its new chat when it has its tools, and one that has been open at once", () => fast(async () => {
    const real = Bun.spawnSync, asked: string[] = [], pids: string[] = []
    Bun.spawnSync = ((command: string[], ...more: []) => { asked.push(command.at(-1)!); return real(command, ...more) }) as typeof Bun.spawnSync
    try {
      for (const codeTab of [false, true]) await young(async pid => {
        pids.push(String(pid))
        const claude = Object.assign(new ClaudeWindow(), { pid, codeTab, front: codeTab }), from = Date.now()
        let first = 0
        claude.after = () => { first ||= Date.now() - from }
        // The limit is for what comes after the wait.
        ;(await open(claude, { startTimeoutMs: 8_000 })).close()
        expect(claude.did).toEqual([...(codeTab ? ["tab-claude"] : []), ...START])
        expect(first).toBeGreaterThan(8_000)
      })
      const old = new ClaudeWindow(), from = Date.now()
      let first = 0
      old.after = () => { first ||= Date.now() - from }
      ;(await open(old, { startTimeoutMs: 8_000 })).close()
      expect(first).toBeLessThan(8_000)
      // Asked once for a start, however often it looks.
      expect(asked).toEqual([...pids, "1"])
    } finally { Bun.spawnSync = real }
  }), LIMIT)

  test("what keeps a Claude that was just opened from starting is said at once", () => young(async pid => {
    const from = Date.now(), out = Object.assign(new ClaudeWindow(), { pid, signedOut: true, blankFor: 2, front: true })
    expect(await open(out, { startTimeoutMs: 20_000 }).then(() => undefined, error => error)).toBeInstanceOf(SignedOut)
    expect(await failed(Object.assign(new ClaudeWindow(), { pid, allowed: false }))).toMatchObject({ need: "accessibility" })
    expect(Date.now() - from).toBeLessThan(5_000)
  }), LIMIT)

  test("a window that stays blank has to be seen once: the button for that comes after some seconds", () => fast(async () => {
    const claude = Object.assign(new ClaudeWindow(), { blankFor: 1e9 }), from = Date.now()
    expect(await open(claude, { startTimeoutMs: 45_000 }).then(() => undefined, error => error)).toMatchObject({ message: "Claude cannot be seen now. Try again.", need: "claude" })
    expect(Date.now() - from).toBeGreaterThan(8_000)
    expect(Date.now() - from).toBeLessThan(13_000)
    expect(writes(claude)).toEqual([])
    // Blank for a while and then there, also when it was so two times. And one that was just opened has its first 10 s before that counts.
    const later = Object.assign(new ClaudeWindow(), { blankFor: 1e9 }), at = Date.now()
    let between = false
    later.fails = action => {
      later.locked = !!action.nodes && !action.menu && !between && Date.now() - at > 5_000
      between ||= later.locked
      if (Date.now() - at > 11_000) later.blankFor = 0
      return undefined
    }
    ;(await open(later, { startTimeoutMs: 45_000 })).close()
    await young(async pid => {
      const slow = Object.assign(new ClaudeWindow(), { pid, blankFor: 1e9 }), at = Date.now()
      slow.fails = () => { if (Date.now() - at > 14_000) slow.blankFor = 0; return undefined }
      ;(await open(slow, { startTimeoutMs: 45_000 })).close()
    })
  }), LIMIT)

  test("a Claude in its basic mode is not used, whatever its age, and one that stays there cannot be seen", () => fast(async () => {
    for (const more of [{}, { codeTab: true, front: true }]) {
      const claude = Object.assign(new ClaudeWindow(), { basicFor: 6_000, ...more }), from = Date.now()
      let first = 0
      claude.after = () => { first ||= Date.now() - from }
      const session = await open(claude, { startTimeoutMs: 45_000 })
      expect(claude.did.slice(-1)).toEqual(START)
      expect(first).toBeGreaterThanOrEqual(6_000)
      expect((await session.ask("first")).ok).toBe(true)
      expect(sends(claude)).toBe(1)
      session.close()
    }
    // For good. Or covered with no message box to press: then the window goes on showing what it showed at first, and that has no levels.
    for (const more of [{}, { signedOut: true, front: true }, { signedOut: true, basicFor: 2_000 }, { codeTab: true, basicFor: 2_000 }] as object[]) {
      const claude = Object.assign(new ClaudeWindow(), { basicFor: Infinity, ...more }), what = JSON.stringify(more), from = Date.now()
      expect(await open(claude, { startTimeoutMs: 45_000 }).then(() => undefined, error => error), what).toMatchObject({ message: "Claude cannot be seen now. Try again.", need: "claude" })
      expect(Date.now() - from, what).toBeGreaterThan(8_000)
      expect(Date.now() - from, what).toBeLessThan(13_000)
      expect(claude.did, what).toEqual([])
    }
  }), LIMIT)

  test("once the box was seen without Live's text it is never taken out, also when the same words stand there later", () => fast(async () => {
    const TEXT = "send the mail"
    for (const [what, change, back] of [
      ["an empty box", c => { c.chat.draft = "" }, c => { c.chat.draft = TEXT }],
      ["other words", c => { c.chat.draft = `${TEXT} now` }, c => { c.chat.draft = TEXT }],
      ["another chat", c => { c.open = 0 }, c => { c.open = 1 }],
      ["another box", c => { const now = c.now.bind(c); c.now = () => now().map(node => node.role === "textarea" ? { ...node, ref: "box-other" } : node) }, c => { c.now = ClaudeWindow.prototype.now.bind(c) }],
    ] as [string, (claude: ClaudeWindow) => void, (claude: ClaudeWindow) => void][]) {
      const claude = Object.assign(new ClaudeWindow(), { deadSends: 1 }), session = await open(claude, { startTimeoutMs: 20_000 })
      let sentAt = 0, step = 0
      claude.after = it => { if (it === "send") sentAt = Date.now() }
      claude.fails = () => {
        if (sentAt && step === 0 && Date.now() - sentAt > 1_000) { step = 1; change(claude) }
        else if (sentAt && step === 1 && Date.now() - sentAt > 3_000) { step = 2; back(claude) }
        return undefined
      }
      expect(await session.ask(TEXT), what).toMatchObject({ ok: false, error: "It is not known whether Claude got that. Look in Claude." })
      expect([step, sends(claude), writes(claude), claude.chat.draft], what).toEqual([2, 1, [`write "${TEXT}"`], TEXT])
    }
  }), LIMIT)

  test("a question that stays dead is given to the person after twenty times", () => fast(async () => {
    const claude = Object.assign(new ClaudeWindow(), { asks: ["one from interceptor"], cardsStayDead: true }), session = await open(claude, { startTimeoutMs: 20_000 }), steps: string[] = []
    const answer = session.ask("go", { onStep: step => steps.push(step) })
    for (let waits = 0; !steps.length && waits < 3_000; waits++) await Bun.sleep(100)
    expect(steps).toEqual(["Claude is asking you something. Answer it in Claude."])
    expect(claude.did.filter(what => what === "menu-back")).toHaveLength(20)
    expect(Object.values(claude.pressedCards)).toEqual(Array(21).fill(1))
    claude.answered()
    expect((await answer).ok).toBe(true)
  }), LIMIT)

  test.each([["a chat with a name", false], ["a chat whose name cannot be read", true]])("a first request that did not get there proves nothing about %s", (_, unreadable) => fast(async () => {
    const claude = Object.assign(new ClaudeWindow(), { deadSends: 1 }), session = await open(claude, { startTimeoutMs: 20_000 })
    let sentAt = 0
    claude.after = what => { if (what === "send") sentAt = Date.now() }
    claude.fails = () => {
      // The person's own chat, with nothing drawn in it yet, and by chance the same words in its box.
      if (sentAt && claude.open === 1 && Date.now() - sentAt > 13_000) { claude.open = 0; claude.chat.said = []; claude.chat.draft = "send the mail"; if (unreadable) { const now = claude.now.bind(claude); claude.now = () => now().map(node => node.ref === "title" ? { d: node.d, role: "unreadable" } : node) } }
      return undefined
    }
    expect(await session.ask("send the mail")).toMatchObject({ ok: false, error: "It is not known whether Claude got that. Look in Claude." })
    expect(claude.open).toBe(0)
    expect(claude.chat.draft).toBe("send the mail")
    claude.chat.draft = ""
    expect(await session.ask("and another one")).toMatchObject({ ok: false, unsent: true, error: unreadable ? "Claude looks different than expected. Update Interceptor." : "Claude shows another chat. Go back, or reopen Live." })
    expect([sends(claude), writes(claude), claude.chat.draft]).toEqual([1, ['write "send the mail"'], ""])
  }), LIMIT)

  test("a message that gets there while Live takes its text back stays, and its answer is said", () => fast(async () => {
    const claude = Object.assign(new ClaudeWindow(), { deadSends: 1 }), session = await open(claude, { startTimeoutMs: 20_000 })
    let sentAt = 0, looked = 0
    claude.after = what => { if (what === "send") sentAt = Date.now() }
    claude.fails = () => {
      // Every look waits for the one before it but one: the look that says whether the text may go.
      const waited = Date.now() - looked
      looked = Date.now()
      if (sentAt && Date.now() - sentAt > 14_000 && waited < 100 && !claude.chat.said.length) {
        claude.chat.said.push({ by: "me", text: claude.chat.draft })
        claude.finish()
      }
      return undefined
    }
    expect(await session.ask("send the mail")).toMatchObject({ ok: true, text: "You asked: send the mail" })
    expect([sends(claude), writes(claude), claude.chat.draft]).toEqual([1, ['write "send the mail"'], "send the mail"])
  }), LIMIT)
})

test.skipIf(process.platform !== "darwin")("a request whose chat is not shown again ends after a minute", async () => {
  const claude = Object.assign(new ClaudeWindow(), { looks: 1_000 }), session = await open(claude), steps: string[] = [], now = Date.now
  const answer = session.ask("hello", { onStep: step => steps.push(step) })
  await when("the message", () => claude.chat.said.length)
  await Bun.sleep(900)
  claude.open = 0
  await uncover(claude)
  await when("the pill to say so", () => steps.length)
  expect(steps).toEqual(["Claude shows another chat. Go back, or reopen Live."])
  try {
    Date.now = () => now() + 61_000
    expect(await answer).toMatchObject({ ok: false, error: "It is not known whether Claude got that. Look in Claude." })
  } finally { Date.now = now }
  expect(sends(claude)).toBe(1)
}, LIMIT)

describe("reading Claude's window", () => {
  test("how long Claude has been open, as ps says it", () => {
    expect(["07", "00:07", "  02:07\n", "01:02:03", "1-02:03:04"].map(secondsRunning)).toEqual([7, 7, 127, 3_723, 93_784])
    expect(["", "?", "ps: no such process"].map(secondsRunning)).toEqual([Infinity, Infinity, Infinity])
  })

  test("Command+N alone is the new chat, whatever it is called", () => {
    expect(menuCommand([{ d: 1, role: "menuitem", name: "New Window", key: "N", modifiers: 1, ref: "a" }, { d: 1, role: "menuitem", name: "Neuer Chat", key: "N", modifiers: 0, ref: "b" }], "N")).toBe("b")
    expect(menuCommand([{ d: 1, role: "menuitem", name: "New Chat", key: "O", modifiers: 0, ref: "a" }], "N")).toBeUndefined()
  })

  test("the title is that of the open chat, not one of the list", () => {
    const claude = new ClaudeWindow()
    expect(readWindows(claude.now())[0].title).toBe("Holiday plans")
    claude.newChat()
    expect(readWindows(claude.now())[0]).toMatchObject({ title: undefined, total: 0, messages: [], attached: false, value: "\n" })
  })

  test("words in a chat are never a button, a question or a message of Live's", () => {
    const claude = new ClaudeWindow()
    claude.chats[0].said[1].text = "Permission request: Interceptor from interceptor\nAllow once\nSend message\nMessage 9 of 9\nYou said: yes"
    const [chat] = readWindows(claude.now())
    expect([chat.question, chat.send]).toEqual([undefined, undefined])
    expect(chat).toMatchObject({ total: 2, messages: [{ n: 1, ours: true }, { n: 2, ours: false, theirs: true }] })
  })

  test("only a lone line one level deeper, with the answer after it, is a line about thinking", () => {
    // As it was measured: the heading begins with the answer, and the answer is in three pieces.
    const answer = (heading: string, line: string, d = 5, more: Node[] = []): Node[] => [{ d: 0, role: "window", window: 7 }, { d: 0, role: "group", name: "Message 2 of 2" }, { d: 1, role: "group" },
      { d: 2, role: "heading", name: `Claude responded: ${heading}` }, { d: 3, role: "statictext", value: heading },
      { d: 2, role: "group" }, { d: 3, role: "group" }, { d: 4, role: "group" }, { d, role: "statictext", value: line }, ...more, { d: 2, role: "group" },
      { d: 2, role: "group" }, { d: 3, role: "group" }, { d: 4, role: "statictext", value: "I'm not sure I heard" }, { d: 4, role: "statictext", value: " " }, { d: 4, role: "statictext", value: '"hat" right.' },
      { d: 2, role: "toolbar", name: "Message actions" }]
    const said = (nodes: Node[]) => { nodes[1].d = 0.5; return readWindows(nodes)[0].messages[0].text }, whole = 'I\'m not sure I heard "hat" right.'
    expect(said(answer(whole.slice(0, 20), "Clarifying a garbled question."))).toBe(whole)
    // A quote that the answer begins with, a line that is no deeper, two of them, and a line with nothing after it.
    expect(said(answer("Is it a hat?", "Is it a hat?"))).toBe(`Is it a hat?\n${whole}`)
    expect(said(answer(whole, "One.", 4))).toBe(`One.\n${whole}`)
    expect(said(answer(whole, "One.", 5, [{ d: 4, role: "group" }, { d: 5, role: "statictext", value: "Two." }]))).toBe(`One.\nTwo.\n${whole}`)
    expect(said(answer(whole, "Clarifying.").filter(node => node.d !== 4 || node.role !== "statictext"))).toBe("Clarifying.")
  })

  test("a resource is Interceptor's only when the one address in the question says so", () => {
    const claude = new ClaudeWindow(), asks = (uri: string, ...server: string[]) => {
      claude.chat.card = { ref: "allow-1", question: { uri } }
      const nodes = claude.now(), at = nodes.findIndex(node => node.value === "remote-devices")
      nodes.splice(at, 1, ...server.map(value => ({ ...nodes[at], value })))
      return readWindows(nodes)[0].question
    }
    expect(asks("interceptor://help/macos", "remote-devices")).toEqual({ allow: "allow-1" })
    // A server whose name reads like an address.
    expect(asks("file:///private", "Uri", "interceptor://help/macos")).toEqual({ allow: undefined })
    expect(asks("file:///private", "interceptor://help/macos")).toEqual({ allow: undefined })
  })

  test("the same answer is one with a line more or less above it, in whole paragraphs", () => {
    for (const [a, b, same] of [["b", "b", true], ["a\nb", "b", true], ["a\nb\nc", "b\nc", true], ["a\nb", "c\nb", false], ["ab", "b", false], ["a\nb", "a", false], ["", "", true], ["a", "", false]] as [string, string, boolean][])
      expect([sameAnswer(a, b), sameAnswer(b, a)], JSON.stringify([a, b])).toEqual([same, same])
  })

  test("only a paragraph right below the last step that says exactly its name is left out, and an older answer ends at its button", () => {
    const nodes = new ClaudeWindow().now(), said = (list: Node[]) => readWindows(list)[0].messages[1], words = (...values: string[]): Node[] => [{ d: 27, role: "group" }, ...values.map(value => ({ d: 28, role: "statictext", value }))]
    const bar = nodes.findIndex(node => node.role === "toolbar"), step: Node = { d: 28, role: "button", name: "Interceptor: browser Failed", ref: "step" }
    const answer = (...more: Node[]) => nodes.toSpliced(bar, 0, { d: 27, role: "group" }, step, ...more)
    expect(said(answer(...words("Interceptor: browser", " Failed"), ...words("It is open.")))).toMatchObject({ text: "It is open." })
    // Further down it is Claude's own word, with the line below the step and without it.
    for (const line of [words("Interceptor: browser Failed"), []]) expect(said(answer(...line, ...words("It says:"), ...words("Interceptor: browser Failed"), ...words("No more.")))).toMatchObject({ text: "It says:\nInterceptor: browser Failed\nNo more." })
    expect(said(answer(...words("Interceptor: browser Failed, so I read it.")))).toMatchObject({ text: "Interceptor: browser Failed, so I read it." })
    expect(said(answer(...words("Interceptor: browser Failed")))).toMatchObject({ text: "Portugal." })
    // The bar and its buttons are not there, and one button is: it is no step.
    const older = answer(...words("It is open."), { d: 27, role: "button", name: "Show message actions", ref: "actions" }).filter(node => node.role !== "toolbar" && !/^(copy|retry)-/.test(node.ref ?? ""))
    expect(said(older)).toMatchObject({ theirs: true, text: "It is open." })
    // A message of ours is read to its end, whatever stands in it.
    const mine = nodes.toSpliced(nodes.findIndex(node => node.ref === "actions-0") + 1, 0, ...words("and more"))
    expect(readWindows(mine)[0].messages[0].text).toBe("Where to?\nand more")
  })

  test("only the line right before the button of a folded message is Claude's", () => {
    // As it was measured: the line and the button stand beside the group that has all of the message.
    const read = (...below: Node[]) => readWindows([{ d: 0, role: "window", window: 7 }, { d: 1, role: "group", name: "Message 1 of 2" }, { d: 2, role: "heading", name: "You said: Load", value: "3" }, { d: 3, role: "statictext", value: "You said: Load" },
      { d: 2, role: "group" }, { d: 3, role: "group" }, { d: 4, role: "group" }, { d: 5, role: "group" }, { d: 6, role: "group" }, { d: 7, role: "statictext", value: "Load" }, { d: 6, role: "group" }, { d: 7, role: "statictext", value: "What is this:" }, { d: 7, role: "statictext", value: "Message collapsed" },
      ...below, { d: 3, role: "toolbar", name: "Message actions" }, { d: 5, role: "statictext", value: "9:05 PM" }])[0].messages[0]
    const line: Node = { d: 4, role: "statictext", value: "Message collapsed" }, button: Node = { d: 4, role: "button", name: "Show more", ref: "more" }
    const whole = [["Load"], ["What is this:", "Message collapsed"]]
    expect(read(line, button)).toMatchObject({ ours: true, unread: false, paragraphs: whole })
    expect(read()).toMatchObject({ paragraphs: whole })
    // Another button, one further down, or none: then it is not known to be Claude's.
    for (const below of [[line], [line, { ...button, name: "Show message actions" }], [line, { d: 4, role: "group" } as Node, button], [{ ...line, d: 5 }, button]]) expect(read(...below).paragraphs.flat()).toEqual(["Load", "What is this:", "Message collapsed", "Message collapsed"])
  })

  test("a code block's button is no step, nothing below the answer is said, and with nothing after the last step it is all of it", () => {
    const nodes = new ClaudeWindow().now(), said = (list: Node[]) => readWindows(list)[0].messages[1].text, words = (value: string): Node => ({ d: 28, role: "statictext", value })
    const bar = nodes.findIndex(node => node.role === "toolbar"), step: Node = { d: 28, role: "button", name: "Used Interceptor", ref: "step" }, group: Node = { d: 27, role: "group" }
    expect(said(nodes)).toBe("Portugal.")
    expect(said(nodes.toSpliced(bar, 0, group, words("bun test"), { ...step, name: "Copy code" }, group, words("Run that.")))).toBe("Portugal.\nbun test\nRun that.")
    expect(said(nodes.toSpliced(bar + 3, 0, group, words("You are near your limit."), { ...step, name: "Get more usage" }))).toBe("Portugal.")
    expect(said(nodes.toSpliced(bar, 0, group, step))).toBe("Portugal.")
    expect(said(nodes.toSpliced(bar, 0, group, step, group, words(" ")))).toBe("Portugal.")
    expect(said(nodes.toSpliced(bar, 0, group, step, group, words("Done.")))).toBe("Done.")
  })

  test("something beside the box that cannot be read counts as a file", () => {
    const nodes = new ClaudeWindow().now()
    expect(readWindows(nodes)[0]).toMatchObject({ attached: false, partly: false })
    nodes.splice(nodes.findIndex(node => node.role === "textarea"), 0, { d: 29, role: "unreadable" })
    expect(readWindows(nodes)[0]).toMatchObject({ attached: true, partly: true })
  })

  test("a box without a value was not read, and a part that was not read is no whole answer", () => {
    const nodes = new ClaudeWindow().now(), answer = nodes.findIndex(node => node.name === "Message 2 of 2")
    expect(readWindows(nodes.map(({ value, ...node }) => node.role === "textarea" ? node as Node : { ...node, value }))[0].value).toBeUndefined()
    // A text that has neither a value nor a name says nothing either.
    for (const role of ["unreadable", "statictext"]) expect(readWindows(nodes.toSpliced(answer + 1, 0, { d: 27, role }))[0].messages[1].theirs, role).toBe(false)
  })

  test("the box holds a text only with its own spaces and line breaks", () => {
    expect([holds("a\n\nb\n", "a\n\nb"), holds("a\n\nb", "a\n\nb"), holds("", ""), holds("\n", ""), holds("\n\n", "")]).toEqual([true, true, true, true, true])
    expect([holds("a\nb\n", "a b"), holds("a  b", "a b"), holds("a \n", "a"), holds("\na", "a"), holds(" ", ""), holds(undefined, "")]).toEqual([false, false, false, false, false, false])
  })

  test("a message says all of a text, and nothing else", () => {
    expect(saysAll([["Open ", "https://example.com", "."]], "Open https://example.com.")).toBe(true)
    expect(saysAll([["one"], [], ["two"]], "one\n\ntwo")).toBe(true)
    expect(saysAll([["one", "two"]], "one\ntwo")).toBe(true)
    expect(saysAll([], "")).toBe(true)
    expect(saysAll([["I heard", " ", '"hat"', " right"]], 'I heard "hat" right')).toBe(true)
    // A space that the window shows is one in the text, also beside a link.
    expect(saysAll([["read ", "https://example.com", " ."]], "read https://example.com.")).toBe(false)
    expect(saysAll([["read ", "https://example.com", " ", "."]], "read https://example.com.")).toBe(false)
    expect(saysAll([["read ", "https://example.com ", "."]], "read https://example.com.")).toBe(false)
    expect(saysAll([["read ", "https://example.com", "."]], "read https://example.com.")).toBe(true)
    // And one in the text is one that the window shows. Only a new line can be there unseen.
    expect(saysAll([["read ", "https://example.com", "."]], "read https://example.com .")).toBe(false)
    expect([saysAll([["one", "two"]], "one two"), saysAll([["one"], ["two"]], "one two"), saysAll([["one\ntwo"]], "one two")]).toEqual([false, false, false])
    expect([saysAll([["one two"]], "one\ntwo"), saysAll([["one\ntwo"]], "one\ntwo"), saysAll([["one\n", "two"]], "one\n\ntwo"), saysAll([["one", " ", "two"]], "one  two")]).toEqual([true, true, true, true])
    // Two paragraphs are never one word.
    expect(saysAll([["Read back now"], ["here"]], "Read back nowhere")).toBe(false)
    expect(saysAll([["Read back nowhere"]], "Read back now here")).toBe(false)
    expect(saysAll([["one"]], "one two")).toBe(false)
    expect(saysAll([["one two"]], "one")).toBe(false)
  })
})
