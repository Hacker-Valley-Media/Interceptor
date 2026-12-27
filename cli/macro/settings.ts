/**
 * cli/macro/settings.ts: what the person chose last for a recording, and the key that opens the tray.
 * Only `macro use` and `macro key` change it. A recording started by a command does not: the next Record in the tray is the person's.
 * Kept under `macro` in ~/.interceptor/config.json. The helper app reads it there; only the CLI writes it.
 */
import { readUserConfig, userConfigPath, writeUserConfig } from "../../shared/user-config"
import { helper, helperHere } from "./activity"

export type Source = "tab" | "window" | "screen"
export type Extra = "clipboard" | "files" | "notifications" | "console"
export const SOURCES: readonly Source[] = ["tab", "window", "screen"]
export const EXTRAS: readonly Extra[] = ["clipboard", "files", "notifications", "console"]
/** `keep` is never "video" here: that is chosen each time. */
export type MacroSettings = { key?: string; openKey: boolean; source: Source; mic: boolean; network: boolean; also: Extra[]; keep: "steps" | "pictures"; describe: boolean }

export function macroSettings(path = userConfigPath()): MacroSettings {
  const saved = readUserConfig(path).macro as Partial<MacroSettings> | undefined ?? {}
  return {
    ...(typeof saved.key === "string" && saved.key ? { key: saved.key } : {}), openKey: saved.openKey !== false,
    source: SOURCES.includes(saved.source!) ? saved.source! : "tab", mic: saved.mic === true, network: saved.network === true,
    also: Array.isArray(saved.also) ? saved.also.filter(x => EXTRAS.includes(x)) : [], keep: saved.keep === "steps" ? "steps" : "pictures", describe: saved.describe !== false,
  }
}

export function saveMacroSettings(change: Partial<MacroSettings>, path = userConfigPath()): MacroSettings {
  const config = readUserConfig(path)
  writeUserConfig({ ...config, macro: { ...(config.macro as object | undefined), ...change } }, path)
  return macroSettings(path)
}

export function readExtras(text: string): Extra[] {
  return text.split(",").map(s => s.trim()).filter(Boolean).map(s => {
    if (!EXTRAS.includes(s as Extra)) throw new Error(`--also takes ${EXTRAS.join(", ")}, not '${s.slice(0, 40)}'`)
    return s as Extra
  })
}

/** A new key counts only once the helper app holds it: a key that works is not traded for one that does not. */
export async function changeKey(key: string | undefined, enabled: boolean): Promise<void> {
  if (helperHere()) {
    const { sendCommand } = await import("../transport")
    const r = (await sendCommand({ type: "macos_macro", sub: "key", ...(key === undefined ? {} : { key }), enabled }, undefined, undefined, true)).result
    if (!r.success) throw new Error(r.error ?? "the Interceptor app did not take the key")
  } else if (key !== undefined) throw new Error("the macros key needs the full install on a Mac, with the Interceptor app running")
  saveMacroSettings({ ...(key === undefined ? {} : { key }), openKey: enabled })
}

export { helper }
