// extension/src/page-channel.ts
var prefix = "wvsbggishk";
var CH = {
  net: `${prefix}.n`,
  captureRequest: `${prefix}.br`,
  captureReply: `${prefix}.ba`,
  headers: `${prefix}.h`,
  pageComm: `${prefix}.p`,
  sse: `${prefix}.s`,
  sseOpen: `${prefix}.so`,
  sseDone: `${prefix}.sd`,
  sseClose: `${prefix}.sc`,
  sseError: `${prefix}.se`,
  setOverrides: `${prefix}.o`,
  click: `${prefix}.c`,
  clickAck: `${prefix}.ca`,
  fileDrop: `${prefix}.d`,
  fileDropAck: `${prefix}.da`,
  stageFile: `${prefix}.f`,
  stageFileAck: `${prefix}.fa`,
  canvasLog: `${prefix}.cl`,
  canvasObject: `${prefix}.co`,
  netHello: `${prefix}.nh`,
  pageHello: `${prefix}.ph`,
  canvasHello: `${prefix}.ch`,
  mask: `${prefix}.m`,
  act: `${prefix}.a`,
  keepalive: `${prefix}.k`,
  canvasObserver: `${prefix}.ob`,
  ttPolicy: `${prefix}.t`,
  dialog: `${prefix}.dg`,
  dialogOff: `${prefix}.dx`
};

// shared/net-capture.ts
var CAPTURE_CHUNK_BYTES = 256 * 1024;
var CAPTURE_MAX_BYTES = 128 * 1024 * 1024;
var CAPTURE_DEFAULT_BYTES = 64 * 1024 * 1024;
var CAPTURE_MAX_MS = 120000;
var NativeURL = URL;
var UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
var MIME_SELECTOR = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/(?:[a-z0-9][a-z0-9!#$&^_.+-]{0,126}|\*)$/i;
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a capture object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype)
    throw new Error("Expected a plain capture object");
  return value;
}
function checkFields(value, allowed) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error("Unexpected capture field");
}
function hostname(value) {
  const invalid = new Error("--domain requires an exact hostname without a scheme, port or path");
  if (typeof value !== "string" || /[\s\x00-\x1f\x7f\/\\@?#%*]/.test(value) || value.includes(":") && !value.endsWith("]"))
    throw invalid;
  let host;
  try {
    host = new NativeURL(`https://${value}`).hostname;
  } catch {
    throw invalid;
  }
  if (host.startsWith("["))
    return host;
  if (/^[0-9.]+$/.test(host) && host !== value)
    throw invalid;
  const name = host.replace(/\.$/, "");
  if (name.length > 253 || name.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw invalid;
  }
  return host;
}
function validateCaptureConfig(value) {
  const input = record(value);
  checkFields(input, ["filter", "domain", "mime", "maxBytes", "timeoutMs"]);
  const { filter, domain, mime, maxBytes, timeoutMs } = input;
  if (filter === undefined && domain === undefined && mime === undefined) {
    throw new Error("net capture requires at least one of --filter, --domain or --mime");
  }
  if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > CAPTURE_MAX_BYTES) {
    throw new Error(`--max-bytes requires an integer from 1 to ${CAPTURE_MAX_BYTES}`);
  }
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CAPTURE_MAX_MS) {
    throw new Error(`--timeout requires an integer from 1 to ${CAPTURE_MAX_MS} milliseconds`);
  }
  const config = { maxBytes, timeoutMs };
  if (filter !== undefined) {
    if (typeof filter !== "string" || filter.length > 4096 || !filter.trim() || /[\x00-\x1f\x7f]/.test(filter)) {
      throw new Error("--filter requires a nonempty literal URL substring of at most 4096 characters");
    }
    if (/[^\x21-\x7e]|#/.test(filter)) {
      throw new Error("--filter uses the encoded response URL. Encode spaces and Unicode and omit the fragment.");
    }
    config.filter = filter;
  }
  if (domain !== undefined)
    config.domain = hostname(domain);
  if (mime !== undefined) {
    if (typeof mime !== "string" || !MIME_SELECTOR.test(mime))
      throw new Error("--mime requires type/subtype or type/*");
    config.mime = mime.toLowerCase();
  }
  return config;
}
function validateCaptureRequest(value) {
  const input = record(value);
  const { op, id } = input;
  if (typeof id !== "string" || !UUID_V4.test(id))
    throw new Error("Invalid capture UUID");
  switch (op) {
    case "start":
      checkFields(input, ["op", "id", "config"]);
      return { op, id, config: validateCaptureConfig(input.config) };
    case "read": {
      checkFields(input, ["op", "id", "offset"]);
      const { offset } = input;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > CAPTURE_MAX_BYTES) {
        throw new Error("Invalid capture read offset");
      }
      return { op, id, offset };
    }
    case "stop":
      checkFields(input, ["op", "id"]);
      return { op, id };
    default:
      throw new Error("Invalid capture operation");
  }
}

