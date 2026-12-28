// p7-core.mjs — P7 核心媒体链路回归（自包含，仅内置模块 + 本地回环 HTTP，不访问外网/真实 ffmpeg）。
// 覆盖：ALLOW_PRIVATE_MEDIA 显式白名单 + safeFetch 重定向头剥离/307 重放；withTimeout；remoteRange 空闲/整体超时与取消；
// proxyMedia 背压不误杀、缓存/安全响应头、图片降级、断开上游、SSRF 拒绝；episode-cache 上限夹取与 pending 保护；
// hls-tc 空闲回收后自动重建、不可用时 BUSY 可重试、关闭后 NOT_FOUND；数值 env 非法回退。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p7-core-"));
const HLS_ROOT = path.join(TEMP, "hls-root");
const STAGE_ROOT = path.join(TEMP, "stage-root");
const DATA_DIR = path.join(TEMP, "data");
const NO_FFMPEG = path.join(TEMP, "no-such-ffmpeg.exe");
fs.mkdirSync(DATA_DIR, { recursive: true });

// 所有模块在 env 固定后动态加载；FFMPEG_PATH 指向不存在文件，避免误用本机 ffmpeg。
Object.assign(process.env, {
  HLS_TC_ROOT: HLS_ROOT,
  TRANSCODE_STAGE_ROOT: STAGE_ROOT,
  DATA_DIR,
  FFMPEG_PATH: NO_FFMPEG,
  TRANSCODE_ENCODER: "x264",
  HONGGUO_HEVC_TRANSCODE: "1",
  HLS_TC_IDLE_MS: "320",
  HLS_TC_SWEEP_INTERVAL_MS: "40",
  HLS_TC_TTL_MS: "60000",
  HLS_TC_FIRST_SEGMENT_WAIT_MS: "220",
  TRANSCODE_MAX_CONCURRENT: "1",
  TRANSCODE_QUEUE_WAIT_MS: "8000",
  // P7 媒体：必须显式放开私网并给出主机白名单；只放开 127.0.0.1/localhost 等，127.0.0.2 保持拒绝。
  ALLOW_PRIVATE_MEDIA: "1",
  MEDIA_PRIVATE_ALLOWLIST: "127.0.0.1,localhost,.test.internal",
  MEDIA_IDLE_TIMEOUT_MS: "150",
  ALLOW_PRIVATE_FETCH: "0",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function raceTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待超时(" + ms + "ms): " + label)), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}
function track(promise) {
  return Promise.resolve(promise).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error })
  );
}
async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { if (predicate()) return; } catch { /* 继续等 */ }
    await sleep(15);
  }
  throw new Error("条件未满足(" + ms + "ms): " + label);
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}
function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    server.close(() => resolve());
  });
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("ok - " + name);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.error("not ok - " + name);
    console.error("  " + String((error && error.stack) || error).split(String.fromCharCode(10)).join(String.fromCharCode(10) + "  "));
  }
}

const netMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "net.mjs")).href);
const utilMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "util.mjs")).href);
const providerMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "provider.mjs")).href);
const mediaMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "media.mjs")).href);
const { createEpisodeCache } = await import(pathToFileURL(path.join(APP_ROOT, "server", "episode-cache.mjs")).href);
const streamMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "stream.mjs")).href);
const hlsMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "hls-tc.mjs")).href);
const transcodeMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "transcode.mjs")).href);

// ---------- 1. 私网白名单 ----------
await test("net: ALLOW_PRIVATE_MEDIA 需配合 MEDIA_PRIVATE_ALLOWLIST，精确主机/后缀匹配且防混淆", async () => {
  const allowed = netMod.isPrivateMediaHostAllowed;
  assert.equal(allowed("127.0.0.1", { allowPrivateMedia: true, allowlist: "127.0.0.1" }), true);
  assert.equal(allowed("127.0.0.2", { allowPrivateMedia: true, allowlist: "127.0.0.1" }), false);
  assert.equal(allowed("127.0.0.1", { allowPrivateMedia: true, allowlist: "" }), false, "只开总开关不给白名单不应放行");
  assert.equal(allowed("127.0.0.1", { allowPrivateMedia: false, allowlist: "127.0.0.1" }), false, "总开关关闭时白名单不生效");
  assert.equal(allowed("127.0.0.1", { allowPrivateMedia: "1", allowlist: "127.0.0.1" }), true);
  assert.equal(allowed("box.lan", { allowPrivateMedia: true, allowlist: ".lan" }), true);
  assert.equal(allowed("evil-lan", { allowPrivateMedia: true, allowlist: ".lan" }), false);
  assert.equal(allowed("a.corp.example", { allowPrivateMedia: true, allowlist: "*.corp.example" }), true);
  assert.equal(allowed("evilcorp.example", { allowPrivateMedia: true, allowlist: "*.corp.example" }), false);
  assert.equal(netMod.mediaAllowPrivate("http://127.0.0.1:8080/x"), true);
  assert.equal(netMod.mediaAllowPrivate("http://127.0.0.2:8080/x"), false);
  assert.equal(netMod.mediaAllowPrivate("http://localhost/x"), true);
  assert.equal(netMod.mediaAllowPrivate("http://box.test.internal/x"), true);
  assert.equal(netMod.mediaAllowPrivate("http://127.0.0.1.evil.com/x"), false);
  assert.equal(netMod.mediaAllowPrivate("http://127.0.0.1@evil.com/x"), false, "userinfo 不能绕过主机判断");
  assert.equal(netMod.mediaAllowPrivate("ftp://127.0.0.1/x"), false, "非 http(s) 一律不放行");
});

