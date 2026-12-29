/**
 * cli/macro/steps-mac.ts: steps from the Mac's recorder, and one list from two recorders.
 *
 * A control is pressed by its role and name (`AXButton:Save`), which the CLI looks up in the app when the step runs
 * (cli/lib/mac-name.ts). One known only by where it was on the screen is flagged and never replayed: the window can
 * be somewhere else the next time, and the click would land on another thing.
 */
import { readSessionEvents } from "../../shared/monitor-artifacts"
import { askRule, labelFor, markLines } from "./macro-file"
import { keyWords, stepLines, type RecEvent, type RecStep } from "./steps"

const str = (v: unknown): string => typeof v === "string" ? v : ""
/** Clicking in these only puts the cursor there; what is typed is its own step. */
const TEXT = /^AX(?:TextArea|TextField|SearchField|ComboBox)$/
const MENU = /^AX(?:MenuBarItem|MenuItem|Menu|MenuBar)$/
/** Pressed for itself: never a choice in a list. */
const CONTROL = /^AX(?:Button|PopUpButton|MenuButton|RadioButton|CheckBox|TextField|ComboBox)$/
/** The app's own background. */
const NOTHING = /^AX(?:Window|ScrollArea|SplitGroup|Splitter|Application|ScrollBar|WebArea|Unknown)$/
/** A browser says this of a click anywhere in a page while nothing has asked for the page's controls. */
const PAGE = /^AX(?:ScrollArea|WebArea)$/
/** The same browsers as in the helper app, and Firefox, which the page's own recorder never covers. */
const BROWSER = /^(?:com\.google\.chrome|com\.brave\.browser|com\.microsoft\.edgemac|com\.apple\.safari|company\.thebrowser|com\.vivaldi|com\.operasoftware|org\.chromium|org\.mozilla)/i
export const isBrowser = (bundleId: unknown): boolean => BROWSER.test(str(bundleId))
const KEYS: Record<string, string> = { "\r": "Return", "\u0003": "Enter", "\u001b": "Escape", "\t": "Tab", "\u0019": "Tab", "\u007f": "Backspace", "\uf728": "Delete", "\uf700": "Up", "\uf701": "Down", "\uf702": "Left", "\uf703": "Right", "\uf729": "Home", "\uf72b": "End", "\uf72c": "PageUp", "\uf72d": "PageDown" }
const SHORTCUT_MS = 250
/** An app's own report of a new value follows the key within this time. */
const VALUE_MS = 1500

/** The recorder's own look at the control under the pointer, and at its window. */
function boxOf(ev: RecEvent): Pick<RecStep, "at"> {
  const b = ev.box as number[] | undefined
  if (!Array.isArray(b) || b.length !== 8 || !(b[6] > 0) || !(b[7] > 0)) return {}
  return { at: { box: { x: b[0], y: b[1], w: b[2], h: b[3] }, window: { x: b[4], y: b[5], w: b[6], h: b[7] } } }
}

