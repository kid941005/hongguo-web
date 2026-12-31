#!/usr/bin/env node
// P14：红果官方高清兜底——player 签名族单集 GET 与 V5 video_tab 主链隔离。
// 纯离线：签名金标来自上游 drama v10.7.1 playback-signature.js 的 signPlayer，
// 网络行为用 axios adapter 模拟；真实联网验收另见交付报告，不放进自测。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import axios from "axios";
import { createOfficial, signPlayerSingleRequest, parsePlayerSingleResponse } from "../official.mjs";

let assertions = 0;
function ok(value, message) { assert.ok(value, message); assertions += 1; }
function eq(actual, expected, message) { assert.deepStrictEqual(actual, expected, message); assertions += 1; }
function throws(fn, pattern, message) { assert.throws(fn, pattern, message); assertions += 1; }

const EP = "7720585159661063193";
const IDENTITY = Object.freeze({
  iid: "8000000000000000",
  cdid: "123e4567-e89b-42d3-a456-426614174000",
  device_id: "7000000000000000",
});
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

// 1. 签名金标：固定时间与随机源，query 顺序/布尔字面量/空参数、四个签名头与 UA 全部钉死。
{
  const now = 1762600000123;
  const req = signPlayerSingleRequest({
    epId: EP, identity: IDENTITY, now, randField: 12345678, ladonRandom: Buffer.from("01020304", "hex"),
  });
  const expectedQuery = [
    "aid=8662", "app_name=novelread", "version_code=74332", "version_name=7.4.3.32",
    "channel=vivo_8662_64", "device_platform=android", "device_type=PGT-AN10", "os_version=12",
    "update_version_code=74332", "iid=8000000000000000", "cdid=123e4567-e89b-42d3-a456-426614174000",
    "device_id=7000000000000000", "video_id=" + EP, "video_id_type=0", "device_level=1",
    "need_all_video_definition=true", "need_mp4_align=false", "use_os_player=false",
    "video_platform=1024", "source=0", "from_video_id=", "ts=1762600000", "_rticket=1762600000123",
  ].join("&");
  eq(req.url, "https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/video_tab/video_model/v1/?" + expectedQuery, "单集 GET URL 与上游 query 逐字节一致");
  eq(req.method, "get", "单集请求走 GET");
  eq(req.body, null, "单集请求无请求体");
  eq(req.headers["x-ss-req-ticket"], "1762600000000", "x-ss-req-ticket = ts 毫秒");
  eq(req.headers["x-khronos"], "1762600000", "x-khronos = ts 秒");
  eq(sha256(req.headers["x-ladon"]), "ca16e468e7c1a52448ea7a1140b271984d0072181f5a7074bd40638aea32155b", "x-ladon 与上游 signPlayer 金标一致");
  eq(sha256(req.headers["x-argus"]), "acf6fe900d31ffaa4aa46b8e450f95bf104a460e707587180833a673af526c59", "x-argus（installId 为空串）与上游 signPlayer 金标一致");
  eq(req.headers["x-ss-stub"], "", "空体 x-ss-stub 为空串");
  eq(req.headers["Content-Type"], "application/json; charset=UTF-8", "Content-Type 对齐上游");
  eq(req.headers["sdk-version"], "2", "sdk-version 对齐上游");
  eq(req.headers["x-xs-from-web"], "0", "x-xs-from-web 对齐上游");
  eq(req.headers["passport-sdk-version"], "5051452", "passport-sdk-version 对齐上游");
  eq(req.headers["x-ss-dp"], "8662", "x-ss-dp 对齐上游");
  eq(req.headers["User-Agent"], "com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)", "UA 为 74332 播放器版本并保留已注册设备资料");
  // 不传固定随机源时也必须可重复调用且每次有独立随机性/合法长度，而不是抛错或复用旧签名字节。
  const a = signPlayerSingleRequest({ epId: EP, identity: IDENTITY, now });
  const b = signPlayerSingleRequest({ epId: EP, identity: IDENTITY, now });
  ok(a.headers["x-argus"].length > 100 && a.headers["x-ladon"].length > 20, "默认随机源生成合法长度签名");
  ok(a.headers["x-argus"] !== b.headers["x-argus"] || a.headers["x-ladon"] !== b.headers["x-ladon"], "默认随机源不产生恒定签名");
}

