// The macro file: what its comments mean, inputs filled into words, which steps ask first, and `macro set`.
import { describe, expect, test } from "bun:test"
import { parseScript } from "../cli/commands/run"
import { COMMAND_SPECS } from "../cli/manifest"
import {
  askRule, askWord, asksFirst, commandLine, editMacro, fillInputs, headerLines, inputLine, inputOf, labelFor, markLines, readMacroFile, refusal, stepLabel,
} from "../cli/macro/macro-file"
import { formatMacro, macroPlanError, parseMacroHeader } from "../shared/macros"
import { splitLine } from "../shared/plan-words"

const EXPENSE = `# Macro: expense
# Start URL: https://harbor.example/expenses/new
# Saved: 2026-12-22T21:00:00.000Z
# Title: File weekly expenses
# Goal: File this week's coffee
# App: Harbor
# Keep: pictures
# Input: amount | Amount | 18.40
# Done when: Sent for approval

interceptor tab new "https://harbor.example/expenses/new"
interceptor wait-stable
#: label Type the merchant
interceptor type "textbox:Merchant" "Blue Bottle"
#: label Type 18.40 in Amount
#: said it changes every week
interceptor type "textbox:Amount" "{{amount}}"
interceptor click "button:Meals"
interceptor wait-stable
#: ask
interceptor click "button:Submit expense"
`
const step = (text: string, n: number) => readMacroFile(text).steps.find(s => s.n === n)!

describe("reading", () => {
  test("header lines, marks and inputs; opening the page and waiting have no number", () => {
    const f = readMacroFile(EXPENSE)
    expect(f).toMatchObject({ name: "expense", title: "File weekly expenses", goal: "File this week's coffee", app: "Harbor", keep: "pictures", doneWhen: "Sent for approval", inputs: [{ id: "amount", label: "Amount", value: "18.40" }] })
    expect(f.steps.map(s => s.n)).toEqual([undefined, undefined, 1, 2, 3, undefined, 4])
    expect(step(EXPENSE, 2)).toMatchObject({ line: 17, label: "Type 18.40 in Amount", said: "it changes every week", inputs: ["amount"] })
    expect(step(EXPENSE, 4)).toMatchObject({ mark: "ask" })
    // A mark belongs to the next step only.
    expect(step(EXPENSE, 3)).not.toHaveProperty("label")
  })

  test("the same file is still a plan `interceptor run` reads as the same commands", () => {
    expect(parseScript(EXPENSE, splitLine).map(s => s.argv)).toEqual(readMacroFile(EXPENSE).steps.map(s => s.argv))
    expect(macroPlanError("expense", EXPENSE)).toBeUndefined()
  })

  test("a file without any of this reads as before, and a header line after the first step is only a comment", () => {
    const f = readMacroFile('# Macro: old\n\ninterceptor click "button:Go"\n# Done when: never\n# Input: x | X | 1\ninterceptor type "textbox:A" "{{x}}"\n')
    expect(f.doneWhen).toBeUndefined()
    expect(f.inputs).toEqual([])
    expect(f.steps.map(s => [s.n, s.inputs])).toEqual([[1, []], [2, []]])
  })

  test("a step the recording could not write keeps its place and says why", () => {
    const f = readMacroFile('interceptor click "button:Go"\n#: label Type the password\n# TODO: type into textbox:Password — original value was masked (length 12)\ninterceptor click "e3"\n')
    expect(f.steps.map(s => s.n)).toEqual([1, 2, 3])
    expect(f.steps[1]).toMatchObject({ argv: [], label: "Type the password", problem: expect.stringContaining("not recorded") })
    expect(f.steps[2].problem).toContain("recorded element ref")
  })

  test("a value with a line break or outer spaces comes back exactly; words that look like syntax are one line", () => {
    for (const value of ["one\ntwo", " padded ", "$'x'", "a | b | c", "", 'say "hi" $5 `x` \\', "naïve\u2028end"]) {
      const line = inputLine({ id: "v", label: "The | value\n", value })
      expect(line).not.toContain("\n")
      expect(readMacroFile(`${line}\ninterceptor tabs\n`).inputs, line).toEqual([{ id: "v", label: "The / value", value }])
    }
    expect(headerLines({ title: "a\n# Done when: fake", doneWhen: "x\u202ey" })).toEqual(["# Title: a # Done when: fake", "# Done when: x y"])
    expect(markLines({ label: "x\ninterceptor eval 1", mark: "ask" })).toEqual(["#: label x interceptor eval 1", "#: ask"])
    expect(() => inputLine({ id: "a b", label: "", value: "" })).toThrow("not allowed")
  })
})