/** "Meta+Shift+s" as the recorder writes it, in modifiers and one key by name. */
function readKey(kc: string): { mods: string[]; key: string; char: string } | undefined {
  const m = /^((?:(?:Meta|Control|Alt|Shift)\+)*)([\s\S]+)$/.exec(kc)
  if (!m || /^key#/.test(m[2])) return undefined
  return { mods: m[1].split("+").filter(Boolean), key: KEYS[m[2]] ?? m[2], char: m[2] in KEYS || /[\uf700-\uf8ff]/.test(m[2]) ? "" : m[2] }
}

const HIDDEN = /^\*\*\*.*\*\*\*$/s

export function macSteps(events: RecEvent[], skip: (ev: RecEvent) => boolean = () => false): RecStep[] {
  const steps: RecStep[] = []
  const list = [...events].sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || (a.s ?? 0) - (b.s ?? 0))
  let app = "", menu = "", shortcutAt = -Infinity, choiceAt = -Infinity, secret = false
  // `field`: where it is typed, as the field's own report says it, or before that the click or focus that led there.
  // `said`: its last report. `due`: what it will report after each key since, if it takes them at its end.
  let typing: { step: RecStep; text: string; field: string; said?: string; due: string[] } | undefined, left: typeof typing, into = ""
  const leave = (): void => { left = typing ?? left; typing = undefined }

  const add = (ev: RecEvent, argv: string[], label: string, more: Partial<RecStep> = {}): RecStep => {
    const step: RecStep = { key: `${str(ev.sid)}:mac:${ev.s ?? ev.t}`, t: ev.t ?? 0, until: ev.t ?? 0, argv, label, where: app || undefined, settle: false, native: true, net: [], notes: [], ...boxOf(ev), ...(argv.length ? { asks: askRule(argv) } : {}), ...more }
    steps.push(step)
    leave()
    return step
  }
  const inApp = (argv: string[]): string[] => app ? [...argv, "--app", app] : argv
  const typed = (ev: RecEvent, text: string): void => {
    const step = typing?.step ?? add(ev, [], "")
    step.argv = inApp(["macos", "type", text])
    step.label = labelFor(["type", text]).replace(/^Type (.*)$/s, "Type $1")
    step.until = ev.t ?? step.until
    const { text: before = "", field = into, said, due = [] } = typing ?? {}, last = due.at(-1) ?? said ?? ""
    typing = { step, text, field, said, due: [...due.slice(-99), text.length > before.length ? last + text.slice(before.length) : [...last].slice(0, -1).join("")] }
  }

  const goInto = (r: string, n: string): void => { into = TEXT.test(r) && n ? `${r}:${n}` : "" }
  const focused = (ev: RecEvent): void => { const r = str(ev.r); goInto(r, str(ev.n).trim()); if (r && !MENU.test(r)) secret = /Secure/.test(r) || /Secure/.test(str(ev.sr)) }

  for (const ev of list) {
    // What the page's own recorder has is no step here. That the field hides its text still counts for the keys that come after.
    if (skip(ev)) { if (ev.event === "focus") focused(ev); else if (HIDDEN.test(str(ev.v))) secret = true; continue }
    const t = ev.t ?? 0, now = str(ev.app)
    let role = str(ev.r), name = str(ev.n).trim()
    if (now && now !== app && ["click", "rclick", "dblclick", "key", "frontmost"].includes(str(ev.event))) {
      app = now
      into = ""
      // Not on a key: it can be the first one into a password field of an app that just came to the front.
      if (ev.event !== "key") secret = false
      add(ev, ["macos", "open", app], `Open ${app}`)
    }
    switch (ev.event) {
      case "click": case "dblclick": case "rclick": {
        if (role === "AXMenuBarItem") { menu = name; break }
        if (role === "AXMenuItem" && ev.event === "click") {
          const path = Array.isArray(ev.mp) ? ev.mp.map(String) : menu && name ? [menu, name] : []
          menu = ""
          choiceAt = t
          if (path.length > 1) add(ev, inApp(["macos", "menu", ...path]), `Choose ${path.join(" > ")}`)
          else add(ev, [], `Choose ${name || "from a menu"}`, { todo: `enter this choice by hand: ${name || "it"} came from a menu that has no name` })
          break
        }
        ;({ role, name } = pressed(ev))
        const page = PAGE.test(role) && isBrowser(ev.bundleId)
        if (MENU.test(role) || (NOTHING.test(role) && !page) || (TEXT.test(role) && ev.event === "click")) { goInto(role, name); leave(); break }
        const flags = ev.event === "dblclick" ? ["--double"] : ev.event === "rclick" ? ["--right"] : []
        if (ev.event === "dblclick" && steps.at(-1)?.argv[2] === `${role}:${name}` && t - steps.at(-1)!.t < 700) steps.pop()
        const words = ev.event === "dblclick" ? "Double-click" : ev.event === "rclick" ? "Right-click" : ""
        if (page) add(ev, [], `${words || "Click"} something without a name in ${app || "the browser"}`, { todo: `enter this click by hand: the page in ${app || "the browser"} was not recorded by itself, so what was clicked there has no name` })
        else if (role && name) add(ev, inApp(["macos", "click", `${role}:${name}`, ...flags]), words ? `${words} ${name}` : labelFor(["click", `${role === "AXLink" ? "link" : "button"}:${name}`]))
        else add(ev, [], `${words || "Click"} something without a name in ${app || "the app"}`, { todo: `enter this click by hand: the ${role.replace(/^AX/, "").toLowerCase() || "control"} in ${app || "the app"} has no name, only a place on the screen` })
        break
      }
      case "menu_select": {
        // A shortcut also reports the menu item it stands for.
        if (t - shortcutAt < SHORTCUT_MS || t - choiceAt < VALUE_MS || !name) break
        const top = menu
        menu = ""
        if (top) add(ev, inApp(["macos", "menu", top, name]), `Choose ${top} > ${name}`)
        else add(ev, [], `Choose ${name}`, { todo: `enter this choice by hand: ${name} came from a menu that has no name` })
        break
      }
      case "focus": focused(ev); break
      case "input": case "change": {
        const value = str(ev.v)
        if (HIDDEN.test(value)) {
          secret = true
          // Keys that came before the field said that it hides them are the hidden value too.
          if (typing && t - typing.step.until < VALUE_MS) { steps.pop(); typing = undefined }
          if (!steps.at(-1)?.masked) add(ev, [], `Type the hidden value${name ? ` in ${name}` : ""}`, { masked: true, todo: `type into ${name || "the password field"} in ${app}: what was typed is hidden and was not recorded` })
          else steps.at(-1)!.until = t
          break
        }
        // A named field says its whole value, which is surer than the keys that made it.
        if (!TEXT.test(role) || !name || value.endsWith("…") && value.length > 256) break
        // Its last report can come after the person has left it, and while the next field is being typed into. That one
        // counts when it says no more than the keys did.
        const field = `${role}:${name}`, soon = (it: typeof typing): boolean => !!it && t - it.step.until <= VALUE_MS
        const late = soon(left) && left!.field === field && left!.due.at(-1) === value
        const isLefts = left?.field === field && (typing?.field !== "" || value === left.said || left.due.includes(value))
        const now = late ? left! : soon(typing) && (typing!.field === field || !typing!.said && !isLefts) ? typing! : undefined
        if (!now) break
        // It can be a letter or two behind the keys. The first one may also hold what was there before them.
        let i = now.due.lastIndexOf(value), head = ""
        if (i < 0 && now.said === undefined) { i = now.due.findLastIndex(d => d !== "" && value.endsWith(d)); if (i >= 0) head = value.slice(0, value.length - now.due[i].length) }
        Object.assign(now, { field, said: value, due: i < 0 ? [] : now.due.slice(i + 1).map(d => head + d) })
        now.step.argv = ["macos", "type", field, value, ...(now.step.where ? ["--app", now.step.where] : [])]
        now.step.label = labelFor(["type", `textbox:${name}`, value])
        break
      }
      case "key": {
        const k = readKey(str(ev.kc))
        if (!k || secret) break
        const held = k.mods.filter(m => m !== "Shift")
        if (!held.length && k.char) { typed(ev, (typing?.text ?? "") + k.char); break }
        // Option makes letters too ("å"), which the recorder does not see. The app's own value says them when it has a name.
        if (held.length === 1 && held[0] === "Alt" && k.char) { typed(ev, (typing?.text ?? "") + k.char); typing!.step.todo ??= undefined; break }
        if (!k.mods.length && k.key === "Backspace" && typing && typing.text) { typed(ev, [...typing.text].slice(0, -1).join("")); if (!typing!.text) { steps.pop(); typing = undefined } break }
        if (held.length) shortcutAt = t
        if (k.key === "Tab") into = ""
        const combo = [...k.mods, k.char ? k.key.toLowerCase() : k.key].join("+")
        add(ev, inApp(["macos", "keys", combo]), `Press ${keyWords(combo, "darwin")}`)
        break
      }
    }
  }
  return steps
}

