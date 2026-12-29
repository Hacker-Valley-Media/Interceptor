/**
 * cli/live/claude-app.ts — what the Claude app's window shows, read from the records of the helper app.
 *
 * Every text that is looked for in Claude's window stands in this file. When Claude changes its window, this is the place.
 */

export const CLAUDE_APP = "com.anthropic.claudefordesktop"

const BOX = "Write your prompt to Claude"
const SEND = "Send message"
const STOP = "Stop response"
const ADD_FILES = /^Add files\b/
/** What stands beside the message box when nothing is attached to it. */
const BESIDE_THE_BOX = [ADD_FILES, /^(Dictate|Use voice mode|Project or folder)$/, new RegExp(`^(${SEND}|${STOP})$`)]
const MESSAGE = /^Message (\d+) of (\d+)$/
/** Of a message, these headings hold the first line only. */
const OURS = /^You said:/, THEIRS = /^Claude responded:/
/** Below an answer stands a bar, or in its place one button that shows it. A button above that is a step of Claude's, but for the one of a code block. */
const BELOW = { toolbar: "Message actions", button: "Show message actions" } as Record<string, string>, COPY = /^Copy/
/** In a narrow window a long message of ours is folded. All of its words are still there, and below them stands this. */
const FOLDED = { text: "Message collapsed", button: "Show more" }
const TITLE = /^More options for ([^]+)$/
const SIDEBAR = "Sidebar"
const QUESTION = /^Permission request:/, FROM_INTERCEPTOR = /^Permission request:[^]* from interceptor$/
/** This question names no server. What is to be read stands in it, after the word "Uri". */
const TO_READ = { question: "Permission request: Claude wants to read a connector resource", what: "Uri", ours: "interceptor://" }
const ALLOW_ONCE = "Allow once"
/** The two tabs. A state can follow the name: "Claude, awaiting your input". Everything else is looked for by its whole name. */
const CHAT_TAB = /^Claude\b/, CODE_TAB = /^Code\b/
const SIGNED_OUT = { heading: "Claude for Mac", button: "Get started" }

/** One element. `d` is how deep it is; what is in an element follows it, deeper. */
export type Node = { d: number; role: string; name?: string; value?: string; ref?: string; key?: string; modifiers?: number; window?: number }
/** `paragraphs`: the pieces of text in each. `theirs` only when all of it could be read. `text`: of Claude's, what it said after its last step. */
export type Message = { n: number; ours: boolean; theirs: boolean; /** A part of it could not be read. */ unread: boolean; paragraphs: string[][]; text: string }
export type Chat = {
  window?: number
  /** The message box and what is in it. No value: it could not be read, which is not the same as empty. */
  box?: string
  value?: string
  attached: boolean
  send?: string
  stop?: string
  messages: Message[]
  /** How many messages the chat has, also with those the window does not list. */
  total: number
  /** Claude changes it by itself, more than once. It only says that this is no new chat. */
  title?: string
  /** A question of Claude's to the person. `allow` is there only when it is about Interceptor. */
  question?: { allow?: string }
  signedOut: boolean
  /** Claude shows all of its window. Before that everything stands there already, and a press on Send does nothing. */
  awake: boolean
  /** A part of the window could not be read. */
  partly: boolean
  /** The tab to press first when the Code tab is on. */
  chatTab?: string
}

/** The menu command with Command and this key alone: N is a new chat, [ goes back to the one before. Its name is in the person's language. */
export const menuCommand = (menu: Node[], key: string): string | undefined => menu.find(item => item.key?.toUpperCase() === key && item.modifiers === 0)?.ref

export function readWindows(nodes: Node[]): Chat[] {
  const starts = nodes.flatMap((node, i) => node.d === 0 ? [i] : [])
  return starts.map((start, i) => readWindow(nodes.slice(start, starts[i + 1])))
}

/** What is in the element at `i`, itself first. */
function within(nodes: Node[], i: number): Node[] {
  let end = i + 1
  while (end < nodes.length && nodes[end].d > nodes[i].d) end++
  return nodes.slice(i, end)
}

