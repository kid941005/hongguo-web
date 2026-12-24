// p5-cluster.mjs — 集群模式回归：用轻量替身 worker 驱动真实 cluster.mjs（共享端口边缘路由/鉴权/广播/故障恢复/优雅退出）。
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const PRIMARY = path.join(HERE, "fixtures", "cluster-primary.mjs");
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p5-cluster-"));
const TOKEN = "cluster-test-token";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await predicate(); if (last) return last; } catch (error) { last = error; }
    await sleep(50);
  }
  throw new Error("等待超时(" + ms + "ms): " + label + (last instanceof Error ? ": " + last.message : ""));
}
function rawRequest(base, pathname, options = {}) {
  const u = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method: options.method || "GET", headers: Object.assign({}, options.headers || {}), agent: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.setTimeout(options.timeoutMs || 6000, () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

const port = await new Promise((resolve, reject) => {
  const s = net.createServer(); s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const base = "http://127.0.0.1:" + port;
let log = "";
const child = fork(PRIMARY, [], {
  cwd: APP_ROOT,
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: TEMP, TOKEN, WEB_CONCURRENCY: "3", HG_TEST_ROOT: APP_ROOT },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
});
child.stdout.on("data", (d) => { log += d; });
child.stderr.on("data", (d) => { log += d; });
child.on("exit", (code, signal) => { log += "\n[exit " + code + " " + signal + "]\n"; });
const auth = { authorization: "Bearer " + TOKEN };
const results = [];
async function test(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true }); console.log("[PASS] " + name + " (" + (Date.now() - started) + "ms)"); }
  catch (error) { results.push({ name, ok: false, error }); console.log("[FAIL] " + name + " — " + (error && error.stack || error)); }
}
async function snapshots(n = 24, timeoutMs = 6000) {
  const map = new Map();
  for (let i = 0; i < n; i += 1) {
    const r = await rawRequest(base, "/api/home", { headers: auth, timeoutMs });
    if (r.status === 200 && r.json) map.set(r.json.pid, r.json);
  }
  return map;
}
async function waitLog(pattern, count, ms, label) {
  return waitFor(() => ((log.match(pattern) || []).length >= count ? true : false), ms, label + "\n--- log tail ---\n" + log.slice(-2500));
}
const observedPids = new Set();

