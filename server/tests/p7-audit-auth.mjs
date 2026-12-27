#!/usr/bin/env node
// P7 审计 F03/F06/F11-auth 专项回归：可信代理 clientIp（集群内部边缘头）、无 TOKEN 显式白名单与默认拒绝、
// TOKEN 正常模式既有认证行为、start.mjs 占位 TOKEN 拒绝。仅用 Node 内置模块与本地回环随机端口；不联网、不启动真实上游。
// 用法：node server/tests/p7-audit-auth.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const HTTP_PATH = path.join(APP_ROOT, "server", "http.mjs");
const START_PATH = path.join(APP_ROOT, "server", "start.mjs");
const WEB_DIR = path.join(APP_ROOT, "web");

// 主模块导入期环境固定：默认不启用可信代理/集群；相关开关只在用例内显式设置并还原。
const savedEnv = {
  TRUST_PROXY: process.env.TRUST_PROXY,
  TRUSTED_PROXIES: process.env.TRUSTED_PROXIES,
  HG_CLUSTER: process.env.HG_CLUSTER,
  HG_EDGE_TOKEN: process.env.HG_EDGE_TOKEN,
};
process.env.TRUST_PROXY = "";
process.env.TRUSTED_PROXIES = "";
delete process.env.HG_CLUSTER;
delete process.env.HG_EDGE_TOKEN;

const httpModule = await import(pathToFileURL(HTTP_PATH).href);
const { createServer, clientIp, resolveClientIp, isPublicApiRead } = httpModule;

const origLog = console.log.bind(console);
const origError = console.error.bind(console);
function installLogSilencer() {
  console.log = (...args) => {
    if (typeof args[0] === "string" && args[0].trimStart().startsWith("{")) return;
    origLog(...args);
  };
  console.error = (...args) => {
    if (typeof args[0] === "string" && args[0].trimStart().startsWith("{")) return;
    origError(...args);
  };
}
function restoreLogs() {
  console.log = origLog;
  console.error = origError;
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    failures.push({ name, error });
    console.log("FAIL " + name + " :: " + String(error && error.message || error));
  }
}

// ---------- 本地回环 HTTP 工具 ----------
function request(port, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const finalHeaders = body !== null && headers["content-length"] === undefined
      ? { ...headers, "content-length": Buffer.byteLength(body) }
      : { ...headers };
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: finalHeaders, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON（静态资源/登录页/文件流） */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}
function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) return resolve();
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  });
}
const JSON_HEADERS = { "content-type": "application/json" };
function jsonBody(payload) { return JSON.stringify(payload === undefined ? {} : payload); }

// ---------- 宽松 stub：让被拒接口若绕过鉴权本会成功，从而证明 403 来自鉴权而非依赖缺失 ----------
const providerStub = {
  cacheStats: () => ({ entries: 0 }),
  clearCache: () => ({ cleared: 0 }),
  metrics: () => ({ upstream: { ok: true } }),
  stream: async () => { throw Object.assign(new Error("stub upstream stream unavailable"), { code: "UPSTREAM_ERROR" }); },
  quality: async () => ({}),
  resolveEpisode: async () => { throw Object.assign(new Error("stub upstream stream unavailable"), { code: "UPSTREAM_ERROR" }); },
};
const sourcesStub = {
  activeId: "builtin",
  list: () => ({ activeId: "builtin", active: "builtin", sources: [{ id: "builtin", name: "Builtin Stub", type: "builtin" }] }),
  get: (id) => ({ id, type: "builtin", name: "Builtin Stub" }),
  logs: (id) => [{ at: 1, msg: "stub log " + id }],
  install: async () => ({ id: "new-src", name: "New Stub", version: "1.0.0" }),
  setActive: (id) => ({ activeId: id, active: id }),
  checkAllUpdates: async () => ({ checked: 0, updates: [] }),
  checkUpdate: async () => ({ available: false }),
  setAutoUpdate: (id, enabled) => ({ id, autoUpdate: enabled }),
  remove: (id) => ({ removed: id }),
};
const catalogStub = {
  cacheStats: () => ({ entries: 0 }),
  clearCache: () => ({ cleared: 0 }),
  home: async (source, page) => ({ items: [], page, source: source || null }),
  recommend: async (page, audience) => ({ items: [], page, audience }),
  category: async (source, tid, page) => ({ items: [], tid, page, source: source || null }),
  search: async (source, keyword, page) => ({ items: [], keyword, page, source: source || null }),
  searchAll: async (keyword, page) => ({ items: [], keyword, page, all: true }),
  playFallback: async (source, { id, index }) => ({ items: [], id, index, source: source || null }),
  detail: async (source, id) => ({ id, source: source || null, episodes: [] }),
  play: async (source, { id, flag }) => ({ id, flag, source: source || null, url: "http://127.0.0.1/never-used" }),
  health: async (id, { deep }) => ({ id, ok: true, deep: Boolean(deep) }),
};
const usersStub = {
  healthCheck: () => ({ ok: true, kind: "stub" }),
  register: async (username) => ({ token: "session-token-stub", user: { id: "u1", username: username || "alice" } }),
  login: async (username) => ({ token: "session-token-stub", user: { id: "u1", username: username || "alice" } }),
  logout: (token) => ({ ok: true, revoked: Boolean(token) }),
  auth: (token) => (token === "session-ok" ? { id: "u1", username: "alice" } : null),
  deleteAccount: async () => ({ ok: true }),
  listHistory: () => [],
  putHistory: (id, body) => ({ ok: true, item: body }),
  clearHistory: () => ({ ok: true, cleared: 0 }),
  deleteHistory: () => ({ ok: true }),
  listFavorites: () => [],
  addFavorite: (id, body) => ({ ok: true, item: body }),
  removeFavorite: () => ({ ok: true }),
  listFollows: () => [],
  addFollow: (id, body) => ({ ok: true, item: body }),
  removeFollow: () => ({ ok: true }),
  touchFollow: () => ({ ok: true }),
  markFollowChecked: () => ({ ok: true }),
  getPrefs: () => ({ speed: 1 }),
  setPrefs: (id, body) => body,
};
const recommendStub = {
  forYou: async ({ user, seeds, audience }) => ({ items: [], personalized: Boolean(user), seeds: seeds || [], audience: audience || "all" }),
};
const monitorStub = {
  snapshot: () => ({ enabled: true, status: "ok", alerts: [] }),
  checkNow: async () => ({ ok: true, checked: 0, alerts: [] }),
};
const updaterStub = {
  updateInfo: () => ({ available: false, version: "", configured: true }),
  status: () => ({ configured: true, version: "0.0.0-test", available: false }),
  check: async () => ({ available: false }),
  startApply: () => ({ started: true }),
  startUploadedApply: async () => ({ started: true }),
  updateSettings: (body) => body,
  rollback: async () => ({ ok: true }),
  restoreFactory: async () => ({ ok: true }),
};
const downloadsStub = {
  list: async () => [{ id: "dl-1", status: "done" }],
  create: async (body) => ({ id: "dl-new", ...body }),
  getSettings: () => ({ dir: "stub-downloads" }),
  setSettings: async (body) => ({ ok: true, settings: body }),
  serveFile: (req, res, id, which) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("file:" + id + ":" + which);
  },
  get: async (id) => ({ id, status: "done" }),
  cancel: async (id) => ({ ok: true, id, status: "cancelled" }),
  retry: async (id) => ({ ok: true, id, status: "queued" }),
  remove: async (id) => ({ ok: true, removed: id }),
};
function serverOptions(token) {
  return {
    provider: providerStub, sources: sourcesStub, catalog: catalogStub, users: usersStub, monitor: monitorStub,
    recommend: recommendStub, webDir: WEB_DIR, token, version: "0.0.0-audit", maxStreams: 6,
    updater: updaterStub, downloads: downloadsStub,
  };
}

