import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"

// inject-net patches page globals on import, so it runs in its own Bun process
// against happy-dom (see native-fetch-identity.test.ts).
async function runInPage(body: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import assert from "node:assert/strict";
    import { GlobalRegistrator } from "@happy-dom/global-registrator";
    GlobalRegistrator.register({ url: "https://page.test/" });
    const sent = [];
    window.fetch = async function fetch(input) {
      const url = String(input instanceof Request ? input.url : input);
      sent.push({ url, at: Date.now() });
      if (url.includes("down.test")) throw new TypeError("Failed to fetch");
      return new Response("real", { status: 200, headers: { "content-type": "text/plain" } });
    };
    const xhrSent = [];
    // The URL Interceptor hands to the browser's open(); Interceptor keeps no state on the request.
    const openedUrl = new WeakMap();
    const nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) { openedUrl.set(this, String(url)); return nativeOpen.call(this, method, url, ...rest) };
    XMLHttpRequest.prototype.send = function () { xhrSent.push(openedUrl.get(this)) };
    const { CH } = await import("./extension/src/page-channel.ts");
    await import("./extension/src/inject-net.ts");
    const nets = [];
    document.addEventListener(CH.net, (e) => nets.push(e.detail));
    const until = async (ready) => { for (let i = 0; i < 200 && !ready(); i++) await new Promise((r) => setTimeout(r, 10)) };
    const setRules = (rules) => document.dispatchEvent(new CustomEvent(CH.setOverrides, { detail: rules }));
    ${body}
  `], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe" })
  const error = await new Response(child.stderr).text()
  expect(await child.exited, error).toBe(0)
}

test("fetch: --status/--body answer locally, never send, and are marked mocked", async () => {
  await runInPage(`
    setRules([{ urlPattern: "*api.test/items*", status: 503, body: '{"error":"down"}' }]);
    const res = await window.fetch("https://api.test/items?page=1");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(await res.json(), { error: "down" });
    assert.equal(sent.length, 0, "a mocked request never reaches the network");
    await until(() => nets.length > 0);
    assert.equal(nets[0].status, 503);
    assert.equal(nets[0].mocked, true);
    assert.equal(nets[0].body, '{"error":"down"}');

    const other = await window.fetch("https://api.test/other");
    assert.equal(await other.text(), "real", "non-matching requests pass through");
    assert.equal(sent.at(-1).url, "https://api.test/other", "a response-only rule does not rewrite other URLs");

    setRules([{ urlPattern: "*api.test/empty*", status: 204, body: "ignored" }]);
    const empty = await window.fetch("https://api.test/empty");
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), "", "null-body statuses drop the body instead of throwing");
  `)
})

test("fetch: --delay holds the real request; a status override can be delayed too", async () => {
  await runInPage(`
    setRules([{ urlPattern: "*slow.test*", delayMs: 150 }]);
    const t0 = Date.now();
    const res = await window.fetch("https://slow.test/a");
    assert.equal(await res.text(), "real");
    assert.ok(sent.at(-1).at - t0 >= 140, "sent only after the delay: " + (sent.at(-1).at - t0));

    setRules([{ urlPattern: "*slow.test*", delayMs: 120, status: 500 }]);
    const t1 = Date.now();
    const failed = await window.fetch("https://slow.test/b");
    assert.equal(failed.status, 500);
    assert.ok(Date.now() - t1 >= 110);
  `)
})

test("fetch: a failed request is logged as status 0 with its error, and still rejects", async () => {
  await runInPage(`
    await assert.rejects(window.fetch("https://down.test/x"), (e) => e instanceof TypeError);
    await until(() => nets.length > 0);
    assert.equal(nets[0].status, 0);
    assert.equal(nets[0].url, "https://down.test/x");
    assert.equal(nets[0].error, "TypeError: Failed to fetch");
  `)
})

test("xhr: response overrides fire load with the mocked status and body", async () => {
  await runInPage(`
    setRules([{ urlPattern: "*api.test/x*", status: 418, body: '{"tea":true}' }]);
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "https://api.test/x");
    xhr.responseType = "json";
    const loaded = new Promise((r) => { xhr.onload = () => r("onload") });
    let states = 0;
    xhr.addEventListener("readystatechange", () => states++);
    xhr.send();
    assert.equal(await loaded, "onload");
    assert.equal(xhr.status, 418);
    assert.equal(xhr.readyState, 4);
    assert.deepEqual(xhr.response, { tea: true });
    assert.equal(xhr.getResponseHeader("Content-Type"), "application/json");
    assert.equal(states, 1);
    await until(() => nets.length > 0);
    assert.equal(nets[0].type, "xhr");
    assert.equal(nets[0].status, 418);
    assert.equal(nets[0].mocked, true);
  `)
})

test("xhr: a synchronous request is never held and gets its local answer before send() returns", async () => {
  await runInPage(`
    setRules([{ urlPattern: "*slow.test*", delayMs: 300 }]);
    const held = new XMLHttpRequest();
    held.open("GET", "https://slow.test/async");
    held.send();
    assert.deepEqual(xhrSent, [], "an asynchronous request waits for the delay");
    const sync = new XMLHttpRequest();
    sync.open("GET", "https://slow.test/sync", false);
    sync.send();
    assert.deepEqual(xhrSent, ["https://slow.test/sync"], "a synchronous request is sent at once");
    await until(() => xhrSent.length === 2);
    assert.equal(xhrSent[1], "https://slow.test/async");

    setRules([{ urlPattern: "*api.test/s*", status: 503, body: "down", delayMs: 300 }]);
    const mocked = new XMLHttpRequest();
    mocked.open("GET", "https://api.test/s", false);
    mocked.send();
    assert.equal(mocked.status, 503);
    assert.equal(mocked.responseText, "down");
    assert.equal(xhrSent.length, 2, "the mocked request is not sent");
  `)
})

// A browser throws InvalidStateError on responseText unless responseType is "" or "text".
// voyager-web (LinkedIn company pages) sets "json"; the capture used to drop those entries.
test("xhr: responseType json/arraybuffer/blob responses are captured, not dropped", async () => {
  await runInPage(`
    const fire = (type, response, ct) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "https://api.test/" + type);
      xhr.responseType = type;
      xhr.send();
      Object.defineProperty(xhr, "responseText", { get() { throw new DOMException("not text", "InvalidStateError") } });
      Object.defineProperty(xhr, "response", { get: () => response });
      Object.defineProperty(xhr, "status", { get: () => 200 });
      xhr.getResponseHeader = (n) => n.toLowerCase() === "content-type" ? ct : null;
      xhr.getAllResponseHeaders = () => "content-type: " + ct;
      xhr.dispatchEvent(new Event("load"));
    };
    fire("json", { data: { elements: [1, 2] } }, "application/vnd.linkedin.normalized+json+2.1");
    fire("arraybuffer", new TextEncoder().encode('{"a":1}').buffer, "application/json");
    fire("blob", new Blob(["hello"], { type: "text/plain" }), "text/plain");
    fire("arraybuffer", new Uint8Array([0xff, 0xd8]).buffer, "image/jpeg");
    await until(() => nets.length >= 4);
    const byUrl = Object.fromEntries(nets.map((n) => [n.url, n]));
    assert.equal(byUrl["https://api.test/json"].body, '{"data":{"elements":[1,2]}}');
    assert.equal(byUrl["https://api.test/json"].status, 200);
    assert.equal(byUrl["https://api.test/arraybuffer"].body !== undefined, true);
    assert.equal(nets.find((n) => n.body === '{"a":1}')?.contentType, "application/json");
    assert.equal(byUrl["https://api.test/blob"].body, "hello");
    assert.equal(nets.filter((n) => n.contentType === "image/jpeg")[0].body, "", "binary bodies are not decoded");
  `)
})

test("xhr: an answered override keeps its exact text as the logged body for every responseType", async () => {
  await runInPage(`
    setRules([{ urlPattern: "*api.test/m*", status: 200, body: '{"a": 1}' }]);
    for (const type of ["json", "arraybuffer", "blob", "document"]) {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "https://api.test/m-" + type);
      xhr.responseType = type;
      const loaded = new Promise((r) => { xhr.onload = r });
      xhr.send();
      await loaded;
    }
    await until(() => nets.length >= 4);
    assert.equal(nets.length, 4);
    for (const n of nets) assert.equal(n.body, '{"a": 1}', n.url);
  `)
})

test("xhr: binary bodies are not decoded, and status and headers are read at load time", async () => {
  await runInPage(`
    const fire = (path, type, response, ct) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "https://api.test/" + path);
      xhr.responseType = type;
      xhr.send();
      let live = true;
      Object.defineProperty(xhr, "responseText", { get() { throw new DOMException("not text", "InvalidStateError") } });
      Object.defineProperty(xhr, "response", { get: () => response });
      Object.defineProperty(xhr, "status", { get: () => live ? 200 : 0 });
      xhr.getResponseHeader = (n) => live && n.toLowerCase() === "content-type" ? ct : null;
      xhr.getAllResponseHeaders = () => live ? "content-type: " + ct : "";
      xhr.dispatchEvent(new Event("load"));
      live = false; // the page aborts or reuses the request right after load
    };
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    fire("xlsx", "blob", new Blob([zip]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    fire("odt", "blob", new Blob([zip]), "application/vnd.oasis.opendocument.text");
    fire("bin", "arraybuffer", zip.buffer, "application/octet-stream");
    fire("named", "blob", new Blob([zip]), 'application/octet-stream; name="export.json"');
    const flight = 'a:{"items":[1,2]}\\n';
    fire("flight", "arraybuffer", new TextEncoder().encode(flight).buffer, "application/octet-stream");
    fire("json-blob", "blob", new Blob(['{"ok":true}']), "application/octet-stream");
    fire("svg", "blob", new Blob(["<svg/>"]), "image/svg+xml");
    fire("late", "blob", new Blob(["later"]), "text/plain; charset=utf-8");
    await until(() => nets.length >= 8);
    const at = (path) => nets.find((n) => n.url === "https://api.test/" + path);
    for (const path of ["xlsx", "odt", "bin", "named"]) assert.equal(at(path).body, "", path + " stays empty");
    assert.equal(at("flight").body, flight);
    assert.equal(at("json-blob").body, '{"ok":true}');
    assert.equal(at("svg").body, "<svg/>");
    assert.equal(at("late").body, "later");
    assert.equal(at("late").status, 200, "status as it was when load fired");
    assert.equal(at("late").contentType, "text/plain; charset=utf-8");
    assert.equal(at("late").responseHeaders["content-type"], "text/plain; charset=utf-8");
  `)
})
