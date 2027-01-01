// 星芽短剧源回归：device 不再写死，账号被禁用/鉴权失效时自动换设备重登并重试一次（离线、自包含）。
// 用法：node server/tests/p17-xingya.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(TEST_DIR, "..", "..");
const XINGYA_PATH = path.join(APP_ROOT, "sources", "builtin", "xingya.js");
const OLD_HARDCODED_DEVICE = "24250683a3bdb3f118dff25ba4b1cba1a";
let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("[PASS] " + name);
  } catch (error) {
    failures.push(name + ": " + ((error && error.stack) || error));
    console.log("[FAIL] " + name);
  }
}
async function rejected(promise) {
  try { await promise; } catch (error) { return error; }
  return null;
}
function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}
function loadXingya(fetchImpl) {
  const source = fs.readFileSync(XINGYA_PATH, "utf8");
  const calls = [];
  const context = vm.createContext({
    fetch(url, options) {
      const call = { url: String(url), options: options || {} };
      calls.push(call);
      return Promise.resolve(fetchImpl(call, calls.length, calls));
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    queueMicrotask,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
  });
  new vm.Script(source, { filename: "xingya.js" }).runInContext(context);
  assert.ok(context.spider && typeof context.spider.category === "function", "xingya.js 应暴露 spider API");
  return { spider: context.spider, calls, context };
}
function theaterRow(id, title) {
  return { type: "Theater", theater: { id, title, total: 30, cover_url: "https://img.example/" + id + ".jpg", play_amount_str: "1.2万" } };
}
function parseLoginDevice(call) {
  const body = JSON.parse(String((call.options && call.options.body) || "{}"));
  return String(body.device || "");
}

await test("登录使用运行期生成的 32 位十六进制 device，而不是已封禁的写死 device", async () => {
  const logins = [];
  const { spider, calls } = loadXingya((call) => {
    const url = new URL(call.url);
    if (url.hostname === "u.shytkjgs.com" && url.pathname === "/user/v1/account/login") {
      logins.push(parseLoginDevice(call));
      return jsonResponse({ code: "ok", data: { token: "tok-fresh" } });
    }
    if (url.pathname === "/cloud/v2/theater/home_page") {
      assert.equal(call.options.headers.authorization, "tok-fresh", "列表请求应携带登录 token");
      return jsonResponse({ code: "ok", data: { list: [theaterRow(26557, "跟着红军走")] } });
    }
    throw new Error("意外请求: " + call.url);
  });
  const result = await spider.category("1", 1, {}, {});
  assert.equal(logins.length, 1, "首次调用应登录一次");
  assert.match(logins[0], /^[0-9a-f]{32}$/, "device 应为 32 位十六进制");
  assert.notEqual(logins[0], OLD_HARDCODED_DEVICE, "不得再使用已封禁的写死 device");
  assert.equal(result.list.length, 1);
  assert.equal(result.list[0].vod_id, "26557");
  assert.equal(result.list[0].vod_name, "跟着红军走");
  assert.equal(result.list[0].vod_remarks, "30集 · 1.2万次播放");
  assert.equal(calls.filter((c) => c.url.includes("/user/v1/account/login")).length, 1, "同一运行期只登录一次");
});

await test("账号被禁用（FromValidate / 账号已被禁用）时自动换设备重登并重试成功", async () => {
  const logins = [];
  const authSeen = [];
  let listCalls = 0;
  const { spider } = loadXingya((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/user/v1/account/login") {
      const device = parseLoginDevice(call);
      logins.push(device);
      return jsonResponse({ code: "ok", data: { token: "tok-" + logins.length } });
    }
    if (url.pathname === "/cloud/v2/theater/home_page") {
      listCalls += 1;
      const auth = call.options.headers.authorization;
      authSeen.push(auth);
      if (auth === "tok-1") return jsonResponse({ code: "FromValidate", data: null, msg: "账号已被禁用", status: 200 });
      return jsonResponse({ code: "ok", data: { list: [theaterRow(1001, "重生之后")] } });
    }
    throw new Error("意外请求: " + call.url);
  });
  const result = await spider.category("1", 1, {}, {});
  assert.equal(logins.length, 2, "被禁用后应重新登录一次");
  assert.notEqual(logins[0], logins[1], "重登必须换新的 device");
  assert.equal(listCalls, 2, "列表请求应重试一次");
  assert.deepEqual(authSeen, ["tok-1", "tok-2"], "重试应使用新 token");
  assert.equal(result.list[0].vod_name, "重生之后");
});

await test("换设备重登后仍被拒绝时只重试一次并抛出 REJECTED，不死循环", async () => {
  let listCalls = 0;
  const { spider } = loadXingya((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/user/v1/account/login") return jsonResponse({ code: "ok", data: { token: "tok" } });
    if (url.pathname === "/cloud/v2/theater/home_page") {
      listCalls += 1;
      return jsonResponse({ code: "FromValidate", data: null, msg: "账号已被禁用" });
    }
    throw new Error("意外请求: " + call.url);
  });
  const error = await rejected(spider.category("1", 1, {}, {}));
  assert.ok(error, "应抛出错误");
  assert.equal(error.code, "REJECTED");
  assert.match(error.message, /账号已被禁用/);
  assert.equal(listCalls, 2, "最多重试一次");
});

