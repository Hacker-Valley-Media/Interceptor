// Loaded before a program of this repo starts, so that a test about a run that slept takes no 31 seconds.
// A daemon's clock goes on by 31 seconds with each SIGUSR2. The first `click` that has ASLEEP_MARK goes to sleep, with the
// run that started it, before it has sent anything; both process ids are in the file of that name.
import { existsSync, writeFileSync } from "node:fs"

const now = Date.now
let slept = 0
Date.now = () => now() + slept
if (process.argv.includes("--standalone")) process.on("SIGUSR2", () => { slept += 31_000 })

const mark = process.env.ASLEEP_MARK
if (mark && process.argv.includes("click") && !existsSync(mark)) {
  writeFileSync(mark, `${process.ppid} ${process.pid}`)
  for (const pid of [process.ppid, process.pid]) process.kill(pid, "SIGSTOP")
}
