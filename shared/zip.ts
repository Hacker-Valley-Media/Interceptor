/**
 * shared/zip.ts: one kind of zip, written and read back.
 *
 * Files are stored, not compressed: pictures and video are compressed already. The reader takes only
 * what the writer makes: it walks the files from the first byte and rebuilds the list at the end, which
 * must match byte for byte. So nothing can hide between files or be listed under a second name.
 */
import { randomBytes } from "node:crypto"
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs"

type Packed = { name: Buffer; time: number; crc: number; size: number; at: number }

const LIMIT = 0xffffffff // sizes and offsets are 32 bits
const mark = (n: number): Buffer => Buffer.from([0x50, 0x4b, n, n + 1])

/** The 26 bytes a file's own header and its row in the list share. */
function facts(e: Packed): Buffer {
  const b = Buffer.alloc(26) // zero where not set: method 0 (stored), no extra field
  b.writeUInt16LE(20, 0)
  b.writeUInt16LE(0x0800, 2) // names are UTF-8
  b.writeUInt32LE(e.time, 6)
  b.writeUInt32LE(e.crc, 10)
  b.writeUInt32LE(e.size, 14)
  b.writeUInt32LE(e.size, 18)
  b.writeUInt16LE(e.name.length, 22)
  return b
}

const header = (e: Packed): Buffer => Buffer.concat([mark(3), facts(e), e.name])

/** The list of files at the end of the zip, which starts at byte `start`. */
function fileList(entries: Packed[], start: number): Buffer {
  const rows = Buffer.concat(entries.map(e => {
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(0o100644 * 0x10000, 6) // a plain file, readable once unpacked
    tail.writeUInt32LE(e.at, 10)
    return Buffer.concat([mark(1), Buffer.from([20, 3]), facts(e), tail, e.name])
  }))
  const end = Buffer.alloc(18)
  end.writeUInt16LE(entries.length, 4)
  end.writeUInt16LE(entries.length, 6)
  end.writeUInt32LE(rows.length, 8)
  end.writeUInt32LE(start, 12)
  return Buffer.concat([rows, mark(5), end])
}

function writeAll(fd: number, data: Uint8Array): void {
  for (let done = 0; done < data.length;) done += writeSync(fd, data, done)
}

/** Writes `path` (owner-only) in one step: it is there whole or not at all. */
export function writeZip(path: string, files: Array<[name: string, read: () => Uint8Array]>, when: Date): void {
  const time = (((when.getFullYear() - 1980) << 25) | ((when.getMonth() + 1) << 21) | (when.getDate() << 16)
    | (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1)) >>> 0
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`
  const fd = openSync(tmp, "wx", 0o600)
  try {
    const entries: Packed[] = []
    let at = 0
    for (const [name, read] of files) {
      const data = read()
      if (at + data.length > LIMIT - 0x100000 || files.length > 0xffff) throw new Error("too large for one zip (the limit is 4 GB)")
      const e: Packed = { name: Buffer.from(name), time, crc: Bun.hash.crc32(data), size: data.length, at }
      const head = header(e)
      writeAll(fd, head)
      writeAll(fd, data)
      entries.push(e)
      at += head.length + data.length
    }
    writeAll(fd, fileList(entries, at))
    closeSync(fd)
    renameSync(tmp, path)
  } catch (err) {
    try { closeSync(fd) } catch {}
    rmSync(tmp, { force: true })
    throw err
  }
}

const LEAVES_FOLDER = /^[a-z]:|[\\\0]|(^|\/)\.{0,2}(\/|$)/i

/** Every file in a zip that writeZip made. Nothing is unpacked to disk. Throws on any other zip. */
export function readZip(path: string): Map<string, Uint8Array> {
  const zip = readFileSync(path)
  const files = new Map<string, Uint8Array>()
  const entries: Packed[] = []
  const foreign = new Error("not a zip as Interceptor wrote it. If another program packed it again, unpack it and check the record folder inside")
  let at = 0
  while (at + 30 <= zip.length && zip.subarray(at, at + 4).equals(mark(3))) {
    const data = at + 30 + zip.readUInt16LE(at + 26)
    const e: Packed = { name: zip.subarray(at + 30, data), time: zip.readUInt32LE(at + 10), crc: zip.readUInt32LE(at + 14), size: zip.readUInt32LE(at + 18), at }
    const name = e.name.toString()
    if (LEAVES_FOLDER.test(name)) throw new Error(`refused: it holds a file named ${JSON.stringify(name)}, which points outside its own folder`)
    if (files.has(name) || !zip.subarray(at, data).equals(header(e))) throw foreign
    files.set(name, zip.subarray(data, data + e.size))
    entries.push(e)
    at = data + e.size
  }
  if (!entries.length || at > zip.length || !zip.subarray(at).equals(fileList(entries, at))) throw foreign
  return files
}
