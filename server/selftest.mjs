#!/usr/bin/env node
// 离线自测（B1）：node server/selftest.mjs
//
// 目的：给「改一行就可能让所有播放失效」的纯逻辑上锁——
// 内容密钥派生、分块解密、播放签名、播放地址拆分/分类、MP4 首块校验、
// 熔断状态机、错误码映射。全部离线，不联网、不读 data/、不依赖容器。
//
// 约定：黄金向量是「钉住当前已验证行为」，不是重新推导算法。
// 若上游 vendor 换了算法，这里失败是预期结果——先人工确认新算法正确，再更新向量。

import crypto from "node:crypto";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import zlib from "node:zlib";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { provider, vendor, assertCencSupported, buildEpisodes, toEpisodeList } from "./provider.mjs";
import { isEpisodeId, isTokenEpisodeId, EPISODE_ID_SOURCE } from "./util.mjs";
import { isTransientUpstreamError, tiersOfModel } from "./official.mjs";
import { splitPlayUrl, classifyUrl } from "./catalog.mjs";
import { probeMp4Head } from "./mp4.mjs";
import {
  acquire,
  breakerSeconds,
  breakerState,
  breakerSummary,
  createBreaker,
  releaseProbe,
  reportOk,
  reportReject,
} from "./breaker.mjs";
import { fail, headersOf, publicMessage, statusOf } from "./errors.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let passed = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    passed += 1;
    return;
  }
  failures.push(name + (detail ? " | " + detail : ""));
}

function eq(actual, expected, name) {
  ok(
    Object.is(actual, expected),
    name,
    "expected " + JSON.stringify(expected) + " got " + JSON.stringify(actual)
  );
}

function throwsWith(fn, pattern, name) {
  try {
    fn();
    ok(false, name, "没有抛错");
  } catch (error) {
    ok(pattern.test(String(error && error.message)), name, "message=" + (error && error.message));
  }
}

function section(title) {
  console.log("\n## " + title);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- vendor 本体

section("vendor 文件与导出白名单");

const VENDOR_BYTES = 90381;
const VENDOR_SHA12 = "9844605186d7";
const raw = fs.readFileSync(path.join(HERE, "vendor", "hongguo.cjs"));
eq(raw.length, VENDOR_BYTES, "vendor 文件字节数未变");
eq(crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12), VENDOR_SHA12, "vendor 文件 sha256 前缀未变");

const EXPECTED_EXPORTS = [
  "categoryPage",
  "categoryData",
  "itemToCard",
  "appSearchPage",
  "appSeriesSeasons",
  "appSeriesEpisodes",
  "APP_DEVICE",
  "websiteSearch",
  "routerData",
  "resolveStream",
  "prepareHeader",
  "remoteRange",
  "decryptPartial",
  "streamCache",
  "videoInfoCache",
  "pageCache",
  "appSearchCache",
  "rankPageRich",
  "rankPayload",
  "rule",
  "CATEGORIES",
  "CATEGORY_CONFIG",
  "FILTERS",
  "channelStats",
  "registerPlaybackDevice",
  "deriveContentKey",
  "cencInspect",
];
eq(Object.keys(vendor).length, EXPECTED_EXPORTS.length, "导出数量等于白名单长度");
eq(Object.keys(vendor).sort().join(","), EXPECTED_EXPORTS.slice().sort().join(","), "导出名与白名单一致");
eq(typeof vendor.deriveContentKey, "function", "deriveContentKey 是函数");
eq(typeof vendor.decryptPartial, "function", "decryptPartial 是函数");
eq(typeof vendor.remoteRange, "function", "remoteRange 是函数");
eq(typeof vendor.prepareHeader, "function", "prepareHeader 是函数");
eq(typeof vendor.registerPlaybackDevice, "function", "registerPlaybackDevice 是函数");
ok(Array.isArray(vendor.CATEGORIES) && vendor.CATEGORIES.length > 0, "CATEGORIES 是非空数组");

// ------------------------------------------------- 分集 id 兼容上游两种形态

section("分集 id 兼容上游两种形态");

// 2026-11 上游把分集 id 从纯数字换成了 v<版本>_<base64url> 的 vid token
// （实测 v1_OrVn8y1MeMEceiaS9W_vEwgRLqA）。两种都要放行，
// 否则所有剧目的详情都抛「分集数据异常」，播放通道整体不可用。
eq(buildEpisodes(["7710503618658454553"]).length, 1, "纯数字分集 id（历史形态）仍被接受");
eq(
  buildEpisodes(["v1_OrVn8y1MeMEceiaS9W_vEwgRLqA"]).length,
  1,
  "v1_ token 分集 id（当前上游形态）被接受"
);
eq(
  buildEpisodes(["v1_OrVn8y1MeMEceiaS9W_vEwgRLqA", "v2_pJI0GeMn7pTPZTxhN0yZHzstMLU"]).length,
  2,
  "多集 token 全部保留"
);
eq(buildEpisodes(["v1_a_b"])[0].id, "v1_a_b", "token 内的下划线不被截断");
throwsWith(() => buildEpisodes(["v1_a", "v1_a"]), /分集数据异常/, "重复 id 被拒绝");
throwsWith(() => buildEpisodes([""]), /分集数据异常/, "空 id 被拒绝");
throwsWith(() => buildEpisodes(["../etc/passwd"]), /分集数据异常/, "路径穿越形态的 id 被拒绝");
throwsWith(() => buildEpisodes(["a|b"]), /分集数据异常/, "含 | 的 id 被拒绝（播放缓存键会撞）");
throwsWith(() => buildEpisodes(["v1_a", "v1_a"]), /分集数据异常/, "重复 id 抛的是分集数据异常");

