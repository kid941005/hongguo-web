#!/usr/bin/env node
// P2-04 / P2-14 专项回归：源脚本宿主限额、流式取回、调用生命周期与源安装原子性。
// 用法：node server/tests/p2-source-limits.mjs [scenario ...]
// 基线对照：HONGGUO_APP_ROOT=D:/dsh/codex/test-artifacts/audit/baseline-v0.18.0 node server/tests/p2-source-limits.mjs
// 被测代码通过环境变量 HONGGUO_APP_ROOT 指定（默认本仓库 app 根）；测试本身只使用 Node 内置模块与仓库公开导出。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "../..");
const ROOT = process.env.HONGGUO_APP_ROOT ? path.resolve(process.env.HONGGUO_APP_ROOT) : DEFAULT_ROOT;
const SCENARIO = process.env.P2_SCENARIO || "";
const MB = 1024 * 1024;

const PROFILES = {
  concurrency: {
    SOURCE_FETCH_MAX_BYTES: "131072", SOURCE_FETCH_PER_SOURCE: "3", SOURCE_FETCH_GLOBAL: "5",
    SOURCE_FETCH_CALL_MAX_REQUESTS: "80", SOURCE_FETCH_CALL_RATE: "500", SOURCE_FETCH_CALL_BURST: "80",
    SOURCE_FETCH_CALL_MAX_BYTES: String(262144), SOURCE_FETCH_GLOBAL_MAX_BYTES: String(393216),
  },
  stream: {
    SOURCE_FETCH_MAX_BYTES: "131072", SOURCE_FETCH_PER_SOURCE: "3", SOURCE_FETCH_GLOBAL: "5",
    SOURCE_FETCH_CALL_MAX_REQUESTS: "100", SOURCE_FETCH_CALL_RATE: "500", SOURCE_FETCH_CALL_BURST: "100",
    SOURCE_FETCH_CALL_MAX_BYTES: String(4 * MB), SOURCE_FETCH_GLOBAL_MAX_BYTES: String(8 * MB),
  },
  rate: {
    SOURCE_FETCH_MAX_BYTES: "131072", SOURCE_FETCH_PER_SOURCE: "4", SOURCE_FETCH_GLOBAL: "8",
    SOURCE_FETCH_CALL_MAX_REQUESTS: "100", SOURCE_FETCH_CALL_RATE: "1", SOURCE_FETCH_CALL_BURST: "2",
    SOURCE_FETCH_CALL_MAX_BYTES: String(4 * MB), SOURCE_FETCH_GLOBAL_MAX_BYTES: String(8 * MB),
  },
  count: {
    SOURCE_FETCH_MAX_BYTES: "131072", SOURCE_FETCH_PER_SOURCE: "4", SOURCE_FETCH_GLOBAL: "8",
    SOURCE_FETCH_CALL_MAX_REQUESTS: "4", SOURCE_FETCH_CALL_RATE: "100", SOURCE_FETCH_CALL_BURST: "100",
    SOURCE_FETCH_CALL_MAX_BYTES: String(4 * MB), SOURCE_FETCH_GLOBAL_MAX_BYTES: String(8 * MB),
  },
  "inflight-call": {
    SOURCE_FETCH_MAX_BYTES: "131072", SOURCE_FETCH_PER_SOURCE: "3", SOURCE_FETCH_GLOBAL: "5",
    SOURCE_FETCH_CALL_MAX_REQUESTS: "50", SOURCE_FETCH_CALL_RATE: "500", SOURCE_FETCH_CALL_BURST: "50",
    SOURCE_FETCH_CALL_MAX_BYTES: String(65536), SOURCE_FETCH_GLOBAL_MAX_BYTES: String(8 * MB),
  },
  "inflight-global": {
    SOURCE_FETCH_MAX_BYTES: "131072", SOURCE_FETCH_PER_SOURCE: "3", SOURCE_FETCH_GLOBAL: "5",
    SOURCE_FETCH_CALL_MAX_REQUESTS: "50", SOURCE_FETCH_CALL_RATE: "500", SOURCE_FETCH_CALL_BURST: "50",
    SOURCE_FETCH_CALL_MAX_BYTES: String(8 * MB), SOURCE_FETCH_GLOBAL_MAX_BYTES: String(98304),
  },
  lifecycle: {
    SOURCE_FETCH_MAX_BYTES: "131072", SOURCE_FETCH_PER_SOURCE: "3", SOURCE_FETCH_GLOBAL: "5",
    SOURCE_FETCH_CALL_MAX_REQUESTS: "100", SOURCE_FETCH_CALL_RATE: "500", SOURCE_FETCH_CALL_BURST: "100",
    SOURCE_FETCH_CALL_MAX_BYTES: String(4 * MB), SOURCE_FETCH_GLOBAL_MAX_BYTES: String(8 * MB),
  },
  manager: {},
  builtins: {},
};

// ---------------------------------------------------------------------------
// 父进程：每个场景在独立子进程、独立限额环境变量下运行。
// ---------------------------------------------------------------------------
if (!SCENARIO) {
  const requested = process.argv.slice(2).filter((x) => x && !x.startsWith("-"));
  const names = requested.length ? requested : Object.keys(PROFILES);
  let failed = 0;
  console.log("[p2-source-limits] root=" + ROOT + " node=" + process.execPath);
  console.log("[p2-source-limits] scenarios=" + names.join(","));
  for (const name of names) {
    if (!PROFILES[name]) {
      console.log("[p2-source-limits] " + name + ": FAIL unknown scenario");
      failed++;
      continue;
    }
    const started = Date.now();
    const child = spawn(process.execPath, [__filename], {
      env: { ...process.env, P2_SCENARIO: name, HONGGUO_APP_ROOT: ROOT, ALLOW_PRIVATE_FETCH: "1", ...PROFILES[name] },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, 90000);
    const result = await new Promise((resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal }));
      child.on("error", (error) => resolve({ code: -1, signal: null, error }));
    });
    clearTimeout(timer);
    if (out) process.stdout.write(out.endsWith("\n") ? out : out + "\n");
    if (err) process.stderr.write(err.endsWith("\n") ? err : err + "\n");
    const marker = out.split(/\r?\n/).some((line) => line.startsWith("SCENARIO " + name + " OK "));
    const ok = !timedOut && result.code === 0 && !result.signal && marker;
    console.log("[p2-source-limits] " + name + ": " + (ok ? "PASS" : "FAIL") + " exit=" + result.code + " signal=" + (result.signal || "-") + " time=" + (Date.now() - started) + "ms" + (timedOut ? " TIMEOUT" : ""));
    if (!ok) failed++;
  }
  console.log("[p2-source-limits] SUMMARY " + (names.length - failed) + "/" + names.length + " scenarios passed; root=" + ROOT);
  process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------------------
// 子进程公共工具
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passCount = 0;
const failures = [];
let SourceRuntime = null;
let SourceManager = null;

async function check(name, fn) {
  try {
    await fn();
    passCount++;
    console.log("  PASS " + name);
  } catch (error) {
    failures.push(name);
    console.log("  FAIL " + name + ": " + ((error && error.message) || String(error)));
  }
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("clientError", (_error, socket) => { try { socket.destroy(); } catch {} });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        server,
        base: "http://127.0.0.1:" + port,
        close: async () => {
          try { server.closeAllConnections?.(); } catch {}
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function sendJson(res, value, status = 200) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(body.length) });
  res.end(body);
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { if (await predicate()) return true; } catch {}
    await sleep(20);
  }
  return false;
}

