// p5-cdn.mjs — 持久目录缓存 + 公共 CDN 缓存策略离线回归（不联网，仅内置模块）。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createCatalogDiskCache, pruneCatalogCachePartitions } from "../catalog-cache.mjs";
import { createCatalog } from "../catalog.mjs";
import { createServer } from "../http.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p5-cdn-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rawRequest(base, pathname, options = {}) {
  const u = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method: options.method || "GET", headers: Object.assign({}, options.headers || {}), agent: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(8000, () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function makeFixture() {
  const bigDesc = "这是一段用于持久缓存与 CDN 策略验证的剧情简介，长度足够触发压缩阈值。".repeat(24);
  const items = (prefix) => Array.from({ length: 8 }, (_, i) => ({
    vod_id: prefix + "-" + i, vod_name: "缓存测试 " + prefix + " " + i,
    vod_pic: "https://example.invalid/cover/" + i + ".jpg", vod_remarks: "全80集",
    vod_content: bigDesc + " #" + i, tags: ["逆袭", "都市"], vod_year: "2026", vod_area: "大陆", score: 9.0,
  }));
  const calls = { home: 0, category: 0, search: 0 };
  const entries = new Map([["perf", { id: "perf", type: "js", contentHash: "fixture-hash-1" }]]);
  const runtime = {
    async call(method, args) {
      if (method === "home") { calls.home += 1; await sleep(2); return { class: [{ type_id: "1", type_name: "短剧" }], list: items("home") }; }
      if (method === "category") { calls.category += 1; await sleep(2); return { list: items("cat"), page: Number(args[1]) || 1, pageCount: 2, hasMore: true }; }
      if (method === "search") { calls.search += 1; await sleep(2); return { list: items("s"), page: Number(args[2]) || 1, pageCount: 1, hasMore: false }; }
      return [];
    },
  };
  const sources = {
    activeId: "perf",
    get(id) { return id ? entries.get(id) : entries.get("perf"); },
    runtime(id) { if (id !== "perf") throw new Error("unknown source: " + id); return runtime; },
    list() { return { activeId: "perf", sources: [{ id: "perf", name: "测试源", type: "js" }] }; },
  };
  const provider = {
    metrics() { return { marker: "stub" }; },
    cacheStats() { return { caches: {} }; },
    clearCache() { return {}; },
  };
  return { calls, entries, sources, provider };
}

function makeCatalog(cacheDir, version = "v1") {
  const fixture = makeFixture();
  const catalog = createCatalog({
    provider: fixture.provider, sources: fixture.sources, cacheDir, version,
    cacheOptions: { maxEntries: 16, maxBytes: 2 * 1024 * 1024, maxEntryBytes: 256 * 1024 },
  });
  return { fixture, catalog };
}

async function startServer(catalog, fixture, token) {
  const server = createServer({
    provider: fixture.provider, sources: fixture.sources, catalog,
    webDir: path.join(APP_ROOT, "web"), token, version: "cdn-test",
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { server, base: "http://127.0.0.1:" + server.address().port };
}

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true }); console.log("[PASS] " + name + " (" + (Date.now() - started) + "ms)"); }
  catch (error) { results.push({ name, ok: false, error }); console.log("[FAIL] " + name + " — " + (error && error.stack || error)); }
}

