// P2-05 专项回归：日志节流硬上限 / 访问日志 key 归一化。
// 只用 Node 内置模块；默认测试当前 server，也可用 P2_SERVER_ROOT 指向只读基线做修复前对照。
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = process.env.P2_SERVER_ROOT ? path.resolve(process.env.P2_SERVER_ROOT) : path.resolve(HERE, "..");
const { createLogThrottle } = await import(pathToFileURL(path.join(SERVER_DIR, "log-throttle.mjs")).href);
const { createServer } = await import(pathToFileURL(path.join(SERVER_DIR, "http.mjs")).href);

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.log("FAIL " + name + ": " + String((error && error.message) || error));
  }
}

function request(port, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function probe(requests) {
  const captured = [];
  const originalLog = console.log;
  const server = createServer({
    provider: {},
    sources: { activeId: "p2-test", list: () => ({ sources: [] }) },
    catalog: {},
    // F06：未设 TOKEN 时未知/管理 API 在读路由前即 403；本专项验证访问日志 key 归一化，
    // 显式带口令让请求到达原路由层（保持 404/405/日志模板断言不变）。
    token: "p2-log-probe-token",
    webDir: path.join(os.tmpdir(), "hg-p2-log-no-web-" + process.pid),
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  console.log = (...args) => captured.push(args.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" "));
  try {
    for (const item of requests) {
      await request(port, item.method || "GET", item.path, { authorization: "Bearer p2-log-probe-token", ...(item.headers || {}) });
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    console.log = originalLog;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    });
  }
  return captured.map((line) => {
    try {
      const entry = JSON.parse(line);
      return entry && entry.event === "access" ? entry : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
}

await test("log-throttle: maxKeys=2 连续 1000 个唯一 key 始终 keys<=2", () => {
  const log = createLogThrottle({ intervalMs: 60_000, maxKeys: 2, logger: () => {} });
  let maxSeen = 0;
  for (let i = 0; i < 1000; i += 1) {
    assert.equal(log("unique-" + i, { event: "x", i }, 1000 + i), true);
    const keys = log.stats().keys;
    if (keys > maxSeen) maxSeen = keys;
    assert.ok(keys <= 2, "第 " + i + " 次插入后 keys=" + keys + " 超过 maxKeys=2");
  }
  assert.equal(maxSeen, 2, "应真正用满但不超过容量");
  assert.equal(log.stats().keys, 2);
  assert.equal(log.stats().total, 1000);
});

await test("log-throttle: 重复 key 仍限频、窗口结束汇总、LRU 保留活跃 key", () => {
  const lines = [];
  const log = createLogThrottle({ intervalMs: 1000, maxKeys: 2, logger: (line) => lines.push(line) });
  assert.equal(log("a", { event: "e", seq: 1 }, 1000), true);
  assert.equal(log("b", { event: "e", seq: 2 }, 1100), true);
  assert.equal(log("a", { event: "e", seq: 3 }, 1200), false, "窗口内重复 a 应被抑制");
  assert.equal(log("c", { event: "e", seq: 4 }, 1300), true);
  assert.ok(log.stats().keys <= 2, "插入 c 后仍不得超过 2 个 key");
  assert.equal(log("a", { event: "e", seq: 5 }, 1400), false, "LRU 应保留刚用过的 a");
  assert.equal(log("b", { event: "e", seq: 6 }, 1500), true, "最久未用的 b 应已被淘汰，可重新记录");
  assert.equal(log("a", { event: "e", seq: 7 }, 2500), true, "窗口结束后 a 应打印汇总");
  assert.equal(lines.length, 5, "首条 a/b/c、重入 b 和 a 汇总各一条");
  const summary = JSON.parse(lines[lines.length - 1]);
  assert.equal(summary.event, "e");
  assert.equal(summary.seq, 7);
  assert.equal(summary.suppressed, 2, "汇总条应带窗口内被抑制次数");
  assert.equal(log.stats().suppressed, 2);
  assert.equal(log.stats().total, 7);
  log.clear();
  assert.equal(log.stats().keys, 0, "clear 后 keys 归零");
});

await test("log-throttle: maxKeys=1 也保持硬上限", () => {
  const log = createLogThrottle({ intervalMs: 60_000, maxKeys: 1, logger: () => {} });
  for (let i = 0; i < 20; i += 1) {
    log("k" + i, { event: "x" }, 1000 + i);
    assert.ok(log.stats().keys <= 1, "maxKeys=1 时 keys=" + log.stats().keys);
  }
});

await test("log-throttle: maxKeys=0 不保留 key", () => {
  const log = createLogThrottle({ intervalMs: 60_000, maxKeys: 0, logger: () => {} });
  for (let i = 0; i < 20; i += 1) {
    log("z" + i, { event: "x" }, 1000 + i);
    assert.equal(log.stats().keys, 0, "maxKeys=0 时 keys 应为 0");
  }
});

await test("log-throttle: 容量淘汰 benchmark 耗时合理", () => {
  const log = createLogThrottle({ intervalMs: 60_000, maxKeys: 500, logger: () => {} });
  const started = process.hrtime.bigint();
  for (let i = 0; i < 5000; i += 1) log("u" + i, { event: "bench" }, 1000 + i);
  assert.ok(log.stats().keys <= 500, "写入 5000 个唯一 key 后 keys=" + log.stats().keys);
  for (let i = 0; i < 200; i += 1) log("u" + (4800 + i), { event: "bench" }, 20000 + i);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  console.log("BENCH log-throttle 5200 calls: " + ms.toFixed(2) + " ms, keys=" + log.stats().keys);
  assert.ok(log.stats().keys <= 500);
  assert.ok(ms < 1000, "5200 次调用耗时 " + ms.toFixed(2) + " ms 超过 1000 ms");
});

await test("http: 未知 /api/* 随机路径聚合为一个 key（保留原始 path 诊断）", async () => {
  const requests = [];
  for (let i = 0; i < 10; i += 1) requests.push({ method: "GET", path: "/api/p2-unknown-" + i });
  const events = await probe(requests);
  assert.equal(events.length, 1, "10 个未知 API 路径应只打印 1 条，实际 " + events.length);
  assert.equal(events[0].status, 404);
  assert.equal(events[0].path, "/api/p2-unknown-0", "首条日志应保留原始 path 便于定位");
});

await test("http: 静态随机 404 聚合为一个 key", async () => {
  const requests = [];
  for (let i = 0; i < 10; i += 1) requests.push({ method: "GET", path: "/__p2_missing_" + i + "__" });
  const events = await probe(requests);
  assert.equal(events.length, 1, "10 个随机静态 404 应只打印 1 条，实际 " + events.length);
  assert.equal(events[0].status, 404);
  assert.equal(events[0].path, "/__p2_missing_0__");
});

await test("http: 普通已知路径仍彼此区分", async () => {
  const events = await probe([
    { method: "GET", path: "/api/cache/clear" },
    { method: "GET", path: "/api/prewarm" },
    { method: "GET", path: "/api/search" },
    { method: "GET", path: "/api/category" },
  ]);
  assert.equal(events.length, 4, "4 个不同已知路由应各自保留日志，实际 " + events.length);
  assert.deepEqual(events.map((entry) => entry.path), [
    "/api/cache/clear",
    "/api/prewarm",
    "/api/search",
    "/api/category",
  ]);
});

await test("http: 参数化已知路由用稳定模板（同路由不同 id 聚合，不同路由区分）", async () => {
  const json = { "content-type": "application/json" };
  const events = await probe([
    { method: "POST", path: "/api/sources/src-alpha/log", headers: json },
    { method: "POST", path: "/api/sources/src-beta/log", headers: json },
    { method: "POST", path: "/api/sources/src-alpha/health", headers: json },
  ]);
  assert.equal(events.length, 2, "同路由不同 id 聚合、不同路由区分后应为 2 条，实际 " + events.length);
  assert.deepEqual(events.map((entry) => entry.path), [
    "/api/sources/src-alpha/log",
    "/api/sources/src-alpha/health",
  ]);
});

await test("http: /api/tc 集号/档位/分片差异聚合为一个 key", async () => {
  const json = { "content-type": "application/json" };
  const events = await probe([
    { method: "POST", path: "/api/tc/111/hd/seg-1.ts", headers: json },
    { method: "POST", path: "/api/tc/222/720p/seg-2.ts", headers: json },
  ]);
  assert.equal(events.length, 1, "tc 分片路径应聚合为 1 条，实际 " + events.length);
  assert.equal(events[0].status, 405);
});

console.log("P2-05 result: " + passed + " passed, " + failed + " failed");
if (failed > 0) {
  for (const item of failures) console.log("  - " + item.name + ": " + String((item.error && item.error.message) || item.error));
  process.exitCode = 1;
}
