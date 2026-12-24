/**
 * cli/live/stt.ts — which recognizer turns a held key into text.
 *
 * The default is the Mac's own on-device recognizer, inside the helper app: nothing to
 * install. It is the weaker listener. On 32 saved clips of one person's real requests
 * (far-field, a second voice in the room) it got 19.4% of the words wrong, where Whisper
 * large-v3-turbo with a word list got 2.9% and Whisper base 8.8% on the same clips.
 *
 * So a person who already has whisper.cpp on the Mac can point `live` at it. Nothing is
 * downloaded or bundled: `whisper-cli` must be on PATH and the model is a file they name.
 * The helper app then keeps the audio of each hold as a 16 kHz WAV and this module runs
 * Whisper on it. It costs a process start per request (about 0.6 to 1.1 s measured for the
 * large model), which is the price of not keeping a model loaded.
 */
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { LiveConfig } from "./harnesses"

export type Stt = { engine: "apple" } | { engine: "whisper"; bin: string; model: string }

type Lookup = {
  which?: (bin: string) => string | null
  exists?: (path: string) => boolean
  list?: (dir: string) => string[]
  env?: Record<string, string | undefined>
}

/** Where a model is looked for when none is named: `~/.interceptor/models/*.bin`, first by name. */
export function modelsFolder(): string {
  return join(homedir(), ".interceptor", "models")
}

/**
 * The recognizer to use: the flag, else the saved choice, else the Mac's own.
 * Asking for Whisper without `whisper-cli` or without a model is an error that says what
 * is missing, never a quiet fall back to the other recognizer.
 */
export function resolveStt(flag: string | undefined, modelFlag: string | undefined, live: LiveConfig, lookup: Lookup = {}): Stt {
  const which = lookup.which ?? Bun.which
  const exists = lookup.exists ?? existsSync
  const list = lookup.list ?? ((dir: string) => { try { return readdirSync(dir) } catch { return [] } })
  const env = lookup.env ?? process.env
  const engine = flag ?? live.stt ?? "apple"
  if (engine === "apple") return { engine: "apple" }
  if (engine !== "whisper") throw new Error(`--stt takes apple or whisper, not ${engine}`)
  const bin = which("whisper-cli")
  if (!bin) throw new Error("whisper-cli is not on PATH; install whisper.cpp, or use --stt apple")
  const named = modelFlag ?? live.sttModel ?? env.INTERCEPTOR_WHISPER_MODEL
  if (named) {
    if (!exists(named)) throw new Error(`no Whisper model at ${named}`)
    return { engine: "whisper", bin, model: named }
  }
  const found = list(modelsFolder()).filter(name => name.endsWith(".bin")).sort()[0]
  if (!found) throw new Error(`no Whisper model: pass --stt-model <ggml .bin file>, or put one in ${modelsFolder()}`)
  return { engine: "whisper", bin, model: join(modelsFolder(), found) }
}

/** `-nt -np`: text only, no timestamps and no progress lines. A word list goes in as the prompt. */
export function whisperArgs(model: string, wav: string, vocab: string[], language = "en"): string[] {
  return ["-m", model, "-f", wav, "-l", language, "-nt", "-np", ...(vocab.length ? ["--prompt", vocab.join(", ")] : [])]
}

/** Whisper's output as one line, without the bracketed notes it writes for non-speech. */
export function cleanWhisper(output: string): string {
  return output.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\s+/g, " ").trim()
}

export function systemLanguage(): string {
  try { return new Intl.DateTimeFormat().resolvedOptions().locale.split("-")[0] || "en" } catch { return "en" }
}

/** A capture is at most 55 s of audio. Whisper that has not finished by now is not going to. */
const WHISPER_LIMIT_MS = 90_000

/** Run Whisper on one recording. An empty string means it heard nothing or did not run. */
export async function whisperHear(stt: Extract<Stt, { engine: "whisper" }>, wav: string, vocab: string[], stop?: AbortSignal): Promise<{ text: string; ms: number; error?: string }> {
  const started = performance.now()
  const proc = Bun.spawn([stt.bin, ...whisperArgs(stt.model, wav, vocab, systemLanguage())], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: WHISPER_LIMIT_MS, killSignal: "SIGKILL", ...(stop ? { signal: stop } : {}) })
  const reading = [new Response(proc.stdout).text(), new Response(proc.stderr).text()]
  const code = await proc.exited
  // Once the process is gone its output is complete, or something else is holding the pipe
  // open: do not wait on that.
  const [out, err] = await Promise.all(reading.map(text => Promise.race([text, Bun.sleep(500).then(() => "")])))
  const ms = Math.round(performance.now() - started)
  if (stop?.aborted) return { text: "", ms, error: "stopped" }
  if (proc.signalCode) return { text: "", ms, error: `whisper-cli did not finish in ${WHISPER_LIMIT_MS / 1000} s` }
  if (code !== 0) return { text: "", ms, error: err.trim().split("\n").pop()?.slice(0, 200) || `whisper-cli exit ${code}` }
  return { text: cleanWhisper(out), ms }
}
