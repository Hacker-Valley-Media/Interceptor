// Preloaded by test/audit-deps.test.ts: stands in for every source scripts/audit-deps.ts asks, with no network.
// The publisher of an npm package or a crate is github.com/pub/<name>. Every source answers "nothing to report"
// unless AUDIT_CASE maps part of a URL to another body, or to 404.
const answers: Record<string, unknown> = JSON.parse(process.env.AUDIT_CASE ?? "{}")
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const url = String(input), sent = init?.body ? JSON.parse(String(init.body)) : undefined
  for (const [part, body] of Object.entries(answers)) if (url.includes(part)) return body === 404 ? reply({ message: "Not Found" }, 404) : typeof body === "string" ? new Response(body) : reply(body)
  const version = (name: string) => ({ relatedProjects: [], links: [{ label: "SOURCE_REPO", url: "https://github.com/pub/" + name.replace("@", "").replace("/", "-") }] })
  if (url.includes("versionbatch")) return reply({ responses: sent.requests.map((request: any) => ({ request, version: version(request.versionKey.name) })), nextPageToken: "" })
  const known = url.match(/api\.deps\.dev\/v3\/systems\/\w+\/packages\/([^/]+)(\/versions\/)?/)
  if (known) return reply(known[2] ? version(decodeURIComponent(known[1])) : { versions: [{ versionKey: { version: "1.0.0" }, isDefault: true }] })
  if (url.includes("querybatch")) return reply({ results: sent.queries.map(() => ({})) })
  if (url.includes("/commits/")) return reply({ sha: "a".repeat(40) })
  if (url.includes("/releases/tags/")) return reply({ published_at: new Date(Date.now() - 86_400_000).toISOString(), body: `https://pdfium.googlesource.com/pdfium/+/${"d".repeat(40)}` })
  if (url.endsWith("/git/trees/third")) return reply({ tree: [{ type: "commit", path: "zlib", sha: "b".repeat(40) }] })
  if (url.includes("/git/trees/")) return reply({ tree: [{ path: "third_party", sha: "third" }] })
  if (url.includes("raw.githubusercontent.com")) return new Response('[[package]]\nname = "companion"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n')
  if (url.includes("nvd.nist.gov")) return reply({ vulnerabilities: [], totalResults: 0 })
  if (url.startsWith("https://api.github.com/")) return reply([])
  throw new Error("unexpected request " + url)
}) as unknown as typeof fetch
