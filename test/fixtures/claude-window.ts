// A played Claude app, answering what `interceptor live` asks the helper app about it. The window is covered unless `front` is
// set, and then lags the way the real one was measured to: what can be read stays as it was until the message box is pressed,
// and shows the state of that moment, not what came after it.
import type { Node } from "../../cli/live/claude-app"

type Said = { by: "me" | "claude"; text: string; remark?: string; thought?: string }
/** A question by the end of its name, or one for a resource by its address. */
type Question = string | { uri: string; server?: string }
/** `asking`: the questions that wait. `card`: the one on the screen. Once pressed it can stay there, dead, with the next one behind it. */
export type PlayedChat = { title?: string; said: Said[]; draft: string; file?: string; writing?: number; asking?: Question[]; card?: { ref: string; question: Question; dead?: boolean } }
type Action = { type: string; [field: string]: unknown }
const failure = (code: string | undefined, message: string) => Object.assign(new Error(message), code ? { code } : {})

export class ClaudeWindow {
  /** The first process of the Mac: it has been running for long. */
  pid = 1
  window = 7
  running = true
  allowed = true
  front = false
  signedOut = false
  codeTab = false
  /** What stands behind the names of the two tabs, for example while a chat waits for the person. */
  tabState = ""
  /** Its window was closed: there is none until a new chat was asked for. */
  windowClosed = false
  chats: PlayedChat[] = [{ title: "Holiday plans", said: [{ by: "me", text: "Where to?" }, { by: "claude", text: "Portugal." }], draft: "" }]
  open = 0
  /** What was pressed and written, in order. The presses that only refresh the window are counted beside it. */
  did: string[] = []
  refreshed = 0
  /** For how long since it was first read Claude is in its basic mode: all of the window is there, headings have no level, and Send does nothing. */
  basicFor = 0
  private readAt = 0
  private get basic() { return this.basicFor > 0 && Date.now() - (this.readAt ||= Date.now()) < this.basicFor }
  /** How many presses of Send do nothing all the same. */
  deadSends = 0
  /** A press on the message box is not taken, so a covered window goes on showing what it showed. */
  deaf = false
  /** Whether the menu command for a new chat is taken. */
  menuWorks = true
  /** What another window of the app shows. */
  otherWindow: Node[] = []
  cut = false
  /** How many looks an answer takes, and what it is. */
  looks = 3
  /** Just opened: every element is there without a name, until Claude was read the ordinary way this often. */
  blankFor = 0
  /** How often it was read that way, as lines of text. */
  ordinary = 0
  /** The screen is locked: the window has no id, and what is in it cannot be read. */
  locked = false
  reply: (text: string) => string = text => `You asked: ${text.split("\n").pop()}`
  /** So narrow that messages of ours are folded: all of their words are there, with a line and a button of Claude's below them. */
  narrow = false
  /** What Claude says between two steps, before its answer. */
  remark?: string
  /** Whether a line with the name of the last step stands below that step, as long as the answer is the last message. */
  statusLine = false
  /** For how many looks after the first Send the chat has its name, and not yet its message: that still stands in the box. */
  undrawn = 0
  /** A line about its thinking, before all else. */
  thought?: string
  /** The questions Claude asks before it answers, one after the other. */
  asks: Question[] = []
  /** Whether a covered window brings up the next question by itself. In front it always does. */
  nextCardComes = false
  /** A question that stays dead also after the chat was drawn anew. */
  cardsStayDead = false
  private cards = 0
  /** How often each "Allow once" was pressed. */
  pressedCards: Record<string, number> = {}
  /** The chats to go back to. */
  private before: number[] = []
  stopWorks = true
  /** What Claude had written when it was stopped. */
  half = ""
  /** Something that happens in the app right after an action was done. */
  after?: (what: string) => void
  /** A failure in place of the answer to an action. */
  fails?: (action: Action) => Error | undefined
  private shown?: Node[]

  get chat() { return this.chats[this.open] }
  /** A covered window shows what is there at this moment, and goes on showing it. */
  refresh() { this.shown = this.now() }
  private drawCard(chat = this.chat) { chat.card = chat.asking?.length ? { ref: `allow-${++this.cards}`, question: chat.asking[0], dead: this.cardsStayDead } : undefined }
  /** The person answers the question. */
  answered() { this.chat.asking?.shift(); this.drawCard() }
  newChat(draft = "") { this.chats.push({ said: [], draft }); this.open = this.chats.length - 1; this.windowClosed = false }

