#!/usr/bin/env node
// 红果账号同步引擎离线回归：真实 UserStore + 内存假上游客户端。不联网。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../db.mjs";
import { UserStore } from "../users.mjs";
import { createHongguoSync, SYNC_TOLERANCE_MS } from "../account-sync.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
function ok(value, msg) { assert.ok(value, msg); passed++; }
function eq(actual, expected, msg) { assert.deepEqual(actual, expected, msg); passed++; }

function makeStore(connections) {
  // 与真实 AccountStore 同契约：连接有唯一代次，updateSyncState 只有代次匹配时才落库。
  let seq = 0;
  const map = new Map(Object.entries(connections).map(([id, c]) => [String(id), { ...structuredClone(c), connectionId: c.connectionId || ("test-connection-" + id + "-" + (++seq)) }]));
  return {
    map,
    async getConnection(userId) { const c = map.get(String(userId)); return c ? structuredClone(c) : null; },
    getConnectionId(userId) { const c = map.get(String(userId)); return c ? c.connectionId : null; },
    async updateSyncState(userId, patch, options = {}) {
      const c = map.get(String(userId));
      if (!c || !options || options.expectedConnectionId !== c.connectionId) return null;
      if ("syncState" in patch) c.syncState = structuredClone(patch.syncState);
      if ("lastSyncAt" in patch) c.lastSyncAt = patch.lastSyncAt;
      if ("lastError" in patch) c.lastError = patch.lastError;
      if ("summary" in patch) c.summary = structuredClone(patch.summary);
      return { connected: true, account: { name: "", avatarUrl: "" }, connectedAt: null, lastSyncAt: c.lastSyncAt ?? null, lastError: c.lastError ?? null, summary: c.summary ?? null };
    },
  };
}

