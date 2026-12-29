#!/usr/bin/env node
// p9-subscriptions.mjs — issue #49 订阅新季后端/存储专项回归（本地临时 SQLite + 回环随机端口，不联网）。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const { openDb } = await import(pathToFileURL(path.join(APP_ROOT, "server", "db.mjs")).href);
const { UserStore } = await import(pathToFileURL(path.join(APP_ROOT, "server", "users.mjs")).href);
const { createServer } = await import(pathToFileURL(path.join(APP_ROOT, "server", "http.mjs")).href);

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    failures.push({ name, error });
    console.log("FAIL " + name + " :: " + String((error && error.stack) || error));
  }
}
function eq(actual, expected, message) { assert.deepEqual(actual, expected, message); }
function ok(value, message) { assert.ok(value, message); }

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p9-"));
  const db = openDb(dir);
  const store = new UserStore(db);
  return {
    dir, db, store,
    cleanup() {
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
const ACCESS_TOKEN = "p9-access-token";
function request(port, method, urlPath, { token = "", body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { authorization: "Bearer " + ACCESS_TOKEN };
    if (token) headers["x-auth-token"] = token;
    let payload = null;
    if (body !== null) {
      payload = JSON.stringify(body);
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}
async function closeServer(server) {
  await new Promise((resolve) => {
    if (!server || !server.listening) return resolve();
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  });
}
function makeCatalog(details) {
  const calls = [];
  return {
    calls,
    async detail(source, id) {
      calls.push({ source, id: String(id) });
      const fixture = details.get(String(id));
      if (!fixture) throw Object.assign(new Error("剧集不存在"), { code: "NOT_FOUND" });
      if (fixture instanceof Error) throw fixture;
      return fixture;
    },
  };
}
async function startServer(store, catalog) {
  const server = createServer({
    provider: { metrics: () => ({}) },
    sources: { activeId: "hongguo", list: () => ({ activeId: "hongguo", sources: [{ id: "hongguo" }] }) },
    catalog, users: store, webDir: path.join(APP_ROOT, "web"), token: ACCESS_TOKEN, version: "0.0.0-p9",
  });
  const port = await listen(server);
  return { server, port };
}
function seriesA(season3Playable) {
  return {
    source: "hongguo", id: "1002", title: "多季剧", cover: "cover2",
    episodes: [{ id: "e1" }, { id: "e2" }],
    seasons: [
      { id: "1001", season: 1, title: "第一季", episodes: 10, playable: true, current: false, cover: "c1" },
      { id: "1002", season: 2, title: "第二季", episodes: 2, playable: true, current: true, cover: "c2" },
      { id: "1003", season: 3, title: "第三季", episodes: season3Playable ? 12 : 0, playable: !!season3Playable, current: false, cover: "c3" },
    ],
  };
}
function seriesB(withSeason2) {
  return {
    source: "hongguo", id: "2001", title: "系列B", cover: "coverB", episodes: [{ id: "b1" }],
    seasons: [
      { id: "2001", season: 1, title: "第一季", episodes: 1, playable: true, current: true, cover: "b1c" },
      ...(withSeason2 ? [{ id: "2002", season: 2, title: "第二季", episodes: 6, playable: true, current: false, cover: "b2c" }] : []),
    ],
  };
}

await test("存储：v3 迁移建表、账号删除级联清理订阅与通知", async () => {
  const t = makeStore();
  try {
    eq(t.db.prepare("PRAGMA user_version").get().user_version, 4, "user_version 升到 4（v3 订阅表之后追加 v4 红果账号连接表）");
    const tables = t.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    ok(tables.includes("subscriptions") && tables.includes("subscription_notices"), "订阅与通知表已创建");
    const a = await t.store.register("alice", "secret1");
    const b = await t.store.register("bob", "secret2");
    t.store.addSubscription(a.user.id, { source: "hongguo", key: "s1", anchorId: "s1", title: "剧A", cover: "c", lastSeason: 1, lastSeasonId: "s1" });
    eq(t.store.listSubscriptions(a.user.id)[0].lastSeason, 1, "订阅基线保存为当前最高可播季");
    t.store.addSubscription(a.user.id, { source: "hongguo", key: "s1", anchorId: "s1", title: "剧A2", cover: "c2", lastSeason: 3, lastSeasonId: "s3" });
    eq(t.store.listSubscriptions(a.user.id).length, 1, "重复订阅保持一条记录");
    eq(t.store.listSubscriptions(a.user.id)[0].lastSeason, 3, "重复订阅不会把基线降回去");
    eq(t.store.listSubscriptions(a.user.id)[0].title, "剧A2", "重复订阅更新标题");
    const inserted = t.store.recordSubscriptionNotices(a.user.id, "hongguo", "s1", [
      { title: "剧A2", cover: "c3", season: 4, seasonId: "s4", seasonTitle: "第四季", episodes: 8 },
      { title: "剧A2", cover: "c5", season: 5, seasonId: "s5", seasonTitle: "第五季", episodes: 9 },
    ], 5, "s5");
    eq(inserted.map((n) => n.season), [4, 5], "新季写入通知");
    eq(t.store.listSubscriptions(a.user.id)[0].lastSeason, 5, "检查后基线推进到最高可播季");
    eq(t.store.unreadSubscriptionCount(a.user.id), 2, "未读计数为 2");
    eq(t.store.recordSubscriptionNotices(a.user.id, "hongguo", "s1", [
      { title: "剧A2", cover: "c5", season: 5, seasonId: "s5", seasonTitle: "第五季", episodes: 9 },
    ], 5, "s5").length, 0, "同一季通知唯一，重复检查不重复写入");
    t.store.addSubscription(b.user.id, { source: "hongguo", key: "s1", anchorId: "s1", title: "剧A", lastSeason: 1 });
    eq(t.store.listSubscriptions(b.user.id).length, 1, "其它账号的订阅互不影响");
    t.store.markSubscriptionNoticesRead(a.user.id);
    eq(t.store.unreadSubscriptionCount(a.user.id), 0, "标记已读后未读归零");
    ok(t.store.listSubscriptionNotices(a.user.id).every((n) => n.readAt > 0), "通知保留并带已读时间");
    t.store.removeSubscription(a.user.id, "hongguo", "s1");
    eq(t.store.listSubscriptions(a.user.id).length, 0, "取消订阅删除订阅行");
    eq(t.store.listSubscriptionNotices(a.user.id).length, 0, "取消订阅同时删除该系列通知");
    eq(t.store.listSubscriptions(b.user.id).length, 1, "取消订阅不影响其它账号");
    t.store.addSubscription(a.user.id, { source: "hongguo", key: "s9", anchorId: "s9", title: "剧Z", lastSeason: 1 });
    t.store.recordSubscriptionNotices(a.user.id, "hongguo", "s9", [
      { title: "剧Z", season: 2, seasonId: "s92", episodes: 3 },
    ], 2, "s92");
    await t.store.deleteAccount(a.user.id, "secret1");
    eq(t.store.listSubscriptions(a.user.id).length, 0, "删除账号级联清理订阅");
    eq(t.store.listSubscriptionNotices(a.user.id).length, 0, "删除账号级联清理通知");
    eq(t.store.listSubscriptions(b.user.id).length, 1, "删除账号不影响其它账号订阅");
  } finally { t.cleanup(); }
});

await test("HTTP：订阅基线取最高可播季、待上线不提醒、新季上线提醒一次并可已读/取消", async () => {
  const t = makeStore();
  let srv = null;
  try {
    const a = await t.store.register("alice", "secret1");
    const token = a.token;
    const details = new Map([["1002", seriesA(false)], ["1001", seriesA(false)]]);
    const catalog = makeCatalog(details);
    srv = await startServer(t.store, catalog);
    let res = await request(srv.port, "GET", "/api/me/subscriptions");
    eq(res.status, 401, "未登录不能读取订阅");
    res = await request(srv.port, "GET", "/api/me/subscriptions/updates");
    eq(res.status, 401, "未登录不能检查订阅");

    res = await request(srv.port, "POST", "/api/me/subscriptions", { token, body: { source: "hongguo", id: "1002", title: "客户端标题", cover: "客户端封面" } });
    eq(res.status, 200, "订阅成功");
    eq(res.json.item.key, "1001", "从第二季订阅也使用最低可播季 id 作为系列锚点");
    eq(res.json.item.anchorId, "1001", "保存季表查询锚点");
    eq(res.json.item.lastSeason, 2, "基线是当前最高可播季（第二季），忽略待上线第三季");
    eq(res.json.item.title, "多季剧", "标题以详情为准");

    res = await request(srv.port, "GET", "/api/me/subscriptions", { token });
    eq(res.status, 200, "读取订阅列表");
    eq(res.json.items.length, 1, "列表有一条订阅");
    eq(res.json.notices.length, 0, "初始没有通知");
    eq(res.json.unread, 0, "初始未读 0");

    res = await request(srv.port, "GET", "/api/me/subscriptions/updates?force=1", { token });
    eq(res.status, 200, "首次立即检查成功");
    eq(res.json.updates.length, 0, "只有待上线季不产生提醒");
    eq(res.json.items[0].lastSeason, 2, "基线不被待上线季推进");
    ok(res.json.items[0].lastChecked > 0, "检查时间已记录");
    res = await request(srv.port, "GET", "/api/me/subscriptions/updates?force=1", { token });
    eq(res.status, 429, "立即检查有 60 秒冷却");
    eq(res.json.code, "RATE_LIMITED", "冷却返回 RATE_LIMITED");

    details.set("1002", seriesA(true));
    details.set("1001", seriesA(true)); // 任一季 id 的官方季表都返回整个系列的最新状态
    await closeServer(srv.server);
    srv = await startServer(t.store, catalog);
    res = await request(srv.port, "GET", "/api/me/subscriptions/updates?force=1", { token });
    eq(res.status, 200, "新季可播后检查成功");
    eq(res.json.updates.length, 1, "第三季上线产生一条提醒");
    eq(res.json.updates[0].season, 3, "提醒季号为 3");
    eq(res.json.updates[0].seasonId, "1003", "提醒带新季 id");
    eq(res.json.updates[0].episodes, 12, "提醒带集数");
    eq(res.json.items[0].lastSeason, 3, "基线推进到第三季");
    eq(res.json.items[0].lastSeasonId, "1003", "记录最新季 id");
    eq(res.json.unread, 1, "未读数为 1");
    eq(catalog.calls[catalog.calls.length - 1].id, "1001", "检查始终通过系列锚点拉季表");

    await closeServer(srv.server);
    srv = await startServer(t.store, catalog);
    res = await request(srv.port, "GET", "/api/me/subscriptions/updates?force=1", { token });
    eq(res.json.updates.length, 0, "再次检查同一季不重复提醒");
    eq(res.json.notices.length, 1, "通知仍只有一条");
    eq(res.json.unread, 1, "未读保持 1 直到已读");

    res = await request(srv.port, "POST", "/api/me/subscriptions/read", { token, body: {} });
    eq(res.status, 200, "标记已读成功");
    eq(res.json.unread, 0, "已读后未读归零");
    res = await request(srv.port, "GET", "/api/me/subscriptions", { token });
    ok(res.json.notices[0].readAt > 0, "通知保留并标记已读");
    eq(res.json.unread, 0, "列表未读为 0");

    res = await request(srv.port, "DELETE", "/api/me/subscriptions/hongguo/1001", { token, body: {} });
    eq(res.status, 200, "取消订阅成功");
    res = await request(srv.port, "GET", "/api/me/subscriptions", { token });
    eq(res.json.items.length, 0, "取消后订阅列表为空");
    eq(res.json.notices.length, 0, "取消后通知清空");
  } finally {
    if (srv) await closeServer(srv.server);
    t.cleanup();
  }
});

await test("HTTP：上游失败不误报/不降基线，恢复后仍能发现新季", async () => {
  const t = makeStore();
  let srv = null;
  try {
    const a = await t.store.register("alice", "secret1");
    const token = a.token;
    const details = new Map([["2001", seriesB(false)]]);
    const catalog = makeCatalog(details);
    srv = await startServer(t.store, catalog);
    let res = await request(srv.port, "POST", "/api/me/subscriptions", { token, body: { source: "hongguo", id: "2001" } });
    eq(res.status, 200, "订阅单季剧成功");
    eq(res.json.item.lastSeason, 1, "单季基线为第 1 季");

    details.set("2001", new Error("upstream down"));
    await closeServer(srv.server);
    srv = await startServer(t.store, catalog);
    res = await request(srv.port, "GET", "/api/me/subscriptions/updates?force=1", { token });
    eq(res.status, 200, "上游失败时检查接口不报 500");
    eq(res.json.updates.length, 0, "上游失败不产生误报");
    eq(res.json.items[0].lastSeason, 1, "上游失败不降低基线");
    ok(res.json.items[0].lastChecked > 0, "失败也记录检查时间避免反复打上游");

    details.set("2001", seriesB(true));
    await closeServer(srv.server);
    srv = await startServer(t.store, catalog);
    res = await request(srv.port, "GET", "/api/me/subscriptions/updates?force=1", { token });
    eq(res.json.updates.length, 1, "上游恢复后发现第二季上线");
    eq(res.json.updates[0].season, 2, "新季为第 2 季");
    eq(res.json.items[0].lastSeason, 2, "基线推进到第 2 季");
  } finally {
    if (srv) await closeServer(srv.server);
    t.cleanup();
  }
});

if (failures.length) {
  console.error("FAIL p9-subscriptions: " + failures.length + " failed, " + passed + " passed");
  process.exit(1);
}
console.log("PASS p9-subscriptions: " + passed + " tests");
