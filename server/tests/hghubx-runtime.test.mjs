import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SourceRuntime } from "../sources/runtime.mjs";
import { SourceManager } from "../sources/manager.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hghubx-runtime-"));
const pluginCode = `
const state = { ready: false };
async function init() {
  host.storage.set("boots", String(Number(host.storage.get("boots") || "0") + 1));
  state.ready = true;
  return { ok: true };
}
async function home(input) {
  if (!state.ready) throw new Error("init 未执行");
  if (host.crypto.sha256Hex("abc") !== "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") throw new Error("crypto 结果不对");
  const ka = host.crypto.ecdhP256Create(), kb = host.crypto.ecdhP256Create();
  const salt = "c2FsdC0xMjM0NTY3OA";
  const keysA = host.crypto.ecdhP256Derive(ka.handle, kb.publicKeyB64Url, salt, ["req", "res"]);
  const keysB = host.crypto.ecdhP256Derive(kb.handle, ka.publicKeyB64Url, salt, ["req", "res"]);
  if (!Array.isArray(keysA) || keysA.length !== 2 || keysA[0] !== keysB[0] || keysA[1] !== keysB[1] || keysA[0] === keysA[1]) throw new Error("ECDH 派生结果不一致");
  const nodes = host.htmlQuery('<div class="x"><a href="/v/2">标题</a></div>', ".x a");
  if (!nodes.length || nodes[0].text !== "标题") throw new Error("htmlQuery 结果不对");
  return { items: [{ id: 101, title: "测试剧 " + host.storage.get("boots"), vod_pic: "https://img.example/a.jpg", vod_remarks: "全20集", vod_tag: "短剧,甜宠", vod_year: "2025", vod_content: "简介" }], page: 1, pages: 2, hasMore: true };
}
async function category(input) {
  return { items: [{ id: input.cate + "-" + input.page, title: "分类" + input.page, cover: "https://img.example/c.jpg" }], pagination: { page: input.page, pages: 3, hasMore: input.page < 3 } };
}
async function search(input) {
  return { items: [{ id: "s-" + input.page, title: "搜索-" + input.q }], pagination: { page: input.page, pages: 1 } };
}
async function detail(input) {
  if (String(input.id) !== "101") throw new Error("剧集不存在");
  return { id: 101, title: "测试剧", cover: "https://img.example/a.jpg", description: "剧情简介", tags: ["短剧", "甜宠"], lines: [
    { name: "线路一", episodes: [{ title: "第1集", index: 1, url: "x" }, { title: "第2集", index: 2, url: "x" }] },
    { name: "线路二", episodes: [{ title: "第1集", index: 1, url: "y" }] },
  ] };
}
async function playback(input) {
  return { url: "https://cdn.example/play/" + input.id + "/" + input.ep + "?line=" + (input.line || 1), type: "hls", headers: { Referer: "https://example.com/" } };
}
module.exports = { init, home, category, search, detail, playback };
`;

function makePackage(overrides = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    manifest: {
      id: "hg-test", name: "HG 测试源", version: "1.2.3", apiVersion: "1", runtime: { kind: "quickjs", entry: "inline" },
      cap: { home: true, category: true, search: true, detail: true, playback: true },
      catalog: { channels: [{ id: "hot", label: "热播", kind: "list" }, { id: "new", label: "新剧", kind: "list" }] },
      network: { origins: ["https://api.example.com"], publishOrigins: [] },
      ...overrides,
    },
    code: pluginCode,
  });
}