// 分集 id 校验器（util.mjs）：catalog/stream/hls-tc/http 共用同一份口径
ok(isEpisodeId("7710503618658454553"), "校验器放行纯数字分集 id");
ok(isEpisodeId("v1_OrVn8y1MeMEceiaS9W_vEwgRLqA"), "校验器放行 v1_ token 分集 id");
ok(!isEpisodeId(""), "校验器拒绝空 id");
ok(!isEpisodeId("../etc/passwd"), "校验器拒绝路径穿越形态");
ok(!isEpisodeId("a|b"), "校验器拒绝含 | 的 id");
ok(!isEpisodeId("v1_a b"), "校验器拒绝含空格的 id");
ok(!isEpisodeId(null) && !isEpisodeId(undefined), "校验器拒绝 null/undefined");
eq(
  new RegExp("^/api/stream/(" + EPISODE_ID_SOURCE + ")$").test("/api/stream/v1_OrVn8y1MeMEceiaS9W_vEwgRLqA"),
  true,
  "播放路由能匹配 token 形态的分集 id"
);

// 官网 token 形态判定：官网 web 通道（fallback-play-info）只认这种 id，
// 官方 App 通道给的数字 vid 打过去必然 public_fallback_unavailable。
ok(isTokenEpisodeId("v1_OrVn8y1MeMEceiaS9W_vEwgRLqA"), "token 形态判定放行 v1_ id");
ok(!isTokenEpisodeId("7709153182684826686"), "token 形态判定拒绝纯数字 vid");
ok(!isTokenEpisodeId(""), "token 形态判定拒绝空值");

// 上游瞬态失败判定：风控/会话限流这类失败要重试，且失败缓存要短；
// 确定性失败（集不存在、参数错误）重试无意义，仍按长缓存处理。
ok(
  isTransientUpstreamError(new Error("SDK 取址失败: SdkSessionError: sdk-response-empty")),
  "SDK 会话空正文判为瞬态"
);
ok(
  isTransientUpstreamError(new Error("SDK 取址失败: ValueError: sdk-exchange-refused:-11")),
  "SDK 会话被拒（-11）判为瞬态"
);
ok(
  isTransientUpstreamError(new Error("video_tab(v5) 空响应（上游限流）")),
  "旧链空响应判为瞬态"
);
ok(!isTransientUpstreamError(new Error("model 返回错误码 101000")), "确定性错误码不判为瞬态");
ok(!isTransientUpstreamError(new Error("剧集不存在或已下架")), "下架结论不判为瞬态");
eq(
  new RegExp("^/api/stream/(" + EPISODE_ID_SOURCE + ")$").test("/api/stream/v1_a/b"),
  false,
  "播放路由不会匹配多段路径"
);

// ------------------------------------------------------------ 官方季表（多季）

section("官方季表（seriesSeasons）");

ok(typeof vendor.appSeriesSeasons === "function", "本地补丁已暴露 appSeriesSeasons");
let seriesPatchErr = null;
try {
  await vendor.appSeriesSeasons("abc");
} catch (error) {
  seriesPatchErr = error;
}
ok(
  !!seriesPatchErr && /INVALID_SERIES_ID/.test(String(seriesPatchErr.message)),
  "补丁拒绝非法剧 id（不联网）",
  seriesPatchErr && String(seriesPatchErr.message)
);
let seriesProviderErr = null;
try {
  await provider.seriesSeasons("abc");
} catch (error) {
  seriesProviderErr = error;
}
ok(
  !!seriesProviderErr && seriesProviderErr.code === "BAD_INPUT",
  "provider.seriesSeasons 非法 id 归一成 BAD_INPUT",
  seriesProviderErr && seriesProviderErr.code
);

// ------------------------------------------------- 官方 App 全量分集（video_tab）

section("官方 App 全量分集（appSeriesEpisodes）");

// 官网 SSR 只给 accessible_episode_cnt 集（实测 3 集）且分集 id 是 v1_ token，
// 官方播放接口只认数字 vid；全量 150 集只能走 App 的
// GET /reading/bookapi/video_tab/multi_video_detail/v?video_series_id=..&vs_id_type=1。
ok(typeof vendor.appSeriesEpisodes === "function", "本地补丁已暴露 appSeriesEpisodes");
let episodePatchErr = null;
try {
  await vendor.appSeriesEpisodes("abc");
} catch (error) {
  episodePatchErr = error;
}
ok(
  !!episodePatchErr && /INVALID_SERIES_ID/.test(String(episodePatchErr.message)),
  "补丁拒绝非法剧 id（不联网）",
  episodePatchErr && String(episodePatchErr.message)
);
let episodeProviderErr = null;
try {
  await provider.seriesEpisodes("abc");
} catch (error) {
  episodeProviderErr = error;
}
ok(
  !!episodeProviderErr && episodeProviderErr.code === "BAD_INPUT",
  "provider.seriesEpisodes 非法 id 归一成 BAD_INPUT",
  episodeProviderErr && episodeProviderErr.code
);

// 分集归一（toEpisodeList）：App 通道返回的行 → 内部分集结构。
const appRows = [
  { vid: "7709153182684826686", index: 1, duration: 61 },
  { vid: "7709153182718364734", index: 2, duration: 67 },
];
const appEpisodes = toEpisodeList(appRows);
eq(appEpisodes.length, 2, "App 分集行全部保留");
eq(appEpisodes[0].id, "7709153182684826686", "App 分集 id 是官方数字 vid");
eq(appEpisodes[0].title, "第 1 集", "App 分集按 vid_index 命名");
eq(appEpisodes[1].title, "第 2 集", "App 第二集命名正确");
eq(appEpisodes[0].duration, 61, "App 分集时长透传");
throwsWith(() => toEpisodeList([]), /分集数据异常/, "空分集列表被拒绝");
throwsWith(
  () => toEpisodeList([{ vid: "7709153182684826686" }, { vid: "7709153182684826686" }]),
  /分集数据异常/,
  "重复 vid 被拒绝"
);
throwsWith(() => toEpisodeList([{ vid: "" }]), /分集数据异常/, "空 vid 被拒绝");
throwsWith(() => toEpisodeList([{ vid: "../etc/passwd" }]), /分集数据异常/, "路径穿越形态 vid 被拒绝");
throwsWith(() => toEpisodeList([{ vid: "a|b" }]), /分集数据异常/, "含 | 的 vid 被拒绝");
ok(
  toEpisodeList([{ vid: "7709153182684826686", index: 7 }])[0].title === "第 7 集",
  "分集名沿用上游 vid_index"
);

