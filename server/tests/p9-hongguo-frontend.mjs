#!/usr/bin/env node
// p9-hongguo-frontend.mjs — 红果账号同步前端专项（抽取真实 web/app.js 模块 + 静态接线检查；不联网/不启动浏览器/不依赖后端已落地）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const APP = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
const HTML = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
const CSS = fs.readFileSync(path.join(ROOT, "web", "style.css"), "utf8");

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log("PASS " + name); }
  catch (error) { failures.push({ name, error }); console.log("FAIL " + name + " :: " + String((error && error.stack) || error)); }
}
function eq(actual, expected, message) { assert.deepEqual(actual, expected, message); }
function ok(value, message) { assert.ok(value, message); }
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n = 12) { for (let i = 0; i < n; i++) await tick(); }
function deferred() { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
function slice(startMarker, endMarker) {
  const a = APP.indexOf(startMarker);
  const b = APP.indexOf(endMarker, a + startMarker.length);
  assert.ok(a >= 0 && b > a, "slice anchors: " + startMarker + " -> " + endMarker);
  return APP.slice(a, b);
}
function hgErr(message, extra) { const e = new Error(message); if (extra) Object.assign(e, extra); return e; }

const HG_START = "  // ---- 红果账号同步（本站账号 ↔ 红果短剧账号）----";
const HG_END = "  // ---- 追剧提醒 ----";
const HG_CODE = slice(HG_START, HG_END);

function buildHg(env) {
  const names = ["state", "$", "postJson", "api", "deleteJson", "toast", "openAuth", "closeMenus", "closeMobileMenu", "userToken", "window", "fetch", "headers", "histLoad", "backfillHistory", "mergeServerHistory", "loadFavs", "refreshHistoryViews", "renderFavs", "setTimeout", "clearTimeout"];
  const body = "\nvar authEpoch = 1;\n" + HG_CODE + "\nreturn { hgState, hgStopPolling, hgCancelAttempt, hgAuthOpt, hgSetMsg, hgSetQrMsg, hgSetQrImage, hgSetQrBtn, hgNum, hgSummaryText, hgSummaryHasFailure, hgFmtTime, hgRenderSyncBusy, renderHgAccount, hgRefreshStatus, openHgAccount, closeHgAccount, hgResetSession, hgSchedulePoll, hgPollQr, hgHandleQr, hgStartQr, hgSyncNow, hgDisconnect, hgOnPageHide, setAuthEpoch(v) { authEpoch = v; } };";
  return new Function(...names, body)(...names.map((n) => env[n]));
}

function makeTimers() {
  let seq = 0; const tasks = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; tasks.set(id, { fn, ms }); return id; },
    clearTimeout(id) { tasks.delete(id); },
    count() { return tasks.size; },
    pending() { return [...tasks.values()].map((t) => t.ms); },
    next() {
      const first = tasks.entries().next();
      if (first.done) return null;
      const id = first.value[0], t = first.value[1];
      tasks.delete(id); t.fn(); return t.ms;
    },
  };
}

function makeEl(id) {
  const classes = new Set();
  let text = "";
  const el = {
    id, src: "", disabled: false, innerHTMLWrites: 0,
    get textContent() { return text; },
    set textContent(v) { text = String(v == null ? "" : v); },
    get innerHTML() { return ""; },
    set innerHTML(v) { el.innerHTMLWrites += 1; },
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, f) => { const on = f === undefined ? !classes.has(c) : !!f; if (on) classes.add(c); else classes.delete(c); return on; },
    },
    removeAttribute(name) { if (name === "src") el.src = ""; },
    hasClass(c) { return classes.has(c); },
    addClass(...cs) { cs.forEach((c) => classes.add(c)); },
  };
  return el;
}

function makeHarness(opts = {}) {
  const els = {};
  const initiallyHidden = new Set(["hgAccountModal", "hgConnected", "hgQrImg", "hgError", "btnHgDisconnect", "btnHgSync", "favModal"]);
  for (const id of ["hgAccountModal", "hgTitle", "hgDisconnected", "hgConnected", "hgQrImg", "hgQrMsg", "btnHgQr", "hgName", "hgLastSync", "hgSummary", "hgError", "btnHgClose", "btnHgDisconnect", "btnHgSync", "hgMsg", "favModal"]) els[id] = makeEl(id);
  for (const id of initiallyHidden) els[id].addClass("hidden");
  els.hgTitle.textContent = "红果账号同步";
  els.btnHgQr.textContent = "获取二维码";
  els.btnHgSync.textContent = "立即同步";
  const timers = makeTimers();
  const rec = { post: [], get: [], del: [], fetch: [], toast: [], openAuth: [], confirm: [], events: [], backfill: [], merges: 0, favLoads: 0, refreshViews: 0, renderFavs: 0, menusClosed: 0, mobileClosed: 0 };
  let token = opts.token === undefined ? "tok-A" : opts.token;
  let confirmResult = true;
  let epoch = 1;
  const h = { els, timers, rec, state: { user: { id: 1, username: "siteA" }, favs: [] }, histEntries: [{ source: "hongguo", id: "1001", at: 1 }] };
  h.getHandler = () => { throw new Error("unexpected GET"); };
  h.postHandler = () => { throw new Error("unexpected POST"); };
  h.delHandler = () => { throw new Error("unexpected DELETE"); };
  h.backfillHandler = () => Promise.resolve();
  const env = {
    state: h.state,
    $: (id) => els[id] || null,
    postJson: (url, body, o) => { rec.events.push("post:" + url); rec.post.push({ url, body, opt: o }); return h.postHandler(url, body, o); },
    api: (url, params, o) => { rec.events.push("get:" + url); rec.get.push({ url, params, opt: o }); return h.getHandler(url, params, o); },
    deleteJson: (url, body) => { rec.events.push("del:" + url); rec.del.push({ url, body }); return h.delHandler(url, body); },
    toast: (m) => rec.toast.push(m),
    openAuth: (m) => rec.openAuth.push(m),
    closeMenus: () => { rec.menusClosed += 1; },
    closeMobileMenu: () => { rec.mobileClosed += 1; },
    userToken: () => token,
    window: { confirm: (m) => { rec.confirm.push(m); return confirmResult; } },
    fetch: (url, o) => { rec.fetch.push({ url, opt: o }); return Promise.resolve({}); },
    headers: (extra) => Object.assign({ Accept: "application/json", Authorization: "Bearer site-access" }, token ? { "X-Auth-Token": token } : {}, extra || {}),
    histLoad: () => h.histEntries,
    backfillHistory: (entries) => { rec.events.push("backfill"); rec.backfill.push(entries); return h.backfillHandler(entries); },
    mergeServerHistory: () => { rec.events.push("merge"); rec.merges += 1; return Promise.resolve([]); },
    loadFavs: () => { rec.events.push("favs"); rec.favLoads += 1; return Promise.resolve([]); },
    refreshHistoryViews: () => { rec.refreshViews += 1; },
    renderFavs: () => { rec.renderFavs += 1; },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  };
  h.api = buildHg(env);
  h.setToken = (t) => { token = t; };
  h.setConfirm = (v) => { confirmResult = v; };
  h.switchAccount = (newToken) => { epoch += 1; token = newToken; h.api.setAuthEpoch(epoch); h.state.user = { id: epoch, username: "site" + epoch }; };
  h.logout = () => { epoch += 1; token = ""; h.api.setAuthEpoch(epoch); h.state.user = null; };
  h.innerHtmlWrites = () => Object.values(els).reduce((n, e) => n + e.innerHTMLWrites, 0);
  return h;
}

