import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"

// what a page can see after Interceptor's page-world scripts run.
// The bundles are built the way scripts/build.sh builds them (IIFE, minified
// identifiers, per-build channel define, padded shells around the bundle) and
// evaluated as classic scripts in the page's global scope,
// which is how Chrome runs a MAIN-world content script. Everything a page can
// inspect is compared with its value from before the scripts ran. Runs in its
// own Bun process because the scripts patch the page's globals.

async function runInPage(body: string, setup = ""): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", `
    import assert from "node:assert/strict";
    import { GlobalRegistrator } from "@happy-dom/global-registrator";
    GlobalRegistrator.register({ url: "https://page.test/" });
    const DEV = (await import("./extension/src/page-channel.ts")).CH;
    const CH = Object.fromEntries(Object.entries(DEV).map(([k, v]) => [k, v.replace(/^icdev/, "tstch")]));
    const { wrapWithShells, PAGE_SHELLS } = await import("./extension/src/page-shells.ts");
    const bundle = async (entry) => {
      const r = await Bun.build({ entrypoints: [entry], target: "browser", format: "iife", minify: { identifiers: true }, define: { __INTERCEPTOR_CHANNEL__: '"tstch"' } });
      if (!r.success) throw new Error(r.logs.join("\\n"));
      return await r.outputs[0].text();
    };
    const rawNet = await bundle("./extension/src/inject-net.ts");
    const rawPage = await bundle("./extension/src/inject-page.ts");
    const rawCanvas = await bundle("./extension/src/inject-canvas.ts");
    const netJs = wrapWithShells(rawNet, "net");
    const pageJs = wrapWithShells(rawPage, "page");
    const canvasJs = wrapWithShells(rawCanvas, "canvas");
    const ts = Function.prototype.toString;

    // Browser-shaped stand-ins for APIs happy-dom does not have: accessors on a prototype.
    class EventSource extends EventTarget { constructor(url) { super(); if (!new.target) throw new TypeError("requires new") } close() {} }
    globalThis.EventSource = EventSource;
    // No network: Bun's own WebSocket throws its connection error out of the process.
    class WebSocket extends EventTarget { constructor(url) { super(); if (!new.target) throw new TypeError("requires new") } send() {} close() {} }
    for (const [k, v] of [["CONNECTING", 0], ["OPEN", 1], ["CLOSING", 2], ["CLOSED", 3]]) Object.defineProperty(WebSocket, k, { value: v, enumerable: true });
    globalThis.WebSocket = WebSocket;
    class UserActivation {}
    for (const key of ["isActive", "hasBeenActive"]) Object.defineProperty(UserActivation.prototype, key, { get() { return false }, enumerable: true, configurable: true });
    Object.defineProperty(navigator, "userActivation", { value: new UserActivation(), configurable: true, enumerable: true });
    let policiesMade = 0;
    globalThis.trustedTypes = { createPolicy: (name, rules) => { policiesMade++; return { name, createScript: rules.createScript } } };
    ${setup}
    const run = (js) => (0, eval)(js);
    ${body}
  `], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe" })
  const error = await new Response(child.stderr).text()
  expect(await child.exited, error).toBe(0)
}

test("no globals, symbols, or own properties appear on the page", async () => {
  await runInPage(`
    const namesBefore = new Set(Object.getOwnPropertyNames(globalThis));
    const symbolsBefore = Object.getOwnPropertySymbols(globalThis).length;
    const navigatorBefore = Object.getOwnPropertyNames(navigator);
    const navigatorSymbolsBefore = Object.getOwnPropertySymbols(navigator).length;
    const xhrKeys = () => { const x = new XMLHttpRequest(); x.open("GET", "/x"); x.setRequestHeader("x-a", "1"); return Reflect.ownKeys(x).map(String).sort() };
    const xhrBefore = xhrKeys();
    run(pageJs); run(netJs); run(canvasJs);
    assert.deepEqual(Object.getOwnPropertyNames(globalThis).filter((n) => !namesBefore.has(n)), [], "no new globals");
    assert.equal(Object.getOwnPropertySymbols(globalThis).length, symbolsBefore, "no new symbols on window");
    assert.equal(Object.getOwnPropertySymbols(navigator).length, navigatorSymbolsBefore, "no symbols on navigator");
    assert.deepEqual(Object.getOwnPropertyNames(navigator), navigatorBefore, "sendBeacon stays on the prototype");
    assert.deepEqual(xhrKeys(), xhrBefore, "no per-request state on the XMLHttpRequest");
  `)
})

test("every wrapped function prints, names, and describes itself like the one it wraps", async () => {
  await runInPage(`
    const P = (C) => C.prototype;
    const targets = [
      [globalThis, "fetch"], [P(XMLHttpRequest), "open"], [P(XMLHttpRequest), "send"], [P(XMLHttpRequest), "setRequestHeader"],
      [Object.getPrototypeOf(navigator), "sendBeacon"], [globalThis, "EventSource"], [P(EventSource), "close"],
      [globalThis, "WebSocket"], [P(WebSocket), "send"], [globalThis, "BroadcastChannel"], [P(BroadcastChannel), "postMessage"],
      [P(BroadcastChannel), "close"], [P(EventTarget), "addEventListener"], [P(EventTarget), "removeEventListener"],
      [globalThis, "requestAnimationFrame"], [globalThis, "cancelAnimationFrame"], [P(HTMLCanvasElement), "getContext"],
      [Function.prototype, "toString"],
    ];
    const owner = (o, k) => { while (o && !Object.prototype.hasOwnProperty.call(o, k)) o = Object.getPrototypeOf(o); return o };
    const snap = (o, k) => {
      const at = owner(o, k); const d = Object.getOwnPropertyDescriptor(at, k); const f = d.value ?? d.get;
      return { fn: f, text: ts.call(f), name: f.name, length: f.length, keys: Reflect.ownKeys(f).map(String), w: d.writable, e: d.enumerable, c: d.configurable };
    };
    const before = targets.map(([o, k]) => snap(o, k));
    const uaBefore = snap(UserActivation.prototype, "isActive");
    run(pageJs); run(netJs); run(canvasJs);
    const masked = Function.prototype.toString;
    targets.forEach(([o, k], i) => {
      const a = before[i], b = snap(o, k);
      assert.notEqual(b.fn, a.fn, k + " is wrapped");
      assert.equal(masked.call(b.fn), a.text, k + " prints the original's text");
      assert.equal("" + b.fn, a.text, k + " string conversion matches");
      for (const field of ["length", "w", "e", "c"]) assert.equal(b[field], a[field], k + " " + field);
      assert.equal(b.name, a.name.replace(/^bound /, ""), k + " name (happy-dom binds some of its stand-ins)");
      // A browser method has exactly these own keys (happy-dom's stand-ins are JS functions and may have more).
      if (!/^[A-Z]/.test(k)) assert.deepEqual(b.keys, ["length", "name"], k + " own keys");
      assert.equal(Object.prototype.hasOwnProperty.call(b.fn, "prototype"), /^[A-Z]/.test(k), k + " prototype only on constructors");
      // An ordinary function, not a Proxy: a prototype cycle is refused the native way.
      assert.throws(() => Object.setPrototypeOf(b.fn, Object.create(b.fn)), TypeError, k + " rejects a cyclic prototype");
      assert.equal(Reflect.setPrototypeOf(b.fn, Object.create(b.fn)), false, k + " Reflect.setPrototypeOf refuses the cycle");
    });
    // A wrapper around a real native function prints the native form (JavaScriptCore's layout here, V8's in Chrome).
    assert.equal(masked.call(masked), ts.call(ts), "toString prints as the original toString");
    const ua = snap(UserActivation.prototype, "isActive");
    assert.notEqual(ua.fn, uaBefore.fn, "userActivation getter is wrapped");
    assert.equal(masked.call(ua.fn), uaBefore.text);
    assert.equal(ua.e, uaBefore.e, "getter keeps its enumerable attribute");
  `)
})

test("constructors keep identity, new-only behavior, and instance shape", async () => {
  await runInPage(`
    const makers = {
      EventSource: (C) => new C("https://page.test/sse"),
      WebSocket: (C) => new C("ws://127.0.0.1:9/"),
      BroadcastChannel: (C) => new C("probe"),
    };
    const shapeOf = (name) => { const C = globalThis[name]; const i = makers[name](C); const keys = Reflect.ownKeys(i).map(String).sort(); try { i.close() } catch {} return keys };
    const native = Object.fromEntries(Object.keys(makers).map((n) => [n, { C: globalThis[n], keys: shapeOf(n) }]));
    run(netJs);
    for (const name of Object.keys(makers)) {
      const C = globalThis[name];
      assert.notEqual(C, native[name].C, name + " is wrapped");
      assert.equal(C.prototype, native[name].C.prototype, name + " keeps its prototype");
      assert.equal(C.prototype.constructor, C, name + ".prototype.constructor is the wrapper");
      const inst = makers[name](C);
      assert.ok(inst instanceof C && inst instanceof native[name].C, name + " instance");
      assert.equal(inst.constructor, C);
      assert.deepEqual(Reflect.ownKeys(inst).map(String).sort(), native[name].keys, name + " instance has no extra own properties");
      try { inst.close() } catch {}
      assert.throws(() => C("x"), TypeError, name + " without new throws");
      class Sub extends C {}
      const sub = makers[name](Sub);
      assert.ok(sub instanceof Sub && sub instanceof C, name + " can be subclassed");
      try { sub.close() } catch {}
    }
  `)
})

test("userActivation reads the page's own value until Interceptor acts in the frame", async () => {
  await runInPage(`
    run(pageJs); run(netJs);
    assert.equal(navigator.userActivation.isActive, false);
    assert.equal(navigator.userActivation.hasBeenActive, false);
    const getter = Object.getOwnPropertyDescriptor(UserActivation.prototype, "isActive").get;
    assert.throws(() => getter.call({}), undefined, "a wrong receiver still reaches the native getter");
    document.dispatchEvent(new CustomEvent(CH.act));
    assert.equal(navigator.userActivation.isActive, true);
    assert.equal(navigator.userActivation.hasBeenActive, true);
  `, `
    // The stand-in getter checks its receiver like a browser getter does.
    for (const key of ["isActive", "hasBeenActive"]) Object.defineProperty(UserActivation.prototype, key, { get() { if (!(this instanceof UserActivation)) throw new TypeError("Illegal invocation"); return false }, enumerable: true, configurable: true });
  `)
})

test("no Trusted Types policy at page load; one is made on the first eval request and reused", async () => {
  await runInPage(`
    run(pageJs); run(netJs); run(canvasJs);
    assert.equal(policiesMade, 0, "nothing at page load");
    const ask = () => { const d = { name: "tt-e" }; document.dispatchEvent(new CustomEvent(CH.ttPolicy, { detail: d })); return d.policy };
    const first = ask();
    assert.ok(first && first.name === "tt-e");
    assert.equal(ask(), first, "the same policy is reused");
    assert.equal(policiesMade, 1);
    // A refused name is not tried again: each refusal is reported to the site.
    globalThis.trustedTypes.createPolicy = () => { policiesMade++; throw new TypeError("refused by trusted-types directive") };
    const refused = () => { const d = { name: "tt-s" }; document.dispatchEvent(new CustomEvent(CH.ttPolicy, { detail: d })); return d };
    const r1 = refused(), r2 = refused();
    assert.equal(r1.answered && r2.answered, true);
    assert.equal(r1.policy ?? r2.policy, undefined);
    assert.equal(policiesMade, 2, "one attempt for the refused name");
  `)
})

test("a second run in the same realm installs nothing twice; the old event names get no answer", async () => {
  await runInPage(`
    run(pageJs); run(netJs); run(canvasJs);
    const fetchOnce = globalThis.fetch, openOnce = XMLHttpRequest.prototype.open, ctxOnce = HTMLCanvasElement.prototype.getContext;
    run(pageJs); run(netJs); run(canvasJs);
    assert.equal(globalThis.fetch, fetchOnce);
    assert.equal(XMLHttpRequest.prototype.open, openOnce);
    assert.equal(HTMLCanvasElement.prototype.getContext, ctxOnce);
    let acked = false;
    document.body.addEventListener("__interceptor_click_ack", () => { acked = true }, true);
    document.body.dispatchEvent(new CustomEvent("__interceptor_click", { bubbles: true, detail: { x: 0, y: 0 } }));
    assert.equal(acked, false, "a page probing the old name hears nothing");
    let ok = false;
    document.body.addEventListener(CH.clickAck, () => { ok = true }, true);
    document.body.dispatchEvent(new CustomEvent(CH.click, { bubbles: true, detail: { x: 0, y: 0 } }));
    assert.equal(ok, true, "the content script's click bridge still answers on the build's name");
  `)
})

test("a frame from another site gets the network capture and nothing else", async () => {
  await runInPage(`
    const before = {
      fetch: globalThis.fetch, open: XMLHttpRequest.prototype.open, beacon: Object.getPrototypeOf(navigator).sendBeacon,
      add: EventTarget.prototype.addEventListener, raf: globalThis.requestAnimationFrame,
      getContext: HTMLCanvasElement.prototype.getContext,
      isActive: Object.getOwnPropertyDescriptor(UserActivation.prototype, "isActive").get,
    };
    const namesBefore = Object.getOwnPropertyNames(globalThis).length;
    run(pageJs); run(netJs); run(canvasJs);
    assert.notEqual(globalThis.fetch, before.fetch, "fetch captured");
    assert.notEqual(XMLHttpRequest.prototype.open, before.open, "XHR captured");
    assert.notEqual(Object.getPrototypeOf(navigator).sendBeacon, before.beacon, "sendBeacon captured");
    assert.equal(EventTarget.prototype.addEventListener, before.add, "no click-trust shim");
    assert.equal(globalThis.requestAnimationFrame, before.raf, "no render keep-alive");
    assert.equal(HTMLCanvasElement.prototype.getContext, before.getContext, "no canvas observer");
    assert.equal(Object.getOwnPropertyDescriptor(UserActivation.prototype, "isActive").get, before.isActive, "userActivation untouched");
    assert.equal(Object.getOwnPropertyNames(globalThis).length, namesBefore);
    assert.equal(navigator.userActivation.isActive, false);
    let ack = false;
    document.body.addEventListener(CH.clickAck, () => { ack = true }, true);
    document.body.dispatchEvent(new CustomEvent(CH.click, { bubbles: true, detail: { x: 0, y: 0 } }));
    assert.equal(ack, false, "no click bridge");
  `, `
    // Reading top.location throws across origins, as in a browser.
    Object.defineProperty(globalThis, "top", { configurable: true, get: () => ({ get location() { throw new DOMException("Blocked a frame", "SecurityError") } }) });
  `)
})

test("every shell the bundles ask for is padded (page-shells.ts lists it)", async () => {
  await runInPage(`
    const asked = new Set();
    globalThis.__askedShells = asked;
    const recording = (js) => "(function(){var __icShells=new Proxy({},{get(_,k){if(typeof k==='string')globalThis.__askedShells.add(k)}});" + js + "})()";
    run(recording(rawPage)); run(recording(rawNet)); run(recording(rawCanvas));
    delete globalThis.__askedShells;
    const listed = new Set([...PAGE_SHELLS.net, ...PAGE_SHELLS.page, ...PAGE_SHELLS.canvas]);
    const missing = [...asked].filter((k) => !listed.has(k));
    assert.deepEqual(missing, [], "unpadded shells: " + missing.join(", "));
    assert.ok(asked.size >= 15, "the bundles asked for their shells (" + asked.size + ")");
  `)
})

test("a fetch the browser refuses rejects with fetch's own message, reading the arguments once", async () => {
  await runInPage(`
    run(pageJs); run(netJs);
    let reads = 0;
    const init = { get method() { reads++; return "GET" } };
    const err = await fetch("http://[", init).then(() => null, (e) => e);
    assert.ok(err instanceof TypeError);
    assert.equal(err.message, "Failed to execute 'fetch' on 'Window': Failed to parse URL from http://[");
    assert.equal(reads, 1, "the init getter runs once, as with fetch alone");
    assert.equal(nativeFetchCalls, 0, "fetch is not called a second time with the same arguments");
    const pageErr = await fetch("/ok", { get method() { throw new RangeError("page getter") } }).then(() => null, (e) => e);
    assert.ok(pageErr instanceof RangeError && pageErr.message === "page getter", "a page's own error passes through unchanged");
    // A page's own thrown Proxy is rejected as the same object, and none of its traps run.
    let traps = 0;
    const thrown = new Proxy(new TypeError("Failed to construct 'Request': x"), { get(t, k) { traps++; return Reflect.get(t, k) }, getOwnPropertyDescriptor(t, k) { traps++; return Reflect.getOwnPropertyDescriptor(t, k) }, getPrototypeOf(t) { traps++; return Reflect.getPrototypeOf(t) }, has(t, k) { traps++; return Reflect.has(t, k) } });
    // Captured, not returned from the handler: returning it would make the promise read its "then".
    let same;
    await fetch("/ok", { get method() { throw thrown } }).catch((e) => { same = e });
    assert.ok(same === thrown, "the same object");
    assert.equal(traps, 0, "no trap of the page's Proxy ran");
  `, `
    // Chrome's Request constructor refuses a bad URL with this text (measured in Chrome for Testing 157).
    let nativeFetchCalls = 0;
    globalThis.fetch = function fetch() { nativeFetchCalls++; return Promise.reject(new TypeError("native fetch called")) };
    globalThis.Request = class Request { constructor(input, init) { if (init) void init.method; throw new TypeError("Failed to construct 'Request': Failed to parse URL from " + input) } };
  `)
})

test("an XHR sent from open()'s own readystatechange handler is still captured", async () => {
  await runInPage(`
    run(pageJs); run(netJs);
    document.dispatchEvent(new CustomEvent(CH.setOverrides, { detail: [{ urlPattern: "*xhr.test*", status: 503, body: '{"mocked":1}' }] }));
    const xhr = new XMLHttpRequest();
    let sent = false;
    xhr.addEventListener("readystatechange", () => { if (!sent) { sent = true; xhr.send() } });
    const loaded = new Promise((r) => xhr.addEventListener("load", r));
    xhr.open("GET", "https://xhr.test/a");
    await loaded;
    assert.equal(xhr.status, 503, "the override answered, so send() saw the request's state");
    assert.equal(xhr.responseText, '{"mocked":1}');
  `, `
    // Browsers fire readystatechange synchronously inside open() when it enters OPENED.
    const realOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function open(method, url) { const r = realOpen.apply(this, arguments); this.dispatchEvent(new Event("readystatechange")); return r };
  `)
})

test("a file is staged for the picker only where the picker shim is installed, and the ack is an event", async () => {
  // The content script sends from another world: Chrome hands the page world a
  // copy of the detail, so the only answer that reaches the sender is an event.
  // A frozen detail stands in for that copy: nothing written to it comes back.
  const stage = `
    const stage = () => {
      let acked = 0;
      const onAck = () => { acked++ };
      document.addEventListener(CH.stageFileAck, onAck, true);
      try { document.dispatchEvent(new CustomEvent(CH.stageFile, { detail: Object.freeze({ blobUrl: "blob:https://page.test/x", name: "a.txt", type: "text/plain" }) })) }
      finally { document.removeEventListener(CH.stageFileAck, onAck, true) }
      return acked;
    };`
  await runInPage(`${stage}
    run(pageJs); run(netJs);
    assert.equal(stage(), 1, "the shim took the file and acked with one event");
  `, `
    globalThis.showOpenFilePicker = async function showOpenFilePicker() { return [] };
  `)
  await runInPage(`${stage}
    run(pageJs); run(netJs);
    assert.equal(stage(), 0, "no showOpenFilePicker, no shim, no ack");
  `)
})