// ---------- 2. withTimeout ----------
await test("util: withTimeout 超时/取消/回调顺序", async () => {
  // withTimeout 的计时器是 unref 的（生产环境由 HTTP server 等句柄保活）；测试里需自备一个 ref 句柄。
  const keepAlive = setInterval(() => {}, 50);
  const started = Date.now();
  let timedOut = null;
  let error = null;
  try {
    await utilMod.withTimeout(new Promise(() => {}), 40, "测试超时", "TIMEOUT", { onTimeout: (e) => { timedOut = e; } });
  } catch (e) { error = e; }
  assert.ok(error, "应超时拒绝");
  assert.equal(error.code, "TIMEOUT");
  assert.equal(error.message, "测试超时");
  assert.equal(timedOut, error, "onTimeout 应收到同一个错误");
  assert.ok(Date.now() - started >= 30);
  // onTimeout 抛错不得覆盖超时错误
  let error2 = null;
  try {
    await utilMod.withTimeout(new Promise(() => {}), 25, "超时2", "TIMEOUT", { onTimeout: () => { throw new Error("回调炸了"); } });
  } catch (e) { error2 = e; }
  assert.equal(error2.message, "超时2");
  // signal 已取消
  const ac = new AbortController();
  ac.abort();
  let error3 = null;
  try { await utilMod.withTimeout(new Promise(() => {}), 1000, "不应等超时", "TIMEOUT", { signal: ac.signal }); } catch (e) { error3 = e; }
  assert.equal(error3.name, "AbortError");
  assert.equal(error3.code, "ABORTED");
  // 中途取消
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 25);
  let error4 = null;
  try { await utilMod.withTimeout(new Promise(() => {}), 1000, "中途取消", "TIMEOUT", { signal: ac2.signal }); } catch (e) { error4 = e; }
  assert.equal(error4.code, "ABORTED");
  // 正常完成
  assert.equal(await utilMod.withTimeout(Promise.resolve(7), 100, "ok"), 7);
  clearInterval(keepAlive);
});

