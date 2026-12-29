/** cli/commands/passkey.ts — passkeys from the vault. The daemon does the work; no key material reaches this process. */

type Action = { type: string; [key: string]: unknown }

const USAGE = "interceptor passkey enroll <name> | save <name> [--gate none|touchid|biometry] | use <name> | done"

export function parsePasskeyCommand(filtered: string[]): Action {
  const fail = (message: string): never => { console.error(`error: ${message}\n  ${USAGE}`); process.exit(1) }
  const verb = filtered[1]
  if (!["enroll", "save", "use", "done"].includes(verb)) fail("passkey requires a verb (enroll|save|use|done)")
  const action: Action = { type: "passkey", sub: verb }
  if (verb !== "done") {
    if (!filtered[2] || filtered[2].startsWith("--")) fail(`passkey ${verb} requires a <name>`)
    action.name = filtered[2]
  }
  const gate = filtered.indexOf("--gate")
  if (gate !== -1) {
    if (verb !== "save") fail("--gate is set when the passkey is saved")
    if (!["none", "touchid", "biometry"].includes(filtered[gate + 1])) fail("--gate must be none, touchid or biometry")
    action.gate = filtered[gate + 1]
  }
  return action
}