// 2. 响应解析：允许对象、JSON 字符串、Base64 JSON；拒绝空体、业务失败、不可播、错集与空列表。
{
  const good = { video_list: [{ main_url: "https://cdn.example/video.mp4", video_meta: { vheight: 1080, vwidth: 1080, definition: "1080p", codec_type: "bytevc1", bitrate: 1145912 } }] };
  eq(parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { video_model: good } }), EP), good, "对象形式 video_model 正常解析");

  const embedded = '{"vid":' + EP + ',"episode_id":' + EP + ',"video_id":' + EP + ',"video_list":' + JSON.stringify(good.video_list) + '}';
  for (const [label, encode] of [["JSON 字符串", (x) => x], ["Base64 JSON", (x) => Buffer.from(x, "utf8").toString("base64")]]) {
    const model = parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { video_model: encode(embedded) } }), EP);
    eq(model.vid, EP, label + "：vid 长整数保留为精确字符串");
    eq(model.episode_id, EP, label + "：episode_id 长整数保留为精确字符串");
    eq(model.video_id, EP, label + "：video_id 长整数保留为精确字符串");
    eq(model.video_list.length, 1, label + "：保留 video_list");
  }
  const rawIds = '{"code":0,"vid":' + EP + ',"data":{"episode_id":' + EP + ',"video_model":{"video_id":' + EP + ',"video_list":' + JSON.stringify(good.video_list) + '}}}';
  const direct = parsePlayerSingleResponse(rawIds, EP);
  eq(direct.video_id, EP, "原始响应中的长整数在 JSON.parse 前受保护，不被舍入");
  ok(parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { video_model: { video_id: "media_identifier", video_list: good.video_list } } }), EP).video_list.length === 1, "非数字 video_id 是媒体标识，不作分集编号校验");

  throws(() => parsePlayerSingleResponse("", EP), /video_tab\(player\) 空响应/, "空正文拒绝");
  throws(() => parsePlayerSingleResponse("   ", EP), /video_tab\(player\) 空响应/, "纯空白拒绝");
  throws(() => parsePlayerSingleResponse("<html>gateway error</html>", EP), /不是 JSON/, "非 JSON 拒绝");
  throws(() => parsePlayerSingleResponse("[]", EP), /不是对象/, "数组根节点拒绝");
  throws(() => parsePlayerSingleResponse("{}", EP), /缺少 video_model/, "缺 video_model 拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ data: { video_model: [] } }), EP), /单集播放信息无效/, "数组型 video_model 拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ data: { video_model: "not-json-or-base64" } }), EP), /无法解析/, "损坏的字符串模型拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 1, data: { video_model: good } }), EP), /业务错误码 1/, "根业务错误码拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { Code: 42, video_model: good } }), EP), /业务错误码 42/, "data.Code 业务错误码拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { video_model: { ...good, code: 7 } } }), EP), /业务错误码 7/, "模型业务错误码拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, can_play: false, data: { video_model: good } }), EP), /暂未提供本集播放信息/, "根 can_play=false 拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { has_permission: "0", video_model: good } }), EP), /暂未提供本集播放信息/, "data has_permission=0 拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { video_model: { ...good, can_play: "false" } } }), EP), /暂未提供本集播放信息/, "模型 can_play=false 拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, vid: "123", data: { video_model: good } }), EP), /分集编号与请求不符/, "根 vid 错集拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { episode_id: "123", video_model: good } }), EP), /分集编号与请求不符/, "data episode_id 错集拒绝");
  throws(() => parsePlayerSingleResponse(JSON.stringify({ code: 0, data: { video_model: { ...good, video_id: "7720585159661063194" } } }), EP), /分集编号与请求不符/, "模型数字 video_id 错集拒绝");
  const emptyList = JSON.stringify({ code: 0, data: { video_model: { video_list: [] } } });
  throws(() => parsePlayerSingleResponse(emptyList, EP), /没有 video_list/, "空 video_list 拒绝");
}