function sourceCode(id, homeBody, extra = "") {
  return [
    "var spider = {",
    "  id: " + JSON.stringify(id) + ",",
    "  name: " + JSON.stringify("P2 " + id) + ",",
    "  version: \"1.0.0\",",
    "  home: async function (filter, fy) {",
    homeBody,
    "  },",
    "  category: async function () { return { list: [] }; },",
    "  detail: async function (id) { return { id: id, title: \"detail-ok\" }; },",
    "  search: async function () { return { list: [] }; },",
    "  play: async function () { return {}; }",
    "};",
    extra,
  ].join("\n");
}

function makeRuntime(id, homeBody, extra = "") {
  const rt = new SourceRuntime({
    code: sourceCode(id, homeBody, extra),
    meta: { id, name: "P2 " + id, version: "1.0.0" },
    file: id + ".js",
  });
  return rt;
}

function categoryFetchExtra(base) {
  return [
    "var catBase = " + JSON.stringify(base) + ";",
    "spider.category = async function () { var r = await fetch(catBase + \"/json\"); return await r.json(); };",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// 场景：并发（48+48 个 fetch 同时发起，按源+全局信号量节流）
// ---------------------------------------------------------------------------
async function scenarioConcurrency() {
  const stats = { active: 0, peak: 0, bySrc: {}, peakBySrc: {} };
  const srv = await startServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/hold") { res.writeHead(404); res.end(); return; }
    const src = u.searchParams.get("src") || "";
    stats.active++;
    stats.peak = Math.max(stats.peak, stats.active);
    stats.bySrc[src] = (stats.bySrc[src] || 0) + 1;
    stats.peakBySrc[src] = Math.max(stats.peakBySrc[src] || 0, stats.bySrc[src]);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      stats.active--;
      stats.bySrc[src]--;
    };
    res.on("close", finish);
    setTimeout(() => {
      if (res.destroyed || res.writableEnded) { finish(); return; }
      finish();
      try { sendJson(res, { ok: true, src }); } catch {}
    }, 80);
  });
  const rts = [];
  try {
    const buildHome = (src) => {
      const baseLine = "var base = " + JSON.stringify(srv.base) + ";";
      const body = [
        "var list = [];",
        "for (var i = 0; i < 48; i++) {",
        "  list.push(fetch(base + \"/hold?src=" + src + "&i=\" + i).then(function (r) { return r.json(); }).catch(function (e) { return { ok: false, code: e.code, message: e.message }; }));",
        "}",
        "var out = await Promise.all(list);",
        "return { ok: out.filter(function (x) { return x && x.ok === true; }).length, errors: out.filter(function (x) { return x && x.ok !== true; }).slice(0, 3) };",
      ].join("\n");
      return baseLine + "\n" + body;
    };
    await check("48+48 concurrent fetches are throttled by per-source(3) and global(5) semaphores", async () => {
      const rtA = makeRuntime("p2-conc-a", buildHome("A"));
      const rtB = makeRuntime("p2-conc-b", buildHome("B"));
      rts.push(rtA, rtB);
      const results = await Promise.all([rtA.call("home", [{}, false]), rtB.call("home", [{}, false])]);
      assert.equal(results[0].ok, 48, "source A must complete all 48 fetches; errors=" + JSON.stringify(results[0].errors));
      assert.equal(results[1].ok, 48, "source B must complete all 48 fetches; errors=" + JSON.stringify(results[1].errors));
      assert.ok(stats.peak >= 2, "fetches must actually overlap, peak=" + stats.peak);
      assert.ok(stats.peak <= 5, "global host fetch peak " + stats.peak + " must be <= 5");
      assert.ok((stats.peakBySrc.A || 0) <= 3, "source A peak " + stats.peakBySrc.A + " must be <= 3");
      assert.ok((stats.peakBySrc.B || 0) <= 3, "source B peak " + stats.peakBySrc.B + " must be <= 3");
      assert.ok((stats.peakBySrc.A || 0) >= 2 && (stats.peakBySrc.B || 0) >= 2, "both sources should use their slots; A=" + stats.peakBySrc.A + " B=" + stats.peakBySrc.B);
      assert.equal(rtA.activeFetches?.size, 0, "source A activeFetches must be empty after call");
      assert.equal(rtB.activeFetches?.size, 0, "source B activeFetches must be empty after call");
      assert.equal(rtA.pendingCalls.size, 0, "source A pendingCalls must be empty after call");
      assert.equal(rtB.pendingCalls.size, 0, "source B pendingCalls must be empty after call");
    });
    console.log("  concurrency stats: " + JSON.stringify(stats));
  } finally {
    for (const rt of rts) { try { rt.dispose(); } catch {} }
    await srv.close();
  }
}

// ---------------------------------------------------------------------------
// 场景：流式取回、解压后限额、近阈值与早停
// ---------------------------------------------------------------------------
function streamHome(base, max) {
  return [
    "const base = " + JSON.stringify(base) + ";",
    "async function grab(path, mode) {",
    "  const r = await fetch(base + path);",
    "  if (mode === \"json\") return await r.json();",
    "  if (mode === \"bytes\") return Array.from(new Uint8Array(await r.arrayBuffer()));",
    "  return await r.text();",
    "}",
    "async function expectFail(path) {",
    "  try { const r = await fetch(base + path); const t = await r.text(); return { ok: true, len: t.length }; }",
    "  catch (e) { return { ok: false, code: e.code, message: e.message }; }",
    "}",
    "const out = {};",
    "out.json = await grab(\"/json\", \"json\");",
    "out.text = await grab(\"/text\");",
    "out.bytes = await grab(\"/bytes\", \"bytes\");",
    "const doc = html.parse(await grab(\"/html\"));",
    "out.htmlId = doc.find(\".card\").attr(\"data-id\");",
    "out.htmlText = doc.find(\".card a\").text();",
    "out.gzip = await grab(\"/gzip\");",
    "out.br = await grab(\"/br\");",
    "out.deflate = await grab(\"/deflate\");",
    "out.deflateRaw = await grab(\"/deflate-raw\");",
    "out.exactLen = (await grab(\"/exact?size=" + max + "\")).length;",
    "out.gzipExactLen = (await grab(\"/gzip-exact?size=" + max + "\")).length;",
    "out.over = await expectFail(\"/over?size=" + (max + 1) + "\");",
    "out.gzipOver = await expectFail(\"/gzip-over?size=" + (max + 1) + "\");",
    "out.endless = await expectFail(\"/endless?key=endless\");",
    "const startedBomb = Date.now();",
    "out.bomb = await expectFail(\"/bomb?key=bomb\");",
    "out.bombElapsed = Date.now() - startedBomb;",
    "return out;",
  ].join("\n");
}