async function run() {
  // 1. 插件执行、host.* 与 catalog 适配
  const storageFile = path.join(tmp, "storage", "hg-test.json");
  fs.mkdirSync(path.dirname(storageFile), { recursive: true });
  const runtime = new SourceRuntime({ code: pluginCode, file: "hg-test.js", storageFile, meta: { id: "hg-test", type: "hghubx", manifest: { id: "hg-test", name: "HG 测试源", version: "1.2.3", catalog: { channels: [{ id: "hot", label: "热播" }, { id: "new", label: "新剧" }] }, network: { origins: ["https://api.example.com"], publishOrigins: [] } } } });
  try {
    const home = await runtime.call("home", [{}, false], 15000);
    assert.equal(home.class.length, 2);
    assert.equal(home.class[0].type_id, "hot");
    assert.equal(home.class[0].type_name, "热播");
    assert.equal(home.list.length, 1);
    assert.equal(home.list[0].vod_id, "101");
    assert.equal(home.list[0].vod_name, "测试剧 1");
    assert.equal(home.list[0].vod_remarks, "全20集");
    assert.equal(home.list[0].vod_tag, "短剧,甜宠");
    assert.equal(home.pagecount, 2);
    assert.equal(home.hasMore, true);
    assert.equal(JSON.parse(fs.readFileSync(storageFile, "utf8")).boots, "1");

    const cat = await runtime.call("category", ["hot", 2, {}, { sort: "new" }], 15000);
    assert.equal(cat.list[0].vod_id, "hot-2");
    assert.equal(cat.page, 2);
    assert.equal(cat.pagecount, 3);
    assert.equal(cat.hasMore, true);

    const sr = await runtime.call("search", ["测试", false, 1], 15000);
    assert.equal(sr.list[0].vod_id, "s-1");
    assert.equal(sr.list[0].vod_name, "搜索-测试");
    assert.equal(sr.hasMore, false);

    const detail = (await runtime.call("detail", ["101"], 15000)).list[0];
    assert.equal(detail.vod_id, "101");
    assert.equal(detail.vod_play_from, "HGhubX$$$HGhubX 2");
    const lineParts = detail.vod_play_url.split("$$$");
    assert.equal(lineParts.length, 2);
    const firstEp = lineParts[0].split("#")[0].split("$");
    assert.equal(firstEp[0], "第1集");
    assert.match(firstEp[1], /^hg1\.[A-Za-z0-9_-]+$/);
    const line2Ep = lineParts[1].split("#")[0].split("$");
    const play1 = await runtime.call("play", ["hg", firstEp[1], []], 15000);
    assert.equal(play1.url, "https://cdn.example/play/101/1?line=1");
    assert.equal(play1.headers.Referer, "https://example.com/");
    const play2 = await runtime.call("play", ["hg", line2Ep[1], []], 15000);
    assert.equal(play2.url, "https://cdn.example/play/101/1?line=2");

    // 不存在的详情：错误码映射为 NOT_FOUND，文案保留
    await assert.rejects(runtime.call("detail", ["999"], 15000), (error) => error.code === "NOT_FOUND" && /不存在/.test(error.message));
  } finally { runtime.dispose(); }

  // 2. storage 跨实例持久化 + 不同源隔离
  const hgMeta = { id: "hg-test", type: "hghubx", manifest: { id: "hg-test", name: "HG 测试源", version: "1.2.3", catalog: { channels: [] }, network: { origins: ["https://api.example.com"], publishOrigins: [] } } };
  const r2 = new SourceRuntime({ code: pluginCode, file: "hg-test.js", storageFile, meta: hgMeta });
  try { const h2 = await r2.call("home", [{}, false], 15000); assert.equal(h2.list[0].vod_name, "测试剧 2"); } finally { r2.dispose(); }
  const otherFile = path.join(tmp, "storage", "other.json");
  const r3 = new SourceRuntime({ code: pluginCode, file: "other.js", storageFile: otherFile, meta: { ...hgMeta, id: "other" } });
  try { const h3 = await r3.call("home", [{}, false], 15000); assert.equal(h3.list[0].vod_name, "测试剧 1"); } finally { r3.dispose(); }

  // 3. 宿主白名单与请求头限制（不发起真实网络）
  const probeCode = `async function home(input) { const out = {}; const probe = (key, req) => { try { host.fetch(req); out[key] = "allowed"; } catch (e) { out[key] = e.code || e.message; } }; probe("origin", { url: "https://evil.example.com/x" }); probe("scheme", { url: "http://api.example.com/x" }); probe("header", { url: "https://api.example.com/x", method: "TRACE", headers: { Host: "evil" } }); probe("wildApex", { url: "https://wild.example.com/x", method: "TRACE" }); probe("wildPort", { url: "https://sub.wild.example.com:8443/x", method: "TRACE" }); probe("wildSub", { url: "https://sub.wild.example.com/x", method: "TRACE" }); probe("publish", { url: "https://pub.example.net/x", method: "TRACE" }); probe("media", { url: "https://cdn.example.net/x", method: "TRACE" }); return { items: [{ id: 1, title: JSON.stringify(out) }] }; } module.exports = { home };`;
  const probe = new SourceRuntime({ code: probeCode, file: "probe.js", meta: { id: "probe", type: "hghubx", manifest: { id: "probe", name: "probe", version: "1.0.0", catalog: { channels: [] }, network: { origins: ["https://api.example.com", "https://*.wild.example.com"], publishOrigins: ["https://pub.example.net"], mediaOrigins: ["https://cdn.example.net"] } } } });
  try {
    const res = await probe.call("home", [{}, false], 15000);
    const flags = JSON.parse(res.list[0].vod_name);
    assert.equal(flags.origin, "ORIGIN_NOT_ALLOWED");
    assert.equal(flags.scheme, "INSECURE_URL");
    // 上游宿主契约：Host 等 6 个传输头静默丢弃，不再抛 FORBIDDEN_HEADER；走到方法校验说明请求头已放行。
    assert.equal(flags.header, "METHOD_NOT_ALLOWED");
    // 通配只匹配严格子域且不带端口；publishOrigins 可用于脚本请求，mediaOrigins 不开放给 host.fetch。
    assert.equal(flags.wildApex, "ORIGIN_NOT_ALLOWED");
    assert.equal(flags.wildPort, "ORIGIN_NOT_ALLOWED");
    assert.equal(flags.wildSub, "METHOD_NOT_ALLOWED");
    assert.equal(flags.publish, "METHOD_NOT_ALLOWED");
    assert.equal(flags.media, "ORIGIN_NOT_ALLOWED");
  } finally { probe.dispose(); }

  // 4. 死循环看门狗：插件线程卡死时回收并报错
  const prevStall = process.env.SOURCE_WORKER_STALL_TIMEOUT_MS;
  process.env.SOURCE_WORKER_STALL_TIMEOUT_MS = "1200";
  const loopCode = `async function home(input) { while (true) {} } module.exports = { home };`;
  const loopRuntime = new SourceRuntime({ code: loopCode, file: "loop.js", meta: { id: "loop", type: "hghubx", manifest: { id: "loop", name: "loop", version: "1.0.0", network: { origins: ["https://api.example.com"] } } } });
  try {
    const started = Date.now();
    await assert.rejects(loopRuntime.call("home", [{}, false], 20000), (error) => error.code === "TIMEOUT" || /无响应|超时/.test(error.message));
    assert.ok(Date.now() - started < 9000, "看门狗应在数秒内生效");
  } finally {
    loopRuntime.dispose();
    if (prevStall === undefined) delete process.env.SOURCE_WORKER_STALL_TIMEOUT_MS; else process.env.SOURCE_WORKER_STALL_TIMEOUT_MS = prevStall;
  }

  // 5. SourceManager：安装 JSON 源、扫描、运行、持久化与移除清理
  const dataDir = path.join(tmp, "data");
  const manager = new SourceManager({ builtinDir: path.join(tmp, "builtin"), dataDir });
  try {
    const pkgText = makePackage();
    const installed = await manager.install({ code: pkgText });
    assert.equal(installed.id, "hg-test");
    assert.equal(installed.type, "hghubx");
    assert.equal(installed.version, "1.2.3");
    assert.equal(installed.builtin, false);
    assert.ok(installed.file.endsWith(".json"));
    assert.ok(fs.existsSync(installed.file));
    assert.ok(manager.list().sources.some((item) => item.id === "hg-test" && item.type === "hghubx"));
    const runtimeFromManager = manager.runtime("hg-test");
    const h = await runtimeFromManager.call("home", [{}, false], 15000);
    assert.equal(h.list[0].vod_id, "101");
    assert.equal(h.list[0].vod_name, "测试剧 1");
    const persisted = path.join(dataDir, "source-storage", "hg-test.json");
    assert.ok(fs.existsSync(persisted), "正式运行时 storage 应写入数据目录");
    assert.equal(JSON.parse(fs.readFileSync(persisted, "utf8")).boots, "1");
    // 再次调用 home 会再执行一次 init（同一进程内模块状态保留但 init 只跑一次，boots 仍为 1）
    const h2 = await runtimeFromManager.call("home", [{}, false], 15000);
    assert.equal(h2.list[0].vod_name, "测试剧 1");
    await assert.rejects(manager.install({ code: JSON.stringify({ schemaVersion: 1, manifest: { id: "bad" } }) }), (error) => error.code === "INVALID_SOURCE");
    // 新管理器重新扫描磁盘：应识别 .json 并重新得到 hghubx 源（不干扰当前管理器）。
    const rescanned = new SourceManager({ builtinDir: path.join(tmp, "builtin"), dataDir });
    try {
      assert.equal(rescanned.list().sources.filter((item) => item.id === "hg-test" && item.type === "hghubx").length, 1);
      assert.ok(rescanned.get("hg-test").hasCategories);
      // 同 id 不允许 JS 与 HGhubX 两种类型混装。
      const jsSameId = 'var spider = { id: "hg-test", name: "JS", version: "1.0.0", home: function () { return { class: [], list: [] }; } };';
      await assert.rejects(rescanned.install({ code: jsSameId }), (error) => error.code === "INVALID_SOURCE");
    } finally { rescanned.close(); }
    manager.remove("hg-test");
    assert.equal(manager.get("hg-test"), null);
    assert.equal(fs.existsSync(persisted), false, "移除源应清理 storage");
  } finally { manager.close(); }

  console.log("HGHUBX_RUNTIME_OK");
}

run().then(() => { fs.rmSync(tmp, { recursive: true, force: true }); }).catch((error) => { console.error(error); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} process.exit(1); });