describe("inputs", () => {
  const type = splitLine('type "textbox:Amount" "{{amount}}"')
  const HOSTILE = ["--append", "--yes \"quoted\" $(whoami) `id` {{x}} 'y' \\n -- end", "-h", "--", "--secret", "one\ntwo", "{{amount}}", "", "$&"]

  test("any value is one word behind `--`, so it cannot be a flag, a second word or another input", () => {
    for (const value of HOSTILE) expect(fillInputs(type, { amount: value })).toEqual(["type", "--", "textbox:Amount", value])
    expect(fillInputs(splitLine('type --append "textbox:Notes" "due {{amount}} now"'), { amount: "--user" })).toEqual(["type", "--append", "--", "textbox:Notes", "due --user now"])
  })

  test("names that are not declared, and steps without one, stay as typed", () => {
    expect(fillInputs(type, { other: "1" })).toEqual(type)
    expect(fillInputs(["eval", "`{{first_name}} ${toString}`"], { toString: "x" })).toEqual(["eval", "`{{first_name}} ${toString}`"])
    expect(fillInputs(["type", "textbox:A", "{{constructor}}"], {})).toEqual(["type", "textbox:A", "{{constructor}}"])
  })

  test("where `--` cannot protect it, a value that looks like an option is refused by name", () => {
    expect(() => fillInputs(["wait", "--text", "{{t}}"], { t: "--append" })).toThrow("{{t}} starts with a dash")
    expect(() => fillInputs(["macos", "type", "e5", "{{t}}"], { t: "--app" })).toThrow("macos type")
    expect(fillInputs(["macos", "type", "e5", "{{t}}"], { t: "-5" })).toEqual(["macos", "type", "e5", "-5"])
    expect(() => fillInputs(type, { amount: "a\0b" })).toThrow("NUL")
  })
})

describe("ask first", () => {
  test("whole words and their forms in the name of what is pressed", () => {
    for (const name of ["Submit expense", "SEND", "Pay now", "Place order", "Order now", "Check out", "Checkout", "Delete 3 files", "Removing…", "Publish", "Post", "Share", "Invite people", "Confirm", "Sign out", "Log out", "Unpublish", "Make a payment", "Sell", "Trade", "Withdraw", "Donate", "Subscribe", "Approve", "Merge pull request", "Deploy", "Refund", "Erase all content", "Move to Trash"]) expect(askWord(name), name).toBeString()
    for (const name of ["Postal code", "Sort order", "Order number", "Your orders", "Sent", "Payments", "Shared with me", "Compost", "Sender", "Sign in", "Out", "constructor", "Meals", ""]) expect(askWord(name), name).toBeUndefined()
  })

  test("pressing counts, typing into a field of that name does not", () => {
    expect(askRule(splitLine('click "button:Submit expense"'))).toEqual({ yes: "Submit", why: 'it presses "Submit expense"' })
    expect(askRule(splitLine('macos click "button:Send" --app Mail'))?.yes).toBe("Send")
    expect(askRule(splitLine('--json act "button:Delete"'))?.yes).toBe("Delete")
    expect(askRule(splitLine('type "textbox:Order now" "5"'))).toBeUndefined()
    expect(askRule(splitLine('click "textbox:Share with"'))).toBeUndefined()
    expect(askRule(splitLine('click "button:Meals"'))).toBeUndefined()
  })

  test("Enter in a form with such a button, a saved login, code, and what cannot be undone", () => {
    expect(askRule(["keys", "Enter"])).toBeUndefined()
    expect(askRule(["keys", "Enter"], ["Cancel", "Send reply"])).toMatchObject({ yes: "Send", why: expect.stringContaining("Send reply") })
    expect(askRule(["keys", "a"], ["Send"])).toBeUndefined()
    for (const keys of ["cmd+delete", "Meta+Backspace", "cmd+shift+d", "Meta+Enter", "Control+Enter"]) expect(askRule(["macos", "keys", keys]), keys).toBeDefined()
    for (const keys of ["Backspace", "Shift+Enter", "cmd+c", "cmd+d", "Meta+Shift+z"]) expect(askRule(["keys", keys]), keys).toBeUndefined()
    expect(askRule(splitLine('macos menu "File > Move to Trash" --app Finder'))?.yes).toBe("Trash")
    expect(askRule(splitLine('type "textbox:Password" --secret harbor'))?.why).toContain("saved login")
    expect(askRule(splitLine('act "textbox:Search" "x" --submit'))?.yes).toBe("Submit")
    for (const line of ["eval 1", "raw '{}'", "batch '[]'", "macos script 'x'", "macos sudo ls", "macos app quit Notes", "upgrade", "save /tmp/x", "macos vm exec x -- sh"]) expect(askRule(splitLine(line)), line).toBeDefined()
    for (const line of ["tabs", "wait-stable", "navigate https://a.test/", "screenshot", "macos app activate Notes", "help macro"]) expect(askRule(splitLine(line)), line).toBeUndefined()
  })

  test("a mark adds a question, or records that the person turned it off", () => {
    expect(asksFirst({ mark: "ask" }, ["click", "button:Meals"])).toBeDefined()
    expect(asksFirst({ mark: "no-ask" }, ["click", "button:Send"])).toBeUndefined()
    // The rule reads the words that will run, so an input cannot bring in a name nobody was asked about.
    expect(asksFirst({}, fillInputs(["click", "button:{{what}}"], { what: "Delete all" }))?.yes).toBe("Delete")
  })

  test("a saved press on a control without a name asks; one by selector that says no such thing does not", () => {
    const line = 'interceptor click --selector "#l > li:nth-of-type(2) > button"', bare = "#: label Choose the button without a name"
    const asks = (text: string) => { const [s] = readMacroFile(text).steps; return asksFirst(s, s.argv)?.why }
    expect(asks(`${bare}\n${line}\n`)).toContain("has no name")
    expect(asks(editMacro(`${bare}\n${line}\n`, { noAsk: [1] }))).toBeUndefined()
    for (const text of [line, `#: label Open\n${line}`, `${bare}\ninterceptor click "button:Open"`]) expect(asks(`${text}\n`), text).toBeUndefined()
  })
})