function readWindow(all: Node[]): Chat {
  const side = all.findIndex(node => node.role === "group" && node.name === SIDEBAR)
  const aside = side < 0 ? [] : within(all, side)
  const nodes = side < 0 ? all : [...all.slice(0, side), ...all.slice(side + aside.length)]
  const button = (list: Node[], name: string) => list.find(node => node.role === "button" && node.name === name)?.ref

  const at = nodes.findIndex(node => node.role === "textarea" && node.name === BOX)
  // The box's card: the nearest element around it that also has the button for files.
  let card: Node[] = []
  for (let i = at - 1, depth = nodes[at]?.d; i >= 0 && !card.length; i--) {
    if (nodes[i].d >= depth) continue
    depth = nodes[i].d
    const around = within(nodes, i)
    if (around.some(node => node.role === "popupbutton" && ADD_FILES.test(node.name ?? ""))) card = around
  }

  const messages: Message[] = []
  let total = 0
  nodes.forEach((node, i) => {
    const [, n, of] = node.role === "group" && node.name?.match(MESSAGE) || []
    if (!n) return
    total = Math.max(total, Number(of))
    const all = within(nodes, i), head = (what: RegExp) => all.some(part => part.role === "heading" && what.test(part.name ?? ""))
    const inside = head(THEIRS) ? withoutThinking(all) : all.filter((part, i) => !saysFolded(part, all[i + 1]))
    const end = head(THEIRS) ? endOf(inside) : inside.length
    const step = head(THEIRS) ? inside.findLastIndex((part, i) => i < end && part.role === "button" && !COPY.test(part.name ?? "")) : -1
    // For a while a line with the step's own name can stand right below the step, and later it is gone. Further down it is Claude's word.
    const named = (parts: string[]) => step >= 0 && oneLine(parts.join("")) === oneLine(inside[step].name ?? "")
    const below = blocks(inside, step, end), first = below.findIndex(parts => parts.join("").trim()), after = below.filter((parts, i) => i !== first || !named(parts))
    const said = after.flat().join("").trim() ? after : blocks(inside, -1, end).filter(parts => !named(parts))
    const unread = all.some(notRead)
    messages.push({ n: Number(n), ours: head(OURS), theirs: head(THEIRS) && !unread, unread, paragraphs: said, text: said.map(parts => parts.join("").trim()).filter(Boolean).join("\n") })
  })

  const asked = nodes.findIndex(node => node.role === "group" && QUESTION.test(node.name ?? ""))
  const question = asked >= 0 ? within(nodes, asked) : undefined
  const tab = (name: RegExp) => all.find(node => node.role === "radiobutton" && name.test(node.name ?? ""))
  const partly = nodes.some(node => node.role === "unreadable"), shows = (role: string, name: string) => nodes.some(node => node.role === role && node.name === name)
  return {
    window: all[0]?.window, box: nodes[at]?.ref, value: nodes[at]?.value,
    attached: card.some(node => node.ref !== nodes[at]?.ref && (node.role === "image" || node.role === "unreadable" || !!node.ref && !BESIDE_THE_BOX.some(known => known.test(node.name ?? "")))),
    send: button(card, SEND), stop: button(card, STOP), messages, total,
    title: nodes.find(node => node.role === "popupbutton" && TITLE.test(node.name ?? ""))?.name?.match(TITLE)?.[1],
    ...(question ? { question: { allow: aboutInterceptor(question) ? button(question, ALLOW_ONCE) : undefined } }
      : button(nodes, ALLOW_ONCE) ? { question: {} } : {}),
    signedOut: at < 0 && !partly && shows("heading", SIGNED_OUT.heading) && shows("button", SIGNED_OUT.button), partly,
    // Only then a heading has its level.
    awake: all.some(node => node.role === "heading" && !!node.value),
    chatTab: tab(CODE_TAB)?.value === "1" ? tab(CHAT_TAB)?.ref : undefined,
  }
}

/** Claude's own line below a folded message: only with its button right after it. The same words of ours have none. */
const saysFolded = (part: Node, next?: Node) => part.role === "statictext" && (part.value ?? part.name) === FOLDED.text && next?.role === "button" && next.name === FOLDED.button && next.d === part.d

/** Where an answer ends: at what stands below it. */
function endOf(message: Node[]): number {
  const below = message.findIndex(part => part.name !== undefined && BELOW[part.role] === part.name)
  return below < 0 ? message.length : below
}

const notRead = (part: Node) => part.role === "unreadable" || (part.role === "statictext" && part.value === undefined && part.name === undefined)
const words = (part: Node) => part.role === "statictext" ? (part.value ?? part.name ?? "").trim() : ""

function aboutInterceptor(question: Node[]): boolean {
  if (question[0].name !== TO_READ.question) return FROM_INTERCEPTOR.test(question[0].name ?? "")
  const said = question.map(words).filter(Boolean), at = said.indexOf(TO_READ.what)
  // Twice that word, and it is not known which one names what is to be read.
  return at >= 0 && at === said.lastIndexOf(TO_READ.what) && !question.some(notRead) && !!said[at + 1]?.startsWith(TO_READ.ours)
}

