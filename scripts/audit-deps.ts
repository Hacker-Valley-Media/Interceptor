#!/usr/bin/env bun
// Checks every version this repository pins against published security advisories. Run it before a release:
// Dependabot and `bun audit` read reviewed databases only, so they miss what a publisher has announced in its own
// repository and no database has picked up yet.
//
//   bun scripts/audit-deps.ts [--all] [checkout]      --all also lists accepted matches and records past their fix
//
// Exit 0: every match is fixed or listed in audit-deps.accepted.json.
// Exit 1: a match is not listed, or a listed package is no longer pinned at the version it was accepted for. A range or a
//         fix this script cannot read counts as a match, for a person to read.
// Exit 2: a source did not answer, or its answer lacks what a check needs, so the run proves nothing.
//
// It sends package names, versions and upstream commit ids, nothing else. It needs `gh auth login` or GITHUB_TOKEN.
// A first run makes several hundred GitHub calls; the answers are kept for an hour in ~/.cache.
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export type Pin = { where: string; ecosystem: string; name: string; version: string; commit?: string; repo?: string }
export type Advisory = { id: string; aliases: string[]; severity: string; range: string; fixed: string; summary: string }
export type Match = { pin: Pin; advisory: Advisory }
export type Accepted = { where: string; package: string; version: string; id: string; reason: string }

/** A match is accepted only by its own id, for the package and the pinned version it was accepted at. */
export function judge(pins: Pin[], matches: Match[], accepted: Accepted[]) {
  const incomplete = accepted.find(a => ![a.where, a.package, a.version, a.id, a.reason].every(v => typeof v === "string" && v.trim()))
  if (incomplete) throw new Error(`accepted entry without a place, package, version, id and reason: ${JSON.stringify(incomplete)}`)
  const covers = (a: Accepted, p: Pin) => a.where === p.where && a.package === p.name && a.version === p.version
  const open = matches.filter(({ pin, advisory }) => !accepted.some(a => covers(a, pin) && [advisory.id, ...advisory.aliases].includes(a.id)))
  const stale = accepted.filter(a => !pins.some(p => covers(a, p)))
  const unused = accepted.filter(a => !stale.includes(a) && !matches.some(({ pin, advisory }) => covers(a, pin) && [advisory.id, ...advisory.aliases].includes(a.id)))
  return { open, stale, unused, exitCode: open.length || stale.length ? 1 : 0 }
}