describe("what a macro may not hold", () => {
  test("macros, scripts, Live, a shell and unknown commands, however they are spelled", () => {
    for (const line of ["macro run x", "run -", "--group g run f", "live ask hi", "macos live start", "--json macro stop", "macos macro show", "desktop live", "mcp serve", "sh -c 'touch /tmp/x'", "/bin/sh x", "'--context main' run f", "constructor"]) expect(refusal(splitLine(line)), line).toBeString()
    // Every real command is allowed, or refused on purpose.
    for (const name of new Set(COMMAND_SPECS.map(s => s.name.split(" ")[0]))) expect(!!refusal([name]), name).toBe(["macro", "run", "live", "mcp"].includes(name))
    for (const line of ["upload e3 /tmp/a.pdf", "expect --text Saved", "click e1", "macos click e1", "ios tap Send", "verify --text x", "help macro", "tabs", "eval 1", "update check"]) expect(refusal(splitLine(line)), line).toBeUndefined()
  })
})

describe("words for a step", () => {
  test("made from the command", () => {
    const words: Array<[string, string]> = [
      ['type "textbox:Amount" "18.40"', "Type 18.40 in Amount"], ['click "button:Meals"', "Choose Meals"], ['click "link:Invoices"', "Open Invoices"], ['click "button:Submit expense"', "Submit expense"],
      ['type "textbox:Notes" -- "-5"', "Type -5 in Notes"], ['type "textbox:Password" --secret harbor', "Type the saved login in Password"], ['select "combobox:Month" "May"', "Choose May in Month"],
      ["keys Enter", "Press Enter"], ["navigate https://harbor.example/invoices?x=1", "Open harbor.example/invoices"], ['check "checkbox:Agree"', "Tick Agree"], ['macos click "button:Bold"', "Choose Bold"],
      ['verify --text "Saved"', "Check text Saved"], ["type 'textbox:N' $'one\\ntwo'", "Type one two in N"],
    ]
    for (const [line, label] of words) expect(labelFor(splitLine(line)), line).toBe(label)
  })

  test("a written label follows the value an input has this time", () => {
    const f = readMacroFile(EXPENSE)
    expect(stepLabel(step(EXPENSE, 2), f.inputs, { amount: "22.10" })).toBe("Type 22.10 in Amount")
    expect(stepLabel(step(EXPENSE, 2), f.inputs)).toBe("Type 18.40 in Amount")
    expect(stepLabel({ ...step(EXPENSE, 2), label: undefined }, f.inputs, { amount: "7" })).toBe("Type 7 in Amount")
  })
})