function makeClient({ history = [], favorites = [], pageSize = 100, nowMs = () => 1800000000000 } = {}) {
  const options = { pageSize, nowMs };
  const calls = { uploadHistory: [], setFavorite: [], readHistory: 0, readFavorites: 0 };
  const cloud = {
    history: history.map((x) => ({ ...x })),
    favorites: new Map(favorites.map((x) => [String(x.id), { ...x }])),
  };
  let cooldownOnce = false;
  const client = {
    calls, cloud, options,
    async readHistory(session, { offset = 0, limit = 100 } = {}) {
      calls.readHistory++;
      if (options.historyReadError) throw options.historyReadError;
      if (options.onReadHistory) await options.onReadHistory(offset);
      const start = Math.max(0, Math.floor(offset));
      const end = Math.min(cloud.history.length, start + options.pageSize);
      return { items: cloud.history.slice(start, end).map((x) => ({ ...x })), hasMore: end < cloud.history.length, nextOffset: end };
    },
    async uploadHistory(session, item) {
      calls.uploadHistory.push({ session: { ...session }, item: { ...item } });
      if (options.onUpload) await options.onUpload(item);
      if (options.uploadError && options.uploadError(item)) throw options.uploadError(item);
      if (options.uploadCooldownOnce && !cooldownOnce) {
        cooldownOnce = true;
        throw Object.assign(new Error("limited"), { code: "HG_COOLDOWN", cooldownSeconds: 5, secret: "must-not-leak" });
      }
      if (options.uploadFailIds && options.uploadFailIds.includes(item.id)) throw new Error("upstream raw body with cookie=SECRET");
      const at = options.nowMs();
      const idx = cloud.history.findIndex((x) => String(x.id) === item.id);
      const row = { id: item.id, idx1: item.idx1, count: item.count, episodeId: item.episodeId, title: item.title, cover: item.cover, posMs: item.posMs, durMs: item.durMs, updatedAt: at };
      if (idx >= 0) cloud.history[idx] = row; else cloud.history.push(row);
      return { ok: true, progressOk: options.progressOk ? options.progressOk(item) : true };
    },
    async readFavorites(session) {
      calls.readFavorites++;
      if (options.failReadFavorites) throw Object.assign(new Error("cookie=SECRET"), { code: "FAVORITES_READ_FAILED" });
      if (options.beforeReadFavorites) await options.beforeReadFavorites();
      return { items: [...cloud.favorites.values()].map((x) => ({ ...x })), complete: true };
    },
    async setFavorite(session, id, add) {
      calls.setFavorite.push({ session: { ...session }, id: String(id), add });
      if (options.onSetFavorite) await options.onSetFavorite(id, add);
      if (options.failFavoriteWrites) throw Object.assign(new Error("cookie=SECRET"), { code: "FAVORITES_WRITE_FAILED" });
      if (add) {
        if (options.blockAdds) return { ok: true };
        if (!cloud.favorites.has(String(id))) cloud.favorites.set(String(id), { id: String(id), title: "云端 " + id, cover: "", count: 1, collectTimeMs: 1700000000000 });
      } else {
        if (options.blockRemovals) return { ok: true };
        cloud.favorites.delete(String(id));
      }
      return { ok: true };
    },
  };
  return client;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hg-account-sync-"));
const db = openDb(tmp);
const users = new UserStore(db);
const reg = await users.register("sync_tester", "correct-horse-123");
const uid = reg.user.id;

async function resetUser() {
  for (const row of users.listFavorites(uid)) users.removeFavorite(uid, row.source, row.id);
  users.clearHistory(uid);
}
function hist(client, kind, id, at, extra = {}) {
  const base = kind === "hongguo"
    ? { source: "hongguo", id: String(id), title: "本地 " + id, cover: "local-cover", lineIdx: 0, lineName: "红果", epIdx: 0, epName: "第1集", pos: 1, dur: 60, at, ...extra }
    : { source: kind, id: String(id), title: "其他源", cover: "", lineIdx: 0, lineName: "", epIdx: 0, epName: "", pos: 1, dur: 60, at, ...extra };
  users.putHistory(uid, base);
}
function fav(source, id, extra = {}) { users.addFavorite(uid, { source, id: String(id), title: "本地 " + id, cover: "", remarks: "", ...extra }); }

// ---------- 1. 历史时间合并 + 映射 + 多分页 + 其他源/非法 id 隔离 ----------
{
  await resetUser();
  const NOW = 1800000000000;
  hist(makeClient(), "qimao", "300", 1700000000000, { pos: 999 });
  hist(makeClient(), "hongguo", "100", 1700000030000, { epIdx: 0, pos: 42, dur: 120 });
  hist(makeClient(), "hongguo", "300", 1700000000000, { epIdx: 0, pos: 1, dur: 60 });
  hist(makeClient(), "hongguo", "400", 1700000100000, { epIdx: 4, pos: 9, dur: 70 });
  hist(makeClient(), "hongguo", "500", 1700000019000, { epIdx: 1, pos: 3, dur: 60 });
  hist(makeClient(), "hongguo", "abc", 1700000010000);
  hist(makeClient(), "hongguo", "1234567890123456789012345", 1700000010000);
  const cloudRows = [
    { id: "200", idx1: 3, count: 30, title: "云端 200", cover: "c200", posMs: 12123, durMs: 60000, updatedAt: 1700000007000 },
    { id: "300", idx1: 2, count: 20, title: "云端 300", cover: "c300", posMs: 5000, durMs: 60000, updatedAt: 1700000005000 },
    { id: "400", idx1: 5, count: 10, episodeId: "400001", title: "云端 400", cover: "c400", posMs: 9000, durMs: 70000, updatedAt: 1700000000000 },
    { id: "500", idx1: 2, count: 10, title: "云端 500", cover: "c500", posMs: 2000, durMs: 60000, updatedAt: 1700000020000 },
    { id: "bad-id", idx1: 1, count: 1, title: "ignore", posMs: 0, durMs: 0, updatedAt: 1700000007000 },
    { id: "900", idx1: 1, count: 5, title: "云端 900", cover: "c900", posMs: 0, durMs: 0, updatedAt: 1700000007000 },
  ];
  const client = makeClient({ history: cloudRows, pageSize: 2 });
  const store = makeStore({ [uid]: { cookie: "COOKIE_A", token: "TOKEN_A", syncState: null } });
  const sync = createHongguoSync({ store, users, client, now: () => NOW, sleep: async () => {} });
  const r = await sync.sync(uid);
  ok(r.ok, "首次同步成功");
  eq(r.summary.history.uploaded, 2, "仅本地上传 1 条 + 本地较新上传 1 条");
  eq(r.summary.history.imported, 3, "仅云端 2 条 + 云端较新 1 条（含翻页）");
  eq(r.summary.history.unchanged, 1, "2 秒容差内不动");
  eq(r.summary.history.failed, 0, "无历史失败");
  eq(r.summary.history.local, 4, "只统计 hongguo 合法 id");
  eq(r.summary.history.cloud, 5, "云端合法 id 全部翻页读取");
  eq(client.calls.uploadHistory.map((x) => x.item.id), ["100", "400"], "按 id 排序上传");
  const up100 = client.calls.uploadHistory[0].item;
  eq([up100.idx1, up100.posMs, up100.durMs, up100.updatedAt], [1, 42000, 120000, 1700000030000], "本地秒/0基映射毫秒/1基");
  const up400 = client.calls.uploadHistory[1].item;
  eq([up400.idx1, up400.count, up400.episodeId, up400.posMs, up400.durMs, up400.updatedAt], [5, 10, "400001", 9000, 70000, 1700000100000], "上传使用云端总集数/分集 id 并写本地新进度");
  eq(client.calls.uploadHistory[0].session, { cookie: "COOKIE_A", token: "TOKEN_A" }, "session 仅传凭据给客户端");
  eq(client.calls.readHistory >= 3, true, "分页读取多次");
  let rows = users.listHistory(uid, 200);
  const by = (source, id) => rows.find((x) => x.source === source && x.id === id);
  eq([by("hongguo", "200").epIdx, by("hongguo", "200").pos, by("hongguo", "200").dur, by("hongguo", "200").at], [2, 12.123, 60, 1700000007000], "仅云端历史导入");
  eq([by("hongguo", "300").epIdx, by("hongguo", "300").pos], [1, 5], "云端较新覆盖本地进度");
  eq(by("hongguo", "500").pos, 3, "容差内保留本地");
  eq([by("qimao", "300").title, by("qimao", "300").pos], ["其他源", 999], "其他源同 id 不受影响");
  eq(by("hongguo", "abc").pos, 1, "本地已有非法 id 保持原样，不参与合并且不被误删");
  ok(!client.calls.uploadHistory.some((x) => x.item.id === "abc" || x.item.id.length > 24), "非法/超长 id 不上传");
  ok(!rows.some((x) => x.id === "bad-id"), "云端非法 id 不导入");
  ok(by("hongguo", "1234567890123456789012345") !== undefined, "本地超长 id 保持原样但不参与同步");
  eq(store.map.get(String(uid)).summary.history.uploaded, 2, "摘要持久化");
  eq(store.map.get(String(uid)).lastError, null, "成功时清空 lastError");

  // 官方删除某条，引擎不传播删除，下一次会重新上传（云端漂移以历史进度合并而非删除语义处理）。
  client.cloud.history = client.cloud.history.filter((x) => x.id !== "300");
  client.calls.uploadHistory.length = 0;
  const r2 = await sync.sync(uid);
  ok(r2.ok, "第二次同步成功");
  ok(client.calls.uploadHistory.some((x) => x.item.id === "300"), "云端缺失不导致本地被删，反而按本地进度上传");
  ok(users.listHistory(uid, 200).some((x) => x.source === "hongguo" && x.id === "300"), "本地记录仍存在");
  // 本地删除，下一次云端仍存在会被重新导入（不传播删除）。
  users.deleteHistory(uid, "hongguo", "200");
  await sync.sync(uid);
  ok(users.listHistory(uid, 200).some((x) => x.source === "hongguo" && x.id === "200"), "本地删除不传到官方，下一轮从云端重新导入");
  eq(SYNC_TOLERANCE_MS, 2000, "容差为 2 秒");
}

// ---------- 2. 收藏首次并集、元数据补齐、基线后双向取消、重复同步幂等 ----------
{
  await resetUser();
  fav("qimao", "1", { title: "其他源收藏" });
  fav("hongguo", "1", { title: "本地 1", cover: "l1" });
  fav("hongguo", "2", { title: "", cover: "", remarks: "我的备注" });
  const client = makeClient({ favorites: [
    { id: "2", title: "云端 2", cover: "c2", count: 12, collectTimeMs: 1700000000000 },
    { id: "3", title: "云端 3", cover: "c3", count: 9, collectTimeMs: 1700000000000 },
    { id: "not-numeric", title: "x", cover: "", count: 1, collectTimeMs: 0 },
  ] });
  const store = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sleeps = [];
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async (ms) => { sleeps.push(ms); } });
  const r = await sync.sync(uid);
  ok(r.ok, "收藏首次并集成功");
  eq([r.summary.favorites.addedRemote, r.summary.favorites.addedLocal, r.summary.favorites.unchanged], [1, 1, 1], "本地新增上云、云端新增导入、双方都有计数");
  eq(client.calls.setFavorite.map((x) => [x.id, x.add]), [["1", true]], "仅本地独有发官方新增");
  eq([...client.cloud.favorites.keys()].sort(), ["1", "2", "3", "not-numeric"], "官方最终含 1/2/3，原有非法 id 不被本站删除/改动");
  eq(users.listFavorites(uid).filter((x) => x.source === "hongguo").map((x) => x.id).sort(), ["1", "2", "3"], "本站最终 1/2/3");
  const local2 = users.listFavorites(uid).find((x) => x.source === "hongguo" && x.id === "2");
  eq([local2.title, local2.cover, local2.remarks], ["云端 2", "c2", "我的备注"], "补空元数据但保留备注");
  ok(users.listFavorites(uid).some((x) => x.source === "qimao" && x.id === "1"), "其他源收藏不动");
  eq(store.map.get(String(uid)).syncState.favorites, ["1", "2", "3"], "基线为双方确认集合");
  eq(sleeps, [], "首次回读（延迟 0）即确认成功，无需额外等待");
  eq(r.summary.errors, [], "无错误");

  // 基线后：1 本地取消（仅云端）；2 官方取消（仅本地）；4 本地新增；5 官方新增。
  users.removeFavorite(uid, "hongguo", "1");
  client.cloud.favorites.delete("2");
  fav("hongguo", "4", { title: "本地 4", cover: "l4" });
  client.cloud.favorites.set("5", { id: "5", title: "云端 5", cover: "c5", count: 3, collectTimeMs: 1700000000000 });
  client.calls.setFavorite.length = 0;
  const r2 = await sync.sync(uid);
  ok(r2.ok, "基线后双向取消/新增成功");
  eq([r2.summary.favorites.removedLocal, r2.summary.favorites.removedRemote, r2.summary.favorites.addedRemote, r2.summary.favorites.addedLocal, r2.summary.favorites.unchanged], [1, 1, 1, 1, 1], "取消/新增各方向计数");
  eq(client.calls.setFavorite.map((x) => [x.id, x.add]), [["1", false], ["4", true]], "仅对官方执行 1 取消与 4 新增，不回写 2 的取消");
  eq([...client.cloud.favorites.keys()].filter((x) => /^\d+$/.test(x)).sort(), ["3", "4", "5"], "官方数字收藏最终 3/4/5，非法 id 不参与");
  eq(users.listFavorites(uid).filter((x) => x.source === "hongguo").map((x) => x.id).sort(), ["3", "4", "5"], "本站最终 3/4/5");
  eq(store.map.get(String(uid)).syncState.favorites, ["3", "4", "5"], "基线更新为 3/4/5");
  client.calls.setFavorite.length = 0;
  const r3 = await sync.sync(uid);
  ok(r3.ok, "再同步无变更成功");
  eq([r3.summary.favorites.unchanged, r3.summary.favorites.addedRemote, r3.summary.favorites.addedLocal, r3.summary.favorites.removedLocal, r3.summary.favorites.removedRemote], [3, 0, 0, 0, 0], "幂等");
  eq(client.calls.setFavorite.length, 0, "幂等时不发官方写");
}