// extension/src/net-log-budget.ts
var NET_LOG_BODY_BUDGET_BYTES = 8 * 1024 * 1024;
var NET_LOG_SINGLE_ENTRY_MAX_BYTES = 48 * 1024 * 1024;
var NET_LOG_REPLY_MAX_BYTES = 56 * 1024 * 1024;
var utf8 = /* @__PURE__ */ new TextEncoder;
function serializedBytes(value) {
  const entry = value;
  if (typeof entry?.body !== "string" || !entry.body)
    return utf8.encode(JSON.stringify(value)).byteLength;
  const text = entry.body;
  let size = utf8.encode(JSON.stringify({ ...entry, body: "" })).byteLength;
  if (size + text.length > NET_LOG_SINGLE_ENTRY_MAX_BYTES)
    return Infinity;
  for (let i = 0;i < text.length; ) {
    let end = Math.min(i + 65536, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 55296 && last <= 56319)
      end--;
    size += utf8.encode(JSON.stringify(text.slice(i, end))).byteLength - 2;
    if (size > NET_LOG_SINGLE_ENTRY_MAX_BYTES)
      return Infinity;
    i = end;
  }
  return size;
}
function budgetNetLogEntries(entries, budgetBytes = NET_LOG_BODY_BUDGET_BYTES, replyMaxBytes = NET_LOG_REPLY_MAX_BYTES) {
  const out = new Array(entries.length);
  let used = 0;
  let total = 0;
  let over = false;
  for (let i = entries.length - 1;i >= 0; i--) {
    const entry = entries[i];
    let kept = entry;
    let size = -1;
    if (!over) {
      size = serializedBytes(entry);
      used += size;
      if (used > budgetBytes) {
        over = true;
        if (i !== entries.length - 1 || size > NET_LOG_SINGLE_ENTRY_MAX_BYTES)
          size = -1;
      }
    }
    if (size < 0) {
      if (typeof entry.body === "string" && entry.body.length > 0)
        kept = { ...entry, body: "", truncated: true };
      size = serializedBytes(kept);
    }
    total += size;
    if (total > replyMaxBytes)
      return out.slice(i + 1);
    out[i] = kept;
  }
  return out;
}

// extension/src/net-capture-budget.ts
var CAPTURED_BODY_CAP_BYTES = 1024 * 1024;
var NET_BUFFER_BUDGET_BYTES = 32 * 1024 * 1024;
var SSE_STREAM_CAP_BYTES = 2 * 1024 * 1024;
var ACTIVE_SSE_STREAM_CAP = 20;
var { setTimeout: scheduleExpiry, clearTimeout: cancelExpiry } = globalThis;
function capText(text, capBytes = NET_LOG_SINGLE_ENTRY_MAX_BYTES) {
  if (text.length * 3 <= capBytes || text.length <= capBytes && !/[^\x00-\x7f]/.test(text))
    return { body: text, truncated: false };
  const bytes = new Uint8Array(capBytes);
  const { read, written } = new TextEncoder().encodeInto(text, bytes);
  if (read === text.length)
    return { body: text, truncated: false };
  return { body: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, written)), truncated: true };
}
function stringBytes(value) {
  return typeof value === "string" ? value.length * 2 : 0;
}

class BoundedLog {
  maxEntries;
  maxBytes;
  sizeOf;
  entries = [];
  sizes = [];
  bytes = 0;
  constructor(maxEntries, maxBytes, sizeOf) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.sizeOf = sizeOf;
  }
  push(entry) {
    const size = this.sizeOf(entry);
    if (size > this.maxBytes || !Number.isFinite(size))
      return;
    this.entries.push(entry);
    this.sizes.push(size);
    this.bytes += size;
    while (this.entries.length > this.maxEntries || this.bytes > this.maxBytes) {
      this.entries.shift();
      this.bytes -= this.sizes.shift() ?? 0;
    }
  }
  snapshot() {
    return this.entries.slice();
  }
  clear() {
    this.entries.length = 0;
    this.sizes.length = 0;
    this.bytes = 0;
  }
  get length() {
    return this.entries.length;
  }
  get byteSize() {
    return this.bytes;
  }
}

