import { expect, test } from "bun:test"
import { PAGE_SHELLS, wrapWithShells } from "../extension/src/page-shells"

// the padded shells and the stack cleanup, run under V8
// (Node), the engine Chrome and Brave use. Bun's JavaScriptCore prints a
// function's source regardless of padding, so this needs node.
const node = Bun.which("node")
const tmp = process.env.TMPDIR ?? "/tmp"

test.skipIf(!node)("under V8 every shell prints as native code and behaves like an ordinary function", async () => {
  const keys = [...PAGE_SHELLS.net, ...PAGE_SHELLS.page, ...PAGE_SHELLS.canvas]
  const table = (which: "page" | "canvas") => wrapWithShells("", which).match(/var __icShells=\{([\s\S]*)\};\n/)![1]
  const script = wrapWithShells("globalThis.__shells = __icShells;", "net").replace("var __icShells={", `var __icShells={${table("page")},${table("canvas")},`) + `
    const assert = require("node:assert/strict");
    const keys = ${JSON.stringify(keys)};
    const ts = Function.prototype.toString;
    for (const key of keys) {
      const [kind, name] = key.split(":");
      const impl = function () { return 7 };
      const fn = __shells[key](impl);
      assert.equal(ts.call(fn), kind === "g" ? "function get " + name + "() { [native code] }" : "function " + name + "() { [native code] }", key);
      assert.deepEqual(Reflect.ownKeys(fn), kind === "c" ? ["length", "name", "prototype"] : ["length", "name"], key + " own keys");
      assert.throws(() => Object.setPrototypeOf(fn, Object.create(fn)), /Cyclic __proto__ value/, key);
      assert.equal(Reflect.setPrototypeOf(fn, Object.create(fn)), false, key);
      if (kind !== "c") {
        const text = (kind === "g" ? "function get " : "function ") + name + "() { [native code] }";
        assert.throws(() => { class X extends fn {} }, (e) => e.message === "Class extends value " + text + " is not a constructor or null", key);
        assert.throws(() => new fn(), /is not a constructor/, key);
      }
      assert.throws(() => fn.arguments, /'caller', 'callee', and 'arguments'/, key);
      assert.equal(kind === "c" ? new fn() instanceof Object : fn(), kind === "c" ? true : 7, key + " calls through");
    }
    console.log("ok", keys.length);
  `
  const file = `${tmp}/page-shells-v8-${process.pid}.cjs`
  await Bun.write(file, script)
  const proc = Bun.spawnSync([node!, file])
  await Bun.$`rm -f ${file}`.quiet()
  expect(proc.stderr.toString()).toBe("")
  expect(proc.stdout.toString().trim()).toBe(`ok ${keys.length}`)
})

test.skipIf(!node)("under V8 an error the browser throws inside a wrapper, or a rejected fetch, carries only the caller's frames", async () => {
  const built = await Bun.build({ entrypoints: ["./extension/src/inject-native.ts"], target: "browser", format: "esm", define: { __INTERCEPTOR_CHANNEL__: '"tstch"' } })
  expect(built.success).toBe(true)
  const dir = `${tmp}/page-shells-${process.pid}`
  await Bun.write(`${dir}/native.mjs`, await built.outputs[0].text())
  await Bun.write(`${dir}/run.mjs`, `
    import assert from "node:assert/strict";
    // Chrome has no Error.prepareStackTrace by default; Node installs its own.
    delete Error.prepareStackTrace;
    const { wrapApply, stackSite, restack } = await import("./native.mjs");
    // Stand-in for a browser function: Chrome hides API functions from stacks, so the stand-in's own frame goes too.
    const native = function open() { throw new TypeError("Failed to execute 'open' on 'XMLHttpRequest': 'BAD' is not a valid HTTP method.") };
    const wrapped = wrapApply(native, (orig, self, args) => Reflect.apply(orig, self, args));
    function pageCaller() { return wrapped("BAD", "/") }
    try { pageCaller(); assert.fail("no throw") } catch (e) {
      assert.match(e.stack.split("\\n")[1], /at pageCaller /, e.stack);
    }
    // A page callback's own error keeps its stack.
    const callsBack = wrapApply(function each(cb) { return cb() }, (orig, self, args) => Reflect.apply(orig, self, args));
    try { callsBack(function pageCallback() { throw new RangeError("page") }) } catch (e) { assert.match(e.stack.split("\\n")[1], /at pageCallback /) }
    // fetch: the rejection's stack is taken at the call, without our frames.
    const fetchLike = function fetch() { return Promise.reject(new TypeError("Failed to fetch")) };
    const wrappedFetch = wrapApply(fetchLike, (orig, self, args, shellFn) => {
      const site = stackSite(shellFn);
      return Reflect.apply(orig, self, args).catch((err) => { restack(err, site); throw err });
    });
    function pageFetches() { return wrappedFetch("https://x.test/") }
    await pageFetches().then(() => assert.fail("resolved"), (e) => {
      assert.match(e.stack, /^TypeError: Failed to fetch\\n    at pageFetches /, e.stack);
      assert.equal(Object.prototype.hasOwnProperty.call(Error, "prepareStackTrace"), false, "no prepareStackTrace left behind");
    });
    // A page's own formatter is called with the page's frames, as V8 would, and stays installed.
    const pageFormat = (err, frames) => "PAGE:" + frames.map((f) => f.getFunctionName()).join(",");
    Error.prepareStackTrace = pageFormat;
    function pageFetchesAgain() { return wrappedFetch("https://x.test/") }
    await pageFetchesAgain().then(() => assert.fail("resolved"), (e) => {
      assert.match(e.stack, /^PAGE:pageFetchesAgain/, e.stack);
      assert.equal(Error.prepareStackTrace, pageFormat);
    });
    delete Error.prepareStackTrace;
    console.log("ok");
  `)
  const proc = Bun.spawnSync([node!, `${dir}/run.mjs`])
  await Bun.$`rm -rf ${dir}`.quiet()
  expect(proc.stderr.toString()).toBe("")
  expect(proc.stdout.toString().trim()).toBe("ok")
})