// ---------- 3. 回读未确认：取消/新增均保留可重试状态，部分失败 ----------
{
  await resetUser();
  fav("hongguo", "1", { title: "本地 1" });
  const client = makeClient({ favorites: [{ id: "1", title: "云端 1", cover: "", count: 1, collectTimeMs: 1700000000000 }] });
  const store = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sleeps = [];
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async (ms) => { sleeps.push(ms); } });
  await sync.sync(uid);
  eq(store.map.get(String(uid)).syncState.favorites, ["1"], "初始基线含 1");

  // 本地取消 1，但官方写“成功”却迟迟没消失 => 未确认，本地不恢复 1，基线保留 1。
  users.removeFavorite(uid, "hongguo", "1");
  client.options.blockRemovals = true;
  client.calls.setFavorite.length = 0; client.calls.readFavorites = 0; sleeps.length = 0;
  const r = await sync.sync(uid);
  ok(!r.ok, "回读未确认判部分失败");
  eq([r.summary.favorites.removedLocal, r.summary.favorites.unconfirmed, r.summary.favorites.failed], [0, 1, 1], "未确认计数");
  eq(r.summary.errors.some((x) => x.kind === "favorites" && x.code === "FAVORITE_REMOVE_UNCONFIRMED"), true, "错误类别脱敏");
  eq(client.calls.setFavorite.map((x) => [x.id, x.add]), [["1", false]], "官方写只发一次，不自动重试");
  eq(client.calls.readFavorites, 5, "1 次初始读取 + 最多 4 次回读（0/300/800/1500）");
  eq(sleeps, [300, 800, 1500], "回读延迟精确");
  eq(store.map.get(String(uid)).syncState.favorites, ["1"], "未确认取消保留基线");
  eq(users.listFavorites(uid).filter((x) => x.source === "hongguo").map((x) => x.id), [], "本地用户取消状态不被回滚");
  eq(client.cloud.favorites.has("1"), true, "官方仍在（模拟延迟/失败）");
  eq(store.map.get(String(uid)).lastError, "部分内容未同步，请稍后重试", "lastError 只存脱敏句");

  // 恢复官方写入后重试成功，基线移除。
  client.options.blockRemovals = false; client.calls.setFavorite.length = 0;
  const r2 = await sync.sync(uid);
  ok(r2.ok, "重试取消成功");
  eq(r2.summary.favorites.removedLocal, 1, "重试取消计数");
  eq(client.cloud.favorites.has("1"), false, "官方已消失");
  eq(store.map.get(String(uid)).syncState.favorites, [], "确认后基线移除");

  // 本地新增 2，但官方新增不落地 => 未确认、不进基线；恢复后下一次重试。
  fav("hongguo", "2", { title: "本地 2" });
  client.options.blockAdds = true; client.calls.setFavorite.length = 0;
  const r3 = await sync.sync(uid);
  ok(!r3.ok, "新增未确认判部分失败");
  eq([r3.summary.favorites.addedRemote, r3.summary.favorites.unconfirmed], [0, 1], "新增未确认计数");
  eq(store.map.get(String(uid)).syncState.favorites, [], "未确认新增不进基线");
  eq(client.cloud.favorites.has("2"), false, "官方未出现 2");
  client.options.blockAdds = false; client.calls.setFavorite.length = 0;
  const r4 = await sync.sync(uid);
  ok(r4.ok, "新增重试成功");
  eq([r4.summary.favorites.addedRemote, r4.summary.favorites.unchanged], [1, 0], "重试新增成功计数");
  eq(client.cloud.favorites.has("2"), true, "官方出现 2");
  eq(store.map.get(String(uid)).syncState.favorites, ["2"], "确认后新增进基线");
}

