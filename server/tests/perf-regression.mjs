// P0–P4 性能改造的离线回归测试（由 server/selftest.mjs 调用，不联网）。
// 覆盖：路由延迟/CPU/cache 指标；VM 跨 realm Map 清理与容量/TTL；gzip/br/ETag/304；
// category/search 单飞与短缓存；home 预序列化文本（gzip 单个完整 member 与 identity 字节一致）。
import http from "node:http";
import zlib from "node:zlib";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { provider, vendor, sweepVendorCaches } from "../provider.mjs";
import { createCatalog } from "../catalog.mjs";
import { createHttpMetrics } from "../http-metrics.mjs";
import { normalizeMethod } from "../log-throttle.mjs";
import { createServer } from "../http.mjs";
import { getPreparedJson } from "../prepared-json.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDOR_CACHE_KEYS = [
  ["stream", "streamCache"],
  ["videoInfo", "videoInfoCache"],
  ["page", "pageCache"],
  ["appSearch", "appSearchCache"],
  ["webSearch", "webSearchCache"],
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rawRequest(url, options = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: options.method || "GET",
      headers: Object.assign({}, options.headers || {}),
      agent: false,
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

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeP3Fixture() {
  const entries = new Map();
  for (const id of ["pa", "pb"]) entries.set(id, { id, type: "js" });
  const log = [];
  let delay = 25;
  let failKey = null;
  const sources = {
    get(id) {
      if (!id) return entries.get("pa");
      return entries.get(id);
    },
    runtime(id) {
      return {
        async call(method, args) {
          const rec = { id, method };
          if (method === "category") {
            const tid = String(args[0]);
            const pageNo = Number(args[1]) || 1;
            const extend = args[3] || {};
            rec.tid = tid;
            rec.page = pageNo;
            rec.extend = extend;
            log.push(rec);
            if (failKey === "category:" + id + ":" + tid) {
              failKey = null;
              throw new Error("category boom");
            }
            if (delay > 0) await sleep(delay);
            const tag = extend.flag === undefined ? "" : String(extend.flag);
            return {
              list: [{
                vod_id: id + "-c-" + tid + "-" + pageNo + "-" + tag,
                vod_name: "Cat " + tid + " " + tag,
                vod_content: "x".repeat(200),
              }],
              page: pageNo,
              pagecount: 2,
              hasMore: true,
            };
          }
          if (method === "search") {
            const kw = String(args[0]);
            const pageNo = Number(args[2]) || 1;
            rec.kw = kw;
            rec.page = pageNo;
            log.push(rec);
            if (failKey === "search:" + id + ":" + kw) {
              failKey = null;
              throw new Error("search boom");
            }
            if (delay > 0) await sleep(delay);
            return {
              list: [{
                vod_id: id + "-s-" + kw + "-" + pageNo,
                vod_name: "标题-" + kw,
                vod_content: "x".repeat(200),
              }],
              page: pageNo,
              pagecount: 2,
              hasMore: true,
            };
          }
          log.push(rec);
          return [];
        },
      };
    },
  };
  const catalog = createCatalog({ provider: {}, sources });
  return {
    catalog,
    entries,
    log,
    setDelay(value) { delay = value; },
    failNext(key) { failKey = key; },
  };
}

function makePerfServer(options = {}) {
  const bigDesc = "这是一段用于性能验证的剧情简介，包含足够长的文本以触发压缩阈值。".repeat(32);
  const makeItems = (prefix) => Array.from({ length: 24 }, (_, i) => ({
    vod_id: prefix + "-" + i,
    vod_name: "性能测试剧 " + prefix + " " + i,
    vod_pic: "https://example.invalid/cover/" + prefix + "/" + i + ".jpg",
    vod_remarks: "全80集",
    vod_content: bigDesc + " #" + i,
    tags: ["逆袭", "都市", "短剧"],
    vod_year: "2026",
    vod_area: "大陆",
    score: 9.1,
  }));
  const calls = { home: 0, category: 0, search: 0 };
  let clearCalls = 0;
  const entries = new Map([["perf", { id: "perf", type: "js" }]]);
  const runtime = {
    async call(method, args) {
      if (method === "home") {
        calls.home += 1;
        await sleep(5);
        const list = makeItems("home");
        if (options.hugeHome) for (const item of list) Object.assign(item, { vod_content: bigDesc.repeat(300) });
        return { class: [{ type_id: "1", type_name: "短剧" }], list };
      }
      if (method === "category") {
        calls.category += 1;
        await sleep(5);
        return { list: makeItems("cat"), page: Number(args[1]) || 1, pageCount: 3, hasMore: true };
      }
      if (method === "search") {
        calls.search += 1;
        await sleep(5);
        const kw = String(args[0]);
        return {
          list: [{ vod_id: "s-" + kw, vod_name: "标题-" + kw, vod_content: kw === "huge" ? bigDesc.repeat(800) : bigDesc }],
          page: Number(args[2]) || 1,
          pageCount: 1,
          hasMore: false,
        };
      }
      return [];
    },
  };
  const sources = {
    activeId: "perf",
    get(id) { return id ? entries.get(id) : entries.get("perf"); },
    runtime(id) {
      if (id !== "perf") throw new Error("unknown source: " + id);
      return runtime;
    },
    list() { return { activeId: "perf", sources: [{ id: "perf", name: "测试源", type: "js" }] }; },
  };
  const providerStub = {
    metrics() { return { marker: "stub-provider" }; },
    cacheStats() { return { caches: { stub: { size: 0, max: 1 } } }; },
    clearCache() { clearCalls += 1; return { page: 3 }; },
  };
  const catalog = createCatalog({ provider: providerStub, sources });
  const server = createServer({
    provider: providerStub,
    sources,
    catalog,
    webDir: path.join(HERE, "..", "..", "web"),
    token: "research-token",
    version: "perf-test",
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const base = "http://127.0.0.1:" + server.address().port;
      resolve({
        server,
        catalog,
        entries,
        calls,
        getClearCalls: () => clearCalls,
        base,
        close: () => new Promise((done) => {
          if (typeof server.closeAllConnections === "function") server.closeAllConnections();
          server.close(() => done());
        }),
      });
    });
  });
}

