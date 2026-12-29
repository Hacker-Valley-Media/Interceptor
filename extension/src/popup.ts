import type { ConnectionSnapshot } from "./background/transport"
import type { AppStatus, SetupAnswer } from "../../shared/setup-apps"

const DOWNLOAD_URL = "https://github.com/Hacker-Valley-Media/Interceptor/releases/latest"

const transportName = (transport: ConnectionSnapshot["transport"]): string => ({
  native: "Native messaging",
  websocket: "WebSocket",
  "safari-native": "Safari native",
})[transport ?? "native"]

export function renderConnectionHealth(health: HTMLElement, snapshot: ConnectionSnapshot): void {
  health.replaceChildren()
  health.dataset.state = snapshot.state
  health.setAttribute("aria-live", "polite")
  health.setAttribute("role", snapshot.state === "disconnected" ? "alert" : "status")

  const title = document.createElement("strong")
  title.style.display = "block"
  if (snapshot.state === "connecting") {
    title.textContent = "Checking Interceptor daemon..."
    health.appendChild(title)
    return
  }
  if (snapshot.state === "connected") {
    title.textContent = "Interceptor daemon is healthy"
    const detail = document.createElement("div")
    detail.className = "connection-detail"
    detail.textContent = transportName(snapshot.transport)
    health.append(title, detail)
    return
  }

  const hostMissing = snapshot.nativeError?.toLowerCase().includes("specified native messaging host not found")
  title.textContent = hostMissing
    ? "Interceptor may not be installed"
    : "Interceptor is not answering"
  const detail = document.createElement("p")
  detail.className = "connection-detail"
  detail.textContent = hostMissing
    ? "Install or repair the desktop package, then reopen this popup."
    // Chrome and Brave start it through the extension. Safari has no way to.
    : location.protocol === "safari-web-extension:"
    ? "Safari cannot start it. Open Chrome or Brave with the Interceptor extension once, then come back here."
    : "It starts together with your browser. Quit the browser and open it again, then come back here. If this message stays, install Interceptor again."
  health.append(title, detail)
  if (!hostMissing) return
  health.appendChild(downloadLink())
}

function downloadLink(): HTMLAnchorElement {
  const link = document.createElement("a")
  link.href = DOWNLOAD_URL
  link.target = "_blank"
  link.rel = "noopener noreferrer"
  link.textContent = "Download latest Interceptor"
  return link
}

// --- the AI apps on this computer, and one button for what an app is missing ---

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  if (className) el.className = className
  el.textContent = text
  return el
}

const names = (list: string[]): string => list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : list.join("")

/** Skills of the person's own stay theirs; when others of ours are beside them, those are there. */
const skillsAreThere = (app: AppStatus): boolean => app.skills?.state === "there" || (app.skills?.state === "yours" && app.skills.there > 0)

export type PartView = { name: string; mark: "ready" | "missing" | "own" | "stuck"; text: string }

/** The two parts of an app, each with its own state. Only what is really there is called ready. */
export function partsOf(app: AppStatus): PartView[] {
  const parts: PartView[] = [], own = app.skills?.yours.length ?? 0
  if (app.mcp) {
    const [mark, text] = ({ there: ["ready", "Ready"], missing: ["missing", "Missing"], yours: ["own", "Your own"], unreadable: ["stuck", "Cannot be read"] } as const)[app.mcp.state]
    parts.push({ name: "Tools (MCP)", mark, text })
  }
  if (app.skills) {
    const [mark, text] = skillsAreThere(app) ? ["ready", own ? `Ready, ${own} your own` : "Ready"] as const
      : ({ there: ["ready", "Ready"], missing: ["missing", "Missing"], yours: ["own", "Your own"], unavailable: ["stuck", "Not in this copy"] } as const)[app.skills.state]
    parts.push({ name: app.skills.onlyIn ? `Skills (${app.skills.onlyIn})` : "Skills", mark, text })
  }
  return parts
}

export type Pressed = { before: AppStatus; result: SetupAnswer["result"] }