// ---------- 1) F03 纯函数：resolveClientIp（显式 options，不依赖进程环境） ----------
const resolveCases = [
  { name: "未启用 trustProxy 时忽略 XFF", remote: "127.0.0.1", xff: "203.0.113.9", options: { trustProxy: false, trustedProxies: "127.0.0.1" }, expect: "127.0.0.1" },
  { name: "对端是受信代理时取 XFF 客户端", remote: "127.0.0.1", xff: "203.0.113.9", options: { trustProxy: true, trustedProxies: "127.0.0.1" }, expect: "203.0.113.9" },
  { name: "对端不是受信代理时忽略整条 XFF", remote: "198.51.100.10", xff: "203.0.113.9", options: { trustProxy: true, trustedProxies: "127.0.0.1" }, expect: "198.51.100.10" },
  { name: "客户端伪造最左段 XFF 不被采信", remote: "10.0.0.5", xff: "1.2.3.4, 203.0.113.9", options: { trustProxy: true, trustedProxies: "10.0.0.0/8" }, expect: "203.0.113.9" },
  { name: "多跳受信代理链从右往左剥离", remote: "10.0.0.5", xff: "198.51.100.7, 203.0.113.9", options: { trustProxy: true, trustedProxies: "10.0.0.0/8,203.0.113.0/24" }, expect: "198.51.100.7" },
  { name: "整条 XFF 都是受信代理时取最左", remote: "10.0.0.5", xff: "10.1.2.3, 10.2.3.4", options: { trustProxy: true, trustedProxies: "10.0.0.0/8" }, expect: "10.1.2.3" },
  { name: "XFF 最右条目非法时回退对端", remote: "10.0.0.5", xff: "203.0.113.9, not-an-ip", options: { trustProxy: true, trustedProxies: "10.0.0.0/8" }, expect: "10.0.0.5" },
  { name: "trustProxy 开启但可信列表为空不采信 XFF", remote: "127.0.0.1", xff: "203.0.113.9", options: { trustProxy: true, trustedProxies: "" }, expect: "127.0.0.1" },
  { name: "IPv4-mapped 对端与 IPv6 客户端", remote: "::ffff:127.0.0.1", xff: "2001:db8::1", options: { trustProxy: true, trustedProxies: "127.0.0.1" }, expect: "2001:db8::1" },
  { name: "IPv6 回环受信代理", remote: "::1", xff: "2001:db8::2", options: { trustProxy: true, trustedProxies: "::1" }, expect: "2001:db8::2" },
  { name: "关闭 trustProxy 时 IPv4-mapped 对端规范化", remote: "::ffff:127.0.0.1", xff: "203.0.113.9", options: { trustProxy: false }, expect: "127.0.0.1" },
  { name: "空对端返回 unknown", remote: "", xff: "203.0.113.9", options: {}, expect: "unknown" },
];
for (const c of resolveCases) {
  await test("resolveClientIp: " + c.name, () => assert.equal(resolveClientIp(c.remote, c.xff, c.options), c.expect));
}

