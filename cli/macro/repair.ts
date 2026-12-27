/**
 * cli/macro/repair.ts: a step whose target is no longer on the page.
 *
 * The person's agent may name one control that is on the page now, and nothing else. It is a proposal: the person sees
 * the name and both pictures and decides. The agent has no tools while it looks (cli/macro/describe.ts).
 */
import { proposeTarget } from "./describe"
import { nameOf, stepLabel, verbOf, type MacroFile, type MacroStep } from "./macro-file"
import { appControls, pageControls, placeOf, type Scope } from "./pictures"
import { macroSettings } from "./settings"

/** The page said the target is not there, and that nothing was sent. Any other failure may have done something. */
const NOT_THERE = /no control has exactly that role and name; nothing was sent|no element matching [\w-]+:|no control is exactly AX\w+:[^\n]*; nothing was sent/

/** The commands that act on one named control. Another one, such as `eval`, can print these words after it did something. */
const ON_ONE = new Set(["click", "type", "act", "check", "select", "dblclick", "rightclick", "focus", "hover", "drag"])

export const targetGone = (argv: string[], said: string): boolean => ON_ONE.has(verbOf(argv)) && NOT_THERE.test(said)

/** The word of a command that names a control as `role:name`. */
export const targetWord = (argv: string[]): string | undefined => argv.find((w, i) => i > 0 && /^[a-z][\w-]*:(?!\/\/)./i.test(w))

export type Found = { by: string; from: string; to: string; line: string }

export async function lookAgain(step: MacroStep, argv: string[], file: MacroFile, scope: Scope, signal: AbortSignal): Promise<Found | undefined> {
  const from = targetWord(argv)
  // One switch for both: with it off, nothing about a macro goes to an agent.
  if (!from || !macroSettings().describe) return undefined
  const place = placeOf(argv)
  const controls = place && "app" in place ? await appControls(place.app, from.split(":")[0]) : await pageControls(scope)
  if (!controls.length || signal.aborted) return undefined
  const said = await proposeTarget({ goal: file.goal, label: stepLabel(step, file.inputs), command: argv.join(" "), target: from, controls }, { signal })
  if (!said?.target || said.target === from) return undefined
  const [role, now] = [from, said.target].map(t => t.split(":")[0].replace(/^AX/, "").toLowerCase())
  const kind = role === now && /^(?:button|link|tab|checkbox|switch)$/.test(role) ? role : "control"
  return { by: said.by, from, to: said.target, line: `"${nameOf(from)}" is gone. The ${kind} now says "${nameOf(said.target)}"` }
}