// ------------------------------------ CDN 节点降级（主 URL 403 → 备用 URL）

section("CDN 节点降级（tiersOfModel 保留备用 URL）");

// 上游给同一集分配的 CDN 节点是随机的，实测约 1/6 的节点签名失效（恒 403）。
// 因此每档必须同时保留 main_url 与 backup_url：主节点 403 时换备用节点重试，
// 比重新解析模型快一个数量级（重新解析要 1.5–3.6s 子进程且上游有限流）。
const cdnModel = {
  video_list: [
    {
      main_url: "https://v5-bd-daily-reading-video.qznovelvod.com/main/1080.mp4",
      backup_url: "https://v95-aw-reading-video-a.qznovelvod.com/backup/1080.mp4",
      video_meta: { definition: "1080p", vheight: 1080, vwidth: 1920, codec_type: "bytevc1", bitrate: 663988 },
    },
    {
      main_url: "https://v5-ex-reading-video-a.qznovelvod.com/main/720.mp4",
      backup_url: "https://v95-hzyy-thr-daily-reading-videocdn.qznovelvod.com/backup/720.mp4",
      video_meta: { definition: "720p", vheight: 720, vwidth: 1280, codec_type: "bytevc1", bitrate: 377725 },
    },
  ],
};
const cdnTiers = tiersOfModel(cdnModel, () => Buffer.alloc(16));
eq(cdnTiers.length, 2, "两档都被解析");
eq(cdnTiers[0].key, "1080p", "档位按高度降序");
eq(cdnTiers[0].url, "https://v5-bd-daily-reading-video.qznovelvod.com/main/1080.mp4", "主 URL 优先用于取流");
eq(
  cdnTiers[0].backupUrl,
  "https://v95-aw-reading-video-a.qznovelvod.com/backup/1080.mp4",
  "备用 URL 被保留（主节点 403 时降级用）"
);
eq(cdnTiers[0].codec, "hevc", "bytevc1 识别为 hevc");
eq(cdnTiers[1].backupUrl, "https://v95-hzyy-thr-daily-reading-videocdn.qznovelvod.com/backup/720.mp4", "720P 备用 URL 同样保留");

// 只有 main_url 时，备用位必须为空字符串（不能是 undefined）：
// provider 侧用 `backupUrl && backupUrl !== url` 判断能否降级，undefined 会让判断失真。
const cdnMainOnly = tiersOfModel(
  {
    video_list: [
      {
        main_url: "https://v5-ex-reading-video-a.qznovelvod.com/main/360.mp4",
        video_meta: { definition: "360p", vheight: 360, vwidth: 640, codec_type: "bytevc1" },
      },
    ],
  },
  () => Buffer.alloc(16)
);
eq(cdnMainOnly[0].backupUrl, "", "无备用地址时 backupUrl 是空字符串");
eq(cdnMainOnly[0].url, "https://v5-ex-reading-video-a.qznovelvod.com/main/360.mp4", "无备用地址时主 URL 照常使用");

// 只有 backup_url 时（上游偶尔不给 main），也能取到流且不再声称有备用。
const cdnBackupOnly = tiersOfModel(
  {
    video_list: [
      {
        backup_url: "https://v95-aw-reading-video-a.qznovelvod.com/backup/540.mp4",
        video_meta: { definition: "540p", vheight: 540, vwidth: 960, codec_type: "bytevc1" },
      },
    ],
  },
  () => Buffer.alloc(16)
);
eq(cdnBackupOnly[0].url, "https://v95-aw-reading-video-a.qznovelvod.com/backup/540.mp4", "只有备用地址时用备用地址取流");
eq(cdnBackupOnly[0].backupUrl, "", "只有备用地址时不再重复声明备用");

// -------------------------------------------- CENC 能力守卫（快速失败，防花屏）

section("CENC 能力守卫（cencInspect / CENC_UNSUPPORTED）");

// 构造一个最小的加密 MP4 头（ftyp+moov/trak/mdia/minf/stbl），用于离线校验 cencInspect。
function cencBox(type, ...payloads) {
  const body = Buffer.concat(payloads.map((p) => Buffer.from(p)));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, "ascii");
  return Buffer.concat([head, body]);
}
function cencFullBox(type, flags, ...payloads) {
  const f = Buffer.alloc(4);
  f.writeUInt32BE(flags >>> 0, 0);
  return cencBox(type, f, ...payloads);
}
function cencU32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function buildCbcsHeader() {
  const ftyp = cencBox("ftyp", Buffer.from("isom", "ascii"), cencU32(0));
  const schm = cencFullBox("schm", 0, Buffer.from("cbcs", "ascii"), cencU32(0x00010000));
  const tenc = cencFullBox("tenc", 0, Buffer.concat([Buffer.from([0, 0, 1, 16]), Buffer.alloc(16)]));
  const sinf = cencBox("sinf", schm, cencBox("schi", tenc));
  const entry = cencBox("encv", Buffer.alloc(78), sinf);
  const stsd = cencFullBox("stsd", 0, cencU32(1), entry);
  const saiz = cencFullBox("saiz", 0, Buffer.from([8]), cencU32(1));
  const saio = cencFullBox("saio", 0, cencU32(1), cencU32(0));
  const stbl = cencBox("stbl", stsd, saiz, saio);
  const minf = cencBox("minf", stbl);
  const mdia = cencBox("mdia", minf);
  const trak = cencBox("trak", mdia);
  return Buffer.concat([ftyp, cencBox("moov", trak)]);
}