async function scenarioStream() {
  const MAX = Number(process.env.SOURCE_FETCH_MAX_BYTES);
  const plain = "红果流式解码正常-" + "x".repeat(2048);
  const plainBuf = Buffer.from(plain, "utf8");
  const gz = zlib.gzipSync(plainBuf);
  const br = zlib.brotliCompressSync(plainBuf);
  const deflateZlib = zlib.deflateSync(plainBuf);
  const deflateRaw = zlib.deflateRawSync(plainBuf);
  const gzipExact = zlib.gzipSync(Buffer.alloc(MAX, 0x62), { level: 1 });
  const gzipOver = zlib.gzipSync(Buffer.alloc(MAX + 1, 0x63), { level: 1 });
  const bomb = zlib.gzipSync(Buffer.alloc(64 * MB, 0), { level: 9 });
  const stats = new Map();

  const streamChunks = (res, total, chunkSize, byte) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    const chunk = Buffer.alloc(chunkSize, byte);
    let sent = 0;
    const pump = () => {
      if (res.destroyed || res.writableEnded) return;
      if (sent >= total) { try { res.end(); } catch {} return; }
      const n = Math.min(chunkSize, total - sent);
      sent += n;
      let ok = true;
      try { ok = res.write(n === chunkSize ? chunk : chunk.subarray(0, n)); } catch { return; }
      if (ok) pump(); else res.once("drain", pump);
    };
    pump();
  };

  const srv = await startServer((req, res) => {
    res.on("error", () => {});
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    if (p === "/json") return sendJson(res, { hello: "世界", n: 3 });
    if (p === "/text") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": String(Buffer.byteLength("红果 text ok")) }); res.end("红果 text ok"); return; }
    if (p === "/bytes") { const b = Buffer.from([0, 1, 2, 3, 254, 255]); res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(b.length) }); res.end(b); return; }
    if (p === "/html") {
      const htmlText = "<div class=\"card\" data-id=\"42\"><a href=\"/v/42\">测试标题</a></div>";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(htmlText)) });
      res.end(htmlText);
      return;
    }
    if (p === "/gzip") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "gzip", "content-length": String(gz.length) }); res.end(gz); return; }
    if (p === "/br") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "br", "content-length": String(br.length) }); res.end(br); return; }
    if (p === "/deflate") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "deflate", "content-length": String(deflateZlib.length) }); res.end(deflateZlib); return; }
    if (p === "/deflate-raw") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "deflate", "content-length": String(deflateRaw.length) }); res.end(deflateRaw); return; }
    if (p === "/exact") { streamChunks(res, Number(u.searchParams.get("size")), 8192, 0x61); return; }
    if (p === "/over") { streamChunks(res, Number(u.searchParams.get("size")), 8192, 0x61); return; }
    if (p === "/gzip-exact") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "gzip", "content-length": String(gzipExact.length) }); res.end(gzipExact); return; }
    if (p === "/gzip-over") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "gzip", "content-length": String(gzipOver.length) }); res.end(gzipOver); return; }
    if (p === "/endless") {
      const key = u.searchParams.get("key") || "endless";
      const rec = { sent: 0, closed: false, completed: false, closedAt: 0 };
      stats.set(key, rec);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.on("close", () => { rec.closed = true; rec.closedAt = Date.now(); });
      const chunk = Buffer.alloc(4096, 0x65);
      const limit = 24 * MB;
      let stopped = false;
      res.on("close", () => { stopped = true; });
      const pump = () => {
        if (stopped || res.destroyed || res.writableEnded) return;
        while (rec.sent < limit) {
          if (stopped || res.destroyed) return;
          rec.sent += chunk.length;
          let ok = true;
          try { ok = res.write(chunk); } catch { return; }
          if (!ok) { res.once("drain", pump); return; }
        }
        rec.completed = true;
        try { res.end(); } catch {}
      };
      pump();
      return;
    }
    if (p === "/bomb") {
      const key = u.searchParams.get("key") || "bomb";
      const rec = { full: bomb.length, sent: 0, closed: false, closedEarly: false, completed: false };
      stats.set(key, rec);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "gzip" });
      let offset = 0;
      let timer = null;
      res.on("close", () => { rec.closed = true; rec.closedEarly = !rec.completed; if (timer) clearTimeout(timer); });
      const pump = () => {
        if (res.destroyed || res.writableEnded || rec.completed) return;
        if (offset >= bomb.length) { rec.completed = true; try { res.end(); } catch {} return; }
        const piece = bomb.subarray(offset, offset + 512);
        offset += piece.length;
        rec.sent += piece.length;
        try { res.write(piece); } catch { return; }
        timer = setTimeout(pump, 5);
      };
      pump();
      return;
    }
    res.writeHead(404); res.end();
  });

  const rts = [];
  try {
    await check("JSON/text/bytes/html and gzip/br/deflate(zlib+raw) decode correctly; exact-limit passes", async () => {
      const rt = makeRuntime("p2-stream", streamHome(srv.base, MAX), categoryFetchExtra(srv.base));
      rts.push(rt);
      const out = await rt.call("home", [{}, false], 30000);
      assert.deepEqual(out.json, { hello: "世界", n: 3 });
      assert.equal(out.text, "红果 text ok");
      assert.deepEqual(out.bytes, [0, 1, 2, 3, 254, 255]);
      assert.equal(out.htmlId, "42");
      assert.equal(out.htmlText, "测试标题");
      assert.equal(out.gzip, plain, "gzip should be decoded transparently");
      assert.equal(out.br, plain, "br should be decoded transparently");
      assert.equal(out.deflate, plain, "zlib deflate should be decoded transparently");
      assert.equal(out.deflateRaw, plain, "raw deflate should be decoded transparently");
      assert.equal(out.exactLen, MAX, "chunked body exactly at the limit without Content-Length must pass");
      assert.equal(out.gzipExactLen, MAX, "compressed body decoding exactly to the limit must pass");
      assert.equal(out.over.ok, false, "chunked body of max+1 must fail");
      assert.equal(out.over.code, "TOO_BIG", "chunked over-limit must report TOO_BIG, got " + JSON.stringify(out.over));
      assert.equal(out.gzipOver.ok, false, "compressed body decoding to max+1 must fail");
      assert.equal(out.gzipOver.code, "TOO_BIG", "compressed over-limit must report TOO_BIG, got " + JSON.stringify(out.gzipOver));
      assert.equal(out.endless.ok, false, "endless response must fail");
      assert.equal(out.endless.code, "TOO_BIG", "endless response must report TOO_BIG, got " + JSON.stringify(out.endless));
      assert.ok(out.bombElapsed < 2000, "gzip bomb must abort early, elapsed=" + out.bombElapsed);
      const recEndless = stats.get("endless") || { sent: 0 };
      const recBomb = stats.get("bomb") || { sent: 0, full: 0 };
      // 注意：recEndless.sent 是服务端交给 socket 的字节数，包含内核发送缓冲里尚未被客户端读取的部分（Linux loopback 可达 2.5MB 以上），
      // 不能按 2*MB 卡服务端写入量；客户端是否提前中止由 out.endless.code === "TOO_BIG"、服务端未写完 24MB 且观察到 close 来验证。
      assert.ok((recEndless.sent || 0) < 24 * MB, "endless download must abort before the 24MB stream finishes, server sent=" + recEndless.sent);
      assert.equal(recEndless.completed, false, "endless server should not finish writing 24MB; sent=" + recEndless.sent);
      assert.ok((recBomb.sent || 0) < (recBomb.full || 0), "gzip bomb connection must close before full compressed body, sent=" + recBomb.sent + " full=" + recBomb.full);
      assert.equal(rt.activeFetches?.size, 0, "activeFetches must be empty after aborts");
      console.log("  stream stats: endlessSent=" + recEndless.sent + " bombSent=" + recBomb.sent + "/" + recBomb.full + " bombElapsed=" + out.bombElapsed + "ms");
    });
    await check("gzip bomb/over-limit connections are actually closed and runtime remains usable", async () => {
      const rt = rts[0];
      const closedEndless = await waitFor(() => stats.get("endless")?.closed, 1000);
      const closedBomb = await waitFor(() => stats.get("bomb")?.closed, 1000);
      assert.equal(closedEndless, true, "endless server must observe client close");
      assert.equal(closedBomb, true, "bomb server must observe client close");
      assert.equal(stats.get("bomb")?.closedEarly, true, "bomb must close before server completes the stream");
      assert.equal(rt.activeFetches?.size, 0, "activeFetches must stay empty");
      const cat = await rt.call("category", [], 5000);
      assert.deepEqual(cat, { hello: "世界", n: 3 }, "normal fetch must work after aborted transfers");
    });
  } finally {
    for (const rt of rts) { try { rt.dispose(); } catch {} }
    await srv.close();
  }
}