/** What a press came to, app by app: what was missing before, and what is really there now. An answer alone proves nothing. */
export function outcome(pressed: Pressed[], now: AppStatus[] | undefined): string[] {
  const reopen: string[] = []
  const lines = pressed.map(({ before, result }) => {
    // With no list: how the command itself found the app right after its install.
    const app = now?.find((other) => other.id === before.id) ?? result?.app, said: string[] = []
    if (!app) {
      if (result?.added?.length) reopen.push(before.label)
      return `${before.label}: It is not known whether that worked.`
    }
    const there = { tools: app.mcp?.state === "there", skills: skillsAreThere(app) }
    // One skill of the person's own does not make the missing ones theirs.
    const own = { tools: app.mcp?.state === "yours", skills: app.skills?.state === "yours" }
    const wanted = (["tools", "skills"] as const).filter((part) => (part === "tools" ? before.mcp : before.skills)?.state === "missing")
    const added = wanted.filter((part) => there[part]), left = wanted.filter((part) => !there[part] && !own[part])
    const kept = (["tools", "skills"] as const).filter((part) => own[part] || (part === "skills" && app.skills?.yours.length))
    const someSkills = left.includes("skills") && !!app.skills?.there, none = left.filter((part) => part !== "skills" || !someSkills)
    if (added.length) said.push(`${added[0] === "tools" ? "Tools" : "Skills"}${added[1] ? " and skills" : ""} added.`)
    if (none.length) said.push(`The ${names(none)} could not be added${app.mcp?.state === "unreadable" ? ", because its settings file could not be read" : ""}.`)
    if (someSkills) said.push("Not all skills could be added.")
    if (added.length || (app.skills?.there ?? 0) > (before.skills?.there ?? 0)) reopen.push(before.label)
    if (kept.length) said.push(`Your own ${names(kept)} stay.`)
    return `${before.label}: ${said.join(" ") || "Nothing had to be added."}`
  })
  // "ChatGPT and Codex" is one row and two apps.
  const apps = reopen.flatMap((label) => label.split(" and "))
  if (apps.length) lines.push(`Now quit ${names(apps)} and open ${apps.length > 1 ? "them" : "it"} again.`)
  else if (!now) lines.push("Close this window, open it again and look at the list.")
  return lines
}

/** The next answer that is not "connecting". A connection that was lost is made again by itself, and nothing but the question is repeated. */
async function settled(ask: () => Promise<SetupAnswer>, tries = 20, wait = 500): Promise<SetupAnswer> {
  for (let left = tries; ; left -= 1) {
    const answer = await ask()
    if (answer.state !== "connecting" || left <= 1) return answer
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}

const askBackground = async (install?: string): Promise<SetupAnswer> => {
  try { return await chrome.runtime.sendMessage({ type: "interceptor_setup", install }) as SetupAnswer ?? { state: "none" } } catch { return { state: "none" } }
}

/** `notes`: what the last press came to. They are shown whatever became of the list, for they say what to quit and reopen. */
export function renderSetup(box: HTMLElement, answer: SetupAnswer, notes: string[] = [], ask = askBackground, wait = 500): void {
  box.replaceChildren()
  box.hidden = answer.state === "none" && !notes.length
  if (box.hidden) return
  box.append(element("h2", "", "Your AI apps"))
  renderList(box, answer, ask, wait)
  const done = element("div", "setup-done")
  done.setAttribute("role", "status")
  done.append(...notes.map((note) => element("p", "", note)))
  box.append(done)
}

function renderList(box: HTMLElement, answer: SetupAnswer, ask: typeof askBackground, wait: number): void {
  const say = (text: string) => box.append(element("p", "setup-note", text))
  if (answer.state === "connecting" || answer.state === "none") return say("The list is not here yet. Close this window, wait a moment and open it again.")
  if (answer.state === "old") {
    say("Interceptor on this computer is older than this extension. Update it, then you can add it to your AI apps here.")
    box.append(downloadLink())
    return
  }
  if (answer.state === "unconfirmed") return say("Interceptor could not make sure yet that this is your own browser. Quit the browser and open it again, then come back here.")
  if (answer.state === "unavailable") return say("This copy of Interceptor is not complete, so it cannot be added to your AI apps. Install Interceptor again.")
  const apps = answer.result?.apps
  if (!apps) return say("Your AI apps could not be read. Close this window and open it again.")
  if (!apps.length) return say("No AI app was found. Open Claude, ChatGPT or another one once, then come back here.")
  say("An AI app needs two things to work with Interceptor: its tools (MCP) and its skills.")
  for (const app of apps) {
    const row = element("div", "app")
    row.append(element("strong", "", app.label))
    for (const { name, mark, text } of partsOf(app)) {
      const part = element("div", "part")
      part.dataset.mark = mark
      part.append(element("span", "", name), element("span", "part-state", text))
      row.append(part)
    }
    box.append(row)
  }
  const lacking = apps.filter((app) => app.missing)
  if (!lacking.length) return
  const add = element("button", "add", "Add what is missing")
  add.addEventListener("click", (event) => { if (event.isTrusted && !add.disabled) void press() })
  box.append(add)

  async function press(): Promise<void> {
    add.disabled = true
    const pressed: Pressed[] = []
    // One app at a time, and each is sent once. After an answer that was lost the connection has to be there again first.
    for (const before of lacking) {
      add.textContent = `Adding to ${before.label}…`
      if (pressed.length && !pressed.at(-1)!.result) await settled(() => ask(), 20, wait)
      pressed.push({ before, result: (await ask(before.id)).result })
    }
    const after = await settled(() => ask(), 20, wait)
    renderSetup(box, after, outcome(pressed, after.result?.apps), ask, wait)
  }
}

const setupEl = document.getElementById("setup") ?? document.createElement("section")

/** After the look at the connection, not beside it: one that comes late still gets its list, or a word why there is none. */
async function refreshSetup(): Promise<void> {
  let answer = await settled(askBackground)
  // A browser that has just started is confirmed a moment after it is connected.
  for (let left = 6; answer.state === "unconfirmed" && left > 0; left -= 1) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    answer = await askBackground()
  }
  if (healthEl.dataset.state !== "connected") {
    // Not connected at all: the box above this one says so, and what helps.
    if (answer.state === "connecting") return
    // It came after that box had given up.
    if (answer.state !== "none") await refreshConnectionHealth()
  }
  renderSetup(setupEl, answer)
}

