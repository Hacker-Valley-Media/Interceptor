import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"

test("OCR sends a fresh lossless PNG to the worker and refuses undecodable input", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXmQAAAAASUVORK5CYII=", "base64")
  const imageUrl = (bytes: Buffer) => "data:image/png;base64," + bytes.toString("base64")
  const clean = imageUrl(await new Bun.Image(png).png().buffer())
  const submitted = imageUrl(Buffer.concat([png, Buffer.from("fixture metadata")]))
  const recognized: string[] = []
  let dispatch!: (msg: { target: string; type: string; dataUrl: string }, sender: object, reply: (v: any) => void) => void
  let drawn = false
  class ImageFixture {
    naturalWidth = 1
    naturalHeight = 1
    onload!: () => void
    onerror!: () => void
    set src(url: string) { if (url === submitted) this.onload(); else this.onerror() }
  }
  const { outputs } = await Bun.build({
    entrypoints: ["extension/src/offscreen.ts"], target: "browser", format: "iife",
    plugins: [{ name: "ocr-fixture", setup(build) {
      build.onResolve({ filter: /^tesseract\.js$/ }, () => ({ path: "worker", namespace: "fixture" }))
      build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: "export const createWorker = async () => ({recognize: globalThis.recognize})", loader: "js",
      }))
    } }],
  })
  runInNewContext(await outputs[0].text(), {
    chrome: { runtime: { getURL: (s: string) => s, onMessage: { addListener: (f: typeof dispatch) => { dispatch = f } } } },
    Image: ImageFixture,
    document: { createElement: (tag: string) => {
      expect(tag).toBe("canvas")
      return { width: 0, height: 0, getContext: () => ({ drawImage: (img: ImageFixture, x: number, y: number) => {
        expect([img instanceof ImageFixture, x, y]).toEqual([true, 0, 0]); drawn = true
      } }), toDataURL(type: string) {
        expect([this.width, this.height, type, drawn]).toEqual([1, 1, "image/png", true])
        return clean
      } }
    } },
    recognize: async (value: string) => { recognized.push(value); return { data: { text: "OK", confidence: 100 } } },
  })
  const run = (dataUrl: string) => new Promise<any>(resolve => dispatch({ target: "offscreen", type: "ocr", dataUrl }, {}, resolve))
  expect(await run(submitted)).toMatchObject({ success: true, data: { text: "OK" } })
  expect(await run("data:image/png;base64,YmFk")).toMatchObject({ success: false })
  expect(await run("data:text/plain,fixture")).toMatchObject({ success: false })
  expect(recognized).toEqual([clean])
  expect(clean).not.toBe(submitted)
})
