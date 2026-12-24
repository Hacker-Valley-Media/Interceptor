import { CH } from "./page-channel"
import { createBinaryCapture } from "./inject-binary"
import type { CaptureRequest } from "../../shared/net-capture"
import { claimRealm, emit, natives, on, ownString, replaceMethod, restack, stackSite, wrapApply, wrapConstruct } from "./inject-native"
import {
  CAPTURED_BODY_CAP_BYTES, SSE_STREAM_CAP_BYTES, canReadBody, capText, isBinaryContentType,
  isStructuredText, isTextContentType, mediaType, omittedBody, probeOctets, readCappedText, type CappedBody
} from "./net-capture-budget"
import { NET_LOG_SINGLE_ENTRY_MAX_BYTES } from "./net-log-budget"

// Page-world network capture, in every frame: the tab's own and frames from
// other sites (an embedded widget, an ad, a payment frame),
// requests and response bodies. Nothing is stored on the
// page and every wrapped function reads as the browser's own. Input
// bridges, user activation, and render keep-alive are in inject-page.ts, for
// the tab's own frames only.
if (claimRealm(CH.netHello)) {
  // Constructors used below, taken before page scripts can replace them.
  const { Response: NativeResponse, Request: NativeRequest } = window
  const originalFetch = window.fetch

  // The explicit capture is local to this document. Passive capture in child
  // frames and the ordinary text/SSE paths never participate in the transfer.
  const capture = window === window.top ? createBinaryCapture() : undefined
  if (capture) {
    const { parse, stringify } = JSON
    on(window, "pagehide", () => capture.clear())
    on(document, CH.captureRequest, (event: CustomEvent) => {
      if (typeof event.detail !== "string" || event.detail.length > 32768) return
      try {
        // control validates the untrusted document event again in this realm.
        const request = parse(event.detail) as CaptureRequest
        emit(document, CH.captureReply, stringify(capture.control(request)))
      } catch {
        emit(document, CH.captureReply, '{"state":"error","error":"Invalid capture request"}')
      }
    })
  }
  let nextStreamId = 0

  type OverrideRule = {
    urlPattern: string
    queryAddOrReplace?: Record<string, string | number | boolean>
    queryRemove?: string[]
    // Response override: answer locally instead of sending, and/or hold the request.
    status?: number
    body?: string
    contentType?: string
    delayMs?: number
  }
  // Closure-local; nothing about the rules is visible to the page.
  const overrideRules: OverrideRule[] = []

  on(document, CH.setOverrides, (e: CustomEvent) => {
    overrideRules.length = 0
    if (Array.isArray(e.detail)) {
      for (const rule of e.detail) overrideRules.push(rule)
    }
  })

  function applyOverrides(rawUrl: string): string {
    if (!overrideRules.length) return rawUrl
    for (const rule of overrideRules) {
      if (!Object.keys(rule.queryAddOrReplace ?? {}).length && !rule.queryRemove?.length) continue
      if (!matchesPattern(rawUrl, rule.urlPattern)) continue
      try {
        const base = rawUrl.startsWith("/") ? window.location.origin + rawUrl : rawUrl
        const u = new URL(base)
        if (rule.queryRemove) {
          for (const key of rule.queryRemove) u.searchParams.delete(key)
        }
        if (rule.queryAddOrReplace) {
          for (const [key, value] of Object.entries(rule.queryAddOrReplace)) {
            u.searchParams.set(key, String(value))
          }
        }
        const result = rawUrl.startsWith("/") ? u.pathname + u.search + u.hash : u.toString()
        return result
      } catch {}
    }
    return rawUrl
  }

  function matchesPattern(url: string, pattern: string): boolean {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*")
    return new RegExp(escaped, "i").test(url)
  }

  function responseOverride(url: string): OverrideRule | undefined {
    return overrideRules.find((rule) =>
      (rule.status !== undefined || rule.body !== undefined || rule.delayMs !== undefined) &&
      matchesPattern(url, rule.urlPattern))
  }

  const answersLocally = (rule: OverrideRule | undefined): boolean =>
    rule !== undefined && (rule.status !== undefined || rule.body !== undefined)

  // Statuses the Response constructor refuses a body for.
  const NULL_BODY_STATUS = new Set([204, 205, 304])

  function overrideParts(rule: OverrideRule): { status: number; text: string; contentType: string } {
    const status = rule.status ?? 200
    const text = NULL_BODY_STATUS.has(status) ? "" : (rule.body ?? "")
    let json = false
    try { json = text !== "" && (JSON.parse(text), true) } catch {}
    return { status, text, contentType: rule.contentType ?? (json ? "application/json" : "text/plain;charset=utf-8") }
  }

  const holdFor = (ms: number | undefined): Promise<void> =>
    ms ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve()

  const errorText = (err: unknown): string =>
    err instanceof Error ? `${err.name}: ${err.message}` : String(err)

  const PAGE_COMM_PREVIEW_CAP = 4096

  type PayloadSummary = {
    payloadKind: string
    payloadPreview?: string
    payloadBytes?: number
    payloadEncoding?: "base64"
    truncated?: boolean
  }

  function byteLength(text: string): number {
    try { return new TextEncoder().encode(text).byteLength } catch { return text.length }
  }

  const isOctetStream = (type: string) => /^(?:application|binary)\/octet-stream$/.test(mediaType(type))

  // An XHR body as text. `responseText` throws unless responseType is "" or "text";
  // apps that set "json" (LinkedIn's voyager-web company pages) or a binary type used
  // to lose the whole entry silently. Binary bodies are decoded only when textual.
  function xhrBodyText(xhr: XMLHttpRequest, status: number, contentType: string, loaded: number, mocked: boolean): CappedBody | Promise<CappedBody> {
    if (NULL_BODY_STATUS.has(status) || (!mocked && loaded === 0)) return { body: "", truncated: false }
    if (loaded > NET_LOG_SINGLE_ENTRY_MAX_BYTES) return omittedBody()
    const octet = !mocked && isOctetStream(contentType)
    if (!mocked && !octet && isBinaryContentType(contentType)) return omittedBody()
    const captureText = (text: string) => {
      if (octet && !isStructuredText(text)) return omittedBody()
      const result = capText(text)
      return octet && result.truncated ? omittedBody() : result
    }
    // Text types and local answers (which define responseText on the instance).
    try {
      const text = xhr.responseText
      return captureText(text)
    } catch {}
    const type = xhr.responseType
    const response: unknown = xhr.response
    if (response == null) return { body: "", truncated: false }
    if (type === "json") return captureText(JSON.stringify(response))
    if (type === "document") return octet ? omittedBody() : capText((response as Document).documentElement?.outerHTML ?? "")
    if (!octet && !isTextContentType(contentType)) return omittedBody()
    if (type === "arraybuffer") {
      const bytes = new Uint8Array(response as ArrayBuffer)
      if (bytes.byteLength > NET_LOG_SINGLE_ENTRY_MAX_BYTES || (octet && !probeOctets(bytes))) return omittedBody()
      return captureText(new TextDecoder().decode(bytes))
    }
    if (type === "blob" && canReadBody()) {
      const blob = response as Blob
      if (blob.size <= NET_LOG_SINGLE_ENTRY_MAX_BYTES) return readCappedText(blob.stream(), { structuredOnly: octet })
    }
    return omittedBody()
  }

  function bytesToBase64Preview(bytes: Uint8Array): { text: string; truncated: boolean } {
    const capped = bytes.byteLength > PAGE_COMM_PREVIEW_CAP
      ? bytes.slice(0, PAGE_COMM_PREVIEW_CAP)
      : bytes
    let binary = ""
    for (let i = 0; i < capped.byteLength; i++) binary += String.fromCharCode(capped[i])
    return { text: btoa(binary), truncated: bytes.byteLength > PAGE_COMM_PREVIEW_CAP }
  }

  // Own data properties only, read through their descriptors: a page's getters,
  // toJSON, and toString do not run, so capture adds no call the page can count.
  function plainCopy(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof value === "function") return "[Function]"
    if (typeof value === "symbol") return "[Symbol]"
    if (typeof value === "bigint") return `${value}n`
    if (!value || typeof value !== "object") return value
    if (seen.has(value)) return "[Circular]"
    if (depth > 4) return "[Object]"
    seen.add(value)
    const out: Record<string, unknown> | unknown[] = natives.isArray(value) ? [] : {}
    for (const key of natives.ownKeys(value)) {
      if (typeof key !== "string" || (natives.isArray(value) && key === "length")) continue
      const desc = natives.getOwnPropertyDescriptor(value, key)
      if (!desc || !desc.enumerable) continue
      ;(out as Record<string, unknown>)[key] = "value" in desc ? plainCopy(desc.value, depth + 1, seen) : "[Getter]"
    }
    return out
  }

  function safeJsonPreview(value: unknown): { text: string; truncated: boolean } {
    let raw: string
    try {
      raw = JSON.stringify(plainCopy(value, 0, new WeakSet<object>()))
    } catch {
      raw = "[Unserializable]"
    }
    if (raw === undefined) raw = "undefined"
    return {
      text: raw.length > PAGE_COMM_PREVIEW_CAP ? raw.slice(0, PAGE_COMM_PREVIEW_CAP) : raw,
      truncated: raw.length > PAGE_COMM_PREVIEW_CAP
    }
  }

  function summarizePayload(value: unknown): PayloadSummary {
    try {
      if (value === undefined) return { payloadKind: "undefined", payloadBytes: 0 }
      if (value === null) return { payloadKind: "null", payloadBytes: 0 }
      if (typeof value === "string") {
        const truncated = value.length > PAGE_COMM_PREVIEW_CAP
        return {
          payloadKind: "string",
          payloadPreview: truncated ? value.slice(0, PAGE_COMM_PREVIEW_CAP) : value,
          payloadBytes: byteLength(value),
          truncated
        }
      }
      if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
        const text = String(value)
        return { payloadKind: typeof value, payloadPreview: text, payloadBytes: byteLength(text), truncated: false }
      }
      if (value instanceof Blob) {
        return {
          payloadKind: "blob",
          payloadPreview: value.type || undefined,
          payloadBytes: value.size,
          truncated: value.size > 0
        }
      }
      if (value instanceof ArrayBuffer) {
        const bytes = new Uint8Array(value)
        const preview = bytesToBase64Preview(bytes)
        return {
          payloadKind: "arraybuffer",
          payloadPreview: preview.text,
          payloadBytes: bytes.byteLength,
          payloadEncoding: "base64",
          truncated: preview.truncated
        }
      }
      if (ArrayBuffer.isView(value as ArrayBufferView)) {
        const view = value as ArrayBufferView
        const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
        const preview = bytesToBase64Preview(bytes)
        return {
          payloadKind: value instanceof DataView ? "dataview" : "typedarray",
          payloadPreview: preview.text,
          payloadBytes: bytes.byteLength,
          payloadEncoding: "base64",
          truncated: preview.truncated
        }
      }
      if (value instanceof URLSearchParams) {
        const text = value.toString()
        const truncated = text.length > PAGE_COMM_PREVIEW_CAP
        return {
          payloadKind: "urlsearchparams",
          payloadPreview: truncated ? text.slice(0, PAGE_COMM_PREVIEW_CAP) : text,
          payloadBytes: byteLength(text),
          truncated
        }
      }
      if (value instanceof FormData) {
        const fields: Array<{ name: string; value: string }> = []
        value.forEach((entry, name) => {
          if (fields.length >= 50) return
          fields.push({
            name,
            value: entry instanceof File
              ? `[File name=${entry.name} type=${entry.type || "unknown"} size=${entry.size}]`
              : String(entry)
          })
        })
        const preview = safeJsonPreview(fields)
        return {
          payloadKind: "formdata",
          payloadPreview: preview.text,
          payloadBytes: byteLength(preview.text),
          truncated: preview.truncated || fields.length >= 50
        }
      }
      const preview = safeJsonPreview(value)
      return {
        payloadKind: Array.isArray(value) ? "array" : typeof value,
        payloadPreview: preview.text,
        payloadBytes: byteLength(preview.text),
        truncated: preview.truncated
      }
    } catch (err) {
      const text = (err as Error)?.message || String(err)
      return { payloadKind: "unserializable", payloadPreview: text, payloadBytes: byteLength(text), truncated: false }
    }
  }

  function dispatchPageComm(detail: Record<string, unknown>): void {
    emit(document, CH.pageComm, { timestamp: Date.now(), tabUrl: location.href, ...detail })
  }

  // A rejected fetch: its error's stack is rebuilt from the call site without
  // our frames, unless the rejection is the page's own abort reason.
  function settle(sent: Promise<Response>, site: object | undefined, signal: AbortSignal | undefined): Promise<Response> {
    return sent.catch((err) => {
      try { if (!(signal?.aborted && err === signal.reason)) restack(err, site) } catch {}
      throw err
    })
  }

  // fetch(input, init) is new Request(input, init) followed by the fetch
  // (Fetch Standard 5.6). Building that Request here reads the caller's
  // arguments once, in the browser's order, so a page's getters and toString run
  // exactly as often as with fetch alone, and everything recorded comes from the
  // native Request. When the browser refuses the arguments, fetch rejects with
  // that same exception (Fetch Standard: "If this throws an exception, reject p
  // with it"), without reading the arguments a second time. Chrome's text for it
  // differs from fetch's only in the message prefix (the stack header carries no
  // prefix); measured in Chrome for Testing 157.
  const REQUEST_PREFIX = "Failed to construct 'Request': "
  const FETCH_PREFIX = "Failed to execute 'fetch' on 'Window': "
  // Only a real error object is read, through its descriptor; any other thrown
  // value (a page's own object or Proxy) is rejected as it is, untouched.
  function refused(e: unknown, site: object | undefined): Promise<Response> {
    try {
      const message = ownString(e, "message")
      if (message !== undefined && natives.apply(natives.startsWith, message, [REQUEST_PREFIX])) {
        ;(e as { message: string }).message = FETCH_PREFIX + message.slice(REQUEST_PREFIX.length)
        restack(e, site)
      }
    } catch {}
    return natives.apply(natives.promiseReject, natives.Promise, [e]) as Promise<Response>
  }

  function patchedFetch(self: unknown, args: unknown[], shellFn: Function): Promise<Response> {
    const site = stackSite(shellFn)
    if (self !== undefined && self !== window) return settle(natives.apply(originalFetch, self, args) as Promise<Response>, site, undefined)
    let request: Request
    try {
      request = natives.construct(NativeRequest, args) as Request
    } catch (e) {
      return refused(e, site)
    }

    let url = request.url
    const overriddenUrl = applyOverrides(url)
    if (overriddenUrl !== url) {
      request = new NativeRequest(overriddenUrl, request)
      url = request.url
    }
    const method = request.method

    let reqHeaders: Record<string, string> | undefined
    try {
      request.headers.forEach((v, k) => { (reqHeaders ??= {})[k] = v })
    } catch {}

    const mock = responseOverride(url)
    const local = answersLocally(mock)
    const signal = request.signal
    const send = () => settle(natives.apply(originalFetch, self, [request]) as Promise<Response>, site, signal)
    const sent: Promise<Response> = !mock
      ? send()
      : holdFor(mock.delayMs).then(() => {
        if (!local) return send()
        const { status, text, contentType } = overrideParts(mock)
        return new NativeResponse(NULL_BODY_STATUS.has(status) ? null : text, { status, headers: { "content-type": contentType } })
      })

    return sent.then((response) => {
      if (reqHeaders) {
        emit(document, CH.headers, { url, method, headers: reqHeaders, type: "fetch", timestamp: Date.now() })
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase()
      const acceptHeader = (reqHeaders?.accept || reqHeaders?.Accept || "").toLowerCase()
      const binary = isBinaryContentType(contentType)
      const isSse = !binary && (mediaType(contentType) === "text/event-stream" || acceptHeader.includes("text/event-stream"))

      const responseHeaders: Record<string, string> = {}
      try {
        const setCookies = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.()
        response.headers.forEach((v, k) => { responseHeaders[k] = v })
        if (setCookies && setCookies.length > 1) {
          responseHeaders["set-cookie"] = setCookies.join("\n")
        }
      } catch {}

      const metadata = {
        url, method, status: response.status, type: "fetch", contentType,
        requestHeaders: reqHeaders || {}, responseHeaders,
        ...(local ? { mocked: true } : {})
      }
      if (isSse && response.body && !response.bodyUsed) {
        try {
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          const streamId = ++nextStreamId
          const started = Date.now()
          let seq = 0
          let finished = false
          // Only the isolated frame holds SSE text. Passing through on pull
          // prevents a slow page from building another unbounded queue.
          const chunk = (text: string) => emit(document, CH.sse, {
            url, method, status: metadata.status, streamId, chunk: text, seq: seq++, timestamp: Date.now()
          })
          function finish(interrupted: boolean) {
            if (finished) return
            finished = true
            const last = decoder.decode()
            if (last) chunk(last)
            emit(document, CH.sseDone, {
              url, streamId, totalChunks: seq, duration: Date.now() - started, interrupted, metadata
            })
          }
          const passThrough = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const { done, value } = await reader.read()
                if (finished) return
                if (done) {
                  finish(false)
                  controller.close()
                  return
                }
                for (let i = 0; i < value.byteLength; i += SSE_STREAM_CAP_BYTES) {
                  chunk(decoder.decode(value.subarray(i, i + SSE_STREAM_CAP_BYTES), { stream: true }))
                }
                controller.enqueue(value)
              } catch (err) {
                if (finished) return
                finish(true)
                emit(document, CH.sseError, { url, streamId, error: errorText(err) })
                controller.error(err)
              }
            },
            cancel(reason) {
              finish(true)
              return reader.cancel(reason)
            }
          })
          return new NativeResponse(passThrough, {
            status: response.status, statusText: response.statusText, headers: response.headers
          })
        } catch {
          return response
        }
      }

      const record = (captured: CappedBody) =>
        emit(document, CH.net, { ...metadata, timestamp: Date.now(), ...captured })
      try {
        if (response.body === null) record({ body: "", truncated: false })
        else if (local) record(capText(mock?.body ?? ""))
        else if (binary) {
          try { capture?.fetch(response) } catch { /* capture must never reject the page's fetch */ }
          if (isOctetStream(contentType) && !response.bodyUsed && canReadBody()) {
            void readCappedText(response.clone().body, { structuredOnly: true }).then(record, () => record(omittedBody()))
          } else record(omittedBody())
        } else if (response.bodyUsed || !canReadBody()) record(omittedBody())
        else {
          const captured = !contentType || isTextContentType(contentType)
            ? readCappedText(response.clone().body)
            : readCappedText(response.clone().body, { capBytes: CAPTURED_BODY_CAP_BYTES })
          void captured.then(record, () => record(omittedBody()))
        }
      } catch { record(omittedBody()) }

      return response
    }).catch((err) => {
      emit(document, CH.net, {
        url, method, status: 0, body: "", type: "fetch", timestamp: Date.now(), truncated: false,
        contentType: "", requestHeaders: reqHeaders || {}, responseHeaders: {}, error: errorText(err)
      })
      throw err
    })
  }

  // Pages check that fetch is still native with Function.prototype.toString
  // (Upwork's sign-in bootstrap does, and otherwise falls back to an iframe fetch
  // inside requestAnimationFrame, which never runs in a hidden tab; other pages
  // add up the text lengths). The shell prints exactly
  // "function fetch() { [native code] }" and keeps fetch's name, length, and
  // missing prototype; capture runs in its implementation.
  replaceMethod(window, "fetch", (fetch) => wrapApply(fetch, (_fetch, self, args, shellFn) => patchedFetch(self, args, shellFn)))

  // Per-request state lives here, never on the XMLHttpRequest object.
  type XhrState = { url: string; method: string; headers: Record<string, string>; sync: boolean; captureBinary?: boolean }
  const xhrState = new WeakMap<object, XhrState>()
  const XHR = XMLHttpRequest.prototype
  // A brand check with no page code in it: the native getter throws for anything but an XMLHttpRequest.
  let xhrReadyState: Function | undefined
  for (let o: object | null = XHR; o && !xhrReadyState; o = natives.getPrototypeOf(o)) xhrReadyState = natives.getOwnPropertyDescriptor(o, "readyState")?.get
  const isXhr = (self: unknown): self is XMLHttpRequest => {
    try { return !!xhrReadyState && (natives.apply(xhrReadyState, self, []), true) } catch { return false }
  }

  // The method and URL are converted once, in the browser's order, and handed
  // to the native open as strings, so a page's toString runs once. Anything the
  // conversion would refuse goes to the native open untouched, which throws its
  // own error; only a successful open is recorded.
  const asText = (value: unknown): string | null => {
    if (typeof value === "string") return value
    if (typeof value === "symbol") return null
    try { return String(value) } catch { return null }
  }
  replaceMethod(XHR, "open", (nativeOpen) => wrapApply(nativeOpen, (open, self, args) => {
    if (args.length < 2 || !isXhr(self)) return natives.apply(open, self, args)
    const method = asText(args[0])
    const rawUrl = method === null ? null : asText(args[1])
    if (method === null || rawUrl === null) return natives.apply(open, self, args)
    const url = applyOverrides(rawUrl)
    // Recorded before the native open(): it fires readystatechange synchronously,
    // and a handler there may call send(). A refused open() puts the old state back.
    const previous = xhrState.get(self)
    xhrState.set(self, { url, method, headers: {}, sync: args[2] === false })
    try {
      return natives.apply(open, self, [method, url, ...args.slice(2)])
    } catch (e) {
      if (previous) xhrState.set(self, previous)
      else xhrState.delete(self)
      throw e
    }
  }))

  replaceMethod(XHR, "setRequestHeader", (nativeSetHeader) => wrapApply(nativeSetHeader, (setHeader, self, args) => {
    const result = natives.apply(setHeader, self, args)
    const st = xhrState.get(self as object)
    if (st) st.headers[String(args[0])] = String(args[1])
    return result
  }))

  // Chromium can call an earlier onreadystatechange before a capture listener
  // on the same XHR. Register at construction, before the page can transfer the
  // buffer. Repeating this at send for pre-existing XHRs uses the same listener.
  if (capture) {
    replaceMethod(window, "XMLHttpRequest", original => wrapConstruct(original, (args, newTarget) => {
      const xhr = natives.construct(original, args, newTarget) as XMLHttpRequest
      on(xhr, "readystatechange", captureXhrDone, true)
      return xhr
    }))
  }
  function captureXhrDone(this: XMLHttpRequest) {
    if (!xhrReadyState || !xhrState.get(this)?.captureBinary) return
    try {
      if (natives.apply(xhrReadyState, this, []) === 4) capture?.xhr(this)
    } catch { /* a failed snapshot must not interfere with the page */ }
  }

  replaceMethod(XHR, "send", (nativeSend) => wrapApply(nativeSend, (send, self, args) => {
    const st = xhrState.get(self as object)
    if (!st) return natives.apply(send, self, args)
    const xhr = self as XMLHttpRequest
    const xhrUrl = st.url
    const xhrMethod = st.method || "GET"
    const xhrHeaders = st.headers
    const mock = responseOverride(xhrUrl)
    const local = answersLocally(mock)

    // Take the snapshot at DONE, with load as a fallback.
    st.captureBinary = !!capture && !local
    if (st.captureBinary) on(xhr, "readystatechange", captureXhrDone, true)
    // A reused XHR must only report the request from its latest open().
    on<ProgressEvent>(xhr, "load", (event) => {
      if (xhrState.get(xhr) !== st) return
      const { status, contentType, emitBody } = loadEmitter(xhr)
      if (capture && !local && isBinaryContentType(contentType)) {
        try { capture.xhr(xhr, contentType) } catch { /* keep passive logging independent */ }
      }
      try {
        const body = xhrBodyText(xhr, status, contentType, event.loaded, local)
        if ("body" in body) emitBody(body)
        else void body.then(emitBody, () => emitBody(omittedBody()))
      } catch { emitBody(omittedBody()) }

      if (Object.keys(xhrHeaders).length > 0) {
        emit(document, CH.headers, { url: xhrUrl, method: xhrMethod, headers: xhrHeaders, type: "xhr", timestamp: Date.now() })
      }
    }, true)

    // Status and headers are read now: a blob body resolves later, after the page may
    // have aborted or reused the request, which resets both.
    function loadEmitter(req: XMLHttpRequest) {
      const responseHeaders: Record<string, string> = {}
      let status = 0
      let contentType = ""
      try {
        status = req.status
        contentType = (req.getResponseHeader("content-type") || "").toLowerCase()
        const raw = req.getAllResponseHeaders() || ""
        for (const line of raw.split(/\r?\n/)) {
          const idx = line.indexOf(":")
          if (idx > 0) {
            const name = line.slice(0, idx).trim().toLowerCase()
            const value = line.slice(idx + 1).trim()
            if (name in responseHeaders) {
              responseHeaders[name] = responseHeaders[name] + "\n" + value
            } else {
              responseHeaders[name] = value
            }
          }
        }
      } catch {}
      const emitBody = ({ body, truncated }: CappedBody) => {
        emit(document, CH.net, {
          url: xhrUrl,
          method: xhrMethod,
          status,
          body,
          type: "xhr",
          timestamp: Date.now(),
          truncated,
          contentType,
          requestHeaders: xhrHeaders,
          responseHeaders,
          ...(local ? { mocked: true } : {})
        })
      }
      return { status, contentType, emitBody }
    }

    const failures = { error: "NetworkError", abort: "AbortError", timeout: "TimeoutError" } as const
    for (const [kind, error] of Object.entries(failures)) {
      on(xhr, kind, () => {
        if (xhrState.get(xhr) !== st) return
        emit(document, CH.net, {
          url: xhrUrl, method: xhrMethod, status: 0, body: "", type: "xhr", timestamp: Date.now(), truncated: false,
          contentType: "", requestHeaders: xhrHeaders, responseHeaders: {}, error
        })
      })
    }

    // A synchronous request has to be finished when send() returns, so it is never held.
    if (!mock || (st.sync && !local)) return natives.apply(send, self, args)
    if (!local) {
      void holdFor(mock.delayMs).then(() => natives.apply(send, self, args))
      return undefined
    }
    // ponytail: non-text responseTypes (arraybuffer, blob, document) get the text;
    // convert if a site needs them.
    const { status, text, contentType } = overrideParts(mock)
    const answer = () => {
      let response: unknown = text
      if (xhr.responseType === "json") { try { response = JSON.parse(text) } catch { response = null } }
      // Instance accessors shadow the XMLHttpRequest.prototype getters (only on a mocked request).
      const fields: Record<string, unknown> = {
        readyState: 4, status, statusText: "", responseText: text, response,
        responseURL: new URL(xhrUrl, location.href).href,
      }
      for (const [key, value] of Object.entries(fields)) Object.defineProperty(xhr, key, { configurable: true, get: () => value })
      const mocked = xhr as any
      mocked.getResponseHeader = (name: string) => name.toLowerCase() === "content-type" ? contentType : null
      mocked.getAllResponseHeaders = () => `content-type: ${contentType}\r\n`
      for (const type of ["readystatechange", "load", "loadend"]) natives.apply(natives.dispatch, xhr, [new ProgressEvent(type)])
    }
    if (st.sync) answer()
    else void holdFor(mock.delayMs).then(answer)
    return undefined
  }))

  // EventSource: our listeners go on through the native addEventListener, so the
  // instance has no own properties and a page sees one native constructor.
  const OriginalEventSource = (window as any).EventSource as typeof EventSource | undefined
  if (typeof OriginalEventSource === "function") {
    const sourceUrls = new WeakMap<object, { url: string; streamId: number }>()
    const WrappedEventSource = wrapConstruct(OriginalEventSource, (args, newTarget) => {
      const real = natives.construct(OriginalEventSource, args, newTarget) as EventSource
      try {
        const url = real.url
        const streamId = ++nextStreamId
        let seq = 0
        sourceUrls.set(real, { url, streamId })
        emit(document, CH.sseOpen, { url, streamId, withCredentials: real.withCredentials, source: "eventsource", timestamp: Date.now() })
        on(real, "message", (ev: MessageEvent) => {
          emit(document, CH.sse, { url, streamId, chunk: ev.data, seq: seq++, event: ev.type, lastEventId: ev.lastEventId, source: "eventsource", timestamp: Date.now() })
        })
        on(real, "error", () => emit(document, CH.sseError, { url, streamId, closed: real.readyState === 2, error: "EventSource error", source: "eventsource" }))
      } catch {}
      return real
    })
    const proto = OriginalEventSource.prototype
    replaceMethod(proto, "close", (nativeClose) => wrapApply(nativeClose, (close, self, args) => {
      const source = sourceUrls.get(self as object)
      if (source) emit(document, CH.sseClose, { ...source, source: "eventsource", timestamp: Date.now() })
      return natives.apply(close, self, args)
    }))
    replaceMethod(window, "EventSource", () => WrappedEventSource)
  }

  const OriginalWebSocket = (window as any).WebSocket as typeof WebSocket | undefined
  if (typeof OriginalWebSocket === "function") {
    let wsSeq = 0
    const sockets = new WeakMap<object, { socketId: string; url: string }>()
    const WrappedWebSocket = wrapConstruct(OriginalWebSocket, (args, newTarget) => {
      const real = natives.construct(OriginalWebSocket, args, newTarget) as WebSocket
      try {
        const socketId = `ws-${Date.now()}-${++wsSeq}`
        const requestedUrl = real.url
        const protocols = typeof args[1] === "string" ? [args[1]] : natives.isArray(args[1]) ? args[1] : []
        sockets.set(real, { socketId, url: requestedUrl })

        dispatchPageComm({
          type: "ws",
          event: "ws_opening",
          socketId,
          direction: "open",
          url: requestedUrl,
          protocols
        })

        on(real, "open", () => {
          dispatchPageComm({
            type: "ws",
            event: "ws_open",
            socketId,
            direction: "open",
            url: real.url || requestedUrl,
            protocol: real.protocol,
            extensions: real.extensions,
            readyState: real.readyState
          })
        })

        on(real, "message", (ev: MessageEvent) => {
          dispatchPageComm({
            type: "ws",
            event: "ws_message",
            socketId,
            direction: "receive",
            url: real.url || requestedUrl,
            binaryType: real.binaryType,
            ...summarizePayload(ev.data)
          })
        })

        on(real, "error", () => {
          dispatchPageComm({
            type: "ws",
            event: "ws_error",
            socketId,
            direction: "error",
            url: real.url || requestedUrl,
            readyState: real.readyState
          })
        })

        on(real, "close", (ev: CloseEvent) => {
          dispatchPageComm({
            type: "ws",
            event: "ws_close",
            socketId,
            direction: "close",
            url: real.url || requestedUrl,
            code: ev.code,
            reason: ev.reason,
            wasClean: ev.wasClean,
            readyState: real.readyState
          })
        })
      } catch {}
      return real
    })
    const proto = OriginalWebSocket.prototype
    replaceMethod(proto, "send", (nativeSend) => wrapApply(nativeSend, (send, self, args) => {
      const info = sockets.get(self as object)
      if (info) {
        try {
          const real = self as WebSocket
          dispatchPageComm({
            type: "ws",
            event: "ws_send",
            socketId: info.socketId,
            direction: "send",
            url: real.url || info.url,
            readyState: real.readyState,
            bufferedAmount: real.bufferedAmount,
            ...summarizePayload(args[0])
          })
        } catch {}
      }
      return natives.apply(send, self, args)
    }))
    replaceMethod(window, "WebSocket", () => WrappedWebSocket)
  }

  // sendBeacon lives on Navigator.prototype; wrapping it there leaves navigator
  // with no own properties, as in a clean browser.
  const NavigatorProto = Object.getPrototypeOf(navigator) as Navigator
  if (typeof NavigatorProto.sendBeacon === "function") {
    replaceMethod(NavigatorProto, "sendBeacon", (nativeBeacon) => wrapApply(nativeBeacon, (beacon, self, args) => {
      const url = args.length > 0 ? asText(args[0]) : null
      if (url === null) return natives.apply(beacon, self, args)
      const data = args[1]
      let result: unknown
      try {
        result = natives.apply(beacon, self, [url, ...args.slice(1)])
      } catch (err) {
        dispatchPageComm({
          type: "beacon",
          event: "beacon_error",
          direction: "error",
          method: "POST",
          url,
          error: (err as Error)?.message || String(err),
          ...summarizePayload(data)
        })
        throw err
      }
      dispatchPageComm({
        type: "beacon",
        event: "beacon",
        direction: "send",
        method: "POST",
        url,
        returnValue: result,
        ...summarizePayload(data)
      })
      return result
    }))
  }

  const OriginalBroadcastChannel = (window as any).BroadcastChannel as typeof BroadcastChannel | undefined
  if (typeof OriginalBroadcastChannel === "function") {
    let bcSeq = 0
    const channels = new WeakMap<object, { channelId: string; name: string }>()
    const WrappedBroadcastChannel = wrapConstruct(OriginalBroadcastChannel, (args, newTarget) => {
      const real = natives.construct(OriginalBroadcastChannel, args, newTarget) as BroadcastChannel
      try {
        const channelId = `bc-${Date.now()}-${++bcSeq}`
        const name = real.name
        channels.set(real, { channelId, name })

        dispatchPageComm({
          type: "broadcast",
          event: "broadcast_open",
          channelId,
          direction: "open",
          channelName: name
        })

        on(real, "message", (ev: MessageEvent) => {
          dispatchPageComm({
            type: "broadcast",
            event: "broadcast_message",
            channelId,
            direction: "receive",
            channelName: real.name || name,
            ...summarizePayload(ev.data)
          })
        })

        on(real, "messageerror", (ev: MessageEvent) => {
          dispatchPageComm({
            type: "broadcast",
            event: "broadcast_error",
            channelId,
            direction: "error",
            channelName: real.name || name,
            ...summarizePayload(ev.data)
          })
        })
      } catch {}
      return real
    })
    const proto = OriginalBroadcastChannel.prototype
    replaceMethod(proto, "postMessage", (nativePost) => wrapApply(nativePost, (post, self, args) => {
      const info = channels.get(self as object)
      if (info) {
        dispatchPageComm({
          type: "broadcast",
          event: "broadcast_send",
          channelId: info.channelId,
          direction: "send",
          channelName: (self as BroadcastChannel).name || info.name,
          ...summarizePayload(args[0])
        })
      }
      return natives.apply(post, self, args)
    }))
    replaceMethod(proto, "close", (nativeClose) => wrapApply(nativeClose, (close, self, args) => {
      const info = channels.get(self as object)
      if (info) {
        dispatchPageComm({
          type: "broadcast",
          event: "broadcast_close",
          channelId: info.channelId,
          direction: "close",
          channelName: (self as BroadcastChannel).name || info.name
        })
      }
      return natives.apply(close, self, args)
    }))
    replaceMethod(window, "BroadcastChannel", () => WrappedBroadcastChannel)
  }
}