// ---------- 4. 收藏读取失败不猜取消；历史读取失败不阻塞收藏 ----------
{
  await resetUser();
  fav("hongguo", "1", { title: "本地 1" });
  const client = makeClient({ favorites: [{ id: "1", title: "云端 1", cover: "", count: 1, collectTimeMs: 1700000000000 }] });
  const store = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async () => {} });
  await sync.sync(uid);
  users.removeFavorite(uid, "hongguo", "1");
  fav("hongguo", "2", { title: "本地 2" });
  client.options.failReadFavorites = true;
  const before = structuredClone(store.map.get(String(uid)).syncState);
  client.calls.setFavorite.length = 0;
  const r = await sync.sync(uid);
  ok(!r.ok, "收藏读取失败判部分失败");
  eq(r.summary.favorites.failed, 1, "失败计数");
  eq(r.summary.errors.some((x) => x.code === "FAVORITES_READ_FAILED"), true, "错误码脱敏且非上游文案");
  eq(JSON.stringify(r).includes("SECRET"), false, "摘要不含上游异常消息/凭据");
  eq(client.calls.setFavorite.length, 0, "读失败不发任何收藏写");
  eq(store.map.get(String(uid)).syncState.favorites, before.favorites, "读失败基线不变");
  eq(users.listFavorites(uid).filter((x) => x.source === "hongguo").map((x) => x.id), ["2"], "本地不变");
  eq(store.map.get(String(uid)).lastError, "部分内容未同步，请稍后重试", "脱敏 lastError");

  // 历史读取抛错但收藏仍可合并。
  await resetUser();
  fav("hongguo", "7", { title: "本地 7" });
  const client2 = makeClient({ favorites: [] });
  client2.options.historyReadError = Object.assign(new Error("cookie=SECRET"), { code: "HISTORY_UPSTREAM_DOWN" });
  client2.options.failReadFavorites = false;
  const store2 = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sync2 = createHongguoSync({ store: store2, users, client: client2, now: () => 1800000000000, sleep: async () => {} });
  const r2 = await sync2.sync(uid);
  ok(!r2.ok, "历史读取失败使整体部分失败");
  eq(r2.summary.history.failed, 1, "历史失败计数");
  eq(r2.summary.errors.some((x) => x.kind === "history" && x.code === "HISTORY_UPSTREAM_DOWN"), true, "历史失败保留安全错误码");
  eq(r2.summary.favorites.addedRemote, 1, "历史失败不阻塞收藏同步");
  eq(client2.calls.setFavorite.map((x) => [x.id, x.add]), [["7", true]], "收藏仍写官方");
  eq(JSON.stringify(r2).includes("SECRET"), false, "不泄漏原始异常文本或凭据");
}

