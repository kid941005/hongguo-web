#!/usr/bin/env node
// 红果官方账号同步：真实 HTTP 路由 + 真实本站用户/密文存储 + 假红果上游。
// 覆盖：本站登录门、统一 JSON/同源写保护、扫码状态、连接后凭据不出站、跨用户隔离、同步结果/错误脱敏、断开与功能关闭。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const { openDb } = await import(pathToFileURL(path.join(ROOT, "server", "db.mjs")).href);
const { UserStore } = await import(pathToFileURL(path.join(ROOT, "server", "users.mjs")).href);
const { createAccountStore } = await import(pathToFileURL(path.join(ROOT, "server", "account-store.mjs")).href);
const { createHongguoService } = await import(pathToFileURL(path.join(ROOT, "server", "account-service.mjs")).href);
const { createServer } = await import(pathToFileURL(path.join(ROOT, "server", "http.mjs")).href);
const KEY = "5a".repeat(32);
const PW = "password";
const JSON_HEADERS = { "content-type": "application/json" };
const SITE_TOKEN = "site-token-account-http-test";
let passed = 0; const failures = [];
async function test(name, fn) { try { await fn(); passed += 1; console.log("PASS " + name); } catch (error) { failures.push({ name, error }); console.log("FAIL " + name + " :: " + String(error && error.stack || error)); } }
function request(port, method, pathname, { token, payload, rawBody, headers = {} } = {}) {
  const body = rawBody !== undefined ? rawBody : payload !== undefined ? JSON.stringify(payload) : null;
  const hs = { ...headers, authorization: "Bearer " + SITE_TOKEN };
  if (token) hs["x-auth-token"] = token;
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && !Object.keys(hs).some(k => k.toLowerCase() === "content-type")) hs["content-type"] = "application/json";
  if (body !== null) hs["content-length"] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers: hs, agent: false }, res => {
      const chunks = []; res.on("data", c => chunks.push(c)); res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8"); let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject); if (body !== null) req.write(body); req.end();
  });
}
const listen = server => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server.address().port)); });
const close = server => new Promise(resolve => { if (!server || !server.listening) return resolve(); server.close(() => resolve()); if (server.closeAllConnections) server.closeAllConnections(); });
const providerStub = {
  cacheStats: () => ({ entries: 0 }), clearCache: () => ({ cleared: 0 }), metrics: () => ({ upstream: { ok: true } }), quality: async () => ({}),
  stream: async () => { throw Object.assign(new Error("unused"), { code: "UPSTREAM_ERROR" }); },
  resolveEpisode: async () => { throw Object.assign(new Error("unused"), { code: "UPSTREAM_ERROR" }); },
};
const sourcesStub = {
  activeId: "builtin", list: () => ({ activeId: "builtin", active: "builtin", sources: [] }), get: id => ({ id, type: "builtin", name: "stub" }), logs: () => [],
  install: async () => ({ id: "s", name: "stub", version: "1.0.0" }), setActive: id => ({ activeId: id, active: id }), checkAllUpdates: async () => ({ checked: 0, updates: [] }), remove: () => ({ removed: true }),
};
const catalogStub = {
  cacheStats: () => ({ entries: 0 }), clearCache: () => ({ cleared: 0 }), home: async () => ({ items: [] }), category: async () => ({ items: [] }), search: async () => ({ items: [] }), searchAll: async () => ({ items: [] }),
  detail: async id => ({ id, episodes: [] }), play: async () => ({ url: "http://127.0.0.1/unused" }), health: async () => ({ ok: true }), recommend: async () => ({ items: [] }), playFallback: async () => ({ items: [] }), flushCache: async () => {},
};
function buildServer({ db, users, hongguo }) {
  return createServer({ provider: providerStub, sources: sourcesStub, catalog: catalogStub, users, hongguo, webDir: path.join(ROOT, "web"), token: SITE_TOKEN, version: "0.0.0-account-http" });
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hongguo-account-http-"));
const db = openDb(tmp);
const users = new UserStore(db);
const store = createAccountStore(db, { dataDir: tmp, key: KEY });
const fake = {
  issued: [], polls: [], cancels: [], syncCalls: [], syncImpl: null,
  async startQR() { const token = "QR-TOPSECRET-" + (fake.issued.length + 1); fake.issued.push(token); return { token, image: "data:image/png;base64,iVBORw0KGgo=", expiresAt: Date.now() + 300000 }; },
  async pollQR(token) { fake.polls.push(token); const queue = fake.next[token]; if (!queue || !queue.length) throw Object.assign(new Error("no test poll result"), { code: "HG_NETWORK" }); const item = queue.shift(); if (item instanceof Error) throw item; return item; },
  async cancelQR(token) { fake.cancels.push(token); return { ok: true }; },
  next: {},
};
fake.syncImpl = async uid => {
  fake.syncCalls.push(uid);
  const summary = { history: { uploaded: 1, imported: 0, failed: 0 }, favorites: { addedRemote: 2, removedRemote: 0, failed: 0 } };
  store.updateSyncState(uid, { syncState: { version: 1 }, lastSyncAt: Date.now(), lastError: null, summary }, { expectedConnectionId: store.getConnectionId(uid) });
  return { ok: true, summary };
};
const syncStub = { sync: uid => fake.syncImpl(uid) };
const service = createHongguoService({ store, sync: syncStub, client: fake });
let server = buildServer({ db, users, hongguo: service });
let disabledServer = null;
let port = 0; let tokenA = ""; let tokenB = ""; let uidA = 0; let uidB = 0; let attemptA = "";
const headersA = () => ({ "x-auth-token": tokenA });
const A = (method, pathname, payload, extra = {}) => request(port, method, pathname, { token: tokenA, payload, ...extra });
const B = (method, pathname, payload, extra = {}) => request(port, method, pathname, { token: tokenB, payload, ...extra });
try {
  port = await listen(server);
  await test("未登录访问全部红果接口：401 UNAUTHORIZED，不触发上游", async () => {
    const cases = [["GET", "/api/me/hongguo"], ["POST", "/api/me/hongguo/qr", {}], ["GET", "/api/me/hongguo/qr/not-an-attempt"], ["POST", "/api/me/hongguo/qr/not-an-attempt/cancel", {}], ["DELETE", "/api/me/hongguo"], ["POST", "/api/me/hongguo/sync", {}]];
    for (const [method, url, payload] of cases) { const r = await request(port, method, url, { payload }); assert.equal(r.status, 401, method + " " + url + " " + r.text); assert.equal(r.json.code, "UNAUTHORIZED"); assert.equal(r.headers["cache-control"], "no-store"); }
    assert.equal(fake.issued.length, 0); assert.equal(fake.syncCalls.length, 0);
  });
  await test("本站两个真实用户注册；初始状态启用但未连接", async () => {
    for (const [name, key] of [["hgusera", "A"], ["hguserb", "B"]]) {
      const r = await request(port, "POST", "/api/auth/register", { payload: { username: name, [PW]: PW + "-" + name } });
      assert.equal(r.status, 200, r.text); const t = r.json.token; assert.ok(t); if (key === "A") { tokenA = t; uidA = r.json.user.id; } else { tokenB = t; uidB = r.json.user.id; }
    }
    assert.notEqual(uidA, uidB);
    const a = await A("GET", "/api/me/hongguo"); assert.equal(a.status, 200); assert.deepEqual(a.json, { enabled: true, connected: false });
    const b = await B("GET", "/api/me/hongguo"); assert.deepEqual(b.json, { enabled: true, connected: false });
  });
  await test("写接口拒绝非 JSON、跨站 Origin 与 sec-fetch-site: cross-site，均不产生二维码", async () => {
    let r = await A("POST", "/api/me/hongguo/qr", undefined, { rawBody: "{}", headers: { "content-type": "text/plain" } }); assert.equal(r.status, 400); assert.equal(r.json.code, "BAD_JSON");
    r = await A("POST", "/api/me/hongguo/qr", {}, { headers: { origin: "https://evil.example" } }); assert.equal(r.status, 403); assert.equal(r.json.code, "PROTECTED");
    r = await A("POST", "/api/me/hongguo/qr", {}, { headers: { "sec-fetch-site": "cross-site" } }); assert.equal(r.status, 403); assert.equal(r.json.code, "PROTECTED");
    r = await A("POST", "/api/me/hongguo/qr", undefined, { rawBody: "[]" }); assert.equal(r.status, 400); assert.equal(r.json.code, "BAD_JSON");
    assert.equal(fake.issued.length, 0);
  });
  await test("A 创建二维码：只回 attemptId/image/expiresAt，二维码 token 留在服务端", async () => {
    const r = await A("POST", "/api/me/hongguo/qr", {}); assert.equal(r.status, 200, r.text); assert.deepEqual(Object.keys(r.json).sort(), ["attemptId", "expiresAt", "image"]);
    assert.match(r.json.attemptId, /^[A-Za-z0-9_-]{32}$/); assert.match(r.json.image, /^data:image\/png;base64,/); assert.ok(r.json.expiresAt > Date.now()); assert.equal(r.headers["cache-control"], "no-store");
    assert.ok(!r.text.includes("QR-TOPSECRET")); attemptA = r.json.attemptId; assert.equal(fake.issued.length, 1);
  });
  await test("B 不能轮询 A 的尝试：410 HONGGUO_QR_GONE 且不调用上游", async () => {
    const r = await B("GET", "/api/me/hongguo/qr/" + attemptA); assert.equal(r.status, 410, r.text); assert.equal(r.json.code, "HONGGUO_QR_GONE"); assert.equal(fake.polls.length, 0);
  });
  await test("A 轮询 waiting / scanned：二维码刷新仅回图片与新有效期，不回上游 token", async () => {
    const token = fake.issued[0]; const expiry = Date.now() + 240000;
    fake.next[token] = [{ status: "waiting" }, { status: "scanned", image: "data:image/jpeg;base64,QUJD", expiresAt: expiry }];
    let r = await A("GET", "/api/me/hongguo/qr/" + attemptA); assert.equal(r.status, 200, r.text); assert.equal(r.json.status, "waiting"); assert.equal(r.json.expiresAt > Date.now(), true);
    r = await A("GET", "/api/me/hongguo/qr/" + attemptA); assert.equal(r.status, 200, r.text); assert.equal(r.json.status, "scanned"); assert.equal(r.json.image, "data:image/jpeg;base64,QUJD"); assert.equal(r.json.expiresAt, expiry);
    assert.ok(!r.text.includes("QR-TOPSECRET")); assert.ok(!r.text.includes("attemptId"));
  });
  const COOKIE_A = "sessionid=SECRET-COOKIE-A; uid_tt=SECRET-UID-A"; const XTT_A = "SECRET-XTT-A";
  await test("A 确认连接：只回昵称头像；凭据仅入密文库，公开状态 GET 多次均不泄漏", async () => {
    fake.next[fake.issued[0]].push({ status: "connected", session: { cookie: COOKIE_A, token: XTT_A }, profile: { name: "红果用户A", avatarUrl: "https://p3.example/a.jpg", userId: "UPSTREAM-ID-A", bizUserId: "BIZ-ID-A" } });
    const r = await A("GET", "/api/me/hongguo/qr/" + attemptA); assert.equal(r.status, 200, r.text); assert.deepEqual(r.json, { status: "connected", account: { name: "红果用户A", avatarUrl: "https://p3.example/a.jpg" } });
    for (const secret of ["SECRET-COOKIE-A", "SECRET-UID-A", "SECRET-XTT-A", "UPSTREAM-ID-A", "BIZ-ID-A", "QR-TOPSECRET"]) assert.ok(!r.text.includes(secret), "扫码确认响应泄漏 " + secret);
    const s = await A("GET", "/api/me/hongguo"); assert.equal(s.status, 200); assert.equal(s.json.enabled, true); assert.equal(s.json.connected, true); assert.deepEqual(s.json.account, { name: "红果用户A", avatarUrl: "https://p3.example/a.jpg" }); assert.equal(typeof s.json.connectedAt, "number");
    for (const secret of ["SECRET-COOKIE-A", "SECRET-UID-A", "SECRET-XTT-A", "UPSTREAM-ID-A", "BIZ-ID-A", "cookie", "token", "syncState", "userId", "bizUserId"]) assert.ok(!s.text.includes(secret), "状态响应泄漏 " + secret);
    const stored = store.getConnection(uidA); assert.equal(stored.cookie, COOKIE_A); assert.equal(stored.token, XTT_A);
    for (const filename of fs.readdirSync(tmp)) { if (!/^hongguo\.db/.test(filename)) continue; const bytes = fs.readFileSync(path.join(tmp, filename)); for (const secret of ["SECRET-COOKIE-A", "SECRET-UID-A", "SECRET-XTT-A"]) assert.equal(bytes.includes(secret), false, filename + " 含明文凭据"); }
  });
  await test("连接后的尝试已消费：重复轮询 410；B 的状态仍为未连接", async () => {
    let r = await A("GET", "/api/me/hongguo/qr/" + attemptA); assert.equal(r.status, 410); assert.equal(r.json.code, "HONGGUO_QR_GONE");
    r = await B("GET", "/api/me/hongguo"); assert.deepEqual(r.json, { enabled: true, connected: false });
  });
  await test("A 手动同步：真实同步入口按当前本站用户调用，返回摘要与脱敏状态", async () => {
    const r = await A("POST", "/api/me/hongguo/sync", {}); assert.equal(r.status, 200, r.text); assert.deepEqual(fake.syncCalls, [uidA]); assert.equal(r.json.ok, true); assert.equal(r.json.summary.history.uploaded, 1); assert.equal(r.json.summary.favorites.addedRemote, 2);
    assert.equal(r.json.status.connected, true); assert.equal(typeof r.json.status.lastSyncAt, "number"); assert.deepEqual(r.json.status.summary, r.json.summary);
    for (const secret of ["SECRET-COOKIE-A", "SECRET-XTT-A", "UPSTREAM-ID-A"]) assert.ok(!r.text.includes(secret));
  });
  await test("同步异常只回固定安全文案，不透传上游错误或堆栈", async () => {
    const saved = fake.syncImpl; fake.syncImpl = async () => { throw new Error("SUPER-SECRET-UPSTREAM stack /internal/path"); };
    try { const r = await A("POST", "/api/me/hongguo/sync", {}); assert.equal(r.status, 502); assert.equal(r.json.code, "HONGGUO_SYNC_FAILED"); assert.equal(r.json.error, "红果账号同步暂时不可用，请稍后重试"); assert.ok(!r.text.includes("SUPER-SECRET")); assert.ok(!r.text.includes("internal")); } finally { fake.syncImpl = saved; }
    const s = await A("POST", "/api/me/hongguo/sync", {}); assert.equal(s.status, 200);
  });
  await test("B 扫码连接独立保存；只看到自己的红果资料；A、B 的凭据互不覆盖", async () => {
    let r = await B("POST", "/api/me/hongguo/qr", {}); assert.equal(r.status, 200, r.text); const attemptB = r.json.attemptId; const token = fake.issued[1];
    fake.next[token] = [{ status: "connected", session: { cookie: "sessionid=SECRET-COOKIE-B; uid_tt=SECRET-UID-B", token: "SECRET-XTT-B" }, profile: { name: "红果用户B", avatarUrl: "https://p3.example/b.jpg", userId: "UPSTREAM-ID-B", bizUserId: "BIZ-ID-B" } }];
    r = await B("GET", "/api/me/hongguo/qr/" + attemptB); assert.equal(r.status, 200, r.text); assert.equal(r.json.status, "connected"); assert.equal(r.json.account.name, "红果用户B");
    const sb = await B("GET", "/api/me/hongguo"); assert.equal(sb.json.connected, true); assert.equal(sb.json.account.name, "红果用户B"); assert.ok(!sb.text.includes("红果用户A")); assert.ok(!sb.text.includes("SECRET"));
    assert.equal(store.getConnection(uidB).cookie.includes("SECRET-COOKIE-B"), true); assert.equal(store.getConnection(uidA).cookie, COOKIE_A); assert.notEqual(uidA, uidB);
  });
  await test("取消二维码：他人取消无效果；本人取消后 410，且仅本人触发上游 cancel", async () => {
    const r = await A("POST", "/api/me/hongguo/qr", {}); assert.equal(r.status, 200, r.text); const id = r.json.attemptId; const token = fake.issued[2]; fake.next[token] = [{ status: "waiting" }, { status: "waiting" }];
    let c = await B("POST", "/api/me/hongguo/qr/" + id + "/cancel", {}); assert.equal(c.status, 200); assert.deepEqual(c.json, { ok: true }); assert.equal(fake.cancels.includes(token), false);
    let p = await A("GET", "/api/me/hongguo/qr/" + id); assert.equal(p.status, 200); assert.equal(p.json.status, "waiting");
    c = await A("POST", "/api/me/hongguo/qr/" + id + "/cancel", {}); assert.equal(c.status, 200); assert.deepEqual(c.json, { ok: true }); assert.equal(fake.cancels.includes(token), true);
    p = await A("GET", "/api/me/hongguo/qr/" + id); assert.equal(p.status, 410); assert.equal(p.json.code, "HONGGUO_QR_GONE");
  });
  await test("B 同步只作用于 B；断开 A 只删 A 的连接，B 仍连接且可同步", async () => {
    fake.syncCalls.length = 0; let s = await B("POST", "/api/me/hongguo/sync", {}); assert.equal(s.status, 200, s.text); assert.deepEqual(fake.syncCalls, [uidB]);
    let d = await A("DELETE", "/api/me/hongguo"); assert.equal(d.status, 200, d.text); assert.deepEqual(d.json, { ok: true });
    let a = await A("GET", "/api/me/hongguo"); assert.deepEqual(a.json, { enabled: true, connected: false });
    let b = await B("GET", "/api/me/hongguo"); assert.equal(b.json.connected, true); assert.equal(b.json.account.name, "红果用户B"); assert.equal(store.getConnection(uidA), null); assert.equal(store.getConnection(uidB).token, "SECRET-XTT-B");
    s = await A("POST", "/api/me/hongguo/sync", {}); assert.equal(s.status, 409); assert.equal(s.json.code, "HONGGUO_NOT_CONNECTED"); d = await A("DELETE", "/api/me/hongguo"); assert.equal(d.status, 200); assert.deepEqual(d.json, { ok: true });
    assert.equal(fake.syncCalls.length, 1);
  });
  await test("功能关闭：GET 回 enabled:false，全部动作 503 HONGGUO_DISABLED 且不触上游", async () => {
    disabledServer = buildServer({ db, users, hongguo: null }); const p = await listen(disabledServer);
    let r = await request(p, "GET", "/api/me/hongguo", { token: tokenB }); assert.equal(r.status, 200); assert.deepEqual(r.json, { enabled: false });
    for (const [method, url] of [["POST", "/api/me/hongguo/qr"], ["POST", "/api/me/hongguo/qr/abc/cancel"], ["DELETE", "/api/me/hongguo"], ["POST", "/api/me/hongguo/sync"]]) { r = await request(p, method, url, { token: tokenB, payload: {} }); assert.equal(r.status, 503, method + " " + url + " " + r.text); assert.equal(r.json.code, "HONGGUO_DISABLED"); }
    const before = fake.issued.length + fake.cancels.length + fake.syncCalls.length; r = await request(p, "GET", "/api/me/hongguo/qr/abc", { token: tokenB }); assert.equal(r.status, 503); assert.equal(fake.issued.length + fake.cancels.length + fake.syncCalls.length, before);
  });
} finally {
  await close(server); await close(disabledServer); try { db.close(); } catch {} try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { for (const f of failures) console.error("FAILED", f.name, f.error); process.exitCode = 1; }
