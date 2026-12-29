# RecordAndReplay

You are learning a real user workflow (or replaying one) instead of rediscovering it via reads and acts. Use this when:
- The user just demonstrated something and you need to repeat it programmatically
- A workflow is complex enough that learning by observation beats step-by-step interaction
- You need a replay plan to hand off to another agent or save for regression testing

## Command Budget

This workflow should complete in **4 commands**. The user's real-time demo is NOT a command — it consumes 0 of your budget.

1. `interceptor monitor start --instruction "..."` → 1 command
2. (User demonstrates the flow in real time. **You do nothing.** Do not issue `act` / `click` / `type` / `read` calls during recording — synthetic events injected during recording pollute the trace and you'll capture your own actions instead of the user's.)
3. `interceptor monitor stop <sid>` → 1 command (`<sid>` is the `sessionId` that start printed)
4. `interceptor monitor export <sid> --plan` → 1 command
5. (Optional) 1 command to replay: the plan's steps as lines of one `interceptor run -` call → 1 command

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
   interceptor monitor stop <sid>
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

## A task the person shows you once

"Watch what I do and then repeat it" is four commands. The person does the task between the first and the second:

```bash
interceptor macro record start --tab front --any-tab     # the tab they are looking at; add --mic when they want to explain as they go
interceptor macro record stop                            # when they say they are done: the steps in words, and the recording's id
interceptor macro save file-expense --input 2 --done-when "Sent for approval"   # step 2's value is asked for each time
interceptor macro run file-expense --set amount=22.10
```

- Start a recording only when the person asked for it. It is their own tab, which is what `--any-tab` says. Read the steps back to them before you save.
- A list in which they chose several entries is recorded as one step to do by hand, since a run can choose only one. `macro run` refuses the macro until that step is settled.
- `run` waits for a person before a step that sends, buys, deletes, runs code or presses a control without a name. Exit code 3 names what it needs: a `--set`, or a person. Do not take the question off with `--no-ask` unless they tell you to.
- Exit code 0 with a finish text means the text was on the page. 4 means every step ran and the text was not there: read the page before you say it worked.
- **When the request goes beyond the saved inputs** ("the episode before that one"), do not bend the macro. Read it with `interceptor macro show <name>` and follow its steps yourself, changing what the request changes.

## Replay

Check for a saved macro first: `interceptor macro list`. A macro is a replay plan kept by name, so a flow the user already demonstrated is one command instead of a rediscovery.

Save a plan you just exported as a macro, then replay it:

```bash
interceptor macro save sort-newest <sid>           # <sid> is required: a stopped session, see `monitor list`
interceptor macro list                             # name, start site, steps, saved date
interceptor macro show sort-newest                 # the plan text, with header comments
interceptor macro run sort-newest                  # opens the recorded start URL in your tab group
interceptor macro run sort-newest --url https://example.com/g/other   # same steps on another page
interceptor macro run sort-newest --here           # skip the opening tab; act on the current target tab
```

- A macro is the `--plan` text behind header comments (name, start URL, source session, saved date) in `~/.interceptor/macros/<name>.plan` (`INTERCEPTOR_MACROS_DIR` overrides the folder). Names use a-z, 0-9 and hyphens, 1 to 64 characters. `macro save` will not overwrite a name without `--force`.
- `macro run` plays the file through the same engine as `interceptor run`: a failed step stops the run and names its line (`--keep-going` continues). `--context`, `--group` and `--tab` apply as for any command.
- `macro pause|resume|stop [<runId>]` take effect between steps; the step in flight finishes. A stop does not cancel a browser action already sent to the extension (a slow `eval`, a trusted click); it may still complete. `macro status` lists runs; a run is registered with the local daemon, so any process of yours that can reach it steers the same one.
- A click that loaded a new page is recorded as `navigate "<recorded URL>"`, which replays to the recorded page, not the one `--url` or `--here` chose. `macro run` with either flag prints a warning naming each such line on stderr; edit those lines (`macro show`) or leave link-driven flows to an agent.
- `click`, `dblclick`, `rightclick` and `type` with a `role:name` target find the element on the page themselves, so a replayed tab needs no `read` first. Repeated edits to one field are saved as the last value only, and runs of `wait-stable` collapse to one.
- `macro save` keeps a macro whose plan has a step that cannot be replayed as written, with one warning per line, so the file can be edited; `macro run` refuses it, naming the line and running nothing, until then. `macro save` itself refuses only a plan with no steps or one the runner cannot read back. The steps are: an element with no accessible name (recorded as a ref such as `click "e3"`, which can match a different element on replay), a masked field (password, card number) whose value was never recorded, or a step aimed at a recorded tab, group or context. Typed characters in a masked field are not recorded at all, and older recordings are cleaned when exported. `monitor export --plan | interceptor run -` stops on the same lines for a recorded plan; scripts written by hand are not checked.
- A value with a line break or other control character is written as `$'...'` (`\n`, `\r`, `\t`, `\\`, `\'`, `\xHH`), which `run` reads back exactly.
- `macro save` takes the session id: sessions do not record which context or group started them, so "the newest" could be another agent's recording. Files are owner-only and replaced atomically.
- `Ctrl-C` or a kill during a run ends the step in flight, waits for its process to exit, starts no other step and reports the run stopped; so does a second `macro stop`. A stop asked for during the last step finds nothing left to cancel, so that run ends done.
- Replay skips scrolling, focus and hover, and a step that clicks a page-specific title will not carry over to other pages. Read the page after the macro for anything it does not capture; loop over many pages by running the macro with `--url` for each.
- A typed value that starts with a dash is written as `type <target> -- "<value>"`; after `--` the command reads the rest as text, even when it spells a flag such as `--append`.
- Two macro runs cannot share one tab group, because they would share its target tab: a second `macro run` in a group that already has an active run, or on a tab that has one (`--tab`), is refused before any step, naming the first run. Give it its own `--group <label>`, or wait for or stop the first (`macro stop <runId>`).
- Review a plan before trusting it: typed text is saved as plain text. Password fields become `TODO` lines: `macro save` keeps the plan and warns with the line number in the saved file, and `macro run` refuses until that line is edited.

A plan can still be read as a checklist: re-execute it one command per line in a single `interceptor run -` call, with an `expect --text "..."` line after the step that should change the page. Or hand it to another agent as a file.

## Recording your own steps

When you are asked to record a flow that you drive yourself, run `interceptor monitor start` first and keep the `sessionId` it prints. If it refuses, the tab is already being recorded: leave that recording alone.

The steps you already know then go in one call. It ends by listing the recordings, after a failed step too, and exits with the batch's own code:

```bash
result=0
interceptor run - <<'EOF' || result=$?
act e1
act e2
EOF
interceptor monitor status || true    # your sessionId from monitor start, with the tab it is on now
(exit $result)
```

Whether or not a step failed, stop it by its id, which leaves every other recording alone. Your clicks are synthetic events, so the plan needs `--include-synthetic`:

```bash
interceptor monitor stop <session id>
interceptor monitor export <session id> --plan --include-synthetic
```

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