// ---------- 5. 历史/收藏部分失败 + 第二进度写部分失败 + 限流冷却持久化 ----------
{
  await resetUser();
  const clock = { t: 1800000000000 };
  hist(makeClient(), "hongguo", "11", 1700000000000);
  hist(makeClient(), "hongguo", "12", 1700000001000);
  hist(makeClient(), "hongguo", "13", 1700000002000);
  fav("hongguo", "21", { title: "本地 21" });
  const client = makeClient({ history: [{ id: "13", idx1: 1, count: 5, episodeId: "13001", title: "云端 13", cover: "", posMs: 1, durMs: 60000, updatedAt: 1699999990000 }], favorites: [] });
  client.options.nowMs = () => clock.t;
  client.options.uploadFailIds = ["12"];
  client.options.progressOk = (item) => item.id !== "13"; // 模拟 13 第一条历史成功、第二条进度失败
  const store = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sync = createHongguoSync({ store, users, client, now: () => clock.t, sleep: async () => {} });
  const r = await sync.sync(uid);
  ok(!r.ok, "部分失败整体 ok=false");
  eq([r.summary.history.uploaded, r.summary.history.failed, r.summary.history.progressFailed], [2, 1, 1], "历史 2 成功 1 失败 1 第二写部分失败");
  eq(r.summary.favorites.addedRemote, 1, "历史部分失败不阻塞收藏新增");
  ok(r.summary.errors.some((x) => x.kind === "history" && x.code === "HISTORY_UPLOAD_FAILED"), true, "无 code 异常降级固定安全码");
  ok(r.summary.errors.some((x) => x.kind === "history" && x.code === "HISTORY_PROGRESS_FAILED"), true, "第二写失败有明确错误类别");
  eq(JSON.stringify(r).includes("SECRET"), false, "原始异常文本不进入摘要");
  ok(store.map.get(String(uid)).summary.favorites.addedRemote === 1, "已确认结果仍持久化");

  // 历史上传遇 code100：秒数夹到 30，后续 upload 与同轮收藏写跳过；冷却跨请求保留。
  await resetUser();
  hist(makeClient(), "hongguo", "31", 1700000000000);
  hist(makeClient(), "hongguo", "32", 1700000001000);
  fav("hongguo", "33", { title: "本地 33" });
  const client2 = makeClient({ history: [], favorites: [] });
  client2.options.nowMs = () => clock.t;
  client2.options.uploadCooldownOnce = true;
  const store2 = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sync2 = createHongguoSync({ store: store2, users, client: client2, now: () => clock.t, sleep: async () => {} });
  const t0 = clock.t;
  const r1 = await sync2.sync(uid);
  ok(!r1.ok, "冷却判部分失败");
  eq([r1.summary.history.uploaded, r1.summary.history.failed, r1.summary.history.skippedCooldown], [0, 0, 2], "首条被限流、第二条跳过，不计普通失败");
  eq(r1.summary.favorites.addedRemote, 0, "冷却内不发收藏写");
  eq(r1.summary.favorites.skippedCooldown, 1, "收藏也跳过并记录");
  eq(r1.summary.errors.filter((x) => x.code === "HG_COOLDOWN").length, 2, "冷却错误按历史/收藏各记一条并去重");
  eq(store2.map.get(String(uid)).syncState.cooldownUntil, t0 + 30 * 1000, "cooldownSeconds=5 夹到下限 30，写入基线状态");
  eq(client2.calls.setFavorite.length, 0, "没有绕过冷却写收藏");
  eq(client2.calls.uploadHistory.length, 1, "只尝试了第一条上传");

  clock.t += 10 * 1000;
  const r2 = await sync2.sync(uid);
  ok(!r2.ok, "冷却期内仍判部分失败");
  eq(r2.summary.history.skippedCooldown, 2, "冷却期内两条均跳过");
  eq(r2.summary.favorites.skippedCooldown, 1, "冷却期内收藏仍跳过");
  eq(client2.calls.uploadHistory.length, 1, "冷却期内零上传请求");
  eq(client2.calls.setFavorite.length, 0, "冷却期内零收藏写请求");

  clock.t = t0 + 31 * 1000;
  const r3 = await sync2.sync(uid);
  ok(r3.ok, "冷却结束后同步成功");
  eq([r3.summary.history.uploaded, r3.summary.history.skippedCooldown], [2, 0], "两条历史均上传");
  eq(r3.summary.favorites.addedRemote, 1, "收藏写恢复");
  eq(store2.map.get(String(uid)).syncState.cooldownUntil, 0, "过期冷却被清除");
}