export function terminalConnectionSnapshot(snapshot: ConnectionSnapshot, finalAttempt: boolean): ConnectionSnapshot {
  return finalAttempt && snapshot.state === "connecting" ? { state: "disconnected" } : snapshot
}

const healthEl = document.getElementById("connectionHealth") ?? document.createElement("div")
if (!healthEl.id) {
  healthEl.id = "connectionHealth"
  document.body.prepend(healthEl)
}

async function refreshConnectionHealth(): Promise<void> {
  let renderedSnapshot = ""
  for (let attempt = 0; attempt <= 20; attempt += 1) {
    let snapshot: ConnectionSnapshot
    try {
      snapshot = await chrome.runtime.sendMessage({ type: "interceptor_connection_status" }) as ConnectionSnapshot
    } catch {
      snapshot = { state: "disconnected" }
    }
    if (!snapshot || !["connecting", "connected", "disconnected"].includes(snapshot.state)) {
      snapshot = { state: "disconnected" }
    }
    snapshot = terminalConnectionSnapshot(snapshot, attempt === 20)
    const snapshotKey = JSON.stringify(snapshot)
    if (snapshotKey !== renderedSnapshot) {
      renderConnectionHealth(healthEl, snapshot)
      renderedSnapshot = snapshotKey
    }
    if (snapshot.state === "connected" || attempt === 20) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

void refreshConnectionHealth().then(refreshSetup)

const input = document.getElementById("contextId") as HTMLInputElement
const saveBtn = document.getElementById("save") as HTMLButtonElement
const resetBtn = document.getElementById("reset") as HTMLButtonElement
const statusEl = document.getElementById("status") as HTMLDivElement

function showStatus(msg: string, ms = 1800) {
  statusEl.textContent = msg
  setTimeout(() => { statusEl.textContent = "" }, ms)
}

chrome.storage.local.get("contextId").then((stored) => {
  const contextId = (stored as { contextId?: unknown }).contextId
  if (typeof contextId === "string") input.value = contextId
})

saveBtn.addEventListener("click", async () => {
  const value = input.value.trim()
  if (!value) { showStatus("Context ID cannot be empty."); return }
  await chrome.storage.local.set({ contextId: value })
  showStatus("Saved.")
})

resetBtn.addEventListener("click", async () => {
  await chrome.storage.local.remove("contextId")
  input.value = ""
  showStatus("Reset — new ID assigned on next connect.")
})

// --- runtime tab-group label/color (white-label) ---
// This field is INJECTED dynamically and gated on `chrome.tabGroups`. It is NOT static
// `popup.html` markup, because `popup.js` is not copied to `dist-mv2/` — a static field would render
// as an ungated dead control in the shared MV2 Electron-bridge popup. Injecting from here means the
// field simply does not exist where `popup.js` does not run (MV2) or where tab groups are unavailable.
const hasTabGroups = !!(chrome as typeof chrome & { tabGroups?: unknown }).tabGroups
if (hasTabGroups) {
  const COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]

  const wrap = document.createElement("div")
  wrap.style.marginTop = "14px"

  const brandLabel = document.createElement("label")
  brandLabel.textContent = "Tab group label"
  brandLabel.htmlFor = "brandTitle"
  wrap.appendChild(brandLabel)

  const titleInput = document.createElement("input")
  titleInput.id = "brandTitle"
  titleInput.type = "text"
  titleInput.placeholder = "e.g. interceptor"
  titleInput.spellcheck = false
  wrap.appendChild(titleInput)

  const colorSelect = document.createElement("select")
  colorSelect.id = "brandColor"
  colorSelect.style.cssText =
    "width:100%;margin-top:6px;padding:6px 8px;border:1px solid var(--edge);border-radius:6px;font-size:13px;"
  for (const c of COLORS) {
    const opt = document.createElement("option")
    opt.value = c
    opt.textContent = c
    colorSelect.appendChild(opt)
  }
  colorSelect.value = "cyan"
  wrap.appendChild(colorSelect)

  const brandRow = document.createElement("div")
  brandRow.className = "row"
  const brandSave = document.createElement("button")
  brandSave.id = "brandSave"
  brandSave.textContent = "Save label"
  brandSave.style.cssText = "background:var(--blue);color:#fff;"
  brandRow.appendChild(brandSave)
  wrap.appendChild(brandRow)

  statusEl.parentElement?.insertBefore(wrap, statusEl)

  // A managed policy outranks this popup (managed > local), so show what is in
  // force and lock the controls instead of saving a value that would lose.
  const managedGet = (key: string): Promise<Record<string, unknown> | undefined> => {
    const area = (chrome.storage as unknown as { managed?: chrome.storage.StorageArea }).managed
    if (!area) return Promise.resolve(undefined)
    return area.get(key).then((v) => {
      const raw = (v as Record<string, unknown>)[key]
      return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
    }).catch(() => undefined)
  }
  const lockAsManaged = (container: HTMLElement, controls: Array<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>) => {
    for (const el of controls) {
      el.disabled = true
      // The Save buttons carry an inline background, so a disabled one still looks live.
      el.style.opacity = "0.45"
      el.style.cursor = "not-allowed"
    }
    const note = document.createElement("div")
    note.className = "managedNote"
    note.style.cssText = "margin-top:4px;font-size:11px;color:#b25000;line-height:1.35;"
    note.textContent = "Managed by your organization. Changes here have no effect."
    container.appendChild(note)
  }

  void Promise.all([chrome.storage.local.get("brandTabGroup"), managedGet("brandTabGroup")]).then(([stored, managed]) => {
    const b = managed ?? (stored as { brandTabGroup?: { title?: unknown; color?: unknown } }).brandTabGroup
    if (b && typeof b.title === "string") titleInput.value = b.title
    if (b && typeof b.color === "string" && COLORS.includes(b.color)) colorSelect.value = b.color
    if (managed) lockAsManaged(wrap, [titleInput, colorSelect, brandSave])
  })

  brandSave.addEventListener("click", async () => {
    const title = titleInput.value.trim()
    if (!title) { showStatus("Tab group label cannot be empty."); return }
    await chrome.storage.local.set({ brandTabGroup: { title, color: colorSelect.value } })
    showStatus("Tab group label saved.")
  })

  // --- tab lifecycle policy ---
  // This popup is the ONLY writer for the `tabLifecycle` key. Same dynamic-injection
  // gating as the brand block above: no tabGroups API (MV2 Electron) → no controls.
  const DEFAULT_LIFECYCLE = { reuse: true, idleCloseMinutes: 10, closeGroupWhenDone: false }

  const lcWrap = document.createElement("div")
  lcWrap.style.marginTop = "14px"

  const lcLabel = document.createElement("label")
  lcLabel.textContent = "Tab lifecycle"
  lcWrap.appendChild(lcLabel)

  const reuseRow = document.createElement("label")
  reuseRow.style.cssText = "display:flex;align-items:center;gap:6px;font-weight:400;margin-bottom:6px;"
  const reuseCheck = document.createElement("input")
  reuseCheck.id = "lcReuse"
  reuseCheck.type = "checkbox"
  reuseCheck.style.cssText = "width:auto;"
  reuseCheck.checked = DEFAULT_LIFECYCLE.reuse
  reuseRow.appendChild(reuseCheck)
  reuseRow.appendChild(document.createTextNode("Reuse tabs (named groups)"))
  lcWrap.appendChild(reuseRow)

  const idleRow = document.createElement("label")
  idleRow.style.cssText = "display:flex;align-items:center;gap:6px;font-weight:400;"
  idleRow.appendChild(document.createTextNode("Close idle groups after"))
  const idleInput = document.createElement("input")
  idleInput.id = "lcIdle"
  idleInput.type = "number"
  idleInput.min = "0"
  idleInput.step = "1"
  idleInput.style.cssText = "width:64px;"
  idleInput.value = String(DEFAULT_LIFECYCLE.idleCloseMinutes)
  idleRow.appendChild(idleInput)
  idleRow.appendChild(document.createTextNode("min (0 = never)"))
  lcWrap.appendChild(idleRow)

  // Full-purge toggle. Off by default: it deliberately drops every guard the
  // ordinary sweep applies, so it is the user's call, never an implied one.
  const purgeRow = document.createElement("label")
  purgeRow.style.cssText = "display:flex;align-items:flex-start;gap:6px;font-weight:400;margin-top:6px;"
  const purgeCheck = document.createElement("input")
  purgeCheck.id = "lcPurge"
  purgeCheck.type = "checkbox"
  purgeCheck.style.cssText = "width:auto;margin-top:2px;"
  purgeCheck.checked = DEFAULT_LIFECYCLE.closeGroupWhenDone
  purgeRow.appendChild(purgeCheck)
  purgeRow.appendChild(document.createTextNode("Delete the whole group when idle"))
  lcWrap.appendChild(purgeRow)

  const purgeHint = document.createElement("div")
  purgeHint.style.cssText = "margin-top:4px;font-size:11px;color:var(--muted);line-height:1.35;"
  purgeHint.textContent =
    "Closes every tab in an idle Interceptor group, including tabs with unsaved form input and a window's last tab, so the group disappears from the tab strip. Waits while you are looking at one of its tabs or one is playing sound. Needs an idle window above 0."
  lcWrap.appendChild(purgeHint)

  const lcRow = document.createElement("div")
  lcRow.className = "row"
  const lcSave = document.createElement("button")
  lcSave.id = "lcSave"
  lcSave.textContent = "Save lifecycle"
  lcSave.style.cssText = "background:var(--blue);color:#fff;"
  lcRow.appendChild(lcSave)
  lcWrap.appendChild(lcRow)

  statusEl.parentElement?.insertBefore(lcWrap, statusEl)

  void Promise.all([chrome.storage.local.get("tabLifecycle"), managedGet("tabLifecycle")]).then(([stored, managed]) => {
    const lc: { reuse?: unknown; idleCloseMinutes?: unknown; closeGroupWhenDone?: unknown } | undefined =
      managed ?? (stored as { tabLifecycle?: Record<string, unknown> }).tabLifecycle
    if (lc && typeof lc.reuse === "boolean") reuseCheck.checked = lc.reuse
    if (lc && typeof lc.idleCloseMinutes === "number" && Number.isFinite(lc.idleCloseMinutes)) {
      idleInput.value = String(Math.max(0, Math.round(lc.idleCloseMinutes)))
    }
    if (lc && typeof lc.closeGroupWhenDone === "boolean") purgeCheck.checked = lc.closeGroupWhenDone
    if (managed) lockAsManaged(lcWrap, [reuseCheck, idleInput, purgeCheck, lcSave])
  })

  lcSave.addEventListener("click", async () => {
    const idle = Math.max(0, Math.round(Number(idleInput.value)))
    if (!Number.isFinite(idle)) { showStatus("Idle minutes must be a number."); return }
    // Idle is the only "done" signal the extension has, so a 0 idle window with
    // the purge on would save a setting that can never fire. Refuse loudly
    // instead of storing a dead toggle.
    if (purgeCheck.checked && idle === 0) {
      showStatus("Set an idle window above 0 to delete groups.", 3000)
      return
    }
    await chrome.storage.local.set({
      tabLifecycle: { reuse: reuseCheck.checked, idleCloseMinutes: idle, closeGroupWhenDone: purgeCheck.checked },
    })
    showStatus(purgeCheck.checked ? `Saved. Groups are deleted after ${idle}m idle.` : "Tab lifecycle saved.")
  })
}
