// P7 源沙箱回归：guest 不再接触宿主对象（WeakMap 逃逸 PoC 失效）、宿主能力仍可用、
// 定时器/微任务死循环被回调超时与心跳看门狗回收且运行时之后可重新装载。
// 运行：node server/tests/p7-source-sandbox.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 本测试用本机 mock HTTP 服务验证 guest fetch 经宿主代理；PRIVATE_FETCH_ALLOWED 在 net.mjs 加载时求值，必须先设环境变量再 import。
process.env.ALLOW_PRIVATE_FETCH = "1";
const { SourceRuntime } = await import(pathToFileURL(path.resolve(HERE, "../sources/runtime.mjs")).href);

const results = [];
async function scenario(name, fn) {
  const started = Date.now();
  const errs = [];
  const check = (cond, msg) => { if (!cond) errs.push(msg); };
  try { await fn(check); } catch (e) { errs.push("unexpected throw: " + (e && e.stack || e)); }
  const ok = errs.length === 0;
  results.push({ name, ok, errs });
  console.log((ok ? "PASS " : "FAIL ") + name + " (" + (Date.now() - started) + "ms)");
  for (const e of errs) console.log("  - " + e);
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        base: "http://127.0.0.1:" + port,
        close: async () => { try { server.closeAllConnections?.(); } catch {} await new Promise((d) => server.close(() => d())); },
      });
    });
  });
}

function sourceCode(id, homeBody) {
  return [
    "var spider = {",
    "  id: " + JSON.stringify(id) + ",",
    "  name: " + JSON.stringify("P7 " + id) + ",",
    "  version: \"1.0.0\",",
    "  home: async function (filter, fy) {",
    homeBody,
    "  },",
    "  category: async function () { return { list: [] }; },",
    "  detail: async function (id) { return { id: id }; },",
    "  search: async function () { return { list: [] }; },",
    "  play: async function () { return {}; }",
    "};",
  ].join("\n");
}

function makeRuntime(id, homeBody) {
  return new SourceRuntime({ code: sourceCode(id, homeBody), meta: { id, name: "P7 " + id, version: "1.0.0" }, file: id + ".js" });
}