// ---------- 3. safeFetch 重定向 ----------
await test("net: safeFetch 同源保留/跨源剥离凭据、307 表单重放、307 流式拒绝、私网逐跳校验", async () => {
  let secondBase = "";
  const echo = (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
  };
  const second = http.createServer((req, res) => {
    if (req.url === "/echo") return echo(req, res);
    res.writeHead(404); res.end("nf");
  });
  const secondPort = await listen(second);
  secondBase = "http://127.0.0.1:" + secondPort;
  let port = 0;
  const primary = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/echo") return echo(req, res);
    if (u.pathname === "/redirect-same") { res.writeHead(302, { location: "/echo" }); res.end(); return; }
    if (u.pathname === "/redirect-cross") { res.writeHead(302, { location: secondBase + "/echo" }); res.end(); return; }
    if (u.pathname === "/redirect-internal") { res.writeHead(302, { location: "http://127.0.0.2:" + port + "/secret" }); res.end(); return; }
    if (u.pathname === "/redirect307") { res.writeHead(307, { location: "/echo" }); res.end(); return; }
    if (u.pathname === "/redirect302") { res.writeHead(302, { location: "/echo" }); res.end(); return; }
    res.writeHead(404); res.end("nf");
  });
  port = await listen(primary);
  const base = "http://127.0.0.1:" + port;
  try {
    // 同源直连保留凭据
    const r0 = await netMod.safeFetch(base + "/echo", { allowPrivate: true, headers: { authorization: "Bearer secret", cookie: "sid=1", "x-custom": "yes" } });
    const j0 = await r0.json();
    assert.equal(j0.headers.authorization, "Bearer secret");
    assert.equal(j0.headers.cookie, "sid=1");
    // 同源重定向保留凭据
    const r1 = await netMod.safeFetch(base + "/redirect-same", { allowPrivate: true, headers: { authorization: "Bearer s", cookie: "sid=1", "x-custom": "y" } });
    const j1 = await r1.json();
    assert.equal(j1.headers.authorization, "Bearer s");
    assert.equal(j1.headers.cookie, "sid=1");
    assert.equal(j1.headers["x-custom"], "y");
    // 跨源重定向剥离 authorization/cookie/host，保留普通头
    const r2 = await netMod.safeFetch(base + "/redirect-cross", { allowPrivate: true, headers: { authorization: "Bearer s", cookie: "sid=1", "x-custom": "y", host: "evil.example" } });
    const j2 = await r2.json();
    assert.equal(j2.headers.authorization, undefined, "跨源不得携带 Authorization");
    assert.equal(j2.headers.cookie, undefined, "跨源不得携带 Cookie");
    assert.equal(j2.headers["x-custom"], "y");
    assert.notEqual(j2.headers.host, "evil.example", "自定义 Host 不得跨源沿用");
    assert.equal(new URL(r2.url).port, String(secondPort));
    // 307 + URLSearchParams 可重放
    const r3 = await netMod.safeFetch(base + "/redirect307", { method: "POST", allowPrivate: true, body: new URLSearchParams({ a: "b", c: "d" }), headers: { "content-type": "application/x-www-form-urlencoded" } });
    const j3 = await r3.json();
    assert.equal(j3.method, "POST");
    assert.equal(j3.body, "a=b&c=d");
    // 307 + 流式 body 必须拒绝而不是空体重放
    let e4 = null;
    try {
      await netMod.safeFetch(base + "/redirect307", { method: "POST", allowPrivate: true, body: Readable.from(["stream-body"]) });
    } catch (e) { e4 = e; }
    assert.ok(e4, "307 流式请求体应报错");
    assert.equal(e4.code, "UPSTREAM");
    assert.match(e4.message, /307|流式|重放/);
    // 302 POST 降级 GET 并去掉实体头
    const r5 = await netMod.safeFetch(base + "/redirect302", { method: "POST", allowPrivate: true, body: "x=1", headers: { "content-type": "text/plain", authorization: "Bearer s" } });
    const j5 = await r5.json();
    assert.equal(j5.method, "GET");
    assert.equal(j5.body, "");
    assert.equal(j5.headers["content-type"], undefined);
    assert.equal(j5.headers["content-length"], undefined);
    assert.equal(j5.headers.authorization, "Bearer s", "同源 302 仍可保留凭据");
    // 重定向到白名单外的私网地址必须拒绝（逐跳校验）
    let e6 = null;
    try { await netMod.safeFetch(base + "/redirect-internal", { allowPrivate: netMod.mediaAllowPrivate }); } catch (e) { e6 = e; }
    assert.ok(e6, "重定向到 127.0.0.2 应被拒绝");
    assert.equal(e6.code, "BAD_URL");
    // 直连非白名单私网拒绝
    let e7 = null;
    try { await netMod.safeFetch("http://127.0.0.2:" + port + "/secret", { allowPrivate: netMod.mediaAllowPrivate }); } catch (e) { e7 = e; }
    assert.equal(e7 && e7.code, "BAD_URL");
    // 默认不允许私网
    let e8 = null;
    try { await netMod.safeFetch(base + "/echo"); } catch (e) { e8 = e; }
    assert.equal(e8 && e8.code, "BAD_URL");
  } finally {
    await closeServer(primary);
    await closeServer(second);
  }
});

// ---------- 4. remoteRange 超时/取消 ----------
await test("provider: vendor.remoteRange 空闲超时/整体超时/AbortSignal 取消/正常 206", async () => {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/normal206") {
      res.writeHead(206, { "content-range": "bytes 100-102/1000", "content-length": "3" });
      res.end("abc");
      return;
    }
    if (u.pathname === "/hang206") {
      // 请求 100 字节只发 3 字节后挂起：不足 wanted 才会触发空闲/取消路径
      res.writeHead(206, { "content-range": "bytes 100-199/1000", "content-length": "100" });
      res.write("abc"); // 保持连接不结束
      return;
    }
    if (u.pathname === "/slow206") {
      res.writeHead(206, { "content-range": "bytes 100-199/1000", "content-length": "100" });
      res.write(Buffer.alloc(10, 0x61));
      let sent = 10;
      const timer = setInterval(() => {
        if (res.destroyed || sent >= 100) { clearInterval(timer); if (!res.destroyed) res.end(); return; }
        res.write(Buffer.from([0x61]));
        sent += 1;
      }, 25);
      res.on("close", () => clearInterval(timer));
      return;
    }
    res.writeHead(404); res.end("nf");
  });
  const port = await listen(server);
  const base = "http://127.0.0.1:" + port;
  const vendor = providerMod.vendor;
  try {
    const good = await vendor.remoteRange({ url: base + "/normal206" }, 100, 102);
    assert.equal(good.data.toString(), "abc");
    assert.equal(good.total, 1000);
    // 空闲超时：服务器只发 3 字节后挂起
    const t0 = Date.now();
    let e1 = null;
    try { await vendor.remoteRange({ url: base + "/hang206" }, 100, 199, { idleTimeoutMs: 80, timeoutMs: 5000 }); } catch (e) { e1 = e; }
    assert.ok(e1, "应空闲超时");
    assert.equal(e1.name, "TimeoutError");
    assert.equal(e1.code, "TIMEOUT");
    assert.ok(Date.now() - t0 >= 50, "不应立即超时");
    // 整体超时：每 25ms 有数据（小于 idle 500ms），但总时长超过 timeoutMs 100ms
    let e2 = null;
    try { await vendor.remoteRange({ url: base + "/slow206" }, 100, 199, { idleTimeoutMs: 500, timeoutMs: 100 }); } catch (e) { e2 = e; }
    assert.ok(e2, "应整体超时");
    assert.equal(e2.code, "TIMEOUT");
    assert.equal(e2.name, "TimeoutError");
    // 中途取消
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 40);
    let e3 = null;
    try { await vendor.remoteRange({ url: base + "/hang206" }, 100, 199, { signal: ac.signal, idleTimeoutMs: 5000, timeoutMs: 5000 }); } catch (e) { e3 = e; }
    finally { clearTimeout(timer); }
    assert.ok(e3, "应取消");
    assert.equal(e3.name, "AbortError");
    assert.equal(e3.code, "ABORTED");
    // 已取消的 signal 不发起有效读取
    const ac2 = new AbortController();
    ac2.abort();
    let e4 = null;
    try { await vendor.remoteRange({ url: base + "/hang206" }, 100, 199, { signal: ac2.signal, idleTimeoutMs: 5000 }); } catch (e) { e4 = e; }
    assert.equal(e4 && e4.code, "ABORTED");
  } finally {
    await closeServer(server);
  }
});

