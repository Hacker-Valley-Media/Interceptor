---
author: agent
generated_by: Gemini 4 Neon (Antigravity / Maestro)
created: 2026-11-27
status: final
reviewed: false
source: moved verbatim from this repo's AGENTS.md on 2026-11-27 to keep it under the 24,000-byte limit
---

# Recovery: Safari

## Recovery Reflexes

- Safari missing from `contexts` → confirm the notarized Safari extension is enabled in Safari Settings and the daemon is running. Enabling is a protected user-present action (Safari may request Touch ID/password); do not automate or bypass that approval. Do not route Safari page work through WIR or `safaridriver` as a substitute.
- Safari shows duplicate Interceptor rows or fresh pages intermittently lack content scripts → run `pluginkit -m -A -D -v -i com.interceptor.safari.Extension` and require exactly one installed appex. Install the current Safari pkg to recoverably move identifier-verified legacy `.InterceptorSafari-*.noindex` backups out of `/Applications`; merely unregistering a backup is temporary because LaunchServices can rediscover it.
- Safari command returned "context 'safari' not found" mid-flow → Safari suspends its MV3 background worker aggressively when idle; the context drops and self-heals on the next activity. This is expected, not a hard failure: the context returns on the next Safari activity. Re-issuing the command does not wake the worker, and a retry before the context is back fails with the same error, so check `interceptor contexts` before retrying. For multi-step Safari flows, tolerate one transient drop per step rather than aborting.
- `interceptor headers add <name> <value> --context safari` rejected a name as "not recognized" → Safari's `declarativeNetRequest` only modifies a known set of standard request headers; arbitrary `X-…` names are refused at rule registration. Use a recognized header; `interceptor override` cannot set request headers (it rewrites query parameters and answers or delays requests). In-lane `eval` on Safari usually succeeds even on strict-CSP pages, so the `interceptor macos intent dispatch --bundle com.apple.Safari` "do JavaScript" fallback is rarely needed — and it requires the user's one-time Safari → Settings → Advanced → "Show features for web developers" → Developer → "Allow JavaScript from Apple Events" toggle.
- `interceptor reload --context safari` is refused: Safari does not start the extension again after a reload. New extension code comes with the Interceptor Safari package; install it, then quit and reopen Safari.
- If `eval --main` reports that the CSP retry is unavailable in Safari, the command returned the page's original error. The tab kept its current state.