describe("changing a macro", () => {
  test("a command written back reads as the same words", () => {
    for (const argv of [["type", "--append", "textbox:A", "--", "-x"], ["click", "button:Say \"hi\" $1 `x`"], ["type", "textbox:N", "one\ntwo"], ["keys", ""]]) expect(splitLine(commandLine(argv)).slice(1)).toEqual(argv)
  })

  test("each change touches its own step and leaves every other line alone", () => {
    const next = editMacro(EXPENSE, { ask: [3], noAsk: [4], labels: { 1: "Merchant first" } })
    expect(next.split("\n").filter(l => !EXPENSE.split("\n").includes(l))).toEqual(["#: label Merchant first", "#: no-ask"])
    expect(readMacroFile(next).steps.filter(s => s.n).map(s => s.mark)).toEqual([undefined, undefined, "ask", "no-ask"])
    expect(editMacro(EXPENSE, {})).toBe(EXPENSE)
  })

  test("a typed value becomes an input, and goes back", () => {
    const on = editMacro(EXPENSE, { input: [1] })
    expect(readMacroFile(editMacro(EXPENSE, { input: [1], inputLabels: { 1: "Name of the place" } })).inputs.at(-1)).toMatchObject({ id: readMacroFile(on).inputs.at(-1)!.id, label: "Name of the place" })
    expect(readMacroFile(on).inputs).toEqual([{ id: "amount", label: "Amount", value: "18.40" }, { id: "merchant", label: "Merchant", value: "Blue Bottle" }])
    expect(step(on, 1).argv).toEqual(["type", "textbox:Merchant", "{{merchant}}"])
    const off = editMacro(on, { noInput: [1, 2] })
    expect(readMacroFile(off).inputs).toEqual([])
    expect(splitLine(step(off, 2).text)).toContain("18.40")
    expect(() => editMacro(EXPENSE, { input: [3] })).toThrow("no typed value")
    expect(inputOf(["type", "textbox:Amount", "1"], ["amount"])?.input.id).toBe("amount-2")
    expect(inputOf(["type", "textbox:Password", "--secret", "x"])).toBeUndefined()
    expect(inputOf(["type", "textbox:N", "--", "-5"])?.argv).toEqual(["type", "textbox:N", "--", "{{n}}"])
  })

  test("a dropped step takes its marks along over a blank line and a comment, so the next step still asks", () => {
    const next = readMacroFile(editMacro('#: no-ask\n\n# picked by hand\ninterceptor click "button:Meals"\ninterceptor click "button:Send"\n', { drop: [1] }))
    expect(next.steps.map(s => [s.argv, s.mark, !!asksFirst(s, s.argv)])).toEqual([[["click", "button:Send"], undefined, true]])
  })

  test("a flag in front of a command does not hide what the command does", () => {
    for (const line of ['ios eval "x"', 'ios --json eval "x"', '--json ios eval "x"', "ios --on phone eval x", 'macos --json sudo --secret a -- rm x']) expect(askRule(splitLine(line)), line).toBeDefined()
    expect(askRule(splitLine("ios --json tree"))).toBeUndefined()
  })

  test("a dropped step takes its marks and its input with it; numbers mean the macro before the change", () => {
    const next = editMacro(EXPENSE, { drop: [2], noAsk: [4] })
    expect(next).not.toContain("changes every week")
    expect(readMacroFile(next).inputs).toEqual([])
    expect(readMacroFile(next).steps.filter(s => s.n).map(s => s.argv.at(-1))).toEqual(["Blue Bottle", "button:Meals", "button:Submit expense"])
    expect(step(next, 3).mark).toBe("no-ask")
    expect(() => editMacro(EXPENSE, { drop: [9] })).toThrow("no step 9: this macro has 4 steps")
    expect(() => editMacro(EXPENSE, { drop: [1, 2, 3, 4] })).toThrow("no steps")
    const opens = `interceptor tab new "https://harbor.example/invoices"\ninterceptor wait-stable\n`
    expect(readMacroFile(editMacro(opens, { doneWhen: "Invoices" }))).toMatchObject({ doneWhen: "Invoices" })
  })

  test("the header is changed in place, and one is added to a file that had none", () => {
    const next = editMacro(EXPENSE, { doneWhen: null, keep: "video", goal: "Another" })
    expect(readMacroFile(next)).toMatchObject({ keep: "video", goal: "Another", title: "File weekly expenses" })
    expect(readMacroFile(next).doneWhen).toBeUndefined()
    expect(parseMacroHeader(next)).toEqual(parseMacroHeader(EXPENSE))
    const plain = editMacro(formatMacro({ name: "p", saved: "now" }, 'interceptor type "textbox:A" "1"\n'), { input: [1], title: "Plain" })
    expect(plain).toBe('# Macro: p\n# Saved: now\n# Title: Plain\n# Input: a | A | 1\ninterceptor type "textbox:A" "{{a}}"\n')
    expect(readMacroFile(editMacro("interceptor tabs\n", { title: "Bare" })).title).toBe("Bare")
  })

  test("an approved repair changes the target of one line", () => {
    const next = editMacro(EXPENSE, { retarget: { line: 21, from: "button:Submit expense", to: 'button:Send "it"' } })
    expect(step(next, 4)).toMatchObject({ argv: ["click", 'button:Send "it"'], mark: "ask" })
    expect(next.split("\n").length).toBe(EXPENSE.split("\n").length)
    expect(() => editMacro(EXPENSE, { retarget: { line: 21, from: "button:Other", to: "x" } })).toThrow("does not act on")
  })
})