const bare = (version: string) => version.replace(/^v/, "")
type Version = { build: boolean; core: number[]; pre: string }
/** "1.2", "v1.2.3-rc.1+x", "10.0.26100.1" and llama.cpp's "b7991". Undefined for anything else. */
function readVersion(text: string): Version | undefined {
  const m = text.match(/^([vb]?)(\d+(?:\.\d+)*)(?:-([0-9a-z][0-9a-z.-]*))?(?:\+[0-9a-z.-]+)?$/i)
  if (!m || /^\d+(\.\d+)+$/.test(m[3] ?? "")) return undefined // "1.0.0-1.4.0" is a range, see spellings
  return { build: m[1].toLowerCase() === "b", core: m[2].split(".").map(Number), pre: m[3] ?? "" }
}
function compare(a: Version, b: Version): number {
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i++) if ((a.core[i] ?? 0) !== (b.core[i] ?? 0)) return (a.core[i] ?? 0) - (b.core[i] ?? 0)
  const pre = (v: Version) => "0.0.0" + (v.pre && "-" + v.pre)
  return Bun.semver.order(pre(a), pre(b))
}
// The ways publishers write a range without comparison signs on both ends, turned into ">=A <B" or ">=A <=B".
const V = "[vb]?\\d+(?:\\.\\d+)*(?:-[0-9a-z][0-9a-z.-]*)?", start = "(?<![<>=]\\s*|[\\w.+-])"
const spellings: [RegExp, string][] = [
  [/(?<![\w.+-])(\d+(?:\.\d+)+)-(\d+(?:\.\d+)+)(?![\w.+-])/g, ">=$1 <=$2"], // 1.0.0-1.4.0
  [new RegExp(`${start}(${V}?)\\s*\\.\\.<\\s*(${V})`, "gi"), ">=$1 <$2"], // 1.0.0..<1.4.0
  [new RegExp(`${start}(${V}?)(?:\\s+-\\s+|\\s*\\.\\.\\.\\s*|\\s+(?:through|to)\\s+)(${V})`, "gi"), ">=$1 <=$2"], // 1.0.0 - 1.4.0, 1.0.0 through 1.4.0
  [new RegExp(`${start}(${V})\\s*(<=?)\\s*(${V})`, "gi"), ">=$1 $2$3"], // 1.0.0 < 1.4.0
  [new RegExp(`${start}(${V})\\+(?=[\\s,]|$)`, "gi"), ">=$1"], // 1.0.0+
]
type Bound = { op: string; to: Version }
/** Is the version inside one piece of a range? Undefined when the piece is not written in a form listed here. */
function inPiece(version: Version, piece: string): boolean | undefined {
  const text = spellings.reduce((s, [from, to]) => s.replace(from, to), piece.trim())
  const token = /(>=|<=|=<|==|>|<|=)?\s*([^\s,<>=]+)[\s,]*/g
  if (!text || text.replace(token, "")) return undefined
  const bounds: Bound[] = []
  for (const m of text.matchAll(token)) {
    const to = readVersion(m[2])
    if (!to || to.build !== version.build) return undefined
    bounds.push({ op: m[1] === "=<" ? "<=" : m[1] === "==" ? "=" : m[1] ?? "=", to })
  }
  const holds = ({ op, to }: Bound) => {
    // "= 1.2" and "<= 1.2" take in all of 1.2.x.
    const part = (op === "=" || op === "<=") && !to.pre && version.core.length > to.core.length ? { ...version, core: version.core.slice(0, to.core.length), pre: "" } : version
    const c = compare(part, to)
    return op === "=" ? c === 0 : op === "<" ? c < 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : c >= 0
  }
  // "< 1.4, >= 2.0 < 2.3, 3.0.0" is one range after another: a lower bound or a bare version opens the next one.
  const ranges: { lower?: Version; upper?: Version; bounds: Bound[] }[] = []
  for (const b of bounds) {
    const last = ranges.at(-1)
    if (b.op.startsWith("<") && last && !last.upper) { last.upper = b.to; last.bounds.push(b) }
    else ranges.push({ lower: b.op.startsWith("<") ? undefined : b.to, upper: b.op.startsWith(">") ? undefined : b.to, bounds: [b] })
  }
  const empty = (x: { lower?: Version }, y: { upper?: Version }) => !!x.lower && !!y.upper && compare(x.lower, y.upper) > 0
  if (ranges.length === 2 && bounds.length === 2 && bounds[0].op.startsWith("<") && bounds[1].op.startsWith(">") && compare(bounds[1].to, bounds[0].to) < 0) return bounds.every(holds) // "< 1.4, >= 1.0"
  if (ranges.some(r => r.bounds.length === 2 && compare(r.lower!, r.upper!) >= 0)) return undefined
  // Ranges that overlap may have been meant some other way, so a person reads them.
  if (bounds.some(b => b.op !== "=") && ranges.some((x, i) => ranges.slice(i + 1).some(y => !empty(y, x) && !empty(x, y)))) return undefined
  return ranges.some(r => r.bounds.every(holds))
}
const everything = /^(all( versions)?|\*)$/i
/** Is the version inside a published range? "review" when any part that could decide it cannot be read. */
export function inRange(version: string, range: string): boolean | "review" {
  if (everything.test(range.trim())) return true
  const v = readVersion(version)
  if (!v) return "review"
  const pieces = range.split(/\|\||;/).map(piece => inPiece(v, piece))
  return pieces.includes(true) ? true : pieces.includes(undefined) ? "review" : false
}
/** Publishers often write an open range (">= 4.12.0") and put the bound in the fixed version. A pin inside such a range is
 *  not affected when it is at or past the fix for its own minor version or, when there is none, past every fix.
 *  A range with its own upper bound, or a fix that is not a plain list of versions, never clears a pin. */
