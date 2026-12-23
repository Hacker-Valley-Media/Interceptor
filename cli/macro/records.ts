/** cli/macro/records.ts: interceptor macro records | record show | verify | export | keep */
import { exportRecord, keepRecord, listRecords, readRecord, recordsDir, verifyRecord, type RecordDetail, type RecordRow, type Verdict } from "./sealed-records"
import { clock, headline, visible } from "./record-page"

const size = (bytes: number): string => bytes < 1_000_000 ? `${Math.ceil(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`

function listText({ bytes, records }: { bytes: number; records: RecordRow[] }, macro?: string): string {
  if (!records.length) return `no records${macro ? ` of '${macro}'` : ""} in ${recordsDir()}`
  const rows = records.map(r => [r.id, r.start.slice(0, 16).replace("T", " "), r.title, r.kind === "recording" ? "recorded" : r.result, r.level, `${r.steps === r.total ? "" : `${r.steps} of `}${r.total} step${r.total === 1 ? "" : "s"}`, size(r.bytes), r.kept ? "kept" : ""])
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)))
  return [...rows.map(r => r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()), `${records.length} records, ${size(bytes)} in ${recordsDir()}`].join("\n")
}

function showText(r: RecordDetail): string {
  const lines = [`${r.title}  ${r.id}`, headline(r), r.tally, `${clock(r.start)} to ${clock(r.end)}, ${[r.user, r.app, r.agent, `kept at ${r.level}`].filter(Boolean).join(", ")}`]
  for (const s of r.steps) {
    lines.push(`${String(s.n).padStart(3)}  ${s.at.slice(11, 19)}  ${s.label}`)
    for (const more of [s.status, s.command, s.where, s.said && `said: ${s.said}`, ...s.net.map(l => `${l.method} ${l.url} ${l.status}`), s.picture && `${s.picture.path}${s.picture.kind === "page" ? " (drawn from the page)" : ""}`, s.note]) if (more) lines.push(more.replace(/^/gm, "     "))
  }
  if (r.video) lines.push(`video: ${r.video.path} (${r.video.seconds} s)`)
  lines.push(...r.notSeen.map(s => `not seen: ${s}`), `sealed ${clock(r.sealedAt)} in ${r.folder}`)
  return lines.join("\n")
}

function verdictText(v: Verdict): string {
  const head = v.ok ? `unchanged since it was sealed: ${v.id}, ${v.checked} files checked` : `changed since it was sealed${v.id && `: ${v.id}`}`
  return [head, ...v.changed.map(c => `  ${c.file}: ${c.why}`), ...v.notes].join("\n")
}

/** Exit code 1 from verify means the record was changed. Anything that cannot be done is thrown. */
export async function runRecordsCommand(sub: "records" | "show" | "verify" | "export" | "keep", positional: string[], values: Record<string, string | undefined>, json: boolean): Promise<number> {
  const print = (data: unknown, text: string): void => console.log(json ? JSON.stringify({ success: true, data }, null, 2) : text.split("\n").map(visible).join("\n"))
  const target = positional[0]
  if (sub === "records") {
    const list = listRecords(target)
    print(list, listText(list, target))
    return 0
  }
  if (!target) throw new Error(`macro ${sub === "show" ? "record show" : sub} needs a record id (see: interceptor macro records)`)
  if (sub === "show") {
    const r = readRecord(target)
    print(r, showText(r))
  } else if (sub === "verify") {
    const v = verifyRecord(target)
    print(v, verdictText(v))
    return v.ok ? 0 : 1
  } else if (sub === "export") {
    const saved = exportRecord(target, values.out)
    print(saved, `saved ${saved.path} (${size(saved.bytes)})`)
  } else {
    const k = keepRecord(target)
    print(k, `keeping ${k.id}: cleanup will not delete it`)
  }
  return 0
}