// ---------- 6. 同一用户并发 sync 串行，不并发访问上游读写 ----------
{
  await resetUser();
  hist(makeClient(), "hongguo", "41", 1700000000000);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const client = makeClient({ history: [], favorites: [] });
  client.options.onUpload = async () => { await gate; };
  const store = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async () => {} });
  const p1 = sync.sync(uid);
  while (client.calls.uploadHistory.length < 1) await new Promise((resolve) => setImmediate(resolve));
  ok(true, "第一个同步已进入上传");
  const p2 = sync.sync(uid);
  await new Promise((resolve) => setTimeout(resolve, 15));
  eq(client.calls.uploadHistory.length, 1, "第二个同步排队等待，未并发上传");
  eq(client.calls.readHistory, 1, "第二个同步未并发读取上游");
  release();
  const [a, b] = await Promise.all([p1, p2]);
  ok(a && b, "两个同步均完成");
  eq(a.summary.history.uploaded, 1, "第一个同步上传一次");
  ok(client.calls.readHistory >= 2, "第二个同步在第一个结束后才读取");
  eq(store.map.get(String(uid)).summary !== undefined, true, "最终状态已保存");
}

// ---------- 7. 未连接/已失效直接失败 ----------
{
  await resetUser();
  const store = makeStore({});
  const sync = createHongguoSync({ store, users, client: makeClient(), now: () => 1800000000000, sleep: async () => {} });
  await assert.rejects(async () => sync.sync(uid), (error) => error.code === "HONGGUO_NOT_CONNECTED");
  passed++;
  const store2 = makeStore({ [uid]: { cookie: "", token: "", syncState: null } });
  const sync2 = createHongguoSync({ store: store2, users, client: makeClient(), now: () => 1800000000000, sleep: async () => {} });
  await assert.rejects(async () => sync2.sync(uid), (error) => error.code === "HONGGUO_NOT_CONNECTED");
  passed++;
}