  helper = async (action: Action): Promise<any> => {
    const failed = this.fails?.(action)
    if (failed) throw failed
    if (!this.allowed) throw failure("accessibility_unusable", "Accessibility permission required")
    if (action.type === "macos_value") {
      if (action.ref !== `box-${this.pid}-${this.open}`) { this.do("write into another box"); throw failure(undefined, "invalid ref") }
      this.do(`write ${JSON.stringify(action.value)}`)
      this.chat.draft = String(action.value)
      return "value set"
    }
    if (!this.running) throw failure("target_gone", "no target app found")
    if (!action.nodes) { this.ordinary++; if (this.blankFor) this.blankFor--; return 'window "Claude"' }
    if (this.front) this.shown = this.now()
    const press = this.front && action.unlessFront ? undefined : action.press as string | undefined
    const pressed = press ? this.press(press) : false
    if (this.front) this.shown = this.now()
    if (action.menu) return { pid: this.pid, front: this.front, pressed, cut: false, nodes: [
      { d: 2, role: "menuitem", name: "Neues Fenster", key: "N", modifiers: 1, ref: "menu-window" },
      { d: 2, role: "menuitem", name: this.codeTab ? "Neue Sitzung" : "Neuer Chat", ...(!this.signedOut && { key: "N", modifiers: 0, ref: "menu-new" }) },
      { d: 2, role: "menuitem", name: "Seitenleiste", key: "[", modifiers: 2, ref: "menu-sidebar" }, { d: 2, role: "menuitem", name: "Zurück", key: "[", modifiers: 0, ref: "menu-back" }] }
    const chat = this.chat
    if (chat.writing && !chat.asking?.length && --chat.writing === 0) this.finish(chat)
    if (this.locked) return { pid: this.pid, front: false, pressed, cut: true, nodes: [{ d: 0, role: "window", name: "Claude" }] }
    if (this.blankFor) return { pid: this.pid, front: this.front, pressed, cut: false, nodes: [{ d: 0, role: "window", window: this.window }, ...Array.from({ length: 13 }, (_, i) => ({ d: i + 1, role: "group" }))] }
    return { pid: this.pid, front: this.front, pressed, cut: this.cut, nodes: [...this.otherWindow, ...this.windowClosed ? [] : this.shown ??= this.now()] }
  }

  private do(what: string) { this.did.push(what); queueMicrotask(() => this.after?.(what)) }
  finish(chat = this.chat) {
    const asked = chat.said.at(-1)!.text
    chat.writing = undefined
    chat.said.push({ by: "claude", text: this.reply(asked), ...(this.remark && { remark: this.remark }), ...(this.thought && { thought: this.thought }) })
    // A name with the first answer, and by itself another one later.
    chat.title = `A title from Claude, ${chat.said.length}`
  }

  private press(ref: string): boolean {
    const chat = this.chat
    // The box of the chat before is gone, and reaching for it still makes the window show what is there now.
    if (ref.startsWith("box-") && this.deaf) return false
    if (ref.startsWith("box-")) { this.refreshed++; this.shown = this.now(); return ref === `box-${this.pid}-${this.open}` }
    if (!this.front) this.shown ??= this.now()
    this.do(ref.replace(/^allow-.*/, "allow"))
    if (ref === "menu-new" && !this.menuWorks) return false
    if (ref === "menu-new") { if (this.codeTab) this.did.push("a new session in the Code tab"); else { this.before.push(this.open); this.newChat() } }
    else if (ref === "menu-back") {
      if (!this.before.length) return false
      // A chat with nothing in it is not kept.
      if (!chat.said.length && !chat.draft) this.chats.splice(this.open, 1)
      this.open = this.before.pop()!
      this.drawCard()
    }
    else if (ref === "tab-claude") this.codeTab = false
    else if (ref === "send") {
      if (this.basic) return true
      if (this.deadSends > 0) { this.deadSends--; return true }
      chat.said.push({ by: "me", text: chat.draft })
      Object.assign(chat, { draft: "", writing: this.looks, asking: [...this.asks] })
      this.drawCard()
      chat.title ??= "New chat"
    } else if (ref === "stop") {
      if (!this.stopWorks) return true
      // Stopped before its first word, the answer is counted and not listed.
      const text = this.half
      Object.assign(chat, { writing: undefined, asking: undefined, card: undefined })
      chat.said.push({ by: "claude", text })
    } else if (ref.startsWith("allow-")) {
      this.pressedCards[ref] = (this.pressedCards[ref] ?? 0) + 1
      if (ref !== chat.card?.ref) return false
      if (chat.card.dead) return true
      chat.asking!.shift()
      if (chat.asking!.length && !this.front && !this.nextCardComes) chat.card.dead = true
      else this.drawCard()
    }
    return true
  }