/**
 * An answer without the lines about Claude's thinking. Such a line is alone in its section, one level deeper than a paragraph
 * would be, with the answer after it. The heading of the message begins with the answer, never with such a line.
 */
function withoutThinking(message: Node[]): Node[] {
  const at = message.findIndex(part => part.role === "heading" && THEIRS.test(part.name ?? "")), depth = message[at].d
  const begins = oneLine(message[at].name!.replace(THEIRS, ""))
  const end = endOf(message)
  const drop = new Set<Node>()
  for (let i = at + 1; i < end; i++) {
    if (message[i].d !== depth) continue
    const section = within(message, i), text = section.filter(words), line = oneLine(words(text[0] ?? message[i]))
    if (text.length !== 1 || text[0].d !== depth + 3 || section.some(part => part !== text[0] && part.role !== "group")) continue
    if (line.startsWith(begins) || begins.startsWith(line) || !message.slice(i + section.length, end).some(words)) continue
    for (const part of section) drop.add(part)
  }
  return message.filter(part => !drop.has(part))
}

/**
 * The words of a message, one list for each paragraph. A link or a bold word in a paragraph is an element of its own, so a
 * paragraph is the outermost element that has words of its own in it. Left out: the heading made for screen readers, buttons
 * (Claude's steps are buttons) and the bar below an answer. Only what stands after `from` and before `end`.
 */
function blocks(message: Node[], from: number, end: number): string[][] {
  const out: string[][] = []
  const around: { d: number; id: number; words: boolean }[] = []
  const hasWords = message.map(() => false)
  message.forEach((node, i) => {
    if (node.role !== "statictext") return
    for (let up = i - 1; up > 0; up--) if (message[up].d < node.d) { hasWords[up] = true; break }
  })
  let skip = Infinity, last = -1
  message.forEach((node, i) => {
    if (node.d > skip) return
    skip = Infinity
    while (around.length && around[around.length - 1].d >= node.d) around.pop()
    if (["button", "popupbutton", "checkbox", "toolbar"].includes(node.role) || (node.role === "heading" && (OURS.test(node.name ?? "") || THEIRS.test(node.name ?? "")))) { skip = node.d; return }
    if (node.role === "statictext") {
      if (i <= from || i >= end) return
      const block = around.find(element => element.words)?.id ?? i
      if (block !== last) out.push([])
      last = block
      out[out.length - 1].push(node.value ?? node.name ?? "")
    } else around.push({ d: node.d, id: i, words: hasWords[i] })
  })
  return out
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/** The same answer, though a line above it has come or gone since: one of the two ends with the other, in whole paragraphs. One without words is the same only as another one without. */
export const sameAnswer = (a: string, b: string) => a === b || (!!a && !!b && (`\n${a}`.endsWith(`\n${b}`) || `\n${b}`.endsWith(`\n${a}`)))

/** The seconds in what `ps` says about how long a process has been running: "07", "02:07", "1-02:03:04". Not known counts as long. */
export function secondsRunning(etime: string): number {
  const [, days, hours, minutes, seconds] = etime.trim().match(/^(?:(?:(?:(\d+)-)?(\d+):)?(\d+):)?(\d+)$/) ?? []
  return seconds === undefined ? Infinity : ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60 + Number(seconds)
}

/** Whether the message box holds exactly this. The editor gives back every line break, and new lines of its own at the end. */
export const holds = (value: string | undefined, text: string) => value?.replace(/\n+$/, "") === text

/** One character for each run of space: a new line when there is one in it. */
const spaced = (text: string) => text.replace(/\s+/g, run => run.includes("\n") ? "\n" : " ")

/**
 * Whether these paragraphs, in order, are all of the text, and it is all of them. Only a new line can be in the text and in no
 * piece, for between two pieces the window does not show it. A space is in both or in neither, and two paragraphs are never one word.
 */
export function saysAll(paragraphs: string[][], text: string): boolean {
  let rest = spaced(text).trim(), begun = false
  for (const pieces of paragraphs) {
    /** Since the last word: a new paragraph, and a space that a piece shows. */
    let apart = begun, shown = false
    for (const piece of pieces) {
      const said = spaced(piece).trim()
      shown ||= /^\s/.test(piece)
      if (!said) continue
      const gap = /^\s/.test(rest) ? rest[0] : ""
      if (begun && (gap ? gap === " " && !shown : shown || apart)) return false
      rest = rest.trimStart()
      if (!said.split("").every((c, i) => c === rest[i] || (c === " " && rest[i] === "\n"))) return false
      rest = rest.slice(said.length)
      begun = true
      apart = false
      shown = /\s$/.test(piece)
    }
  }
  return !rest
}