// ---------- 8. 审查回归：收藏不完整读取不得误删/误取消，保留基线待重试 ----------
{
  await resetUser();
  fav("hongguo", "1", { title: "本地 1", cover: "l1" });
  const client = makeClient({ favorites: [{ id: "1", title: "云端 1", cover: "c1", count: 20, collectTimeMs: 1700000000000 }] });
  const store = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async () => {} });
  const first = await sync.sync(uid);
  ok(first.ok, "先建立双方收藏基线");
  eq(store.map.get(String(uid)).syncState.favorites, ["1"], "基线含 1");
  const originalReadFavorites = client.readFavorites;
  let incomplete = true;
  client.readFavorites = async () => incomplete ? { items: [], complete: false } : originalReadFavorites.call(client);
  const second = await sync.sync(uid);
  ok(!second.ok, "收藏不完整读取应报告失败");
  eq(second.summary.favorites.failed, 1, "计入收藏失败");
  eq(second.summary.favorites.removedRemote, 0, "不把缺失当官方取消");
  eq(client.calls.setFavorite.length, 0, "不完整快照绝不触发官方写");
  eq(users.listFavorites(uid).filter((x) => x.source === "hongguo").map((x) => x.id), ["1"], "基线内本地收藏必须保留");
  eq(store.map.get(String(uid)).syncState.favorites, ["1"], "不完整读取不改写基线");
  // 本站先取消，基线内仍在官方：不完整回读不能让 sync 误发取消并当成已确认。
  users.removeFavorite(uid, "hongguo", "1");
  const third = await sync.sync(uid);
  ok(!third.ok, "取消操作在未知快照下不确认");
  eq(client.calls.setFavorite.length, 0, "不完整快照不向官方取消");
  eq(store.map.get(String(uid)).syncState.favorites, ["1"], "取消未确认，基线保留以便下次重试");
  incomplete = false;
  const fourth = await sync.sync(uid);
  ok(fourth.ok, "恢复完整读取后可重试");
  eq(client.calls.setFavorite.map((x) => [x.id, x.add]), [["1", false]], "仅恢复完整后才发一次取消");
  eq(store.map.get(String(uid)).syncState.favorites, [], "确认取消后才移出基线");
}