try {
  await waitLog(/"event":"cluster_ready"/g, 1, 15000, "首个集群就绪");
  await waitLog(/"event":"listening"/g, 1, 5000, "公共代理监听");

  await test("P5-CL-1 共享端口路由：目录读由只读副本本地响应，健康/指标/鉴权/写留在后端", async () => {
    const health = await rawRequest(base, "/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    const first = await snapshots(24);
    assert.equal(first.size, 3, "WEB_CONCURRENCY=3 应有 3 个只读边缘副本参与目录响应: " + [...first.keys()]);
    for (const [pid, body] of first) { assert.equal(body.role, "read", "目录请求应落在只读副本"); observedPids.add(pid); }
    const metrics = await rawRequest(base, "/api/metrics", { headers: auth });
    assert.equal(metrics.status, 200);
    assert.equal(metrics.json.role, "backend", "指标应转发后端");
    observedPids.add(metrics.json.pid);
    const noAuth = await rawRequest(base, "/api/home");
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json.code, "TOKEN_REQUIRED");
    assert.equal(noAuth.headers["cache-control"], "no-store");
    const wrong = await rawRequest(base, "/api/home", { headers: { authorization: "Bearer wrong" } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers["cache-control"], "no-store");
    // 写接口由边缘副本转发内部后端处理，并返回后端的响应。
    const clearRead = await rawRequest(base, "/api/cache/clear", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(clearRead.status, 200);
    assert.equal(clearRead.json.cleared.backend, true);
  });

  let readPids = [];
  await test("P5-CL-2 清缓存广播：后端失败不广播，成功广播到全部只读副本", async () => {
    const before = await snapshots(24);
    readPids = [...before.keys()];
    assert.equal(readPids.length, 3);
    const baseline = new Map([...before].map(([pid, body]) => [pid, body.cleared]));
    assert.ok([...baseline.values()].every((n) => Number.isInteger(n) && n >= 0));
    const failed = await rawRequest(base, "/api/cache/clear?fail=1", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(failed.status, 500);
    await sleep(200);
    for (const [pid, body] of (await snapshots(24))) assert.equal(body.cleared, baseline.get(pid), "后端失败不得广播清缓存");
    const ok = await rawRequest(base, "/api/cache/clear", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(ok.status, 200);
    await waitFor(async () => {
      const s = await snapshots(24);
      return s.size === 3 && [...s.values()].every((b) => b.cleared >= baseline.get(b.pid) + 1);
    }, 3000, "全部只读副本收到 clear-cache");
  });

  await test("P5-CL-3 源变更重载：源管理写接口即时广播，后台文件变化由目录观察兜底", async () => {
    const ok = await rawRequest(base, "/api/sources/import", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.ok(fs.existsSync(path.join(TEMP, "sources", "extra.js")));
    await waitFor(async () => {
      const s = await snapshots(24);
      return s.size === 3 && [...s.values()].every((b) => b.reloaded >= 1);
    }, 3000, "全部只读副本收到 reload-sources（接口触发）");
    // 模拟后台自动更新直接改共享数据目录（不经过 HTTP）：主进程每秒观察签名并广播
    fs.writeFileSync(path.join(TEMP, "sources", "auto.js"), "// background update " + Date.now() + "\n");
    await waitFor(async () => {
      const s = await snapshots(24);
      return s.size === 3 && [...s.values()].every((b) => b.reloaded >= 2);
    }, 5000, "全部只读副本收到 reload-sources（后台文件变化）");
    assert.match(log, /"event":"cluster_sources_changed"/);
  });

  await test("P5-CL-4 后端崩溃：主进程拉起新后端与全部只读副本并恢复服务", async () => {
    const oldMetrics = await rawRequest(base, "/api/metrics", { headers: auth });
    const oldBackend = oldMetrics.json.pid;
    const oldReaders = new Set((await snapshots(24)).keys());
    assert.equal(oldReaders.size, 3);
    process.kill(oldBackend);
    await waitLog(/"event":"cluster_ready"/g, 2, 12000, "后端重启后集群再次就绪\n" + log.slice(-1500));
    await sleep(150);
    const metrics = await rawRequest(base, "/api/metrics", { headers: auth });
    assert.equal(metrics.status, 200);
    assert.notEqual(metrics.json.pid, oldBackend, "应启动新后端进程");
    observedPids.add(metrics.json.pid);
    const after = await waitFor(async () => {
      const s = await snapshots(30);
      return s.size === 3 && [...s.keys()].every((pid) => !oldReaders.has(pid)) ? s : null;
    }, 4000, "全部只读副本应被重启为新进程");
    for (const [pid, body] of after) { assert.equal(body.role, "read"); observedPids.add(pid); }
    readPids = [...after.keys()];
  });

  await test("P5-CL-5 只读副本崩溃：只重建该副本，服务不中断且新进程接管", async () => {
    const before = await snapshots(24);
    const victim = [...before.keys()][0];
    const survivors = [...before.keys()].filter((pid) => pid !== victim);
    assert.equal(survivors.length, 2);
    process.kill(victim);
    const after = await waitFor(async () => {
      // 副本被强杀瞬间，已派发给它的个别连接可能超时；用短超时重试，验证其余副本持续服务且新副本接管。
      const s = await snapshots(30, 800);
      if (s.size !== 3) return null;
      const pids = [...s.keys()];
      return survivors.every((pid) => pids.includes(pid)) && pids.some((pid) => pid !== victim && !survivors.includes(pid)) ? s : null;
    }, 6000, "被杀副本由新进程替换，存活副本不重建");
    for (const pid of after.keys()) observedPids.add(pid);
    for (const pid of survivors) assert.ok(after.has(pid), "存活的只读副本不应被牵连重建");
    assert.ok(!after.has(victim), "被杀副本不应再接收请求");
  });

  await test("P5-CL-6 优雅退出：IPC shutdown 后 primary 退出码 0，全部 worker 回收", async () => {
    const metrics = await rawRequest(base, "/api/metrics", { headers: auth });
    observedPids.add(metrics.json.pid);
    child.send({ type: "shutdown", reason: "test" });
    await waitFor(() => child.exitCode !== null, 8000, "primary 退出\n" + log.slice(-1500));
    assert.equal(child.exitCode, 0);
    assert.match(log, /"event":"cluster_shutdown"/);
    await waitFor(() => [...observedPids].every((pid) => !alive(pid)), 4000, "全部 worker 进程退出: " + [...observedPids].filter(alive));
  });
} catch (error) {
  console.log("[FAIL] 测试准备/收尾失败 — " + (error && error.stack || error));
  results.push({ name: "prepare", ok: false, error });
} finally {
  if (child.exitCode === null) { try { child.kill(); } catch {} }
}
const failed = results.filter((r) => !r.ok).length;
console.log("SUMMARY total=" + results.length + " passed=" + (results.length - failed) + " failed=" + failed);
try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
process.exitCode = failed > 0 ? 1 : 0;