function connectedStatus(extra) {
  return Object.assign({ enabled: true, connected: true, account: { name: "红果用户A", avatarUrl: "https://example.invalid/a.png" }, connectedAt: 1700000000000, lastSyncAt: 1700000005000 }, extra || {});
}
async function beginQr(h, attemptId, image) {
  const img = image || "data:image/png;base64,QUJD";
  h.postHandler = (url) => {
    if (url === "/api/me/hongguo/qr") return Promise.resolve({ attemptId, image: img, expiresAt: Date.now() + 60000 });
    return Promise.resolve({ ok: true });
  };
  h.api.hgStartQr();
  await flush();
}

await test("接线与结构：入口/弹窗/二维码样式/事件与同步接线", async () => {
  for (const id of ["btnHongguo", "hgAccountModal", "hgTitle", "hgDisconnected", "hgConnected", "hgQrImg", "hgQrMsg", "btnHgQr", "hgName", "hgLastSync", "hgSummary", "hgError", "btnHgClose", "btnHgDisconnect", "btnHgSync", "hgMsg"]) {
    ok(HTML.includes('id="' + id + '"'), "index.html 含 #" + id);
  }
  const mi = HTML.indexOf('id="btnHongguo"');
  const menu = HTML.slice(Math.max(0, mi - 40), mi + 200);
  ok(menu.includes('class="menuitem hidden"') && menu.includes("红果账号同步"), "菜单项默认隐藏并带文案");
  const modal = HTML.slice(HTML.indexOf('id="hgAccountModal"'), HTML.indexOf('id="delAccountModal"'));
  ok(modal.includes('class="modal hidden"') && modal.includes('class="modal-box narrow"'), "弹窗沿用 modal/modal-box narrow");
  ok(/<img id="hgQrImg"[^>]*class="hg-qr-img hidden"[^>]*alt="红果短剧登录二维码"/.test(modal), "二维码 img 带 alt 且默认隐藏");
  ok(modal.includes("不保存密码") && modal.includes("可随时断开") && modal.includes("只保存在本站服务端"), "未连接说明涵盖凭据只存服务端/不保存密码/可断开");
  ok(modal.includes("本站删除的历史不会同步删除红果侧记录"), "明确历史删除不传播");
  const CSSN = CSS.replace(/\s+/g, " ");
  ok(CSSN.includes(".hg-qr-img{display:block;width:220px;max-width:100%") && CSSN.includes("background:#fff"), "二维码白底约 220px 且 max-width:100%");
  ok(CSSN.includes(".hg-actions{flex-wrap:wrap}") && /@media \(max-width:680px\)\{[\s\S]*?\.hg-actions \.btn\{flex:1 1 auto;justify-content:center\}/.test(CSS), "移动端按钮换行");
  ok(CSS.includes("#hgAccountModal .impmsg,#hgAccountModal .hint{overflow-wrap:anywhere}") && CSS.includes(".hg-account{margin:0 0 8px;font-size:14px;line-height:1.5;word-break:break-word}"), "长昵称/错误文本可换行");
  for (const needle of [
    "var hgb = $('btnHongguo'); if (hgb) hgb.classList.toggle('hidden', !logged);",
    "if (typeof hgResetSession === 'function') hgResetSession();",
    "var hgModal = $('hgAccountModal');",
    "if (hgModal && !hgModal.classList.contains('hidden')) { closeHgAccount(); return true; }",
    "if (t.id === 'hgAccountModal') { closeHgAccount(); return; }",
    "$('btnHongguo').addEventListener('click', openHgAccount);",
    "$('btnHgClose').addEventListener('click', closeHgAccount);",
    "$('btnHgQr').addEventListener('click', hgStartQr);",
    "$('btnHgSync').addEventListener('click', function () { hgSyncNow(false); });",
    "$('btnHgDisconnect').addEventListener('click', hgDisconnect);",
    "window.addEventListener('pagehide', hgOnPageHide);",
    "var HG_POLL_MS = 2000;",
    "backfillHistory(histLoad())",
    "mergeServerHistory()",
    "loadFavs()",
  ]) ok(APP.includes(needle), "app.js 接线含: " + needle);
  ok(!HG_CODE.includes("innerHTML"), "红果模块不使用 innerHTML");
  ok(HG_CODE.includes("textContent"), "昵称/摘要使用 textContent");
});

await test("入口与状态：未登录转登录；已连接渲染昵称/上次同步/摘要/最近错误且全用 textContent", async () => {
  const h = makeHarness();
  h.state.user = null;
  h.api.renderHgAccount();
  ok(h.els.hgAccountModal.hasClass("hidden"), "未登录时弹窗隐藏");
  ok(h.els.hgDisconnected.hasClass("hidden") && h.els.hgConnected.hasClass("hidden"), "未登录两个面板都隐藏");
  ok(h.els.btnHgQr.hasClass("hidden") && h.els.btnHgSync.hasClass("hidden") && h.els.btnHgDisconnect.hasClass("hidden"), "未登录时三个操作按钮隐藏");
  h.api.openHgAccount();
  eq(h.rec.openAuth, ["login"], "未登录点击入口打开本站登录");
  ok(h.els.hgAccountModal.hasClass("hidden"), "未登录不显示红果弹窗");

  const h2 = makeHarness();
  const name = '<img src=x onerror="window.__xss=1">红果A';
  h2.getHandler = (url) => {
    eq(url, "/api/me/hongguo");
    return Promise.resolve({ enabled: true, connected: true, account: { name, avatarUrl: "data:image/png;base64,AA" }, lastSyncAt: 1700000000000, lastError: "上游请求失败", summary: { history: { uploaded: 2, imported: 1, unchanged: 3, failed: 0, skippedCooldown: 1 }, favorites: { addedRemote: 2, addedLocal: 1, removedRemote: 0, removedLocal: 1, unchanged: 4, failed: 0, unconfirmed: 0 } } });
  };
  h2.api.openHgAccount();
  ok(!h2.els.hgAccountModal.hasClass("hidden"), "打开弹窗");
  eq(h2.els.hgMsg.textContent, "正在读取红果账号状态…", "打开先显示读取状态提示");
  eq(h2.els.hgTitle.textContent, "连接红果短剧账号", "未连接标题为连接红果短剧账号");
  await flush();
  eq(h2.rec.get.length, 1, "拉取一次状态");
  eq(h2.rec.get[0].opt.headers["X-Auth-Token"], "tok-A", "状态请求带当前账号 token");
  ok(h2.els.hgDisconnected.hasClass("hidden") && !h2.els.hgConnected.hasClass("hidden"), "已连接显示已连接面板");
  ok(!h2.els.btnHgSync.hasClass("hidden") && !h2.els.btnHgDisconnect.hasClass("hidden") && h2.els.btnHgQr.hasClass("hidden"), "已连接显示同步/断开，隐藏获取二维码");
  eq(h2.els.hgName.textContent, name, "昵称原样按文本写入（不解析 HTML）");
  ok(h2.els.hgLastSync.textContent.startsWith("上次同步："), "显示上次同步时间");
  const sum = h2.els.hgSummary.textContent;
  ok(sum.includes("历史：上传 2、导入 1、未变 3、冷却跳过 1"), "历史摘要包含上传/导入/未变/冷却跳过: " + sum);
  ok(sum.includes("收藏：加入红果 2、加入本站 1、本站移除 1、未变 4"), "收藏摘要包含新增/移除/未变: " + sum);
  ok(!h2.els.hgError.hasClass("hidden") && h2.els.hgError.textContent === "最近错误：上游请求失败", "展示脱敏最近错误");
  eq(h2.els.hgTitle.textContent, "红果账号同步", "已连接标题为红果账号同步");
  eq(h2.els.hgMsg.textContent, "", "状态成功后清空提示");
  eq(h2.innerHtmlWrites(), 0, "全程未写 innerHTML");
});

await test("状态异常：服务端关闭提示、读取失败提示、切账号后旧状态回包丢弃", async () => {
  const h = makeHarness();
  h.getHandler = () => Promise.resolve({ enabled: false, connected: false });
  h.api.openHgAccount();
  await flush();
  ok(h.els.hgMsg.textContent.includes("当前服务端未启用红果账号同步，请检查服务端配置。"), "关闭时给出中文配置提示");
  ok(h.els.hgDisconnected.hasClass("hidden") && h.els.hgConnected.hasClass("hidden"), "关闭时两个面板都隐藏");
  ok(h.els.btnHgQr.hasClass("hidden") && h.els.btnHgSync.hasClass("hidden") && h.els.btnHgDisconnect.hasClass("hidden"), "关闭时隐藏操作按钮");

  const h2 = makeHarness();
  h2.getHandler = () => Promise.reject(hgErr("连接失败"));
  h2.api.openHgAccount();
  await flush();
  eq(h2.els.hgMsg.textContent, "读取红果账号状态失败：连接失败", "读取失败中文提示");
  ok(h2.els.hgMsg.hasClass("err"), "读取失败标红");
  ok(!h2.els.hgAccountModal.hasClass("hidden") && !h2.els.hgDisconnected.hasClass("hidden"), "读取失败仍可继续获取二维码");
  eq(h2.els.btnHgQr.disabled, false, "失败后按钮恢复可点");

  const h3 = makeHarness();
  const d = deferred();
  h3.getHandler = () => d.promise;
  h3.api.openHgAccount();
  await flush();
  h3.switchAccount("tok-B");
  h3.api.hgResetSession();
  d.resolve(connectedStatus({ account: { name: "A 的账号" } }));
  await flush();
  eq(h3.state.hg.status, null, "切账号后旧状态回包被丢弃");
  eq(h3.els.hgName.textContent, "", "切账号后不显示 A 的昵称");
  ok(h3.els.hgAccountModal.hasClass("hidden"), "切账号关闭弹窗");
});

await test("获取二维码：防重入、data URL 校验、中文失败提示、刷新旧码先尽力取消", async () => {
  const h = makeHarness();
  const dq = deferred();
  h.postHandler = (url) => { if (url === "/api/me/hongguo/qr") return dq.promise; return Promise.resolve({ ok: true }); };
  h.api.hgStartQr();
  h.api.hgStartQr();
  eq(h.rec.post.length, 1, "二维码请求进行中重复点击不重复发起");
  eq(h.els.btnHgQr.disabled, true, "请求中禁用按钮");
  const opt = h.rec.post[0].opt;
  ok(opt && opt.headers["Content-Type"] === "application/json" && opt.headers["X-Auth-Token"] === "tok-A", "POST 带 JSON Content-Type 与当前账号 token");
  eq(h.rec.post[0].body, {}, "二维码 POST body 为 {}");
  dq.resolve({ attemptId: "att-1", image: "data:image/png;base64,QUJD", expiresAt: 1700000060000 });
  await flush();
  ok(h.els.hgQrImg.src === "data:image/png;base64,QUJD" && !h.els.hgQrImg.hasClass("hidden"), "data URL 直接显示在 img.src");
  eq(h.els.hgQrMsg.textContent, "请在红果短剧 App 中扫码并确认", "等待扫码中文提示");
  eq(h.els.btnHgQr.textContent, "刷新二维码", "成功后按钮文案变为刷新二维码");
  eq(h.els.btnHgQr.disabled, false, "二维码展示后按钮可用");
  eq(h.timers.count(), 1, "成功后只排一个 2 秒轮询");
  eq(h.timers.pending(), [2000], "轮询间隔 2000ms");
  eq(h.rec.get.length, 0, "未到 2 秒不轮询");

  const hbad = makeHarness();
  hbad.postHandler = () => Promise.resolve({ attemptId: "att-bad", image: "javascript:alert(1)" });
  hbad.api.hgStartQr();
  await flush();
  ok(hbad.els.hgQrMsg.textContent.includes("二维码数据异常"), "非 data:image 的二维码拒绝设置 img.src: " + hbad.els.hgQrMsg.textContent);
  eq(hbad.els.hgQrImg.hasClass("hidden"), true, "非法图片保持隐藏");
  eq(hbad.els.hgQrImg.src, "", "非法图片不写入 src");
  eq(hbad.timers.count(), 0, "异常二维码不启动轮询");
  eq(hbad.els.btnHgQr.textContent, "刷新二维码", "异常后提示刷新");
  eq(hbad.els.btnHgQr.disabled, false, "异常后按钮恢复");

  const hfail = makeHarness();
  hfail.postHandler = () => Promise.reject(hgErr("上游错误", { code: "HONGGUO_QR_FAILED", status: 502 }));
  hfail.api.hgStartQr();
  await flush();
  eq(hfail.els.hgQrMsg.textContent, "获取二维码失败：红果服务暂时不可用，请稍后重试", "二维码上游失败中文提示（不暴露上游细节）");
  eq(hfail.els.btnHgQr.textContent, "重新获取二维码", "失败后按钮可重试");
  eq(hfail.els.btnHgQr.disabled, false, "失败后按钮恢复可点");
  eq(hfail.timers.count(), 0, "失败不启动轮询");

  const hfail2 = makeHarness();
  hfail2.postHandler = () => Promise.reject(hgErr("网络连接失败，请稍后重试", { code: "NETWORK" }));
  hfail2.api.hgStartQr();
  await flush();
  eq(hfail2.els.hgQrMsg.textContent, "获取二维码失败：网络连接失败，请稍后重试", "其他失败带中文原因");

  const hrefresh = makeHarness();
  await beginQr(hrefresh, "att-2");
  eq(hrefresh.timers.count(), 1, "首码进入轮询");
  const before = hrefresh.rec.post.length;
  hrefresh.postHandler = (url) => { if (url === "/api/me/hongguo/qr") return Promise.resolve({ attemptId: "att-3", image: "data:image/png;base64,REVG" }); return Promise.resolve({ ok: true }); };
  hrefresh.api.hgStartQr();
  await flush();
  const cancel = hrefresh.rec.post.find((p) => p.url === "/api/me/hongguo/qr/att-2/cancel");
  ok(cancel, "刷新二维码前尽力取消旧 attempt att-2");
  ok(cancel && cancel.opt.headers["Content-Type"] === "application/json" && cancel.opt.headers["X-Auth-Token"] === "tok-A", "取消请求同样保留 JSON Content-Type 与 token");
  eq(hrefresh.rec.post.filter((p) => p.url === "/api/me/hongguo/qr").length, 2, "重新获取新二维码");
  eq(hrefresh.els.hgQrImg.src, "data:image/png;base64,REVG", "图片切换到新码");
  eq(hrefresh.timers.count(), 1, "旧 timer 清理后仅保留一个新轮询");
  eq(hrefresh.state.hg.attemptId, "att-3", "attemptId 更新为新码");
  ok(hrefresh.rec.post.length === before + 2, "一次刷新只产生取消+新码两个请求");
});

await test("轮询不叠加与状态机：waiting/scanned/过期/取消/异常/GONE", async () => {
  const h = makeHarness();
  await beginQr(h, "poll-1");
  let d = deferred();
  h.getHandler = (url) => { eq(url, "/api/me/hongguo/qr/poll-1"); return d.promise; };
  eq(h.timers.next(), 2000, "2 秒后触发第一次轮询");
  eq(h.rec.get.length, 1, "发起一次 GET");
  eq(h.timers.count(), 0, "上一次轮询未完成前不排下一次（不叠加）");
  eq(h.rec.get[0].opt.headers["X-Auth-Token"], "tok-A", "轮询带发起时 token");
  d.resolve({ status: "waiting" });
  await flush();
  eq(h.els.hgQrMsg.textContent, "请在红果短剧 App 中扫码并确认", "waiting 提示");
  eq(h.timers.count(), 1, "waiting 后继续排下一次");
  eq(h.timers.pending(), [2000], "仍为 2 秒");
  d = deferred();
  eq(h.timers.next(), 2000, "第二次轮询");
  eq(h.timers.count(), 0, "第二次轮询未完成前仍不叠加");
  d.resolve({ status: "scanned" });
  await flush();
  eq(h.els.hgQrMsg.textContent, "已扫码，请在手机上确认", "scanned 提示");
  eq(h.timers.count(), 1, "scanned 后继续轮询等待确认");
  d = deferred();
  eq(h.timers.next(), 2000, "第三次轮询");
  d.resolve({ status: "expired", image: "data:image/png;base64,TkVX" });
  await flush();
  eq(h.els.hgQrMsg.textContent, "二维码已过期，请点击「刷新二维码」重新获取", "expired 中文提示");
  ok(h.els.hgQrMsg.hasClass("err"), "过期提示标红");
  eq(h.els.btnHgQr.textContent, "刷新二维码", "过期后可刷新");
  eq(h.els.btnHgQr.disabled, false, "过期后按钮可点");
  eq(h.timers.count(), 0, "过期后停止轮询");
  eq(h.state.hg.attemptId, "", "过期后清理 attemptId");
  eq(h.els.hgQrImg.src, "data:image/png;base64,TkVX", "轮询返回的新 image 会更新二维码");

  await beginQr(h, "poll-2");
  h.getHandler = () => Promise.resolve({ status: "cancelled" });
  eq(h.timers.next(), 2000, "cancelled 轮询");
  await flush();
  eq(h.els.hgQrMsg.textContent, "已在手机上取消扫码，可点击「刷新二维码」重新获取", "cancelled 中文提示");
  eq(h.els.btnHgQr.textContent, "刷新二维码", "取消后可刷新");
  eq(h.timers.count(), 0, "cancelled 后停止轮询");

  await beginQr(h, "poll-3");
  h.getHandler = () => Promise.resolve({ status: "weird" });
  eq(h.timers.next(), 2000, "未知状态轮询");
  await flush();
  ok(h.els.hgQrMsg.textContent.includes("二维码状态异常，请点击「刷新二维码」重试"), "未知状态中文提示");
  eq(h.els.btnHgQr.textContent, "刷新二维码", "未知状态后可刷新");
  eq(h.timers.count(), 0, "未知状态停止轮询");

  await beginQr(h, "poll-4");
  h.getHandler = () => Promise.reject(hgErr("扫码会话已失效", { code: "HONGGUO_QR_GONE", status: 404 }));
  eq(h.timers.next(), 2000, "GONE 轮询");
  await flush();
  eq(h.els.hgQrMsg.textContent, "二维码已失效，请点击「刷新二维码」重新获取", "GONE 中文提示");
  eq(h.els.btnHgQr.textContent, "刷新二维码", "GONE 后可刷新");
  eq(h.timers.count(), 0, "GONE 后停止轮询");
  ok(!h.rec.post.some((p) => p.url.includes("/cancel")), "GONE(404) 不重复取消已不存在的 attempt");

  await beginQr(h, "poll-5");
  h.getHandler = () => Promise.reject(hgErr("网络连接失败，请稍后重试", { code: "NETWORK" }));
  eq(h.timers.next(), 2000, "临时错误轮询");
  await flush();
  ok(h.els.hgQrMsg.textContent.includes("查询扫码状态失败：网络连接失败，请稍后重试") && h.els.hgQrMsg.textContent.includes("刷新二维码"), "轮询失败给出中文提示");
  eq(h.els.btnHgQr.textContent, "刷新二维码", "轮询失败后可刷新");
  eq(h.timers.count(), 0, "轮询失败后停止自动轮询");
  const cancel = h.rec.post.filter((p) => p.url === "/api/me/hongguo/qr/poll-5/cancel");
  eq(cancel.length, 1, "轮询失败尽力取消旧 attempt");
  ok(cancel[0].opt.headers["Content-Type"] === "application/json" && cancel[0].opt.headers["X-Auth-Token"] === "tok-A", "查询失败取消同样带 JSON Content-Type 与 token");
});

await test("关闭/切账号/退出：停止轮询、用发起时 token 尽力取消、旧回包不落地", async () => {
  const h = makeHarness();
  await beginQr(h, "att-close");
  let d = deferred();
  h.getHandler = () => d.promise;
  eq(h.timers.next(), 2000, "触发轮询");
  h.api.closeHgAccount();
  ok(h.els.hgAccountModal.hasClass("hidden"), "关闭隐藏弹窗");
  eq(h.timers.count(), 0, "关闭后无轮询 timer");
  const cancel = h.rec.post.find((p) => p.url === "/api/me/hongguo/qr/att-close/cancel");
  ok(cancel, "关闭时调用 cancel");
  eq(cancel.opt.headers["Content-Type"], "application/json", "cancel 带 JSON Content-Type");
  eq(cancel.opt.headers["X-Auth-Token"], "tok-A", "cancel 带发起时 token");
  eq(h.state.hg.attemptId, "", "关闭后清 attemptId");
  d.resolve({ status: "connected", account: { name: "不应显示" } });
  await flush();
  eq(h.state.hg.status, null, "关闭后旧 connected 回包丢弃");
  eq(h.els.hgName.textContent, "", "关闭后旧回包不写昵称");
  ok(h.els.hgConnected.hasClass("hidden"), "关闭后旧回包不显示已连接");
  ok(!h.rec.toast.includes("红果账号已连接"), "关闭后旧回包不提示连接成功");

  const h2 = makeHarness();
  await beginQr(h2, "att-switch");
  let d2 = deferred();
  h2.getHandler = (url) => { eq(url, "/api/me/hongguo/qr/att-switch"); return d2.promise; };
  eq(h2.timers.next(), 2000, "切账号前轮询在途");
  h2.switchAccount("tok-B");
  h2.api.hgResetSession();
  const c2 = h2.rec.post.filter((p) => p.url === "/api/me/hongguo/qr/att-switch/cancel");
  eq(c2.length, 1, "切账号取消旧 attempt");
  eq(c2[0].opt.headers["X-Auth-Token"], "tok-A", "切账号后取消旧 attempt 仍用 A 的 token，不用 B 的");
  eq(c2[0].opt.headers["Content-Type"], "application/json", "切账号取消带 JSON Content-Type");
  eq(h2.timers.count(), 0, "切账号后无轮询 timer");
  ok(h2.els.hgAccountModal.hasClass("hidden"), "切账号关闭弹窗");
  eq(h2.state.hg.status, null, "切账号清空红果状态");
  d2.resolve({ status: "waiting", image: "data:image/png;base64,QQ==" });
  await flush();
  eq(h2.els.hgQrMsg.textContent, "", "切账号后旧 waiting 回包不写新账号弹窗");
  eq(h2.els.hgQrImg.src, "", "切账号后旧回包不写二维码");
  eq(h2.timers.count(), 0, "切账号后旧回包不重新启动轮询");
  ok(h2.els.hgAccountModal.hasClass("hidden") && h2.els.hgConnected.hasClass("hidden") && h2.els.btnHgSync.hasClass("hidden") && h2.els.btnHgDisconnect.hasClass("hidden"), "切账号后弹窗关闭并回到未连接视图，不展示 A 数据");
  eq(h2.els.hgSummary.textContent, "", "切账号后旧摘要不残留");
  ok(h2.els.hgError.hasClass("hidden"), "切账号后旧错误不残留");

  const d3 = deferred();
  h2.getHandler = () => d3.promise;
  h2.api.openHgAccount();
  await flush();
  eq(h2.rec.get[h2.rec.get.length - 1].opt.headers["X-Auth-Token"], "tok-B", "新账号打开弹窗用 B 的 token");
  h2.switchAccount("tok-C");
  h2.api.hgResetSession();
  d3.resolve(connectedStatus({ account: { name: "B 的账号" } }));
  await flush();
  eq(h2.state.hg.status, null, "B 的状态回包不落到 C");
  eq(h2.els.hgName.textContent, "", "不显示 B 的昵称");

  const h3 = makeHarness();
  await beginQr(h3, "att-logout");
  h3.getHandler = () => new Promise(() => {});
  eq(h3.timers.next(), 2000, "退出前轮询在途");
  h3.logout();
  h3.api.hgResetSession();
  const c3 = h3.rec.post.find((p) => p.url === "/api/me/hongguo/qr/att-logout/cancel");
  ok(c3 && c3.opt.headers["X-Auth-Token"] === "tok-A", "退出登录后取消旧 attempt 仍带 A 的 token");
  eq(h3.timers.count(), 0, "退出后无轮询 timer");
  eq(h3.state.hg.status, null, "退出清空红果状态");
  ok(h3.els.hgAccountModal.hasClass("hidden") && h3.els.hgDisconnected.hasClass("hidden") && h3.els.hgConnected.hasClass("hidden"), "退出后弹窗与面板隐藏");
  eq(h3.els.btnHgSync.hasClass("hidden"), true, "退出后同步按钮隐藏");

  const h4 = makeHarness();
  const late = deferred();
  h4.postHandler = (url) => url === "/api/me/hongguo/qr" ? late.promise : Promise.resolve({ ok: true });
  h4.api.hgStartQr();
  h4.api.closeHgAccount();
  late.resolve({ attemptId: "late-att", image: "data:image/png;base64,TEFURQ==" });
  await flush();
  const c4 = h4.rec.post.find((p) => p.url === "/api/me/hongguo/qr/late-att/cancel");
  ok(c4 && c4.opt.headers["X-Auth-Token"] === "tok-A" && c4.opt.headers["Content-Type"] === "application/json", "二维码请求在途时关闭：晚到 attempt 仍尽力取消（带发起时 token/JSON 头）");
  eq(h4.els.hgQrImg.src, "", "关闭后晚到二维码不写入");
  eq(h4.timers.count(), 0, "关闭后晚到二维码不启动轮询");
});

await test("扫码 connected：停止轮询、刷新状态并自动执行一次同步（先回推历史再同步，随后刷新历史和收藏）", async () => {
  const h = makeHarness();
  let statusCalls = 0;
  h.getHandler = (url) => {
    eq(url, "/api/me/hongguo");
    statusCalls += 1;
    return Promise.resolve({ enabled: true, connected: false });
  };
  h.postHandler = (url) => {
    if (url === "/api/me/hongguo/qr") return Promise.resolve({ attemptId: "att-auto", image: "data:image/png;base64,QUJD" });
    if (url === "/api/me/hongguo/sync") {
      return Promise.resolve({ ok: true, status: connectedStatus({ account: { name: "红果A" }, lastSyncAt: 1700000009000 }), summary: { history: { uploaded: 1, imported: 2, unchanged: 1, failed: 0, skippedCooldown: 0 }, favorites: { addedRemote: 1, addedLocal: 1, removedRemote: 0, removedLocal: 0, unchanged: 2, failed: 0, unconfirmed: 0 }, errors: [] } });
    }
    return Promise.resolve({ ok: true });
  };
  h.api.openHgAccount();
  await flush();
  eq(statusCalls, 1, "打开弹窗读取一次状态");
  eq(h.els.hgTitle.textContent, "连接红果短剧账号", "未连接标题");
  h.api.hgStartQr();
  await flush();
  eq(h.timers.count(), 1, "二维码待扫，有一个轮询");
  h.getHandler = (url) => {
    if (url === "/api/me/hongguo") {
      statusCalls += 1;
      return Promise.resolve(connectedStatus({ account: { name: "红果A" }, lastSyncAt: 0, summary: null }));
    }
    if (url === "/api/me/hongguo/qr/att-auto") return Promise.resolve({ status: "connected", account: { name: "红果A" } });
    throw new Error("unexpected GET " + url);
  };
  eq(h.timers.next(), 2000, "轮询一次");
  await flush(30);
  eq(statusCalls, 2, "connected 后刷新一次状态");
  eq(h.timers.count(), 0, "connected 后停止轮询");
  eq(h.state.hg.attemptId, "", "connected 后清空 attemptId");
  const syncPosts = h.rec.post.filter((p) => p.url === "/api/me/hongguo/sync");
  eq(syncPosts.length, 1, "连接成功自动同步一次");
  const syncOpt = syncPosts[0].opt;
  ok(syncOpt && syncOpt.headers["Content-Type"] === "application/json" && syncOpt.headers["X-Auth-Token"] === "tok-A", "同步 POST 带 JSON Content-Type 与当前账号 token");
  eq(syncPosts[0].body, {}, "同步 POST body 为 {}");
  eq(h.rec.backfill.length, 1, "同步前回推一次本地历史队列");
  ok(h.rec.backfill[0] === h.histEntries, "回推内容来自 histLoad()");
  eq(h.rec.merges, 1, "同步后 mergeServerHistory 一次");
  eq(h.rec.favLoads, 1, "同步后 loadFavs 一次");
  eq(h.rec.refreshViews, 1, "同步后刷新历史视图");
  const iBackfill = h.rec.events.indexOf("backfill");
  const iSync = h.rec.events.indexOf("post:/api/me/hongguo/sync");
  const iMerge = h.rec.events.indexOf("merge");
  const iFav = h.rec.events.indexOf("favs");
  ok(iBackfill >= 0 && iBackfill < iSync, "backfillHistory 先于红果同步请求");
  ok(iSync < iMerge && iSync < iFav, "红果同步后拉取 mergeServerHistory 与 loadFavs");
  eq(h.els.hgName.textContent, "红果A", "显示红果昵称");
  ok(h.els.hgSummary.textContent.includes("历史：上传 1、导入 2、未变 1") && h.els.hgSummary.textContent.includes("收藏：加入红果 1、加入本站 1、未变 2"), "显示同步摘要: " + h.els.hgSummary.textContent);
  ok(h.els.hgLastSync.textContent.startsWith("上次同步："), "显示上次同步时间");
  eq(h.els.hgMsg.textContent, "同步完成。", "同步完成提示");
  eq(h.els.btnHgSync.disabled, false, "同步后按钮恢复可点");
  eq(h.els.btnHgSync.textContent, "立即同步", "同步后按钮文案恢复");
  eq(h.state.hg.syncing, false, "同步状态复位");
  ok(h.rec.toast.includes("红果账号已连接") && h.rec.toast.includes("红果账号同步完成"), "toast 提示连接成功与同步完成");
  eq(h.rec.toast.filter((m) => m === "红果账号同步完成").length, 1, "自动同步只触发一次");
  const count = h.rec.post.length;
  await flush();
  eq(h.rec.post.length, count, "没有重复自动同步");
});

await test("立即同步：先回推本地历史、防重复点击、成功后刷新；回推失败提示后仍同步", async () => {
  const h = makeHarness();
  h.state.hg = h.api.hgState();
  h.state.hg.status = connectedStatus({ lastSyncAt: 0 });
  h.api.renderHgAccount();
  ok(!h.els.btnHgSync.hasClass("hidden") && h.els.btnHgSync.disabled === false, "已连接可点立即同步");
  const db = deferred(), ds = deferred();
  h.backfillHandler = () => db.promise;
  h.postHandler = (url) => { if (url === "/api/me/hongguo/sync") return ds.promise; throw new Error("unexpected POST " + url); };
  const p1 = h.api.hgSyncNow(false);
  const p2 = h.api.hgSyncNow(false);
  eq(h.els.btnHgSync.disabled, true, "同步中禁用按钮");
  eq(h.els.btnHgSync.textContent, "同步中…", "同步中按钮显示同步中…");
  eq(h.els.hgMsg.textContent, "正在同步…", "同步中提示");
  await flush();
  eq(h.rec.backfill.length, 1, "重复调用只回推一次");
  eq(h.rec.post.length, 0, "历史回推完成前不发红果同步");
  db.resolve();
  await flush();
  eq(h.rec.post.filter((p) => p.url === "/api/me/hongguo/sync").length, 1, "历史回推后发起一次红果同步");
  ds.resolve({ ok: true, status: connectedStatus({ lastSyncAt: 1700000010000 }), summary: { history: { uploaded: 3, imported: 1, unchanged: 2, failed: 0 }, favorites: { addedRemote: 1, addedLocal: 2, unchanged: 5, failed: 0, unconfirmed: 0 }, errors: [] } });
  await flush(30);
  await Promise.all([p1, p2]);
  eq(h.rec.merges, 1, "手动同步后 mergeServerHistory 一次");
  eq(h.rec.favLoads, 1, "手动同步后 loadFavs 一次");
  eq(h.rec.refreshViews, 1, "刷新历史视图");
  eq(h.els.btnHgSync.disabled, false, "同步完成按钮恢复");
  eq(h.els.btnHgSync.textContent, "立即同步", "同步完成按钮文案恢复");
  eq(h.els.hgMsg.textContent, "同步完成。", "成功提示");
  ok(h.rec.toast.includes("红果账号同步完成"), "成功 toast");
  ok(h.els.hgSummary.textContent.includes("历史：上传 3、导入 1、未变 2") && h.els.hgSummary.textContent.includes("收藏：加入红果 1、加入本站 2、未变 5"), "摘要展示: " + h.els.hgSummary.textContent);
  eq(h.state.hg.syncing, false, "同步锁释放");

  const h2 = makeHarness();
  h2.state.hg = h2.api.hgState();
  h2.state.hg.status = connectedStatus();
  h2.api.renderHgAccount();
  h2.backfillHandler = () => { h2.rec.toast.push("有 1 条观看记录同步失败，切换网络后下次登录会自动补推"); return Promise.resolve(false); };
  h2.postHandler = () => Promise.resolve({ ok: true, status: connectedStatus(), summary: { history: { uploaded: 1 }, favorites: {}, errors: [] } });
  await h2.api.hgSyncNow(false);
  await flush(20);
  eq(h2.rec.post.filter((p) => p.url === "/api/me/hongguo/sync").length, 1, "历史回推失败提示后仍执行红果同步");
  eq(h2.els.hgMsg.textContent, "同步完成。", "回推失败不影响红果同步完成提示");
  ok(h2.rec.toast.some((m) => m.includes("观看记录同步失败")), "回推失败提示保留");
  eq(h2.rec.merges, 1, "回推失败后仍刷新历史");
  eq(h2.els.btnHgSync.disabled, false, "回推失败后按钮恢复");
});

await test("同步失败处理：部分失败摘要、409 未连接、通用错误、切账号后在途同步不落地", async () => {
  const h3 = makeHarness();
  h3.state.hg = h3.api.hgState();
  h3.state.hg.status = connectedStatus();
  h3.api.renderHgAccount();
  h3.postHandler = () => Promise.resolve({ ok: false, status: connectedStatus(), summary: { history: { uploaded: 1, failed: 1 }, favorites: { failed: 0, unconfirmed: 2 }, errors: [{ kind: "history", code: "UPSTREAM" }, { kind: "favorites", code: "UNCONFIRMED" }, { kind: "auth", code: "X" }, { kind: "profile", code: "Y" }, { kind: "history", code: "Z" }, { kind: "history", code: "EXTRA" }] } });
  await h3.api.hgSyncNow(false);
  await flush(30);
  ok(h3.els.hgMsg.textContent.includes("同步完成，但部分项目失败，详情见上方摘要。") && h3.els.hgMsg.hasClass("err"), "部分失败提示标红");
  eq(h3.rec.toast.filter((m) => m === "红果账号同步完成，但部分项目失败").length, 1, "部分失败 toast");
  const s3 = h3.els.hgSummary.textContent;
  ok(s3.includes("历史：上传 1、失败 1") && !s3.includes("收藏：失败 0") && s3.includes("收藏：未确认 2"), "部分失败摘要: " + s3);
  const errPart = s3.slice(s3.indexOf("部分失败："));
  ok(errPart.startsWith("部分失败：history（UPSTREAM）、favorites（UNCONFIRMED）、auth（X）、profile（Y）、history"), "错误列表格式: " + errPart);
  ok(!errPart.includes("EXTRA"), "错误列表最多展示 5 条");
  eq(h3.rec.merges, 1, "部分失败仍刷新已确认结果");
  eq(h3.rec.favLoads, 1, "部分失败仍刷新收藏");
  eq(h3.els.btnHgSync.disabled, false, "部分失败后按钮恢复");
  eq(h3.state.hg.syncing, false, "部分失败后锁释放");

  const h4 = makeHarness();
  h4.state.hg = h4.api.hgState();
  h4.state.hg.status = connectedStatus();
  h4.api.renderHgAccount();
  h4.postHandler = () => Promise.reject(hgErr("红果账号未连接", { code: "HONGGUO_NOT_CONNECTED", status: 409 }));
  await h4.api.hgSyncNow(false);
  await flush(20);
  eq(h4.state.hg.status, { enabled: true, connected: false }, "409 未连接后切回未连接状态");
  ok(!h4.els.hgDisconnected.hasClass("hidden") && h4.els.hgConnected.hasClass("hidden"), "409 后展示未连接面板");
  ok(h4.els.btnHgSync.hasClass("hidden") && !h4.els.btnHgQr.hasClass("hidden"), "409 后隐藏同步按钮、显示获取二维码");
  eq(h4.els.hgMsg.textContent, "红果账号未连接或连接已失效，请重新扫码连接。", "409 中文提示");
  eq(h4.els.btnHgSync.disabled, false, "409 后按钮不卡禁用");
  eq(h4.els.btnHgSync.textContent, "立即同步", "409 后按钮文案复位");
  eq(h4.els.hgTitle.textContent, "连接红果短剧账号", "409 后标题切回未连接");
  eq(h4.rec.merges, 0, "409 不刷新历史");
  eq(h4.rec.favLoads, 0, "409 不拉收藏");

  const h5 = makeHarness();
  h5.state.hg = h5.api.hgState();
  h5.state.hg.status = connectedStatus();
  h5.api.renderHgAccount();
  h5.postHandler = () => Promise.reject(hgErr("网络连接失败，请稍后重试", { code: "NETWORK" }));
  await h5.api.hgSyncNow(false);
  await flush(20);
  eq(h5.els.hgMsg.textContent, "同步失败：网络连接失败，请稍后重试", "通用失败提示");
  ok(h5.els.hgMsg.hasClass("err"), "通用失败标红");
  ok(!h5.els.hgConnected.hasClass("hidden"), "通用失败仍保持已连接视图");
  eq(h5.els.btnHgSync.disabled, false, "通用失败后按钮恢复");
  eq(h5.els.btnHgSync.textContent, "立即同步", "通用失败后按钮文案恢复");
  eq(h5.rec.merges + h5.rec.favLoads, 0, "通用失败不刷新历史/收藏");
  eq(h5.state.hg.syncing, false, "通用失败后锁释放");

  const h6 = makeHarness();
  h6.state.hg = h6.api.hgState();
  h6.state.hg.status = connectedStatus();
  h6.api.renderHgAccount();
  const db = deferred();
  h6.backfillHandler = () => db.promise;
  h6.postHandler = () => Promise.resolve({ ok: true, status: connectedStatus(), summary: { history: { uploaded: 1 } } });
  const p = h6.api.hgSyncNow(false);
  await flush();
  h6.switchAccount("tok-B");
  h6.api.hgResetSession();
  db.resolve();
  await flush(20);
  await p;
  eq(h6.rec.post.filter((x) => x.url === "/api/me/hongguo/sync").length, 0, "切账号后旧同步不再发往 B");
  eq(h6.state.hg.syncing, false, "切账号清掉同步锁");
  eq(h6.els.hgMsg.textContent, "", "切账号后旧同步不写提示");
  eq(h6.rec.merges + h6.rec.favLoads, 0, "切账号后旧同步不刷 B 的历史/收藏");

  const h7 = makeHarness();
  h7.state.hg = h7.api.hgState();
  h7.state.hg.status = connectedStatus();
  h7.api.renderHgAccount();
  const ds = deferred();
  h7.postHandler = () => ds.promise;
  const p7 = h7.api.hgSyncNow(false);
  await flush();
  eq(h7.rec.post.filter((x) => x.url === "/api/me/hongguo/sync").length, 1, "旧同步请求已发出");
  h7.switchAccount("tok-B");
  h7.api.hgResetSession();
  ds.resolve({ ok: true, status: connectedStatus({ account: { name: "A" } }), summary: { history: { uploaded: 2 } } });
  await flush(30);
  await p7;
  eq(h7.state.hg.status, null, "切换账号后旧同步回包不写状态");
  eq(h7.els.hgName.textContent, "", "旧同步回包不显示 A 的昵称");
  eq(h7.rec.merges + h7.rec.favLoads, 0, "旧同步回包不刷新 B 的历史/收藏");
  ok(!h7.rec.toast.includes("红果账号同步完成"), "旧同步回包不提示成功");
  eq(h7.state.hg.syncing, false, "切换账号后 syncing 复位");
  eq(h7.els.btnHgSync.textContent, "立即同步", "按钮文案复位");
});

await test("断开连接：需用户确认、同步中禁止、成功/失败清理与提示", async () => {
  const h = makeHarness();
  h.state.hg = h.api.hgState();
  h.state.hg.status = connectedStatus();
  h.api.renderHgAccount();
  h.setConfirm(false);
  h.api.hgDisconnect();
  eq(h.rec.confirm.length, 1, "断开前弹确认");
  ok(h.rec.confirm[0].includes("断开红果账号连接？") && h.rec.confirm[0].includes("不会删除本站的历史与收藏"), "确认文案说明影响");
  eq(h.rec.del.length, 0, "取消确认不调用 DELETE");
  eq(h.els.btnHgDisconnect.disabled, false, "取消确认按钮保持可用");

  h.setConfirm(true);
  const dd = deferred();
  h.delHandler = () => dd.promise;
  h.api.hgDisconnect();
  eq(h.rec.del.length, 1, "确认后调用 DELETE");
  eq(h.rec.del[0], { url: "/api/me/hongguo", body: {} }, "DELETE /api/me/hongguo body {}");
  eq(h.els.btnHgDisconnect.disabled, true, "断开请求中禁用按钮");
  eq(h.els.hgMsg.textContent, "正在断开…", "断开中提示");
  dd.resolve({ ok: true });
  await flush();
  eq(h.state.hg.status, { enabled: true, connected: false }, "断开成功切回未连接");
  ok(h.els.hgConnected.hasClass("hidden") && !h.els.hgDisconnected.hasClass("hidden"), "断开后展示未连接面板");
  ok(h.els.btnHgSync.hasClass("hidden") && h.els.btnHgDisconnect.hasClass("hidden") && !h.els.btnHgQr.hasClass("hidden"), "断开后隐藏同步/断开，显示获取二维码");
  eq(h.els.hgMsg.textContent, "", "断开成功清空提示");
  ok(h.rec.toast.includes("已断开红果账号连接"), "断开成功 toast");
  eq(h.els.btnHgDisconnect.disabled, false, "断开成功按钮恢复");
  eq(h.els.hgName.textContent, "", "断开后清空昵称");
  eq(h.innerHtmlWrites(), 0, "断开全程不写 innerHTML");

  const h2 = makeHarness();
  h2.state.hg = h2.api.hgState();
  h2.state.hg.status = connectedStatus();
  h2.api.renderHgAccount();
  h2.setConfirm(true);
  h2.delHandler = () => Promise.reject(hgErr("服务暂时不可用"));
  h2.api.hgDisconnect();
  await flush();
  eq(h2.els.hgMsg.textContent, "断开失败：服务暂时不可用", "断开失败中文提示");
  ok(h2.els.hgMsg.hasClass("err"), "断开失败标红");
  ok(!h2.els.hgConnected.hasClass("hidden"), "断开失败仍保持已连接视图");
  eq(h2.els.btnHgDisconnect.disabled, false, "断开失败按钮恢复");

  const h3 = makeHarness();
  h3.state.hg = h3.api.hgState();
  h3.state.hg.status = connectedStatus();
  h3.api.renderHgAccount();
  const db = deferred();
  h3.backfillHandler = () => db.promise;
  h3.postHandler = () => Promise.resolve({ ok: true, status: connectedStatus(), summary: { history: {}, favorites: {} } });
  h3.api.hgSyncNow(false);
  await flush();
  h3.setConfirm(true);
  h3.api.hgDisconnect();
  eq(h3.rec.confirm.length, 0, "同步中不弹断开确认");
  eq(h3.rec.del.length, 0, "同步中不调用 DELETE");
  eq(h3.els.hgMsg.textContent, "正在同步，请稍后再断开连接。", "同步中禁止断开的提示");
  db.resolve();
  await flush(20);

  const h4 = makeHarness();
  h4.state.hg = h4.api.hgState();
  h4.state.hg.status = connectedStatus();
  await beginQr(h4, "att-disconnect");
  h4.setConfirm(true);
  h4.delHandler = () => Promise.resolve({ ok: true });
  h4.api.hgDisconnect();
  await flush();
  const c4 = h4.rec.post.filter((p) => p.url === "/api/me/hongguo/qr/att-disconnect/cancel");
  eq(c4.length, 1, "断开成功停止轮询并尽力取消尚未完成的扫码 attempt");
  eq(c4[0].opt.headers["Content-Type"], "application/json", "断开取消带 JSON Content-Type");
  eq(c4[0].opt.headers["X-Auth-Token"], "tok-A", "断开取消带当前 token");
  eq(h4.timers.count(), 0, "断开后无 timer");
  eq(h4.els.btnHgDisconnect.disabled, false, "断开后按钮可用");
});

await test("pagehide：停止轮询、persisted 不取消、用 keepalive fetch 带发起时 token 尽力取消", async () => {
  const h = makeHarness();
  await beginQr(h, "att-hide");
  eq(h.timers.count(), 1, "有待轮询 timer");
  eq(h.els.hgQrImg.src, "data:image/png;base64,QUJD", "二维码已显示");
  h.api.hgOnPageHide({ persisted: true });
  eq(h.timers.count(), 1, "persisted=true（进入 bfcache）不停止、不取消");
  eq(h.rec.fetch.length, 0, "persisted 不发送取消");
  h.api.hgOnPageHide({ persisted: false });
  eq(h.timers.count(), 0, "pagehide 停止 timer");
  eq(h.rec.fetch.length, 1, "pagehide 发送一次 keepalive 取消");
  const f = h.rec.fetch[0];
  eq(f.url, "/api/me/hongguo/qr/att-hide/cancel", "取消 URL 正确编码 attemptId");
  eq(f.opt.method, "POST", "fetch 方法为 POST");
  eq(f.opt.keepalive, true, "keepalive=true");
  eq(f.opt.body, "{}", "取消 body 为 {}");
  eq(f.opt.headers["Content-Type"], "application/json", "取消带 JSON Content-Type");
  eq(f.opt.headers["X-Auth-Token"], "tok-A", "取消带发起时 token");
  eq(h.state.hg.attemptId, "", "pagehide 后清 attemptId");
  h.api.hgOnPageHide({ persisted: false });
  eq(h.rec.fetch.length, 1, "已取消后再次 pagehide 不重复请求");

  const h2 = makeHarness();
  h2.api.hgOnPageHide({});
  eq(h2.rec.fetch.length, 0, "无扫码 attempt 时 pagehide 不发取消请求");
  eq(h2.timers.count(), 0, "无扫码时也无 timer");

  const h3 = makeHarness();
  await beginQr(h3, "att-token-old");
  h3.switchAccount("tok-B");
  h3.api.hgOnPageHide({ persisted: false });
  eq(h3.rec.fetch.length, 1, "pagehide 取消旧账号 attempt");
  eq(h3.rec.fetch[0].opt.headers["X-Auth-Token"], "tok-A", "pagehide 取消用发起时旧 token，不用当前新账号 token");
});

await test("脱敏摘要与时间工具：计数映射、错误最多 5 条、部分失败判定、秒/毫秒时间", async () => {
  const h = makeHarness();
  const a = h.api;
  eq(a.hgSummaryText(null), "", "无摘要返回空");
  eq(a.hgSummaryText({}), "", "空对象无文案");
  const full = a.hgSummaryText({ history: { cloud: 9, local: 9, uploaded: 2, imported: 3, unchanged: 4, failed: 1, skippedCooldown: 5 }, favorites: { cloud: 9, local: 9, addedRemote: 6, addedLocal: 7, removedRemote: 8, removedLocal: 9, unchanged: 10, failed: 11, unconfirmed: 12 }, errors: [{ kind: "history", code: "E1" }, { kind: "favorites", code: "E2" }, { kind: "profile", code: "E3" }, { kind: "auth", code: "E4" }, { kind: "history" }, { kind: "auth", code: "E6" }] });
  ok(full.startsWith("历史：上传 2、导入 3、未变 4、失败 1、冷却跳过 5；"), "历史计数映射: " + full);
  ok(full.includes("收藏：加入红果 6、加入本站 7、红果移除 8、本站移除 9、未变 10、失败 11、未确认 12；部分失败："), "收藏计数映射: " + full);
  ok(full.includes("部分失败：history（E1）、favorites（E2）、profile（E3）、auth（E4）、history"), "错误列表拼装: " + full);
  ok(!full.includes("E6"), "错误最多展示 5 条");
  ok(!full.includes("cloud") && !full.includes("local"), "不直接暴露 cloud/local 原始字段名");
  eq(a.hgSummaryHasFailure({ history: { failed: 1 } }), true, "历史失败视为部分失败");
  eq(a.hgSummaryHasFailure({ favorites: { failed: 1 } }), true, "收藏失败视为部分失败");
  eq(a.hgSummaryHasFailure({ favorites: { unconfirmed: 1 } }), true, "收藏未确认视为部分失败");
  eq(a.hgSummaryHasFailure({ errors: [{ kind: "auth", code: "X" }] }), true, "errors 视为部分失败");
  eq(a.hgSummaryHasFailure({ history: { uploaded: 5, failed: 0 }, favorites: { unchanged: 2, unconfirmed: 0 }, errors: [] }), false, "无失败/错误/未确认不算部分失败");
  eq(a.hgSummaryHasFailure(null), false, "空摘要不算失败");
  eq(a.hgNum(-1), 0, "负数归零");
  eq(a.hgNum("x"), 0, "非数字归零");
  eq(a.hgFmtTime(0), "", "无时间返回空");
  ok(a.hgFmtTime(1700000000).length > 0 && a.hgFmtTime(1700000000) === a.hgFmtTime(1700000000000), "秒级时间戳按毫秒补全且格式一致");
  const opt = a.hgAuthOpt("t");
  eq(opt.headers["Content-Type"], "application/json", "hgAuthOpt 总是带 JSON Content-Type");
  eq(opt.headers["X-Auth-Token"], "t", "hgAuthOpt 带 token");
  eq(a.hgAuthOpt("").headers["Content-Type"], "application/json", "无 token 时也带 JSON Content-Type");
  ok(!("X-Auth-Token" in a.hgAuthOpt("").headers), "无 token 时不带 X-Auth-Token");
});

console.log("");
if (failures.length) {
  console.error("FAILURES: " + failures.length + " / passed: " + passed);
  for (const failure of failures) console.error("- " + failure.name + " :: " + String((failure.error && failure.error.message) || failure.error));
  process.exit(1);
}
console.log("ALL PASS: " + passed + " tests");