// ---------------------------------------------------------------------------
// 场景：调用级与全局在途字节上限
// ---------------------------------------------------------------------------
function slowHome(base, count) {
  return [
    "var base = " + JSON.stringify(base) + ";",
    "var list = [];",
    "for (var i = 0; i < " + count + "; i++) {",
    "  list.push(fetch(base + \"/slow?size=40000\").then(function (r) { return r.text(); }).then(function (t) { return { ok: true, len: t.length }; }, function (e) { return { ok: false, code: e.code, message: e.message }; }));",
    "}",
    "return await Promise.all(list);",
  ].join("\n");
}

async function scenarioInflight(mode) {
  const srv = await startServer((req, res) => {
    res.on("error", () => {});
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/json") return sendJson(res, { hello: "世界", n: 3 });
    if (u.pathname === "/slow") {
      const size = Number(u.searchParams.get("size") || 40000);
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const chunk = Buffer.alloc(8192, 0x61);
      let offset = 0;
      const pump = () => {
        if (res.destroyed || res.writableEnded) return;
        if (offset >= size) { try { res.end(); } catch {} return; }
        const n = Math.min(8192, size - offset);
        offset += n;
        try { res.write(n === 8192 ? chunk : chunk.subarray(0, n)); } catch { return; }
        setTimeout(pump, 5);
      };
      pump();
      return;
    }
    res.writeHead(404); res.end();
  });
  const rts = [];
  try {
    if (mode === "call") {
      await check("per-call inflight decoded bytes cap aborts concurrent responses with TOO_BIG", async () => {
        const rt = makeRuntime("p2-inflight-call", slowHome(srv.base, 3), categoryFetchExtra(srv.base));
        rts.push(rt);
        const result = await rt.call("home", [{}, false], 10000);
        assert.ok(Array.isArray(result) && result.length === 3, "expected three attempts, got " + JSON.stringify(result));
        const rejected = result.filter((x) => x && x.ok === false);
        console.log("  inflight-call result: " + JSON.stringify(result));
        assert.ok(rejected.some((x) => x.code === "TOO_BIG" && /在途响应/.test(x.message || "")), "expected a TOO_BIG call-inflight cap error, got " + JSON.stringify(result));
        assert.equal(rt.activeFetches?.size, 0, "activeFetches must be empty after call");
        assert.equal(rt.pendingCalls.size, 0, "pendingCalls must be empty after call");
        const cat = await rt.call("category", [], 5000);
        assert.deepEqual(cat, { hello: "世界", n: 3 }, "normal fetch must work after inflight abort");
      });
    } else {
      await check("global inflight decoded bytes cap applies across runtimes and recovers", async () => {
        const rtA = makeRuntime("p2-inflight-global-a", slowHome(srv.base, 3), categoryFetchExtra(srv.base));
        const rtB = makeRuntime("p2-inflight-global-b", slowHome(srv.base, 3), categoryFetchExtra(srv.base));
        rts.push(rtA, rtB);
        const results = await Promise.all([rtA.call("home", [{}, false], 10000), rtB.call("home", [{}, false], 10000)]);
        const all = [...results[0], ...results[1]];
        console.log("  inflight-global result: " + JSON.stringify(results));
        assert.equal(results[0].length, 3);
        assert.equal(results[1].length, 3);
        assert.ok(all.some((x) => x && x.ok === false && x.code === "TOO_BIG" && /总量/.test(x.message || "")), "expected TOO_BIG global-inflight cap error, got " + JSON.stringify(results));
        assert.equal(rtA.activeFetches?.size, 0, "rtA activeFetches must be empty");
        assert.equal(rtB.activeFetches?.size, 0, "rtB activeFetches must be empty");
        assert.equal(rtA.pendingCalls.size, 0, "rtA pendingCalls must be empty");
        assert.equal(rtB.pendingCalls.size, 0, "rtB pendingCalls must be empty");
        const cats = await Promise.all([rtA.call("category", [], 5000), rtB.call("category", [], 5000)]);
        assert.deepEqual(cats[0], { hello: "世界", n: 3 }, "rtA must recover after global cap abort");
        assert.deepEqual(cats[1], { hello: "世界", n: 3 }, "rtB must recover after global cap abort");
      });
    }
  } finally {
    for (const rt of rts) { try { rt.dispose(); } catch {} }
    await srv.close();
  }
}

// ---------------------------------------------------------------------------
// 场景：速率与请求数配额（每个调用独立重置）
// ---------------------------------------------------------------------------
function quotaHome(base, attempts) {
  return [
    "var base = " + JSON.stringify(base) + ";",
    "var out = [];",
    "for (var i = 0; i < " + attempts + "; i++) {",
    "  try { var r = await fetch(base + \"/json?i=\" + i); out.push({ ok: true, json: await r.json() }); }",
    "  catch (e) { out.push({ ok: false, code: e.code, message: e.message }); }",
    "}",
    "return out;",
  ].join("\n");
}

async function scenarioQuota(mode) {
  let hits = 0;
  const srv = await startServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/json") { hits++; return sendJson(res, { ok: true, i: u.searchParams.get("i") }); }
    res.writeHead(404); res.end();
  });
  const rts = [];
  try {
    if (mode === "rate") {
      await check("per-call fetch rate quota rejects bursts beyond burst=2/rate=1", async () => {
        const rt = makeRuntime("p2-rate", quotaHome(srv.base, 4));
        rts.push(rt);
        const out = await rt.call("home", [{}, false], 10000);
        console.log("  rate result: " + JSON.stringify(out));
        assert.equal(out[0].ok, true, "first fetch should pass");
        assert.equal(out[1].ok, true, "second fetch should pass");
        assert.equal(out[2].ok, false, "third fetch should be rate limited");
        assert.equal(out[2].code, "RATE_LIMITED", "expected RATE_LIMITED, got " + JSON.stringify(out[2]));
        assert.ok(/速率/.test(out[2].message || ""), "rate limit message should mention 速率, got " + out[2].message);
        assert.equal(out[3].ok, false, "fourth fetch should be rate limited");
        assert.equal(out[3].code, "RATE_LIMITED", "expected RATE_LIMITED on fourth fetch");
        assert.equal(hits, 2, "rate-limited fetches must not reach the network; hits=" + hits);
      });
    } else {
      await check("per-call request count quota rejects the 5th fetch and resets for a new call", async () => {
        const rt = makeRuntime("p2-count", quotaHome(srv.base, 5));
        rts.push(rt);
        const first = await rt.call("home", [{}, false], 10000);
        console.log("  count first call: " + JSON.stringify(first));
        assert.ok(first.slice(0, 4).every((x) => x.ok === true), "first 4 requests should pass");
        assert.equal(first[4].ok, false, "5th request should be rejected by request count quota");
        assert.equal(first[4].code, "RATE_LIMITED", "expected RATE_LIMITED, got " + JSON.stringify(first[4]));
        assert.ok(/请求数/.test(first[4].message || ""), "count quota message should mention 请求数, got " + first[4].message);
        assert.equal(hits, 4, "only 4 requests should reach the network in the first call");
        const second = await rt.call("home", [{}, false], 10000);
        console.log("  count second call: " + JSON.stringify(second));
        assert.ok(second.slice(0, 4).every((x) => x.ok === true), "first 4 requests of a new call should pass again");
        assert.equal(second[4].ok, false, "5th request of the new call should be rejected");
        assert.equal(second[4].code, "RATE_LIMITED", "expected RATE_LIMITED on second call 5th request");
        assert.equal(hits, 8, "second call should add exactly 4 more network hits; hits=" + hits);
      });
    }
  } finally {
    for (const rt of rts) { try { rt.dispose(); } catch {} }
    await srv.close();
  }
}