export function pastFix(version: string, range: string, fixed: string): boolean {
  if (!everything.test(range.trim()) && !/^>=?\s*[^\s,;|<>=]+$/.test(range.trim())) return false
  const v = readVersion(version), parts = fixed.split(/\|\||[;,\s]+|\band\b/i).map(p => p.replace(/^(>=|[~^])/, "")).filter(Boolean)
  const fixes = parts.map(readVersion)
  if (!v || v.build || !fixes.length || fixes.some(f => !f || f.build)) return false
  const own = fixes.filter(f => f!.core[0] === v.core[0] && f!.core[1] === v.core[1])
  return (own.length ? own : fixes).every(f => compare(v, f!) >= 0)
}
/** Does the bridge's Info.plist template turn on both Sparkle settings its package-downgrade advisory asks for? */
export function requiresSignedFeed(buildScript: string): boolean {
  const plist = (buildScript.match(/<plist[\s\S]*?<\/plist>/g) ?? []).join("\n").replace(/<!--[\s\S]*?-->/g, "")
  return ["SURequireSignedFeed", "SUVerifyUpdateBeforeExtraction"].every(key => {
    const values = [...plist.matchAll(new RegExp(`<key>\\s*${key}\\s*</key>\\s*(<[^>]+>)`, "g"))].map(m => m[1])
    return values.length > 0 && values.every(v => /^<true\s*\/>$/.test(v))
  })
}

