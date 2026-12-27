// p7-audit-cluster.mjs — F03/F04/F12 回归（审计修复）
// 仅用本机临时 DATA_DIR/随机端口/替身 backend 与 worker；不访问外网、不启动真实上游。
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const READ_WORKER = path.join(APP_ROOT, "server", "read-worker.mjs");
const INDEX_MAIN = path.join(APP_ROOT, "server", "index.mjs");
const CLUSTER_MODULE = pathToFileURL(path.join(APP_ROOT, "server", "cluster.mjs")).href;
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p7-audit-cluster-"));
const NODE = process.execPath;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let seq = 0;
const children = new Set();

async function waitFor(predicate, ms, labelOrFn) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(25);
  }
  const label = typeof labelOrFn === "function" ? labelOrFn() : labelOrFn;
  throw new Error("等待超时(" + ms + "ms): " + label + (last instanceof Error ? ": " + last.message : ""));
}
function freePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, host, () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function canConnect(port, host = "127.0.0.1", timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
function request(port, pathname, options = {}) {
  const host = options.host || "127.0.0.1";
  return new Promise((resolve, reject) => {
    const req = http.request({
      host,
      port,
      path: pathname,
      method: options.method || "GET",
      headers: Object.assign({}, options.headers || {}),
      agent: options.agent === undefined ? false : options.agent,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.setTimeout(options.timeoutMs || 5000, () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}
function requestSafe(...args) {
  return request(...args).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
}
function trackChild(child) {
  children.add(child);
  child.on("exit", () => { children.delete(child); });
  return child;
}
async function waitExit(child, ms, label) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return { code: child ? child.exitCode : null, signal: child ? child.signalCode : null };
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("子进程未在 " + ms + "ms 内退出: " + label)), ms);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}
async function killAndWait(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
  try { await waitExit(child, 3000, "强制清理"); } catch { /* 忽略 */ }
}
async function startMockBackend(handler) {
  const records = [];
  const server = http.createServer((req, res) => {
    records.push({ url: req.url, method: req.method, headers: { ...req.headers } });
    if (handler) { handler(req, res, records); return; }
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    port: server.address().port,
    records,
    close: () => new Promise((resolve) => {
      try { server.closeAllConnections && server.closeAllConnections(); } catch { /* 忽略 */ }
      server.close(() => resolve());
    }),
  };
}
function startReadWorker(extraEnv = {}) {
  const id = ++seq;
  const dataDir = path.join(TEMP, "read-" + id);
  fs.mkdirSync(dataDir, { recursive: true });
  const child = fork(READ_WORKER, [], {
    cwd: APP_ROOT,
    env: { ...process.env, DATA_DIR: dataDir, CATALOG_CACHE_DIR: "0", HOST: "127.0.0.1", TOKEN: "", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  trackChild(child);
  child._log = "";
  child.stdout.on("data", (d) => { child._log += d; });
  child.stderr.on("data", (d) => { child._log += d; });
  return child;
}
function countEvent(log, event) {
  return (log.match(new RegExp('"event":"' + event + '"', "g")) || []).length;
}
function events(log, name) {
  const out = [];
  for (const line of String(log || "").split(/\r?\n/)) {
    const idx = line.indexOf("{");
    if (idx < 0) continue;
    try {
      const obj = JSON.parse(line.slice(idx));
      if (obj && obj.event === name) out.push(obj);
    } catch { /* 非 JSON 行 */ }
  }
  return out;
}
async function gracefulShutdownChild(child, ms, label) {
  if (child.exitCode === null && child.signalCode === null && child.connected) {
    try { child.send({ type: "shutdown", reason: "test_end" }); } catch { /* 已断开 */ }
  }
  return waitExit(child, ms, label);
}
function startIndex(extraEnv = {}) {
  const id = ++seq;
  const dataDir = path.join(TEMP, "index-" + id);
  const factoryDir = path.join(dataDir, "empty-factory");
  fs.mkdirSync(factoryDir, { recursive: true });
  const child = fork(INDEX_MAIN, [], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      HOST: "127.0.0.1",
      TOKEN: "site-token",
      WEB_CONCURRENCY: "1",
      HG_ROLE: "",
      HG_CLUSTER: "",
      CATALOG_CACHE_DIR: "0",
      SOURCE_AUTO_UPDATE: "0",
      PLAYBACK_MONITOR: "0",
      UPDATE_AUTO: "0",
      UPDATE_RESTART: "0",
      UPDATE_FACTORY_DIR: factoryDir,
      UPDATE_REPO: "",
      UPDATE_MANIFEST_URL: "",
      FFMPEG_PATH: path.join(TEMP, "no-ffmpeg.exe"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  trackChild(child);
  child._log = "";
  child.stdout.on("data", (d) => { child._log += d; });
  child.stderr.on("data", (d) => { child._log += d; });
  return child;
}

// ---- 替身集群 worker：backend 与 read 两种角色（仅测试注入 workerExec 使用） ----
const BOOT_WORKER_SOURCE = String.raw`import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const role = process.env.HG_ROLE || "backend";
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT);
const dataDir = process.env.DATA_DIR || ".";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let shuttingDown = false;
let inflight = 0;
let server = null;

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { if (server && server.closeIdleConnections) server.closeIdleConnections(); } catch {}
  try { if (server) server.close(); } catch {}
  const forced = setTimeout(() => {
    try { server && server.closeAllConnections && server.closeAllConnections(); } catch {}
    process.exit(0);
  }, 1000);
  forced.unref();
  const check = setInterval(() => {
    if (inflight <= 0) { clearInterval(check); clearTimeout(forced); process.exit(0); }
  }, 20);
  check.unref();
  if (inflight <= 0) { clearInterval(check); clearTimeout(forced); setTimeout(() => process.exit(0), 20); }
}
process.on("message", (msg) => { if (msg && msg.type === "shutdown") shutdown(); });
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

if (role === "backend") {
  const marker = path.join(dataDir, "first-backend.marker");
  let first = false;
  try { fs.writeFileSync(marker, String(process.pid), { flag: "wx" }); first = true; } catch {}
  const holdFlag = path.join(dataDir, "hold-backend.flag");
  while (fs.existsSync(holdFlag)) await sleep(30);
  server = http.createServer((req, res) => {
    inflight += 1;
    let done = false;
    const finish = () => { if (!done) { done = true; inflight -= 1; } };
    res.on("finish", finish);
    res.on("close", finish);
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/health") {
      if (first && process.env.HONGGUO_TEST_HANG_FIRST === "1") {
        fs.writeFileSync(path.join(dataDir, "first-backend-health-probe.json"), JSON.stringify({ pid: process.pid }));
        return; // 挂起：模拟 runBoot 等待健康检查期间 backend 退出
      }
      return send(res, 200, { ok: true, version: "fixture-boot-1", role: "backend", pid: process.pid });
    }
    if (url.pathname === "/api/metrics") return send(res, 200, { role: "backend", pid: process.pid });
    return send(res, 200, { role: "backend", pid: process.pid, path: url.pathname });
  });
  server.listen(port, host, () => {
    console.log(JSON.stringify({ event: "fixture_backend_listening", port, pid: process.pid, first }));
  });
} else {
  server = http.createServer((req, res) => {
    inflight += 1;
    let done = false;
    const finish = () => { if (!done) { done = true; inflight -= 1; } };
    res.on("finish", finish);
    res.on("close", finish);
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/api/home") return send(res, 200, { role: "read", pid: process.pid });
    const backendPort = Number(process.env.HG_BACKEND_PORT);
    const headers = { ...req.headers, host: host + ":" + backendPort, "x-hg-edge-peer": "127.0.0.1", "x-forwarded-for": "127.0.0.1" };
    if (process.env.HG_EDGE_TOKEN) headers["x-hg-edge-token"] = process.env.HG_EDGE_TOKEN;
    const upstream = http.request({ host, port: backendPort, path: req.url, method: req.method, headers }, (ures) => {
      res.writeHead(ures.statusCode || 502, ures.headers);
      ures.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) send(res, 502, { error: "upstream_unavailable" });
      else res.destroy();
    });
    req.pipe(upstream);
  });
  server.on("error", (error) => {
    console.error("fixture reader error: " + (error && error.message));
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(JSON.stringify({ event: "fixture_reader_listening", port, pid: process.pid }));
    if (process.send) process.send({ type: "read-ready", pid: process.pid, port });
  });
}
`;
const BOOT_WORKER = path.join(TEMP, "boot-worker.mjs");
fs.writeFileSync(BOOT_WORKER, BOOT_WORKER_SOURCE);
const BOOT_PRIMARY_SOURCE = [
  'import { runCluster } from ' + JSON.stringify(CLUSTER_MODULE) + ';',
  'await runCluster({',
  '  root: process.env.HG_TEST_ROOT || process.cwd(),',
  '  dataDir: process.env.DATA_DIR,',
  '  concurrency: Number(process.env.WEB_CONCURRENCY || 3),',
  '  workerExec: process.env.HG_TEST_WORKER_EXEC,',
  '});',
  '',
].join("\n");
const BOOT_PRIMARY = path.join(TEMP, "boot-primary.mjs");
fs.writeFileSync(BOOT_PRIMARY, BOOT_PRIMARY_SOURCE);
function startPrimary(dataDir, extraEnv = {}) {
  const child = fork(BOOT_PRIMARY, [], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      HOST: "127.0.0.1",
      TOKEN: "site-token",
      WEB_CONCURRENCY: "3",
      CATALOG_CACHE_DIR: "0",
      HG_TEST_ROOT: path.join(APP_ROOT, "server", "tests", "fixtures"),
      HG_TEST_WORKER_EXEC: BOOT_WORKER,
      HG_SHUTDOWN_TIMEOUT_MS: "1000",
      HG_READ_SHUTDOWN_TIMEOUT_MS: "1000",
      HG_CLUSTER_SHUTDOWN_GRACE_MS: "5000",
      UPDATE_AUTO: "0",
      UPDATE_RESTART: "0",
      SOURCE_AUTO_UPDATE: "0",
      PLAYBACK_MONITOR: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  trackChild(child);
  child._log = "";
  child.stdout.on("data", (d) => { child._log += d; });
  child.stderr.on("data", (d) => { child._log += d; });
  return child;
}
function collectPids(log) {
  const pids = [];
  for (const name of ["cluster_backend_spawned", "cluster_reader_spawned"]) {
    for (const ev of events(log, name)) if (ev.pid) pids.push(ev.pid);
  }
  return [...new Set(pids)];
}

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("[PASS] " + name + " (" + (Date.now() - started) + "ms)");
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log("[FAIL] " + name + " — " + ((error && error.stack) || error));
  }
}

await test("F03 边缘转发：剥离伪造内部头/hop-by-hop，保留并追加 XFF，回环 backend 收到真实对端与 token", async () => {
  const mock = await startMockBackend();
  const port = await freePort();
  const edgeToken = "edge-secret-" + Date.now();
  const child = startReadWorker({ PORT: String(port), HG_BACKEND_PORT: String(mock.port), HG_EDGE_TOKEN: edgeToken });
  try {
    await waitFor(() => countEvent(child._log, "read_worker_listening") >= 1, 8000, "read-worker 监听\n" + child._log);
    const r1 = await request(port, "/health", { headers: {
      "x-forwarded-for": "203.0.113.9, 10.0.0.2",
      "x-hg-edge-peer": "6.6.6.6",
      "x-hg-edge-token": "forged-token",
      "x-hg-client-ip": "7.7.7.7",
      "connection": "keep-alive, x-custom-hop",
      "x-custom-hop": "drop-me",
      "x-keep": "kept",
      "x-forwarded-proto": "https",
    } });
    assert.equal(r1.status, 200);
    await waitFor(() => mock.records.length >= 1, 2000, "backend 收到请求");
    const h1 = mock.records[0].headers;
    assert.equal(h1["x-hg-edge-peer"], "127.0.0.1");
    assert.equal(h1["x-hg-edge-token"], edgeToken);
    assert.equal(h1["x-hg-client-ip"], "127.0.0.1");
    assert.equal(h1["x-forwarded-for"], "203.0.113.9, 10.0.0.2, 127.0.0.1");
    assert.equal(h1["x-custom-hop"], undefined);
    assert.equal(h1["x-keep"], "kept");
    assert.equal(h1["x-forwarded-proto"], "https");
    const dump = JSON.stringify(h1);
    assert.ok(!dump.includes("6.6.6.6") && !dump.includes("7.7.7.7") && !dump.includes("forged-token"), "伪造内部头值不得到达后端: " + dump);
    // 无原始 XFF：只写入真实对端
    const r2 = await request(port, "/health", { headers: {
      "x-hg-edge-peer": "6.6.6.6",
      "x-hg-edge-token": "forged-token",
      "x-hg-client-ip": "7.7.7.7",
    } });
    assert.equal(r2.status, 200);
    await waitFor(() => mock.records.length >= 2, 2000, "backend 收到第二个请求");
    const h2 = mock.records[1].headers;
    assert.equal(h2["x-forwarded-for"], "127.0.0.1");
    assert.equal(h2["x-hg-edge-peer"], "127.0.0.1");
    assert.equal(h2["x-hg-edge-token"], edgeToken);
    assert.ok(!JSON.stringify(h2).includes("6.6.6.6"));
    // 非集群（无 token）：仍然剥离伪造内部头并重写真实对端；不写 x-hg-edge-token
    const port2 = await freePort();
    const plain = startReadWorker({ PORT: String(port2), HG_BACKEND_PORT: String(mock.port), HG_EDGE_TOKEN: "" });
    try {
      await waitFor(() => countEvent(plain._log, "read_worker_listening") >= 1, 8000, "无 token read-worker 监听\n" + plain._log);
      const r3 = await request(port2, "/health", { headers: { "x-forwarded-for": "198.51.100.4", "x-hg-edge-token": "forged", "x-hg-edge-peer": "6.6.6.6", "x-hg-client-ip": "7.7.7.7" } });
      assert.equal(r3.status, 200);
      await waitFor(() => mock.records.length >= 3, 2000, "backend 收到无 token 请求");
      const h3 = mock.records[2].headers;
      assert.equal(h3["x-hg-edge-token"], undefined);
      assert.equal(h3["x-hg-client-ip"], undefined);
      assert.equal(h3["x-hg-edge-peer"], "127.0.0.1");
      assert.equal(h3["x-forwarded-for"], "198.51.100.4, 127.0.0.1");
    } finally {
      await gracefulShutdownChild(plain, 4000, "plain read-worker 退出").catch(() => killAndWait(plain));
    }
  } finally {
    await gracefulShutdownChild(child, 4000, "read-worker 退出").catch(() => killAndWait(child));
    await mock.close();
  }
});

await test("F03 边缘对端 normalize：IPv6 ::1 与 IPv4-mapped ::ffff:127.0.0.1 归一化", async () => {
  const mock = await startMockBackend();
  let port;
  try {
    port = await freePort("::");
  } catch (error) {
    console.log("[SKIP] 当前环境无 IPv6: " + error.message);
    await mock.close();
    return;
  }
  const edgeToken = "edge-v6";
  const child = startReadWorker({ PORT: String(port), HOST: "::", HG_BACKEND_PORT: String(mock.port), HG_EDGE_TOKEN: edgeToken });
  try {
    await waitFor(() => countEvent(child._log, "read_worker_listening") >= 1, 8000, "IPv6 read-worker 监听\n" + child._log);
    const r6 = await request(port, "/health", { host: "::1", headers: { "x-forwarded-for": "2001:db8::9" } });
    assert.equal(r6.status, 200);
    await waitFor(() => mock.records.length >= 1, 2000, "backend 收到 IPv6 请求");
    const h6 = mock.records[0].headers;
    assert.equal(h6["x-hg-edge-peer"], "::1");
    assert.equal(h6["x-forwarded-for"], "2001:db8::9, ::1");
    const r4 = await request(port, "/health", { host: "127.0.0.1" });
    assert.equal(r4.status, 200);
    await waitFor(() => mock.records.length >= 2, 2000, "backend 收到 IPv4-mapped 请求");
    const h4 = mock.records[1].headers;
    assert.equal(h4["x-hg-edge-peer"], "127.0.0.1");
    assert.equal(h4["x-forwarded-for"], "127.0.0.1");
  } finally {
    await gracefulShutdownChild(child, 4000, "IPv6 read-worker 退出").catch(() => killAndWait(child));
    await mock.close();
  }
});

await test("F04 read-worker 优雅关停：停新连接/关空闲/等慢请求排空，幂等且退出 0", async () => {
  let releaseSlow = null;
  const mock = await startMockBackend((req, res) => {
    if (req.url === "/slow") {
      releaseSlow = () => {
        const body = "drained-ok";
        res.writeHead(200, { "content-type": "text/plain", "content-length": Buffer.byteLength(body) });
        res.end(body);
      };
      return;
    }
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  const port = await freePort();
  const child = startReadWorker({ PORT: String(port), HG_BACKEND_PORT: String(mock.port), HG_EDGE_TOKEN: "edge-drain", HG_READ_SHUTDOWN_TIMEOUT_MS: "3000" });
  let idleAgent = null;
  try {
    await waitFor(() => countEvent(child._log, "read_worker_listening") >= 1, 8000, "监听\n" + child._log);
    // 用真实完成过一次请求的 keep-alive 连接作为“空闲连接”，验证关停时只关闭空闲而不动在途慢请求。
    idleAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const idleRes = await request(port, "/health", { agent: idleAgent });
    assert.equal(idleRes.status, 200);
    await waitFor(() => Object.values(idleAgent.freeSockets).flat().length === 1, 2000, "keep-alive 连接进入空闲池");
    const idleSocket = Object.values(idleAgent.freeSockets).flat()[0];
    const idleClosed = new Promise((resolve) => idleSocket.once("close", () => resolve(true)));
    const slowPromise = request(port, "/slow", { timeoutMs: 8000 });
    let slowSettled = false;
    slowPromise.then(() => { slowSettled = true; }, () => { slowSettled = true; });
    await waitFor(() => mock.records.some((r) => r.url === "/slow"), 3000, "慢请求到达 backend");
    const started = Date.now();
    child.send({ type: "shutdown", reason: "drain" });
    child.send({ type: "shutdown", reason: "duplicate" });
    await waitFor(async () => !(await canConnect(port)), 3000, "停止接收新连接");
    assert.equal(await Promise.race([idleClosed, sleep(1500).then(() => false)]), true, "空闲 keep-alive 连接应被关闭");
    await sleep(250);
    assert.equal(child.exitCode, null, "慢请求未完成前不得退出");
    assert.equal(slowSettled, false, "慢请求仍在途");
    assert.equal(releaseSlow !== null, true, "backend 应已持有慢请求");
    releaseSlow();
    const slow = await slowPromise;
    assert.equal(slow.status, 200);
    assert.equal(slow.text, "drained-ok");
    const ex = await waitExit(child, 4000, "排空后退出");
    assert.equal(ex.code, 0);
    assert.ok(Date.now() - started < 3000, "应在排空后立即退出，而不是等超时");
    assert.equal(countEvent(child._log, "read_worker_shutdown"), 1, "重复 shutdown 只能触发一次");
    assert.equal(countEvent(child._log, "read_worker_shutdown_forced"), 0, "正常排空不应走强制超时");
  } finally {
    try { idleAgent && idleAgent.destroy(); } catch { /* 忽略 */ }
    await killAndWait(child);
    await mock.close();
  }
});

await test("F04 read-worker 有界超时：超时后强制关闭剩余连接并退出 0", async () => {
  const mock = await startMockBackend((req, res) => {
    if (req.url === "/hang") return; // 永不响应
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  const port = await freePort();
  const child = startReadWorker({ PORT: String(port), HG_BACKEND_PORT: String(mock.port), HG_EDGE_TOKEN: "edge-hang", HG_READ_SHUTDOWN_TIMEOUT_MS: "600" });
  try {
    await waitFor(() => countEvent(child._log, "read_worker_listening") >= 1, 8000, "监听\n" + child._log);
    const hang = requestSafe(port, "/hang", { timeoutMs: 8000 });
    await waitFor(() => mock.records.some((r) => r.url === "/hang"), 3000, "挂起请求到达 backend");
    const started = Date.now();
    child.send({ type: "shutdown", reason: "timeout" });
    await sleep(150);
    assert.equal(child.exitCode, null, "超时前应仍在等待在途请求");
    const ex = await waitExit(child, 4000, "超时后退出");
    const elapsed = Date.now() - started;
    assert.equal(ex.code, 0);
    assert.ok(elapsed >= 550, "应在配置的 600ms 超时后才强制退出，实际 " + elapsed + "ms");
    assert.equal(countEvent(child._log, "read_worker_shutdown_forced"), 1);
    const result = await hang;
    assert.equal(result.ok, false, "被强制中断的客户端请求应报错/断开");
  } finally {
    await killAndWait(child);
    await mock.close();
  }
});

await test("F04 backend(index) 优雅关停：在途 HTTP 完成后才退出，SIGTERM/IPC 幂等", async () => {
  const port = await freePort();
  const child = startIndex({ PORT: String(port), HG_SHUTDOWN_TIMEOUT_MS: "4000" });
  let slowReq = null;
  try {
    await waitFor(() => countEvent(child._log, "listening") >= 1, 12000, "backend 监听\n" + child._log);
    await waitFor(async () => {
      try { const r = await request(port, "/health"); return r.status === 200; } catch { return false; }
    }, 5000, "backend /health");
    const body = JSON.stringify({ source: "none", id: "1" });
    const buf = Buffer.from(body);
    const cut = Math.floor(buf.length / 2);
    let response = null;
    slowReq = http.request({
      host: "127.0.0.1", port, path: "/api/prewarm", method: "POST", agent: false,
      headers: { authorization: "Bearer site-token", "content-type": "application/json", "content-length": buf.length },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => { response = { status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }; });
    });
    slowReq.on("error", () => {});
    slowReq.write(buf.subarray(0, cut));
    await sleep(150);
    if (process.platform !== "win32") {
      // POSIX 下信号真实可达：同时发 SIGTERM 与重复 IPC，验证共用幂等 shutdown。
      child.kill("SIGTERM");
      child.send({ type: "shutdown", reason: "duplicate" });
    } else {
      child.send({ type: "shutdown", reason: "drain" });
      child.send({ type: "shutdown", reason: "duplicate" });
    }
    await waitFor(() => countEvent(child._log, "shutdown") >= 1, 2000, "shutdown 日志");
    await sleep(300);
    assert.equal(child.exitCode, null, "在途请求未完成前不得退出");
    assert.equal(response, null, "尚未收到响应");
    slowReq.end(buf.subarray(cut));
    await waitFor(() => response !== null, 3000, "慢请求收到响应");
    assert.ok(response.status >= 200 && response.status < 500, "应得到 HTTP 响应: " + JSON.stringify(response));
    const ex = await waitExit(child, 4000, "backend 退出");
    assert.equal(ex.code, 0);
    assert.equal(countEvent(child._log, "shutdown"), 1, "重复 shutdown 只触发一次");
    assert.equal(countEvent(child._log, "shutdown_timeout"), 0, "正常排空不应走强制超时");
  } finally {
    try { slowReq && slowReq.destroy(); } catch { /* 忽略 */ }
    await killAndWait(child);
  }
});

await test("F04 backend(index) 有界超时：长期占用请求在 HG_SHUTDOWN_TIMEOUT_MS 后被强制收尾并退出 0", async () => {
  const port = await freePort();
  const child = startIndex({ PORT: String(port), HG_SHUTDOWN_TIMEOUT_MS: "700" });
  let slowReq = null;
  try {
    await waitFor(() => countEvent(child._log, "listening") >= 1, 12000, "backend 监听\n" + child._log);
    await waitFor(async () => {
      try { const r = await request(port, "/health"); return r.status === 200; } catch { return false; }
    }, 5000, "backend /health");
    slowReq = http.request({
      host: "127.0.0.1", port, path: "/api/prewarm", method: "POST", agent: false,
      headers: { authorization: "Bearer site-token", "content-type": "application/json", "content-length": 200 },
    }, () => {});
    slowReq.on("error", () => {});
    slowReq.write('{"source":"none"');
    await sleep(150);
    const started = Date.now();
    child.send({ type: "shutdown", reason: "timeout" });
    await sleep(200);
    assert.equal(child.exitCode, null, "超时前应仍在等待在途请求");
    const ex = await waitExit(child, 5000, "超时后退出");
    const elapsed = Date.now() - started;
    assert.equal(ex.code, 0);
    assert.ok(elapsed >= 600, "应在配置的 700ms 超时后才强制退出，实际 " + elapsed + "ms");
    assert.equal(countEvent(child._log, "shutdown_timeout"), 1);
  } finally {
    try { slowReq && slowReq.destroy(); } catch { /* 忽略 */ }
    await killAndWait(child);
  }
});

await test("F12 启动竞态：runBoot 健康检查挂起期间 backend 退出，仍恢复集群并就绪", async () => {
  const dir = path.join(TEMP, "boot-race");
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const primary = startPrimary(dir, { PORT: String(port), HONGGUO_TEST_HANG_FIRST: "1" });
  let firstPid = null;
  try {
    const probe = await waitFor(() => {
      const file = path.join(dir, "first-backend-health-probe.json");
      if (!fs.existsSync(file)) return null;
      try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
    }, 10000, () => "runBoot 发出首次 /health 并挂起\n" + primary._log);
    firstPid = probe.pid;
    assert.ok(firstPid > 0);
    assert.equal(events(primary._log, "cluster_ready").length, 0, "挂起期间尚未就绪");
    process.kill(firstPid, "SIGKILL");
    await waitFor(() => events(primary._log, "cluster_ready").length >= 1, 15000, () => "退出后恢复 cluster_ready\n" + primary._log);
    assert.ok(events(primary._log, "cluster_backend_spawned").length >= 2, "应重新拉起 backend");
    const health = await waitFor(async () => {
      try { const r = await request(port, "/health"); return r.status === 200 ? r : null; } catch { return null; }
    }, 5000, "公共端口 /health 恢复");
    assert.equal(health.json.ok, true);
    assert.notEqual(health.json.pid, firstPid);
    const metrics = await request(port, "/api/metrics");
    assert.equal(metrics.status, 200);
    assert.equal(metrics.json.role, "backend");
    assert.notEqual(metrics.json.pid, firstPid);
    const seen = new Set();
    for (let i = 0; i < 12; i += 1) {
      const r = await request(port, "/api/home");
      assert.equal(r.status, 200);
      assert.equal(r.json.role, "read");
      seen.add(r.json.pid);
    }
    assert.ok(seen.size >= 2, "readers 应已启动: " + [...seen]);
    const ex = await gracefulShutdownChild(primary, 8000, "primary 退出");
    assert.equal(ex.code, 0);
    const pids = collectPids(primary._log);
    await waitFor(() => pids.every((pid) => !alive(pid)), 5000, "关停后子进程全部退出: " + pids.filter(alive));
  } finally {
    await killAndWait(primary);
    for (const pid of collectPids(primary._log)) { try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ } }
  }
});

await test("F04 集群：backend 崩溃后旧 readers 保持服务，新 backend 就绪后逐 slot 滚动替换", async () => {
  const dir = path.join(TEMP, "roll");
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const primary = startPrimary(dir, { PORT: String(port) });
  try {
    await waitFor(() => events(primary._log, "cluster_ready").length >= 1, 15000, () => "首次 cluster_ready\n" + primary._log);
    await waitFor(async () => {
      try { const r = await request(port, "/api/home"); return r.status === 200; } catch { return false; }
    }, 5000, "公共端口可读");
    const oldBackend = events(primary._log, "cluster_backend_spawned")[0].pid;
    const oldReaders = events(primary._log, "cluster_reader_spawned").map((e) => e.pid);
    assert.equal(oldReaders.length, 3, "WEB_CONCURRENCY=3 应启动 3 个 reader");
    const holdFlag = path.join(dir, "hold-backend.flag");
    fs.writeFileSync(holdFlag, "hold");
    process.kill(oldBackend, "SIGKILL");
    await waitFor(() => events(primary._log, "cluster_backend_exit").some((e) => e.pid === oldBackend), 5000, "记录 backend 退出\n" + primary._log);
    await waitFor(() => events(primary._log, "cluster_backend_spawned").length >= 2, 5000, "已拉起新 backend（挂起启动）\n" + primary._log);
    for (const pid of oldReaders) assert.equal(alive(pid), true, "backend 故障期间不得先杀旧 reader " + pid);
    const readPids = new Set();
    for (let i = 0; i < 12; i += 1) {
      const r = await request(port, "/api/home");
      assert.equal(r.status, 200, "旧 reader 应继续服务本地读");
      assert.equal(r.json.role, "read");
      assert.ok(oldReaders.includes(r.json.pid), "故障窗口内应仍由旧 reader 服务: " + r.json.pid);
      readPids.add(r.json.pid);
    }
    assert.ok(readPids.size >= 2, "旧 readers 仍在共同服务: " + [...readPids]);
    assert.equal(events(primary._log, "cluster_reader_draining").length, 0, "新 backend 未就绪前不得开始替换 readers");
    fs.unlinkSync(holdFlag);
    await waitFor(() => events(primary._log, "cluster_ready").length >= 2, 15000, () => "第二次 cluster_ready\n" + primary._log);
    const drainEvents = events(primary._log, "cluster_reader_draining");
    assert.equal(drainEvents.length, 3, "3 个旧 reader 应逐个进入优雅排空: " + JSON.stringify(drainEvents));
    const spawned = events(primary._log, "cluster_reader_spawned").map((e) => e.pid);
    const newReaders = spawned.filter((pid) => !oldReaders.includes(pid));
    assert.equal(newReaders.length, 3, "每个 slot 应滚动启动一个新 reader");
    const after = new Set();
    for (let i = 0; i < 12; i += 1) {
      const r = await request(port, "/api/home");
      assert.equal(r.status, 200);
      assert.ok(newReaders.includes(r.json.pid), "就绪后应由新 reader 服务: " + r.json.pid);
      after.add(r.json.pid);
    }
    assert.ok(after.size >= 2);
    await waitFor(() => oldReaders.every((pid) => !alive(pid)), 5000, "旧 readers 应在宽限排空后退出");
    const ex = await gracefulShutdownChild(primary, 8000, "primary 退出");
    assert.equal(ex.code, 0);
    const pids = collectPids(primary._log);
    await waitFor(() => pids.every((pid) => !alive(pid)), 5000, "关停后所有子进程退出: " + pids.filter(alive));
  } finally {
    await killAndWait(primary);
    for (const pid of collectPids(primary._log)) { try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ } }
  }
});

// 清理：任何遗留子进程/临时目录
for (const child of [...children]) await killAndWait(child);
try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log("SUMMARY total=" + results.length + " passed=" + passed + " failed=" + failed);
process.exit(failed > 0 ? 1 : 0);