// ---------------------------------------------------------------------------
// 场景：调用结束/超时/dispose 中止在途请求且无泄漏
// ---------------------------------------------------------------------------
async function scenarioLifecycle() {
  const stats = new Map();
  const srv = await startServer((req, res) => {
    res.on("error", () => {});
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/json") return sendJson(res, { ok: true, hello: "世界" });
    if (u.pathname === "/hang") {
      const key = u.searchParams.get("key") || "hang";
      const rec = { started: true, closed: false, closedAt: 0 };
      stats.set(key, rec);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("start");
      res.on("close", () => { rec.closed = true; rec.closedAt = Date.now(); });
      return;
    }
    res.writeHead(404); res.end();
  });
  const rts = [];
  try {
    const buildRts = (key, delayMs) => {
      const body = [
        "var base = " + JSON.stringify(srv.base) + ";",
        "var p = fetch(base + \"/hang?key=" + key + "\", { timeoutMs: 60000 }).then(function (r) { return r.text(); }).then(function (t) { return { ok: true, len: t.length }; }, function (e) { return { ok: false, code: e.code, message: e.message }; });",
        "await new Promise(function (resolve) { setTimeout(resolve, " + delayMs + "); });",
        "return { launched: true };",
      ].join("\n");
      return makeRuntime("p2-life-" + key, body, categoryFetchExtra(srv.base));
    };

    await check("ending a call aborts its in-flight host fetch and leaves no pending tasks", async () => {
      const rt = buildRts("callend", 180);
      rts.push(rt);
      const callPromise = rt.call("home", [{}, false], 5000);
      const started = await waitFor(() => stats.get("callend")?.started, 2500);
      const result = await callPromise;
      assert.equal(started, true, "server should see the fetch");
      assert.equal(result.launched, true);
      const closed = await waitFor(() => stats.get("callend")?.closed, 1500);
      assert.equal(closed, true, "in-flight fetch must be aborted when the call ends");
      assert.equal(rt.activeFetches?.size, 0, "activeFetches must be empty after call end");
      assert.equal(rt.pendingCalls.size, 0, "pendingCalls must be empty after call end");
      const cat = await rt.call("category", [], 5000);
      assert.deepEqual(cat, { ok: true, hello: "世界" });
    });

    await check("call timeout aborts its in-flight host fetch, cleans tasks, and runtime recovers", async () => {
      const rt = buildRts("timeout", 60000);
      rts.push(rt);
      const callPromise = runtimeCallWithTimeout(rt, "home", [{}, false], 150);
      let caught = null;
      try { await callPromise; } catch (error) { caught = error; }
      assert.ok(caught && caught.code === "TIMEOUT", "expected TIMEOUT rejection, got " + (caught ? caught.code + ":" + caught.message : "resolve"));
      const started = await waitFor(() => stats.get("timeout")?.started, 1500);
      assert.equal(started, true, "server should see the hanging fetch before timeout");
      const closed = await waitFor(() => stats.get("timeout")?.closed, 1500);
      assert.equal(closed, true, "timed-out call's in-flight fetch must be aborted");
      assert.equal(rt.activeFetches?.size, 0, "activeFetches must be empty after timeout");
      assert.equal(rt.pendingCalls.size, 0, "pendingCalls must be empty after timeout");
      const cat = await rt.call("category", [], 5000);
      assert.deepEqual(cat, { ok: true, hello: "世界" }, "runtime must restart and serve normal fetch after timeout");
    });

    await check("dispose aborts its in-flight host fetch and leaves no pending tasks", async () => {
      const rt = buildRts("dispose", 60000);
      rts.push(rt);
      const callPromise = rt.call("home", [{}, false], 5000);
      const started = await waitFor(() => stats.get("dispose")?.started, 2000);
      assert.equal(started, true, "server should see the hanging fetch");
      rt.dispose();
      let caught = null;
      try { await callPromise; } catch (error) { caught = error; }
      assert.ok(caught && caught.code === "SOURCE_LOAD", "expected SOURCE_LOAD rejection, got " + (caught ? caught.code + ":" + caught.message : "resolve"));
      const closed = await waitFor(() => stats.get("dispose")?.closed, 1500);
      assert.equal(closed, true, "disposed runtime's in-flight fetch must be aborted");
      assert.equal(rt.activeFetches?.size, 0, "activeFetches must be empty after dispose");
      assert.equal(rt.pendingCalls.size, 0, "pendingCalls must be empty after dispose");
      assert.equal(rt.disposed, true);
      assert.equal(rt.worker, null, "worker must be null after dispose");
    });
  } finally {
    for (const rt of rts) { try { rt.dispose(); } catch {} }
    await srv.close();
  }
}

function runtimeCallWithTimeout(rt, method, args, timeoutMs) {
  return rt.call(method, args, timeoutMs);
}

// ---------------------------------------------------------------------------
// 场景：SourceManager 安装/升级/删除原子性与失败诊断
// ---------------------------------------------------------------------------
const GOOD_HOME = "return { list: [{ vod_id: \"v1\", title: \"ok\" }] };";
const FAIL_HOME = "throw new Error(\"INJECTED_SELFTEST_FAIL\");";

function managerSource(id, version, homeBody, extra = "") {
  return [
    "var spider = {",
    "  id: " + JSON.stringify(id) + ",",
    "  name: " + JSON.stringify("P2 " + id) + ",",
    "  version: " + JSON.stringify(version) + ",",
    "  home: async function (filter, fy) {",
    homeBody,
    "  },",
    "  category: async function () { return { list: [] }; },",
    "  detail: async function (id) { return { id: id, title: \"detail-ok\" }; },",
    "  search: async function () { return { list: [] }; },",
    "  play: async function () { return {}; },",
    extra,
    "};",
  ].join("\n");
}