class StreamWindow {
  capacity;
  buffer = new Uint8Array(0);
  position = 0;
  totalBytes = 0;
  offset = 0;
  constructor(capacity) {
    this.capacity = capacity;
  }
  append(text) {
    this.offset += text.length;
    const encoder = new TextEncoder;
    for (let start = 0;start < text.length; ) {
      let end = Math.min(text.length, start + 65536);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 55296 && last <= 56319)
        end--;
      const bytes = encoder.encode(text.slice(start, end));
      start = end;
      const needed = Math.min(this.capacity, this.totalBytes + bytes.length);
      if (needed > this.buffer.length) {
        const grown = new Uint8Array(Math.min(this.capacity, Math.max(4096, needed, 2 * this.buffer.length)));
        grown.set(this.buffer);
        this.buffer = grown;
      }
      const take = bytes.subarray(Math.max(0, bytes.length - this.capacity));
      const first = Math.min(take.length, this.capacity - this.position);
      this.buffer.set(take.subarray(0, first), this.position);
      if (take.length > first)
        this.buffer.set(take.subarray(first));
      this.position = (this.position + take.length) % this.capacity;
      this.totalBytes += bytes.length;
    }
  }
  text() {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    if (this.totalBytes < this.capacity)
      return decoder.decode(this.buffer.subarray(0, this.position));
    const bytes = new Uint8Array(this.capacity);
    bytes.set(this.buffer.subarray(this.position));
    bytes.set(this.buffer.subarray(0, this.position), this.capacity - this.position);
    let start = 0;
    while ((bytes[start] & 192) === 128)
      start++;
    return decoder.decode(bytes.subarray(start));
  }
}