// ---------- 5. media 代理 ----------
await test("media: 背压暂停不误杀、安全缓存/CSP/类型头、图片降级、客户端断开回收上游、SSRF 拒绝", async () => {
  const BIG = Buffer.alloc(4 * 1024 * 1024, 0x61);
  let slowClosed = false;
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/big") {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": String(BIG.length) });
      let off = 0;
      const pump = () => {
        while (off < BIG.length) {
          if (res.destroyed) return;
          const chunk = BIG.subarray(off, off + 32768);
          off += chunk.length;
          if (!res.write(chunk)) { res.once("drain", pump); return; }
        }
        res.end();
      };
      pump();
      return;
    }
    if (u.pathname === "/html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>evil</html>");
      return;
    }
    if (u.pathname === "/fail-image") {
      res.writeHead(500, { "content-type": "text/html" });
      res.end("err");
      return;
    }
    if (u.pathname === "/slow") {
      res.writeHead(200, { "content-type": "video/mp4" });
      res.write(Buffer.alloc(32768, 0x62));
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); return; }
        res.write(Buffer.alloc(16384, 0x62));
      }, 20);
      res.on("close", () => { clearInterval(timer); if (!res.writableEnded) slowClosed = true; });
      return;
    }
    res.writeHead(404); res.end("nf");
  });
  const upPort = await listen(upstream);
  const upBase = "http://127.0.0.1:" + upPort;
  const proxy = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname === "/ssrf") {
        await mediaMod.proxyMedia(req, res, { url: "http://127.0.0.2:" + upPort + "/big" });
        return;
      }
      if (u.pathname.startsWith("/media/")) {
        await mediaMod.proxyMedia(req, res, { url: upBase + u.pathname.slice("/media".length), referer: "https://example.com/page", ua: "TestUA/1.0" });
        return;
      }
      res.writeHead(404); res.end("nf");
    } catch (e) {
      if (!res.headersSent) {
        res.statusCode = e && e.code === "BAD_URL" ? 400 : e && e.code === "TIMEOUT" ? 504 : 502;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: e && e.code, message: e && e.message }));
      } else if (!res.destroyed) res.destroy();
    }
  });
  const proxyPort = await listen(proxy);
  const httpGet = (pathname, headers = {}) => new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: proxyPort, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
  });
  try {
    // 客户端暂停 450ms（> MEDIA_IDLE_TIMEOUT_MS=150）后恢复，应完整收到 4MB
    const big = await new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: proxyPort, path: "/media/big", headers: { accept: "video/mp4" } }, (res) => {
        res.pause();
        const chunks = [];
        const started = Date.now();
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), elapsed: Date.now() - started }));
        res.on("error", reject);
        setTimeout(() => res.resume(), 450);
      });
      req.on("error", reject);
    });
    assert.equal(big.status, 200);
    assert.equal(big.body.length, BIG.length, "背压暂停不应截断响应体");
    assert.equal(big.body[0], 0x61);
    assert.equal(big.body[big.body.length - 1], 0x61);
    assert.ok(big.elapsed >= 400, "应确实经历了暂停");
    assert.equal(big.headers["cache-control"], "private, no-store");
    assert.equal(big.headers["x-content-type-options"], "nosniff");
    assert.match(big.headers["content-security-policy"] || "", /default-src 'none'/);
    assert.match(big.headers["content-security-policy"] || "", /sandbox/);
    assert.equal(big.headers["content-type"], "video/mp4");
    assert.equal(big.headers["access-control-allow-origin"], "*");
    assert.equal(big.headers["accept-ranges"], "bytes");
    assert.equal(big.headers["content-length"], String(BIG.length));
    // 主动内容（HTML）降级为附件下载，不带 ACAO
    const html = await httpGet("/media/html", { accept: "text/html" });
    assert.equal(html.status, 200);
    assert.equal(html.headers["content-type"], "application/octet-stream");
    assert.match(html.headers["content-disposition"] || "", /^attachment/);
    assert.equal(html.headers["access-control-allow-origin"], undefined);
    assert.equal(html.headers["cache-control"], "private, no-store");
    assert.equal(html.body.toString("utf8"), "<html>evil</html>");
    // 图片 500 降级为 200 SVG 占位
    const img = await httpGet("/media/fail-image", { accept: "image/*" });
    assert.equal(img.status, 200);
    assert.match(img.headers["content-type"] || "", /^image\/svg\+xml/);
    assert.equal(img.headers["cache-control"], "private, max-age=60");
    assert.match(img.headers["content-security-policy"] || "", /sandbox/);
    assert.ok(img.headers["x-media-fallback"]);
    assert.match(img.body.toString("utf8"), /暂无海报/);
    // SSRF：白名单外私网地址拒绝
    const ssrf = await httpGet("/ssrf");
    assert.equal(ssrf.status, 400);
    assert.equal(JSON.parse(ssrf.body.toString("utf8")).code, "BAD_URL");
    // 客户端断开后，上游请求应被取消（服务端 close 很快触发）
    await new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: proxyPort, path: "/media/slow", headers: { accept: "video/mp4" } }, (res) => {
        res.once("data", () => { req.destroy(); resolve(); });
        res.on("error", () => {});
      });
      req.on("error", () => {});
      setTimeout(() => reject(new Error("slow 请求未返回首块")), 3000);
    });
    await waitFor(() => slowClosed, 1500, "客户端断开后上游应 close");
    // 断开后代理仍可正常服务
    const again = await httpGet("/media/html", { accept: "text/html" });
    assert.equal(again.status, 200);
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