async function scenarioManager() {
  const codeB = managerSource("p2-url-b", "1.0.0", GOOD_HOME);
  const codeC = managerSource("p2-url-c", "1.0.0", GOOD_HOME);
  const gzipC = zlib.gzipSync(Buffer.from(codeC, "utf8"));
  const zipBomb = zlib.gzipSync(Buffer.alloc(8 * MB, 0x20), { level: 6 });
  const stats = { big: { sent: 0, closed: false, completed: false } };
  const srv = await startServer((req, res) => {
    res.on("error", () => {});
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    if (p === "/source-b.js") { const b = Buffer.from(codeB, "utf8"); res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "content-length": String(b.length) }); res.end(b); return; }
    if (p === "/source-gzip-c.js") { res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "content-encoding": "gzip", "content-length": String(gzipC.length) }); res.end(gzipC); return; }
    if (p === "/big-source") {
      const limit = 12 * MB;
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.on("close", () => { stats.big.closed = true; });
      const chunk = Buffer.alloc(8192, 0x2f);
      let stopped = false;
      res.on("close", () => { stopped = true; });
      const pump = () => {
        if (stopped || res.destroyed || res.writableEnded) return;
        while (stats.big.sent < limit) {
          if (stopped || res.destroyed) return;
          stats.big.sent += chunk.length;
          let ok = true;
          try { ok = res.write(chunk); } catch { return; }
          if (!ok) { res.once("drain", pump); return; }
        }
        stats.big.completed = true;
        try { res.end(); } catch {}
      };
      pump();
      return;
    }
    if (p === "/gzip-bomb-source") { res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "content-encoding": "gzip", "content-length": String(zipBomb.length) }); res.end(zipBomb); return; }
    res.writeHead(404); res.end();
  });

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p2-source-"));
  const dataDir = path.join(tempRoot, "data");
  const diagDir = path.join(dataDir, "source-diagnostics");
  const manager = new SourceManager({ builtinDir: path.join(ROOT, "sources/builtin"), dataDir });
  let originalWriteFileSync = null;
  let originalUnlinkSync = null;
  let restoreFs = () => {};
  try {
    const hiddenLeftovers = () => fs.readdirSync(manager.userDir).filter((n) => /\.(tmp|backup|displaced|restore)-/.test(n));
    const diagFiles = () => fs.existsSync(diagDir) ? fs.readdirSync(diagDir).map((n) => path.join(diagDir, n)).sort() : [];
    const newDiags = (before) => diagFiles().filter((f) => !before.includes(f)).map((f) => ({ file: f, data: JSON.parse(fs.readFileSync(f, "utf8")) }));
    const homeOf = async (id) => manager.runtime(id).call("home", [{}, false], 5000);
    restoreFs = () => {
      if (originalWriteFileSync) { fs.writeFileSync = originalWriteFileSync; originalWriteFileSync = null; }
      if (originalUnlinkSync) { fs.unlinkSync = originalUnlinkSync; originalUnlinkSync = null; }
    };

    await check("normal install, upgrade, plain URL and gzip URL installation", async () => {
      const codeA1 = managerSource("p2-good-a", "1.0.0", GOOD_HOME);
      const entryA1 = await manager.install({ code: codeA1 });
      assert.equal(entryA1.id, "p2-good-a");
      const fileA = path.join(manager.userDir, "p2-good-a.js");
      assert.equal(fs.readFileSync(fileA, "utf8"), codeA1);
      assert.equal(manager.get("p2-good-a")?.version, "1.0.0");
      assert.ok(manager.list().sources.some((x) => x.id === "p2-good-a"));
      assert.equal((await homeOf("p2-good-a")).list[0].vod_id, "v1");
      assert.equal(hiddenLeftovers().length, 0, "no temp leftovers after first install: " + hiddenLeftovers());

      const oldRt = manager.runtime("p2-good-a");
      const codeA2 = managerSource("p2-good-a", "1.1.0", GOOD_HOME);
      await manager.install({ code: codeA2 });
      assert.equal(fs.readFileSync(fileA, "utf8"), codeA2);
      assert.equal(manager.get("p2-good-a")?.version, "1.1.0");
      assert.equal(oldRt.disposed, true, "old runtime must be disposed after upgrade");
      const newRt = manager.runtime("p2-good-a");
      assert.notEqual(newRt, oldRt);
      assert.equal((await newRt.call("home", [{}, false], 5000)).list[0].vod_id, "v1");
      assert.equal(hiddenLeftovers().length, 0, "no temp leftovers after upgrade: " + hiddenLeftovers());

      const entryB = await manager.install({ url: srv.base + "/source-b.js" });
      assert.equal(entryB.id, "p2-url-b");
      assert.equal(fs.readFileSync(path.join(manager.userDir, "p2-url-b.js"), "utf8"), codeB);
      assert.equal((await homeOf("p2-url-b")).list[0].vod_id, "v1");

      const entryC = await manager.install({ url: srv.base + "/source-gzip-c.js" });
      assert.equal(entryC.id, "p2-url-c");
      assert.equal(fs.readFileSync(path.join(manager.userDir, "p2-url-c.js"), "utf8"), codeC, "gzip source download must be stored decompressed");
      assert.equal((await homeOf("p2-url-c")).list[0].vod_id, "v1");
      assert.equal(hiddenLeftovers().length, 0, "no temp leftovers after URL installs: " + hiddenLeftovers());
    });

    await check("fetchSource aborts oversized and compressed-bomb downloads early", async () => {
      let errBig = null;
      try { await manager.fetchSource(srv.base + "/big-source"); } catch (error) { errBig = error; }
      assert.ok(errBig && errBig.code === "TOO_BIG", "oversized source must reject TOO_BIG, got " + (errBig ? errBig.code + ":" + errBig.message : "resolved"));
      await waitFor(() => stats.big.closed, 1000);
      assert.ok(stats.big.sent < 4 * MB, "oversized download must stop near the 2MB limit, server sent=" + stats.big.sent);
      assert.equal(stats.big.completed, false, "server must not finish sending all 12MB; sent=" + stats.big.sent);
      let errBomb = null;
      try { await manager.fetchSource(srv.base + "/gzip-bomb-source"); } catch (error) { errBomb = error; }
      assert.ok(errBomb && errBomb.code === "TOO_BIG", "decompression bomb source must reject TOO_BIG, got " + (errBomb ? errBomb.code + ":" + errBomb.message : "resolved with compressed bytes"));
      console.log("  manager download stats: bigSent=" + stats.big.sent + " bigCompleted=" + stats.big.completed);
    });

    await check("self-test failure with injected restore failure leaves old source intact, reports error, writes diagnostic", async () => {
      const oldCode = managerSource("p2-atomic-a", "1.0.0", GOOD_HOME);
      await manager.install({ code: oldCode });
      const target = path.join(manager.userDir, "p2-atomic-a.js");
      const oldRt = manager.runtime("p2-atomic-a");
      assert.equal((await oldRt.call("home", [{}, false], 5000)).list[0].vod_id, "v1");
      const badCode = managerSource("p2-atomic-a", "2.0.0", FAIL_HOME);
      const before = diagFiles();
      let injected = 0;
      originalWriteFileSync = fs.writeFileSync;
      fs.writeFileSync = function (file, data, ...rest) {
        if (file === target && data === oldCode) {
          injected++;
          const error = new Error("INJECTED_RESTORE_FAILURE");
          error.code = "EIO";
          throw error;
        }
        return originalWriteFileSync.call(fs, file, data, ...rest);
      };
      let caught = null;
      try { await manager.install({ code: badCode }); } catch (error) { caught = error; }
      finally { restoreFs(); }
      assert.ok(caught && caught.code === "INVALID_SOURCE", "expected INVALID_SOURCE, got " + (caught ? caught.code + ":" + caught.message : "resolved"));
      assert.ok(/INJECTED_SELFTEST_FAIL/.test(caught.message || ""), "error should include injected self-test failure: " + caught.message);
      assert.equal(injected, 0, "fixed install must never need to rewrite the old target after self-test failure");
      assert.equal(fs.readFileSync(target, "utf8"), oldCode, "old source file must remain intact on disk");
      assert.equal(manager.get("p2-atomic-a")?.version, "1.0.0", "registry must still expose old version");
      assert.equal(manager.runtime("p2-atomic-a"), oldRt, "old runtime must remain registered");
      assert.equal((await oldRt.call("home", [{}, false], 5000)).list[0].vod_id, "v1", "old runtime must remain usable");
      assert.equal(hiddenLeftovers().length, 0, "self-test failure must clean candidate temp files: " + hiddenLeftovers());
      const added = newDiags(before);
      const diag = added.find((x) => x.data.stage === "self-test" && x.data.id === "p2-atomic-a");
      assert.ok(diag, "diagnostic JSON with stage=self-test must be written; added=" + JSON.stringify(added.map((x) => x.data)));
      assert.ok(/INJECTED_SELFTEST_FAIL/.test(diag.data.error || ""), "diagnostic error must contain injected failure: " + diag.data.error);
      assert.equal(fs.existsSync(diag.file), true);
    });

    await check("self-test failure for a new source never creates the final file even when unlink of target is injected to fail", async () => {
      const targetNew = path.join(manager.userDir, "p2-atomic-new.js");
      const badNew = managerSource("p2-atomic-new", "1.0.0", FAIL_HOME);
      const before = diagFiles();
      let unlinkHits = 0;
      originalUnlinkSync = fs.unlinkSync;
      fs.unlinkSync = function (file) {
        if (file === targetNew) {
          unlinkHits++;
          const error = new Error("INJECTED_UNLINK_FAILURE");
          error.code = "EACCES";
          throw error;
        }
        return originalUnlinkSync.call(fs, file);
      };
      let caught = null;
      try { await manager.install({ code: badNew }); } catch (error) { caught = error; }
      finally { restoreFs(); }
      assert.ok(caught && caught.code === "INVALID_SOURCE", "expected INVALID_SOURCE, got " + (caught ? caught.code + ":" + caught.message : "resolved"));
      assert.ok(/INJECTED_SELFTEST_FAIL/.test(caught.message || ""), "error should include injected self-test failure: " + caught.message);
      assert.equal(fs.existsSync(targetNew), false, "bad new source must never appear at its final path");
      assert.equal(manager.get("p2-atomic-new"), null, "bad new source must not be scanned/registered");
      assert.equal(unlinkHits, 0, "fixed install should never have created a final file needing cleanup unlink");
      assert.equal(hiddenLeftovers().length, 0, "failed new-source install must clean its candidate temp files: " + hiddenLeftovers());
      const added = newDiags(before);
      assert.ok(added.some((x) => x.data.stage === "self-test" && x.data.id === "p2-atomic-new"), "diagnostic for new source self-test failure must exist");
    });

    await check("state persistence failure rolls back the old source and reports diagnostics; retry succeeds", async () => {
      const target = path.join(manager.userDir, "p2-atomic-a.js");
      const oldCode = fs.readFileSync(target, "utf8");
      const oldRt = manager.runtime("p2-atomic-a");
      const goodV3 = managerSource("p2-atomic-a", "3.0.0", GOOD_HOME);
      const before = diagFiles();
      let stateInjections = 0;
      manager.patchState = function () {
        stateInjections++;
        throw new Error("INJECTED_STATE_FAILURE");
      };
      let caught = null;
      try {
        await manager.install({ code: goodV3, url: "https://example.invalid/update.js" });
      } catch (error) {
        caught = error;
      } finally {
        delete manager.patchState;
      }
      assert.ok(caught && caught.code === "SOURCE_LOAD", "expected SOURCE_LOAD, got " + (caught ? caught.code + ":" + caught.message : "resolved"));
      assert.ok(/保存状态失败/.test(caught.message || ""), "error should mention state save failure: " + caught.message);
      assert.ok(/已恢复旧源/.test(caught.message || ""), "error should mention old source was restored: " + caught.message);
      assert.ok(caught.diagnosticFile && fs.existsSync(caught.diagnosticFile), "error must reference existing diagnostic file: " + caught.diagnosticFile);
      const diagData = JSON.parse(fs.readFileSync(caught.diagnosticFile, "utf8"));
      assert.equal(diagData.stage, "state");
      assert.ok(/INJECTED_STATE_FAILURE/.test(diagData.error || ""), "state diagnostic must contain injected error: " + JSON.stringify(diagData));
      assert.equal(diagData.rollback, "ok");
      assert.equal(stateInjections, 1);
      assert.equal(fs.readFileSync(target, "utf8"), oldCode, "old source file must be restored after state failure");
      assert.equal(manager.get("p2-atomic-a")?.version, "1.0.0");
      assert.equal((await oldRt.call("home", [{}, false], 5000)).list[0].vod_id, "v1", "old runtime must remain usable after rollback");
      assert.equal(hiddenLeftovers().length, 0, "successful rollback must clean backup/temp files: " + hiddenLeftovers());

      const entry = await manager.install({ code: goodV3, url: "https://example.invalid/update.js" });
      assert.equal(entry.version, "3.0.0");
      assert.equal(fs.readFileSync(target, "utf8"), goodV3);
      const newRt = manager.runtime("p2-atomic-a");
      assert.notEqual(newRt, oldRt);
      assert.equal((await newRt.call("home", [{}, false], 5000)).list[0].vod_id, "v1");
      assert.equal(hiddenLeftovers().length, 0, "retry install must not leave temp/backup files: " + hiddenLeftovers());
    });

    await check("rollback failure keeps a valid old-source backup plus diagnostic and can restore from it", async () => {
      const id = "p2-atomic-rb";
      const target = path.join(manager.userDir, id + ".js");
      const oldCode = managerSource(id, "1.0.0", GOOD_HOME);
      await manager.install({ code: oldCode });
      const oldRt = manager.runtime(id);
      assert.equal((await oldRt.call("home", [{}, false], 5000)).list[0].vod_id, "v1");
      const newCode = managerSource(id, "2.0.0", GOOD_HOME);
      let failRollbackWrite = false;
      const before = diagFiles();
      originalWriteFileSync = fs.writeFileSync;
      fs.writeFileSync = function (file, data, ...rest) {
        if (failRollbackWrite && typeof file === "number" && data === oldCode) {
          const error = new Error("INJECTED_ROLLBACK_WRITE_FAILURE");
          error.code = "ENOSPC";
          throw error;
        }
        return originalWriteFileSync.call(fs, file, data, ...rest);
      };
      manager.patchState = function () {
        failRollbackWrite = true;
        throw new Error("INJECTED_STATE_FAILURE_RB");
      };
      let caught = null;
      try {
        await manager.install({ code: newCode, url: "https://example.invalid/rb.js" });
      } catch (error) {
        caught = error;
      } finally {
        failRollbackWrite = false;
        restoreFs();
        delete manager.patchState;
      }
      assert.ok(caught && caught.code === "SOURCE_LOAD", "expected SOURCE_LOAD, got " + (caught ? caught.code + ":" + caught.message : "resolved"));
      assert.ok(/保存状态失败/.test(caught.message || ""), "error should mention state failure: " + caught.message);
      assert.ok(/恢复旧源失败/.test(caught.message || ""), "error should mention rollback failure: " + caught.message);
      assert.ok(/旧源备份保留在/.test(caught.message || ""), "error should mention retained backup path: " + caught.message);
      assert.ok(caught.backupFile && fs.existsSync(caught.backupFile), "error must expose existing backupFile: " + caught.backupFile);
      assert.equal(fs.readFileSync(caught.backupFile, "utf8"), oldCode, "backup must contain the old valid source");
      assert.ok(caught.diagnosticFile && fs.existsSync(caught.diagnosticFile), "error must expose existing diagnosticFile: " + caught.diagnosticFile);
      const diagData = JSON.parse(fs.readFileSync(caught.diagnosticFile, "utf8"));
      assert.equal(diagData.stage, "rollback");
      assert.ok(/INJECTED_STATE_FAILURE_RB/.test(diagData.error || ""), "diagnostic error should contain state injection: " + JSON.stringify(diagData));
      assert.ok(/INJECTED_ROLLBACK_WRITE_FAILURE/.test(diagData.rollbackError || ""), "diagnostic rollbackError should contain injected write failure: " + JSON.stringify(diagData));
      assert.equal(caught.backupFile, diagData.backupFile, "diagnostic backupFile should match error.backupFile");
      const added = newDiags(before);
      assert.ok(added.some((x) => x.file === caught.diagnosticFile), "rollback diagnostic must be newly added");
      const backupPath = caught.backupFile;

      const restored = await manager.install({ code: fs.readFileSync(backupPath, "utf8") });
      assert.equal(restored.id, id);
      assert.equal(fs.readFileSync(target, "utf8"), oldCode, "old source can be restored from retained backup");
      assert.equal((await manager.runtime(id).call("home", [{}, false], 5000)).list[0].vod_id, "v1");
      assert.equal(fs.existsSync(backupPath), true, "backup retained for diagnosis remains available");
    });

    await check("remove failure is reported with diagnostics and leaves source/runtime intact; retry removes it", async () => {
      const id = "p2-remove-a";
      const target = path.join(manager.userDir, id + ".js");
      await manager.install({ code: managerSource(id, "1.0.0", GOOD_HOME) });
      const rt = manager.runtime(id);
      assert.equal((await rt.call("home", [{}, false], 5000)).list[0].vod_id, "v1");
      const before = diagFiles();
      let unlinkInjections = 0;
      originalUnlinkSync = fs.unlinkSync;
      fs.unlinkSync = function (file) {
        if (file === target) {
          unlinkInjections++;
          const error = new Error("INJECTED_REMOVE_UNLINK_FAILURE");
          error.code = "EACCES";
          throw error;
        }
        return originalUnlinkSync.call(fs, file);
      };
      let caught = null;
      try { await manager.remove(id); } catch (error) { caught = error; }
      finally { restoreFs(); }
      assert.ok(caught && caught.code === "SOURCE_LOAD", "expected SOURCE_LOAD removal error, got " + (caught ? caught.code + ":" + caught.message : "resolved"));
      assert.ok(/删除源失败/.test(caught.message || ""), "error should mention source deletion failure: " + caught.message);
      assert.ok(caught.diagnosticFile && fs.existsSync(caught.diagnosticFile), "error must reference diagnostic file: " + caught.diagnosticFile);
      const diagData = JSON.parse(fs.readFileSync(caught.diagnosticFile, "utf8"));
      assert.equal(diagData.stage, "unlink");
      assert.ok(/INJECTED_REMOVE_UNLINK_FAILURE/.test(diagData.error || ""), "diagnostic must contain injected unlink error");
      assert.equal(unlinkInjections, 1);
      assert.equal(fs.existsSync(target), true, "source file must stay on disk after failed delete");
      assert.ok(manager.get(id), "source must stay registered after failed delete");
      assert.equal((await rt.call("home", [{}, false], 5000)).list[0].vod_id, "v1", "runtime must stay usable after failed delete");
      const added = newDiags(before);
      assert.ok(added.some((x) => x.file === caught.diagnosticFile), "remove diagnostic must be newly added");

      const list = await manager.remove(id);
      assert.ok(list && Array.isArray(list.sources), "remove should return updated list on success");
      assert.equal(fs.existsSync(target), false, "source file must be removed on retry");
      assert.equal(manager.get(id), null, "source must be unregistered on retry");
      assert.equal(rt.disposed, true, "runtime must be disposed on successful remove");
    });
  } finally {
    restoreFs();
    try { manager.close(); } catch {}
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    await srv.close();
  }
}