// extension/src/content/net-buffer.ts
var NET_BUFFER_CAP = 500;
var NET_METADATA_BUDGET = 16 * 1024 * 1024;
var METADATA_BUDGET = 4 * 1024 * 1024;
var recordSize = (entry) => stringBytes(JSON.stringify(entry));
var netBuffer = new BoundedLog(NET_BUFFER_CAP, NET_METADATA_BUDGET, (entry) => recordSize({ ...entry, body: "" }));
function recordNetEntry(entry) {
  const capped = capText(typeof entry.body === "string" ? entry.body : "");
  const row = { ...entry, body: capped.body, truncated: entry.truncated === true || capped.truncated };
  for (const key of ["url", "tabUrl"]) {
    if (row[key]?.length > 65536) {
      row[key] = capText(row[key], 65536).body;
      row.truncated = true;
    }
  }
  netBuffer.push(row);
  if (!row.body)
    return;
  const rows = netBuffer.snapshot();
  let room = NET_BUFFER_BUDGET_BYTES;
  let largeAvailable = true;
  for (let i = rows.length - 1;i >= 0; i--) {
    const item = rows[i];
    if (!item.body)
      continue;
    const size = stringBytes(item.body);
    if (size > NET_BUFFER_BUDGET_BYTES) {
      if (largeAvailable) {
        largeAvailable = false;
        continue;
      }
    } else if (size <= room) {
      room -= size;
      continue;
    }
    item.body = "";
    item.truncated = true;
  }
}
var capturedHeaders = new BoundedLog(200, METADATA_BUDGET, recordSize);
var pageCommBuffer = [];
var PAGE_COMM_CAP = 1000;
var pageCommState = globalThis;
pageCommState.__interceptorPageCommSnapshot = () => pageCommBuffer.slice();
document.addEventListener(CH.net, (e) => {
  try {
    recordNetEntry({ ...e.detail, tabUrl: location.href });
  } catch {}
});
document.addEventListener(CH.headers, (e) => {
  try {
    const entry = e.detail;
    capturedHeaders.push(entry);
  } catch {}
});
document.addEventListener(CH.pageComm, (e) => {
  try {
    const entry = { ...e.detail, tabUrl: location.href };
    if (pageCommBuffer.length >= PAGE_COMM_CAP)
      pageCommBuffer.shift();
    pageCommBuffer.push(entry);
  } catch {}
});
var activeStreams = new Map;
var completedStreams = new BoundedLog(50, 16 * 1024 * 1024, recordSize);
var lastStart = 0;
function finishStream(key, reason) {
  const stream = activeStreams.get(key);
  if (!stream)
    return;
  activeStreams.delete(key);
  const { window: window2, lastChunkTime, ...info } = stream;
  const endTime = Date.now();
  const body = window2.text();
  const interrupted = reason !== "complete";
  const completed = {
    ...info,
    body,
    endTime,
    offset: window2.offset,
    totalBytes: window2.offset,
    utf8Bytes: window2.totalBytes,
    evicted: reason === "evicted",
    duration: Math.max(0, endTime - stream.startTime),
    truncated: interrupted || body.length < window2.offset,
    interrupted
  };
  completedStreams.push(completed);
  return completed;
}
document.addEventListener(CH.sse, (e) => {
  try {
    const d = e.detail;
    if (typeof d?.url !== "string" || !d.url || typeof d.chunk !== "string")
      return;
    const key = d.streamId ?? d.url;
    let stream = activeStreams.get(key);
    if (!stream) {
      if (d.seq > 0 || stringBytes(d.url) > METADATA_BUDGET / ACTIVE_SSE_STREAM_CAP)
        return;
      if (activeStreams.size >= ACTIVE_SSE_STREAM_CAP) {
        const idle = activeStreams.keys().next().value;
        if (idle !== undefined)
          finishStream(idle, "evicted");
      }
      lastStart = Math.max(d.timestamp || Date.now(), lastStart + 0.001);
      stream = {
        url: d.url,
        method: d.method || "GET",
        status: d.status || 0,
        startTime: lastStart,
        lastChunkTime: d.timestamp,
        totalChunks: 0,
        window: new StreamWindow(SSE_STREAM_CAP_BYTES)
      };
    }
    stream.lastChunkTime = d.timestamp;
    stream.totalChunks++;
    stream.window.append(d.chunk);
    activeStreams.delete(key);
    activeStreams.set(key, stream);
  } catch {}
});
document.addEventListener(CH.sseDone, (e) => {
  const d = e.detail;
  if (!d?.url)
    return;
  const done = finishStream(d.streamId ?? d.url, d.interrupted ? "interrupted" : "complete");
  if (d.metadata)
    document.dispatchEvent(new CustomEvent(CH.net, { detail: {
      ...d.metadata,
      timestamp: Date.now(),
      body: done?.body ?? "",
      truncated: done?.truncated ?? (d.interrupted || d.totalChunks > 0)
    } }));
});
document.addEventListener(CH.sseClose, (e) => {
  if (e.detail?.url)
    finishStream(e.detail.streamId ?? e.detail.url, "complete");
});
document.addEventListener(CH.sseError, (e) => {
  if (e.detail?.closed)
    finishStream(e.detail.streamId ?? e.detail.url, "interrupted");
});
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "net_capture") {
    if (sender.id !== chrome.runtime.id || sender.tab || window !== window.top)
      return false;
    let reply = "";
    let replies = 0;
    const receive = (event) => {
      if (++replies > 1)
        return;
      const data = event.detail;
      if (typeof data === "string" && data.length <= 4 * Math.ceil(CAPTURE_CHUNK_BYTES / 3) + 1024)
        reply = data;
    };
    try {
      const request = validateCaptureRequest(msg.request);
      document.addEventListener(CH.captureReply, receive);
      document.dispatchEvent(new CustomEvent(CH.captureRequest, { detail: JSON.stringify(request) }));
      if (replies > 1)
        throw new Error("Conflicting capture replies");
      if (reply)
        sendResponse({ success: true, data: JSON.parse(reply) });
      else
        sendResponse({ success: false, error: "No capture hook in this document. Reload the tab before arming capture." });
    } catch {
      sendResponse({ success: false, error: "Invalid capture exchange" });
    } finally {
      document.removeEventListener(CH.captureReply, receive);
    }
    return true;
  }
  if (msg.type === "net_buffer_push") {
    if (sender.id !== chrome.runtime.id || sender.tab || !msg.entry || typeof msg.entry.url !== "string")
      return false;
    recordNetEntry({ ...msg.entry, tabUrl: location.href });
    sendResponse({ success: true });
    return true;
  }
  if (msg.type === "get_net_log") {
    try {
      let entries = netBuffer.snapshot();
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase();
        entries = entries.filter((e) => e.url.toLowerCase().includes(pattern));
      }
      if (msg.since) {
        entries = entries.filter((e) => e.timestamp >= msg.since);
      }
      sendResponse({ success: true, data: budgetNetLogEntries(entries) });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "clear_net_log") {
    netBuffer.clear();
    capturedHeaders.clear();
    pageCommBuffer.length = 0;
    sendResponse({ success: true });
    return true;
  }
  if (msg.type === "get_page_comm_log") {
    try {
      let entries = pageCommBuffer.slice();
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase();
        entries = entries.filter((e) => {
          const url = typeof e.url === "string" ? e.url : "";
          const channel = typeof e.channelName === "string" ? e.channelName : "";
          const event = typeof e.event === "string" ? e.event : "";
          return url.toLowerCase().includes(pattern) || channel.toLowerCase().includes(pattern) || event.toLowerCase().includes(pattern);
        });
      }
      if (msg.entryType) {
        const entryType = String(msg.entryType).toLowerCase();
        entries = entries.filter((e) => String(e.type || "").toLowerCase() === entryType);
      }
      if (msg.since) {
        entries = entries.filter((e) => e.timestamp >= msg.since);
      }
      const limit = msg.limit || 100;
      entries = entries.slice(-limit);
      sendResponse({ success: true, data: entries });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "clear_page_comm_log") {
    pageCommBuffer.length = 0;
    sendResponse({ success: true });
    return true;
  }
  if (msg.type === "get_captured_headers") {
    try {
      let headers = capturedHeaders.snapshot();
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase();
        headers = headers.filter((h) => h.url.toLowerCase().includes(pattern));
      }
      sendResponse({ success: true, data: headers });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "set_net_overrides") {
    try {
      document.dispatchEvent(new CustomEvent(CH.setOverrides, { detail: msg.rules || [] }));
      sendResponse({ success: true });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "clear_net_overrides") {
    try {
      document.dispatchEvent(new CustomEvent(CH.setOverrides, { detail: [] }));
      sendResponse({ success: true });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "get_sse_log") {
    try {
      let entries = completedStreams.snapshot();
      if (msg.filter) {
        const pattern = msg.filter.toLowerCase();
        entries = entries.filter((e) => e.url.toLowerCase().includes(pattern));
      }
      const limit = msg.limit || 50;
      sendResponse({ success: true, data: budgetNetLogEntries(entries.slice(-limit), NET_LOG_REPLY_MAX_BYTES) });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "get_sse_streams") {
    try {
      const streams = Array.from(activeStreams.values(), (s) => ({
        url: s.url,
        method: s.method,
        status: s.status,
        chunkCount: s.totalChunks,
        totalBytes: s.window.offset,
        utf8Bytes: s.window.totalBytes,
        startTime: s.startTime,
        lastChunkTime: s.lastChunkTime,
        duration: Math.max(0, Date.now() - s.startTime),
        currentText: s.window.text().slice(-2000),
        truncated: s.window.totalBytes > SSE_STREAM_CAP_BYTES
      }));
      sendResponse({ success: true, data: streams });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "get_sse_chunk") {
    try {
      const filter = (msg.filter || "").toLowerCase();
      const hit = (url) => !filter || url.toLowerCase().includes(filter);
      const pinned = typeof msg.stream === "number" ? msg.stream : undefined;
      const after = typeof msg.after === "number" ? msg.after : 0;
      const matches = (s) => hit(s.url) && (pinned === undefined || s.startTime === pinned);
      const live = Array.from(activeStreams.values()).filter(matches).sort((a, b) => a.startTime - b.startTime)[0];
      const done = !live && (pinned !== undefined || after > 0) ? completedStreams.snapshot().reverse().find((s) => matches(s) && (pinned !== undefined || s.endTime >= after)) : undefined;
      const found = live ?? done;
      if (!found) {
        sendResponse({ success: true, data: { active: false, text: "", chunkCount: 0, truncated: pinned !== undefined } });
      } else {
        const text = live ? live.window.text() : done.body;
        const offset = live ? live.window.offset : done.offset;
        const start = offset - text.length;
        const since = msg.since || 0;
        sendResponse({ success: true, data: {
          active: !!live,
          url: found.url,
          stream: found.startTime,
          offset,
          text: text.slice(Math.max(0, since - start)),
          chunkCount: found.totalChunks,
          totalBytes: offset,
          utf8Bytes: live ? live.window.totalBytes : done.utf8Bytes,
          gap: since < start,
          evicted: !!done?.evicted,
          interrupted: !!done?.interrupted,
          truncated: since < start || !!done?.interrupted
        } });
      }
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
});

// extension/src/content/document-edits.ts
function markDocumentEdited() {
  document.__interceptorEdited = true;
}

// extension/src/net-buffer-content.ts
if (document.__interceptorEdited === undefined) {
  document.__interceptorEdited = false;
  const onEdit = (event) => {
    if (event.isTrusted)
      markDocumentEdited();
  };
  document.addEventListener("input", onEdit, true);
  document.addEventListener("change", onEdit, true);
}