// 3. 行为：默认 V5 先试；无模型才用 player 单集 GET 一次，成功仍计 currentAppTab 且不落全局冷却。
const ENV = ["HONGGUO_CURRENT_APP", "HONGGUO_DEVICE_ID", "HONGGUO_INSTALL_ID", "HONGGUO_PRELOAD", "HONGGUO_OFFICIAL_UNSIGNED"];
const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
const originalAdapter = axios.defaults.adapter;
function modelOf(height) {
  return { video_list: [{ main_url: "https://cdn.example/" + height + ".mp4", video_meta: { vwidth: Math.round(height * 0.5625), vheight: height, definition: height + "p", codec_type: "bytevc1", bitrate: 1145912 } }] };
}
function useAdapter(handler) {
  axios.defaults.adapter = async (config) => {
    const result = await handler(config);
    return { data: result && result.data !== undefined ? result.data : "", status: result && result.status ? result.status : 200, statusText: "", headers: {}, config, request: {} };
  };
}
function headerOf(config, name) {
  const value = config.headers && (typeof config.headers.get === "function" ? config.headers.get(name) : config.headers[name]);
  return value == null ? value : String(value);
}
function makeOfficial() {
  let registers = 0;
  const official = createOfficial({
    register: async () => { registers += 1; return { ...IDENTITY, source: "register" }; },
    deriveContentKey: async () => Buffer.alloc(16),
    devices: { get: async () => ({ ...IDENTITY }), stats: () => ({ registers: 0 }) },
    sdk: null,
  });
  return { official, registers: () => registers };
}
async function rejected(promise) {
  try { await promise; return null; } catch (error) { return error; }
}
const pathOf = (url) => new URL(String(url)).pathname;