// ---------------------------------------------------------------------------
// 场景：内置源兼容（qimao/xifan 加载与 init，不触发外网 home）
// ---------------------------------------------------------------------------
async function scenarioBuiltins() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p2-builtin-"));
  const dataDir = path.join(tempRoot, "data");
  const manager = new SourceManager({ builtinDir: path.join(ROOT, "sources/builtin"), dataDir });
  try {
    await check("builtin qimao/xifan load, boot and init through manager runtime", async () => {
      const list = manager.list();
      const ids = list.sources.map((x) => x.id);
      assert.ok(ids.includes("qimao"), "builtin qimao must be listed; ids=" + ids.join(","));
      assert.ok(ids.includes("xifan"), "builtin xifan must be listed; ids=" + ids.join(","));
      assert.equal(manager.get("qimao")?.builtin, true);
      assert.equal(manager.get("xifan")?.builtin, true);
      for (const id of ["qimao", "xifan"]) {
        const rt = manager.runtime(id);
        await rt.ensure();
        assert.equal(rt.readyState, "ready", id + " should be ready; logs=" + JSON.stringify(rt.logs.slice(-3)));
        const res = await rt.call("init", [], 5000);
        assert.ok(res === null || res === undefined || typeof res === "object", id + " init call should resolve");
        rt.dispose();
      }
    });
  } finally {
    try { manager.close(); } catch {}
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
}