// ---------- 6. episode-cache ----------
function makeMp4(tag, total) {
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write("isom", 8, "ascii");
  buf.fill(tag.charCodeAt(0), 16);
  return buf;
}
function makeEpProvider(handler) {
  return {
    async stream(epId, options = {}) {
      const wanted = String(options.quality || "auto").toLowerCase();
      const spec = await handler(epId, wanted);
      if (spec.delayMs) await sleep(spec.delayMs);
      const bytes = spec.bytes;
      return {
        total: bytes.length,
        quality: spec.quality || wanted,
        codec: "h264",
        channel: "stub",
        async chunk(start, end) {
          if (spec.chunkDelayMs) await sleep(spec.chunkDelayMs);
          return bytes.subarray(start, Math.min(bytes.length, end + 1));
        },
      };
    },
  };
}
await test("episode-cache: maxFileBytes 受 maxBytes 夹取；刚写入文件命中；并发填充后新文件不被 cleanup 误删", async () => {
  const dirA = path.join(TEMP, "ep-a");
  const A = makeMp4("A", 200);
  const cacheA = createEpisodeCache({
    provider: makeEpProvider(async () => ({ quality: "720p", bytes: A })),
    dir: dirA, maxFiles: 1, maxBytes: 300, maxFileBytes: 10 * 1024 * 1024, ttlMs: 3600000, concurrency: 1, logger: () => {},
  });
  assert.equal(cacheA.stats().maxFileBytes, 300, "单文件上限不应大于总预算");
  const eA = await cacheA.prewarm("1001", "720p");
  assert.ok(eA);
  assert.equal(eA.total, 200);
  const hitA = await cacheA.open("1001", "720p");
  assert.ok(hitA, "刚写入的缓存应立即命中");
  assert.ok((await hitA.chunk(0, 199)).equals(A));
  assert.ok(cacheA.stats().hits >= 1);
  assert.ok(fs.existsSync(path.join(dirA, "1001.720p.mp4")));

  const dirB = path.join(TEMP, "ep-b");
  const B1 = makeMp4("B", 200);
  const B2 = makeMp4("C", 250);
  const cacheB = createEpisodeCache({
    provider: makeEpProvider(async (epId) => {
      if (epId === "2001") return { quality: "720p", bytes: B1 };
      if (epId === "2002") return { quality: "720p", bytes: B2, chunkDelayMs: 60 };
      throw new Error("unexpected " + epId);
    }),
    dir: dirB, maxFiles: 1, maxBytes: 300, maxFileBytes: 10 * 1024 * 1024, ttlMs: 3600000, concurrency: 2, logger: () => {},
  });
  const [r1, r2] = await Promise.all([cacheB.prewarm("2001", "720p"), cacheB.prewarm("2002", "720p")]);
  assert.ok(r1, "2001 应填充成功");
  assert.ok(r2, "2002 应填充成功");
  const hitB2 = await cacheB.open("2002", "720p");
  assert.ok(hitB2, "并发中刚写入的 2002 不应被另一任务的 cleanup 淘汰");
  assert.ok((await hitB2.chunk(0, 249)).equals(B2));
  assert.equal(await cacheB.open("2001", "720p"), null, "超出预算的旧文件应被淘汰");
});