// ---------- 2) F03 clientIp：HG_CLUSTER 内部请求（默认未启用可信代理） ----------
const EDGE_TOKEN = "edge-secret-audit-9f3a2b7c";
const capture1 = http.createServer((req, res) => {
  const ip = clientIp(req);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ip }));
});
const capture2 = http.createServer((req, res) => {
  const ip = req._trustedClientIp;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ip }));
});
let serverNoToken = null;
let serverWithToken = null;
installLogSilencer();
try {
  const capPort = await listen(capture1);
  process.env.HG_CLUSTER = "1";
  process.env.HG_EDGE_TOKEN = EDGE_TOKEN;
  process.env.TRUST_PROXY = "";
  process.env.TRUSTED_PROXIES = "127.0.0.1,::1,203.0.113.5";
  const edgeIp = async (headers) => {
    const res = await request(capPort, "GET", "/internal", { headers });
    assert.equal(res.status, 200);
    return res.json.ip;
  };
  const validEdgeHeaders = (extra = {}) => ({ "x-hg-edge-token": EDGE_TOKEN, ...extra });

  await test("clientIp 集群: 未启用可信代理时返回边缘对端，忽略 XFF", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "203.0.113.9", "x-forwarded-for": "1.2.3.4" })), "203.0.113.9");
  });
  await test("clientIp 集群: 未启用可信代理时忽略多段 XFF 与 legacy 伪造", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "198.51.100.20", "x-hg-client-ip": "1.1.1.1", "x-forwarded-for": "1.2.3.4, 203.0.113.9" })), "198.51.100.20");
  });
  await test("clientIp 集群: x-hg-edge-peer 优先于旧 x-hg-client-ip", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "203.0.113.9", "x-hg-client-ip": "203.0.113.200" })), "203.0.113.9");
  });
  await test("clientIp 集群: 缺 x-hg-edge-peer 时兼容旧 x-hg-client-ip", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-client-ip": "203.0.113.77" })), "203.0.113.77");
  });
  await test("clientIp 集群: x-hg-edge-peer 非法时退回旧 x-hg-client-ip", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "not-an-ip", "x-hg-client-ip": "203.0.113.78" })), "203.0.113.78");
  });
  await test("clientIp 集群: 新头非法且旧头也非法/缺失时退回 socket 回环对端", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "evil", "x-hg-client-ip": "also-evil", "x-forwarded-for": "203.0.113.9" })), "127.0.0.1");
    assert.equal(await edgeIp(validEdgeHeaders({ "x-forwarded-for": "203.0.113.9" })), "127.0.0.1");
  });
  await test("clientIp 集群: IPv6 边缘对端原样返回", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "2001:db8::1", "x-forwarded-for": "1.2.3.4" })), "2001:db8::1");
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "[2001:db8::2]" })), "2001:db8::2");
  });
  await test("clientIp 集群: IPv4-mapped 边缘对端规范化", async () => {
    assert.equal(await edgeIp(validEdgeHeaders({ "x-hg-edge-peer": "::ffff:203.0.113.9" })), "203.0.113.9");
  });
  await test("clientIp 集群: 缺少内部 token 时忽略边缘头并退回 socket 对端", async () => {
    assert.equal(await edgeIp({ "x-hg-edge-peer": "203.0.113.9", "x-hg-client-ip": "203.0.113.77", "x-forwarded-for": "203.0.113.9" }), "127.0.0.1");
  });
  await test("clientIp 集群: 内部 token 等长但不匹配时拒绝", async () => {
    const wrongSameLength = EDGE_TOKEN.slice(0, -1) + (EDGE_TOKEN.endsWith("d") ? "e" : "d");
    assert.equal(wrongSameLength.length, EDGE_TOKEN.length);
    assert.equal(await edgeIp({ "x-hg-edge-token": wrongSameLength, "x-hg-edge-peer": "203.0.113.9" }), "127.0.0.1");
  });
  await test("clientIp 集群: 内部 token 前缀/后缀不同长度时拒绝", async () => {
    assert.equal(await edgeIp({ "x-hg-edge-token": EDGE_TOKEN + "x", "x-hg-edge-peer": "203.0.113.9" }), "127.0.0.1");
    assert.equal(await edgeIp({ "x-hg-edge-token": EDGE_TOKEN.slice(0, -1), "x-hg-edge-peer": "203.0.113.9" }), "127.0.0.1");
  });
  await test("clientIp 集群: HG_EDGE_TOKEN 为空时即使请求头也为空也拒绝", async () => {
    process.env.HG_EDGE_TOKEN = "";
    try {
      assert.equal(await edgeIp({ "x-hg-edge-token": "", "x-hg-edge-peer": "203.0.113.9" }), "127.0.0.1");
    } finally { process.env.HG_EDGE_TOKEN = EDGE_TOKEN; }
  });
  const fakeReq = (remoteAddress, headers) => ({ socket: { remoteAddress }, headers });
  await test("clientIp 集群: ::1 回环 socket 对端接受内部头", () => {
    assert.equal(clientIp(fakeReq("::1", validEdgeHeaders({ "x-hg-edge-peer": "203.0.113.9" }))), "203.0.113.9");
  });
  await test("clientIp 集群: ::ffff:127.0.0.1 规范化后按回环接受内部头", () => {
    assert.equal(clientIp(fakeReq("::ffff:127.0.0.1", validEdgeHeaders({ "x-hg-edge-peer": "203.0.113.9" }))), "203.0.113.9");
  });
  await test("clientIp 集群: 非回环 socket 对端即使 token 正确也不采信边缘头", () => {
    assert.equal(clientIp(fakeReq("198.51.100.55", validEdgeHeaders({ "x-hg-edge-peer": "203.0.113.9", "x-forwarded-for": "1.2.3.4" }))), "198.51.100.55");
    assert.equal(clientIp(fakeReq("10.0.0.5", validEdgeHeaders({ "x-hg-edge-peer": "203.0.113.9" }))), "10.0.0.5");
  });
  await test("clientIp: HG_CLUSTER 非 1 时即使 token 正确也不采信边缘头", () => {
    const headers = validEdgeHeaders({ "x-hg-edge-peer": "203.0.113.9", "x-forwarded-for": "1.2.3.4" });
    process.env.HG_CLUSTER = "0";
    try { assert.equal(clientIp(fakeReq("127.0.0.1", headers)), "127.0.0.1"); } finally { process.env.HG_CLUSTER = "1"; }
    delete process.env.HG_CLUSTER;
    assert.equal(clientIp(fakeReq("127.0.0.1", headers)), "127.0.0.1");
  });
  await test("clientIp: 非集群模式仅按 socket 对端与默认不信任 XFF 返回", () => {
    assert.equal(clientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "203.0.113.9", "x-hg-client-ip": "203.0.113.77" })), "127.0.0.1");
    assert.equal(clientIp(fakeReq("::ffff:198.51.100.7", { "x-forwarded-for": "203.0.113.9" })), "198.51.100.7");
  });

  // ---------- 3) F03 clientIp：启用 TRUST_PROXY 的独立模块实例（模块加载期读取 env） ----------
  process.env.TRUST_PROXY = "1";
  process.env.TRUSTED_PROXIES = "203.0.113.5,10.0.0.0/8";
  process.env.HG_CLUSTER = "1";
  process.env.HG_EDGE_TOKEN = EDGE_TOKEN;
  const trustedMod = await import(pathToFileURL(HTTP_PATH).href + "?audit_trust_proxy=1");
  capture2.removeAllListeners("request");
  capture2.on("request", (req, res) => {
    const ip = trustedMod.clientIp(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ip }));
  });
  const cap2Port = await listen(capture2);
  const trustedIp = async (headers) => {
    const res = await request(cap2Port, "GET", "/internal", { headers });
    assert.equal(res.status, 200);
    return res.json.ip;
  };
  await test("clientIp 可信代理: 反代在 TRUSTED_PROXIES 内时沿 XFF 得真实客户端", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-edge-peer": "203.0.113.5", "x-forwarded-for": "198.51.100.7" }), "198.51.100.7");
  });
  await test("clientIp 可信代理: 不采信客户端伪造的最左段 XFF", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-edge-peer": "203.0.113.5", "x-forwarded-for": "1.2.3.4, 198.51.100.7" }), "198.51.100.7");
  });
  await test("clientIp 可信代理: 多跳受信代理链从右往左解析", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-edge-peer": "203.0.113.5", "x-forwarded-for": "198.51.100.7, 10.1.2.3" }), "198.51.100.7");
  });
  await test("clientIp 可信代理: 边缘对端不在受信列表时忽略 XFF 返回边缘对端", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-edge-peer": "198.51.100.20", "x-forwarded-for": "1.2.3.4" }), "198.51.100.20");
  });
  await test("clientIp 可信代理: XFF 非法或为空时返回受信边缘对端", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-edge-peer": "203.0.113.5", "x-forwarded-for": "not-an-ip" }), "203.0.113.5");
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-edge-peer": "203.0.113.5" }), "203.0.113.5");
  });
  await test("clientIp 可信代理: 兼容旧 x-hg-client-ip 并继续解析 XFF", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-client-ip": "203.0.113.5", "x-forwarded-for": "198.51.100.7" }), "198.51.100.7");
  });
  await test("clientIp 可信代理: 边缘头 x-hg-client-ip 不能覆盖 x-hg-edge-peer", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": EDGE_TOKEN, "x-hg-edge-peer": "203.0.113.5", "x-hg-client-ip": "198.51.100.99", "x-forwarded-for": "198.51.100.7" }), "198.51.100.7");
  });
  await test("clientIp 可信代理: 内部 token 不匹配时忽略 XFF/边缘头并退回未受信回环 socket 对端", async () => {
    assert.equal(await trustedIp({ "x-hg-edge-token": "wrong-token", "x-hg-edge-peer": "203.0.113.5", "x-forwarded-for": "198.51.100.7" }), "127.0.0.1");
  });
  await test("resolveClientIp 默认 options 读取 TRUST_PROXY/TRUSTED_PROXIES 运行时 env", () => {
    assert.equal(trustedMod.resolveClientIp("203.0.113.5", "198.51.100.7"), "198.51.100.7");
    assert.equal(trustedMod.resolveClientIp("198.51.100.20", "1.2.3.4"), "198.51.100.20");
  });
  delete process.env.HG_CLUSTER;
  delete process.env.HG_EDGE_TOKEN;
  process.env.TRUST_PROXY = "";
  process.env.TRUSTED_PROXIES = "";

  // ---------- 4) F06 无 TOKEN：显式白名单放行、其余 /api 一律 403 PROTECTED ----------
  await test("isPublicApiRead: 仅 GET/HEAD 且命中显式白名单", () => {
    for (const p of ["/api/home", "/api/category", "/api/recommend", "/api/detail", "/api/search", "/api/play", "/api/play/fallback", "/api/media", "/api/hls", "/api/sources", "/api/stream/123", "/api/tc/123/1080p/index.m3u8"]) {
      assert.equal(isPublicApiRead("GET", p), true, "GET " + p);
      assert.equal(isPublicApiRead("HEAD", p), true, "HEAD " + p);
      assert.equal(isPublicApiRead("POST", p), false, "POST " + p);
    }
    for (const p of ["/api/metrics", "/api/update", "/api/alerts", "/api/prewarm", "/api/cache/clear", "/api/sources/builtin/log", "/api/sources/builtin/health", "/api/sources/active", "/api/auth/me", "/api/me/history", "/api/downloads", "/api/downloads/dl-1/file", "/api/unknown", "/api/streaming", "/api/tc", "/api/"]) {
      assert.equal(isPublicApiRead("GET", p), false, "GET " + p);
      assert.equal(isPublicApiRead("HEAD", p), false, "HEAD " + p);
    }
    assert.equal(isPublicApiRead("get", "/api/home"), false);
    assert.equal(isPublicApiRead("OPTIONS", "/api/home"), false);
  });

  serverNoToken = createServer(serverOptions(""));
  serverWithToken = createServer(serverOptions("audit-access-token-7f3a9c"));
  const portNo = await listen(serverNoToken);
  const portYes = await listen(serverWithToken);

  const blockedWrites = [
    ["POST", "/api/auth/register", { username: "alice", password: "pw" }],
    ["POST", "/api/auth/login", { username: "alice", password: "pw" }],
    ["POST", "/api/auth/logout", {}],
    ["DELETE", "/api/auth/me", { password: "pw" }],
    ["PUT", "/api/me/history", { source: "builtin", id: "1", title: "x" }],
    ["DELETE", "/api/me/history", {}],
    ["DELETE", "/api/me/history/builtin/1", {}],
    ["POST", "/api/me/favorites", { source: "builtin", id: "1" }],
    ["DELETE", "/api/me/favorites/builtin/1", {}],
    ["POST", "/api/me/follows", { source: "builtin", id: "1" }],
    ["DELETE", "/api/me/follows/builtin/1", {}],
    ["PUT", "/api/me/prefs", { speed: 2 }],
    ["POST", "/api/for-you", { seeds: [], audience: "all" }],
    ["POST", "/api/sources/import", { code: "", url: "https://example.invalid/src.js" }],
    ["POST", "/api/sources/active", { id: "builtin" }],
    ["POST", "/api/sources/check-updates", { force: true }],
    ["POST", "/api/sources/builtin/check-update", {}],
    ["POST", "/api/sources/builtin/auto-update", { enabled: true }],
    ["DELETE", "/api/sources/builtin", {}],
    ["POST", "/api/cache/clear", {}],
    ["POST", "/api/alerts/check", {}],
    ["POST", "/api/prewarm", { source: "builtin", id: "1" }],
    ["POST", "/api/downloads", { id: "1" }],
    ["POST", "/api/downloads/settings", { dir: "x" }],
    ["POST", "/api/downloads/dl-1/cancel", {}],
    ["POST", "/api/downloads/dl-1/retry", {}],
    ["DELETE", "/api/downloads/dl-1", {}],
    ["POST", "/api/update/check", {}],
    ["POST", "/api/update/apply", {}],
    ["POST", "/api/update/settings", {}],
    ["POST", "/api/update/rollback", {}],
    ["POST", "/api/update/factory-reset", { confirm: true }],
    ["POST", "/api/home", {}],
    ["PUT", "/api/home", {}],
    ["PATCH", "/api/home", {}],
    ["DELETE", "/api/sources", {}],
    ["POST", "/api/stream/123", {}],
    ["POST", "/api/unknown", {}],
  ];
  for (const [method, urlPath, payload] of blockedWrites) {
    await test("F06 无TOKEN 写拒绝: " + method + " " + urlPath, async () => {
      const res = await request(portNo, method, urlPath, { headers: JSON_HEADERS, body: jsonBody(payload) });
      assert.equal(res.status, 403, "status=" + res.status + " body=" + res.text);
      assert.equal(res.json && res.json.code, "PROTECTED", "code=" + (res.json && res.json.code));
      assert.match(String(res.json && res.json.error), /未设置 TOKEN/);
    });
  }
  await test("F06 无TOKEN 写拒绝: OPTIONS /api/home 默认拒绝", async () => {
    const res = await request(portNo, "OPTIONS", "/api/home");
    assert.equal(res.status, 403);
    assert.equal(res.json && res.json.code, "PROTECTED");
  });
  await test("F06 无TOKEN 写拒绝: POST /api/update/upload multipart", async () => {
    const res = await request(portNo, "POST", "/api/update/upload", {
      headers: { "content-type": "multipart/form-data; boundary=----hg-audit-boundary" },
      body: "------hg-audit-boundary--\r\n",
    });
    assert.equal(res.status, 403, "status=" + res.status + " body=" + res.text);
    assert.equal(res.json && res.json.code, "PROTECTED");
    assert.match(String(res.json && res.json.error), /未设置 TOKEN/);
  });

  const blockedReads = [
    "/api/metrics", "/api/metrics?x=1",
    "/api/alerts", "/api/alerts?x=1",
    "/api/update", "/api/update?x=1",
    "/api/downloads", "/api/downloads/settings", "/api/downloads/dl-1",
    "/api/downloads/dl-1/file", "/api/downloads/dl-1/file?x=1",
    "/api/downloads/dl-1/episodes/1", "/api/downloads/dl-1/episodes/1?at=abc",
    "/api/sources/builtin/log", "/api/sources/builtin/log?x=1",
    "/api/sources/builtin/health", "/api/sources/builtin/health?deep=1", "/api/sources/builtin/health?deep=1&x=1",
    "/api/sources/builtin", "/api/sources/", "/api/sources/import", "/api/sources/active",
    "/api/cache/clear", "/api/cache/clear?x=1", "/api/cache/anything",
    "/api/prewarm", "/api/prewarm?x=1",
    "/api/auth/me", "/api/auth/me?x=1", "/api/auth/anything",
    "/api/me/history", "/api/me/history?limit=10", "/api/me/favorites", "/api/me/follows", "/api/me/follows/updates", "/api/me/prefs", "/api/me/anything",
    "/api/unknown", "/api/unknown?x=1", "/api/", "/api/anything",
  ];
  for (const urlPath of blockedReads) {
    await test("F06 无TOKEN 敏感/管理/未知读拒绝: GET " + urlPath, async () => {
      const res = await request(portNo, "GET", urlPath);
      assert.equal(res.status, 403, "status=" + res.status + " body=" + res.text);
      assert.equal(res.json && res.json.code, "PROTECTED", "code=" + (res.json && res.json.code));
      assert.match(String(res.json && res.json.error), /未设置 TOKEN/);
    });
  }
  for (const urlPath of ["/api/metrics", "/api/sources/builtin/health?deep=1", "/api/auth/me", "/api/downloads/dl-1/file"]) {
    await test("F06 无TOKEN HEAD 敏感读拒绝: HEAD " + urlPath, async () => {
      const res = await request(portNo, "HEAD", urlPath);
      assert.equal(res.status, 403);
    });
  }

  const allowedReads = [
    "/health",
    "/api/home", "/api/home?page=1&source=builtin",
    "/api/category?tid=1",
    "/api/recommend?page=1&audience=female",
    "/api/detail?id=1",
    "/api/search?q=test", "/api/search?q=test&all=1",
    "/api/play?id=1",
    "/api/play/fallback?id=1",
    "/api/sources", "/api/sources?x=1",
    "/app.js", "/style.css", "/manifest.webmanifest", "/index.html",
  ];
  for (const urlPath of allowedReads) {
    await test("F06 无TOKEN 公开读放行: GET " + urlPath, async () => {
      const res = await request(portNo, "GET", urlPath);
      assert.equal(res.status, 200, "status=" + res.status + " body=" + res.text.slice(0, 200));
      if (urlPath === "/health") {
        assert.equal(res.json.tokenRequired, false);
        assert.equal(res.json.ok, true);
      }
      if (urlPath === "/api/sources" || urlPath === "/api/sources?x=1") {
        assert.equal(Array.isArray(res.json.sources), true);
        assert.equal(res.json.sources[0].id, "builtin");
      }
      if (urlPath === "/api/home") assert.equal(res.json.page, 1);
    });
  }
  for (const urlPath of ["/health", "/api/home", "/api/sources"]) {
    await test("F06 无TOKEN 公开读 HEAD 放行: HEAD " + urlPath, async () => {
      const res = await request(portNo, "HEAD", urlPath);
      assert.equal(res.status, 200);
    });
  }
  for (const [urlPath, code] of [
    ["/api/media", "BAD_INPUT"], ["/api/hls", "BAD_INPUT"],
    ["/api/category", "BAD_INPUT"], ["/api/search", "BAD_INPUT"], ["/api/detail", "BAD_INPUT"],
    ["/api/play", "BAD_INPUT"], ["/api/play/fallback", "BAD_INPUT"],
  ]) {
    await test("F06 无TOKEN 播放/目录读已进入 handler（缺参数 400 非 403）: GET " + urlPath, async () => {
      const res = await request(portNo, "GET", urlPath);
      assert.equal(res.status, 400, "status=" + res.status + " body=" + res.text);
      assert.equal(res.json && res.json.code, code);
    });
  }
  await test("F06 无TOKEN 公开播放流已进入 handler: GET /api/stream/123 非 403/PROTECTED", async () => {
    const res = await request(portNo, "GET", "/api/stream/123");
    assert.notEqual(res.status, 403, "body=" + res.text.slice(0, 200));
    assert.notEqual(res.json && res.json.code, "PROTECTED", "body=" + res.text.slice(0, 200));
    assert.notEqual(res.json && res.json.code, "TOKEN_REQUIRED", "body=" + res.text.slice(0, 200));
  });

  // 写请求 Content-Type / Origin 校验顺序保持原有行为（先于无 TOKEN 白名单拒绝）。
  await test("F06 顺序: 无TOKEN 写请求缺 Content-Type 仍先报 400 BAD_JSON", async () => {
    const res = await request(portNo, "POST", "/api/cache/clear", { body: "{}" });
    assert.equal(res.status, 400);
    assert.equal(res.json && res.json.code, "BAD_JSON");
    assert.match(String(res.json && res.json.error), /application\/json/);
  });
  await test("F06 顺序: 无TOKEN 写请求 text/plain 仍先报 400 BAD_JSON", async () => {
    const res = await request(portNo, "POST", "/api/auth/register", { headers: { "content-type": "text/plain" }, body: "{}" });
    assert.equal(res.status, 400);
    assert.equal(res.json && res.json.code, "BAD_JSON");
  });
  await test("F06 顺序: 无TOKEN 写请求跨站 Origin 仍先报跨站 403", async () => {
    const res = await request(portNo, "POST", "/api/cache/clear", { headers: { ...JSON_HEADERS, origin: "http://evil.example" }, body: "{}" });
    assert.equal(res.status, 403);
    assert.equal(res.json && res.json.code, "PROTECTED");
    assert.match(String(res.json && res.json.error), /跨站写请求已被拒绝/);
    assert.doesNotMatch(String(res.json && res.json.error), /未设置 TOKEN/);
  });
  await test("F06 顺序: 无TOKEN 写请求 Sec-Fetch-Site: cross-site 仍先报跨站 403", async () => {
    const res = await request(portNo, "POST", "/api/cache/clear", { headers: { ...JSON_HEADERS, "sec-fetch-site": "cross-site" }, body: "{}" });
    assert.equal(res.status, 403);
    assert.match(String(res.json && res.json.error), /跨站写请求已被拒绝/);
  });
  await test("F06 顺序: 无TOKEN 写请求跨站 Referer 仍先报跨站 403", async () => {
    const res = await request(portNo, "POST", "/api/cache/clear", { headers: { ...JSON_HEADERS, referer: "http://evil.example/page" }, body: "{}" });
    assert.equal(res.status, 403);
    assert.match(String(res.json && res.json.error), /跨站写请求已被拒绝/);
  });
  await test("F06 顺序: 无TOKEN 同源 Origin 通过来源校验后由白名单拒绝", async () => {
    const res = await request(portNo, "POST", "/api/cache/clear", { headers: { ...JSON_HEADERS, origin: "http://127.0.0.1:" + portNo }, body: "{}" });
    assert.equal(res.status, 403);
    assert.equal(res.json && res.json.code, "PROTECTED");
    assert.match(String(res.json && res.json.error), /未设置 TOKEN/);
  });
  await test("F06 顺序: 无TOKEN upload 非 multipart 仍先报 400 BAD_INPUT", async () => {
    const res = await request(portNo, "POST", "/api/update/upload", { headers: JSON_HEADERS, body: "{}" });
    assert.equal(res.status, 400);
    assert.equal(res.json && res.json.code, "BAD_INPUT");
    assert.match(String(res.json && res.json.error), /multipart\/form-data/);
  });
  await test("F06 顺序: 无TOKEN upload multipart 跨站 Origin 仍先报跨站 403", async () => {
    const res = await request(portNo, "POST", "/api/update/upload", {
      headers: { "content-type": "multipart/form-data; boundary=----hg-audit-boundary", origin: "http://evil.example" },
      body: "------hg-audit-boundary--\r\n",
    });
    assert.equal(res.status, 403);
    assert.equal(res.json && res.json.code, "PROTECTED");
    assert.match(String(res.json && res.json.error), /跨站写请求已被拒绝/);
  });

  // ---------- 5) TOKEN 正常模式：既有认证行为不变 ----------
  const AUTH = { authorization: "Bearer " + "audit-access-token-7f3a9c" };
  const USER_HEADERS = { ...AUTH, "x-auth-token": "session-ok" };
  await test("TOKEN 模式: GET /api/home 无口令 401 TOKEN_REQUIRED", async () => {
    const res = await request(portYes, "GET", "/api/home");
    assert.equal(res.status, 401);
    assert.equal(res.json && res.json.code, "TOKEN_REQUIRED");
  });
  await test("TOKEN 模式: GET /api/home 错误口令 401 TOKEN_REQUIRED", async () => {
    const res = await request(portYes, "GET", "/api/home", { headers: { authorization: "Bearer wrong-token" } });
    assert.equal(res.status, 401);
    assert.equal(res.json && res.json.code, "TOKEN_REQUIRED");
  });
  await test("TOKEN 模式: GET /api/home 正确 Bearer 200", async () => {
    const res = await request(portYes, "GET", "/api/home", { headers: AUTH });
    assert.equal(res.status, 200);
    assert.equal(res.json.page, 1);
  });
  await test("TOKEN 模式: GET /api/metrics 无口令 401，正确 Bearer 200", async () => {
    const noAuth = await request(portYes, "GET", "/api/metrics");
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json && noAuth.json.code, "TOKEN_REQUIRED");
    const ok = await request(portYes, "GET", "/api/metrics", { headers: AUTH });
    assert.equal(ok.status, 200, "body=" + ok.text.slice(0, 200));
    assert.equal(typeof ok.json.uptime, "number");
  });
  await test("TOKEN 模式: POST /api/cache/clear Bearer+JSON 200", async () => {
    const res = await request(portYes, "POST", "/api/cache/clear", { headers: { ...AUTH, ...JSON_HEADERS }, body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
  });
  await test("TOKEN 模式: POST /api/for-you Bearer+JSON 200", async () => {
    const res = await request(portYes, "POST", "/api/for-you", { headers: { ...AUTH, ...JSON_HEADERS }, body: jsonBody({ seeds: [], audience: "all" }) });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.items, []);
  });
  await test("TOKEN 模式: POST /api/auth/register Bearer+JSON 200", async () => {
    const res = await request(portYes, "POST", "/api/auth/register", { headers: { ...AUTH, ...JSON_HEADERS }, body: jsonBody({ username: "alice", password: "pw" }) });
    assert.equal(res.status, 200, "body=" + res.text.slice(0, 200));
    assert.equal(res.json.token, "session-token-stub");
    assert.equal(res.json.user.username, "alice");
  });
  await test("TOKEN 模式: POST /api/auth/login Bearer+JSON 200", async () => {
    const res = await request(portYes, "POST", "/api/auth/login", { headers: { ...AUTH, ...JSON_HEADERS }, body: jsonBody({ username: "alice", password: "pw" }) });
    assert.equal(res.status, 200);
    assert.equal(res.json.token, "session-token-stub");
  });
  await test("TOKEN 模式: GET /api/auth/me 带访问口令与账号会话 200", async () => {
    const res = await request(portYes, "GET", "/api/auth/me", { headers: USER_HEADERS });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.user, { id: "u1", username: "alice" });
  });
  await test("TOKEN 模式: GET /api/auth/me 只有访问口令无账号会话 401 UNAUTHORIZED", async () => {
    const res = await request(portYes, "GET", "/api/auth/me", { headers: AUTH });
    assert.equal(res.status, 401);
    assert.equal(res.json && res.json.code, "UNAUTHORIZED");
  });
  await test("TOKEN 模式: GET /api/auth/me 无访问口令 401 TOKEN_REQUIRED", async () => {
    const res = await request(portYes, "GET", "/api/auth/me");
    assert.equal(res.status, 401);
    assert.equal(res.json && res.json.code, "TOKEN_REQUIRED");
  });
  await test("TOKEN 模式: GET /api/me/history 与 /api/me/prefs 登录后 200", async () => {
    const history = await request(portYes, "GET", "/api/me/history", { headers: USER_HEADERS });
    assert.equal(history.status, 200);
    assert.deepEqual(history.json.items, []);
    const prefs = await request(portYes, "GET", "/api/me/prefs", { headers: USER_HEADERS });
    assert.equal(prefs.status, 200);
    assert.equal(prefs.json.prefs.speed, 1);
  });
  await test("TOKEN 模式: 源管理写/读 Bearer 200（stub 可成功，证明无TOKEN 403 来自鉴权）", async () => {
    const imported = await request(portYes, "POST", "/api/sources/import", { headers: { ...AUTH, ...JSON_HEADERS }, body: jsonBody({ code: "", url: "https://example.invalid/src.js" }) });
    assert.equal(imported.status, 200, "body=" + imported.text.slice(0, 200));
    assert.equal(imported.json.ok, true);
    assert.equal(imported.json.source.id, "new-src");
    const active = await request(portYes, "POST", "/api/sources/active", { headers: { ...AUTH, ...JSON_HEADERS }, body: jsonBody({ id: "builtin" }) });
    assert.equal(active.status, 200);
    assert.equal(active.json.ok, true);
    assert.equal(active.json.activeId, "builtin");
    const log = await request(portYes, "GET", "/api/sources/builtin/log", { headers: AUTH });
    assert.equal(log.status, 200);
    assert.match(log.json.log[0].msg, /builtin/);
    const health = await request(portYes, "GET", "/api/sources/builtin/health?deep=1", { headers: AUTH });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  });
  await test("TOKEN 模式: 下载文件/分集 Bearer 200（stub 可成功）", async () => {
    const file = await request(portYes, "GET", "/api/downloads/dl-1/file", { headers: AUTH });
    assert.equal(file.status, 200);
    assert.equal(file.text, "file:dl-1:merged");
    const ep = await request(portYes, "GET", "/api/downloads/dl-1/episodes/2", { headers: AUTH });
    assert.equal(ep.status, 200);
    assert.equal(ep.text, "file:dl-1:2");
  });
  await test("TOKEN 模式: 更新/告警状态 Bearer 200", async () => {
    const update = await request(portYes, "GET", "/api/update", { headers: AUTH });
    assert.equal(update.status, 200);
    assert.equal(update.json.configured, true);
    const alerts = await request(portYes, "GET", "/api/alerts", { headers: AUTH });
    assert.equal(alerts.status, 200);
    assert.equal(alerts.json.enabled, true);
  });
  await test("TOKEN 模式: /health 无需口令且 tokenRequired=true", async () => {
    const res = await request(portYes, "GET", "/health");
    assert.equal(res.status, 200);
    assert.equal(res.json.tokenRequired, true);
  });
  await test("TOKEN 模式: 公开静态资产免口令 200，页面外壳无口令返回登录页 401", async () => {
    const asset = await request(portYes, "GET", "/app.js");
    assert.equal(asset.status, 200);
    const page = await request(portYes, "GET", "/index.html");
    assert.equal(page.status, 401);
    assert.match(String(page.headers["content-type"]), /text\/html/);
    assert.match(page.text, /需要访问口令/);
  });
  await test("TOKEN 模式: GET 支持 ?at= 查询口令，写请求不接受查询口令", async () => {
    const read = await request(portYes, "GET", "/api/home?at=" + encodeURIComponent("audit-access-token-7f3a9c"));
    assert.equal(read.status, 200);
    const write = await request(portYes, "POST", "/api/cache/clear?at=" + encodeURIComponent("audit-access-token-7f3a9c"), { headers: JSON_HEADERS, body: "{}" });
    assert.equal(write.status, 401);
    assert.equal(write.json && write.json.code, "TOKEN_REQUIRED");
  });
} finally {
  await closeServer(capture1);
  await closeServer(capture2);
  await closeServer(serverNoToken);
  await closeServer(serverWithToken);
  restoreLogs();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

// ---------- 6) start.mjs：占位 TOKEN 在任何角色启动前拒绝；空 TOKEN 不被占位校验拦截 ----------
async function runStart({ token, role = "", appRootEmpty = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p7-audit-start-"));
  const env = { ...process.env };
  for (const key of ["HG_CLUSTER", "HG_EDGE_TOKEN", "TRUST_PROXY", "TRUSTED_PROXIES", "UPDATE_FACTORY_DIR", "HG_APP_ROOT", "HG_ROLE", "TOKEN"]) delete env[key];
  env.DATA_DIR = dir;
  env.WEB_CONCURRENCY = "1";
  if (token !== undefined) env.TOKEN = token;
  if (role) env.HG_ROLE = role;
  if (appRootEmpty) env.HG_APP_ROOT = dir;
  let entries = [];
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [START_PATH], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
      }, 15000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr, timedOut }); });
    });
    entries = fs.readdirSync(dir);
    return { ...result, dataEntries: entries };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const placeholderCases = [
  { token: "CHANGE_ME_ACCESS_TOKEN", role: "" },
  { token: "CHANGE_ME_ACCESS_TOKEN", role: "read" },
  { token: "CHANGE_ME_ACCESS_TOKEN", role: "backend" },
  { token: " change_me_access_token ", role: "" },
  { token: "CHANGE_ME", role: "" },
  { token: "CHANGE_ME_TOKEN", role: "read" },
  { token: "REPLACE_ME", role: "" },
  { token: "REPLACE_ME_TOKEN", role: "read" },
  { token: "CHANGE_ME_ACCESS_TOKEN_2", role: "" },
];
for (const c of placeholderCases) {
  await test("start.mjs 拒绝占位 TOKEN: " + JSON.stringify(c.token) + " role=" + (c.role || "default"), async () => {
    const res = await runStart({ token: c.token, role: c.role });
    assert.equal(res.timedOut, false, "子进程超时未退出");
    assert.equal(res.status, 1, "exit=" + res.status + " stderr=" + res.stderr);
    assert.equal(res.signal, null);
    assert.match(res.stderr, /token_placeholder_rejected/);
    assert.match(res.stderr, /CHANGE_ME_ACCESS_TOKEN/);
    assert.match(res.stderr, /TOKEN/);
    assert.equal(res.stdout.trim(), "", "占位拒绝前不应打印启动日志");
    assert.deepEqual(res.dataEntries, [], "占位拒绝不应在 DATA_DIR 产生副作用");
  });
}

const guardPassCases = [
  { token: undefined, label: "未设置 TOKEN" },
  { token: "", label: "空字符串 TOKEN" },
  { token: "   ", label: "纯空白 TOKEN" },
  { token: "audit-real-token-9f8e7d6c", label: "随机真实口令" },
];
for (const c of guardPassCases) {
  await test("start.mjs 占位校验放行（不误报占位）: " + c.label, async () => {
    // 用 read 角色 + 空 HG_APP_ROOT 让启动在占位校验之后快速因缺少 read-worker.mjs 失败，不绑定端口、不启动服务。
    const res = await runStart({ token: c.token, role: "read", appRootEmpty: true });
    assert.equal(res.timedOut, false, "子进程超时未退出");
    assert.equal(res.signal, null);
    assert.doesNotMatch(res.stderr, /token_placeholder_rejected/);
    assert.doesNotMatch(res.stdout, /token_placeholder_rejected/);
    assert.match(res.stderr, /ERR_MODULE_NOT_FOUND|Cannot find module/);
  });
}

console.log("p7-audit-auth: " + passed + " passed, " + failures.length + " failed");
if (failures.length) process.exit(1);