// ---------------------------------------------------------------------------
// 子进程入口
// ---------------------------------------------------------------------------
async function loadModules() {
  const runtimeUrl = pathToFileURL(path.join(ROOT, "server/sources/runtime.mjs")).href;
  const managerUrl = pathToFileURL(path.join(ROOT, "server/sources/manager.mjs")).href;
  const runtimeMod = await import(runtimeUrl);
  const managerMod = await import(managerUrl);
  SourceRuntime = runtimeMod.SourceRuntime;
  SourceManager = managerMod.SourceManager;
  if (typeof SourceRuntime !== "function") throw new Error("SourceRuntime export not found in " + runtimeUrl);
  if (typeof SourceManager !== "function") throw new Error("SourceManager export not found in " + managerUrl);
}

try {
  await loadModules();
  console.log("[scenario " + SCENARIO + "] root=" + ROOT);
  if (SCENARIO === "concurrency") await scenarioConcurrency();
  else if (SCENARIO === "stream") await scenarioStream();
  else if (SCENARIO === "rate" || SCENARIO === "count") await scenarioQuota(SCENARIO);
  else if (SCENARIO === "inflight-call") await scenarioInflight("call");
  else if (SCENARIO === "inflight-global") await scenarioInflight("global");
  else if (SCENARIO === "lifecycle") await scenarioLifecycle();
  else if (SCENARIO === "manager") await scenarioManager();
  else if (SCENARIO === "builtins") await scenarioBuiltins();
  else throw new Error("unknown scenario: " + SCENARIO);
} catch (error) {
  failures.push("scenario setup/run");
  console.log("  SCENARIO ERROR: " + ((error && error.stack) || String(error)));
}
const ok = failures.length === 0;
console.log("SCENARIO " + SCENARIO + " " + (ok ? "OK" : "FAILED") + " passes=" + passCount + " failures=" + failures.length + (failures.length ? " [" + failures.join("; ") + "]" : ""));
process.exit(ok ? 0 : 1);