// ---------- 7. hls-tc 自动重建/不可用/关闭 ----------
const HLS_WORKER = path.join(TEMP, "fake-hls-worker.mjs");
fs.writeFileSync(HLS_WORKER, [
  "import fs from 'node:fs';",
  "const mode = process.env.P7_FFMPEG_MODE || 'hang';",
  "function emit() {",
  "  fs.writeFileSync('init.mp4', Buffer.from('init'));",
  "  fs.writeFileSync('seg_00000.m4s', Buffer.from('seg'));",
  "  fs.writeFileSync('index.m3u8', ['#EXTM3U', '#EXT-X-MAP:URI=\"init.mp4\"', '#EXTINF:4.0,', 'seg_00000.m4s', ''].join(String.fromCharCode(10)));",
  "}",
  "if (mode === 'emitHang') { emit(); setInterval(() => {}, 1000); }",
  "else if (mode === 'hang') { setInterval(() => {}, 1000); }",
  "else { process.stderr.write('fake encoder failed' + String.fromCharCode(10)); process.exit(4); }",
].join(String.fromCharCode(10)));
const QUALITY = streamMod.QUALITIES.has("720p") ? "720p" : Array.from(streamMod.QUALITIES)[0];
function makeHlsTracker(mode) {
  const children = [];
  let calls = 0;
  const spawnImpl = (cmd, args, opts) => {
    calls += 1;
    const child = spawn(process.execPath, [HLS_WORKER, ...args], {
      cwd: opts && opts.cwd,
      env: { ...process.env, P7_FFMPEG_MODE: typeof mode === "function" ? mode() : mode },
      stdio: opts && opts.stdio,
    });
    children.push(child);
    return child;
  };
  return { spawnImpl, children, calls: () => calls };
}
// 真实 Writable：serveTranscodeFile 用 stream.pipeline 写分片，需要完整的流实现（on/once/destroy/finish）。
function mockRes() {
  const state = { status: 0, headers: null, body: "", ended: false };
  const chunks = [];
  const res = new Writable({
    write(chunk, enc, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); cb(); },
  });
  res.on("finish", () => { state.body = Buffer.concat(chunks).toString("utf8"); state.ended = true; });
  res.writeHead = (status, headers) => { state.status = status; state.headers = headers || {}; };
  const origEnd = res.end.bind(res);
  res.end = (body) => { if (body != null) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body))); return origEnd(); };
  res.state = state;
  return res;
}
function makeVvcMp4() {
  const sample = Buffer.from([0, 0, 0, 3, 0x40, 0x01, 0x0c]);
  const box = (type, payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + payload.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, payload]);
  };
  const buildMoov = (sampleOffset) => {
    const flags = Buffer.alloc(4);
    const stsdEntry = Buffer.alloc(24);
    stsdEntry.writeUInt32BE(24, 0);
    stsdEntry.write("vvc1", 4, "latin1");
    const stsd = box("stsd", Buffer.concat([flags, Buffer.from([0, 0, 0, 1]), stsdEntry]));
    const stszBody = Buffer.alloc(12);
    stszBody.writeUInt32BE(sample.length, 0);
    stszBody.writeUInt32BE(1, 4);
    const stsz = box("stsz", Buffer.concat([flags, stszBody, Buffer.alloc(4)]));
    const stcoBody = Buffer.alloc(8);
    stcoBody.writeUInt32BE(1, 0);
    stcoBody.writeUInt32BE(sampleOffset, 4);
    const stco = box("stco", Buffer.concat([flags, stcoBody]));
    const stscBody = Buffer.alloc(16);
    stscBody.writeUInt32BE(1, 0);
    stscBody.writeUInt32BE(1, 4);
    stscBody.writeUInt32BE(1, 8);
    stscBody.writeUInt32BE(1, 12);
    const stsc = box("stsc", Buffer.concat([flags, stscBody]));
    const stbl = box("stbl", Buffer.concat([stsd, stsz, stco, stsc]));
    const minf = box("minf", stbl);
    const mdia = box("mdia", minf);
    const trak = box("trak", mdia);
    return box("moov", trak);
  };
  const probe = buildMoov(0);
  const mdatStart = probe.length;
  const moov = buildMoov(mdatStart + 8);
  const mdat = box("mdat", sample);
  return Buffer.concat([moov, mdat]);
}
const VVC_MP4 = makeVvcMp4();
function fakeVvcCache() {
  return {
    async open(epId, quality) {
      return {
        codec: "vvc",
        total: VVC_MP4.length,
        quality,
        async chunk(start, end) {
          return VVC_MP4.subarray(start, Math.min(VVC_MP4.length, end + 1));
        },
      };
    },
  };
}
function getPlaylist(epId, tracker) {
  const res = mockRes();
  const promise = hlsMod.serveTranscodePlaylist({
    provider: { stream() { throw new Error("provider.stream 不应被调用"); } },
    epId, quality: QUALITY,
    req: { method: "GET", headers: {} },
    res, authSuffix: "?at=p7", cache: fakeVvcCache(),
    spawnImpl: tracker.spawnImpl, transcodeReady: true,
  });
  return { res, result: track(promise) };
}
await test("hls-tc: 空闲回收后无/错 gen 分片请求 NOT_FOUND 且不重建；有效 gen 的已回收任务 BUSY 可重试不 spawn；关闭后 NOT_FOUND", async () => {
  const tracker = makeHlsTracker("emitHang");
  const g = getPlaylist("97001", tracker);
  const r = await raceTimeout(g.result, 6000, "GET 清单");
  assert.equal(r.ok, true, "清单请求失败: " + (r.error && r.error.message));
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 1 && hlsMod.hlsTranscodeStats().livePids.length === 1, 2000, "任务运行中");
  const baseCancelled = hlsMod.hlsTranscodeStats().cancelled;
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0 && hlsMod.hlsTranscodeStats().cancelled === baseCancelled + 1, 4000, "idle 回收任务");
  const jobDirs = () => fs.existsSync(HLS_ROOT) ? fs.readdirSync(HLS_ROOT).filter((n) => n.startsWith("97001-")) : [];
  assert.deepEqual(jobDirs(), [], "idle 取消后任务目录应清理");
  const genMatch = /[?&]gen=([A-Za-z0-9_-]{16,})/.exec(g.res.state.body);
  assert.ok(genMatch, "清单 URI 应携带任务代次 gen");
  const GEN = genMatch[1];

  // 1) F01：空闲回收后，裸分片 URL / 错 gen 一律 NOT_FOUND，绝不自动重建任务或 spawn ffmpeg
  const callsBefore = tracker.calls();
  const rootBefore = fs.existsSync(HLS_ROOT) ? fs.readdirSync(HLS_ROOT).sort() : [];
  for (const [label, url] of [
    ["裸分片 URL", "/api/tc/97001/" + QUALITY + "/seg_00000.m4s"],
    ["错 gen", "/api/tc/97001/" + QUALITY + "/seg_00000.m4s?gen=wrong-generation-00000000"],
  ]) {
    const res = mockRes();
    const stale = await raceTimeout(track(hlsMod.serveTranscodeFile({ epId: "97001", quality: QUALITY, file: "seg_00000.m4s", req: { method: "GET", headers: {}, url }, res, logger: () => {} })), 6000, label + " 分片请求");
    assert.equal(stale.ok, false, label + " 应失败");
    assert.equal(stale.error.code, "NOT_FOUND", label + " 应返回 NOT_FOUND: " + stale.error.code);
    assert.equal(res.state.status, 0, label + " 不应写出 200/404 响应");
    assert.equal(tracker.calls(), callsBefore, label + " 不得 spawn/重建转码任务");
    assert.deepEqual(jobDirs(), [], label + " 不得生成任务目录/文件");
    assert.deepEqual(fs.existsSync(HLS_ROOT) ? fs.readdirSync(HLS_ROOT).sort() : [], rootBefore, label + " 不得在任务根目录产生任何文件");
  }

  // 2) 转码不可用（ffmpeg 不存在）时，清单请求报 CODEC_UNSUPPORTED；已回收任务凭当前 gen 请求分片返回可重试 BUSY 且不 spawn
  const fakeProvider = { stream() { throw new Error("provider.stream 不应被调用"); } };
  const pRes = mockRes();
  let probeErr = null;
  try {
    await raceTimeout(hlsMod.serveTranscodePlaylist({ provider: fakeProvider, epId: "97002", quality: QUALITY, req: { method: "GET", headers: {} }, res: pRes, authSuffix: "?at=p7", cache: fakeVvcCache(), spawnImpl: tracker.spawnImpl, transcodeReady: false }), 5000, "不可用探测");
  } catch (e) { probeErr = e; }
  assert.ok(probeErr, "ffmpeg 不存在时应抛错");
  assert.equal(probeErr.code, "CODEC_UNSUPPORTED", "应因转码不可用拒绝: " + probeErr.code);
  const callsNoCtx = tracker.calls();
  assert.equal(callsNoCtx, callsBefore, "探测失败不得 spawn");
  const bRes = mockRes();
  const busy = await track(hlsMod.serveTranscodeFile({ epId: "97001", quality: QUALITY, file: "seg_00000.m4s", req: { method: "GET", headers: {}, url: "/api/tc/97001/" + QUALITY + "/seg_00000.m4s?gen=" + GEN }, res: bRes, logger: () => {} }));
  assert.equal(busy.ok, false, "已回收任务应返回可重试 BUSY");
  assert.equal(busy.error.code, "BUSY");
  assert.equal(busy.error.retryAfter, 1);
  assert.equal(tracker.calls(), callsNoCtx, "已回收任务不得 spawn 重建");
  assert.equal(bRes.state.status, 0, "BUSY 不应写出 200/404 响应");
  const nRes = mockRes();
  const nf = await track(hlsMod.serveTranscodeFile({ epId: "97999", quality: QUALITY, file: "seg_00000.m4s", req: { method: "GET", headers: {} }, res: nRes, logger: () => {} }));
  assert.equal(nf.ok, false);
  assert.equal(nf.error.code, "NOT_FOUND", "无任务且不可重建时保持 NOT_FOUND");

  // 3) 关闭后不再重建，任务表已清空 → 即使带旧 gen 也是 NOT_FOUND 且不 spawn
  const stopped = await raceTimeout(hlsMod.shutdownHlsTranscode("p7-test-end"), 5000, "shutdown");
  assert.equal(stopped.active, 0);
  assert.equal(stopped.livePids.length, 0);
  const sRes = mockRes();
  const after = await track(hlsMod.serveTranscodeFile({ epId: "97001", quality: QUALITY, file: "seg_00000.m4s", req: { method: "GET", headers: {}, url: "/api/tc/97001/" + QUALITY + "/seg_00000.m4s?gen=" + GEN }, res: sRes, logger: () => {} }));
  assert.equal(after.ok, false);
  assert.equal(after.error.code, "NOT_FOUND", "关闭后不再重建且任务已清理");
  assert.equal(tracker.calls(), callsNoCtx);
});

