// How the installers restart the helper's LaunchAgent. The shipped shell text runs against a
// stand-in launchctl that keeps the state of one job and writes down every call. Nothing here
// reaches the real launchctl, and no process is signalled: kill, pgrep and pkill are stand-ins too.
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { captureShell } from "./helpers/shell-capture"

setDefaultTimeout(30_000) // the scripts start a few processes of their own, which is slow on a busy Mac

const read = (path: string) => readFileSync(resolve(import.meta.dir, "..", path), "utf8")
const REAL = /\/bin\/launchctl/g

// The job lives in a file, because the scripts ask about it from subshells: `job_pid` is its process (4000 is
// the old helper, 5001 and up are new ones and run the installed file), `job_leaving` counts down the prints that still find it after
// bootout, `stray` is a helper that launchd does not run. No stand-in starts a process, so a busy Mac is no
// problem. Unset, SECONDS is a plain variable that only `sleep` moves, which makes every wait exact.
const STAND_IN = `
set -euo pipefail
unset SECONDS; SECONDS=0
note() { printf '%s\\n' "$*" >>"$CALLS"; }
load() { . "$RUN_DIR/job"; }
save() { printf 'job_loaded=%s job_leaving=%s job_pid=%s launches=%s stray=%s\\n' "$job_loaded" "$job_leaving" "$job_pid" "$launches" "$stray" >"$RUN_DIR/job"; }
start_new() { launches=$((launches + 1)); job_pid=$((5000 + launches)); note "launched $job_pid"; }
job_loaded=1; job_leaving=; job_pid=4000; launches=0; stray=$STRAY; asuser=0; save
launchctl() {
  if [[ "$1" == asuser ]]; then shift 3; asuser=1; launchctl "$@"; local status=$?; asuser=0; return $status; fi
  note "$*"; load
  case "$1" in
    print)
      if [[ -n "$job_leaving" ]]; then
        job_leaving=$((job_leaving - 1))
        if [[ $job_leaving -lt 0 ]]; then
          job_loaded=0; job_pid=; job_leaving=
          if [[ "$RELOAD" == wait ]]; then note "a daemon loaded the job"; job_loaded=1; start_new; fi
        fi
        save
      fi
      [[ $job_loaded == 1 ]] || return 113
      if [[ -n "$job_leaving" ]]; then printf '\\tstate = SIGTERMed\\n'; elif [[ -n "$job_pid" ]]; then printf '\\tstate = running\\n'; else printf '\\tstate = not running\\n'; fi
      [[ -z "$job_pid" ]] || printf '\\tpid = %s\\n\\t\\tstate = active\\n' "$job_pid";;
    bootout)
      [[ $job_loaded == 1 ]] || return 3
      [[ $RESPAWNED != 1 ]] || job_pid=4001
      if [[ $BOOTOUT_FAILS == 1 ]]; then return 1; fi
      job_leaving=$PRINTS_UNTIL_GONE; save;;
    bootstrap)
      if [[ "$RELOAD" == bootstrap && $job_loaded == 0 ]]; then note "a daemon loaded the job"; job_loaded=1; start_new; save; fi
      if [[ $job_loaded == 1 || ( $ONLY_ASUSER == 1 && $asuser == 0 ) ]]; then echo "Bootstrap failed: 5: Input/output error" >&2; return 5; fi
      job_loaded=1; job_leaving=; start_new; save;;
    kickstart)
      [[ $job_loaded == 1 ]] || return 113
      if [[ -z "$job_pid" || "$2" == -k ]]; then start_new; save; fi;;
  esac
}
sleep() { SECONDS=$((SECONDS + 1)); }
`