/** What a press says it was on. An icon or a word inside a button is the button. */
const pressed = (e: RecEvent): { role: string; name: string } => str(e.n).trim() || !e.pn ? { role: str(e.r), name: str(e.n).trim() } : { role: str(e.pr), name: str(e.pn).trim() }

/**
 * Presses of the Mac in the page's browser that the page did not hear, such as one in the tab bar right after one in the
 * page. Each press the page heard stands for one of the Mac's, in order: first for one on the page as a whole, then for
 * the nearest. What is left over counts when it names a control that the page did not, and when all presses around it
 * that stand for one of the page's were on the page as a whole. A name proves nothing, since the bar can have the same
 * one, and a press must never be written twice. One that the helper app saw in the page (`web`) is always the page's.
 */
function besidePage(pageEvents: RecEvent[], macs: Array<{ e: RecEvent; at: number }>, within: number): Set<RecEvent> {
  const heard = pageEvents.filter(e => (e.event === "click" || e.event === "rclick") && e.tr !== false).sort((a, b) => (a.t ?? 0) - (b.t ?? 0))
  const onPage = (i: number): boolean => macs[i].e.web === true || PAGE.test(pressed(macs[i].e).role)
  const worth = (i: number, j: number): number => {
    const off = Math.abs(macs[i].at - (heard[j].t ?? 0))
    return off > within ? -Infinity : 1e6 + (onPage(i) ? 1e4 : 0) - off
  }
  // A table of all pairs, 8 bytes each: cut it at pauses if recordings ever hold tens of thousands of clicks.
  const best = Array.from({ length: macs.length + 1 }, () => new Float64Array(heard.length + 1))
  for (let i = macs.length - 1; i >= 0; i--) for (let j = heard.length - 1; j >= 0; j--) best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], best[i + 1][j + 1] + worth(i, j))
  const standsFor = new Map<number, number>(), left: number[] = []
  for (let i = 0, j = 0; i < macs.length;) {
    if (j < heard.length && best[i][j] === best[i + 1][j + 1] + worth(i, j)) standsFor.set(j++, i++)
    else if (j < heard.length && best[i][j] === best[i][j + 1]) j++
    else left.push(i++)
  }
  // Followed from press to press: a wrong pair further on can have pushed the others along.
  const certain = (at: number, seen: Set<number>): boolean => heard.every((p, j) => {
    const i = standsFor.get(j)
    if (Math.abs((p.t ?? 0) - at) > within || seen.has(j) || i === undefined) return true
    seen.add(j)
    return onPage(i) && certain(macs[i].at, seen)
  })
  return new Set(left.filter(i => {
    const { e, at } = macs[i], { role, name } = pressed(e), near = pageEvents.filter(p => Math.abs((p.t ?? 0) - at) <= within)
    return role && name && !onPage(i) && near.some(p => heard.includes(p)) && !near.some(p => str(p.n).trim() === name || str(p.v).trim() === name) && certain(at, new Set())
  }).map(i => macs[i].e))
}