ok(typeof vendor.cencInspect === "function", "本地补丁已暴露 cencInspect");

let cencGarbageErr = null;
try { vendor.cencInspect(Buffer.from("this-is-not-an-mp4-header")); } catch (error) { cencGarbageErr = error; }
ok(
  !!cencGarbageErr && /CENC_INSPECT_INVALID/.test(String(cencGarbageErr.message)),
  "cencInspect 拒绝非法输入（非 MP4）",
  cencGarbageErr && String(cencGarbageErr.message)
);

let cencBadErr = null;
try { assertCencSupported(buildCbcsHeader()); } catch (error) { cencBadErr = error; }
ok(
  !!cencBadErr &&
    cencBadErr.code === "CENC_UNSUPPORTED" &&
    statusOf(cencBadErr.code) === 502 &&
    publicMessage(cencBadErr) === "该剧加密格式暂不支持，请切换其他源",
  "provider.assertCencSupported 把 cbcs 头归一成 CENC_UNSUPPORTED/502 且文案透出",
  cencBadErr && cencBadErr.code
);

// ------------------------------------------------------------ 内容密钥派生

section("deriveContentKey（内容密钥派生）");

const SPADE = "oLMT9VuyEvtZshL5X7UR+0G2DvlfqSbQXakm0luuJdClrOLrqqzi5Kuj4+uqo+Pqqa3h5ait4eSrrOLlqKzi5g==";
const KEY_HEX = "00112233445566778899aabbccddeeff";

const derived = vendor.deriveContentKey(SPADE);
eq(Buffer.isBuffer(derived), true, "派生结果是 Buffer");
eq(derived.length, 16, "派生密钥长度 16 字节（AES-128）");
eq(derived.toString("hex"), KEY_HEX, "黄金向量：派生密钥与固定值一致");