await test("token 失效（Unauthorized）同样触发换设备重登并重试", async () => {
  const logins = [];
  const { spider } = loadXingya((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/user/v1/account/login") {
      logins.push(parseLoginDevice(call));
      return jsonResponse({ code: "ok", data: { token: "tok-" + logins.length } });
    }
    if (url.pathname === "/cloud/v2/theater/home_page") {
      if (call.options.headers.authorization === "tok-1") return jsonResponse({ code: "Unauthorized", msg: "token 过期" });
      return jsonResponse({ code: "ok", data: { list: [theaterRow(2, "过期重登")] } });
    }
    throw new Error("意外请求: " + call.url);
  });
  const result = await spider.category("1", 1, {}, {});
  assert.equal(logins.length, 2);
  assert.notEqual(logins[0], logins[1], "重登应换设备");
  assert.equal(result.list[0].vod_name, "过期重登");
});

await test("init 重置 token 与 device，下一次请求重新登录", async () => {
  const logins = [];
  const { spider } = loadXingya((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/user/v1/account/login") {
      logins.push(parseLoginDevice(call));
      return jsonResponse({ code: "ok", data: { token: "tok-" + logins.length } });
    }
    if (url.pathname === "/v2/theater_parent/detail") {
      assert.equal(call.options.headers.authorization, "tok-" + logins.length);
      return jsonResponse({ code: "ok", data: { id: 26557, title: "跟着红军走", total: 1, theaters: [{ num: 1, son_video_url: "https://cdn.example/1.mp4" }] } });
    }
    throw new Error("意外请求: " + call.url);
  });
  const first = await spider.detail("26557");
  assert.equal(first.list[0].vod_play_url, "第1集$https://cdn.example/1.mp4");
  assert.equal(logins.length, 1);
  spider.init({});
  await spider.detail("26557");
  assert.equal(logins.length, 2, "init 后应重新登录");
  assert.notEqual(logins[0], logins[1], "init 后应重新生成 device");
});

await test("冷启动并发请求共享同一在途登录，只注册一次设备", async () => {
  const logins = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { spider } = loadXingya((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/user/v1/account/login") {
      logins.push(parseLoginDevice(call));
      return gate.then(() => jsonResponse({ code: "ok", data: { token: "tok-cold" } }));
    }
    if (url.pathname === "/cloud/v2/theater/home_page") {
      assert.equal(call.options.headers.authorization, "tok-cold");
      const tid = url.searchParams.get("theater_class_id");
      return jsonResponse({ code: "ok", data: { list: [theaterRow(Number(tid) * 100, "冷启动-" + tid)] } });
    }
    throw new Error("意外请求: " + call.url);
  });
  const p1 = spider.category("1", 1, {}, {});
  const p2 = spider.category("2", 1, {}, {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(logins.length, 1, "两个并发冷启动请求只能发一次登录");
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(logins.length, 1);
  assert.equal(a.list[0].vod_name, "冷启动-1");
  assert.equal(b.list[0].vod_name, "冷启动-2");
});

await test("已登录 token 被并发拒绝时只轮换一次 device，重试共用同一新 token", async () => {
  const logins = [];
  const authSeen = [];
  let releaseRelogin;
  let startedRelogin;
  const gate = new Promise((resolve) => { releaseRelogin = resolve; });
  const started = new Promise((resolve) => { startedRelogin = resolve; });
  const { spider } = loadXingya((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/user/v1/account/login") {
      logins.push(parseLoginDevice(call));
      if (logins.length === 2) {
        queueMicrotask(() => startedRelogin());
        return gate.then(() => jsonResponse({ code: "ok", data: { token: "tok-2" } }));
      }
      return jsonResponse({ code: "ok", data: { token: "tok-" + logins.length } });
    }
    if (url.pathname === "/cloud/v2/theater/home_page") {
      const auth = call.options.headers.authorization;
      const tid = url.searchParams.get("theater_class_id");
      authSeen.push(tid + ":" + auth);
      if (auth === "tok-1" && tid !== "3") return jsonResponse({ code: "FromValidate", data: null, msg: "账号已被禁用" });
      return jsonResponse({ code: "ok", data: { list: [theaterRow(Number(tid) * 100, "并发-" + tid)] } });
    }
    throw new Error("意外请求: " + call.url);
  });
  // 先拿到初始 token；这次正常请求让 token 进入实例缓存。
  await spider.category("3", 1, {}, {});
  assert.equal(logins.length, 1);
  const p1 = spider.category("1", 1, {}, {});
  const p2 = spider.category("2", 1, {}, {});
  await started;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(logins.length, 2, "两次拒绝期间只能有一个在途重登，不能再发第三次登录");
  releaseRelogin();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a.list[0].vod_name, "并发-1");
  assert.equal(b.list[0].vod_name, "并发-2");
  assert.equal(logins.length, 2, "整轮并发只轮换一次 device");
  assert.notEqual(logins[0], logins[1], "重登应换新的 device");
  assert.equal(authSeen.filter((x) => x.endsWith(":tok-1")).length, 3, "初始请求加两个并发请求使用第一代 token");
  assert.equal(authSeen.filter((x) => x.endsWith(":tok-2")).length, 2, "两个重试都必须使用同一个新 token");
  assert.equal(new Set(authSeen.map((x) => x.split(":")[1])).size, 2, "不存在第三代或交叉 token");
});
console.log("");
if (failures.length) {
  console.log("FAIL p17-xingya: " + passed + " passed, " + failures.length + " failed");
  for (const item of failures) console.log("  - " + item);
  process.exit(1);
}
console.log("PASS p17-xingya: " + passed + " assertions");