// ---------- 9. 审查回归：同步途中断开，旧会话不得继续写或回写摘要 ----------
{
  await resetUser();
  hist(makeClient(), "hongguo", "801", 1700000000200);
  hist(makeClient(), "hongguo", "802", 1700000000100);
  const store = makeStore({ [uid]: { cookie: "OLD_COOKIE", token: "OLD_TOKEN", syncState: null } });
  let detached = false;
  const client = makeClient();
  client.options.onUpload = async () => { if (!detached) { detached = true; store.map.delete(String(uid)); } };
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async () => {} });
  await assert.rejects(() => sync.sync(uid), (error) => error && error.code === "HONGGUO_CONNECTION_CHANGED", "断开后旧同步必须以连接已变更中止");
  passed++;
  eq(client.calls.uploadHistory.length, 1, "断开后不再尝试上传后续历史");
  eq(store.map.has(String(uid)), false, "断开后旧同步不得重建连接或保存摘要");
}

// ---------- 10. 审查回归：同步中换绑，新连接的摘要/基线不被旧同步覆盖 ----------
{
  await resetUser();
  hist(makeClient(), "hongguo", "811", 1700000000200);
  hist(makeClient(), "hongguo", "812", 1700000000100);
  const store = makeStore({ [uid]: { cookie: "OLD_COOKIE", token: "OLD_TOKEN", syncState: null } });
  const oldId = store.getConnectionId(uid);
  let rebound = false;
  const client = makeClient();
  client.options.onUpload = async () => {
    if (rebound) return;
    rebound = true;
    store.map.set(String(uid), { cookie: "NEW_COOKIE", token: "NEW_TOKEN", connectionId: "rebound-connection-id", syncState: { version: 1, favorites: ["777"] }, lastSyncAt: 555, lastError: null, summary: { fresh: true } });
  };
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async () => {} });
  await assert.rejects(() => sync.sync(uid), (error) => error && error.code === "HONGGUO_CONNECTION_CHANGED", "换绑后旧同步必须中止");
  passed++;
  eq(client.calls.uploadHistory.length, 1, "换绑后旧会话不再上传第二条");
  const fresh = store.map.get(String(uid));
  eq(fresh.connectionId, "rebound-connection-id");
  eq(fresh.syncState, { version: 1, favorites: ["777"] }, "新连接基线不被旧同步覆盖");
  eq(fresh.summary, { fresh: true }, "新连接摘要不被旧同步覆盖");
  eq(fresh.lastSyncAt, 555, "新连接同步时间不被旧同步覆盖");
  eq(await store.updateSyncState(uid, { syncState: { favorites: [] }, summary: { stale: true } }, { expectedConnectionId: oldId }), null, "旧代次条件更新被拒绝");
  eq(store.map.get(String(uid)).syncState.favorites, ["777"], "拒绝后新连接基线仍完好");
}

// ---------- 11. 审查回归：其他来源历史很多时，较早的红果记录仍被同步 ----------
{
  await resetUser();
  const t0 = Date.now() - 1000;
  for (let i = 0; i < 205; i++) hist(makeClient(), "qimao", String(10000 + i), t0 - i);
  hist(makeClient(), "hongguo", "777", 1700000000000);
  eq(users.listHistory(uid, 200).some((x) => x.source === "hongguo" && x.id === "777"), false, "通用最近 200 条窗口确实不含较早的红果记录");
  eq(users.listHistoryBySource(uid, "hongguo", 5000).map((x) => x.id), ["777"], "按来源查询仍能找到红果历史");
  const client = makeClient();
  const store = makeStore({ [uid]: { cookie: "c", token: "t", syncState: null } });
  const sync = createHongguoSync({ store, users, client, now: () => 1800000000000, sleep: async () => {} });
  const r = await sync.sync(uid);
  ok(r.ok, "其他来源很多时同步仍成功");
  eq(client.calls.uploadHistory.map((x) => x.item.id), ["777"], "较早的红果本地历史仍上传");
  eq(r.summary.history.local, 1, "仅统计红果来源");
}

users.clearHistory(uid);
try { db.close(); } catch {}
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log("account-sync.test: " + passed + " passed, 0 failed");