const urlsafe = SPADE.replace(/\+/g, "-").replace(/\//g, "_");
eq(vendor.deriveContentKey(urlsafe).toString("hex"), KEY_HEX, "URL-safe base64 变体得到同一密钥");

throwsWith(
  () => vendor.deriveContentKey(Buffer.alloc(2, 0).toString("base64")),
  /spade_a too short/,
  "过短输入被拒绝"
);
throwsWith(
  () => vendor.deriveContentKey(Buffer.alloc(10, 0).toString("base64")),
  /spade_a key length invalid/,
  "有效长度不足 33 的输入被拒绝"
);

// -------------------------------------------------------------- 分块解密

section("decryptPartial（分块解密）");

const KEY = Buffer.from(KEY_HEX, "hex");
const HEADER = Buffer.alloc(32, 0x11);
const PLAIN = Buffer.from("0123456789abcdef", "hex");
const IV = Buffer.alloc(16, 0);
const CIPHER = (() => {
  const cipher = crypto.createCipheriv("aes-128-ctr", KEY, IV);
  return Buffer.concat([cipher.update(PLAIN), cipher.final()]);
})();
const PREPARED = { header: HEADER, samples: [{ start: 32, end: 48, iv: IV }] };
const BODY = Buffer.concat([Buffer.alloc(32, 0xee), CIPHER]);

const whole = vendor.decryptPartial(BODY, 0, KEY, PREPARED);
ok(whole.subarray(0, 32).equals(HEADER), "首块头部被还原（moov 等明文头覆盖密文段）");
ok(whole.subarray(32, 48).equals(PLAIN), "样本区间解密为明文");

const wrongKey = vendor.decryptPartial(BODY, 0, Buffer.alloc(16, 0x5a), PREPARED);
ok(!wrongKey.subarray(32, 48).equals(PLAIN), "错误密钥解不出明文（必须拒绝）");

const tail = vendor.decryptPartial(BODY.subarray(36), 36, KEY, PREPARED);
eq(tail.length, 4, "偏移窗口只返回请求长度");
ok(tail.equals(PLAIN.subarray(4)), "偏移窗口从正确位置续解");

const noKey = vendor.decryptPartial(BODY, 0, null, PREPARED);
ok(noKey.subarray(0, 32).equals(HEADER), "无密钥时仍还原明文头");
ok(noKey.subarray(32, 48).equals(CIPHER), "无密钥时密文段原样返回");

// -------------------------------------------------------------- 播放签名

section("Argus 播放签名与 queryParam");

const { Argus, queryParam } = require("./sign/argus.cjs");

const SIGN_QUERY = "aid=1967&device_id=7000000000000000000&iid=8000000000000000000&version_name=7.3.9";
const SIGN_GOLDEN =
  "8oEOJVdob+G/gGROki4+AIxcKSzoGhoNl5ZSQYs+qF4aneabnF0kJmoCu714X+AKR/nZ/aX7xIi4PwdYMVUYklS+s8ZNELplQ1MXAmeT035yE5wIPbLQgdaNM0kgvTkIwa3hDYzFboMDci61PNNg1pQ+Yg9/w5liX5zHAGcx0pHHJ4TYu5v9C9zdYSE9Lnz7u9Qsr/3D12sThb43T3HU4UdPixMxGvy++TfgaPigjd5yBl5j1J0/0guDwEPYyfDJlkkMFrQvEZ9uhloF/NUC5xUUYqtGnqFx8lXpBUix323M8Q==";

const signOnce = Argus.sign(SIGN_QUERY, "deadbeef", 1762600000, 1967, 1611921764, "7000000000000000000", "8000000000000000000", 123456789);
const signTwice = Argus.sign(SIGN_QUERY, "deadbeef", 1762600000, 1967, 1611921764, "7000000000000000000", "8000000000000000000", 123456789);
eq(signOnce, SIGN_GOLDEN, "黄金向量：固定入参的签名与固定值一致");
eq(signTwice, signOnce, "同入参两次签名一致（无隐藏随机源）");
eq(signOnce.length, 304, "签名长度 304");
eq(signOnce.slice(0, 3), "8oE", "签名前缀为 0xf2 0x81 的 base64 头");

eq(queryParam(SIGN_QUERY, "aid"), "1967", "queryParam 取出已有参数");
eq(queryParam(SIGN_QUERY, "device_id"), "7000000000000000000", "queryParam 取出长数字参数");
eq(queryParam(SIGN_QUERY, "missing"), null, "queryParam 缺失参数返回 null");

// ------------------------------------------- 官方取址签名（金标向量对拍）
// 这些向量由参考实现（jackotom/hongguo-drama 的 playback-signature.js signPlayer +
// app-source.js 的 pythonUrlEncode）生成，钉住 query 编码、x-argus / x-ladon / x-ss-stub 的字节级一致。
// 上游对签名极其敏感：query 少一个空参数、stub 大小写不同都会被判伪造并回 200 空正文。

section("官方取址签名（signPlaybackRequest 金标向量）");

const { signPlaybackRequest } = await import("./official.mjs");
const VECTORS = JSON.parse(fs.readFileSync(path.join(HERE, "sign", "vectors.json"), "utf8"));

for (const vector of VECTORS.cases) {
  const tag = vector.legacy ? "POST" : "GET";
  const built = signPlaybackRequest({
    epId: vector.epId,
    identity: vector.identity,
    ts: Math.floor(vector.ticket / 1000),
    ticket: vector.ticket,
    randField: vector.randField,
    ladonRandom: Buffer.from(vector.ladonRandom, "hex"),
    legacy: vector.legacy,
  });
  const query = built.url.split("?")[1] || "";
  eq(query, vector.query, tag + " 向量 query 与参考实现逐字节一致（" + vector.epId + "）");
  eq(built.headers["x-ss-req-ticket"], vector.sig["x-ss-req-ticket"], tag + " x-ss-req-ticket 一致");
  eq(built.headers["x-khronos"], vector.sig["x-khronos"], tag + " x-khronos 一致");
  eq(built.headers["x-ladon"], vector.sig["x-ladon"], tag + " x-ladon 一致");
  if (vector.legacy) {
    // POST 的 gzip 字节由 zlib 版本决定（CI 与本地不同），因此不钉 gzip 的 md5，
    // 只断言：x-ss-stub 与实际请求体自洽、解压后的 JSON 与参考实现语义完全一致。
    const bodyHash = crypto.createHash("md5").update(built.body).digest("hex");
    eq(built.headers["x-ss-stub"], bodyHash, tag + " x-ss-stub 等于实际请求体 gzip 字节的 md5（自洽且小写）");
    eq(built.headers["x-ss-stub"], built.headers["x-ss-stub"].toLowerCase(), tag + " x-ss-stub 为小写");
    const plain = JSON.parse(zlib.gunzipSync(built.body).toString("utf8"));
    eq(JSON.stringify(plain), JSON.stringify(vector.payload), tag + " 请求体解压后与参考实现的 payload 语义一致");
    eq(built.headers["Content-Encoding"], "gzip", tag + " 声明 Content-Encoding: gzip");
    eq(built.method, "post", tag + " 走 POST");
  } else {
    eq(built.body, null, tag + " 不带请求体");
    eq(built.headers["x-tt-request-tag"], "t=0;n=0", tag + " 空体带 x-tt-request-tag");
    eq(built.method, "get", tag + " 走 GET");
  }
  // installId 必须是空串，否则 x-argus 被上游判伪造。
  eq(built.headers["x-argus"].length > 100, true, tag + " x-argus 非空");
}

// ------------------------------------------------ V5 播放签名（2026-11 上游切换）
// 上游 2026-11-16 起只认 SM3/HashF13 的 V5 签名（x-helios/x-medusa/x-ss-stub），
// 旧的 x-argus/x-ladon 会被判伪造并回 200 空正文。这里钉住 V5 的确定性输出。

section("V5 播放签名（signPlaybackV5）");

const { signPlaybackV5 } = require("./sign/v5.cjs");
const V5_BASE = "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/player/v1";
const V5_VALUES = {
  aid: "8662", app_name: "novelread", version_code: "74332", version_name: "7.4.3.32",
  channel: "vivo_8662_64", device_platform: "android", device_type: "PGT-AN10",
  os_version: "12", update_version_code: "74332",
  iid: "8000000000000000", cdid: "123e4567-e89b-42d3-a456-426614174000", device_id: "7000000000000000",
};
const v5Payload = JSON.stringify({
  biz_param: { detail_page_version: 0, device_level: 3 },
  mixed_video_id_map: { 1004: ["7706514645208534041"] },
  dr_scene: "player",
});
const v5Body = zlib.gzipSync(Buffer.from(v5Payload));
const v5Now = 1762600000000;
const v5Once = signPlaybackV5({ base: V5_BASE, values: V5_VALUES, body: v5Body, now: v5Now });
const v5Twice = signPlaybackV5({ base: V5_BASE, values: V5_VALUES, body: v5Body, now: v5Now });
// gzip 输出字节随 zlib 版本变化（CI 与本地不同），因此不钉 body 相关定值：
// 只断言 URL 形状/参数顺序、ticket 范围、x-ss-stub 与实际 body 自洽。
eq(v5Once.url.startsWith(V5_BASE + "?"), true, "V5 URL 以 base + ? 开头");
eq(v5Once.url.slice(V5_BASE.length + 1).split("&").map((p) => p.split("=")[0]).join(","),
  "aid,app_name,version_code,version_name,channel,device_platform,device_type,os_version" +
  ",update_version_code,iid,cdid,device_id,_rticket", "V5 query 参数顺序与参考实现一致");
const v5Ticket = Number(v5Once.headers["x-ss-req-ticket"]);
eq(Number.isSafeInteger(v5Ticket) && v5Ticket >= v5Now && v5Ticket < v5Now + 1024, true, "V5 x-ss-req-ticket 落在 [now, now+1024) 的分支窗口内");
eq(v5Once.url.endsWith("&_rticket=" + v5Ticket), true, "V5 URL 的 _rticket 与响应头 ticket 一致");
eq(v5Once.headers["x-khronos"], "1762600000", "V5 x-khronos = 秒级时间戳");
eq(v5Once.headers["x-ss-stub"], crypto.createHash("md5").update(v5Body).digest("hex").toUpperCase(), "V5 x-ss-stub = 请求体 gzip 字节 md5 的大写 hex（自洽）");
eq(v5Once.headers["x-helios"].length > 20, true, "V5 x-helios 非空且长度合理");
eq(v5Once.headers["x-medusa"].length > 100, true, "V5 x-medusa 非空且长度合理");
eq(v5Twice.url, v5Once.url, "V5 同入参 URL 确定一致（分支 ticket 由 body/query 决定）");
let v5Rejected = false;
try {
  signPlaybackV5({ base: V5_BASE, values: { ...V5_VALUES, cdid: "" }, body: v5Body, now: v5Now });
} catch {
  v5Rejected = true;
}
eq(v5Rejected, true, "V5 缺少 cdid 时拒绝签名");

// ------------------------------------------------------- 播放地址拆分/分类

section("splitPlayUrl（线路 / 分集拆分）");

const twoLines = splitPlayUrl("第1集$e1#第2集$e2$$$第1集$x1", "hg$$$alt");
eq(twoLines.length, 2, "两条线路都被保留");
eq(twoLines[0].flag, "hg", "线路 1 flag 取 vod_play_from 第 1 段");
eq(twoLines[0].name, "hg", "线路 1 名称取 vod_play_from 第 1 段");
eq(twoLines[0].episodes.length, 2, "线路 1 有两集");
eq(twoLines[0].episodes[1].id, "e2", "分集 ID 取 $ 之后");
eq(twoLines[0].episodes[1].name, "第2集", "分集名取 $ 之前");
eq(twoLines[1].flag, "alt", "线路 2 flag 取第 2 段");
eq(twoLines[1].episodes[0].id, "x1", "线路 2 分集 ID 正确");

const plainUrl = splitPlayUrl("e1#e2", "");
eq(plainUrl.length, 1, "无 $$$ 时只有一条线路");
eq(plainUrl[0].flag, "flag", "缺 vod_play_from 时 flag 回落 flag");
eq(plainUrl[0].name, "线路 1", "缺 vod_play_from 时线路名回落 线路 1");
eq(plainUrl[0].episodes[0].name, "第 1 集", "无集名时按序号补 第 1 集");
eq(plainUrl[0].episodes[1].name, "第 2 集", "无集名时按序号补 第 2 集");

eq(splitPlayUrl("", "hg").length, 0, "空 vod_play_url 返回空数组");
eq(splitPlayUrl(null, null).length, 0, "null 输入返回空数组");

const dropEmptyId = splitPlayUrl("第1集$#第2集$e2", "hg");
eq(dropEmptyId[0].episodes.length, 1, "集 ID 为空的分集被丢弃");
eq(dropEmptyId[0].episodes[0].id, "e2", "保留下来的分集 ID 正确");

eq(splitPlayUrl("a$1$$$", "").length, 1, "没有任何分集的空线路被丢弃");

section("classifyUrl（播放地址分类）");

eq(classifyUrl("https://a.com/x/index.m3u8"), "hls", ".m3u8 后缀判为 hls");
eq(classifyUrl("https://a.com/x/index.m3u8?token=1"), "hls", "带查询串的 .m3u8 判为 hls");
eq(classifyUrl("https://a.com/m3u8/playlist"), "hls", "路径含 /m3u8 判为 hls（无后缀地址）");
eq(classifyUrl("https://a.com/play?format=m3u8"), "hls", "format=m3u8 判为 hls");
eq(classifyUrl("https://a.com/v/1.mp4"), "mp4", ".mp4 判为 mp4");
eq(classifyUrl("https://a.com/v/1.m4v?x=1"), "mp4", ".m4v 判为 mp4");
eq(classifyUrl("https://a.com/v/1.mov"), "mp4", ".mov 判为 mp4");
eq(classifyUrl("https://a.com/v/1.flv"), "flv", ".flv 判为 flv");
eq(classifyUrl("https://a.com/v/stream"), "mp4", "无后缀默认 mp4");
eq(classifyUrl(""), "mp4", "空地址默认 mp4");

// ---------------------------------------------------------- MP4 首块校验

section("probeMp4Head（首块结构校验）");

function makeBox(type, size) {
  const buf = Buffer.alloc(Math.max(size, 8));
  buf.writeUInt32BE(size, 0);
  buf.write(type, 4, "ascii");
  return buf;
}

const ftyp = probeMp4Head(makeBox("ftyp", 24));
eq(ftyp.ok, true, "合法 ftyp box 通过");
eq(ftyp.box, "ftyp", "解析出 box 类型 ftyp");
eq(ftyp.size, 24, "解析出 box 长度 24");

eq(probeMp4Head(makeBox("mdat", 1024)).ok, true, "合法 mdat box 通过");
eq(probeMp4Head(makeBox("free", 0)).ok, true, "size=0（延伸到文件尾）通过");

const html = probeMp4Head(Buffer.from("HTTP/1.1 403 Forbidden"));
eq(html.ok, false, "403 HTML 首块被判失败");
eq(html.reason, "unknown_box", "HTML 首块 reason=unknown_box");

const garbage = probeMp4Head(Buffer.from([0, 0, 0, 8, 0xff, 0xfe, 0x00, 0x01]));
eq(garbage.ok, false, "非可打印 box 类型被判失败");
eq(garbage.reason, "not_box", "乱码首块 reason=not_box");

const short = probeMp4Head(Buffer.from([0, 0, 0, 8, 0x66]));
eq(short.ok, false, "不足 8 字节判失败");
eq(short.reason, "too_short", "不足 8 字节 reason=too_short");

const tiny = probeMp4Head(makeBox("ftyp", 4));
eq(tiny.ok, false, "size<8 的 box 判失败");

const large = Buffer.alloc(32);
large.writeUInt32BE(1, 0);
large.write("mdat", 4, "ascii");
large.writeUInt32BE(0, 8);
large.writeUInt32BE(4096, 12);
const big = probeMp4Head(large);
eq(big.ok, true, "64 位长度（size=1）的大 box 通过");
eq(big.size, 4096, "64 位长度解析正确");

// -------------------------------------------------------------- 熔断状态机

section("breaker（熔断状态机）");

function makeBreaker(options) {
  const logs = [];
  const breaker = createBreaker("selftest", {
    failThreshold: 3,
    baseCooldownMs: 120,
    maxCooldownMs: 400,
    warnIntervalMs: 0,
    probeTtlMs: 60,
    logger: (line) => logs.push(line),
    ...(options || {}),
  });
  return { breaker, logs };
}

const first = makeBreaker();
eq(breakerState(first.breaker), "closed", "初始状态 closed");
eq(acquire(first.breaker), 0, "closed 时放行");
eq(breakerSeconds(first.breaker), 0, "closed 时无需等待");

eq(reportReject(first.breaker, "e1"), false, "第 1 次拒绝未开闸");
eq(reportReject(first.breaker, "e2"), false, "第 2 次拒绝未开闸");
eq(breakerState(first.breaker), "closed", "未达阈值仍 closed");
eq(reportReject(first.breaker, "e3"), true, "第 3 次拒绝开闸");
eq(breakerState(first.breaker), "open", "开闸后状态 open");
eq(first.breaker.cooldown, 120, "首次冷却等于 baseCooldownMs");
eq(first.logs.length, 1, "开闸只打一条日志");
const warnLine = JSON.parse(first.logs[0]);
eq(warnLine.event, "upstream_breaker", "日志 event 正确");
eq(warnLine.breaker, "selftest", "日志带 breaker 名");
eq(warnLine.state, "open", "日志 state=open");
eq(warnLine.fails, 3, "日志带连续失败次数");

const waitSec = acquire(first.breaker);
ok(waitSec > 0, "冷却期请求被挡下并给出等待秒数");
eq(first.breaker.suppressed, 1, "被挡下的请求计入 suppressed");
ok(breakerSummary(first.breaker).retryAfter >= 1, "summary.retryAfter 给出剩余秒数");

const openUntilBefore = first.breaker.openUntil;
eq(reportReject(first.breaker, "late"), true, "冷却期迟到失败返回 true");
eq(first.breaker.cooldown, 120, "迟到失败不翻倍");
eq(first.breaker.openUntil, openUntilBefore, "迟到失败不延长冷却");

await sleep(140);
eq(breakerState(first.breaker), "half-open", "冷却到期进入 half-open");
eq(acquire(first.breaker), 0, "half-open 放行一个探测");
eq(acquire(first.breaker), 1, "half-open 期间其余请求继续被挡");
eq(reportReject(first.breaker, "probe failed"), true, "探测再失败重新开闸");
eq(first.breaker.cooldown, 240, "探测失败冷却翻倍");

await sleep(260);
eq(acquire(first.breaker), 0, "翻倍冷却到期后再次放行探测");
reportOk(first.breaker);
eq(breakerState(first.breaker), "closed", "探测成功回到 closed");
eq(first.breaker.fails, 0, "成功后失败计数归零");
eq(first.breaker.cooldown, 0, "成功后冷却时长归零");
eq(breakerSeconds(first.breaker), 0, "成功后无需等待");

const capped = makeBreaker({ baseCooldownMs: 120, maxCooldownMs: 200 });
reportReject(capped.breaker, "a");
reportReject(capped.breaker, "b");
reportReject(capped.breaker, "c");
eq(capped.breaker.cooldown, 120, "封顶用例首次冷却 120");
await sleep(140);
acquire(capped.breaker);
reportReject(capped.breaker, "probe");
eq(capped.breaker.cooldown, 200, "翻倍受 maxCooldownMs 封顶");

const ttl = makeBreaker({ probeTtlMs: 40 });
reportReject(ttl.breaker, "a");
reportReject(ttl.breaker, "b");
reportReject(ttl.breaker, "c");
await sleep(140);
eq(acquire(ttl.breaker), 0, "probeTtl 用例放行探测");
eq(acquire(ttl.breaker), 1, "探测在飞时其余被挡");
await sleep(60);
eq(acquire(ttl.breaker), 0, "probeTtl 过期后允许新探测（不会卡死在半开）");

const released = makeBreaker();
reportReject(released.breaker, "a");
reportReject(released.breaker, "b");
reportReject(released.breaker, "c");
await sleep(140);
eq(acquire(released.breaker), 0, "releaseProbe 用例放行探测");
eq(acquire(released.breaker), 1, "探测占位生效");
releaseProbe(released.breaker);
eq(acquire(released.breaker), 0, "releaseProbe 后立即可再探测");

const quiet = makeBreaker({ warnIntervalMs: 60000 });
reportReject(quiet.breaker, "a");
reportReject(quiet.breaker, "b");
reportReject(quiet.breaker, "c");
eq(quiet.logs.length, 1, "节流窗口内只打一条日志");
reportReject(quiet.breaker, "d");
eq(quiet.logs.length, 1, "节流窗口内后续失败不再打印");

// ------------------------------------- SDK 会话持久化（跨平台复用交换会话）

section("SDK 会话持久化（playback_session_store）");

// 上游对 get_token 有频率限制：每次解析都重新 exchange 会撞限（空正文 / -11），
// 实测约 1/3 概率失败。复用一次交换来的会话后，实测 8/8 全成功且单次从
// 1.5–3.6s 降到 0.3s。这组断言锁住「会话能存能取、且被设备绑定保护」。
const pyBin = path.join(HERE, ".venv", "bin", "python");
const sessionStorePy = path.join(HERE, "sdk-playback", "phone_account", "playback_session_store.py");
if (fs.existsSync(pyBin) && fs.existsSync(sessionStorePy)) {
  const sessionScript = `
import json, os, sys, tempfile
sys.path.insert(0, ${JSON.stringify(path.join(HERE, "sdk-playback", "phone_account"))})
import playback_session_store as store

ctx = {'params': {'aid': '8662', 'device_id': '49891485692268', 'iid': '49891485942124', 'cdid': '12345'}}
other = {'params': {'aid': '8662', 'device_id': '1', 'iid': '2', 'cdid': '3'}}
out = {}
with tempfile.TemporaryDirectory() as tmp:
    out['empty'] = store.load(tmp, ctx) is None
    store.save(tmp, ctx, 'tok-123', 42)
    s = store.load(tmp, ctx)
    out['token'] = s['token']
    out['ladon'] = s['ladon']
    # 设备绑定：别的设备不能复用这个会话
    out['mismatch'] = store.load(tmp, other) is None
    # 文件权限必须是 0600（会话是凭据级数据）
    p = os.path.join(tmp, store.SESSION_FILE)
    out['mode'] = oct(os.stat(p).st_mode & 0o777)
    # 损坏文件不能被当成有效会话
    with open(p, 'w') as f:
        f.write('{not json')
    out['corrupt'] = store.load(tmp, ctx) is None
    # 损坏文件被丢弃后，再存一次并显式清除
    store.save(tmp, ctx, 'tok-456', 7)
    out['cleared'] = store.clear(tmp)
    out['gone'] = store.load(tmp, ctx) is None
print(json.dumps(out))
`;
  const sessionOut = await new Promise((resolve) => {
    const child = spawnSync(pyBin, ["-c", sessionScript], { encoding: "utf8" });
    resolve(child.stdout ? child.stdout.trim() : "");
  });
  let sessionData = null;
  try {
    sessionData = JSON.parse(sessionOut);
  } catch {
    sessionData = null;
  }
  ok(sessionData !== null, "SDK 会话存储单测可运行", sessionOut.slice(0, 200));
  if (sessionData) {
    eq(sessionData.empty, true, "没有会话时返回 None（触发一次 exchange）");
    eq(sessionData.token, "tok-123", "会话 token 可原样取回");
    eq(sessionData.ladon, 42, "会话 ladon 可原样取回");
    eq(sessionData.mismatch, true, "会话被设备绑定保护：别的设备取不到");
    eq(sessionData.mode, "0o600", "会话文件权限是 0600（仅属主可读写）");
    eq(sessionData.corrupt, true, "损坏的会话文件被丢弃而不是被使用");
    eq(sessionData.cleared, true, "会话可显式清除");
    eq(sessionData.gone, true, "清除后确实取不到会话");
  }
} else {
  ok(false, "SDK 会话存储单测可运行", "缺少 venv python 或会话存储模块");
}

// -------------------------------------------------------------- 错误码映射

section("errors（错误码 → 状态码 / 重试头 / 对外文案）");

eq(statusOf("CODEC_UNSUPPORTED"), 415, "CODEC_UNSUPPORTED 映射 415");
eq(statusOf("UPSTREAM_COOLDOWN"), 503, "UPSTREAM_COOLDOWN 映射 503");
eq(statusOf("UPSTREAM_EMPTY"), 503, "UPSTREAM_EMPTY 映射 503");
eq(statusOf("NOT_FOUND"), 404, "NOT_FOUND 映射 404");
eq(statusOf("RATE_LIMITED"), 429, "RATE_LIMITED 映射 429");
eq(statusOf("TIMEOUT"), 504, "TIMEOUT 映射 504");
eq(statusOf("UPSTREAM_ERROR"), 502, "UPSTREAM_ERROR 映射 502");
eq(statusOf("SOMETHING_NEW"), 502, "未知业务码回落 502");

eq(headersOf("UPSTREAM_COOLDOWN", { retryAfter: 30.4 })["retry-after"], "31", "冷却期回 Retry-After 并向上取整");
eq(headersOf("RATE_LIMITED", { retryAfter: 60 })["retry-after"], "60", "限流回 Retry-After");
eq(Object.keys(headersOf("UPSTREAM_COOLDOWN", {})).length, 0, "无秒数时不编造 Retry-After");
eq(Object.keys(headersOf("BAD_INPUT", { retryAfter: 5 })).length, 0, "非重试类错误不带 Retry-After");
eq(Object.keys(headersOf("BUSY", { retryAfter: 0 })).length, 0, "秒数非正数时不带 Retry-After");

const coded = fail("NOT_FOUND", "剧集不存在");
eq(coded.code, "NOT_FOUND", "fail 写入业务码");
eq(coded.message, "剧集不存在", "fail 保留消息");
eq(publicMessage(coded), "剧集不存在", "有业务码时对外透出自身文案");
eq(publicMessage(fail("UPSTREAM", "")), "内容源暂不可用，请稍后重试", "空消息回落通用文案");
eq(publicMessage(new Error("内部细节")), "内容源暂不可用，请稍后重试", "无业务码时只给通用文案");

// ------------------------------------------------------------------- 汇总

console.log("");
if (failures.length) {
  console.log("FAIL selftest: " + passed + " passed, " + failures.length + " failed");
  for (const item of failures) console.log("  - " + item);
  process.exit(1);
}
console.log("PASS selftest: " + passed + " assertions");