  /** The window as it is now, with the shape of Claude 19.9903.1. */
  now(): Node[] {
    const out: Node[] = [{ d: 0, role: "window", name: "Claude", window: this.window }], add = (d: number, role: string, name?: string, more: Partial<Node> = {}) => out.push({ d, role, ...(name !== undefined && { name }), ...(role === "heading" && !this.basic && { value: "1" }), ...more })
    if (this.signedOut) { add(5, "heading", "Claude for Mac"); add(5, "button", "Get started", { ref: "start" }); return out }
    add(15, "heading", "Claude")
    add(16, "group", "Sidebar")
    add(17, "radiobutton", `Claude${this.tabState}`, { value: this.codeTab ? "0" : "1", ref: "tab-claude" }); add(17, "radiobutton", `Code${this.tabState}`, { value: this.codeTab ? "1" : "0", ref: "tab-code" })
    for (const chat of this.chats) if (chat.title) { add(18, "link", chat.title); add(18, "popupbutton", `More options for ${chat.title}`, { ref: `more-${chat.title}` }) }
    if (this.codeTab) { add(16, "group"); add(17, "button", "Delete session", { ref: "delete" }); return out }
    add(16, "group")
    const { title, said, file, writing, card } = this.chat, early = this.undrawn > 0 && said.length === 1, draft = early ? said[0].text : this.chat.draft
    if (title) add(20, "popupbutton", `More options for ${title}`, { ref: "title" })
    add(24, "group", "Chat messages")
    const total = said.length + (writing ? 1 : 0)
    if (early) this.undrawn--
    else said.forEach(({ by, text, remark, thought }, i) => {
      if (!text) return
      add(26, "group", `Message ${i + 1} of ${total}`)
      const lines = text.split("\n").filter(line => line.trim()), begins = remark ?? lines[0] ?? ""
      add(27, "heading", `${by === "me" ? "You said" : "Claude responded"}: ${begins}`); add(28, "statictext", undefined, { value: begins })
      // One level deeper than a paragraph, and an empty section after it.
      if (thought) { add(27, "group"); add(28, "group"); add(29, "group"); add(30, "statictext", undefined, { value: thought }); add(27, "group") }
      if (remark) {
        const step = () => add(28, "button", "Used Interceptor", { ref: `step-${i}` })
        add(27, "group"); step()
        add(27, "group"); add(28, "statictext", undefined, { value: remark })
        add(27, "group"); add(28, "statictext", undefined, { value: "Used Interceptor" }); add(28, "popupbutton", "Which computer", { ref: `where-${i}` }); add(28, "statictext", undefined, { value: "Linked to this Mac" }); step()
        if (this.statusLine && i === said.length - 1) { add(27, "group"); add(28, "statictext", undefined, { value: "Used Interceptor" }) }
      }
      add(27, "group")
      for (const line of lines) {
        add(28, "group")
        // A link is an element of its own in the middle of its paragraph.
        for (const part of line.split(/(https?:\/\/[^\s.]+(?:\.[^\s.]+)*)/).filter(Boolean)) if (part.startsWith("http")) { add(29, "link", part); add(30, "statictext", undefined, { value: part }) } else add(29, "statictext", undefined, { value: part })
      }
      if (by === "me" && this.narrow) {
        add(28, "statictext", undefined, { value: "Message collapsed" }); add(28, "button", "Show more", { ref: `more-${i}` })
        add(27, "toolbar", "Message actions"); add(28, "group"); add(29, "statictext", undefined, { value: "9:05 PM" }); add(28, "button", "Copy", { ref: `copy-${i}` })
        return
      }
      // The bar is there for the last answer. Older ones have the button that a message of the person's has.
      if (by === "me" || i < said.length - 1) add(27, "button", "Show message actions", { ref: `actions-${i}` })
      else { add(27, "toolbar", "Message actions"); add(28, "button", "Copy", { ref: `copy-${i}` }); add(28, "button", "Retry", { ref: `retry-${i}` }) }
    })
    if (writing) { add(26, "group", "Streaming assistant message"); add(27, "statictext", undefined, { value: "Let me" }) }
    if (card) {
      const { question, ref } = card, resource = typeof question === "object" && question, name = resource ? "Claude wants to read a connector resource" : question as string
      add(25, "group", `Permission request: ${name}`); add(26, "button", name, { ref: "fold" }); add(26, "group", "The request's input")
      for (const text of resource ? ["Server", resource.server ?? "remote-devices", "Uri", resource.uri] : ["Surface", "macos", "Verb", "windows"]) add(27, "statictext", undefined, { value: text })
      for (const [name, at] of [["Decline", "decline"], resource ? ["Report unwanted prompt", "report"] : ["Always allow", "always"], ["Allow once", ref]]) add(26, "button", name, { ref: at })
    }
    add(27, "group")
    if (file) { add(28, "group"); add(29, "button", `Remove ${file}`, { ref: "remove" }) }
    add(28, "group"); add(29, "textarea", "Write your prompt to Claude", { value: draft + "\n", ref: `box-${this.pid}-${this.open}` })
    add(28, "group"); add(29, "popupbutton", "Add files, connectors, and more", { ref: "files" }); add(29, "button", "Dictate", { ref: "dictate" })
    if (writing) add(29, "button", "Stop response", { ref: "stop" })
    else if (draft.trim()) add(29, "button", "Send message", { ref: "send" })
    else add(29, "button", "Use voice mode", { ref: "voice" })
    if (!said.length) add(29, "popupbutton", "Project or folder", { ref: "project" })
    add(27, "popupbutton", "Model: Opus", { ref: "model" })
    return out
  }
}
