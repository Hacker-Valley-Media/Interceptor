# RecordAndReplay

You are learning a real user workflow (or replaying one) instead of rediscovering it via reads and acts. Use this when:
- The user just demonstrated something and you need to repeat it programmatically
- A workflow is complex enough that learning by observation beats step-by-step interaction
- You need a replay plan to hand off to another agent or save for regression testing

## Command Budget

This workflow should complete in **4 commands**. The user's real-time demo is NOT a command — it consumes 0 of your budget.

1. `interceptor monitor start --instruction "..."` → 1 command
2. (User demonstrates the flow in real time. **You do nothing.** Do not issue `act` / `click` / `type` / `read` calls during recording — synthetic events injected during recording pollute the trace and you'll capture your own actions instead of the user's.)
3. `interceptor monitor stop` → 1 command
4. `interceptor monitor export <sid> --plan` → 1 command
5. (Optional) 1 command to kick off a replay action (e.g. `interceptor batch '[...]'` or the first `interceptor act` of the replay) → 1 command

If you're tempted to run `monitor status` or `monitor tail` mid-recording, don't — they consume command budget for no new information. Tail is for debugging an orphaned session, not for normal flows.

## Record

1. **Start the session.** Optionally include an instruction so the export carries the user's intent.
   ```bash
   interceptor monitor start --instruction "Watch how the user completes checkout"
   ```

2. **Hand control to the user.** Tell them they can drive the page normally now. Do NOT issue `act` / `click` / `type` calls during recording — the monitor records *real* events, and injecting synthetic events pollutes the trace.

3. **Watch progress.**
   ```bash
   interceptor monitor status                       # Active sessions + counts
   interceptor monitor tail <sid>                   # Live pretty stream
   interceptor monitor tail <sid> --raw             # Raw JSONL
   ```

4. **Stop when the flow is complete.**
   ```bash
   interceptor monitor stop
   ```
   Or pause/resume if the user needs to interrupt:
   ```bash
   interceptor monitor pause <sid>
   interceptor monitor resume <sid>
   ```

## Export

After stop, choose the right export shape for your goal:

```bash
interceptor monitor export <sid>                   # Aligned-text default, human-readable
interceptor monitor export <sid> --plan            # Replay-plan (highest-value artifact)
interceptor monitor export <sid> --with-bodies     # Include request/response bodies
interceptor monitor export <sid> --json            # Raw JSONL (for piping into a script — not for your own context)
```

**The `--plan` export is the most useful artifact.** It collapses raw events into the minimum steps needed to reproduce the flow — selectors, values, waits — without the noise of mousemove tracks and intermediate keystrokes.

## Replay

Check for a saved macro first: `interceptor macro list`. A macro is a replay plan kept by name, so a flow the user already demonstrated is one command instead of a rediscovery.

Save a plan you just exported as a macro, then replay it:

```bash
interceptor macro save sort-newest <sid>           # <sid> optional: defaults to the newest stopped session
interceptor macro list                             # name, start site, steps, saved date
interceptor macro show sort-newest                 # the plan text, with header comments
interceptor macro run sort-newest                  # opens the recorded start URL in your tab group
interceptor macro run sort-newest --url https://example.com/g/other   # same steps on another page
interceptor macro run sort-newest --here           # skip the opening tab; act on the current target tab
```

- A macro is the `--plan` text behind header comments (name, start URL, source session, saved date) in `~/.interceptor/macros/<name>.plan` (`INTERCEPTOR_MACROS_DIR` overrides the folder). Names use a-z, 0-9 and hyphens, 1 to 64 characters. `macro save` will not overwrite a name without `--force`.
- `macro run` plays the file through the same engine as `interceptor run`: a failed step stops the run and names its line (`--keep-going` continues). `--context`, `--group` and `--tab` apply as for any command.
- `macro pause|resume|stop [<runId>]` take effect between steps; the step in flight finishes. `macro status` lists runs; a run is registered with the daemon, so any client of the daemon steers the same one.
- A click that loaded a new page is recorded as `navigate "<recorded URL>"`, which replays to the recorded page, not the one `--url` or `--here` chose. `macro run` with either flag prints a warning naming each such line on stderr, and a run started from the extension carries the same warnings on its reply and status row; edit those lines (`macro show`) or leave link-driven flows to an agent.
- A step on an element with no accessible name is recorded as a ref (`click "e3"`), which can match a different element on replay. `macro run` refuses such a macro and names the line; edit it (`macro show`) to a `role:name` target first, and put an `interceptor read` line before the edited step, because a `role:name` target only matches elements a read registered on the page.
- Replay skips scrolling, focus and hover, and a step that clicks a page-specific title will not carry over to other pages. Read the page after the macro for anything it does not capture; loop over many pages by running the macro with `--url` for each.
- Review a plan before trusting it: typed text is saved as plain text, and password fields become `TODO` lines you must fill in.

A plan can still be read as a checklist and sent with `interceptor batch '[...]'`, or handed to another agent as a file.

## When NOT to record

- **Single-action tasks.** Just run the action directly.
- **Plain page reads.** `read` and `inspect` are cheaper.
- **Network-only investigations.** Use `net log` and `net headers`; record is for *interaction*, not just observation.

## Pitfalls

- **Recording during automation.** Synthetic events injected by `act` *do* land in the monitor stream, but they're noise — you'll capture your own actions, not the user's. Start recording first, then hand off.
- **Forgetting to stop.** Sessions auto-stop after 24 hours; before that, they accumulate events. If you see runaway counts in `monitor status`, stop the orphaned session.
- **Re-using a session id.** Each `monitor start` gets a fresh `sid`. Don't try to "resume" by reusing a stopped session id — use `monitor resume` only if the session is `paused`, not `stopped`.

## Output format

When the user asked you to "watch them do X":
- Confirm recording started (the `sid`)
- Stay quiet during the flow
- After they say "done", stop and export `--plan`
- Return the plan inline or as a path, depending on length

More detail on session lifecycle, cross-tab/focus-follow behavior, and replay-plan generation: [`../references/monitor-and-replay.md`](../references/monitor-and-replay.md).