try {
  delete process.env.HONGGUO_DEVICE_ID;
  delete process.env.HONGGUO_INSTALL_ID;
  delete process.env.HONGGUO_OFFICIAL_UNSIGNED;
  process.env.HONGGUO_CURRENT_APP = "1";
  process.env.HONGGUO_PRELOAD = "1";

  {
    const calls = [];
    useAdapter((config) => {
      const path = pathOf(config.url);
      calls.push({ path, host: new URL(String(config.url)).host, method: String(config.method || "").toLowerCase(), config });
      if (path.includes("/reading/bookapi/video_tab/multi_video_model/v1/")) return { status: 200, data: "" };
      if (path.includes("/reading/bookapi/video_tab/video_model/v1/")) return { status: 200, data: JSON.stringify({ code: 0, data: { video_model: modelOf(1080) } }) };
      return { status: 500 };
    });
    const { official, registers } = makeOfficial();
    const info = await official.info(EP);
    eq(info.tiers[0].key, "1080p", "V5 空正文后由 player 单集返回 1080P");
    eq(info.tiers[0].codec, "hevc", "player 档位编码识别保持正确");
    eq(calls.length, 2, "兜底成功总共只打两次：V5 一次 + player 一次");
    eq(calls[0].path, "/reading/bookapi/video_tab/multi_video_model/v1/", "先请求 V5 主链");
    eq(calls[1].path, "/reading/bookapi/video_tab/video_model/v1/", "仅 V5 无模型后请求 player 单集");
    eq(calls[1].host, "api5-normal-sinfonlinea.fqnovel.com", "player 使用上游单集主机 sinfonlinea");
    eq(calls[1].method, "get", "player 实际发出 GET");
    const query = new URL(String(calls[1].config.url)).searchParams;
    eq(query.get("video_id"), EP, "player 请求的 video_id 为当前分集");
    eq(query.get("version_code"), "74332", "player query 使用 74332 播放器版本");
    eq(query.get("need_all_video_definition"), "true", "player 布尔参数保持 true 字面量");
    eq(query.get("need_mp4_align"), "false", "player need_mp4_align 保持 false 字面量");
    eq(query.get("use_os_player"), "false", "player use_os_player 保持 false 字面量");
    eq(query.get("source"), "0", "player source 为 0");
    ok(headerOf(calls[1].config, "x-argus").length > 100, "player 携带 x-argus");
    ok(headerOf(calls[1].config, "x-ladon").length > 20, "player 携带 x-ladon");
    eq(headerOf(calls[1].config, "x-ss-stub"), "", "player 空体不携带非空摘要");
    ok(headerOf(calls[1].config, "User-Agent").startsWith("com.phoenix.read/74332 "), "player UA 为 74332");
    eq(official.stats.currentAppTabOk, 1, "兜底成功整体计入 currentAppTabOk（外层 winner 不变）");
    eq(official.stats.currentAppTabFailed, 0, "兜底成功不计 currentAppTabFailed");
    eq(official.stats.playerSingleOk, 1, "playerSingleOk 单独计数");
    eq(official.stats.playerSingleFailed, 0, "playerSingleFailed 保持 0");
    eq(official.stats.lastPlayerSingleError, "", "成功不写最后兜底错误");
    eq(official.stats.currentAppOk, 0, "未回落到单集 POST");
    eq(official.stats.requests, 2, "两次网络请求均计入 requests");
    eq(official.stats.signed, 2, "两次网络请求均计入 signed");
    eq(official.stats.lastFetch.winner, "currentAppTab", "监控 winner 仍为 currentAppTab");
    eq(official.stats.cooldown.active, false, "兜底成功不落全局冷却");
    eq(registers(), 1, "V5 与 player 共用一次注册身份");

    const again = await official.info(EP);
    eq(again.tiers[0].height, 1080, "第二次取址命中缓存得到同一高清档");
    eq(calls.length, 2, "缓存命中不重复打 V5/player");
    official.invalidate(EP);
    eq((await official.info(EP)).tiers[0].height, 1080, "失效后重新取址仍成功");
    eq(calls.length, 4, "失效后两条通道再各打一次");
    eq(official.stats.playerSingleOk, 2, "每次重新取址的兜底成功分别计数");
  }

  {
    const calls = [];
    useAdapter((config) => {
      const path = pathOf(config.url);
      calls.push(path);
      if (path.includes("/reading/bookapi/video_tab/multi_video_model/v1/")) {
        return { status: 200, data: JSON.stringify({ code: 0, data: { video_model_data: { [EP]: { video_model: modelOf(1080) } } } }) };
      }
      if (path.includes("/reading/bookapi/video_tab/video_model/v1/")) return { status: 200, data: JSON.stringify({ code: 0, data: { video_model: modelOf(720) } }) };
      return { status: 500 };
    });
    const { official } = makeOfficial();
    eq((await official.info(EP)).tiers[0].height, 1080, "V5 成功时返回 V5 模型");
    eq(calls.length, 1, "V5 成功时 player 一次都不打");
    eq(official.stats.playerSingleOk, 0, "V5 成功 playerSingleOk 保持 0");
    eq(official.stats.playerSingleFailed, 0, "V5 成功 playerSingleFailed 保持 0");
  }

  {
    process.env.HONGGUO_PRELOAD = "0";
    const calls = [];
    let primaryMultiCalls = 0;
    useAdapter((config) => {
      const path = pathOf(config.url);
      calls.push(path);
      if (path.includes("/reading/bookapi/video_tab/multi_video_model/v1/")) {
        primaryMultiCalls += 1;
        // 只有主链首个 V5 GET 回空正文；后续旧签名链（同路径 GET/POST）一律 500，
        // 以免把旧链空正文触发的冷却误归因到 player 兜底。
        return { status: primaryMultiCalls === 1 ? 200 : 500, data: "" };
      }
      if (path.includes("/reading/bookapi/video_tab/video_model/v1/")) return { status: 200, data: JSON.stringify({ code: 0, data: {} }) };
      return { status: 500 };
    });
    const { official } = makeOfficial();
    const error = await rejected(official.info(EP));
    ok(error instanceof Error, "V5 与 player 都失败时取址应拒绝，不返回空档位");
    eq(official.stats.playerSingleFailed, 1, "player 缺模型计入 playerSingleFailed");
    eq(official.stats.playerSingleOk, 0, "兜底失败不计成功");
    eq(official.stats.currentAppTabFailed, 1, "整个阶段失败计入 currentAppTabFailed");
    eq(official.stats.currentAppTabOk, 0, "兜底失败不伪装成阶段成功");
    ok(/video_tab\(player\) 缺少 video_model/.test(official.stats.lastPlayerSingleError), "独立记录兜底失败原因，不清空最后错误");
    eq(calls.filter((path) => path.includes("/reading/bookapi/video_tab/video_model/v1/")).length, 1, "兜底失败也只请求 player 一次，不循环重试");
    eq(official.stats.cooldown.active, false, "player 缺模型不等同于出口限流，不写全局冷却");
  }
} finally {
  axios.defaults.adapter = originalAdapter;
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

console.log("PASS p14-official-hd-fallback: " + assertions + " assertions");
