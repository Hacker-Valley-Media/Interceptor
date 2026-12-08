// Wraps a built page-world bundle with its padded shells, in place.
// Usage: bun scripts/wrap-page-shells.ts <net|canvas> <file>
import { PAGE_SHELLS, wrapWithShells, type PageBundle } from "../extension/src/page-shells"

const [which, file] = process.argv.slice(2)
if (!file || !(which in PAGE_SHELLS)) {
  console.error("usage: bun scripts/wrap-page-shells.ts <net|canvas> <file>")
  process.exit(2)
}
await Bun.write(file, wrapWithShells(await Bun.file(file).text(), which as PageBundle))