type Options = { printsUntilGone?: number; onlyAsuser?: boolean; reload?: "wait" | "cleanup" | "bootstrap"; respawned?: boolean; bootoutFails?: boolean; stray?: boolean }
function run(shell: string, opts: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "interceptor-launchagent-"))
  try {
    const result = captureShell("/bin/bash", ["-s"], {
      input: `RUN_DIR='${dir}'; CALLS="$RUN_DIR/calls"; INSTALL_LOG_PATH="$RUN_DIR/install.log"
PRINTS_UNTIL_GONE=${opts.printsUntilGone ?? 0}; ONLY_ASUSER=${opts.onlyAsuser ? 1 : 0}; RELOAD=${opts.reload ?? "none"}
RESPAWNED=${opts.respawned ? 1 : 0}; BOOTOUT_FAILS=${opts.bootoutFails ? 1 : 0}; STRAY=${opts.stray ? 4242 : ""}
: >"$CALLS"; : >"$INSTALL_LOG_PATH"
trap 'echo "$SECONDS" >"$RUN_DIR/waited"' EXIT
${STAND_IN}
${shell}`,
      timeout: 20_000,
    })
    const read = (name: string) => readFileSync(join(dir, name), "utf8")
    const calls = read("calls").trim().split("\n"), job = read("job")
    return {
      status: result.status, stderr: result.stderr, calls, log: read("install.log"), waited: Number(read("waited")),
      launches: Number(/launches=(\d+)/.exec(job)?.[1]), running: /job_pid=(\d*)/.exec(job)?.[1],
      stopped: calls.filter(call => /^kill (?!-0)/.test(call)).map(call => call.split(" ").at(-1)),
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const SERVICE = "gui/501/com.interceptor.bridge"
const verbs = (calls: string[]) => calls.map(call => call.split(" ")[0])

describe("Full package postinstall", () => {
  const script = read("scripts/release/postinstall-full")
  const functions = [...script.matchAll(/^(\w+)\(\) \{\n[\s\S]*?\n\}\n/gm)].filter(m => /bridge/.test(m[1])).map(m => m[0]).join("\n")
  const start = script.indexOf('\nif [[ -n "$TARGET_UID" && -f "$LAUNCH_AGENT_PATH" ]]; then\n')
  const block = script.slice(start, script.indexOf("\nfi\n", start) + 4)
  // The process list has the job's helper, whichever that is, and a stray one that launchd does not run.
  const shell = `
TARGET_UID=501; TARGET_USER=fixture; LAUNCH_AGENT_PATH="$INSTALL_LOG_PATH"
BRIDGE_PID_PATH="$RUN_DIR/none"; BRIDGE_SOCKET_PATH="$RUN_DIR/none"; LEGACY_BRIDGE_PID_PATH="$RUN_DIR/old-pid"; LEGACY_BRIDGE_SOCKET_PATH="$RUN_DIR/old-sock"
log_install() { printf '%s\\n' "$*" >>"$INSTALL_LOG_PATH"; }
sudo() { printf '%s\\n' "$RUN_DIR"; }
: >"$RUN_DIR/interceptor-bridge.lock"
take_lock() { note "lock $*"; [[ "$(uname)" != Darwin ]] || /usr/bin/lockf "$@"; }
pgrep() {
  load
  if [[ "$RELOAD" == cleanup && $job_loaded == 0 ]]; then note "a daemon loaded the job"; job_loaded=1; start_new; save; fi
  [[ -n "$job_pid$stray" ]] || return 1
  printf '%s\\n' $job_pid $stray
}
kill() {
  local target="\${@: -1}"
  load
  if [[ "$1" == -0 ]]; then [[ "$target" == "$job_pid" || "$target" == "$stray" ]]; return; fi
  note "kill $*"
  if [[ "$target" == "$stray" ]]; then stray=; elif [[ "$target" == "$job_pid" ]]; then job_pid=; fi
  save
}
pkill() { load; local target; for target in $job_pid $stray; do kill -KILL "$target"; done; }
stat() { echo 900; }
lsof() { local pid="$5"; printf 'p%s\\nftxt\\ni%s\\nftxt\\ni77\\n' "$pid" $((pid > 5000 ? 900 : 100)); }
ps() { echo /Applications/interceptor-bridge.app/Contents/MacOS/interceptor-bridge; }
rm() { note "removed the runtime files"; note "rm $*"; }
${functions.replace("/usr/bin/lockf", "take_lock")}${block}`.replace(REAL, "launchctl").replace("/usr/sbin/lsof", "lsof")

  test("the shipped block was found and has no real launchctl left in it", () => {
    expect(start).toBeGreaterThan(0)
    expect(functions).toContain("refresh_interceptor_bridge()")
    expect(functions).toContain("bootstrap_bridge_launchagent()")
    expect(shell).not.toContain("/bin/launchctl")
    // The new helper is known by this file, so it has to be the one the job runs.
    const program = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)</.exec(read("scripts/release/com.interceptor.bridge.plist"))![1]
    expect(shell).toContain(`stat -f %i ${program} `)
  })

  test("the new helper is started once: no kickstart -k", () => {
    const { calls, status, log, launches, running } = run(shell)
    expect(status).toBe(0)
    expect(calls.filter(call => call.startsWith("bootstrap"))).toHaveLength(1)
    expect(calls.filter(call => call.startsWith("kickstart"))).toEqual([`kickstart ${SERVICE}`])
    expect(calls.at(-1)).toBe(`kickstart ${SERVICE}`)
    expect([launches, running]).toEqual([1, "5001"])
    expect(log).not.toContain("WARN")
  })

  test("bootout comes before anything is stopped, and bootstrap waits until launchd has dropped the job", () => {
    const { calls, log, launches, stopped } = run(shell, { printsUntilGone: 6, stray: true })
    const at = (verb: string) => verbs(calls).indexOf(verb)
    expect(at("bootout")).toBeLessThan(at("kill"))
    expect(at("kill")).toBeLessThan(at("bootstrap"))
    expect(calls.filter(call => call.startsWith("bootstrap"))).toHaveLength(1)
    expect([launches, stopped]).toEqual([1, ["4242"]])
    expect(log).not.toContain("WARN")
  })

  test("a job that never goes away is waited for about 7 s, then the install goes on", () => {
    const { calls, status, log, waited } = run(shell, { printsUntilGone: 1000 })
    expect(status).toBe(0)
    expect(waited).toBe(7)
    expect(log).toContain("still lists")
    expect(calls.filter(call => !call.startsWith("launched")).at(-1)).toBe(`kickstart ${SERVICE}`)
  })

  // The new files are in place before this script runs, so what a daemon starts here is the new helper.
  for (const [when, reload] of [["while the script waits for the old job", "wait"], ["while leftovers are being stopped", "cleanup"]] as const) {
    test(`a daemon that loads the job ${when} ends in one launch`, () => {
      const { calls, status, log, launches, running, stopped, waited } = run(shell, { printsUntilGone: 3, reload, stray: true })
      expect(status).toBe(0)
      expect(calls).toContain("a daemon loaded the job")
      expect([launches, running]).toEqual([1, "5001"])
      expect(stopped).toEqual(["4242"]) // launchd does not run that one, so it still has to go
      expect(calls).not.toContain("removed the runtime files") // the new helper's own by now
      expect(waited).toBeLessThan(6)
      expect(log).not.toContain("WARN")
    })
  }

  test("a daemon that loads the job just before bootstrap ends in one launch", () => {
    const { calls, status, log, launches, running } = run(shell, { printsUntilGone: 3, reload: "bootstrap" })
    expect(status).toBe(0)
    expect(calls).toContain("a daemon loaded the job")
    expect([launches, running]).toEqual([1, "5001"])
    expect(log).not.toContain("next login")
  })

  // The files are in place a moment before this script runs, and a daemon that finds no helper starts one at once.
  test("a helper that a daemon started before the script looked is kept: no bootout, one launch", () => {
    const { calls, status, log, launches, running, stopped, waited } = run(`job_loaded=1; start_new; save\n${shell}`, { stray: true })
    expect(status).toBe(0)
    expect([launches, running]).toEqual([1, "5001"])
    expect(calls.some(call => call.startsWith("bootout"))).toBe(false)
    expect(stopped).toEqual(["4242"])
    expect(calls).not.toContain("removed the runtime files")
    expect(waited).toBeLessThan(3)
    expect(log).not.toContain("WARN")
  })

  test("a first install, with no job and no helper, starts it once", () => {
    const { calls, status, launches, running, stopped } = run(`job_loaded=0; job_pid=; save\n${shell}`)
    expect(status).toBe(0)
    expect([launches, running, stopped]).toEqual([1, "5001", []])
    expect(calls.at(-1)).toBe(`kickstart ${SERVICE}`)
  })

  test("only a helper that was killed has its files removed: a stopped one has done that, and the ones there are the new helper's", () => {
    const legacy = "rm -f old-pid old-sock /tmp/interceptor-bridge.lock", removed = (shell: string) => run(shell).calls.filter(call => call.startsWith("rm ")).map(call => call.replace(/\S*\/interceptor-launchagent-\w+\//g, ""))
    expect(removed(shell)).toEqual([legacy])
    expect(removed(`echo 4000 >"$RUN_DIR/interceptor-bridge.pid"\n${shell}`)).toEqual([legacy, "rm -f interceptor-bridge.pid interceptor-bridge.sock"])
    // It starts right after the script found none.
    expect(removed(shell.replace(/(refresh_interceptor_bridge\(\) \{[\s\S]*?\[\[ -z "\$\(new_bridge_pid\)" \]\] \|\| return 0\n)/, '$1  start_new; save; echo "$job_pid" >"$RUN_DIR/interceptor-bridge.pid"\n'))).toEqual([legacy])
  })

  test("cleanup leaves both paths alone while the replacement holds the lifecycle lock", () => {
    const busy = shell.replace("pgrep() {", `echo 4000 >"$RUN_DIR/interceptor-bridge.pid"
pgrep() {`).replace("take_lock -s", "busy_lock -s")
    const r = run(`busy_lock() { note "lock busy"; return 75; }\n${busy}`)
    expect(r.status).toBe(0)
    expect(r.calls).toContain("lock busy")
    expect(r.calls.some(line => line.startsWith("rm ") && line.includes("interceptor-bridge.pid"))).toBe(false)
    expect(r.running).toBe("5001")
  })

  test("without lsof the helper is still replaced and started", () => {
    const { status, launches, running } = run(shell.replace("lsof() {", "lsof() { return 127; }\nunused() {"))
    expect(status).toBe(0)
    expect([launches, running]).toEqual([1, "5001"])
  })

  test("the old helper is not taken for the new one: respawned just before bootout, or never unloaded", () => {
    const respawned = run(shell, { printsUntilGone: 6, respawned: true })
    expect(respawned.calls.filter(call => call.startsWith("bootstrap"))).toHaveLength(1)
    expect([respawned.launches, respawned.running]).toEqual([1, "5001"])

    const kept = run(shell, { bootoutFails: true })
    expect(kept.stopped).toContain("4000")
    expect([kept.launches, kept.running]).toEqual([1, "5001"])
  })

  test("a direct bootstrap that is refused is tried as the user", () => {
    const { calls, log, launches } = run(shell, { onlyAsuser: true })
    expect(calls.filter(call => call.startsWith("bootstrap"))).toHaveLength(2)
    expect(calls.at(-1)).toBe(`kickstart ${SERVICE}`)
    expect(launches).toBe(1)
    expect(log).not.toContain("next login")
  })
})

// Never run the whole script here: it also stops the helper named in the real user's pid file.
describe("source checkout install-bridge.sh", () => {
  const script = read("scripts/install-bridge.sh")
  const firstCall = /\nunload_launchagent\n/
  const loading = script.indexOf('echo "==> Loading LaunchAgent..."')
  const unload = script.slice(script.lastIndexOf("\nfi\n", script.indexOf("\nunload_launchagent() {")) + 4, script.indexOf("\n# The bridge keeps its pid/socket"))
  const load = script.slice(loading, script.indexOf('\necho ""', loading))
  const steps = `PLIST_NAME=com.interceptor.bridge; PLIST_DST="$RUN_DIR/job.plist"; id() { echo 501; }\n${unload}\n${load}\n`

  test("both steps were found, and the job is unloaded before the files are replaced", () => {
    expect(unload).toContain("bootout")
    expect(load).toContain("launchctl bootstrap")
    expect(script.search(firstCall)).toBeGreaterThan(0)
    expect(script.search(firstCall)).toBeLessThan(script.indexOf('rm -rf "$BUNDLE_INSTALL_DIR"'))
    expect(script).not.toContain("kickstart -k")
  })

  test("bootstrap waits until launchd has dropped the job", () => {
    const { calls, status, launches } = run(steps, { printsUntilGone: 6 })
    expect(status).toBe(0)
    expect(calls.filter(call => /^(bootout|bootstrap|launched)/.test(call)).map(call => call.split(" ")[0])).toEqual(["bootout", "bootstrap", "launched"])
    expect(launches).toBe(1)
  })

  test("a daemon that loads the job while the last step waits ends in one launch", () => {
    // Only the last step: by then the new files are in place.
    const { status, stderr, launches, running, waited } = run(steps.replace(firstCall, "\n"), { printsUntilGone: 3, reload: "wait" })
    expect(stderr).toBe("")
    expect(status).toBe(0)
    expect([launches, running]).toEqual([1, "5001"])
    expect(waited).toBeLessThan(6)
  })

  test("a daemon that loads the job just before bootstrap ends in one launch, and a refused bootstrap is no failure then", () => {
    const { calls, status, launches, running } = run(steps, { printsUntilGone: 3, reload: "bootstrap" })
    expect(calls).toContain("a daemon loaded the job")
    expect(status).toBe(0)
    expect([launches, running]).toEqual([1, "5001"])
  })

  test("a job that cannot be unloaded still fails out loud", () => {
    const { status, stderr, running } = run(steps, { bootoutFails: true })
    expect(status).not.toBe(0)
    expect(stderr).toContain("Bootstrap failed")
    expect(running).toBe("4000")
  })

  test("a job a daemon loaded while the files were being replaced is started again on the new ones", () => {
    const { calls, status, running } = run(steps, { printsUntilGone: 3, reload: "wait" })
    expect(status).toBe(0)
    expect(calls.filter(call => call.startsWith("bootout"))).toHaveLength(2)
    expect(running).toBe("5002")
  })

  test("nothing is unloaded when no job is there", () => {
    const { calls, status, launches } = run(`job_loaded=0; job_pid=; save\n${steps}`)
    expect(status).toBe(0)
    expect(calls.some(call => call.startsWith("bootout"))).toBe(false)
    expect(launches).toBe(1)
  })
})
