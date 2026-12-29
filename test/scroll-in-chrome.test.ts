// What `scroll <ref>` says about an element in a container that is moved, turned, shrunk or zoomed, against what Chrome
// itself draws there: its own hit test answers for each case. Headless, with a profile of its own that is thrown away.
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
const SCROLL = join(import.meta.dir, "..", "extension/src/content/actions/scroll.ts")

/** Runs in the page. Every container has a 20 px border, and its child is a button of 40 by 30. */
function look(inView: (el: Element) => boolean) {
  const containers: Record<string, string> = {
    plain: "", "transform": "transform:translate(10px,10px)", "transform half size": "transform:scale(.5)", "will-change opacity": "will-change:opacity",
    translate: "translate:10px 10px", "rotate 0": "rotate:0deg", "rotate 90": "rotate:90deg", "rotate 180": "rotate:180deg", scale: "scale:.5",
    "will-change translate": "will-change:translate", "will-change rotate": "will-change:rotate", "will-change scale": "will-change:scale", "will-change offset-path": "will-change:offset-path",
    "offset path": "offset-path:path('M0 0 L1 1');offset-rotate:0deg", "preserve-3d": "transform-style:preserve-3d",
    "zoom half": "zoom:.5", "zoom three quarters": "zoom:.75", "zoom double": "zoom:2", "zoom and scale": "zoom:.5;scale:2", "zoom and translate": "zoom:.5;translate:10px 10px",
    "clip margin": "overflow-clip-margin:8px;zoom:.5",
  }
  const stage = document.body.appendChild(document.createElement("div")), wrong: string[] = []
  let cases = 0, drawn = 0
  for (const around of ["", "zoom:.5", "zoom:1.5"]) for (const [name, css] of Object.entries(containers)) for (const overflow of ["hidden", "clip"]) for (const position of ["absolute", "fixed"])
    for (const top of [-60, -33, -20, 40, 190, 203]) { // above, under the border, partly in, inside, partly in, under the border below
      stage.innerHTML = `<div style="position:absolute;left:300px;top:200px;${around}"><div style="position:relative;width:200px;height:200px;border:20px solid;overflow:${overflow};${css}">
        <button style="position:${position};left:80px;top:${top}px;width:40px;height:30px;padding:0;border:0;margin:0">Go</button></div></div>`
      const button = stage.querySelector("button")!, r = button.getBoundingClientRect()
      let hit = false
      // One pixel in from the edge: Chrome rounds the point it is asked about.
      for (let i = 0; i <= 20 && !hit; i++) for (let j = 0; j <= 20 && !hit; j++) hit = document.elementFromPoint(r.left + 1 + (r.width - 2) * i / 20, r.top + 1 + (r.height - 2) * j / 20) === button
      cases++
      if (hit) drawn++
      if (inView(button) !== hit) wrong.push(`${around || "no zoom around"} | ${name} | ${overflow} | ${position} | ${top}: ${hit ? "drawn" : "not drawn"}`)
    }
  return { cases, drawn, wrong }
}

test.skipIf(process.platform !== "darwin" || !existsSync(CHROME))("scroll agrees with Chrome's own hit test in moved, turned and zoomed containers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "interceptor-scroll-chrome-"))
  try {
    const built = await Bun.build({ entrypoints: [SCROLL], format: "iife", target: "browser", plugins: [{ name: "expose", setup: b => {
      b.onLoad({ filter: /actions[\\/]scroll\.ts$/ }, async ({ path }) => ({ loader: "ts", contents: `${await Bun.file(path).text()}\n;(globalThis as any).inView = inView` }))
    } }] })
    const page = join(dir, "page.html"), script = (text: string) => `<script>${text.replaceAll("</script", "<\\/script")}</script>`
    await Bun.write(page, `<!doctype html><meta charset=utf-8><body>${script(await built.outputs[0].text())}${script(`const said = (${look})(inView); document.title = btoa(JSON.stringify(said))`)}`)
    const chrome = Bun.spawnSync([CHROME, "--headless=new", `--user-data-dir=${join(dir, "profile")}`, "--window-size=1200,900", "--no-first-run", "--disable-gpu", "--use-mock-keychain", "--dump-dom", `file://${page}`], { timeout: 45_000 })
    const said = JSON.parse(atob(/<title>(.*?)<\/title>/.exec(chrome.stdout.toString())?.[1] ?? "")) as ReturnType<typeof look>
    expect(said.wrong).toEqual([])
    expect(said.cases).toBe(1512)
    expect(said.drawn).toBeGreaterThan(400)
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}, 60_000)