/**
 * What happened in the page that has its own recorder is taken from that one: the Mac's recorder saw the same click
 * and the same keys, by other names. Everything else is put in order of time.
 */
export function mergeSteps(page: RecStep[], pageEvents: RecEvent[], mac: RecEvent[], browser?: { bundleId: string }): RecStep[] {
  if (!mac.length) return page
  const acts = pageEvents.filter(e => ["click", "dblclick", "rclick", "key", "input", "change"].includes(str(e.event)) && e.tr !== false).map(e => e.t ?? 0)
  const seen = (t: number, within: number): boolean => { let lo = 0, hi = acts.length; while (lo < hi) { const m = (lo + hi) >> 1; if (acts[m] < t - within) lo = m + 1; else hi = m } return lo < acts.length && acts[lo] <= t + within }
  acts.sort((a, b) => a - b)
  // The page hears a click when the button is let go, which can be long after it was pressed.
  const ups = mac.filter(e => e.event === "mouseup").map(e => e.t ?? 0).sort((a, b) => a - b)
  const upOf = (e: RecEvent): number | undefined => ups.find(t => t >= (e.t ?? 0))
  const presses = browser ? mac.filter(e => /click$/.test(str(e.event)) && str(e.bundleId) === browser.bundleId).map(e => ({ e, at: upOf(e) ?? e.t ?? 0 })).sort((a, b) => a.at - b.at) : []
  // Outside the page too: a choice in something that the browser shows for a field, a color for example. The page says what it got from it.
  const fills = ({ e, at }: { e: RecEvent; at: number }): boolean => !CONTROL.test(pressed(e).role) && pageEvents.some(p => p.event === "input" && (p.t ?? 0) >= (e.t ?? 0) && (p.t ?? 0) <= at + 400)
  const beside = besidePage(pageEvents, presses.filter(p => p.e.web !== false), 400)
  for (const p of presses) if (p.e.web === false && !fills(p)) beside.add(p.e)
  const own = (e: RecEvent): boolean => {
    if (!browser || !acts.length || beside.has(e)) return false
    const up = /click$/.test(str(e.event)) ? upOf(e) : undefined
    if (up !== undefined && str(e.bundleId) === browser.bundleId && seen(up, 400)) return true
    if (str(e.bundleId) === browser.bundleId || (!e.bundleId && ["input", "change", "focus"].includes(str(e.event)))) return seen(e.t ?? 0, str(e.event) === "input" ? 1000 : 400)
    return false
  }
  const native = macSteps(mac, own)
  // Going to the browser is not a step when what was done there was done in the page.
  const real = native.filter((s, i) => !(browser && s.argv[1] === "open" && (native[i + 1]?.argv[1] === "open" || !native[i + 1] || page.some(p => p.t >= s.t && p.t <= (native[i + 1]?.t ?? Infinity))) && s.where && native.filter(x => x.where === s.where).every(x => x.argv[1] === "open")))
  return [...page, ...real].sort((a, b) => a.t - b.t)
}

/** A recording made with `macos monitor`, as the lines of a macro. */
export function macPlan(sid: string): string {
  const steps = macSteps(readSessionEvents(sid) as RecEvent[])
  return [`# Replay plan for session ${sid}`, "", ...stepLines(steps, { marks: s => markLines({ label: s.label }) })].join("\n")
}