export async function runPerfRegression({ ok, eq }) {
  // ---------- P0：固定容量环形样本 + 路由统计 ----------
  {
    const metrics = createHttpMetrics({ maxSamples: 100 });
    for (let i = 1; i <= 100; i += 1) metrics.record("GET /api/demo", i, i % 10 === 0 ? 503 : 200);
    const snap = metrics.snapshot();
    const route = snap.routes["GET /api/demo"];
    eq(route.count, 100, "P0 metrics：count 统计全部请求");
    eq(route.errors, 10, "P0 metrics：4xx/5xx 计入 errors");
    eq(route.p50Ms, 50, "P0 metrics：p50 由样本现算");
    eq(route.p95Ms, 95, "P0 metrics：p95 由样本现算");
    eq(route.p99Ms, 99, "P0 metrics：p99 由样本现算");
    eq(route.maxMs, 100, "P0 metrics：maxMs 正确");
    eq(route.samples, 100, "P0 metrics：样本数封顶 maxSamples");
    for (let i = 101; i <= 160; i += 1) metrics.record("GET /api/demo", i, 200);
    const ring = metrics.snapshot().routes["GET /api/demo"];
    eq(ring.count, 160, "P0 metrics：环形覆盖后 count 仍累计");
    eq(ring.samples, 100, "P0 metrics：环形缓冲不无限增长");
    eq(ring.maxMs, 160, "P0 metrics：maxMs 保留窗口内最大值");
    // 任意自定义 HTTP method 只能落到 OTHER，不能每个 method 造一个无限路由槽。
    eq(normalizeMethod("get"), "GET", "P0 metrics：标准 method 归一为大写");
    eq(normalizeMethod("PROPFIND"), "OTHER", "P0 metrics：非标准 method 归一为 OTHER");
    metrics.record(normalizeMethod("FOO1") + " /api/demo", 5, 200);
    metrics.record(normalizeMethod("FOO2") + " /api/demo", 6, 200);
    const methods = metrics.snapshot().routes;
    eq(methods["OTHER /api/demo"].count, 2, "P0 metrics：不同自定义 method 合并到 OTHER 槽");
    eq(Object.keys(methods).length, 2, "P0 metrics：自定义 method 不新增路由槽");
  }

  // ---------- P1：VM 跨 realm Map、容量上限、真实清理与 TTL sweep ----------
  {
    for (const [name, key] of VENDOR_CACHE_KEYS) {
      const cache = vendor[key];
      ok(cache && Object.prototype.toString.call(cache) === "[object Map]", "P1 vendor." + key + " 是 Map");
      eq(cache instanceof Map, false, "P1 vendor." + key + " 在宿主 realm instanceof Map 为 false（复现根因）");
    }
    provider.clearCache();
    for (const [name, key] of VENDOR_CACHE_KEYS) {
      const cache = vendor[key];
      for (let i = 0; i < 3; i += 1) cache.set("p1-" + name + "-" + i, { time: Date.now(), value: i });
      ok(cache.get("p1-" + name + "-0") !== undefined, "P1 " + name + " get 命中可读");
      eq(cache.get("p1-" + name + "-missing"), undefined, "P1 " + name + " get 缺失返回 undefined");
    }
    const statsBeforeClear = provider.cacheStats();
    for (const [name] of VENDOR_CACHE_KEYS) {
      const stat = statsBeforeClear.caches[name];
      eq(stat.size, 3, "P1 cacheStats：" + name + " 真实 size");
      eq(stat.max, 100, "P1 cacheStats：" + name + " 上限 100");
      eq(stat.ttlMs, { stream: 300000, videoInfo: 300000, page: 180000, appSearch: 300000, webSearch: 120000 }[name], "P1 cacheStats：" + name + " 透出真实 TTL");
      ok(stat.hits >= 1, "P1 cacheStats：" + name + " 命中计数");
      ok(stat.misses >= 1, "P1 cacheStats：" + name + " 未命中计数");
    }
    const cleared = provider.clearCache();
    for (const [name, key] of VENDOR_CACHE_KEYS) {
      eq(cleared[name], 3, "P1 clearCache：返回 " + name + " 实际清掉的条数");
      eq(vendor[key].size, 0, "P1 clearCache：真的清空 " + name);
    }
    const capCache = vendor.pageCache;
    for (let i = 0; i < 105; i += 1) capCache.set("cap-" + i, { time: Date.now(), value: i });
    eq(capCache.size, 100, "P1 容量上限：单 Map 超过 100 自动淘汰");
    eq(capCache.has("cap-0"), false, "P1 容量上限：最老条目被淘汰");
    eq(capCache.has("cap-104"), true, "P1 容量上限：最新条目保留");
    ok(provider.cacheStats().caches.page.evictions >= 5, "P1 容量上限：淘汰计数可见");

    provider.clearCache();
    const now = Date.now();
    for (const [name, key] of VENDOR_CACHE_KEYS) {
      vendor[key].set("old-" + name, { time: now - 300001, value: "old" });
      vendor[key].set("new-" + name, { time: now, value: "new" });
    }
    const removed = sweepVendorCaches(now);
    for (const [name, key] of VENDOR_CACHE_KEYS) {
      eq(vendor[key].has("old-" + name), false, "P1 sweep：" + name + " 过期条目被真实删除");
      eq(vendor[key].has("new-" + name), true, "P1 sweep：" + name + " 未过期条目保留");
      ok(removed[name] >= 1, "P1 sweep：返回 " + name + " 删除数");
    }
    // 每个缓存各自的 TTL 边界：刚过期 1ms 必须删，差 1ms 到期必须留。
    provider.clearCache();
    const edgeNow = Date.now();
    const ttlCases = [
      ["stream", "streamCache", 300000],
      ["videoInfo", "videoInfoCache", 300000],
      ["page", "pageCache", 180000],
      ["appSearch", "appSearchCache", 300000],
      ["webSearch", "webSearchCache", 120000],
    ];
    for (const [name, key, ttl] of ttlCases) {
      vendor[key].set("ttl-keep-" + name, { time: edgeNow - ttl + 1, value: 1 });
      vendor[key].set("ttl-drop-" + name, { time: edgeNow - ttl - 1, value: 1 });
    }
    sweepVendorCaches(edgeNow);
    for (const [name, key, ttl] of ttlCases) {
      eq(vendor[key].has("ttl-keep-" + name), true, "P1 TTL 边界：" + name + " 未超过 " + ttl + "ms 保留");
      eq(vendor[key].has("ttl-drop-" + name), false, "P1 TTL 边界：" + name + " 超过 " + ttl + "ms 即删除");
    }
    provider.clearCache();
  }

  // ---------- P3：category/search 单飞、TTL、跨 key 隔离、错误不缓存、容量 ----------
  {
    const fx = makeP3Fixture();
    const countCat = (id, tid) => fx.log.filter((e) => e.method === "category" && e.id === id && e.tid === tid).length;
    const countSearch = (id, kw) => fx.log.filter((e) => e.method === "search" && e.id === id && e.kw === kw).length;

    const c0 = Object.assign({}, fx.catalog.cacheStats().category);
    for (const k of [1, 10, 50]) {
      const tid = "cat-k" + k;
      const before = countCat("pa", tid);
      const results = await Promise.all(Array.from({ length: k }, () => fx.catalog.category("pa", tid, 1, { flag: tid })));
      eq(countCat("pa", tid) - before, 1, "P3 category：K=" + k + " 并发上游只打 1 次");
      ok(results.every((r) => r.items.length === 1 && r.items[0].id === "pa-c-" + tid + "-1-" + tid), "P3 category：K=" + k + " 所有调用拿到正确分类结果");
      await fx.catalog.category("pa", tid, 1, { flag: tid });
      eq(countCat("pa", tid) - before, 1, "P3 category：K=" + k + " 完成后重复调用命中短缓存");
    }
    const c1 = fx.catalog.cacheStats().category;
    eq(c1.misses - c0.misses, 61, "P3 category：K=1/10/50 共 61 个请求全部计 miss（含合并等待者）");
    eq(c1.hits - c0.hits, 3, "P3 category：三次重复调用计 3 次 hit");
    eq(c1.coalesced - c0.coalesced, 58, "P3 category：K=1/10/50 合并了 0+9+49 个等待者");

    const s0 = Object.assign({}, fx.catalog.cacheStats().search);
    for (const k of [1, 10, 50]) {
      const kw = "search-k" + k;
      const before = countSearch("pa", kw);
      const results = await Promise.all(Array.from({ length: k }, () => fx.catalog.search("pa", kw, 1)));
      eq(countSearch("pa", kw) - before, 1, "P3 search：K=" + k + " 并发上游只打 1 次");
      ok(results.every((r) => r.items.length === 1 && r.items[0].id === "pa-s-" + kw + "-1"), "P3 search：K=" + k + " 所有调用拿到正确搜索结果");
      await fx.catalog.search("pa", kw, 1);
      eq(countSearch("pa", kw) - before, 1, "P3 search：K=" + k + " 完成后重复调用命中短缓存");
    }
    const s1 = fx.catalog.cacheStats().search;
    eq(s1.misses - s0.misses, 61, "P3 search：K=1/10/50 共 61 个请求全部计 miss（含合并等待者）");
    eq(s1.hits - s0.hits, 3, "P3 search：三次重复调用计 3 次 hit");
    eq(s1.coalesced - s0.coalesced, 58, "P3 search：K=1/10/50 合并了 0+9+49 个等待者");

    // 不同 extend / 源 / 关键词互相隔离，不串味。
    const ca = await fx.catalog.category("pa", "iso", 1, { flag: "A" });
    const cb = await fx.catalog.category("pa", "iso", 1, { flag: "B" });
    const cc = await fx.catalog.category("pb", "iso", 1, { flag: "A" });
    eq(ca.items[0].id, "pa-c-iso-1-A", "P3 category：extend A 结果正确");
    eq(cb.items[0].id, "pa-c-iso-1-B", "P3 category：不同 extend 不复用 A 的缓存");
    eq(cc.items[0].id, "pb-c-iso-1-A", "P3 category：不同源不复用 pa 的缓存");
    const cColon = await fx.catalog.category("pa", "iso:1", 1, { flag: "A" });
    eq(cColon.items[0].id, "pa-c-iso:1-1-A", "P3 category：含冒号的 tid 不串到 iso 的缓存");
    eq(ca.items[0].id, "pa-c-iso-1-A", "P3 category：已有 iso 缓存不被冒号 tid 覆盖");
    const sa = await fx.catalog.search("pa", "apple", 1);
    const sb = await fx.catalog.search("pa", "banana", 1);
    const sc = await fx.catalog.search("pb", "apple", 1);
    eq(sa.items[0].title, "标题-apple", "P3 search：apple 结果正确");
    eq(sb.items[0].title, "标题-banana", "P3 search：不同关键词不复用 apple 缓存");
    eq(sc.items[0].id, "pb-s-apple-1", "P3 search：不同源不复用 pa 缓存");

    // TTL：180s / 300s 过期后重新打上游，新结果可再次命中。
    const realNow = Date.now;
    const baseNow = realNow();
    let fixedNow = baseNow;
    Date.now = () => fixedNow;
    try {
      const ttlTid = "ttlcat";
      const catBefore = countCat("pa", ttlTid);
      await fx.catalog.category("pa", ttlTid, 1, { flag: "ttl" });
      await fx.catalog.category("pa", ttlTid, 1, { flag: "ttl" });
      eq(countCat("pa", ttlTid) - catBefore, 1, "P3 category：TTL 内命中缓存");
      fixedNow = baseNow + 180001;
      await fx.catalog.category("pa", ttlTid, 1, { flag: "ttl" });
      eq(countCat("pa", ttlTid) - catBefore, 2, "P3 category：180s TTL 过期后重新取数");
      await fx.catalog.category("pa", ttlTid, 1, { flag: "ttl" });
      eq(countCat("pa", ttlTid) - catBefore, 2, "P3 category：重新取数后再次命中");
      const ttlKw = "ttlsearch";
      const sBefore = countSearch("pa", ttlKw);
      await fx.catalog.search("pa", ttlKw, 1);
      fixedNow = baseNow + 180001 + 300001;
      await fx.catalog.search("pa", ttlKw, 1);
      eq(countSearch("pa", ttlKw) - sBefore, 2, "P3 search：300s TTL 过期后重新取数");
      await fx.catalog.search("pa", ttlKw, 1);
      eq(countSearch("pa", ttlKw) - sBefore, 2, "P3 search：重新取数后再次命中");
      fixedNow = baseNow;
    } finally {
      Date.now = realNow;
    }

    // 失败不写缓存，下一次仍会真正打上游；成功后才可复用。
    fx.failNext("category:pa:errcat");
    let catThrew = false;
    try { await fx.catalog.category("pa", "errcat", 1, {}); } catch { catThrew = true; }
    ok(catThrew, "P3 category：上游失败向调用方抛错");
    await fx.catalog.category("pa", "errcat", 1, {});
    eq(countCat("pa", "errcat"), 2, "P3 category：失败不入缓存，下一次重新请求上游");
    await fx.catalog.category("pa", "errcat", 1, {});
    eq(countCat("pa", "errcat"), 2, "P3 category：成功结果之后可命中缓存");
    fx.failNext("search:pa:errsearch");
    let searchThrew = false;
    try { await fx.catalog.search("pa", "errsearch", 1); } catch { searchThrew = true; }
    ok(searchThrew, "P3 search：上游失败向调用方抛错");
    await fx.catalog.search("pa", "errsearch", 1);
    eq(countSearch("pa", "errsearch"), 2, "P3 search：失败不入缓存，下一次重新请求上游");
    await fx.catalog.search("pa", "errsearch", 1);
    eq(countSearch("pa", "errsearch"), 2, "P3 search：成功结果之后可命中缓存");

    // 源更新/同版本覆盖后内容指纹变化：category/search/home 立即走新槽，不读旧源缓存。
    const fpEntry = fx.entries.get("pa");
    fpEntry.contentHash = "source-v1";
    await fx.catalog.category("pa", "fingerprint-tid", 1, {});
    await fx.catalog.category("pa", "fingerprint-tid", 1, {});
    eq(countCat("pa", "fingerprint-tid"), 1, "P3 源指纹：同版本重复请求命中缓存");
    await fx.catalog.search("pa", "fingerprint-kw", 1);
    await fx.catalog.search("pa", "fingerprint-kw", 1);
    eq(countSearch("pa", "fingerprint-kw"), 1, "P3 源指纹：搜索同版本命中缓存");
    fpEntry.contentHash = "source-v2";
    await fx.catalog.category("pa", "fingerprint-tid", 1, {});
    eq(countCat("pa", "fingerprint-tid"), 2, "P3 源指纹：源更新后 category 不复用旧结果");
    await fx.catalog.category("pa", "fingerprint-tid", 1, {});
    eq(countCat("pa", "fingerprint-tid"), 2, "P3 源指纹：新版本结果重新命中缓存");
    await fx.catalog.search("pa", "fingerprint-kw", 1);
    eq(countSearch("pa", "fingerprint-kw"), 2, "P3 源指纹：源更新后 search 不复用旧结果");
    delete fpEntry.contentHash;

    // 容量上限 200，不随请求量无限涨。
    fx.setDelay(0);
    for (let i = 0; i < 205; i += 1) await fx.catalog.category("pa", "fillcat-" + i, 1, {});
    for (let i = 0; i < 205; i += 1) await fx.catalog.search("pa", "fillsearch-" + i, 1);
    const bounded = fx.catalog.cacheStats();
    eq(bounded.category.size, 200, "P3 category：容量封顶 200");
    eq(bounded.search.size, 200, "P3 search：容量封顶 200");
    ok(bounded.category.evictions > 0 && bounded.search.evictions > 0, "P3：淘汰计数递增");
    const cleared = fx.catalog.clearCache();
    eq(cleared.category, 200, "P3 clearCache：返回实际清掉的 category 条数");
    eq(cleared.search, 200, "P3 clearCache：返回实际清掉的 search 条数");
    eq(fx.catalog.cacheStats().category.size, 0, "P3 clearCache：清空 category");
    eq(fx.catalog.cacheStats().search.size, 0, "P3 clearCache：清空 search");
  }

  // ---------- P0/P2/P4：真实 HTTP 响应压缩、ETag、304、指标、home 预序列化 ----------
  {
    const fpServer = await makePerfServer();
    try {
      const entry = fpServer.entries.get("perf");
      entry.contentHash = "home-v1";
      await fpServer.catalog.home("perf", 1);
      await fpServer.catalog.home("perf", 1);
      eq(fpServer.calls.home, 1, "P3 源指纹：home 命中缓存只取一次上游");
      entry.contentHash = "home-v2";
      await fpServer.catalog.home("perf", 1);
      eq(fpServer.calls.home, 2, "P3 源指纹：home 源更新后重新取上游");
      await fpServer.catalog.home("perf", 1);
      eq(fpServer.calls.home, 2, "P3 源指纹：home 新版本结果命中缓存");
    } finally {
      await fpServer.close();
    }
  }
  {
    const largeHome = await makePerfServer({ hugeHome: true });
    try {
      const large = await largeHome.catalog.home("perf", 1);
      ok(Buffer.byteLength(JSON.stringify(large)) > 256 * 1024, "P4 上限：测试首页超过 256KiB 预序列化阈值");
      eq(large.items.length, 24, "P4 上限：大首页业务数据完整");
      eq(getPreparedJson(large), undefined, "P4 上限：超过 256KiB 的首页不生成预序列化副本");
      eq(JSON.parse(JSON.stringify(large)).items.length, 24, "P4 上限：退化路径仍可正常序列化为合法 JSON");
      eq(largeHome.calls.home, 1, "P4 上限：大首页上游仅取一次");
    } finally {
      await largeHome.close();
    }
  }
  const perf = await makePerfServer();
  const AUTH = { authorization: "Bearer research-token" };
  const realNow = Date.now;
  const fixed = realNow();
  try {
    Date.now = () => fixed;
    const identity = await rawRequest(perf.base + "/api/home?source=perf", { headers: AUTH });
    const identityText = identity.body.toString("utf8");
    eq(identity.status, 200, "P2 home：identity 返回 200");
    eq(identity.headers["content-encoding"], undefined, "P2 home：未接受压缩时不带 content-encoding");
    eq(identity.headers["cache-control"], "no-store", "P2 home：保留 no-store");
    ok(String(identity.headers.vary || "").toLowerCase().includes("accept-encoding"), "P2 home：声明 Vary: Accept-Encoding");
    ok(String(identity.headers.etag || "").startsWith('W/"'), "P2 home：大响应带弱 ETag");
    eq(Number(identity.headers["content-length"]), identity.body.length, "P4 home：identity Content-Length 正确");
    const parsedHome = JSON.parse(identityText);
    eq(parsedHome.source, "perf", "P4 home：identity 可解析且 source 正确");
    eq(parsedHome.items.length, 24, "P4 home：24 条数据完整");
    eq(parsedHome.stale, false, "P4 home：stale 字段正确");
    eq(parsedHome.age, 0, "P4 home：冻结时间下 age=0");
    ok(identity.body.length > 20000, "P4 home：测试负载 >20KB");
    const identitySha = sha256(identity.body);

    const gz = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip" }) });
    eq(gz.status, 200, "P2 gzip：状态 200");
    eq(gz.headers["content-encoding"], "gzip", "P2 gzip：协商为 gzip");
    eq(gz.headers["cache-control"], "no-store", "P2 gzip：保留 no-store");
    ok(String(gz.headers.vary || "").toLowerCase().includes("accept-encoding"), "P2 gzip：带 Vary");
    eq(gz.headers.etag, identity.headers.etag, "P2 gzip：与 identity 同一个 ETag");
    eq(Number(gz.headers["content-length"]), gz.body.length, "P2 gzip：Content-Length 是压缩后字节数");
    ok(gz.body.length < identity.body.length / 2, "P2 gzip：压缩后体积显著小于原文");
    const gzPlain = zlib.gunzipSync(gz.body);
    eq(gzPlain.toString("utf8"), identityText, "P2 gzip：解压后文本与 identity 完全一致");
    eq(sha256(gzPlain), identitySha, "P2 gzip：解压后 sha256 与原文一致");
    // issue #43：Chromium fetch 只解压第一个 gzip member；整块 gzipSync 的字节必须与完整明文单成员一致。
    eq(Buffer.compare(gz.body, zlib.gzipSync(gzPlain)), 0, "issue #43：home gzip 是单个完整 member，不是前缀+后缀多成员拼接");

    const br = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br" }) });
    eq(br.headers["content-encoding"], "br", "P2 br：协商为 brotli");
    eq(br.headers["cache-control"], "no-store", "P2 br：保留 no-store");
    eq(br.headers.etag, identity.headers.etag, "P2 br：与 identity 同一个 ETag");
    eq(Number(br.headers["content-length"]), br.body.length, "P2 br：Content-Length 是压缩后字节数");
    ok(br.body.length < identity.body.length / 2, "P2 br：压缩后体积显著小于原文");
    const brPlain = zlib.brotliDecompressSync(br.body);
    eq(brPlain.toString("utf8"), identityText, "P2 br：解压后文本与 identity 完全一致");
    eq(sha256(brPlain), identitySha, "P2 br：解压后 sha256 与原文一致");

    // q 权重：gzip 权重更高时选 gzip；gzip q=0 时选 br；都 q=0 回退 identity。
    const qGzip = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br;q=0.4, gzip;q=0.9" }) });
    eq(qGzip.headers["content-encoding"], "gzip", "P2 协商：gzip q 更高时选 gzip");
    const qBr = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip;q=0, br;q=0.5" }) });
    eq(qBr.headers["content-encoding"], "br", "P2 协商：gzip q=0 时选 br");
    const qBrHigher = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br;q=0.9, gzip;q=0.4" }) });
    eq(qBrHigher.headers["content-encoding"], "br", "P2 协商：客户端明确更偏好 br 时不被预序列化改写为 gzip");
    const qTie = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br;q=0.5, gzip;q=0.5" }) });
    eq(qTie.headers["content-encoding"], "gzip", "P2 协商：同权重时预序列化 home 优先 gzip");
    const qNone = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip;q=0, br;q=0" }) });
    eq(qNone.headers["content-encoding"], undefined, "P2 协商：全部 q=0 时回退 identity");

    // br 完整压缩体同样缓存：同一 (payload,stale,age) 重复请求不再重压缩，解压字节一致。
    for (let i = 0; i < 3; i += 1) {
      const repeatBr = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br" }) });
      eq(repeatBr.headers["content-encoding"], "br", "P2 缓存：重复 br 请求仍返回 br");
      eq(sha256(zlib.brotliDecompressSync(repeatBr.body)), identitySha, "P2 缓存：重复 br 解压 sha256 仍一致");
    }

    const customMethod = await rawRequest(perf.base + "/health", { method: "PROPFIND" });
    ok(customMethod.status >= 400, "P0 metrics：非标准 method 不进入正常 API 路由");
    const m0 = JSON.parse((await rawRequest(perf.base + "/api/metrics", { headers: AUTH })).body.toString("utf8"));
    const hits0 = m0.caches.httpCompression.hits;
    for (let i = 0; i < 3; i += 1) {
      const repeat = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip" }) });
      eq(repeat.headers["content-encoding"], "gzip", "P2 缓存：重复 gzip 请求仍返回 gzip");
      eq(sha256(zlib.gunzipSync(repeat.body)), identitySha, "P2 缓存：重复 gzip 响应解压 sha256 仍一致");
    }
    const metricsRes = await rawRequest(perf.base + "/api/metrics", { headers: AUTH });
    const m1 = JSON.parse(metricsRes.body.toString("utf8"));
    eq(m1.marker, "stub-provider", "P0 metrics：保留 provider 指标扩展");
    ok(m1.cpu && Number.isFinite(m1.cpu.user) && Number.isFinite(m1.cpu.system), "P0 metrics：含进程 CPU 时间");
    const routeEntries = Object.entries(m1.http.routes || {});
    const homeRouteEntry = routeEntries.find(([name]) => name.indexOf("/api/home") >= 0);
    ok(Boolean(homeRouteEntry), "P0 metrics：HTTP 路由分位数存在 /api/home");
    if (homeRouteEntry) {
      const hr = homeRouteEntry[1];
      ok(hr.count >= 6, "P0 metrics：/api/home 请求计数累计");
      eq(hr.errors, 0, "P0 metrics：/api/home 无错误");
      ok(hr.maxMs >= hr.p95Ms && hr.p95Ms >= hr.p50Ms, "P0 metrics：p50<=p95<=maxMs");
    }
    const hc = m1.caches.catalog.home;
    eq(hc.size, 1, "P0 metrics：caches.catalog.home.size");
    eq(hc.misses, 1, "P0 metrics：caches.catalog.home 只冷取 1 次上游");
    ok(hc.hits >= 5, "P0 metrics：caches.catalog.home.hits 累计命中");
    ok(m1.caches.catalog.category && typeof m1.caches.catalog.category.hits === "number", "P0 metrics：caches.catalog.category 计数");
    ok(m1.caches.catalog.search && typeof m1.caches.catalog.search.hits === "number", "P0 metrics：caches.catalog.search 计数");
    eq(m1.caches.provider.caches.stub.size, 0, "P0 metrics：caches.provider 透出真实 cacheStats");
    ok(Object.keys(m1.http.routes).some((name) => name.startsWith("OTHER /health")), "P0 metrics：真实自定义 method 请求只记在 OTHER 路由槽");
    ok(Object.keys(m1.http.routes).every((name) => /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|OTHER) /.test(name)), "P0 metrics：所有路由 key 的 method 均已归一");
    const comp = m1.caches.httpCompression;
    ok(comp.hits >= hits0 + 3, "P2 缓存：重复 gzip 走预压缩前缀缓存命中");
    ok(comp.misses >= 2, "P2 缓存：记录了 gzip/br 首次压缩成本");
    ok(comp.entries >= 2 && comp.bytes > 0, "P2 缓存：压缩缓存有界且统计条目/字节");
    eq(perf.calls.home, 1, "P4 home：整个压缩测试只打 1 次上游");

    const cond = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br", "if-none-match": gz.headers.etag }) });
    eq(cond.status, 304, "P2 ETag：If-None-Match 命中返回 304");
    eq(cond.body.length, 0, "P2 ETag：304 无响应体");
    eq(cond.headers.etag, gz.headers.etag, "P2 ETag：304 带回同一 ETag");
    eq(cond.headers["cache-control"], "no-store", "P2 ETag：304 保留 no-store");
    const headGz = await rawRequest(perf.base + "/api/home?source=perf", { method: "HEAD", headers: Object.assign({}, AUTH, { "accept-encoding": "gzip" }) });
    eq(headGz.status, 200, "P2 HEAD：返回 200");
    eq(headGz.body.length, 0, "P2 HEAD：无响应体");
    eq(Number(headGz.headers["content-length"]), gz.body.length, "P2 HEAD：Content-Length 等于同编码 GET 长度");
    const condHead = await rawRequest(perf.base + "/api/home?source=perf", { method: "HEAD", headers: Object.assign({}, AUTH, { "accept-encoding": "gzip", "if-none-match": gz.headers.etag }) });
    eq(condHead.status, 304, "P2 HEAD：条件命中返回 304");
    eq(condHead.body.length, 0, "P2 HEAD：304 无响应体");

    // 普通大 JSON（category）同样自动 gzip + ETag + 304，缓存命中后不再打上游。
    const catRes = await rawRequest(perf.base + "/api/category?source=perf&tid=hot&page=1", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip" }) });
    eq(catRes.status, 200, "P2 category：gzip 响应 200");
    eq(catRes.headers["content-encoding"], "gzip", "P2 category：大 JSON 自动 gzip");
    ok(String(catRes.headers.etag || "").startsWith('W/"'), "P2 category：大 JSON 自动 ETag");
    const catJson = JSON.parse(zlib.gunzipSync(catRes.body).toString("utf8"));
    eq(catJson.items.length, 24, "P2 category：压缩响应解压后数据完整");
    eq(catRes.headers.etag === identity.headers.etag, false, "P2 ETag：不同响应内容 ETag 不同");
    const catRepeat = await rawRequest(perf.base + "/api/category?source=perf&tid=hot&page=1", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip" }) });
    eq(catRepeat.headers["content-encoding"], "gzip", "P2 category：重复请求仍 gzip");
    eq(JSON.parse(zlib.gunzipSync(catRepeat.body).toString("utf8")).items.length, 24, "P2 category：重复请求解压数据完整");
    eq(perf.calls.category, 1, "P3 category：HTTP 重复请求命中短缓存不打上游");
    const mAfterCat = JSON.parse((await rawRequest(perf.base + "/api/metrics", { headers: AUTH })).body.toString("utf8"));
    ok(mAfterCat.caches.httpCompression.hits >= comp.hits + 1, "P2 缓存：普通 JSON 第二次压缩命中缓存");
    const catCond = await rawRequest(perf.base + "/api/category?source=perf&tid=hot&page=1", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip", "if-none-match": catRes.headers.etag }) });
    eq(catCond.status, 304, "P2 ETag：普通 JSON 也可 304 且不打上游");
    eq(perf.calls.category, 1, "P2 ETag：304 不增加上游调用");
    const cat2 = await rawRequest(perf.base + "/api/category?source=perf&tid=hot2&page=1", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip" }) });
    eq(cat2.status, 200, "P3 category：不同 tid 正常取数");
    eq(cat2.headers.etag === catRes.headers.etag, false, "P2 ETag：不同 tid 响应 ETag 不同");
    eq(perf.calls.category, 2, "P3 category：不同 tid 各自取一次上游");

    // 同步压缩有 1MiB 输入硬上限：超大响应直接 identity，仍完整可解析且 Content-Length 正确。
    const huge = await rawRequest(perf.base + "/api/search?source=perf&q=huge", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip, br" }) });
    eq(huge.status, 200, "P2 上限：超大响应返回 200");
    eq(huge.headers["content-encoding"], undefined, "P2 上限：超过 1MiB 不做同步压缩");
    ok(huge.body.length > 1024 * 1024, "P2 上限：测试负载确实超过 1MiB");
    eq(Number(huge.headers["content-length"]), huge.body.length, "P2 上限：identity Content-Length 正确");
    eq(JSON.parse(huge.body.toString("utf8")).items.length, 1, "P2 上限：超大响应数据完整可解析");
    eq(perf.calls.search, 1, "P3 search：HTTP 搜索只打一次上游");

    // age 按秒分桶：同一秒复用 br；跨秒只换后缀/重压一次 br，解压结果仍是精确 JSON。
    Date.now = () => fixed + 1500;
    const agedGz = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip" }) });
    eq(agedGz.headers["content-encoding"], "gzip", "P4 age 分桶：跨秒 gzip 仍复用前缀");
    const agedText = zlib.gunzipSync(agedGz.body).toString("utf8");
    const agedJson = JSON.parse(agedText);
    eq(agedJson.age, 1000, "P4 age 分桶：1500ms 归一到 1000ms");
    eq(agedJson.stale, false, "P4 age 分桶：仍为新鲜响应");
    eq(agedGz.headers.etag === gz.headers.etag, false, "P2 ETag：age 变化后弱 ETag 随之变化");
    const staleCond = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "gzip", "if-none-match": gz.headers.etag }) });
    eq(staleCond.status, 200, "P2 ETag：旧 age 的 ETag 不会误命中 304");
    eq(JSON.parse(zlib.gunzipSync(staleCond.body).toString("utf8")).age, 1000, "P2 ETag：旧 ETag 重取到当前 age 的完整表示");
    const freshCond = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br", "if-none-match": agedGz.headers.etag }) });
    eq(freshCond.status, 304, "P2 ETag：同 age 不同编码仍可 304");
    eq(agedText, JSON.stringify(agedJson), "P4 age 分桶：gzip 解压后为完整合法 JSON");
    const brBefore = JSON.parse((await rawRequest(perf.base + "/api/metrics", { headers: AUTH })).body.toString("utf8")).caches.httpCompression;
    const agedBr1 = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br" }) });
    eq(agedBr1.headers["content-encoding"], "br", "P4 age 分桶：新 age 的 br 响应正常");
    eq(zlib.brotliDecompressSync(agedBr1.body).toString("utf8"), agedText, "P4 age 分桶：br 与 gzip 解压内容完全一致");
    const brBeforeHit = JSON.parse((await rawRequest(perf.base + "/api/metrics", { headers: AUTH })).body.toString("utf8")).caches.httpCompression;
    eq(brBeforeHit.misses, brBefore.misses + 1, "P4 age 分桶：新 age 仅重压一次 br");
    const agedBr2 = await rawRequest(perf.base + "/api/home?source=perf", { headers: Object.assign({}, AUTH, { "accept-encoding": "br" }) });
    eq(sha256(zlib.brotliDecompressSync(agedBr2.body)), sha256(Buffer.from(agedText)), "P4 age 分桶：重复 br 解压字节一致");
    const brAfter = JSON.parse((await rawRequest(perf.base + "/api/metrics", { headers: AUTH })).body.toString("utf8")).caches.httpCompression;
    eq(brAfter.misses, brBeforeHit.misses, "P4 age 分桶：同一秒第二次 br 不再压缩");
    eq(brAfter.hits, brBeforeHit.hits + 1, "P4 age 分桶：同一秒第二次 br 命中完整压缩缓存");

    Date.now = realNow;
    // P4：目录层返回对象仍可枚举正常字段，隐藏附件带精确预序列化文本。
    const direct = await perf.catalog.home("perf", 1);
    const descriptor = getPreparedJson(direct);
    ok(Boolean(descriptor) && typeof descriptor.text === "string", "P4 prepared：catalog.home 返回带预序列化文本");
    if (descriptor) {
      eq(descriptor.text, JSON.stringify(direct), "P4 prepared：text 与 JSON.stringify(value) 逐字节一致");
      eq(descriptor.splitPrefix + descriptor.splitSuffix, descriptor.text, "P4 prepared：前缀+动态 age 后缀拼回全文");
      ok(descriptor.splitPrefix.length > 20000, "P4 prepared：大前缀已随 homeCache 存好");
      ok(Buffer.isBuffer(descriptor.splitPrefixBuffer) && Buffer.isBuffer(descriptor.splitSuffixBuffer), "P4 prepared：发送层直接拿到预编码前缀/后缀 Buffer");
      eq(Buffer.concat([descriptor.splitPrefixBuffer, descriptor.splitSuffixBuffer]).toString("utf8"), descriptor.text, "P4 prepared：Buffer 拼接与文本逐字节一致");
      eq(descriptor.splitPrefixBuffer.length, Buffer.byteLength(descriptor.splitPrefix), "P4 prepared：前缀 Buffer 长度与文本一致");
    }
    eq(Object.keys(direct).indexOf("prepared") >= 0, false, "P4 prepared：不污染可枚举业务字段");
    eq(JSON.stringify(getPreparedJson(direct) ? Object.assign({}, direct) : direct), JSON.stringify(direct), "P4 prepared：JSON 序列化不含内部附件");

    const clearRes = await rawRequest(perf.base + "/api/cache/clear", {
      method: "POST",
      headers: Object.assign({}, AUTH, { "content-type": "application/json" }),
      body: "{}",
    });
    eq(clearRes.status, 200, "P1 /api/cache/clear：已认证 JSON 请求成功");
    const clearedBody = JSON.parse(clearRes.body.toString("utf8"));
    eq(clearedBody.ok, true, "P1 /api/cache/clear：ok=true");
    eq(clearedBody.cleared.catalog.homes, 1, "P1 /api/cache/clear：catalog 实际清掉 1 个 home");
    eq(clearedBody.cleared.catalog.category, 2, "P1 /api/cache/clear：catalog 返回实际清掉的 category 条数");
    eq(clearedBody.cleared.provider.page, 3, "P1 /api/cache/clear：provider 清缓存结果透出");
    eq(perf.getClearCalls(), 1, "P1 /api/cache/clear：确实调用 provider.clearCache");
    const afterClear = perf.catalog.cacheStats();
    eq(afterClear.home.size, 0, "P1 /api/cache/clear：catalog home 缓存清空");
    eq(afterClear.category.size, 0, "P1 /api/cache/clear：catalog category 缓存清空");
  } finally {
    Date.now = realNow;
    await perf.close();
  }
}