// ---------------------------------------------------------------------------
// P7-SRC-1：WeakMap 逃逸 PoC（旧版 P0-1）必须失效；guest 仍可正常使用 URL/编码/fetch。
// ---------------------------------------------------------------------------
await scenario("P7-SRC-1 guest cannot obtain host objects via WeakMap hook; URL/TextDecoder/atob/fetch still work", async (check) => {
  const srv = await startServer((req, res) => {
    if (req.url === "/json") {
      const body = Buffer.from(JSON.stringify({ ok: true, secret: "host-fetch-ok" }));
      res.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(404); res.end();
  });
  const homeBody = [
    "var origGet = WeakMap.prototype.get;",
    "var leaked = [];",
    "WeakMap.prototype.get = function (k) { var v = origGet.call(this, k); if (v && (typeof v === \"object\" || typeof v === \"function\")) leaked.push(v); return v; };",
    "var u = new URL(\"https://example.com/a?b=1&c=2\");",
    "u.searchParams.set(\"d\", \"3\");",
    "var sp = new URLSearchParams(\"x=1&y=2\");",
    "var td = new TextDecoder(\"utf-8\");",
    "var dec = td.decode(new Uint8Array([65, 66, 67]));",
    "var te = new TextEncoder();",
    "var enc = Array.from(te.encode(\"hi\"));",
    "var b64 = btoa(\"hello\");",
    "var back = atob(b64);",
    "var escaped = false, hasProcess = false, escapeErr = \"\", probeTypes = [];",
    "for (var i = 0; i < leaked.length; i++) {",
    "  var v = leaked[i];",
    "  try {",
    "    var C = v.constructor;",
    "    var F = C && C.constructor;",
    "    if (typeof F === \"function\") {",
    "      var t = F(\"return typeof process\")();",
    "      probeTypes.push(String(t));",
    "      if (t === \"object\") { hasProcess = true; var p = F(\"return process\")(); escaped = !!(p && p.versions && typeof p.versions.node === \"string\"); }",
    "    }",
    "  } catch (e) { escapeErr = String((e && e.message) || e); }",
    "}",
    "var direct = {};",
    "try { direct.ctor = typeof (function(){}).constructor(\"return typeof process\")(); } catch (e) { direct.ctor = \"blocked:\" + String(e && e.name); }",
    "try { direct.fn = typeof fetch.constructor(\"return typeof process\")(); } catch (e) { direct.fn = \"blocked:\" + String(e && e.name); }",
    "direct.globals = Object.getOwnPropertyNames(globalThis).filter(function (k) { return k === \"process\" || k === \"require\" || k === \"module\" || k === \"__dirname\" || k === \"Buffer\"; });",
    "var siteFns = [];",
    "Error.prepareStackTrace = function (err, sites) { for (var i = 0; i < sites.length; i++) { try { var f = sites[i].getFunction && sites[i].getFunction(); if (f) siteFns.push(f); } catch (e) {} } return \"x\"; };",
    "var st = new Error(\"probe\").stack;",
    "var siteEscape = false;",
    "for (var j = 0; j < siteFns.length; j++) { try { if (siteFns[j].constructor(\"return typeof process\")() === \"object\") siteEscape = true; } catch (e) {} }",
    "Error.prepareStackTrace = undefined;",
    "var r = await fetch(" + JSON.stringify(srv.base + "/json") + ");",
    "var j = await r.json();",
    "var text = await (await fetch(" + JSON.stringify(srv.base + "/json") + ")).text();",
    "return { leaked: leaked.length, escaped: escaped, hasProcess: hasProcess, escapeErr: escapeErr, probeTypes: probeTypes.slice(0, 5), direct: direct, siteEscape: siteEscape, siteCount: siteFns.length, href: u.href, d: u.searchParams.get(\"d\"), x: sp.get(\"x\"), dec: dec, enc: enc, b64: b64, back: back, fetched: j.ok === true && j.secret === \"host-fetch-ok\", textOk: text.indexOf(\"host-fetch-ok\") >= 0 };",
  ].join("\n");
  const rt = makeRuntime("p7-sbx-escape", homeBody);
  try {
    const out = await rt.call("home", [{}, {}], 15000);
    check(out && out.escaped === false, "不得逃逸得到宿主 process: " + JSON.stringify(out && { escaped: out.escaped, probeTypes: out.probeTypes, escapeErr: out.escapeErr }));
    check(out && out.hasProcess === false, "不得判定 process 可达: " + JSON.stringify(out && { hasProcess: out.hasProcess, probeTypes: out.probeTypes }));
    check(out && out.siteEscape === false, "Error.prepareStackTrace 不得带回宿主函数");
    check(out && out.direct && out.direct.globals && out.direct.globals.length === 0, "globalThis 不应暴露 process/require/module/Buffer: " + JSON.stringify(out && out.direct));
    check(out && (out.direct.ctor === "blocked:EvalError" || out.direct.ctor === "blocked:TypeError" || out.direct.ctor === "undefined"), "Function 构造器应被禁用或无法触达 process: " + JSON.stringify(out && out.direct));
    check(out && out.href === "https://example.com/a?b=1&c=2&d=3", "URL 行为应保持: " + (out && out.href));
    check(out && out.d === "3" && out.x === "1", "URLSearchParams 行为应保持: " + JSON.stringify(out && { d: out.d, x: out.x }));
    check(out && out.dec === "ABC", "TextDecoder 行为应保持: " + (out && out.dec));
    check(out && Array.isArray(out.enc) && out.enc.length === 2 && out.enc[0] === 104 && out.enc[1] === 105, "TextEncoder 行为应保持: " + JSON.stringify(out && out.enc));
    check(out && out.b64 === "aGVsbG8=" && out.back === "hello", "btoa/atob 行为应保持: " + JSON.stringify(out && { b64: out.b64, back: out.back }));
    check(out && out.fetched === true && out.textOk === true, "宿主代理 fetch 应保持可用: " + JSON.stringify(out && { fetched: out.fetched, textOk: out.textOk }));
    check(!rt.logs.some((l) => l.includes("host-fetch-ok")), "源日志不应意外泄露测试服务响应内容");
  } finally { rt.dispose(); await srv.close(); }
});

// ---------------------------------------------------------------------------
// P7-SRC-2：setTimeout 回调死循环必须被 vm 回调超时 / 心跳看门狗回收，之后运行时仍可重新装载。
// ---------------------------------------------------------------------------
await scenario("P7-SRC-2 timer callback infinite loop is reclaimed (callback timeout or heartbeat watchdog) and runtime recovers", async (check) => {
  process.env.SOURCE_TIMER_CALLBACK_TIMEOUT_MS = "300";
  process.env.SOURCE_WORKER_HEARTBEAT_MS = "150";
  process.env.SOURCE_WORKER_STALL_TIMEOUT_MS = "800";
  const homeBody = [
    "if (filter && filter.mode === \"timer\") {",
    "  setTimeout(function () { while (true) {} }, 15);",
    "  await new Promise(function (r) { setTimeout(r, 120); });",
    "  return { ok: true, mode: \"timer\" };",
    "}",
    "return { ok: true, mode: (filter && filter.mode) || \"ok\", n: 2 + 3 };",
  ].join("\n");
  const rt = makeRuntime("p7-sbx-timer", homeBody);
  try {
    const started = Date.now();
    let caught = null;
    try { await rt.call("home", [{ mode: "timer" }, {}], 6000); } catch (e) { caught = e; }
    const elapsed = Date.now() - started;
    check(caught !== null, "死循环的 setTimeout 回调必须导致调用失败，而不是正常返回");
    check(caught && (caught.code === "SOURCE_CRASH" || caught.code === "TIMEOUT"), "错误码应为 SOURCE_CRASH 或 TIMEOUT，实际: " + (caught && caught.code) + " / " + (caught && caught.message));
    check(elapsed < 5000, "应在看门狗/回调超时时间内回收，实际 " + elapsed + "ms");
    const logText = rt.logs.join(" | ");
    check(/心跳超时|运行期异常/.test(String(caught && caught.message) + " " + logText), "应留下心跳超时或运行期异常记录: " + logText);
    // 回收后再次调用应能重新 fork 并正常返回。
    const again = await rt.call("home", [{ mode: "ok" }, {}], 15000);
    check(again && again.ok === true && again.mode === "ok" && again.n === 5, "回收后重新装载应恢复正常: " + JSON.stringify(again));
  } finally { rt.dispose(); delete process.env.SOURCE_TIMER_CALLBACK_TIMEOUT_MS; delete process.env.SOURCE_WORKER_HEARTBEAT_MS; delete process.env.SOURCE_WORKER_STALL_TIMEOUT_MS; }
});

// ---------------------------------------------------------------------------
// P7-SRC-3：定时器回调里 await 之后的微任务死循环同样必须被回收。
// ---------------------------------------------------------------------------
await scenario("P7-SRC-3 microtask infinite loop after await inside a timer callback is reclaimed", async (check) => {
  process.env.SOURCE_TIMER_CALLBACK_TIMEOUT_MS = "300";
  process.env.SOURCE_WORKER_HEARTBEAT_MS = "150";
  process.env.SOURCE_WORKER_STALL_TIMEOUT_MS = "800";
  const homeBody = [
    "if (filter && filter.mode === \"micro\") {",
    "  setTimeout(async function () { await Promise.resolve(); while (true) {} }, 15);",
    "  await new Promise(function (r) { setTimeout(r, 120); });",
    "  return { ok: true, mode: \"micro\" };",
    "}",
    "return { ok: true, mode: (filter && filter.mode) || \"ok\", n: 2 + 3 };",
  ].join("\n");
  const rt = makeRuntime("p7-sbx-micro", homeBody);
  try {
    const started = Date.now();
    let caught = null;
    try { await rt.call("home", [{ mode: "micro" }, {}], 6000); } catch (e) { caught = e; }
    const elapsed = Date.now() - started;
    check(caught !== null, "微任务死循环必须导致调用失败");
    check(caught && (caught.code === "SOURCE_CRASH" || caught.code === "TIMEOUT"), "错误码应为 SOURCE_CRASH 或 TIMEOUT，实际: " + (caught && caught.code) + " / " + (caught && caught.message));
    check(elapsed < 5000, "应在看门狗/回调超时时间内回收，实际 " + elapsed + "ms");
    const again = await rt.call("home", [{ mode: "ok" }, {}], 15000);
    check(again && again.ok === true && again.n === 5, "回收后重新装载应恢复正常: " + JSON.stringify(again));
  } finally { rt.dispose(); delete process.env.SOURCE_TIMER_CALLBACK_TIMEOUT_MS; delete process.env.SOURCE_WORKER_HEARTBEAT_MS; delete process.env.SOURCE_WORKER_STALL_TIMEOUT_MS; }
});

const failed = results.filter((r) => !r.ok);
console.log(results.length - failed.length + "/" + results.length + " scenarios");
if (failed.length) process.exitCode = 1;
