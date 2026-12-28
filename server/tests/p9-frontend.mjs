#!/usr/bin/env node
// p9-frontend.mjs — issue #49 前端逻辑专项回归（直接抽取真实 web/app.js 函数，不启动浏览器/不联网）。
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
function slice(startMarker, endMarker) {
  const a = APP.indexOf(startMarker);
  const b = APP.indexOf(endMarker, a + startMarker.length);
  assert.ok(a >= 0 && b > a, "slice anchors: " + startMarker + " -> " + endMarker);
  return APP.slice(a, b);
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

function buildAuto(env) {
  const code = slice("  // 跨季目标：", "  // ---- 自动连播开关");
  const factory = new Function("state", "$", "api", "applyDetail", "playEpisode", "finishEpisode", "wakePlayerUi", "toast", "autoNextAllowed",
    "var seasonSwitchSeq = 0;\n" + code + "\n return { nextSeasonOf, nextAutoTarget, canAutoNext, startNextSeason, cancel() { seasonSwitchSeq++; } };");
  return factory(env.state, env.$, env.api, env.applyDetail, env.playEpisode, env.finishEpisode, env.wakePlayerUi, env.toast, env.autoNextAllowed);
}
function detailFixture() {
  return {
    id: "1001", title: "多季剧", lines: [{ episodes: [{ id: "e1" }, { id: "e2" }] }],
    seasons: [
      { id: "1001", season: 1, title: "第一季", episodes: 2, playable: true, current: true },
      { id: "1002", season: 2, title: "第二季", episodes: 8, playable: true, current: false },
      { id: "1003", season: 3, title: "第三季", episodes: 0, playable: false, current: false, status: "待上线" },
    ],
  };
}

await test("自动跨季：目标解析（下一可播季 / 单季 / 无当前季 / 无季表）", async () => {
  const state = { detail: detailFixture(), line: 0, epIdx: 0, viewSource: "hongguo", autoNextLatch: false, epSwitching: false, buffering: false };
  const api = buildAuto({ state, $: () => ({ classList: { contains: () => false } }), api: async () => ({}), applyDetail() {}, playEpisode() {}, finishEpisode() {}, wakePlayerUi() {}, toast() {}, autoNextAllowed: () => true });
  eq(api.nextSeasonOf(state.detail).id, "1002", "当前第 1 季 → 下一可播第 2 季");
  eq(api.nextAutoTarget(), { kind: "episode" }, "还有下一集时优先下一集");
  state.epIdx = 1;
  eq(api.nextAutoTarget(), { kind: "season", season: state.detail.seasons[1] }, "当前季末集 → 跨季目标");
  eq(api.canAutoNext(), true, "末集但存在下一可播季时连播仍可用");

  const upcomingOnly = detailFixture();
  upcomingOnly.seasons = [upcomingOnly.seasons[0], upcomingOnly.seasons[2]];
  eq(api.nextSeasonOf(upcomingOnly), null, "只有待上线下一季时返回 null");
  const zeroEps = detailFixture();
  zeroEps.seasons = [zeroEps.seasons[0], { id: "1009", season: 2, title: "第二季（占位）", episodes: 0, playable: true }];
  eq(api.nextSeasonOf(zeroEps), null, "季表列出但尚无分集的下一季不视为可衔接");
  const single = detailFixture();
  single.seasons = [single.seasons[0]];
  eq(api.nextSeasonOf(single), null, "只有一季时返回 null");
  eq(api.nextSeasonOf({ ...detailFixture(), seasons: [] }), null, "无季表时返回 null");
  const noCurrentFlag = detailFixture();
  noCurrentFlag.seasons[0].current = false;
  eq(api.nextSeasonOf(noCurrentFlag).id, "1002", "缺少 current 标记时按当前 id 匹配当前季");
  const skipPending = detailFixture();
  skipPending.seasons = [skipPending.seasons[0], skipPending.seasons[2], { id: "1004", season: 4, episodes: 5, playable: true }];
  eq(api.nextSeasonOf(skipPending).id, "1004", "跳过不可播季，选择之后的可播季");
});

await test("自动跨季：加载成功静默播下一季第 1 集；关闭/手动操作使晚到响应失效", async () => {
  const state = { detail: detailFixture(), line: 0, epIdx: 1, viewSource: "hongguo", autoNextLatch: false, epSwitching: false, buffering: false };
  const calls = { api: [], apply: [], play: [], finish: 0, wake: 0, toast: [] };
  let resolveDetail = null;
  const player = { classList: { contains: () => false } };
  const api = buildAuto({
    state, $: (id) => id === "player" ? player : {}, api: (url, params) => { calls.api.push({ url, params }); return new Promise((resolve) => { resolveDetail = resolve; }); },
    applyDetail: (d, keep) => { calls.apply.push([d, keep]); }, playEpisode: (...args) => calls.play.push(args),
    finishEpisode: () => { calls.finish += 1; state.autoNextLatch = true; }, wakePlayerUi: () => { calls.wake += 1; },
    toast: (m) => calls.toast.push(m), autoNextAllowed: () => true,
  });
  const nextSeason = { id: "1002", season: 2 };
  eq(api.startNextSeason(nextSeason), true, "启动跨季加载");
  ok(state.autoNextLatch && state.epSwitching && state.buffering, "加载期间锁住重复自动切集");
  eq(calls.api[0], { url: "/api/detail", params: { source: "hongguo", id: "1002" } }, "按当前源拉下一季详情");
  const nd = { ...detailFixture(), id: "1002" };
  resolveDetail(nd);
  await tick();
  eq(calls.apply.length, 1, "详情返回后更新详情状态");
  ok(calls.apply[0][0] === nd && calls.apply[0][1] === true, "自动跨季不滚动页面");
  eq(calls.play, [[0, 0, 0, true]], "从下一季第 1 集 0 秒以自动方式起播");
  eq(calls.finish, 0, "成功时不结束当前播放");

  const state2 = { detail: detailFixture(), line: 0, epIdx: 1, viewSource: "hongguo", autoNextLatch: false, epSwitching: false, buffering: false };
  let resolve2 = null;
  const calls2 = { apply: 0, play: 0 };
  const api2 = buildAuto({
    state: state2, $: () => player, api: () => new Promise((resolve) => { resolve2 = resolve; }),
    applyDetail: () => { calls2.apply += 1; }, playEpisode: () => { calls2.play += 1; }, finishEpisode: () => {}, wakePlayerUi: () => {}, toast: () => {}, autoNextAllowed: () => true,
  });
  api2.startNextSeason(nextSeason);
  api2.cancel();
  resolve2(nd);
  await tick();
  eq(calls2.apply, 0, "用户关闭播放器/手动切集后晚到的详情不落地");
  eq(calls2.play, 0, "晚到响应不会重新打开播放");
});

await test("自动跨季：详情加载失败或页面不再允许自动连播时停止并落盘", async () => {
  const state = { detail: detailFixture(), line: 0, epIdx: 1, viewSource: "hongguo", autoNextLatch: false, epSwitching: false, buffering: false };
  const calls = { finish: 0, wake: 0, toast: [], apply: 0, play: 0 };
  let rejectDetail = null;
  const player = { classList: { contains: () => false } };
  const api = buildAuto({
    state, $: () => player, api: () => new Promise((resolve, reject) => { rejectDetail = reject; }),
    applyDetail: () => { calls.apply += 1; }, playEpisode: () => { calls.play += 1; },
    finishEpisode: () => { calls.finish += 1; state.autoNextLatch = true; }, wakePlayerUi: () => { calls.wake += 1; },
    toast: (m) => calls.toast.push(m), autoNextAllowed: () => true,
  });
  api.startNextSeason({ id: "1002", season: 2 });
  rejectDetail(new Error("上游超时"));
  await tick();
  eq(calls.finish, 1, "加载失败时保留当前集结束状态并落盘");
  eq(calls.apply + calls.play, 0, "加载失败不切换也不自动重试");
  ok(calls.toast[calls.toast.length - 1].includes("下一季加载失败") && calls.toast[calls.toast.length - 1].includes("上游超时"), "失败提示包含原因");
  eq(state.epSwitching, false, "失败后释放切集锁");
  eq(state.buffering, false, "失败后清除缓冲标记");

  const state2 = { detail: detailFixture(), line: 0, epIdx: 1, viewSource: "hongguo", autoNextLatch: false, epSwitching: false, buffering: false };
  let resolve2 = null;
  const calls2 = { finish: 0, apply: 0, play: 0 };
  let allowed = true;
  const api2 = buildAuto({
    state: state2, $: () => player, api: () => new Promise((resolve) => { resolve2 = resolve; }),
    applyDetail: () => { calls2.apply += 1; }, playEpisode: () => { calls2.play += 1; },
    finishEpisode: () => { calls2.finish += 1; state2.autoNextLatch = true; }, wakePlayerUi: () => {}, toast: () => {}, autoNextAllowed: () => allowed,
  });
  api2.startNextSeason({ id: "1002", season: 2 });
  allowed = false; // 例如加载期间用户关闭连播/打开弹层/切后台
  resolve2({ ...detailFixture(), id: "1002" });
  await tick();
  eq(calls2.finish, 1, "加载期间不再允许连播：结束当前集并落盘");
  eq(calls2.apply + calls2.play, 0, "不再自动跨季起播");

  const state3 = { detail: detailFixture(), line: 0, epIdx: 1, viewSource: "hongguo", autoNextLatch: false, epSwitching: false, buffering: false };
  let resolve3 = null;
  const calls3 = { finish: 0, apply: 0, play: 0, wake: 0, toast: [] };
  const api3 = buildAuto({
    state: state3, $: () => player, api: () => new Promise((resolve) => { resolve3 = resolve; }),
    applyDetail: () => { calls3.apply += 1; }, playEpisode: () => { calls3.play += 1; },
    finishEpisode: () => { calls3.finish += 1; state3.autoNextLatch = true; }, wakePlayerUi: () => { calls3.wake += 1; },
    toast: (m) => calls3.toast.push(m), autoNextAllowed: () => true,
  });
  api3.startNextSeason({ id: "1002", season: 2 });
  resolve3({ ...detailFixture(), id: "1002", lines: [], episodes: [] });
  await tick();
  eq(calls3.apply + calls3.play, 0, "下一季详情无可播分集时不落入空白详情");
  eq(calls3.finish, 1, "下一季无分集时保留当前集结束状态");
  ok(calls3.toast[calls3.toast.length - 1].includes("暂无可播放剧集"), "提示下一季暂无可播放剧集");
  eq(state3.epSwitching, false, "无分集失败后释放切集锁");
  eq(state3.buffering, false, "无分集失败后清除缓冲标记");
});

await test("订阅前端：季表归一化、系列锚点与当前详情订阅态匹配", async () => {
  const code = slice("  function subSeasonsOf(d) {", "  function loadSubscriptions() {");
  const state = { subscriptions: [{ source: "hongguo", key: "1001", anchorId: "1001", lastSeasonId: "1002", lastSeason: 2 }], subNotices: [] };
  const helpers = new Function("state", code + "\n return { subSeasonsOf, seriesKeyOfDetail, findSubscription, isSubscribed };")(state);
  const detail = detailFixture();
  detail.id = "1002"; detail.episodes = [{ id: "e1" }, { id: "e2" }];
  detail.seasons[0].current = false; detail.seasons[1].current = true;
  detail.seasons[1].episodes = 0; // 模拟季表偶发集数为 0，当前季应由详情分集数兜底
  const seasons = helpers.subSeasonsOf(detail);
  eq(seasons.map((s) => s.season), [1, 2, 3], "季按季号升序");
  eq(seasons[1].episodes, 2, "当前季集数用详情分集数兜底");
  eq(seasons[2].playable, false, "待上线季保留不可播状态");
  eq(helpers.seriesKeyOfDetail(detail), "1001", "从第二季详情也得到第一季作为系列锚点");
  eq(helpers.isSubscribed("hongguo", detail), true, "已订阅系列的所有季详情都显示已订阅");
  eq(helpers.isSubscribed("other", detail), false, "不同数据源不误匹配");
  const single = { id: "9001", episodes: [], seasons: [] };
  eq(helpers.seriesKeyOfDetail(single), "9001", "无季表时以当前 id 为锚点");
  eq(helpers.isSubscribed("hongguo", single), false, "未订阅的单季剧不误显示");
});

await test("订阅面板：通知与订阅列表渲染、点击通知打开新季", async () => {
  function makeEl(tag) {
    let classes = new Set();
    let text = "";
    const el = {
      tagName: String(tag).toUpperCase(), children: [], style: {}, attrs: {}, listeners: {},
      get textContent() { return el.children.length ? el.children.map((c) => c.textContent).join("") : text; },
      set textContent(v) { text = String(v); el.children = []; },
      set className(v) { classes = new Set(String(v || "").split(/\s+/).filter(Boolean)); },
      get className() { return [...classes].join(" "); },
      classList: { contains: (c) => classes.has(c), add: (...cs) => cs.forEach((c) => classes.add(c)), remove: (...cs) => cs.forEach((c) => classes.delete(c)), toggle: (c, f) => { const on = f === undefined ? !classes.has(c) : !!f; if (on) classes.add(c); else classes.delete(c); return on; } },
      appendChild(c) { el.children.push(c); return c; },
      addEventListener(t, fn) { (el.listeners[t] = el.listeners[t] || []).push(fn); },
      click() { for (const fn of el.listeners.click || []) fn({ stopPropagation() {}, preventDefault() {} }); },
    };
    return el;
  }
  const box = makeEl("div");
  const state = {
    subscriptions: [{ source: "hongguo", key: "1001", anchorId: "1001", lastSeason: 2, lastSeasonId: "1002", title: "多季剧", cover: "c", lastChecked: 1 }],
    subNotices: [{ id: 1, source: "hongguo", key: "1001", title: "多季剧", cover: "c", season: 3, seasonId: "1003", seasonTitle: "第三季", episodes: 12, at: 1, readAt: 0 }],
  };
  const calls = { opened: [], closed: 0, removed: [] };
  const code = slice("  function renderSubscriptions() {", "  // ================= 下载（服务端落盘到 NAS） =================");
  const render = new Function("state", "$", "document", "makeCover", "ago", "openDetail", "closeSubscriptions", "removeSubscription", code + "\n return renderSubscriptions;")(
    state, (id) => id === "subList" ? box : null, { createElement: makeEl }, () => makeEl("img"), () => "刚刚",
    (id, src) => calls.opened.push({ id, src }), () => { calls.closed += 1; }, (sub) => { calls.removed.push(sub.key); });
  render();
  const all = box.textContent;
  ok(all.includes("新一季上线") && all.includes("第 3 季已上线") && all.includes("共 12 集"), "渲染新季上线通知");
  ok(all.includes("我的订阅（1）") && all.includes("多季剧") && all.includes("已看到第 2 季"), "渲染订阅列表与基线");
  function findButton(node, label) {
    if (node.tagName === "BUTTON" && node.textContent === label) return node;
    for (const c of node.children || []) { const hit = findButton(c, label); if (hit) return hit; }
    return null;
  }
  const noticeBtn = findButton(box, "查看新季");
  ok(noticeBtn, "通知带查看新季按钮");
  noticeBtn.click();
  eq(calls.closed, 1, "查看通知前关闭订阅弹窗");
  eq(calls.opened, [{ id: "1003", src: "hongguo" }], "点击通知打开新季详情");
  const cancelBtn = findButton(box, "取消订阅");
  ok(cancelBtn, "订阅项带取消订阅按钮");
  cancelBtn.click();
  eq(calls.removed, ["1001"], "取消订阅调用对应系列 key");
});

await test("接线检查：入口、详情按钮、自动检查、样式与提示文案", async () => {
  for (const id of ["btnSubscriptions", "subBadge", "dSubscribe", "subModal", "btnSubCheck", "btnSubClose", "subList"]) {
    ok(HTML.includes('id="' + id + '"'), "index.html 含 #" + id);
  }
  ok(HTML.includes("自动连播：开启时一集播完自动接下一集，当前季播完自动接下一季"), "连播按钮提示说明可跨季");
  ok(CSS.includes(".histrow.subnotice") && CSS.includes(".sub-section-title"), "订阅通知样式已添加");
  for (const needle of [
    "openSubscriptions", "closeSubscriptions", "toggleSubscribe(state.detail)", "checkSubscriptions(false, true)",
    "setInterval(function () { if (state.user) { checkUpdates(false, true); checkSubscriptions(false, true); } }, 10 * 60 * 1000)",
    "t.id === 'subModal'", "markSubscriptionsRead", "loadSubscriptions()",
  ]) ok(APP.includes(needle), "app.js 接线含: " + needle);
  ok(APP.includes("function nextSeasonOf(d)") && APP.includes("function startNextSeason(season)"), "自动跨季逻辑已接入");
});

if (failures.length) {
  console.error("FAIL p9-frontend: " + failures.length + " failed, " + passed + " passed");
  process.exit(1);
}
console.log("PASS p9-frontend: " + passed + " tests");
