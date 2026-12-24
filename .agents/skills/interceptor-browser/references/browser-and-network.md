# Browser And Network

## Prefer the high-yield path

1. Run `interceptor open "<url>"`.
2. Read the returned tree and text.
3. Use `interceptor act <ref>` or `interceptor act <ref> "<value>"`.
4. Use `interceptor inspect` when the page is an SPA or hides the real data behind API calls.

Before assuming browser control is available:

- Run `interceptor status`.
- If `tab_create` or `open` times out, confirm the browser is open with the Interceptor extension actually loaded in the active profile.
- A healthy packaged install can still fail browser commands if the extension is missing or the wrong browser profile is active.

## Use the right read surface

- Use `open`, `read`, and `inspect` first.
- Use `tree --filter all` when headings or landmarks matter.
- Use `find "<query>" --role <role>` to rediscover controls after refs go stale.
- Use `text <ref>` or `html <ref>` when only one subtree matters.
- Use `diff` and `state` when the page changes subtly.

## Extract SPA data without CDP

```bash
interceptor open "https://app.example.com/dashboard"
interceptor inspect --filter api
interceptor net headers --filter api
interceptor net log --filter api --limit 20
```

- Read passive `net log` first. It records fetch/XHR automatically in every frame, including cross-site frames. It keeps bounded text bodies such as JSON and SVG. For `application/octet-stream` and `binary/octet-stream`, it also keeps complete text that looks like a JSON object, JSON array or React Flight stream within the text budget. Other binary bodies stay empty with `truncated: true`. Document and script loads observed by the browser carry `"source": "webrequest"` with no body. Workers' requests are not captured.
- Read `net headers` when CSRF or auth headers matter.
- Use `override "*pattern*" key=value` to change pagination or filters before the page sends the request.
- Use `override "*pattern*" --status <code> [--body <text>]` or `--delay <ms>` to change what the page receives; set it after the page has loaded.
- Run `override clear` after the workflow so later tasks are not contaminated.

## Save one binary response

Run this in a separate terminal using the same group and context as the tab. Wait for `Capture ready` on stderr, then trigger the request in that tab.

```bash
interceptor net capture --group render --tab 123 --filter /download --mime 'audio/*' --out /tmp/take.wav
```

- Specify at least one of `--filter` (case-sensitive substring of the final URL, up to 4096 characters), `--domain` (exact hostname without port) or `--mime` (for example `application/zip` or `audio/*`). All supplied selectors must match.
- The command waits for one successful binary fetch or XHR with a Blob or ArrayBuffer in the current top document. It uses the original response, including a POST. HTTP 206 gives you just that range. Native media loads, child frames, workers, opaque responses, local overrides and past traffic are outside this command.
- Match the URL as encoded by the browser, including `%20` for a space and omitting fragments. Eligible types include audio, video, raster images, PDF, ZIP (`application/zip`) and octet streams, even when the passive log recognizes structured text. Missing types and unknown application subtypes do not qualify.
- A selected fetch reads a clone. If the page cancels or stops reading, the browser can keep bytes queued for its branch until the capture ends. Interrupt the CLI to cancel its copy. After a forced process kill, the browser releases its slot at the original deadline.
- The parent directory must exist and support hard links. Use a private volume with ownership enabled. The CLI requests mode 0600 and refuses an existing filename. Treat the saved bytes as untrusted. The result includes the path, size, SHA-256, MIME type, HTTP status and source. Saving a file does not add its bytes to logs, HAR or monitor exports.
- `--max-bytes` defaults to 67108864 (64 MiB), maximum 134217728. `--timeout` covers the wait and transfer in milliseconds, default 30000 and maximum 120000. Navigation, interruption or an oversized response ends the capture. For a Blob the page still holds, use `save`.
- Over MCP this file write requires the exec tier.

## Handle long-lived or streaming pages

- Use `sse streams`, `sse log`, and `sse tail` for `text/event-stream` traffic.
- Use `net page-comm log` for WebSocket, Beacon, and BroadcastChannel activity.
  Use `net monitor on --reload` first when startup sockets must be covered from
  the beginning of the document.
- Use `wait-stable` only when the DOM should settle. Avoid it as a blind delay on continuously streaming pages.

## Use page-world code sparingly

- Use `eval --main` only when the structured command surface is not enough.
- On strict-CSP sites, the first `eval --main` attempt may trigger an automatic reload/retry path before succeeding.
- Prefer staged injections over one giant payload when cooking or building page overlays.


## Avoid common mistakes

- Avoid screenshots when tree, text, inspect, or scene data can answer the question.
- Avoid CDP commands unless the user explicitly needs debugger-backed interception.
- Avoid acting outside the interceptor tab group unless `--any-tab` is intentional.
- For anything outside the page (native dialogs, browser chrome, OS notifications, other apps), switch to the `interceptor-macos` skill — the browser surface cannot see those targets. <!-- os:darwin -->
- For anything outside the page (native dialogs, browser chrome, OS notifications, other apps), switch to the `interceptor-desktop` skill — the browser surface cannot see those targets. <!-- os:win32,linux -->