// ---------- P5-CD-1 磁盘缓存：原子写、校验、损坏剔除、跨实例读取 ----------
await test("P5-CD-1 磁盘缓存持久化/校验/损坏剔除", async () => {
  const dir = path.join(TEMP, "disk-basic");
  const now = Date.now();
  const c1 = createCatalogDiskCache({ dir, maxEntries: 8, maxBytes: 1024 * 1024, maxEntryBytes: 64 * 1024 });
  const payload = { source: "perf", items: [1, 2, 3], desc: "x".repeat(200) };
  assert.equal(await c1.put("home", "perf:1", payload, { fetchedAt: now - 500 }), true);
  await c1.flush();
  assert.equal(c1.stats().entries, 1);
  assert.ok(c1.stats().bytes > 0);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1, "只应有一个最终文件");
  assert.ok(files[0].endsWith(".json") && !files[0].startsWith(".tmp-"));
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith(".tmp-")).length, 0, "不得遗留临时文件");
  const got = await c1.get("home", "perf:1");
  assert.deepEqual(got.payload, payload);
  assert.equal(got.fetchedAt, now - 500);
  const c2 = createCatalogDiskCache({ dir });
  await c2.flush(); // 启动扫描是异步的，先等 ready 再检查索引统计
  assert.equal(c2.stats().entries, 1, "新实例应扫描恢复索引");
  const got2 = await c2.get("home", "perf:1");
  assert.deepEqual(got2.payload, payload, "跨实例应读到同一载荷");
  assert.equal(c2.stats().hits, 1);
  // 篡改载荷（同长度）→ 校验失败：get 返回 null 且剔除索引/文件
  const file = path.join(dir, files[0]);
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(raw.includes("xxxx"));
  fs.writeFileSync(file, raw.replace("xxxx", "yyyy"), "utf8");
  assert.equal(await c2.get("home", "perf:1"), null, "校验失败应视为 miss");
  assert.ok(c2.stats().corruptions >= 1);
  assert.equal(c2.stats().entries, 0, "损坏条目应从索引剔除");
  assert.equal(fs.existsSync(file), false, "损坏文件应被删除");
  // 启动扫描时发现损坏文件也应剔除
  const dir2 = path.join(TEMP, "disk-corrupt");
  const c3 = createCatalogDiskCache({ dir: dir2 });
  await c3.put("category", "perf:1", { items: ["ok"] }, { fetchedAt: now });
  await c3.flush();
  const badFile = path.join(dir2, fs.readdirSync(dir2)[0]);
  fs.writeFileSync(badFile, "{not json", "utf8");
  const c4 = createCatalogDiskCache({ dir: dir2 });
  await c4.flush();
  assert.equal(c4.stats().entries, 0);
  assert.ok(c4.stats().corruptions >= 1);
});

// ---------- P5-CD-2 容量上限/淘汰/超限跳过/并发写/清空 ----------
await test("P5-CD-2 磁盘缓存容量上限、LRU淘汰、超限跳过与清空", async () => {
  const dir = path.join(TEMP, "disk-bounds");
  const now = Date.now();
  const c = createCatalogDiskCache({ dir, maxEntries: 2, maxBytes: 4096, maxEntryBytes: 800 });
  assert.equal(await c.put("category", "a", { value: "a".repeat(40) }, { fetchedAt: now }), true);
  await sleep(5);
  assert.equal(await c.put("category", "b", { value: "b".repeat(40) }, { fetchedAt: now }), true);
  await sleep(5);
  assert.equal(await c.put("category", "c", { value: "c".repeat(40) }, { fetchedAt: now }), true);
  assert.equal(c.stats().entries, 2, "条目数不得超过上限");
  assert.ok(c.stats().evictions >= 1);
  assert.equal(await c.get("category", "a"), null, "最旧条目应被淘汰");
  assert.ok(await c.get("category", "c"), "最新条目应保留");
  // 超过单条上限：跳过且不写盘
  assert.equal(await c.put("home", "huge", { value: "z".repeat(5000) }, { fetchedAt: now }), false);
  assert.ok(c.stats().skipped >= 1);
  assert.equal(await c.get("home", "huge"), null);
  // 并发写同一/多个 key：单写者队列，最终条目数不超限、无临时文件残留
  await Promise.all(Array.from({ length: 12 }, (_, i) => c.put("category", "k" + (i % 5), { value: "v" + i }, { fetchedAt: now + i })));
  await c.flush();
  assert.ok(c.stats().entries <= 2, "并发写后仍受上限约束");
  assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith(".tmp-")).length, 0, "不得遗留临时文件");
  const beforeClear = c.stats().entries;
  const cleared = c.clearSync();
  assert.equal(cleared.removed, beforeClear);
  assert.equal(c.stats().entries, 0);
  assert.equal(c.stats().bytes, 0);
  assert.equal(fs.existsSync(dir), true, "清空后目录保留为空");
  assert.deepEqual(fs.readdirSync(dir), []);
  // 清空前已排队的写入不得在清空后复活缓存（epoch 失效）
  const pendingBeforeClear = c.put("category", "late", { value: "late" }, { fetchedAt: now });
  c.clearSync();
  await pendingBeforeClear;
  await c.flush();
  assert.equal(c.stats().entries, 0, "clear 前已排队的写入不得在 clear 后复活缓存");
  // 清空后新发起的写入属于新 epoch，应正常生效
  assert.equal(await c.put("category", "fresh", { value: "fresh" }, { fetchedAt: now }), true);
  await c.flush();
  assert.equal(c.stats().entries, 1);
  assert.deepEqual((await c.get("category", "fresh")).payload, { value: "fresh" });
});

