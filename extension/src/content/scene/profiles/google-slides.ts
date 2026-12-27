import type { SceneProfile, SceneObject, SceneSelection, SceneSlideInfo, SceneRenderResult, SceneResolvedTarget } from "../types"
import { boundingBox, clickAtViewport } from "../ops"
import { safeText } from "../../sensitive"

// filmstrip-slide-<index>-<object id>. A page id is p, p1, g1a37d32afb5_1_7 or
// whatever the program that made the slide chose.
const FILMSTRIP_ID = /^filmstrip-slide-(\d+)-(.+)$/

function gatherSlides(): SceneSlideInfo[] {
  const byIndex = new Map<number, SceneSlideInfo>()
  for (const wrapper of Array.from(document.querySelectorAll<SVGGElement>("g.punch-filmstrip-thumbnail"))) {
    const pageId = wrapper.getAttribute("data-slide-page-id")
    // Every shape on the slide has an id of this form too. The slide's own
    // group is the one that ends in its page id. A thumbnail the page has not
    // drawn yet has none.
    const g = Array.from(wrapper.querySelectorAll<SVGGElement>('g[id^="filmstrip-slide-"]')).find((el) => FILMSTRIP_ID.exec(el.id)?.[2] === pageId)
    if (!pageId || !g) continue
    const index = parseInt(FILMSTRIP_ID.exec(g.id)![1], 10)
    if (byIndex.has(index)) continue
    const rect = boundingBox(g as unknown as Element)
    const img = g.querySelector("image") as SVGImageElement | null
    const blob = img ? (img.getAttribute("xlink:href") || img.getAttribute("href") || undefined) : undefined
    byIndex.set(index, { index, id: g.id, rect, blobUrl: blob, pageId } as SceneSlideInfo & { pageId?: string })
  }
  const out = Array.from(byIndex.values()).sort((a, b) => a.index - b.index)
  const current = currentSlideId()
  if (current) {
    for (const s of out) {
      const sWithPage = s as SceneSlideInfo & { pageId?: string }
      if (sWithPage.pageId === current) s.current = true
    }
  }
  return out
}

function currentSlideId(): string | null {
  // Primary source: URL fragment `#slide=id.<pageId>`
  try {
    const h = window.location.hash
    const m = h.match(/slide=id\.([\w:-]+)/)
    if (m) {
      const pageId = m[1]
      if (pageId === "p" && !document.querySelector('g.punch-filmstrip-thumbnail[data-slide-page-id="p"]')) {
        // Shortcut for slide 0 in a deck with no page of that id: find the first thumbnail
        const firstThumb = document.querySelector("g.punch-filmstrip-thumbnail") as SVGGElement | null
        return firstThumb?.getAttribute("data-slide-page-id") || null
      }
      return pageId
    }
  } catch {}
  // Fallback: active editor child
  const main = document.querySelector('#editor-p') as SVGGElement | null
  if (!main) return null
  for (const child of Array.from(main.children)) {
    const id = (child as Element).id || ""
    if (id.startsWith("editor-gd")) return id.replace(/^editor-/, "")
  }
  return null
}

