// Bun's performance.now() starts separately in the CLI and daemon. Darwin's
// CLOCK_MONOTONIC (6 in <time.h>) is shared and continues while the Mac sleeps.
let readClock: ((id: number) => bigint) | undefined

export function iosHostTimeMs(): number | undefined {
  if (process.platform !== "darwin") return undefined
  if (!readClock) {
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi")
    readClock = dlopen("/usr/lib/libSystem.B.dylib", {
      clock_gettime_nsec_np: { args: [FFIType.i32], returns: FFIType.u64 },
    }).symbols.clock_gettime_nsec_np
  }
  return Number(readClock(6)) / 1e6
}