// ---------- P5-CD-3 catalog 跨实例复用、规范键、清空与过期 ----------
await test("P5-CD-3 catalog 跨实例命中磁盘、规范扩展参数键、clearCache 清盘与过期重取", async () => {
  const dir = path.join(TEMP, "catalog-disk");
  const a = makeCatalog(dir);
  const home1 = await a.catalog.home("perf", 1);
  const cat1 = await a.catalog.category("perf", "1", 1, { a: 1, b: { y: 2, x: 1 } });
  assert.equal(a.fixture.calls.home, 1);
  assert.equal(a.fixture.calls.category, 1);
  assert.ok(home1.items.length > 0 && cat1.items.length > 0);
  await a.catalog.flushCache();
  const diskStats = a.catalog.cacheStats().disk;
  assert.equal(diskStats.entries, 2, "home 与 category 各落盘一条");
  // 新实例（模拟重启/只读副本）：不调用上游，直接从磁盘回填
  const b = makeCatalog(dir);
  const home2 = await b.catalog.home("perf", 1);
  const cat2 = await b.catalog.category("perf", "1", 1, { b: { x: 1, y: 2 }, a: 1 });
  assert.equal(b.fixture.calls.home, 0, "home 应由磁盘命中而非上游");
  assert.equal(b.fixture.calls.category, 0, "category 应由磁盘命中（扩展参数键规范化）");
  assert.ok(home2.items.length > 0 && cat2.items.length > 0);
  assert.ok(b.catalog.cacheStats().disk.hits >= 2);
  // 清空：内存与磁盘都清零，返回统计
  const cleared = b.catalog.clearCache();
  assert.ok(cleared.disk.removed >= 2);
  const statsAfter = b.catalog.cacheStats();
  assert.equal(statsAfter.home.size, 0);
  assert.equal(statsAfter.category.size, 0);
  assert.equal(statsAfter.search.size, 0);
  assert.equal(statsAfter.disk.entries, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  await b.catalog.home("perf", 1);
  assert.equal(b.fixture.calls.home, 1, "清空后必须重新请求上游");
  await b.catalog.category("perf", "1", 1, { a: 1, b: { x: 1, y: 2 } });
  assert.equal(b.fixture.calls.category, 1);
  await b.catalog.flushCache();
  // 磁盘过期：新实例在 TTL 之后应重取 category
  const realNow = Date.now;
  try {
    const future = realNow() + 180001;
    Date.now = () => future;
    const c = makeCatalog(dir);
    await c.catalog.category("perf", "1", 1, { a: 1, b: { x: 1, y: 2 } });
    assert.equal(c.fixture.calls.category, 1, "磁盘条目超过 TTL 后必须重取上游");
  } finally { Date.now = realNow; }
});

// ---------- P5-CD-4 公共缓存策略：仅匿名可共享，私有/搜索/错误/口令部署绝不共享 ----------
await test("P5-CD-4 CDN 公共缓存白名单、ETag/304、压缩与鉴权隔离", async () => {
  const dir = path.join(TEMP, "http-cache");
  const { fixture, catalog } = makeCatalog(dir);
  catalog.detail = async (source, id) => ({ id, source, title: "详情", description: "详情简介".repeat(80) });
  catalog.recommend = async () => ({ items: Array.from({ length: 6 }, (_, i) => ({ id: i, title: "推荐 " + i })) });
  const anon = await startServer(catalog, fixture, "");
  const priv = await startServer(catalog, fixture, "secret-token");
  const realNow = Date.now;
  const fixed = 1900000000000;
  Date.now = () => fixed;
  try {
    // 匿名公共接口：允许共享缓存，并保留压缩/ETag
    const home = await rawRequest(anon.base, "/api/home", { headers: { "accept-encoding": "gzip" } });
    assert.equal(home.status, 200);
    assert.match(home.headers["cache-control"], /^public, max-age=15, s-maxage=60, stale-while-revalidate=120$/);
    assert.equal(home.headers["content-encoding"], "gzip");
    assert.match(home.headers.vary || "", /Accept-Encoding/i);
    assert.ok(home.headers.etag, "公共响应应有 ETag");
    const decoded = JSON.parse(zlib.gunzipSync(home.body).toString("utf8"));
    assert.ok(Array.isArray(decoded.items) && decoded.items.length > 0);
    // identity 同载荷（age 冻结同秒，ETag 应一致）
    const homePlain = await rawRequest(anon.base, "/api/home", { headers: { "accept-encoding": "identity" } });
    assert.equal(homePlain.status, 200);
    assert.equal(homePlain.headers["content-encoding"], undefined);
    assert.equal(homePlain.headers.etag, home.headers.etag, "同载荷不同编码应共享弱 ETag");
    assert.deepEqual(JSON.parse(homePlain.body.toString("utf8")), decoded);
    // 条件请求 304：保留公共缓存头与 ETag，不带正文
    const notModified = await rawRequest(anon.base, "/api/home", { headers: { "accept-encoding": "gzip", "if-none-match": home.headers.etag } });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.body.length, 0);
    assert.equal(notModified.headers.etag, home.headers.etag);
    assert.match(notModified.headers["cache-control"], /^public, max-age=15/);
    assert.match(notModified.headers.vary || "", /Accept-Encoding/i);
    // HEAD 同样公共可缓存
    const head = await rawRequest(anon.base, "/api/home", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.match(head.headers["cache-control"], /^public, max-age=15/);
    assert.ok(head.headers.etag);
    // category / recommend / detail 各自 TTL
    const cat = await rawRequest(anon.base, "/api/category?source=perf&tid=1&page=1", { headers: { "accept-encoding": "gzip" } });
    assert.equal(cat.status, 200);
    assert.match(cat.headers["cache-control"], /^public, max-age=30, s-maxage=120, stale-while-revalidate=180$/);
    assert.equal(cat.headers["content-encoding"], "gzip");
    const rec = await rawRequest(anon.base, "/api/recommend");
    assert.equal(rec.status, 200);
    assert.match(rec.headers["cache-control"], /^public, max-age=60, s-maxage=120, stale-while-revalidate=300$/);
    const det = await rawRequest(anon.base, "/api/detail?source=perf&id=1");
    assert.equal(det.status, 200);
    assert.match(det.headers["cache-control"], /^public, max-age=30, s-maxage=120, stale-while-revalidate=300$/);
    // 搜索（含关键词）永不由 CDN 共享
    const search = await rawRequest(anon.base, "/api/search?q=secret-keyword");
    assert.equal(search.status, 200);
    assert.equal(search.headers["cache-control"], "no-store");
    // 非白名单接口/错误响应绝不公共缓存
    for (const p of ["/api/sources", "/api/metrics", "/api/detail", "/api/category?source=missing&tid=1&page=1"]) {
      const r = await rawRequest(anon.base, p);
      assert.equal(r.headers["cache-control"], "no-store", p + " 不得公共缓存");
    }
    // 匿名部署下，带任何凭据/会话/口令查询的请求均不共享缓存
    for (const [label, headers] of [["cookie", { cookie: "hg_session=abc" }], ["authorization", { authorization: "Bearer anything" }], ["x-auth-token", { "x-auth-token": "anything" }]]) {
      const r = await rawRequest(anon.base, "/api/home", { headers });
      assert.equal(r.status, 200, label + " 请求仍应正常响应");
      assert.equal(r.headers["cache-control"], "no-store", label + " 请求不得公共缓存");
    }
    for (const p of ["/api/home?at=anything", "/api/home?token=anything"]) {
      const r = await rawRequest(anon.base, p);
      assert.equal(r.status, 200);
      assert.equal(r.headers["cache-control"], "no-store", p + " 不得公共缓存");
    }
    // 口令部署：全部目录接口与错误都保持 no-store，即使携带正确口令
    for (const p of ["/api/home", "/api/category?source=perf&tid=1&page=1", "/api/recommend", "/api/detail?source=perf&id=1"]) {
      const r = await rawRequest(priv.base, p);
      assert.equal(r.status, 401, p + " 未认证应为 401");
      assert.equal(r.headers["cache-control"], "no-store");
      const authed = await rawRequest(priv.base, p, { headers: { authorization: "Bearer secret-token" } });
      assert.equal(authed.status, 200, p + " 正确口令应 200");
      assert.equal(authed.headers["cache-control"], "no-store", p + " 口令部署绝不公共缓存");
      assert.ok(!/public/.test(authed.headers["cache-control"] || ""));
    }
    const q = await rawRequest(priv.base, "/api/home?at=secret-token");
    assert.equal(q.status, 200);
    assert.equal(q.headers["cache-control"], "no-store");
    const wrong = await rawRequest(priv.base, "/api/home", { headers: { authorization: "Bearer wrong" } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers["cache-control"], "no-store");
  } finally {
    Date.now = realNow;
    await new Promise((resolve) => { anon.server.closeAllConnections && anon.server.closeAllConnections(); anon.server.close(resolve); });
    await new Promise((resolve) => { priv.server.closeAllConnections && priv.server.closeAllConnections(); priv.server.close(resolve); });
  }
});

// ---------- P5-CD-5 启动扫描立即按当前预算收敛 + 过期分片清理 ----------
await test("P5-CD-5 启动扫描按缩小后的预算立即淘汰，并清理不再使用的缓存分片", async () => {
  const dir = path.join(TEMP, "disk-shrink-entries");
  const now = Date.now();
  const writer = createCatalogDiskCache({ dir, maxEntries: 10, maxBytes: 1024 * 1024, maxEntryBytes: 64 * 1024 });
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await writer.put("category", "k" + i, { value: "v" + i + "x".repeat(80) }, { fetchedAt: now + i }), true);
  }
  await writer.flush();
  assert.equal(writer.stats().entries, 6);
  // 条目预算从 10 降到 2：只读不写的新实例启动后必须立刻收敛，并按最久未访问优先淘汰。
  const reader = createCatalogDiskCache({ dir, maxEntries: 2, maxBytes: 1024 * 1024, maxEntryBytes: 64 * 1024 });
  await reader.flush();
  assert.equal(reader.stats().entries, 2, "启动扫描后条目数不得超过新上限");
  assert.ok(reader.stats().evictions >= 4, "多出的旧条目应在启动时被淘汰");
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith(".json")).length, 2, "磁盘上应同步删除被淘汰文件");
  assert.ok(await reader.get("category", "k5"), "最新条目应保留");
  assert.ok(await reader.get("category", "k4"), "次新条目应保留");
  assert.equal(await reader.get("category", "k0"), null, "最旧条目应被淘汰");
  // 字节预算减半：同样只靠启动扫描收敛，stats.bytes 与磁盘实际占用一致。
  const dirBytes = path.join(TEMP, "disk-shrink-bytes");
  const w2 = createCatalogDiskCache({ dir: dirBytes, maxEntries: 10, maxBytes: 1024 * 1024, maxEntryBytes: 64 * 1024 });
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await w2.put("home", "b" + i, { value: "y".repeat(200) }, { fetchedAt: now + i }), true);
  }
  await w2.flush();
  const total = w2.stats().bytes;
  const half = Math.floor(total / 2);
  const r2 = createCatalogDiskCache({ dir: dirBytes, maxEntries: 10, maxBytes: half, maxEntryBytes: 64 * 1024 });
  await r2.flush();
  assert.ok(r2.stats().bytes <= half, "启动后字节数不得超过缩小后的上限");
  assert.ok(r2.stats().entries >= 1 && r2.stats().entries < 6, "应保留部分较新条目并淘汰其余");
  const diskBytes = fs.readdirSync(dirBytes).filter((n) => n.endsWith(".json")).reduce((sum, n) => sum + fs.statSync(path.join(dirBytes, n)).size, 0);
  assert.equal(diskBytes, r2.stats().bytes, "磁盘实际占用应与统计一致");
  // 分片清理：集群模式只保留当前拓扑的 backend/read-0..N；单进程模式保留根级缓存、清掉全部分片。
  const root = path.join(TEMP, "cache-root-layout");
  for (const d of ["backend", "read-0", "read-1", "read-2", "other"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  const hexName = "a".repeat(64) + ".json";
  fs.writeFileSync(path.join(root, hexName), "{}");
  fs.writeFileSync(path.join(root, ".tmp-123-abc"), "x");
  fs.writeFileSync(path.join(root, "keep.txt"), "user");
  const prunedCluster = pruneCatalogCachePartitions(root, ["backend", "read-0"]);
  assert.deepEqual(prunedCluster, { dirs: 2, files: 2 });
  assert.deepEqual(fs.readdirSync(root).sort(), ["backend", "keep.txt", "other", "read-0"]);
  // 切回单进程：backend/read-0 也应被清掉，非缓存目录和根级用户文件保留。
  fs.writeFileSync(path.join(root, hexName), "{}");
  const prunedSingle = pruneCatalogCachePartitions(root, null);
  assert.deepEqual(prunedSingle, { dirs: 2, files: 0 });
  assert.deepEqual(fs.readdirSync(root).sort(), [hexName, "keep.txt", "other"]);
});

const failed = results.filter((r) => !r.ok).length;
console.log("SUMMARY total=" + results.length + " passed=" + (results.length - failed) + " failed=" + failed);
try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
process.exitCode = failed > 0 ? 1 : 0;
