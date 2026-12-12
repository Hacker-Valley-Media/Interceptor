import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// probeContexts gives up after its timeout. It must also close its socket then:
// an open socket keeps the process alive, so a daemon that accepts and never
// answers would keep `contexts open` running after it reported the failure.
const root = mkdtempSync(join(tmpdir(), "probe-contexts-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

test.skipIf(process.platform === "win32")("a probe the daemon never answers ends, and the process can exit", async () => {
  const sock = join(root, "silent.sock")
  const clients: Socket[] = []
  let closed = 0
  const server = createServer((c) => { clients.push(c); c.on("close", () => { closed++ }) }) // accepts, never replies
  await new Promise<void>((r) => server.listen(sock, r))
  const script = join(root, "probe.ts")
  writeFileSync(script, [
    `import { probeContexts } from ${JSON.stringify(resolve(import.meta.dir, "../cli/transport.ts"))}`,
    `console.log(JSON.stringify(await probeContexts(200)))`,
  ].join("\n"))
  try {
    const child = Bun.spawn(["bun", script], { env: { ...process.env, INTERCEPTOR_SOCKET_PATH: sock }, stdout: "pipe" })
    const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(5_000).then(() => false)])
    if (!exited) child.kill()
    expect(exited).toBe(true)
    expect((await new Response(child.stdout).text()).trim()).toBe("null")
    expect(clients.length).toBe(1)
    await Bun.sleep(50)
    expect(closed).toBe(1)
  } finally {
    for (const c of clients) c.destroy()
    server.close()
  }
}, 10_000)