// ---------- 8. 数值 env 校验 ----------
await test("env: 非法 TRANSCODE_* / HLS_TC_* 数值回退默认并夹取，不产生 NaN 上限或 -threads", async () => {
  const script = [
    "const { pathToFileURL } = await import('node:url');",
    "const root = process.env.P7_APP_ROOT;",
    "const t = await import(pathToFileURL(root + '/server/transcode.mjs').href);",
    "const h = await import(pathToFileURL(root + '/server/hls-tc.mjs').href);",
    "let oom = '';",
    "try { await t.stageHevcStream({ total: 64 * 1024 * 1024 + 1, async chunk() { throw new Error('不应读取'); } }); } catch (e) { oom = e.code + ':' + e.message; }",
    "const args = t.h264Args({ kind: 'hevc', mp4File: 'x.mp4', hasAudio: false }, { encoder: 'x264' });",
    "const stats = h.hlsTranscodeStats();",
    "await h.shutdownHlsTranscode('env-test');",
    "process.stdout.write(JSON.stringify({ oom, args, stats }) + String.fromCharCode(10));",
    "process.exit(0);",
  ].join(String.fromCharCode(10));
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 20000,
    env: {
      ...process.env,
      P7_APP_ROOT: APP_ROOT,
      FFMPEG_PATH: NO_FFMPEG,
      HLS_TC_ROOT: path.join(TEMP, "env-hls"),
      TRANSCODE_STAGE_ROOT: path.join(TEMP, "env-stage"),
      DATA_DIR: path.join(TEMP, "env-data"),
      TRANSCODE_MAX_INPUT_BYTES: "abc",
      TRANSCODE_READ_TIMEOUT_MS: "-5",
      TRANSCODE_THREADS: "NaN",
      TRANSCODE_MAX_CONCURRENT: "abc",
      // PR #31：并发默认随 CPU 核数自适应；固定核数让回退值可断言（8 核 → 4 路）。
      TRANSCODE_CPU_CORES: "8",
      TRANSCODE_QUEUE_WAIT_MS: "Infinity",
      HLS_TC_IDLE_MS: "NaN",
      HLS_TC_TTL_MS: "abc",
      TRANSCODE_JOB_TIMEOUT_MS: "abc",
      HLS_TC_SWEEP_INTERVAL_MS: "abc",
      HLS_TC_FIRST_SEGMENT_WAIT_MS: "abc",
    },
  });
  assert.equal(child.status, 0, "子进程失败: " + child.stderr);
  const out = JSON.parse(String(child.stdout).trim().split(String.fromCharCode(10)).pop());
  assert.match(out.oom, /^SOURCE_OOM:.*67108864/, "非法 MAX_INPUT 应回退 64MB 上限: " + out.oom);
  assert.ok(!out.args.includes("-threads"), "非法 TRANSCODE_THREADS 不应输出 -threads: " + out.args.join(" "));
  assert.equal(out.stats.limit, 4);
  assert.equal(out.stats.queueWaitMs, 8000);
  assert.equal(out.stats.idleMs, 5 * 60 * 1000);
  assert.equal(out.stats.ttlMs, 30 * 60 * 1000);
  assert.equal(out.stats.jobTimeoutMs, 10 * 60 * 1000);
});

// ---------- 汇总 ----------
try { await hlsMod.shutdownHlsTranscode("p7-done"); } catch { /* ignore */ }
const failed = results.filter((r) => !r.ok);
console.log(String.fromCharCode(10) + "p7-core: " + (results.length - failed.length) + "/" + results.length + " passed");
try { fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
process.exit(failed.length ? 1 : 0);