export const googleSlidesProfile: SceneProfile = {
  name: "google-slides",

  detect(): boolean {
    try {
      return location.host === "docs.google.com" && location.pathname.startsWith("/presentation/")
    } catch {
      return false
    }
  },

  list(): SceneObject[] {
    const slides = gatherSlides()
    return slides.map((s) => ({
      id: s.id,
      type: "slide",
      rect: s.rect,
      text: s.blobUrl ? `[blob: ${s.blobUrl.slice(0, 40)}]` : undefined,
      extras: { slideIndex: s.index, current: !!s.current, blobUrl: s.blobUrl }
    }))
  },

  resolve(id: string): SceneResolvedTarget | null {
    const el = document.getElementById(id)
    return el ? { id, element: el, rect: boundingBox(el) } : null
  },

  selected(): SceneSelection {
    const app = document.querySelector('[role=application]') as HTMLElement | null
    const label = app?.getAttribute("aria-label") || undefined
    const current = currentSlideId()
    return { has: !!label || !!current, label, id: current || undefined }
  },

  slides(): SceneSlideInfo[] {
    return gatherSlides()
  },

  slideCurrent(): SceneSlideInfo | null {
    const slides = gatherSlides()
    return slides.find((s) => s.current) || slides[0] || null
  },

  slideGoto(index: number): { success: boolean; error?: string } {
    const slides = gatherSlides()
    // By its own index, not its place in the list: a thumbnail still being drawn leaves a gap.
    const target = slides.find((s) => s.index === index)
    if (!target) return { success: false, error: `slide index ${index} out of range: the page has ${slides.length ? `slides ${slides.map((s) => s.index).join(", ")}` : "no slides"} loaded` }
    const filmstripGroup = document.getElementById(target.id)
    if (!filmstripGroup) return { success: false, error: `slide ${target.id} not in DOM` }
    const thumbWrapper = filmstripGroup.closest("g.punch-filmstrip-thumbnail") as SVGGElement | null
    if (!thumbWrapper) return { success: false, error: "no punch-filmstrip-thumbnail ancestor" }
    // The real slide page ID is carried on `data-slide-page-id` on the
    // .punch-filmstrip-thumbnail wrapper. Use that to build the URL fragment.
    const pageId = thumbWrapper.getAttribute("data-slide-page-id")
    if (!pageId) return { success: false, error: "no data-slide-page-id on thumbnail" }
    // Google Slides' hash format is `#slide=id.<pageId>` where pageId is what we
    // see on data-slide-page-id (e.g. `gd02e148143_0_12`). For the very first
    // slide the shortcut `#slide=id.p` is also accepted.
    const newHash = `#slide=id.${pageId}`
    try {
      window.location.hash = newHash
      return { success: true }
    } catch (err) {
      return { success: false, error: (err as Error).message }
    }
  },

  notes(slideIndex?: number): string | null {
    const paragraphs = Array.from(document.querySelectorAll('[id^="speakernotes-"][id*="-paragraph-"]'))
    if (paragraphs.length === 0) {
      const notesContainer = document.getElementById("speakernotes") || document.getElementById("speakernotes-workspace")
      if (notesContainer) return safeText(notesContainer).trim() || null
      return null
    }
    const text = paragraphs.map((p) => safeText(p).trim()).filter(Boolean).join("\n")
    void slideIndex
    return text || null
  },

  text(): { text: string; html?: string; length: number } | null {
    const iframe = document.querySelector<HTMLIFrameElement>(".docs-texteventtarget-iframe")
    if (!iframe) return null
    try {
      const doc = iframe.contentDocument
      if (!doc) return null
      const textbox = doc.querySelector<HTMLElement>('[role=textbox]') || doc.querySelector<HTMLElement>('[contenteditable]')
      if (!textbox) return null
      const text = safeText(textbox).trim()
      return { text, length: text.length }
    } catch {
      return null
    }
  },

  async render(id: string): Promise<SceneRenderResult | null> {
    const slide = document.getElementById(id) as SVGGElement | null
    if (!slide) return null
    const img = slide.querySelector("image") as SVGImageElement | null
    if (!img) return null
    const href = img.getAttribute("xlink:href") || img.getAttribute("href")
    if (!href) return null
    try {
      const resp = await fetch(href)
      const blob = await resp.blob()
      const bitmap = await createImageBitmap(blob)
      const canvas = document.createElement("canvas")
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const ctx = canvas.getContext("2d")
      if (!ctx) return null
      ctx.drawImage(bitmap, 0, 0)
      const dataUrl = canvas.toDataURL("image/png")
      return { id, width: bitmap.width, height: bitmap.height, dataUrl, format: "png" }
    } catch {
      return null
    }
  },

  describe() {
    return {
      name: "google-slides",
      capabilities: ["list", "resolve", "selected", "slides", "slideCurrent", "slideGoto", "notes", "render", "text", "trustedInput"],
      strategies: ["profile:google-slides", "filmstrip-svg", "hash-navigation", "notes-dom"],
      geometryAddressable: true,
      focusAddressable: true,
      textWritable: false,
      modelProbe: false,
      trustedInput: true,
      notes: ["Slide navigation uses the URL hash/page-id model rather than synthetic thumbnail clicks"]
    }
  }
}