const githubRepo = (s?: string) => s?.match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#?].*)?$/)?.[1]
const chunks = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size))
async function pool<T, R>(items: T[], workers: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, async () => { for (let i; (i = next++) < items.length;) results[i] = await work(items[i]) }))
  return results
}
async function get(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }).catch(e => new Response(String(e), { status: 599 }))
    if (r.status < 500 && r.status !== 429 || attempt === 3) return r
    await Bun.sleep(500 * 2 ** attempt)
  }
}
async function json(url: string, body?: unknown): Promise<any> {
  const r = await get(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined)
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status} for ${new URL(url).pathname}`)
  return r.json()
}
/** GitHub's REST API with an hour of cache. All pages of a list. An empty list is an answer; "not found" is not, so it stops
 *  the run instead of reading as "no advisories". */
function github(token: string) {
  // Not the temp folder: where people share it, somebody else can put an answer there.
  const cache = join(homedir(), ".cache", "interceptor-audit-github")
  return async (path: string): Promise<any> => {
    const kept = Bun.file(join(cache, new Bun.CryptoHasher("sha256").update(path).digest("hex") + ".json"))
    const nothing = () => new Error(`GitHub has nothing at ${path}`)
    if (await kept.exists() && Date.now() - kept.lastModified < 3_600_000) {
      const value = await kept.json()
      if (value === null) throw nothing()
      return value
    }
    let url: string | undefined = "https://api.github.com/" + path, value: any = []
    while (url) {
      const r: Response = await get(url, { headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json" } })
      if (r.status === 404) throw nothing()
      if (!r.ok) {
        const reset = Number(r.headers.get("x-ratelimit-reset"))
        throw new Error(`GitHub answered ${r.status} for ${path}${r.headers.get("x-ratelimit-remaining") === "0" ? `; the hourly allowance is used up until ${new Date(reset * 1000).toLocaleTimeString()}` : ""}`)
      }
      const page = await r.json()
      if (!Array.isArray(page)) { value = page; break }
      value.push(...page)
      url = r.headers.get("link")?.match(/<([^>]+)>; rel="next"/)?.[1]
    }
    await Bun.write(kept, JSON.stringify(value))
    return value
  }
}
type GitHub = ReturnType<typeof github>
/** Without its commit a pin is never looked up by commit, and for engines and codecs that is the only database lookup. */
function commitId(value: unknown, of: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) throw new Error(`the answer names no commit for ${of}`)
  return value
}

/** Every pinned version, read from the lock files, workflows and fetch scripts of a checkout. */
async function readPins(root: string, gh: GitHub): Promise<{ pins: Pin[]; pdfiumSince: number }> {
  const read = (path: string) => Bun.file(join(root, path)).text()
  const take = (text: string, pattern: RegExp, what: string): string => {
    const found = text.match(pattern)?.[1]
    if (!found) throw new Error(`could not read the ${what} pin`)
    return found
  }
  const pins: Pin[] = []
  const cargo = (where: string, text: string) => {
    const before = pins.length
    for (const p of (Bun.TOML.parse(text) as any).package) {
      if (!p.source) continue // a crate of the workspace itself
      if (!p.source.startsWith("registry+")) throw new Error(`${where}: ${p.name} comes from ${p.source}, which this script cannot check`)
      pins.push({ where, ecosystem: "crates.io", name: p.name, version: p.version })
    }
    if (pins.length === before) throw new Error(`${where}: its lock file lists no crates`)
  }

  for (const [spec] of Object.values((Bun as any).JSONC.parse(await read("bun.lock")).packages) as [string][]) {
    const at = spec.lastIndexOf("@"), version = spec.slice(at + 1)
    if (!/^\d/.test(version)) throw new Error(`npm: ${spec} is not a registry version, which this script cannot check`)
    pins.push({ where: "npm", ecosystem: "npm", name: spec.slice(0, at), version })
  }
  cargo("desktop provider", await read("interceptor-desktop/Cargo.lock"))
  for (const p of JSON.parse(await read("interceptor-bridge/Package.resolved")).pins) {
    const repo = githubRepo(p.location)
    if (!repo || !p.state.version) throw new Error(`Mac bridge: ${p.identity} is not a released GitHub version, which this script cannot check`)
    pins.push({ where: "Mac bridge", ecosystem: "SwiftURL", name: "github.com/" + repo, version: p.state.version, commit: commitId(p.state.revision, repo), repo })
  }

  const uses = new Set<string>()
  for (const file of new Bun.Glob("*.{yml,yaml}").scanSync({ cwd: join(root, ".github/workflows") }))
    for (const m of (await read(".github/workflows/" + file)).matchAll(/uses:\s*([\w.-]+\/[\w.-]+)[\w./-]*@(\S+)/g)) uses.add(m[1] + "@" + m[2])
  await pool([...uses], 8, async ref => {
    const [repo, commit] = ref.split("@")
    const p = Bun.spawn(["git", "ls-remote", "--tags", "https://github.com/" + repo], { stdout: "pipe", stderr: "ignore", timeout: 30_000 })
    const tags = (await new Response(p.stdout).text()).split("\n").filter(line => line.startsWith(commit)).map(line => line.split("refs/tags/")[1].replace("^{}", ""))
    const version = tags.sort((a, b) => b.length - a.length)[0]
    if (!version) throw new Error(`workflow: no released version found for ${ref}`)
    pins.push({ where: "workflow", ecosystem: "GitHub Actions", name: repo, version: bare(version), commit, repo })
  })

  const tools = JSON.parse(await read("scripts/installer/windows-toolchain.lock.json")), bun = (await read(".bun-version")).trim()
  const engines = await read("scripts/fetch-desktop-engines.ts")
  const llama = take(engines, /BUILD = "(b\d+)", asset/, "llama.cpp"), whisper = take(engines, /BUILD = "(b\d+)", url = `https:\/\/github.com\/ggml-org\/whisper/, "whisper.cpp")
  const pdfium = take(engines, /TAG = "(chromium\/\d+)"/, "PDFium"), idevice = take(await read("ios/InterceptorCompanion/Scripts/fetch-idevice.sh"), /IDEVICE_VERSION:-(v[\d.]+)/, "idevice")
  for (const nuget of [tools.windowsSdkBuildTools, tools.artifactSigningClient]) pins.push({ where: "Windows installer", ecosystem: "NuGet", name: nuget.package, version: nuget.version })
  pins.push({ where: "Windows installer", ecosystem: "Maven", name: "net.jsign:jsign", version: tools.jsign.version, repo: "ebourg/jsign" })
  const byTag: [string, string, string, string][] = [
    ["Bun", "oven-sh/bun", "bun-v" + bun, bun],
    ["Windows installer", "jrsoftware/issrc", "is-" + tools.innoSetup.version.replaceAll(".", "_"), tools.innoSetup.version],
    ["desktop engine", "ggml-org/llama.cpp", llama, llama],
    ["desktop engine", "ggml-org/whisper.cpp", whisper, whisper],
    ["iOS companion", "jkcoxson/idevice", idevice, idevice],
  ]
  await pool(byTag, 5, async ([where, repo, tag, version]) => {
    pins.push({ where, ecosystem: "commit", name: repo, version, commit: commitId((await gh(`repos/${repo}/commits/${tag}`)).sha, `${repo} ${tag}`), repo })
  })
  const release = await gh(`repos/bblanchon/pdfium-binaries/releases/tags/${encodeURIComponent(pdfium)}`)
  pins.push({ where: "desktop engine", ecosystem: "commit", name: "PDFium", version: pdfium, commit: commitId(release.body?.match(/pdfium\/\+\/([a-f0-9]{40})/)?.[1], `PDFium ${pdfium}`) })
  const pdfiumSince = Date.parse(release.published_at)
  if (!(pdfiumSince < Date.now())) throw new Error(`the answer gives no publish date for PDFium ${pdfium}`)

  // The codecs compiled into the OCR core, and the crates compiled into the iOS companion's archive.
  const core = pins.find(p => p.name === "tesseract.js-core")
  if (core) {
    const tree = async (id: string): Promise<any[]> => {
      const answer = await gh(`repos/naptha/tesseract.js-core/git/trees/${id}`)
      if (answer.truncated) throw new Error(`GitHub cut off the file list of tesseract.js-core ${core.version}`)
      return answer.tree
    }
    const folder = (await tree("v" + core.version)).find(t => t.path === "third_party")
    const codecs = folder && (await tree(folder.sha)).filter(t => t.type === "commit")
    if (!codecs?.length) throw new Error(`could not read the codecs inside tesseract.js-core ${core.version}`)
    for (const t of codecs) pins.push({ where: "OCR core", ecosystem: "commit", name: t.path, version: t.sha.slice(0, 12), commit: commitId(t.sha, t.path) })
  }
  const companion = await get(`https://raw.githubusercontent.com/jkcoxson/idevice/${idevice}/Cargo.lock`)
  if (!companion.ok) throw new Error(`could not read the lock file of idevice ${idevice}: ${companion.status}`)
  cargo("iOS companion", await companion.text())
  return { pins, pdfiumSince }
}

