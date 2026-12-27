/**
 * cli/macro/record-page.ts: index.html, the page in an exported record.
 *
 * It has no script and opens from a folder without a network. Everything in it came from a web page or a
 * person, so `html` escapes every value put into it. It is made from the sealed files alone, so that
 * `macro verify` can write it again and compare: nothing in here may depend on the clock or the computer.
 */
import { createHash } from "node:crypto"
import { happened, type NetLine, type Picture, type RecordDetail } from "./sealed-records"
import { VERSION } from "../version"

/** Control characters and marks that reverse the reading direction, spelled out instead of obeyed. */
export const visible = (s: string): string =>
  s.replaceAll("\r\n", "\n").replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)

class Html { constructor(readonly text: string) {} }
const put = (v: unknown): string => v instanceof Html ? v.text
  : Array.isArray(v) ? v.map(put).join("")
  : v === undefined || v === null || v === false ? ""
  : visible(String(v)).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const html = (parts: TemplateStringsArray, ...values: unknown[]): Html => new Html(parts.reduce((out, part, i) => out + put(values[i - 1]) + part))

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "Dec 22, 2026, 9:29:28 PM (UTC-06:00)", read from the text so every computer shows the same. */
export function clock(iso: string): string {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)([+-]\d\d:\d\d)$/.exec(iso)
  if (!m) return String(iso)
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}, ${Number(m[4]) % 12 || 12}:${m[5]}:${m[6]} ${Number(m[4]) < 12 ? "AM" : "PM"} (UTC${m[7]})`
}

const RESULTS: Record<string, string> = {
  done: "Done", finished: "Finished, not confirmed", stopped: "Stopped before the end", failed: "Failed", incomplete: "Cut short, not complete",
}
export const headline = (r: Pick<RecordDetail, "result" | "confirmed" | "claim">): string =>
  r.confirmed ? r.claim ?? "Done" : (RESULTS[r.result] ?? r.result) + (r.claim ? `: ${r.claim}` : "")

const STYLE = `:root{--back:#070b14;--card:#1a1f29;--raised:#2e3647;--light:#f8fafc;--copy:#dbe3f0;--muted:#a3b0c4;--info:#8fb3ff;--green:#3ceb8b;--gold:#f4ba42;--edge:#ffffff1f}
*{box-sizing:border-box}
body{margin:0;padding:32px 20px;background:var(--back);color:var(--copy);font:15px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
main{max-width:1080px;margin:auto;padding:26px 30px;background:var(--card);border-radius:24px;box-shadow:0 0 0 1px #0050e88c}
.eye{font-size:11px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
h1{font-size:18px;font-weight:500;margin:2px 0 18px}
h2{font-size:15px;color:var(--light);margin:30px 0 10px;padding-top:22px;border-top:1px solid var(--edge)}
.claim{display:flex;gap:10px;align-items:center;font-size:21px;font-weight:600;color:var(--light);margin:0 0 16px}
.claim svg{flex:none;color:var(--gold)}.yes svg{color:var(--green)}
.top{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:26px}.top.bare{grid-template-columns:1fr}
figure{margin:0}img,video{display:block;max-width:100%;border-radius:10px;background:#fff}video{background:#000;width:100%}
figcaption,.facts{display:flex;flex-wrap:wrap;gap:4px 20px;margin-top:9px;font-size:13px;color:var(--muted)}
figcaption b,.facts b{color:var(--light);font-weight:600}
ol{list-style:none;margin:0;padding:0}
ul{margin:0;padding-left:20px}ol li{padding:7px 0 7px 30px;position:relative}ol b{position:absolute;left:0;color:var(--muted);font-size:13px;line-height:24px}
small,.dim{color:var(--muted);font-size:13px}small{display:block}
.not{color:var(--gold)}ol li.off{color:var(--muted)}
article{padding:18px 0;border-top:1px solid var(--edge)}article:first-of-type{border:0;padding-top:0}
h3{font-size:16px;color:var(--light);margin:0}
article figure{max-width:640px;margin-top:12px}
code,pre{font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;color:var(--copy)}
pre{white-space:pre-wrap;margin:8px 0 0;padding:12px;background:#0d1119;border-radius:10px;max-height:320px;overflow:auto}
summary{cursor:pointer;color:var(--info);font-size:13px;margin-top:8px}
.strip{display:block;width:100%;height:14px;margin-top:10px}
.seal{margin-top:20px;padding-top:18px;border-top:1px solid var(--edge)}.seal p{margin:0 0 6px}
@media(max-width:820px){.top{grid-template-columns:1fr}}
@media print{:root{--back:#fff;--card:#fff;--light:#000;--copy:#111;--muted:#444;--info:#0040c0;--green:#0c6b38;--gold:#8a5a00;--edge:#0003}body{padding:0}main{box-shadow:none}pre{background:#f2f4f8;max-height:none}article{break-inside:avoid}}`

const CSP = `default-src 'none'; img-src 'self' file:; media-src 'self' file:; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; base-uri 'none'; form-action 'none'`

const CHECK = html`<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 13l5 5L20 7"/></svg>`
const DOT = html`<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><circle cx="6" cy="6" r="6"/></svg>`

/** The words of the usual answers. Node's own table comes with its whole HTTP module, which would cost every command 6 ms at its start. */
const STATUS: Record<number, string> = {
  200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 206: "Partial Content", 301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 307: "Temporary Redirect", 308: "Permanent Redirect",
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 408: "Request Timeout", 409: "Conflict", 410: "Gone", 413: "Payload Too Large", 422: "Unprocessable Entity", 429: "Too Many Requests",
  500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
}

const net = (l: NetLine): Html => html`<small>${l.method} ${l.url}, ${l.status} ${STATUS[l.status]}</small>`

export function recordPage(r: RecordDetail): string {
  const last = r.steps.findLast(s => happened(s) && s.picture)
  const picture = (p: Picture | undefined, about: string): Html | undefined => p && html`<figure><img src="${r.folder}/${p.path}" alt="${about}">
<figcaption>${p.kind === "window" ? "Picture of the whole window" : "Drawn again from the page, not a picture of the screen"}</figcaption></figure>`
  const total = (r.video?.seconds ?? 0) * 1000 || 1
  const part = (ms: number): number => Math.round(Math.min(1, Math.max(0, ms / total)) * 10_000) / 10
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="generator" content="Interceptor ${VERSION}">
<meta name="viewport" content="width=device-width">
<title>${r.title}, ${clock(r.start)}</title>
<style>${new Html(STYLE)}</style>
</head>
<body>
<main>
<div class="eye">${r.kind === "recording" ? "Recording" : "Proof"}</div>
<h1>${r.title}, ${clock(r.start)}</h1>
<p class="claim ${r.confirmed && "yes"}">${r.confirmed ? CHECK : DOT}<span>${headline(r)}</span></p>
<div class="top ${!last && "bare"}">
${last && html`<div>${picture(last.picture, `Step ${last.n}: ${last.label}`)}
<div class="facts"><b>${clock(last.at)}</b><span>${last.where}</span><span>${r.user}</span></div></div>`}
<ol>${r.steps.map(s => html`
<li class="${s.status && "off"}"><b>${s.n}</b>${s.label}${s.status && html`<small class="not">${s.status}</small>`}${s.net.map(net)}</li>`)}
${r.kind === "run" && html`<li class="off">${r.tally}</li>`}
</ol>
</div>
<div class="facts"><span>Started <b>${clock(r.start)}</b></span><span>Ended <b>${clock(r.end)}</b></span><span>Account <b>${r.user}</b></span>${r.app && html`<span>App <b>${r.app}</b></span>`}${r.agent && html`<span>Agent <b>${r.agent}</b></span>`}<span>Kept at <b>${r.level}</b></span><span>Interceptor <b>${r.version}</b></span></div>
<div class="seal">
<p><b>Sealed ${clock(r.sealedAt)}, ${r.id}.</b> Any change after that will show.</p>
<p class="dim">The seal covers every file in the folder ${r.folder} from that moment on; it does not cover this page, what happened before it, or whether the pages shown told the truth.</p>
<p class="dim">To check it: <code>interceptor macro verify</code> and the zip this page came in. SHA-256 of manifest.json: <code>${r.sha256}</code></p>
</div>
${r.video && html`<h2>Video</h2>
<video controls preload="metadata" src="${r.folder}/${r.video.path}"></video>
<svg class="strip" viewBox="0 0 1000 14" preserveAspectRatio="none" role="img" aria-label="Where each step is in the video, and where the window was covered"><rect y="4" width="1000" height="6" fill="#8fb3ff"/>${r.video.covered.map(c => html`<rect x="${part(c.from)}" y="4" width="${part(c.to - c.from)}" height="6" fill="#f4ba42"/>`)}${r.video.marks.filter((_, i) => !r.steps[i]?.status).map(ms => html`<rect x="${part(ms)}" width="3" height="14" fill="#f8fafc"/>`)}</svg>
<p class="dim">Each white line is a step that was done.${r.video.covered.length > 0 && " Where the strip is gold the window was covered, and the video does not show the page."}</p>`}
${r.notSeen.length > 0 && html`<h2>What this record could not see</h2>
<ul>${r.notSeen.map(s => html`<li>${s}</li>`)}</ul>`}
<h2>Every step</h2>
${r.steps.map(s => html`<article>
<h3>${s.n}. ${s.label}</h3>
<div class="facts"><b>${clock(s.at)}</b><span>${s.where}</span>${s.ms !== undefined && html`<span>${(Number(s.ms) / 1000).toFixed(1)} s</span>`}${s.outcome === "done" && html`<span>worked</span>`}</div>
${s.status && html`<p class="not">${s.status}</p>`}
<code>${s.command}</code>
${s.said && html`<p>Said: ${s.said}</p>`}${s.note && html`<p>${s.note}</p>`}${s.net.map(net)}
${s.answer && html`<details><summary>What Interceptor answered</summary><pre>${s.answer}</pre></details>`}
${s.before && html`<p class="dim">Before:</p>`}${picture(s.before, `Before step ${s.n}`)}${s.before && s.picture && html`<p class="dim">After:</p>`}${picture(s.picture, s.status ? `The page at step ${s.n}. ${s.status}` : `Step ${s.n}: ${s.label}`)}
</article>`)}
</main>
</body>
</html>
`.text
}
