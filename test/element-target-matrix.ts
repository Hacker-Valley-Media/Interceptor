// A child isolates the CLI's process.exit and the fake transport from other tests.
import { mock } from "bun:test"
import { deepStrictEqual, equal } from "node:assert/strict"
import { normalizeArgsSplit } from "../cli/normalize"

const transport = await import("../cli/transport")
const sent: unknown[] = []
const send = async (action: unknown) => {
  sent.push(action)
  return { result: { success: true, data: "test" } }
}
mock.module("../cli/transport", () => ({ ...transport, sendCommand: send, sendCommandWs: send }))
const { parseActionsCommand } = await import("../cli/commands/actions")
const { parseStateCommand } = await import("../cli/commands/state")
const { parseNavigationCommand } = await import("../cli/commands/navigation")
const { parseMetaCommand } = await import("../cli/commands/meta")
const { runAct, runRead } = await import("../cli/commands/compound")

const exited = new Error("exit")
process.exit = ((code: number) => { equal(code, 1); throw exited }) as typeof process.exit
console.log = console.error = () => {}

async function attempt(args: string[]) {
  sent.length = 0
  try {
    const { argv, positionalCount } = normalizeArgsSplit(args)
    switch (argv[0]) {
      case "act": await runAct(argv, undefined, false, false, undefined, positionalCount); return sent
      case "read": await runRead(argv); return sent
      case "scroll": return parseNavigationCommand(argv)
      case "attr": case "style": return await parseMetaCommand(argv)
      case "text": case "html": return parseStateCommand(argv)
      default: return parseActionsCommand(argv, positionalCount)
    }
  } catch (e) {
    if (e !== exited && !(e instanceof Error && /^(scroll takes|unknown flag)/.test(e.message))) throw e
    equal(sent.length, 0, "rejected after delivery " + args.join(" "))
    return null
  }
}

// Frozen wire actions from 2.1.31 (d11276a). Null means the CLI rejected the arguments.
const fixtures: [string[], unknown][] = await Bun.file(import.meta.dir + "/fixtures/element-targets-2.1.31.json").json()
for (const [args, expected] of fixtures) {
  deepStrictEqual(JSON.parse(JSON.stringify(await attempt(args))), expected, JSON.stringify(args))
}
process.stdout.write(String(fixtures.length))