async function findMatches(root: string, pins: Pin[], pdfiumSince: number, gh: GitHub) {
  const found = new Map<Pin, Advisory[]>(pins.map(p => [p, []])), notes: string[] = [], cleared: Match[] = []
  const system: Record<string, string> = { npm: "NPM", "crates.io": "CARGO" }, keyOf = (k: any) => `${k.system} ${k.name} ${k.version}`

  // deps.dev knows each npm package's and crate's source repository, and whether the version was withdrawn.
  const registry = pins.filter(p => system[p.ecosystem]), described = new Map<string, any>()
  await pool(chunks(registry, 500), 3, async group => {
    const requests = group.map(p => ({ versionKey: { system: system[p.ecosystem], name: p.name, version: p.version } }))
    for (let pageToken = ""; ;) {
      const page = await json("https://api.deps.dev/v3alpha/versionbatch", { requests, pageToken })
      for (const { request, version } of page.responses) if (version) described.set(keyOf(request.versionKey), version)
      if (!(pageToken = page.nextPageToken)) break
    }
  })
  // It can take days to list a new release. The publisher is the same for every version, so ask about the current one.
  await pool(registry.filter(p => !described.has(keyOf({ ...p, system: system[p.ecosystem] }))), 8, async p => {
    const url = `https://api.deps.dev/v3/systems/${system[p.ecosystem]}/packages/${encodeURIComponent(p.name)}`
    const { versions } = await json(url), known = (versions.find((v: any) => v.isDefault) ?? versions.at(-1)).versionKey.version
    described.set(keyOf({ ...p, system: system[p.ecosystem] }), { ...await json(`${url}/versions/${encodeURIComponent(known)}`), isDeprecated: false })
    notes.push(`${p.where}: deps.dev does not list ${p.name} ${p.version} yet, so its publisher comes from ${known}, and a withdrawn release would not show`)
  })
  for (const p of registry) {
    const v = described.get(keyOf({ ...p, system: system[p.ecosystem] }))
    // An empty list says that no publisher is on record. No list at all says nothing.
    if (!Array.isArray(v.links) || !Array.isArray(v.relatedProjects)) throw new Error(`deps.dev's answer for ${p.name} ${p.version} does not say who publishes it`)
    p.repo = githubRepo(v.relatedProjects.find((r: any) => r.relationType === "SOURCE_REPO")?.projectKey.id) ?? githubRepo(v.links.find((l: any) => l.label === "SOURCE_REPO")?.url)
    if (v.isDeprecated) notes.push(`${p.where}: ${p.name} ${p.version} was withdrawn by its publisher (${v.deprecatedReason})`)
  }

  // OSV, by package and version and by upstream commit.
  const queries = pins.flatMap(p => [
    ...(p.ecosystem === "commit" ? [] : [{ p, q: { package: { ecosystem: p.ecosystem, name: p.name }, version: p.version } as any }]),
    ...(p.commit ? [{ p, q: { commit: p.commit } as any }] : []),
  ])
  const ids: { p: Pin; id: string }[] = []
  await pool(chunks(queries, 200), 4, async group => {
    const { results } = await json("https://api.osv.dev/v1/querybatch", { queries: group.map(g => g.q) })
    if (results?.length !== group.length) throw new Error(`OSV answered ${results?.length} of ${group.length} questions`)
    await Promise.all(results.map(async (page: any, i: number) => {
      for (;;) {
        for (const v of page.vulns ?? []) ids.push({ p: group[i].p, id: v.id })
        if (!page.next_page_token) break
        page = await json("https://api.osv.dev/v1/query", { ...group[i].q, page_token: page.next_page_token })
      }
    }))
  })
  const records = new Map(await pool([...new Set(ids.map(x => x.id))], 20, async id => [id, await json("https://api.osv.dev/v1/vulns/" + id)] as const))
  for (const { p, id } of ids) {
    const v = records.get(id)
    if (v.withdrawn) continue
    const affected = v.affected?.find((a: any) => a.package?.name === p.name) ?? v.affected?.[0], events: any[] = affected?.ranges?.flatMap((r: any) => r.events) ?? []
    found.get(p)!.push({
      id, aliases: v.aliases ?? [], severity: v.database_specific?.severity ?? affected?.database_specific?.informational ?? v.severity?.[0]?.score ?? "",
      range: events.flatMap(e => Object.entries(e).map(([k, x]) => `${k} ${x}`)).join(", "), fixed: events.flatMap(e => e.fixed ?? []).join(" or "), summary: v.summary ?? v.details ?? "",
    })
  }

  const byHand = (a: Advisory): Advisory => ({ ...a, range: `${a.range || "no range"} (read it by hand)` })
  // GitHub's reviewed database.
  const reviewed: Record<string, string> = { npm: "npm", "crates.io": "rust", SwiftURL: "swift", "GitHub Actions": "actions", NuGet: "nuget", Maven: "maven" }
  await pool(Object.keys(reviewed).flatMap(e => chunks(pins.filter(p => p.ecosystem === e), 60)), 6, async group => {
    const list = await gh(`advisories?per_page=100&ecosystem=${reviewed[group[0].ecosystem]}&affects=${group.map(p => encodeURIComponent(p.name + "@" + p.version)).join(",")}`)
    const vague = list.find((r: any) => !r.vulnerabilities?.length)
    if (vague) throw new Error(`GitHub's reviewed record ${vague.ghsa_id} does not say what it affects`)
    for (const r of list) for (const p of group) for (const v of r.vulnerabilities) {
      const range = v.vulnerable_version_range ?? "", match = inRange(p.version, range)
      if (r.withdrawn_at || v.package.name.toLowerCase() !== p.name.toLowerCase() || !match) continue
      const advisory: Advisory = { id: r.ghsa_id, aliases: [r.cve_id].filter(Boolean), severity: r.severity, range, fixed: v.first_patched_version ?? "", summary: r.summary }
      found.get(p)!.push(match === "review" ? byHand(advisory) : advisory)
    }
  })

  // Each publisher's own advisories.
  const signedFeed = requiresSignedFeed(await Bun.file(join(root, "scripts/build-bridge.sh")).text())
  await pool([...new Set(pins.flatMap(p => p.repo ?? []))], 16, async repo => {
    const plain = (s: string) => s.trim().replace(/\.git$/, "").toLowerCase().replaceAll("_", "-"), last = (s: string) => s.split("/").at(-1)
    for (const r of await gh(`repos/${repo}/security-advisories?per_page=100&state=published`)) for (const v of r.vulnerabilities?.length ? r.vulnerabilities : [{}]) for (const p of pins.filter(p => p.repo === repo)) {
      const named = plain(v.package?.name ?? ""), name = plain(p.name), range = v.vulnerable_version_range ?? "", fixed = v.patched_versions ?? ""
      // A record that names no package, or lists nothing it affects, is about every package of its repository. Only npm and crates.io keep several
      // packages in one repository, so elsewhere the last part of the name is enough.
      if (r.withdrawn_at || named && named !== name && (system[p.ecosystem] || last(named) !== last(name))) continue
      const advisory: Advisory = { id: r.ghsa_id, aliases: [r.cve_id].filter(Boolean), severity: r.severity ?? "", range, fixed, summary: r.summary }
      // Sparkle's fix is "2.11 (and follow mitigations section)": the client must also refuse an unsigned feed.
      const sparkle = r.ghsa_id === "GHSA-gcjm-h3jh-p2vc"
      if (sparkle && !signedFeed) { found.get(p)!.push({ ...advisory, fixed: "2.11 with SURequireSignedFeed and SUVerifyUpdateBeforeExtraction on" }); continue }
      const match = inRange(p.version, range)
      if (!match) continue
      if (match === true && pastFix(p.version, range, sparkle ? "2.11" : fixed)) cleared.push({ pin: p, advisory })
      else found.get(p)!.push(match === "review" ? byHand(advisory) : advisory)
    }
  })

  // PDFium flaws are published only as Chrome CVEs ("prior to 159.0.8154.107"), so compare the Chromium build number.
  // It shows that the fix is newer than our build, not that our build has the flaw. NVD takes at most 120 days a query.
  const pdfium = pins.find(p => p.name === "PDFium")!, build = Number(pdfium.version.split("/")[1]), day = 86_400_000, stamp = (t: number) => new Date(t).toISOString().replace("Z", "")
  for (let from = pdfiumSince; from < Date.now(); from += 110 * day) {
    const { vulnerabilities, totalResults } = await json(`https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=PDFium&pubStartDate=${stamp(from)}&pubEndDate=${stamp(Math.min(from + 110 * day, Date.now()))}`)
    if (!Array.isArray(vulnerabilities) || vulnerabilities.length !== totalResults) throw new Error(`NVD sent ${vulnerabilities?.length} of ${totalResults} PDFium records`)
    for (const { cve } of vulnerabilities) {
      const summary: string = cve.descriptions[0].value, m = summary.match(/prior to \d+\.\d+\.(\d+)\.\d+/)
      if (m && Number(m[1]) <= build) continue
      const advisory: Advisory = { id: cve.id, aliases: [], severity: String(cve.metrics?.cvssMetricV31?.[0]?.cvssData?.baseScore ?? ""), range: m ? "Chrome " + m[0] : "", fixed: m ? `Chromium build ${m[1]}` : "", summary }
      found.get(pdfium)!.push(m ? advisory : byHand(advisory))
    }
  }

  // Several sources report the same flaw under different ids: keep one match with every id it is known by.
  const matches = pins.flatMap(pin => {
    const merged: Advisory[] = []
    for (const a of found.get(pin)!) {
      const same = merged.find(m => [m.id, ...m.aliases].some(id => id === a.id || a.aliases.includes(id)))
      if (!same) { merged.push({ ...a }); continue }
      same.aliases = [...new Set([...same.aliases, a.id, ...a.aliases])].filter(id => id !== same.id)
      same.fixed ||= a.fixed
    }
    return merged.map(advisory => ({ pin, advisory }))
  })
  return { matches, cleared, notes }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2), all = args.includes("--all"), root = resolve(args.find(a => !a.startsWith("--")) ?? join(import.meta.dir, ".."))
  const token = process.env.GITHUB_TOKEN || Bun.spawnSync(["gh", "auth", "token"], { stderr: "ignore" }).stdout.toString().trim()
  if (!token) throw new Error("GitHub needs a sign-in: run `gh auth login` or set GITHUB_TOKEN")
  const accepted: Accepted[] = await Bun.file(join(root, "scripts/audit-deps.accepted.json")).json()
  const gh = github(token), { pins, pdfiumSince } = await readPins(root, gh), { matches, cleared, notes } = await findMatches(root, pins, pdfiumSince, gh)
  const { open, stale, unused, exitCode } = judge(pins, matches, accepted)

  const line = ({ pin, advisory: a }: Match) => `${pin.where} | ${pin.name} ${pin.version} | ${a.id} ${a.severity} | ${a.range.slice(0, 120)} | fixed in ${a.fixed || "nothing yet"} | ${a.summary.replace(/\s+/g, " ").slice(0, 110)}`
  for (const where of new Set(pins.map(p => p.where))) {
    const group = pins.filter(p => p.where === where), here = matches.filter(m => m.pin.where === where)
    console.log(`${where}: ${group.length} pins, ${group.filter(p => p.repo).length} with their publisher's own advisories read, ${here.length} matches, ${here.filter(m => !open.includes(m)).length} accepted`)
  }
  for (const note of notes) console.log(`NOTE   ${note}`)
  for (const where of new Set(pins.map(p => p.where))) {
    const none = pins.filter(p => p.where === where && !p.repo && where !== "OCR core").map(p => p.name)
    if (none.length) console.log(`NOTE   ${where}: no GitHub publisher is on record for ${none.join(", ")}; checked against the databases only`)
  }
  for (const a of unused) console.log(`NOTE   ${a.where}: ${a.id} is accepted for ${a.package} ${a.version} but no source reports it any more; the entry can go`)
  if (all) {
    for (const m of matches.filter(m => !open.includes(m))) console.log(`KNOWN  ${line(m)}`)
    for (const m of cleared) console.log(`PAST   ${line(m)}`)
  }
  for (const m of open) console.log(`OPEN   ${line(m)}`)
  for (const a of stale) console.log(`STALE  ${a.where} | ${a.package} ${a.version} | ${a.id} was accepted for a version that is no longer pinned: remove the entry, or check the new version and rewrite it`)
  console.log(exitCode ? `RESULT: ${open.length} open, ${stale.length} stale` : `RESULT: nothing open; ${matches.length} accepted`)
  return exitCode
}

if (import.meta.main) process.exit(await main().catch(e => { console.error(`INCOMPLETE: ${e instanceof Error ? e.message : e}. This run proves nothing.`); return 2 }))
