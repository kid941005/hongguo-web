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
import axios from "axios";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import zlib from "node:zlib";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

import { provider, vendor, assertCencSupported, buildEpisodes, toEpisodeList } from "./provider.mjs";
import { createCardMetaStore, mergeCardMetadata, normalizeCoverUrl } from "./card-meta.mjs";
import { sdkScriptCandidates } from "./sdk-playback.mjs";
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
import { openDb } from "./db.mjs";
import { UserStore } from "./users.mjs";
import { h264Args, vvcFrameRate, transcodeEncoderInfo, ensureTranscodeEncoderInfo, resetTranscodeEncoderCache } from "./transcode.mjs";
import { createOfficial, officialFetchPlan } from "./official.mjs";
import { createLogThrottle } from "./log-throttle.mjs";
import { createUpstreamGuard, isRejectStatus, upstreamCooldown } from "./upstream-guard.mjs";
import { createEpisodeCache } from "./episode-cache.mjs";
import { createDownloads } from "./downloads.mjs";
import { createServer } from "./http.mjs";
import { runPerfRegression } from "./tests/perf-regression.mjs";
import { createRecommend } from "./recommend.mjs";
import { audienceLabel, audienceOf, audienceProfile, arrangeRecommend, familyKey, normalizeAudience } from "./recommend-audience.mjs";
import * as otaLimits from "./update-limits.mjs";
import {
  buildTarGz,
  compareVersions,
  createUpdater,
  extractTarGz,
  isAllowedPath,
  isNewer,
  listFactoryFiles,
  listPayloadFiles,
  normalizeSettings,
  validateManifest,
  signManifest,
  verifyManifestSignature,
} from "./updater.mjs";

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
  "appSeriesDetail",
  "appSeriesDirectory",
  "APP_DEVICE",
  "websiteSearch",
  "routerData",
  "resolveStream",
  "webPlayStream",
  "webSeriesVidList",
  "prepareHeader",
  "remoteRange",
  "decryptPartial",
  "streamCache",
  "videoInfoCache",
  "pageCache",
  "appSearchCache",
  "webSearchCache",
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


// ------------------------------------------------------ 官方完整分集目录（directory）

section("官方完整分集目录（appSeriesDirectory）");

ok(typeof vendor.appSeriesDirectory === "function", "本地补丁已暴露 appSeriesDirectory");
let directoryPatchErr = null;
try {
  await vendor.appSeriesDirectory("abc");
} catch (error) {
  directoryPatchErr = error;
}
ok(
  !!directoryPatchErr && /INVALID_SERIES_ID/.test(String(directoryPatchErr.message)),
  "目录补丁拒绝非法剧 id（不联网）",
  directoryPatchErr && String(directoryPatchErr.message)
);
let directoryProviderErr = null;
try {
  await provider.detail("abc");
} catch (error) {
  directoryProviderErr = error;
}
ok(
  !!directoryProviderErr && directoryProviderErr.code === "BAD_INPUT",
  "provider.detail 非法 id 归一成 BAD_INPUT",
  directoryProviderErr && directoryProviderErr.code
);

section("剧集元数据回填与封面规范化（issue #34）");

const HEIC_COVER = "https://p3-reading-sign.fqnovelpic.com/novel-pic/abc123~tplv-hnq2lmw8lu-aifit:600:0.heic?x-expires=1&x-signature=x";
const JPEG_COVER = "https://p3-novel.byteimg.com/novel-pic/abc123~tplv-shrink:640:0.image";
eq(normalizeCoverUrl(HEIC_COVER), JPEG_COVER, "HEIC 搜索封面换成无需签名的 JPEG 地址");
eq(normalizeCoverUrl(JPEG_COVER), JPEG_COVER, "已是 JPEG 的封面保持原样");
eq(normalizeCoverUrl("https://example.com/novel-pic/a~x.heic"), "https://example.com/novel-pic/a~x.heic", "其他主机不被改写");
eq(normalizeCoverUrl("https://p3-reading-sign.fqnovelpic.com/other/a~x.heic"), "https://p3-reading-sign.fqnovelpic.com/other/a~x.heic", "非 /novel-pic/ 路径不被改写");
eq(normalizeCoverUrl("not a url"), "not a url", "非法 URL 原样返回");

{
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-card-meta-"));
  const file = path.join(dir, "card-meta.json");
  const stores = [];
  try {
    const store = createCardMetaStore({ file, max: 2, debounceMs: 60000 });
    stores.push(store);
    const id = "7673855639302442008";
    ok(store.remember({ id, title: "示例剧", cover: HEIC_COVER, description: "旧简介", badge: "全63集", tags: "都市" }), "列表卡片元数据进入缓存");
    let hit = store.get(id);
    eq(hit.title, "示例剧", "缓存的标题可按键取回");
    eq(hit.cover, JPEG_COVER, "缓存中的封面已规范成 JPEG");
    ok(store.remember({ id, title: "示例剧", description: "新简介" }), "同 id 的非空字段更新成功");
    hit = store.get(id);
    eq(hit.description, "新简介", "较新的非空简介覆盖旧值");
    eq(hit.cover, JPEG_COVER, "新卡片缺少封面时保留旧封面");
    ok(store.flush(), "卡片元数据可落盘");
    const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
    eq(persisted.schema, 1, "持久化文件带 schema");
    eq(persisted.items[0].title, "示例剧", "持久化文件包含缓存标题");
    const reloaded = createCardMetaStore({ file, max: 2, debounceMs: 60000 });
    stores.push(reloaded);
    eq(reloaded.get(id).description, "新简介", "重启后从 DATA_DIR 读回缓存");

    const emptyDetail = mergeCardMetadata({ id, title: "", cover: "", description: "", badge: "全63集", tags: "" }, { title: "缓存标题", cover: JPEG_COVER, description: "缓存简介", badge: "缓存标签", tags: "都市" });
    eq(emptyDetail.title, "缓存标题", "详情标题为空时从缓存回填");
    eq(emptyDetail.cover, JPEG_COVER, "详情封面为空时从缓存回填");
    eq(emptyDetail.description, "缓存简介", "详情简介为空时从缓存回填");
    eq(emptyDetail.badge, "全63集", "详情自己的非空角标优先");
    eq(emptyDetail.tags, "都市", "详情标签为空时从缓存回填");
    const freshDetail = mergeCardMetadata({ id, title: "详情标题", cover: "", description: "详情简介", badge: "", tags: "" }, { title: "旧标题", cover: JPEG_COVER, description: "旧简介", badge: "缓存标签", tags: "都市" });
    eq(freshDetail.title, "详情标题", "详情的新标题优先于缓存");
    eq(freshDetail.description, "详情简介", "详情的新简介优先于缓存");
    eq(freshDetail.badge, "缓存标签", "详情缺失的角标由缓存补上");
    ok(reloaded.remember({ id: "bad-id", title: "非法", cover: "" }) === false, "非纯数字 id 不进入缓存");
    ok(reloaded.remember({ id, title: "", cover: "" }) === false, "没有标题和封面时不写入占位记录");

    ok(reloaded.remember({ id: "7673855639302442009", title: "第二部", cover: "" }), "写入第二条缓存");
    ok(reloaded.remember({ id: "7673855639302442010", title: "第三部", cover: "" }), "写入第三条缓存");
    eq(reloaded.size(), 2, "缓存条目不超过上限");
    eq(reloaded.get(id), null, "超过上限后淘汰最早记录");
    eq(reloaded.get("7673855639302442009").title, "第二部", "较新的记录仍保留");
  } finally {
    for (const store of stores) { try { store.close(); } catch { /* ignore */ } }
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

// provider 接线用独立子进程 + 独立 DATA_DIR 验证，绝不写真实 data/。
{
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-card-meta-int-"));
  const childScript = "import { provider, vendor } from \"./server/provider.mjs\";\nconst id = \"7673855639302442999\";\nconst heic = \"https://p3-reading-sign.fqnovelpic.com/novel-pic/abc123~tplv-hnq2lmw8lu-aifit:600:0.heic?x-expires=1&x-signature=x\";\nvendor.websiteSearch = async () => ({ list: [{ url: id, title: \"缓存标题\", img: heic, desc: \"缓存角标\", content: \"缓存简介\", tname: \"都市\" }], page: 1, totalPages: 1, hasMore: false, total: 1 });\nconst found = await provider.search(\"缓存回填测试\");\nvendor.appSeriesDirectory = async () => [\"7800000000000000001\", \"7800000000000000002\"];\nvendor.routerData = async () => { throw new Error(\"detail challenge\"); };\nvendor.webSeriesVidList = async () => ({ vidList: [] });\nconst detail = await provider.detail(id);\nawait new Promise((resolve) => setTimeout(resolve, 1200));\nconsole.log(\"CARDMETA_RESULT=\" + JSON.stringify({ found, detail }));";
  let childOut = "";
  let childErr = "";
  try {
    childOut = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      cwd: path.resolve(HERE, ".."),
      env: { ...process.env, DATA_DIR: tmpDir },
      encoding: "utf8",
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    childErr = String((error && error.stderr) || (error && error.message) || error);
  }
  const resultLine = String(childOut).split(/\r?\n/).find((line) => line.startsWith("CARDMETA_RESULT="));
  let outcome = null;
  try { outcome = resultLine ? JSON.parse(resultLine.slice("CARDMETA_RESULT=".length)) : null; } catch { outcome = null; }
  ok(!!outcome, "provider 元数据回填子进程测试完成", childErr.slice(-1200));
  if (outcome) {
    const id = "7673855639302442999";
    eq(outcome.found.items[0].title, "缓存标题", "列表搜索返回可回填的标题");
    eq(outcome.found.items[0].cover, JPEG_COVER, "列表搜索封面直接规范成 JPEG");
    eq(outcome.detail.title, "缓存标题", "详情缺元数据时按 id 回填标题");
    eq(outcome.detail.cover, JPEG_COVER, "详情缺元数据时按 id 回填 JPEG 封面");
    eq(outcome.detail.description, "缓存简介", "详情缺元数据时按 id 回填简介");
    eq(outcome.detail.tags, "都市", "详情缺元数据时按 id 回填标签");
    eq(outcome.detail.badge, "全2集", "详情自己的角标优先于缓存角标");
    eq(outcome.detail.episodes.length, 2, "回填元数据不影响分集列表");
    const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, "card-meta.json"), "utf8"));
    ok(disk.items.some((item) => item.id === id && item.title === "缓存标题"), "详情回填后的卡片缓存写入独立 DATA_DIR");
  }
  await fsp.rm(tmpDir, { recursive: true, force: true });
}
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
const v5Ticket = Number(new URL(v5Once.url).searchParams.get("_rticket"));
eq(Number.isSafeInteger(v5Ticket) && v5Ticket >= v5Now && v5Ticket < v5Now + 1024, true, "V5 URL 的 _rticket 落在 [now, now+1024) 的分支窗口内");
eq(v5Once.headers["x-ss-req-ticket"], undefined, "V5 不再发送 x-ss-req-ticket 头（对齐 hongguoTV 0.16.30 mobileV5）");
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

// ------------------------------------------- 官方取址顺序（v0.14.31 对抗性审查）
section("官方取址计划（officialFetchPlan）");

const planDefault = officialFetchPlan({ currentAppMode: "1", sdkAvailable: true });
eq(planDefault.order.join(","), "playerTab,signed,preload,sdk,currentAppTab,currentApp", "默认顺序 playerTab(实测可用) → 旧签名链 → preload → SDK → currentAppTab → currentApp");
eq(planDefault.firstCurrentApp, false, "默认不把 currentApp 提前");
eq(planDefault.currentApp, true, "默认启用 currentApp");
eq(planDefault.currentAppTab, true, "默认启用 currentApp 的 video_tab（1080P）");
eq(planDefault.signed, true, "默认保留旧签名链");

const planFirst = officialFetchPlan({ currentAppMode: "first", sdkAvailable: true });
eq(planFirst.order.join(","), "currentApp,currentAppTab,playerTab,signed,preload,sdk", "first 模式 currentApp 提前，playerTab 紧随其后");
eq(planFirst.firstCurrentApp, true, "first 模式标记提前");

const planOff = officialFetchPlan({ currentAppMode: "off", sdkAvailable: true });
eq(planOff.order.join(","), "playerTab,signed,preload,sdk", "off 模式完全移除 currentApp");
eq(planOff.currentApp, false, "off 模式 currentApp=false");
eq(planOff.currentAppTab, false, "off 模式 currentAppTab=false");

const planCooling = officialFetchPlan({ currentAppMode: "1", sdkAvailable: true, cooling: true });
eq(planCooling.order.join(","), "playerTab,preload,sdk", "冷却期只保留 playerTab、preload 与 SDK");
eq(planCooling.currentApp, false, "冷却期跳过 currentApp");
eq(planCooling.currentAppTab, false, "冷却期跳过 currentAppTab");
eq(planCooling.signed, false, "冷却期跳过旧签名链");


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
const sessionStorePy = path.join(HERE, "sdk-playback", "phone_account", "playback_session_store.py");
// 本地可能用 .venv（POSIX/Windows 路径不同）；容器与 CI 用系统 Python。模块只用标准库，
// 所以不绑定 venv：按顺序找一个能跑 Python 3 的解释器。CI 的精简 Node 镜像没有 Python，
// 此时明确打印 SKIP，而不是把环境缺失算作断言通过。
const pyCandidates = [
  process.env.HONGGUO_PYTHON,
  path.join(HERE, ".venv", "bin", "python"),
  path.join(HERE, ".venv", "Scripts", "python.exe"),
  "python3",
  "python",
].filter(Boolean);
const pyBin = pyCandidates.find((candidate) => {
  const probe = spawnSync(candidate, ["-c", "import sys; print(sys.version_info[0])"], { encoding: "utf8" });
  return probe.status === 0 && String(probe.stdout || "").trim() === "3";
});
if (pyBin && fs.existsSync(sessionStorePy)) {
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
    # Windows 没有 POSIX 权限位；只在 POSIX 上断言 0600
    out['mode'] = oct(os.stat(p).st_mode & 0o777) if os.name == 'posix' else None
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
    if (process.platform === "win32") {
      console.log("SKIP 会话文件 0600 权限位断言：Windows 没有 POSIX 权限位（chmod 0600 在 POSIX 路径上生效）");
    } else {
      eq(sessionData.mode, "0o600", "会话文件权限是 0600（仅属主可读写）");
    }
    eq(sessionData.corrupt, true, "损坏的会话文件被丢弃而不是被使用");
    eq(sessionData.cleared, true, "会话可显式清除");
    eq(sessionData.gone, true, "清除后确实取不到会话");
  }
} else if (!fs.existsSync(sessionStorePy)) {
  ok(false, "SDK 会话存储单测可运行", "缺少会话存储模块");
} else {
  console.log("SKIP SDK 会话存储单测：当前环境没有可用的 Python 3（精简 Node 镜像不含 Python）");
}


section("log-throttle（日志节流）");

{
  const lines = [];
  const log = createLogThrottle({ intervalMs: 1000, logger: (line) => lines.push(line) });
  eq(log("a|b", { event: "x" }, 1000), true, "窗口内首条打印");
  eq(log("a|b", { event: "x" }, 1500), false, "窗口内重复被抑制");
  eq(log("a|b", { event: "x" }, 2100), true, "窗口结束后打印汇总");
  const summary = JSON.parse(lines[1]);
  eq(summary.suppressed, 1, "汇总条带 suppressed 计数");
  eq(log.stats().suppressed, 1, "stats 累计被抑制数");
}

section("upstream-guard（第三方媒体按 origin 熔断）");

{
  const guard = createUpstreamGuard({
    name: "selftest",
    options: { failThreshold: 2, baseCooldownMs: 1000, warnIntervalMs: 0 },
    logger: () => {},
  });
  const first = guard.acquire("https://a.example/x", "media");
  eq(first.wait, 0, "closed 时放行");
  guard.success(first);
  eq(guard.stats().successes, 1, "成功计数");
  const second = guard.acquire("https://a.example/y", "media");
  eq(guard.reject(second, "403").opened, false, "第 1 次拒绝未开闸");
  const third = guard.acquire("https://a.example/z", "media");
  eq(guard.reject(third, "403").opened, true, "第 2 次拒绝按阈值开闸");
  eq(guard.acquire("https://a.example/q", "media").wait > 0, true, "开闸后同 origin 直接返回等待秒数");
  eq(guard.acquire("https://b.example/q", "media").wait, 0, "不同 origin 不受影响");
  ok(isRejectStatus(403) && isRejectStatus(429) && isRejectStatus(503), "403/429/5xx 视为拒绝");
  ok(!isRejectStatus(404) && !isRejectStatus(200), "404/200 不算拒绝");
  const cooldown = upstreamCooldown(2.2, "测试上游");
  eq(cooldown.code, "UPSTREAM_COOLDOWN", "冷却错误码");
  eq(cooldown.retryAfter, 3, "冷却秒数向上取整");
  guard.clear();
  eq(guard.stats().checks, 0, "clear 后统计归零");
}

section("episode-cache（解密后落盘 + Range）");

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-epcache-"));
  try {
    const bytes = Buffer.alloc(64);
    bytes.writeUInt32BE(64, 0);
    bytes.write("ftyp", 4, "ascii");
    bytes.write("isom", 8, "ascii");
    const provider = {
      async stream() {
        return {
          total: bytes.length,
          quality: "720p",
          codec: "h264",
          channel: "test",
          async chunk(start, end) {
            return bytes.subarray(start, end + 1);
          },
        };
      },
    };
    const cache = createEpisodeCache({
      provider,
      dir,
      maxFiles: 1,
      maxBytes: 1024 * 1024,
      maxFileBytes: 1024 * 1024,
      ttlMs: 60 * 60 * 1000,
      logger: () => {},
    });
    const ep1 = "v1_" + "a".repeat(24);
    const ep2 = "v1_" + "b".repeat(24);
    eq(cache.prewarm("bad-id", "720p"), null, "非法 id 不预热");
    const entry = await cache.prewarm(ep1, "auto", { reason: "selftest" });
    eq(entry && entry.total, 64, "预热返回完整长度");
    eq(cache.stats().fills, 1, "预热写入计数");
    const opened = await cache.open(ep1, "auto");
    eq(opened && opened.total, 64, "落盘后可 open");
    eq(cache.stats().hits, 1, "open 计入命中");
    // 档位未定时预热会发 auto，播放器按实际档位取流：同一集要能复用 auto 缓存。
    const concrete = await cache.open(ep1, "720p");
    eq(concrete && concrete.total, 64, "具体档位可复用 auto 缓存");
    eq(cache.stats().hits, 2, "复用 auto 缓存计入命中");
    const head = await opened.chunk(0, 7);
    eq(head.equals(bytes.subarray(0, 8)), true, "缓存文件按 chunk 读取一致");
    // maxFiles=1：第二集落盘后淘汰第一集。
    await cache.prewarm(ep2, "720p");
    eq(cache.stats().entries, 1, "超过 maxFiles 后只保留最新一集");
    eq(await cache.open(ep1, "720p"), null, "被淘汰的集不再命中");
    eq(await cache.clear() > 0, true, "clear 删除缓存文件");
    eq(cache.stats().entries, 0, "clear 后条目归零");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

// ------------------------------------------------------------ 转码参数
section("h264Args（VVC / HEVC 编码参数）");

const hevcArgs = h264Args({ kind: "hevc", mp4File: "x.mp4", hasAudio: true }).join(" ");
ok(hevcArgs.includes("-preset superfast"), "HEVC 默认使用 superfast 预设");
ok(hevcArgs.includes("-maxrate 6000k") && hevcArgs.includes("-bufsize 12000k"), "HEVC 有码率上限（默认 6000k/12000k，issue #45）");
const vvcArgs = h264Args({ kind: "vvc", vFile: "v.h266", aFile: "a.mp4", hasAudio: true }).join(" ");
ok(vvcArgs.includes("-maxrate 6000k") && vvcArgs.includes("-bufsize 12000k"), "VVC 也补上码率上限（默认 6000k/12000k）");
ok(vvcArgs.includes("-map 1:a:0"), "VVC 音频取自第二个输入");

// issue #30：裸 VVC 输入没有时间戳，ffmpeg 默认按 25fps 解读 30fps 的片源 → 视频慢 20%。
// 用 mdhd 时标 + stts 样本时长构造一个最小「15360 时标、3703 帧 × 512 tick」样本表：
const rateMdhd = cencBox("mdhd", Buffer.alloc(12), cencU32(15360), cencU32(1895936));
const rateStts = cencFullBox("stts", 0, cencU32(1), cencU32(3703), cencU32(512));
const rateTrak = cencBox("trak", cencBox("mdia", rateMdhd));
const rateStbl = cencBox("stbl", rateStts);
const rateBuf = Buffer.concat([rateTrak, rateStbl]);
const rateVideo = {
  trak: { start: 0, body: 8, size: rateTrak.length },
  stbl: { start: rateTrak.length, body: rateTrak.length + 8, size: rateStbl.length },
};
eq(vvcFrameRate(rateBuf, rateVideo), "30/1", "从 mdhd.timescale + stts 推出真实 30fps（#30）");
eq(vvcFrameRate(Buffer.alloc(1), null), "", "没有样本表时返回空串交给 ffmpeg 默认值");
const vvc30Args = h264Args({ kind: "vvc", vFile: "v.h266", aFile: "a.mp4", hasAudio: true, frameRate: "30/1" }, { encoder: "x264" }).join(" ");
ok(vvc30Args.includes("-framerate 30/1"), "VVC 转码把真实帧率传给 raw vvc demuxer（#30）");
ok(!vvcArgs.includes("-framerate"), "未提供帧率时不注入 -framerate 参数");

// 硬件编码：参数生成与配置回退（不依赖本机是否有核显）
section("硬件编码器（TRANSCODE_ENCODER）");
const savedEncoderEnv = process.env.TRANSCODE_ENCODER;
delete process.env.TRANSCODE_ENCODER;
resetTranscodeEncoderCache();
{
  const info = transcodeEncoderInfo();
  eq(info.configured, "x264", "默认 TRANSCODE_ENCODER=x264");
  eq(info.active, "x264", "默认实际编码器是 libx264");
  eq(info.hardware, false, "默认不是硬件编码");

  const qsvArgs = h264Args({ kind: "hevc", mp4File: "x.mp4", hasAudio: true }, { encoder: "qsv" }).join(" ");
  ok(qsvArgs.includes("-c:v h264_qsv") && !qsvArgs.includes("libx264"), "encoder=qsv 使用 h264_qsv");
  ok(qsvArgs.includes("-global_quality 23") && qsvArgs.includes("-maxrate 6000k") && qsvArgs.includes("-bufsize 12000k"), "qsv 带质量与码率上限（6000k/12000k）");

  const vaapiArgs = h264Args({ kind: "vvc", vFile: "v.h266", aFile: "a.mp4", hasAudio: true }, { encoder: "vaapi" }).join(" ");
  ok(vaapiArgs.includes("-vaapi_device") && vaapiArgs.includes("-c:v h264_vaapi"), "encoder=vaapi 使用 h264_vaapi 并指定设备");
  ok(vaapiArgs.includes("format=nv12,hwupload") && vaapiArgs.includes("-rc_mode VBR") && vaapiArgs.includes("-b:v 5000k"), "vaapi 先 nv12/hwupload 再显式 VBR 编码（issue #45）");
  ok(vaapiArgs.includes("-maxrate 6000k") && vaapiArgs.includes("-bufsize 12000k") && !vaapiArgs.includes("-qp 23"), "vaapi 不再用 -qp 强制 CQP，码率上限真正生效");

  const nvencArgs = h264Args({ kind: "hevc", mp4File: "x.mp4", hasAudio: true }, { encoder: "nvenc" }).join(" ");
  ok(nvencArgs.includes("-c:v h264_nvenc") && !nvencArgs.includes("libx264"), "encoder=nvenc 使用 h264_nvenc");
  ok(nvencArgs.includes("-preset p4") && nvencArgs.includes("-tune hq") && nvencArgs.includes("-rc vbr") && nvencArgs.includes("-cq 23") && nvencArgs.includes("-b:v 0"), "nvenc 用 VBR + CQ 23 恒定质量");
  ok(nvencArgs.includes("-maxrate 6000k") && nvencArgs.includes("-bufsize 12000k"), "nvenc 带码率上限");
  const nvencVvcArgs = h264Args({ kind: "vvc", vFile: "v.h266", aFile: "a.mp4", hasAudio: true, frameRate: "30/1" }, { encoder: "nvenc" }).join(" ");
  ok(nvencVvcArgs.includes("-f vvc") && nvencVvcArgs.includes("-framerate 30/1") && nvencVvcArgs.includes("-c:v h264_nvenc"), "nvenc 可用于 VVC 软解后的视频编码");

  const x264Args = h264Args({ kind: "hevc", mp4File: "x.mp4", hasAudio: true }, { encoder: "x264" }).join(" ");
  ok(x264Args.includes("-c:v libx264") && x264Args.includes("-crf 23"), "encoder=x264 保持原软件参数");
  ok(x264Args.includes("-maxrate 6000k") && x264Args.includes("-bufsize 12000k"), "x264 默认码率上限同步提高到 6000k/12000k");

  const savedThreads = process.env.TRANSCODE_THREADS;
  process.env.TRANSCODE_THREADS = "1";
  const x264ThreadsArgs = h264Args({ kind: "hevc", mp4File: "x.mp4", hasAudio: true }, { encoder: "x264" }).join(" ");
  ok(x264ThreadsArgs.includes("-threads 1"), "TRANSCODE_THREADS 限制 x264 每路线程");
  if (savedThreads === undefined) delete process.env.TRANSCODE_THREADS;
  else process.env.TRANSCODE_THREADS = savedThreads;

  process.env.TRANSCODE_ENCODER = "nvenc";
  resetTranscodeEncoderCache();
  const nvencPending = transcodeEncoderInfo();
  eq(nvencPending.configured, "nvenc", "TRANSCODE_ENCODER=nvenc 被识别为已配置编码器");
  eq(nvencPending.pending, true, "nvenc 探测异步进行，不同步阻塞事件循环");
  ok(typeof ensureTranscodeEncoderInfo === "function", "nvenc 提供异步单飞探测入口");
  resetTranscodeEncoderCache();

  process.env.TRANSCODE_ENCODER = "bogus";
  resetTranscodeEncoderCache();
  const bogus = transcodeEncoderInfo();
  eq(bogus.active, "x264", "未知 TRANSCODE_ENCODER 回退 libx264");
  ok(bogus.reason.includes("未知 TRANSCODE_ENCODER"), "未知配置给出中文原因");
}
if (savedEncoderEnv === undefined) delete process.env.TRANSCODE_ENCODER;
else process.env.TRANSCODE_ENCODER = savedEncoderEnv;
resetTranscodeEncoderCache();

// ------------------------------------------- 官方取址行为（v0.14.31 回归）
section("官方取址行为（v0.14.31）");

const ENV_KEYS = [
  "HONGGUO_CURRENT_APP",
  "HONGGUO_DEVICE_ID",
  "HONGGUO_PRELOAD",
  "HONGGUO_SDK_PLAYBACK",
  "HONGGUO_OFFICIAL_UNSIGNED",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalAdapter = axios.defaults.adapter;
const BEHAVIOR_EP = "7706514645208534041";

function modelOf(height) {
  return {
    video_list: [{
      main_url: "https://cdn.example/" + height + ".mp4",
      video_meta: {
        vwidth: Math.round(height * 0.5625),
        vheight: height,
        definition: height + "p",
        codec_type: "h264",
        bitrate: 1000,
      },
    }],
  };
}

function useAdapter(handler) {
  axios.defaults.adapter = async (config) => {
    const result = await handler(config);
    return {
      data: result && result.data !== undefined ? result.data : "",
      status: result && result.status ? result.status : 200,
      statusText: "",
      headers: {},
      config,
      request: {},
    };
  };
}

function fakeSdk(model, calls, fail) {
  return {
    available: true,
    resolve: async (id) => {
      calls.push(String(id));
      if (fail) throw new Error("sdk 取址失败");
      return model;
    },
  };
}

function makeOfficial(sdk) {
  let registers = 0;
  const identity = { iid: "7000000000000001", cdid: "123e4567-e89b-42d3-a456-426614174000", device_id: "7000000000000002", source: "register" };
  const official = createOfficial({
    register: async () => {
      registers += 1;
      return { ...identity };
    },
    deriveContentKey: async () => Buffer.alloc(16),
    devices: { get: async () => ({ ...identity }), stats: () => ({ registers: 0 }) },
    sdk,
  });
  return { official, registers: () => registers };
}

async function rejected(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

try {
  delete process.env.HONGGUO_DEVICE_ID;
  delete process.env.HONGGUO_OFFICIAL_UNSIGNED;
  process.env.HONGGUO_PRELOAD = "1";
  process.env.HONGGUO_CURRENT_APP = "1";

  // 1) 默认顺序：SDK 成功时 currentApp 不应被调用（P0-1 画质回退）。
  {
    const sdkCalls = [];
    let currentAppCalls = 0;
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        return { status: 200, data: JSON.stringify({ code: 0, data: { video_model: modelOf(720) } }) };
      }
      return { status: 500 };
    });
    const { official } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, false));
    const info = await official.info(BEHAVIOR_EP);
    eq(info.tiers[0].height, 1080, "SDK 成功时返回 1080P，而不是 currentApp 的 720P");
    eq(currentAppCalls, 0, "SDK 成功时 currentApp 一次都不打");
    eq(official.stats.currentAppOk, 0, "SDK 成功时 currentAppOk 保持 0");
  }

  // 1.5) SDK 失败后优先走 currentApp 的 video_tab GET（可拿 1080P），不应先打单集 POST。
  {
    const sdkCalls = [];
    let tabCalls = 0;
    let currentAppCalls = 0;
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/reading/bookapi/video_tab/multi_video_model/v1/")) {
        tabCalls += 1;
        return {
          status: 200,
          data: JSON.stringify({
            code: 0,
            data: { video_model_data: { [BEHAVIOR_EP]: { video_model: modelOf(1080) } } },
          }),
        };
      }
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        return { status: 200, data: JSON.stringify({ code: 0, data: { video_model: modelOf(720) } }) };
      }
      return { status: 500 };
    });
    const { official } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, true));
    const info = await official.info(BEHAVIOR_EP);
    eq(info.tiers[0].height, 1080, "player 签名 video_tab 返回 1080P，而不是 720P");
    eq(tabCalls, 1, "player 签名 video_tab 只打一次");
    eq(currentAppCalls, 0, "video_tab 成功时不再打单集 POST");
    eq(official.stats.currentAppTabOk, 0, "主链已成功，上游 currentAppTab 通道不再被调用");
  }

  // 1.6) video_tab 空正文不写全局冷却，仍应回落到单集 POST 的 720P。
  {
    const sdkCalls = [];
    let tabCalls = 0;
    let currentAppCalls = 0;
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/reading/bookapi/video_tab/multi_video_model/v1/")) {
        tabCalls += 1;
        return { status: 200, data: "" };
      }
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        return { status: 200, data: JSON.stringify({ code: 0, data: { video_model: modelOf(720) } }) };
      }
      return { status: 500 };
    });
    const { official } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, true));
    const info = await official.info(BEHAVIOR_EP);
    eq(info.tiers[0].height, 720, "video_tab 空正文后回落到单集 POST 的 720P");
    eq(tabCalls, 5, "空正文在主链容忍 4 发（换身份×2 + V5 GET×2），上游 currentAppTab 再打 1 发");
    eq(currentAppCalls, 1, "video_tab 空正文后仍会打单集 POST");
    eq(official.stats.currentAppTabFailed, 1, "video_tab 失败计入 currentAppTabFailed");
    // 关键不变量：空正文只废身份、不写全局冷却 —— 冷却会把唯一能用的 player 签名通道冻住。
    eq(official.stats.cooldown.active, false, "video_tab 空正文不进入全局冷却");
  }

  // 2) SDK 失败后 currentApp 兜底；两次取址复用同一身份（P1 注册风暴）。
  {
    const sdkCalls = [];
    let currentAppCalls = 0;
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        return { status: 200, data: JSON.stringify({ code: 0, data: { video_model: modelOf(720) } }) };
      }
      return { status: 500 };
    });
    const { official, registers } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, true));
    const first = await official.info(BEHAVIOR_EP);
    eq(first.tiers[0].height, 720, "SDK 失败后 currentApp 返回 720P");
    eq(currentAppCalls, 1, "SDK 失败后 currentApp 只打一次");
    eq(registers(), 1, "首次取址注册一次设备身份");
    official.invalidate(BEHAVIOR_EP);
    const second = await official.info(BEHAVIOR_EP);
    eq(second.tiers[0].height, 720, "第二次取址仍返回 720P");
    eq(currentAppCalls, 2, "第二次取址再打一次 currentApp");
    eq(registers(), 1, "60 秒内复用同一身份，不再注册（P1 修复）");
  }

  // 3) currentApp 403 后进入冷却，第二次 fetch 在冷却期内跳过（P0-2 冷却）。
  {
    const sdkCalls = [];
    let currentAppCalls = 0;
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        return { status: 403 };
      }
      return { status: 500 };
    });
    const { official } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, true));
    const first = await rejected(official.info(BEHAVIOR_EP));
    ok(first instanceof Error, "currentApp 403 时首次取址失败");
    eq(official.stats.currentAppRisk, 1, "403 计入 currentAppRisk");
    official.invalidate(BEHAVIOR_EP);
    const second = await rejected(official.info(BEHAVIOR_EP));
    ok(second && /冷却/.test(String(second.message)), "冷却期内第二次取址直接报冷却，不再打 currentApp");
    eq(currentAppCalls, 1, "冷却期内 currentApp 没有被再次调用（P0-2 修复）");
    ok(official.stats.currentAppSkipped >= 1, "冷却期跳过计入 currentAppSkipped");
  }

  // 4) first 模式同一次 fetch 只打一次 currentApp（P1 重复尝试）。
  {
    const sdkCalls = [];
    let currentAppCalls = 0;
    process.env.HONGGUO_CURRENT_APP = "first";
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        return { status: 403 };
      }
      return { status: 500 };
    });
    const { official } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, true));
    const error = await rejected(official.info(BEHAVIOR_EP));
    ok(error instanceof Error, "first 模式 currentApp 失败后继续降级并最终失败");
    eq(currentAppCalls, 1, "first 模式同一次 fetch 只打一次 currentApp（P1 修复）");
    process.env.HONGGUO_CURRENT_APP = "1";
  }

  // 5) 主机网络错误时回退下一 host（P1 host 回退）。
  {
    const sdkCalls = [];
    let currentAppCalls = 0;
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        if (url.includes("bad.example")) throw new Error("ECONNRESET");
        return { status: 200, data: JSON.stringify({ code: 0, data: { video_model: modelOf(720) } }) };
      }
      return { status: 500 };
    });
    const { official } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, true));
    const info = await official.info(BEHAVIOR_EP, { currentAppHosts: ["bad.example", "good.example"] });
    eq(info.tiers[0].height, 720, "首个 host 网络错误后回退到第二个 host 并成功");
    eq(currentAppCalls, 2, "host 回退只打两次 currentApp（坏 host + 好 host）");
  }

  // 6) data.video_model 为空对象时回退 data['1004'][epId]（P2 兼容修复）。
  {
    const sdkCalls = [];
    let currentAppCalls = 0;
    useAdapter((config) => {
      const url = String(config.url || "");
      if (url.includes("/preload/v1")) return { status: 500 };
      if (url.includes("/novel/player/video_model/v1/")) {
        currentAppCalls += 1;
        return {
          status: 200,
          data: JSON.stringify({ code: 0, data: { video_model: {}, "1004": { [BEHAVIOR_EP]: { video_model: modelOf(720) } } } }),
        };
      }
      return { status: 500 };
    });
    const { official } = makeOfficial(fakeSdk(modelOf(1080), sdkCalls, true));
    const info = await official.info(BEHAVIOR_EP);
    eq(info.tiers[0].height, 720, "video_model 为空对象时回退 1004 条目并返回 720P");
    eq(currentAppCalls, 1, "空对象回退只打一次 currentApp");
  }
} finally {
  axios.defaults.adapter = originalAdapter;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

// ------------------------------------------------------------ 轻量热更新（OTA）

section("OTA 补丁路径白名单");

ok(isAllowedPath("web/app.js"), "web 下的 js 允许热更");
ok(isAllowedPath("web/style.css"), "web 下的 css 允许热更");
ok(isAllowedPath("server/http.mjs"), "server 根的 mjs 允许热更");
ok(isAllowedPath("server/vendor/hongguo.cjs"), "server/vendor 的 cjs 允许热更");
ok(isAllowedPath("server/sources/builtin/x.js"), "server/sources 下的脚本允许热更");
ok(!isAllowedPath("server/updater.mjs"), "bootstrap：updater.mjs 不允许热更");
ok(!isAllowedPath("server/start.mjs"), "bootstrap：start.mjs 不允许热更");
ok(!isAllowedPath("server/package.json"), "package.json 不允许热更");
ok(!isAllowedPath("server/pnpm-lock.yaml"), "lockfile 不允许热更");
ok(!isAllowedPath("server/node_modules/a.js"), "node_modules 不允许热更");
ok(!isAllowedPath("../web/app.js"), "路径穿越被拒绝");
ok(!isAllowedPath("/etc/passwd"), "绝对路径被拒绝");
ok(!isAllowedPath("web/../server/http.mjs"), "内嵌 .. 被拒绝");
ok(!isAllowedPath("data/state.json"), "data 目录不允许热更");
ok(!isAllowedPath("README.md"), "仓库根文件不允许热更");
ok(!isAllowedPath("server/README.md"), "server 根的非代码文件不允许热更");
ok(!isAllowedPath("server/sdk-playback/resolve_cli.py"), "#32 OTA 清单维持旧白名单，SDK Python 不进入热更");
ok(!isAllowedPath("server/sdk-playback/phone_account/vendor/XGorgon.py"), "#32 OTA 清单不携带 SDK 子目录 Python 模块");
ok(!isAllowedPath("server/sdk-playback/phone_account/medusa_wire_tables.json"), "#32 OTA 清单不携带 SDK Python 线协议表");
ok(!isAllowedPath("server/sdk-playback/NOTICE.md"), "#32 OTA 清单不携带 SDK Python 来源说明");

section("OTA 版本比较与设置归一化");

eq(compareVersions("0.14.42", "0.14.41"), 1, "补丁版本递增");
eq(compareVersions("0.14.41", "0.14.42"), -1, "补丁版本递减");
eq(compareVersions("0.15.0", "0.14.99"), 1, "次版本更高");
eq(compareVersions("1.0.0", "1.0.0"), 0, "同版本相等");
// 预发布后缀（-beta）当前按额外数字段视为更新；发布补丁只用纯 x.y.z，这里锁住既有行为。
eq(compareVersions("0.14.42-beta", "0.14.42"), 1, "带后缀按数字段比较");
ok(isNewer("0.14.42", "0.14.41"), "isNewer 判定新版本");
ok(!isNewer("0.14.41", "0.14.41"), "isNewer 相同版本为 false");

{
  const s1 = normalizeSettings({}, { mode: "notify", line: "auto", checkIntervalMinutes: 360 });
  eq(s1.mode, "notify", "默认策略为仅通知（不自动更新）");
  eq(s1.line, "auto", "默认线路为自动优选");
  eq(s1.windowStart, 3, "默认闲时窗口起点 03:00");
  eq(s1.windowEnd, 6, "默认闲时窗口终点 06:00");
  throwsWith(() => normalizeSettings({ mode: "bogus" }, s1), /策略/, "非法策略被拒绝");
  throwsWith(() => normalizeSettings({ line: "nope" }, s1), /线路/, "非法线路被拒绝");
  throwsWith(() => normalizeSettings({ checkIntervalMinutes: 5 }, s1), /间隔/, "低于下限的检查间隔被拒绝");
  throwsWith(() => normalizeSettings({ windowStart: 24 }, s1), /时段/, "非法闲时时段被拒绝");
  const s3 = normalizeSettings({ mode: "idle", line: "mirror", checkIntervalMinutes: 60, windowStart: 1, windowEnd: 4 }, s1);
  eq(s3.mode, "idle", "合法策略被接受");
  eq(s3.line, "mirror", "合法线路被接受");
  eq(s3.checkIntervalMinutes, 60, "合法检查间隔被接受");
  eq(s3.windowStart, 1, "闲时起点被接受");
  eq(s3.windowEnd, 4, "闲时终点被接受");
  eq(s1.mode, "notify", "归一化不会改动传入的默认对象");
}

section("OTA 补丁包打包与解包");

{
  const files = [
    { path: "web/a.js", data: Buffer.from("console.log('a');") },
    { path: "server/b.mjs", data: Buffer.from("export const b = 1;") },
  ];
  const gz = buildTarGz(files, { mtime: 1700000000 });
  ok(gz.length > 0, "buildTarGz 产出非空");
  const back = extractTarGz(gz);
  eq(back.size, 2, "解包得到 2 个文件");
  eq(back.get("web/a.js").toString("utf8"), "console.log('a');", "解包内容与打包一致");
  eq(back.get("server/b.mjs").toString("utf8"), "export const b = 1;", "第二个文件内容一致");
  throwsWith(() => buildTarGz([{ path: "../evil.js", data: Buffer.from("x") }]), /不允许的路径/, "打包拒绝穿越路径");
  throwsWith(() => buildTarGz([{ path: "server/updater.mjs", data: Buffer.from("x") }]), /不允许的路径/, "打包拒绝 bootstrap 文件");
  const sdk = { path: "server/sdk-playback/resolve_cli.py", data: Buffer.from("print('sdk')\n") };
  throwsWith(() => buildTarGz([sdk], { mtime: 1700000000 }), /不允许的路径/, "#32 OTA 补丁保持旧校验白名单，不携带 SDK Python 文件");
}

{
  // 手搓一个符号链接条目：解包必须拒绝，避免补丁包覆盖任意路径。
  const header = Buffer.alloc(512, 0);
  header.write("evil", 0, 100, "utf8");
  header.write("0000777\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write("00000000000\0", 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write("2", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  const gz = zlib.gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
  throwsWith(() => extractTarGz(gz), /普通文件/, "解包拒绝符号链接条目");
}

section("OTA 更新清单校验");

{
  const good = {
    schema: 1,
    app: "hongguo-web",
    version: "0.14.42",
    archive: { name: "patch.tar.gz", sha256: "a".repeat(64), size: 100 },
    files: [{ path: "web/app.js", sha256: "b".repeat(64), size: 10 }],
  };
  const parsed = validateManifest(good);
  eq(parsed.version, "0.14.42", "合法清单被接受");
  eq(parsed.files.length, 1, "清单文件数正确");
  throwsWith(() => validateManifest({ ...good, schema: 2 }), /清单版本/, "拒绝未知 schema");
  throwsWith(() => validateManifest({ ...good, app: "other" }), /不属于/, "拒绝其它应用的清单");
  throwsWith(() => validateManifest({ ...good, version: "a/../b" }), /版本号/, "拒绝非法版本号");
  throwsWith(() => validateManifest({ ...good, archive: { ...good.archive, sha256: "zz" } }), /sha256/, "拒绝非法包 sha256");
  throwsWith(() => validateManifest({ ...good, files: [{ path: "server/updater.mjs", sha256: "b".repeat(64), size: 1 }] }), /不允许的路径/, "拒绝 bootstrap 文件");
  throwsWith(() => validateManifest({ ...good, files: [{ path: "web/../server/http.mjs", sha256: "b".repeat(64), size: 1 }] }), /不允许的路径/, "拒绝穿越路径");
  throwsWith(() => validateManifest({ ...good, files: [] }), /文件列表/, "拒绝空文件列表");
}

section("OTA GitHub 网页线路（API 403 限流兜底）");

{
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-ota-web-"));
  const appRoot = path.join(tmp, "app");
  fs.mkdirSync(path.join(appRoot, "web"), { recursive: true });
  fs.writeFileSync(path.join(appRoot, "web", "app.js"), "console.log('old');");
  const nextSource = "console.log('new');";
  const nextBuf = Buffer.from(nextSource);
  const gz = buildTarGz([{ path: "web/app.js", data: nextBuf }], { mtime: 1700000000 });
  const manifest = {
    schema: 1,
    app: "hongguo-web",
    version: "0.15.0",
    releasedAt: "2026-12-01T00:00:00Z",
    archive: { name: "patch.tar.gz", sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length },
    files: [{ path: "web/app.js", sha256: crypto.createHash("sha256").update(nextBuf).digest("hex"), size: nextBuf.length }],
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest));
  const repo = "kid941005/hongguo-web";
  const host = "https://github.com/" + repo;
  let apiCalls = 0;
  const logs = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u === host + "/releases/latest") return new Response(null, { status: 302, headers: { location: host + "/releases/tag/v0.15.0" } });
    if (u === host + "/releases/download/v0.15.0/update-manifest.json") return new Response(manifestBuf, { status: 200 });
    if (u === host + "/releases/download/v0.15.0/patch.tar.gz") return new Response(gz, { status: 200 });
    if (u.startsWith("https://api.github.com/")) {
      apiCalls += 1;
      return new Response("{\"message\":\"API rate limit exceeded\"}", { status: 403 });
    }
    throw new Error("unexpected url " + u);
  };
  const updater = createUpdater({
    appRoot,
    dataDir: path.join(appRoot, "data"),
    baseVersion: "0.14.0",
    logger: (line) => logs.push(line),
    env: { UPDATE_REPO: repo, UPDATE_ALLOW_UNSIGNED: "1" },
    restart: () => {},
    fetchImpl,
  });
  const checked = await updater.check({ force: true });
  eq(checked.latest && checked.latest.version, "0.15.0", "网页线路解析到最新版本");
  ok(checked.available, "网页线路判定有新版本");
  eq(apiCalls, 0, "网页线路成功时不消耗 GitHub API 配额");
  ok(logs.some((line) => line.includes('"event":"ota_release_resolved"') && line.includes('"via":"web"')), "日志记录网页线路解析成功");
  updater.startApply();
  let state = updater.status();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !["restart_required", "restarting", "error", "idle"].includes(state.job.phase)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    state = updater.status();
  }
  if (state.job.phase !== "error") state = updater.status();
  eq(state.job.error, "", "网页线路应用补丁无错误");
  eq(fs.readFileSync(path.join(appRoot, "web", "app.js"), "utf8"), nextSource, "网页线路下载并应用补丁");

  let bothError = null;
  const badFetch = async (url) => {
    const u = String(url);
    if (u === host + "/releases/latest") throw new Error("Connect Timeout Error");
    if (u.startsWith("https://api.github.com/")) return new Response("{}", { status: 403 });
    throw new Error("unexpected url " + u);
  };
  const appRoot2 = path.join(tmp, "app2");
  fs.mkdirSync(path.join(appRoot2, "web"), { recursive: true });
  const updater2 = createUpdater({
    appRoot: appRoot2,
    dataDir: path.join(appRoot2, "data"),
    baseVersion: "0.14.0",
    logger: () => {},
    env: { UPDATE_REPO: repo, UPDATE_ALLOW_UNSIGNED: "1" },
    restart: () => {},
    fetchImpl: badFetch,
  });
  try { await updater2.check({ force: true }); } catch (error) { bothError = error; }
  ok(bothError && /网页线路也失败/.test(bothError.message), "两条线路都失败时错误包含网页线路原因");
  ok(bothError && /限流/.test(bothError.message), "GitHub API 403 错误提示限流与 Token");
  await fsp.rm(tmp, { recursive: true, force: true });
}

section("OTA 直接启动兜底");
const indexSource = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
ok(indexSource.includes('path.join(ROOT, "server", "start.mjs")'), "index.mjs 直接启动时转交 start.mjs");
ok(indexSource.includes("updater.commitsReadyAt") && indexSource.includes("updater.markHealthy()") && indexSource.includes("updater.check({ force: true })"), "index.mjs 对新引导走 readyAt、对旧镜像 bootstrap 监听后立即确认生效并复查可用状态");
{
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-ota-cap-"));
  const probe = createUpdater({ appRoot: tmp, dataDir: path.join(tmp, "data"), baseVersion: "0.17.3", logger: () => {}, restart: () => {}, fetchImpl: async () => { throw new Error("offline"); } });
  eq(probe.commitsReadyAt, true, "新 updater 声明支持 readyAt 确认，供运行层区分旧 bootstrap");
  await fsp.rm(tmp, { recursive: true, force: true });
}
section("OTA 公共镜像兜底与严格线路（v0.17.4 回归）");

{
  const repo = "example/hongguo-web";
  const official = "https://github.com/" + repo;
  const alias = official + "/releases/latest/download/update-manifest.json";
  const prefixes = ["https://gh-proxy.com/", "https://gh-proxy.org/", "https://ghproxy.imciel.com/"];
  const nextSource = "console.log('new');";
  const nextBuf = Buffer.from(nextSource);
  const gz = buildTarGz([{ path: "web/app.js", data: nextBuf }], { mtime: 1700000000 });
  const archiveName = "hongguo-web-patch-0.17.5.tar.gz";
  const manifestBuf = Buffer.from(JSON.stringify({
    schema: 1, app: "hongguo-web", version: "0.17.5", releasedAt: "2026-12-16T00:00:00Z",
    archive: { name: archiveName, sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length },
    files: [{ path: "web/app.js", sha256: crypto.createHash("sha256").update(nextBuf).digest("hex"), size: nextBuf.length }],
  }));
  const archiveUrl = official + "/releases/download/v0.17.5/" + archiveName;
  const makeApp = async (tag) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-ota-mirror-" + tag + "-"));
    const root = path.join(tmp, "app");
    fs.mkdirSync(path.join(root, "web"), { recursive: true });
    fs.writeFileSync(path.join(root, "web", "app.js"), "console.log('old');");
    return { tmp, root };
  };
  const makeUpdater = (root, fetchImpl, env = {}) => createUpdater({
    appRoot: root, dataDir: path.join(root, "data"), baseVersion: "0.17.4", logger: () => {}, restart: () => {}, fetchImpl,
    env: { UPDATE_REPO: repo, UPDATE_RESTART: "0", UPDATE_ALLOW_UNSIGNED: "1", UPDATE_PUBLIC_MIRRORS: "1", ...env },
  });

  // 自动优选：官方网页失败、API 403。第一面镜像清单 502；第二面清单成功但归档校验失败；第三面归档成功。
  {
    const { tmp, root } = await makeApp("auto");
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (url === official + "/releases/latest") throw new Error("Connect Timeout Error");
      if (url === "https://api.github.com/repos/" + repo + "/releases/latest") return new Response("{}", { status: 403 });
      if (url === prefixes[0] + alias) return new Response("bad gateway", { status: 502 });
      if (url === prefixes[1] + alias) return new Response(manifestBuf, { status: 200 });
      if (url === archiveUrl) throw new Error("official archive timeout");
      if (url === prefixes[0] + archiveUrl) return new Response(Buffer.alloc(gz.length, 0), { status: 200 });
      if (url === prefixes[1] + archiveUrl) return new Response(gz, { status: 200 });
      throw new Error("unexpected url " + url);
    };
    const updater = makeUpdater(root, fetchImpl);
    let checked = null; let failure = null;
    try { checked = await updater.check({ force: true }); await updater.applyNow(); } catch (error) { failure = error; }
    eq(failure, null, "官方双线路失败后公共镜像可完成检查与应用", failure && failure.message);
    eq(checked && checked.latest && checked.latest.version, "0.17.5", "公共镜像读取到最新版本");
    eq(fs.readFileSync(path.join(root, "web", "app.js"), "utf8"), nextSource, "公共镜像归档校验通过后写入新版本");
    ok(calls.indexOf(archiveUrl) > 0 && calls.indexOf(prefixes[0] + archiveUrl) > calls.indexOf(archiveUrl) && calls.indexOf(prefixes[1] + archiveUrl) > calls.indexOf(prefixes[0] + archiveUrl), "官方归档优先，再依次尝试公共镜像");
    ok(calls.includes(prefixes[0] + alias) && calls.includes(prefixes[1] + alias), "清单逐个回退公共镜像");
    eq(updater.status().job.error, "", "回退成功后任务无残留错误");
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  // 镜像加速（未配自定义镜像）：不请求官方，直接使用内置公共镜像的 latest/download 别名。
  {
    const { tmp, root } = await makeApp("mirror");
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (url === prefixes[0] + alias) return new Response(manifestBuf, { status: 200 });
      if (url === prefixes[0] + archiveUrl) return new Response(gz, { status: 200 });
      throw new Error("unexpected url " + url);
    };
    const updater = makeUpdater(root, fetchImpl);
    updater.updateSettings({ line: "mirror" });
    let failure = null;
    try { await updater.check({ force: true }); await updater.applyNow(); } catch (error) { failure = error; }
    eq(failure, null, "镜像加速仅用公共镜像完成更新", failure && failure.message);
    ok(calls.length === 2 && calls[0] === prefixes[0] + alias && calls[1] === prefixes[0] + archiveUrl, "镜像加速清单与归档均不走官方");
    ok(updater.status().mirror && updater.status().mirrorPublic, "显式启用后公共镜像在状态中可见");
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  // GitHub 直连：即使官方失败也不触碰任何代理；关闭公共镜像后自动优选同样不碰代理。
  {
    const { tmp, root } = await makeApp("strict");
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (url === official + "/releases/latest") throw new Error("Connect Timeout Error");
      if (url === "https://api.github.com/repos/" + repo + "/releases/latest") return new Response("{}", { status: 403 });
      throw new Error("unexpected url " + url);
    };
    const updater = makeUpdater(root, fetchImpl);
    updater.updateSettings({ line: "github" });
    let error = null;
    try { await updater.check({ force: true }); } catch (e) { error = e; }
    ok(error && /网页线路也失败/.test(error.message) && /限流/.test(error.message), "GitHub 直连失败时保留官方双线路错误原因");
    ok(calls.length === 2 && calls.every((url) => /^https:\/\/(github\.com|api\.github\.com)\//.test(url)), "GitHub 直连不尝试公共镜像");
    const off = makeUpdater(root, fetchImpl, { UPDATE_PUBLIC_MIRRORS: "0" });
    eq(off.status().mirror, false, "UPDATE_PUBLIC_MIRRORS=0 时镜像不可用");
    calls.length = 0; error = null;
    try { await off.check({ force: true }); } catch (e) { error = e; }
    ok(error && !/公共镜像/.test(error.message) && calls.length === 2, "关闭公共镜像后自动优选不回退代理");
    off.updateSettings({ line: "mirror" });
    error = null;
    try { await off.check({ force: true }); } catch (e) { error = e; }
    ok(error && error.code === "UPDATE_NO_MIRROR", "关闭公共镜像且未配自定义镜像时镜像加速明确报错");
    eq(calls.length, 2, "明确报错前不发起额外网络请求");
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  // 自建前缀镜像：官方清单给出 tag 后优先走自定义 {tag}/{asset}，不重复拼接归档名。
  {
    const { tmp, root } = await makeApp("custom-tag");
    const customArchive = "https://mirror.example/v0.17.5/" + archiveName;
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (url === official + "/releases/latest") return new Response(null, { status: 302, headers: { location: official + "/releases/tag/v0.17.5" } });
      if (url === official + "/releases/download/v0.17.5/update-manifest.json") return new Response(manifestBuf, { status: 200 });
      if (url === archiveUrl) throw new Error("official archive unavailable");
      if (url === customArchive) return new Response(gz, { status: 200 });
      throw new Error("unexpected url " + url);
    };
    const updater = makeUpdater(root, fetchImpl, { UPDATE_MIRROR_URL: "https://mirror.example/{tag}/{asset}", UPDATE_PUBLIC_MIRRORS: "0" });
    let failure = null;
    try { await updater.check({ force: true }); await updater.applyNow(); } catch (error) { failure = error; }
    eq(failure, null, "自定义 {tag}/{asset} 镜像可用", failure && failure.message);
    ok(calls.includes(customArchive) && !calls.some((url) => prefixes.some((prefix) => url.startsWith(prefix))), "自建镜像模板只拼一次资产名且不调用公共镜像");
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  // 自建 {url} 镜像 + 镜像加速：清单、归档都只走自建地址。
  {
    const { tmp, root } = await makeApp("custom-url");
    const customAlias = "https://mirror.example/" + alias;
    const customArchive = "https://mirror.example/" + archiveUrl;
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (url === customAlias) return new Response(manifestBuf, { status: 200 });
      if (url === customArchive) return new Response(gz, { status: 200 });
      throw new Error("unexpected url " + url);
    };
    const updater = makeUpdater(root, fetchImpl, { UPDATE_MIRROR_URL: "https://mirror.example/{url}", UPDATE_PUBLIC_MIRRORS: "0" });
    updater.updateSettings({ line: "mirror" });
    let failure = null;
    try { await updater.check({ force: true }); await updater.applyNow(); } catch (error) { failure = error; }
    eq(failure, null, "自定义 {url} 镜像可独立完成清单与归档更新", failure && failure.message);
    ok(calls.length === 2 && calls[0] === customAlias && calls[1] === customArchive, "镜像加速优先且仅使用自建镜像");
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

section("OTA 清单发布者签名与安全默认值（P0-02）");

{
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-ota-sig-"));
  const root = path.join(tmp, "app");
  fs.mkdirSync(path.join(root, "web"), { recursive: true });
  fs.writeFileSync(path.join(root, "web", "app.js"), "old");
  const buf = Buffer.from("console.log('new');");
  const gz = buildTarGz([{ path: "web/app.js", data: buf }], { mtime: 1700000000 });
  const base = { schema: 1, app: "hongguo-web", version: "0.18.0", releasedAt: "2026-12-17T00:00:00Z",
    archive: { name: "hongguo-web-patch-0.18.0.tar.gz", sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length },
    files: [{ path: "web/app.js", sha256: crypto.createHash("sha256").update(buf).digest("hex"), size: buf.length }] };
  const signed = signManifest(base, privatePem);
  eq(verifyManifestSignature(signed, publicPem), true, "发布者私钥签名的清单通过内置验签");
  throwsWith(() => verifyManifestSignature({ ...signed, version: "0.18.1" }, publicPem), /签名校验失败/, "清单版本被篡改后验签失败");
  throwsWith(() => verifyManifestSignature({ ...base }, publicPem), /缺少发布者签名/, "未签名清单不能被验签");
  const repo = "kid941005/hongguo-web";
  const official = "https://github.com/" + repo;
  const alias = official + "/releases/latest/download/update-manifest.json";
  const archiveUrl = official + "/releases/download/v0.18.0/" + base.archive.name;
  const make = (fetchImpl, env = {}, pub = publicPem) => createUpdater({ appRoot: root, dataDir: path.join(root, "data"), baseVersion: "0.17.4", logger: () => {}, restart: () => {}, fetchImpl,
    publicKey: pub, env: { UPDATE_REPO: repo, UPDATE_RESTART: "0", ...env } });
  let offlineCalls = 0;
  const offline = make(async () => { offlineCalls++; throw new Error("offline"); });
  eq(offline.status().mirrorPublic, false, "公共镜像默认关闭，不再无签名信任第三方代理");
  eq(offline.status().mirror, false, "默认不启用任何镜像线路");
  let offErr = null; try { await offline.check({ force: true }); } catch (e) { offErr = e; }
  ok(offErr && offlineCalls === 2, "默认只请求官方网页与 API，两条均失败也不回退公共镜像");

  const unsignedCalls = [];
  const unsignedUpdater = make(async (url) => { unsignedCalls.push(String(url)); if (url === "https://gh-proxy.com/" + alias) return new Response(JSON.stringify(base), { status: 200 }); if (url === official + "/releases/latest" || String(url).includes("api.github.com")) throw new Error("offline"); throw new Error("unexpected " + url); }, { UPDATE_PUBLIC_MIRRORS: "1" });
  let unsignedErr = null; try { await unsignedUpdater.check({ force: true }); } catch (e) { unsignedErr = e; }
  ok(unsignedErr && /缺少发布者签名/.test(unsignedErr.message), "显式开启公共镜像后仍拒绝未签名或被替换的清单");

  const calls = [];
  const good = make(async (url) => {
    calls.push(String(url));
    if (url === official + "/releases/latest") throw new Error("Connect Timeout Error");
    if (String(url).includes("api.github.com")) return new Response("{}", { status: 403 });
    if (url === "https://gh-proxy.com/" + alias) return new Response(JSON.stringify(signed), { status: 200 });
    if (url === archiveUrl) return new Response(gz, { status: 200 });
    throw new Error("unexpected " + url);
  }, { UPDATE_PUBLIC_MIRRORS: "1" });
  let fail = null; try { await good.check({ force: true }); await good.applyNow(); } catch (e) { fail = e; }
  eq(fail, null, "显式开启后，带有效 Ed25519 签名的公共镜像清单可升级", fail && fail.message);
  eq(fs.readFileSync(path.join(root, "web", "app.js"), "utf8"), "console.log('new');", "验签通过后才下载并应用归档");
  await fsp.rm(tmp, { recursive: true, force: true });
}

section("OTA 并发互斥与单写者令牌（P1-01）");

{
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-ota-race-"));
  const root = path.join(tmp, "app");
  fs.mkdirSync(path.join(root, "web"), { recursive: true });
  fs.writeFileSync(path.join(root, "web", "app.js"), "console.log('old');");
  const nextBuf = Buffer.from("console.log('new');");
  const gz = buildTarGz([{ path: "web/app.js", data: nextBuf }], { mtime: 1700000000 });
  const manifest = { schema: 1, app: "hongguo-web", version: "0.18.0", releasedAt: "2026-12-17T00:00:00Z",
    archive: { name: "hongguo-web-patch-0.18.0.tar.gz", sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length },
    files: [{ path: "web/app.js", sha256: crypto.createHash("sha256").update(nextBuf).digest("hex"), size: nextBuf.length }] };
  const repo = "kid941005/hongguo-web";
  const official = "https://github.com/" + repo;
  let unblockResolve; const resolveGate = new Promise((r) => { unblockResolve = r; });
  let unblockArchive; const archiveGate = new Promise((r) => { unblockArchive = r; });
  let resolveCalls = 0; let archiveCalls = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u === official + "/releases/latest") { resolveCalls++; await resolveGate; return new Response(null, { status: 302, headers: { location: official + "/releases/tag/v0.18.0" } }); }
    if (u === official + "/releases/download/v0.18.0/update-manifest.json") return new Response(JSON.stringify(manifest), { status: 200 });
    if (u === official + "/releases/download/v0.18.0/" + manifest.archive.name) { archiveCalls++; await archiveGate; return new Response(gz, { status: 200 }); }
    throw new Error("unexpected url " + u);
  };
  let clock = Date.now();
  const updater = createUpdater({ appRoot: root, dataDir: path.join(root, "data"), baseVersion: "0.17.4", logger: () => {}, restart: () => {}, fetchImpl, now: () => clock,
    env: { UPDATE_REPO: repo, UPDATE_RESTART: "0", UPDATE_ALLOW_UNSIGNED: "1" } });
  const first = updater.check({ force: true });
  let e = null; try { await updater.check({ force: true }); } catch (x) { e = x; }
  eq(e && e.code, "UPDATE_BUSY", "检查进行中第二次检查被互斥拒绝");
  e = null; try { updater.startApply(); } catch (x) { e = x; }
  eq(e && e.code, "UPDATE_BUSY", "检查未完成时不能抢先开始应用");
  eq(updater.job.phase, "checking", "被拒绝的请求不会覆盖正在执行的检查阶段");
  eq(resolveCalls, 1, "并发检查只发出一次发布查询");
  unblockResolve();
  const checked = await first;
  eq(checked.available, true, "首个检查正常完成并发现新版本");

  updater.updateSettings({ mode: "notify" });
  clock += 24 * 60 * 60 * 1000;
  const tickPromise = updater.tick(); // 自动检查正在等待网络
  await updater.tick(); // 第二次调度因 in-flight latch 直接返回
  eq(resolveCalls, 2, "调度 tick 重入被 in-flight 闭锁拦截，不重复查询");
  unblockResolve();
  await tickPromise; // 等 tick 退出；notify 模式不自动应用，但 release 已缓存
  updater.startApply();
  eq(updater.job.phase, "downloading", "应用令牌同步领取后立即进入下载阶段");
  eq(archiveCalls, 1, "首次应用只启动一个下载");
  e = null; try { updater.startApply(); } catch (x) { e = x; }
  eq(e && e.code, "UPDATE_BUSY", "下载中第二次 startApply 被互斥拒绝");
  e = null; try { await updater.applyNow(); } catch (x) { e = x; }
  eq(e && e.code, "UPDATE_BUSY", "下载中直接调用 applyNow 被互斥拒绝");
  e = null; try { await updater.check({ force: true }); } catch (x) { e = x; }
  eq(e && e.code, "UPDATE_BUSY", "应用期间 check 不能覆盖 job 或 release");
  e = null; try { await updater.restoreFactory("FACTORY_RESET"); } catch (x) { e = x; }
  eq(e && e.code, "UPDATE_BUSY", "应用期间 restoreFactory 被互斥拒绝");
  eq(archiveCalls, 1, "所有被拒绝的操作没有触发额外下载");
  unblockArchive();
  let state = updater.status();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !["restart_required", "restarting", "error"].includes(state.job.phase)) { await new Promise((r) => setTimeout(r, 20)); state = updater.status(); }
  eq(state.job.error, "", "首个应用在竞争者全部被拒绝后完整成功");
  eq(fs.readFileSync(path.join(root, "web", "app.js"), "utf8"), "console.log('new');", "并发拒绝未破坏补丁写入结果");
  eq(archiveCalls, 1, "下载全程只有一次归档请求");
  await fsp.rm(tmp, { recursive: true, force: true });
}

section("下载模块接线");

{
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-dl-"));
  const fakeCatalog = {
    detail: async (source, id) => {
      if (id === "empty") return { source, id, title: "空", builtin: true, episodes: [] };
      return {
        source,
        id,
        title: "测试剧",
        builtin: true,
        lines: [{ flag: "hg", episodes: [{ id: "1", name: "第 1 集" }] }],
        episodes: [{ id: "1", name: "第 1 集" }],
      };
    },
  };
  const manager = createDownloads({
    catalog: fakeCatalog,
    provider: {},
    dataDir: tmpDir,
    ffmpeg: "ffmpeg",
    selfBase: "http://127.0.0.1:1",
    concurrency: 1,
  });
  if (manager.ready && manager.ready.catch) await manager.ready.catch(() => {});
  eq(manager.list().tasks.length, 0, "下载任务初始为空");
  throwsWith(() => manager.get("dl-nope-000000"), /下载任务不存在/, "未知下载任务抛 NOT_FOUND");
  const rejects = async (promise, pattern, name) => {
    try {
      await promise;
      ok(false, name, "没有抛错");
    } catch (error) {
      ok(pattern.test(String(error && error.message)), name, "message=" + (error && error.message));
    }
  };
  await rejects(manager.create({ source: "hongguo", id: "" }), /缺少剧 id/, "拒绝缺少剧 id 的下载");
  await rejects(manager.create({ source: "hongguo", id: "empty" }), /没有可下载的分集/, "拒绝没有分集的剧");
  await rejects(manager.create({ source: "hongguo", id: "x", quality: "4k" }), /清晰度参数无效/, "拒绝非法清晰度");
  await rejects(manager.create({ source: "hongguo", id: "x", mode: "episodes", episodes: [9] }), /超出范围/, "拒绝越界分集序号");
  eq(typeof manager.getSettings, "function", "下载管理器提供目录设置读取");
  eq(typeof manager.setSettings, "function", "下载管理器提供目录设置保存");
  eq(manager.getSettings().subdir, "downloads", "默认保存目录为 downloads");
  await rejects(manager.setSettings({ subdir: "../逃逸" }), /目录名无效/, "拒绝 ../ 逃逸的保存目录");
  const moved = await manager.setSettings({ subdir: "短剧/红果" });
  ok(moved.dir.endsWith("短剧") || moved.dir.endsWith("红果"), "自定义多级保存目录生效", moved.dir);
  eq(manager.getSettings().subdir, "短剧/红果", "保存目录按子路径记录");
  await fsp.rm(tmpDir, { recursive: true, force: true });
}

{
  const httpSource = fs.readFileSync(new URL("./http.mjs", import.meta.url), "utf8");
  ok(/\/api\\\/downloads/.test(httpSource), "HTTP 层注册下载路由");
  ok(httpSource.includes("server.downloads = downloads"), "HTTP 层暴露 downloads 供安全闸门使用");
  const indexSource = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  ok(indexSource.includes("createDownloads"), "index.mjs 创建下载管理器");
  ok(indexSource.includes("downloads.active()"), "OTA 安全闸门计入下载任务");
  const htmlSource = fs.readFileSync(path.join(HERE, "..", "web", "index.html"), "utf8");
  ok(htmlSource.includes('id="downloadModal"'), "详情页下载弹窗存在");
  ok(htmlSource.includes('id="downloadsModal"'), "下载任务面板存在");
  ok(htmlSource.includes('id="dDownload"'), "详情页下载按钮存在");
  const appSource = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
  ok(appSource.includes("function openDownloads"), "前端打开下载面板");
  ok(appSource.includes("function renderDownloads"), "前端渲染下载任务");
  ok(appSource.includes("seq !== dlSeq"), "前端下载列表忽略过期轮询响应");
  ok(appSource.includes("function quickDownloadEp"), "选集聚列表提供单集下载入口");
  ok(appSource.includes("function saveDlSettings"), "下载面板可保存自定义目录");
  ok(htmlSource.includes('id="dlSubdir"'), "下载面板包含保存目录输入框");
  ok(httpSource.includes("api\\/downloads\\/settings"), "HTTP 层提供下载目录设置接口");
}

section("下载目录与追加分集（issue #20）");

{
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-dl20-"));
  const eps = [0, 1, 2].map((i) => ({ id: String(i + 1), name: "第 " + (i + 1) + " 集" }));
  const fakeCatalog = {
    detail: async (source, id) => ({ source, id, title: "测试剧", builtin: true, lines: [{ flag: "hg", episodes: eps }], episodes: eps }),
  };
  // 取流先挂住（模拟「正在下载」），测试里再统一失败，避免未处置的 Promise 打断进程。
  const pendingStreams = [];
  const failing = { on: false };
  const fakeProvider = {
    stream: () => (failing.on ? Promise.reject(new Error("测试主动失败")) : new Promise((_, reject) => { pendingStreams.push(reject); })),
  };
  const failAll = () => {
    failing.on = true;
    while (pendingStreams.length) pendingStreams.shift()(new Error("测试主动失败"));
  };
  const manager = createDownloads({
    catalog: fakeCatalog,
    provider: fakeProvider,
    dataDir: tmpDir,
    ffmpeg: "ffmpeg",
    selfBase: "http://127.0.0.1:1",
    concurrency: 2,
  });
  if (manager.ready && manager.ready.catch) await manager.ready.catch(() => {});
  const settled = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const busy = manager.list().tasks.some((task) => task.status === "running" || task.status === "queued" || task.status === "merging");
      if (!busy) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };
  const first = await manager.create({ source: "hongguo", id: "a", mode: "episodes", episodes: [1] });
  ok(!/-[0-9a-f]{6}$/.test(path.basename(first.dir)), "下载目录默认不带随机后缀", first.dir);
  const appended = await manager.create({ source: "hongguo", id: "a", mode: "episodes", episodes: [2] });
  eq(appended.id, first.id, "同剧下载中追加分集复用同一个任务");
  eq(appended.episodes.length, 2, "追加后任务包含两集");
  eq(appended.episodes.map((ep) => ep.name).join(","), "第 2 集,第 3 集", "追加的分集按序号排列");
  failAll();
  ok(await settled(3000), "取流失败后任务结束");
  const again = await manager.create({ source: "hongguo", id: "a", mode: "episodes", episodes: [0] });
  eq(again.dir, first.dir, "同剧后续任务写回同一目录（不再出现多个后缀目录）");
  ok(again.id !== first.id, "上一任务结束后新建的任务是独立任务");
  const other = await manager.create({ source: "hongguo", id: "b", mode: "episodes", episodes: [0] });
  ok(other.dir !== first.dir, "同名不同剧不共用目录", other.dir);
  ok(/-2$/.test(path.basename(other.dir)), "同名不同剧目录追加 -2", other.dir);
  ok(await settled(3000), "第二批任务结束");
  const keep = path.join(first.dir, "keep.txt");
  await fsp.writeFile(keep, "x").catch(() => {});
  await manager.remove(first.id).catch(() => {});
  ok(fs.existsSync(keep), "删除旧任务不删除同目录下新任务的文件");
  await manager.remove(again.id).catch(() => {});
  ok(!fs.existsSync(first.dir), "目录无其它任务引用时才真正删除");
  await manager.remove(other.id).catch(() => {});
  await fsp.rm(tmpDir, { recursive: true, force: true });
}

{
  const dlSource = fs.readFileSync(new URL("./downloads.mjs", import.meta.url), "utf8");
  ok(dlSource.includes("DOWNLOAD_FOLDER_SUFFIX"), "目录后缀可由 DOWNLOAD_FOLDER_SUFFIX 关闭");
}

section("下载上限按本次已选分集计算（issue #41）");

{
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-dl41-"));
  const makeEpisodes = (count) => Array.from({ length: count }, (_, i) => ({ id: String(i + 1), name: "第 " + (i + 1) + " 集" }));
  const fakeCatalog = {
    detail: async (source, id) => {
      const episodes = makeEpisodes(id === "full" ? 1000 : 2001);
      return { source, id, title: "超长剧", builtin: true, lines: [{ flag: "hg", episodes }], episodes };
    },
  };
  // concurrency=0 让任务只进入队列，验证 createLocked 的判定而不触发真实下载。
  const manager = createDownloads({
    catalog: fakeCatalog,
    provider: {},
    dataDir: tmpDir,
    ffmpeg: "ffmpeg",
    selfBase: "http://127.0.0.1:1",
    concurrency: 0,
  });
  if (manager.ready && manager.ready.catch) await manager.ready.catch(() => {});
  const dlSource = fs.readFileSync(new URL("./downloads.mjs", import.meta.url), "utf8");
  ok(dlSource.includes("process.env.DOWNLOAD_MAX_EPISODES || 2000"), "#41 默认上限提高到覆盖 1000 集以上的短剧");
  ok(!dlSource.includes("detail.episodes.length > MAX_EPISODES"), "#41 不再用整部剧的集数拒绝单集下载");
  const single = await manager.create({ source: "hongguo", id: "single", mode: "episodes", episodes: [0] });
  eq(single.episodes.length, 1, "#41 2001 集短剧可以只下载一集");
  eq(single.merge, false, "#41 单集任务保持不合并");
  const full = await manager.create({ source: "hongguo", id: "full", mode: "all" });
  eq(full.episodes.length, 1000, "#41 1000 集短剧可以新建全集下载任务");
  eq(full.merge, true, "#41 1000 集全集任务保持默认合并");
  let tooMany = null;
  try { await manager.create({ source: "hongguo", id: "too-many", mode: "all" }); } catch (error) { tooMany = error; }
  ok(tooMany && /所选分集超过上限（2000 集）/.test(tooMany.message), "#41 超过上限时拒绝的是实际选择的 2001 集");
  const appendStart = await manager.create({ source: "hongguo", id: "append", mode: "episodes", episodes: Array.from({ length: 2000 }, (_, i) => i) });
  eq(appendStart.episodes.length, 2000, "#41 可以建立恰好 2000 集的活跃任务");
  let appendOver = null;
  try { await manager.create({ source: "hongguo", id: "append", mode: "episodes", episodes: [2000] }); } catch (error) { appendOver = error; }
  ok(appendOver && /任务累计分集超过上限（2000 集）/.test(appendOver.message), "#41 追加分集不能绕过任务累计上限");
  eq(manager.list().tasks.find((task) => task.seriesId === "append").episodes.length, 2000, "#41 被拒绝的追加不改动活跃任务");
  await fsp.rm(tmpDir, { recursive: true, force: true });
}

section("二级面板封面墙、顶部工具栏与关闭方式（issue #42）");

{
  const appSource = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
  const htmlSource = fs.readFileSync(path.join(HERE, "..", "web", "index.html"), "utf8");
  const cssSource = fs.readFileSync(path.join(HERE, "..", "web", "style.css"), "utf8");
  const targets = ["hist", "fav", "follow", "downloads"];
  const names = { hist: "观看历史", fav: "收藏", follow: "追剧", downloads: "下载" };
  eq((htmlSource.match(/class="library-view-btn"/g) || []).length, 8, "#42 四个二级面板都有「列表 / 封面墙」切换");
  for (const name of targets) {
    ok(htmlSource.includes('data-library-target="' + name + '" data-library-view="list"') &&
      htmlSource.includes('data-library-target="' + name + '" data-library-view="wall"'),
      "#42 " + names[name] + "面板的两种视图按钮齐全");
  }
  const tops = [
    ["histModal", "histList", ["btnHistClear", "btnHistClose"]],
    ["favModal", "favList", ["btnFavClose"]],
    ["followModal", "followList", ["btnFollowCheck", "btnFollowClose"]],
    ["downloadsModal", "dlList", ["btnDlRefresh", "btnDlClose"]],
  ];
  for (const entry of tops) {
    const modalAt = htmlSource.indexOf('id="' + entry[0] + '"');
    const listAt = htmlSource.indexOf('id="' + entry[1] + '"', modalAt);
    const toolbarAt = htmlSource.indexOf('class="library-toolbar"', modalAt);
    const allBefore = entry[2].every(function (id) {
      const at = htmlSource.indexOf('id="' + id + '"', modalAt);
      const count = htmlSource.split('id="' + id + '"').length - 1;
      return at > toolbarAt && at < listAt && count === 1;
    });
    ok(modalAt >= 0 && toolbarAt > modalAt && listAt > toolbarAt && allBefore,
      "#42 " + names[entry[0].replace("Modal", "")] + "的工具条和操作按钮位于列表上方且没有重复");
  }
  ok(cssSource.includes(".library-toolbar{position:sticky;top:0"), "#42 工具条使用 sticky 固定在二级面板顶部");
  ok(cssSource.includes(".histlist.wall{display:grid") &&
    cssSource.includes(".histlist.wall .histrow,.histlist.wall .dlrow{display:flex;flex-direction:column"),
    "#42 封面墙用网格重排现有行卡片");
  ok(cssSource.includes(".histlist.wall{grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}"),
    "#42 窄屏封面墙固定两列，避免横向溢出");

  const from = appSource.indexOf("  var LIB_VIEW_KEY = 'hg_library_view';");
  const to = appSource.indexOf("  function renderDownloads(tasks) {", from);
  ok(from > 0 && to > from, "app.js 可定位 #42 视图与弹层关闭代码段");
  const slice = appSource.slice(from, to);
  const makeEl = function () {
    const classes = new Set();
    return {
      attrs: {},
      buttons: [],
      classList: {
        add: function () { for (const c of arguments) classes.add(c); },
        remove: function () { for (const c of arguments) classes.delete(c); },
        contains: function (c) { return classes.has(c); },
        toggle: function (c, force) {
          const on = force === undefined ? !classes.has(c) : !!force;
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
      },
      setAttribute: function (key, value) { this.attrs[key] = String(value); },
      getAttribute: function (key) { return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null; },
      querySelectorAll: function (selector) { return selector === "[data-library-view]" ? this.buttons : []; },
    };
  };
  const modalIds = { hist: "histModal", fav: "favModal", follow: "followModal", downloads: "downloadsModal" };
  const listIds = { hist: "histList", fav: "favList", follow: "followList", downloads: "dlList" };
  const makeRun = function (savedRaw) {
    let stored = savedRaw === undefined || savedRaw === null ? null : String(savedRaw);
    const storage = {
      getItem: function (key) { return key === "hg_library_view" ? stored : null; },
      setItem: function (key, value) { if (key === "hg_library_view") stored = String(value); },
    };
    const els = {};
    const buttons = {};
    for (const name of targets) {
      const modal = makeEl();
      const list = makeEl();
      els[modalIds[name]] = modal;
      els[listIds[name]] = list;
      modal.buttons = [makeEl(), makeEl()];
      modal.buttons[0].setAttribute("data-library-view", "list");
      modal.buttons[1].setAttribute("data-library-view", "wall");
      buttons[name] = modal.buttons;
      modal.classList.add("hidden");
    }
    const closed = [];
    const closeStub = function (name) { return function () { closed.push(name); }; };
    const factory = new Function("$", "localStorage", "closeDownloads", "closeFollows", "closeFavs", "closeHistory",
      slice + "\n return { libraryViewPrefs, libraryViewOf, applyLibraryView, setLibraryView, closeVisibleLibraryModal };");
    const api = factory(
      function (id) { return els[id] || null; },
      storage,
      closeStub("downloads"), closeStub("follow"), closeStub("fav"), closeStub("hist")
    );
    return { api: api, els: els, buttons: buttons, closed: closed, saved: function () { return stored; } };
  };

  const r1 = makeRun(null);
  r1.api.applyLibraryView("hist");
  ok(!r1.els.histList.classList.contains("wall") &&
    r1.buttons.hist[0].classList.contains("active") && r1.buttons.hist[0].getAttribute("aria-pressed") === "true" &&
    !r1.buttons.hist[1].classList.contains("active") && r1.buttons.hist[1].getAttribute("aria-pressed") === "false",
    "#42 默认保持列表，选中态与 aria-pressed 同步");
  r1.api.setLibraryView("hist", "wall");
  ok(r1.els.histList.classList.contains("wall") &&
    r1.buttons.hist[1].classList.contains("active") && r1.buttons.hist[1].getAttribute("aria-pressed") === "true" &&
    !r1.buttons.hist[0].classList.contains("active"),
    "#42 切到封面墙后更新当前面板的网格类和按钮状态");
  ok(!r1.els.favList.classList.contains("wall"), "#42 切换观看历史不会联动其它二级面板");
  eq(JSON.parse(r1.saved()).hist, "wall", "#42 每个面板的选择写入 localStorage");
  const r2 = makeRun(r1.saved());
  r2.api.applyLibraryView("hist");
  r2.api.applyLibraryView("fav");
  ok(r2.els.histList.classList.contains("wall") && !r2.els.favList.classList.contains("wall"),
    "#42 重开后观看历史保持封面墙，未选过的收藏仍为列表");
  r2.api.setLibraryView("fav", "wall");
  eq(Object.keys(JSON.parse(r2.saved())).sort().join(","), "fav,hist", "#42 多个面板的偏好独立保存");

  const r3 = makeRun("{oops");
  eq(r3.api.libraryViewOf("hist"), "list", "#42 损坏的本地偏好回到列表视图，不抛错");
  eq(r3.api.closeVisibleLibraryModal(), false, "#42 四个二级面板都隐藏时 Esc 不消耗");
  r3.els.histModal.classList.remove("hidden");
  eq(r3.api.closeVisibleLibraryModal(), true, "#42 历史面板可见时 Esc 触发关闭");
  eq(r3.closed.join(","), "hist", "#42 Esc 关闭的是当前可见的二级面板");
  r3.els.favModal.classList.remove("hidden");
  r3.api.closeVisibleLibraryModal();
  ok(r3.closed.join(",") === "hist,fav", "#42 收藏面板同样受 Esc 关闭逻辑覆盖");

  ok(appSource.includes("if (e.key === 'Escape' && closeVisibleLibraryModal())") &&
    appSource.includes("e.stopImmediatePropagation();"), "#42 Esc 优先关闭二级弹层，不再连带触发播放器的 Esc");
  const guardAt = appSource.indexOf("    // #42：只有点到四个二级弹层的遮罩留白才关闭");
  const guardEnd = appSource.indexOf("    if (t && t.closest) {", guardAt);
  const backdrop = appSource.slice(guardAt, guardEnd);
  ok(guardAt > 0 && backdrop.includes("t.classList.contains('modal')") &&
    backdrop.includes("t.id === 'histModal'") && backdrop.includes("t.id === 'favModal'") &&
    backdrop.includes("t.id === 'followModal'") && backdrop.includes("t.id === 'downloadsModal'"),
    "#42 点击遮罩留白只关闭四个目标二级弹层，内部控件不误关");
  ok(appSource.includes("document.querySelectorAll('.library-view-btn')") &&
    appSource.includes("setLibraryView(btn.getAttribute('data-library-target'), btn.getAttribute('data-library-view'));"),
    "#42 切换按钮绑定到每个面板各自的持久化视图");
  for (const name of targets) {
    ok(appSource.includes("applyLibraryView('" + name + "')"), "#42 打开" + names[name] + "面板时先应用已保存的视图");
  }
}

section("访问口令保护整站（issue #19）");

{
  // 设了 TOKEN 的部署：陌生人连界面外壳都不该拿到，只回一张登录页；/health 例外供容器健康检查。
  const gateServer = createServer({
    provider: { metrics: () => ({}) },
    sources: { activeId: "builtin", list: () => ({ sources: [{ id: "builtin" }] }) },
    catalog: {},
    webDir: path.join(HERE, "..", "web"),
    token: "s3cret",
    version: "0.0.0",
  });
  await new Promise((resolve) => gateServer.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + gateServer.address().port;
  try {
    const page = await fetch(base + "/");
    const pageHtml = await page.text();
    eq(page.status, 401, "未带口令打开首页返回 401");
    ok(pageHtml.includes("需要访问口令") && !pageHtml.includes("app.js"), "未带口令只给登录页，不加载应用外壳");
    const okPage = await fetch(base + "/?at=s3cret");
    await okPage.text();
    eq(okPage.status, 200, "带正确口令（?at=）可打开首页");
    const badPage = await fetch(base + "/?at=wrong");
    const badHtml = await badPage.text();
    eq(badPage.status, 401, "口令错误时仍是 401");
    ok(badHtml.includes("口令不正确"), "口令错误时登录页给出提示");
    // issue #23：界面必需的静态资源必须匿名可取，否则浏览器拿到的是「无样式 + 卡在加载中」的裸 HTML。
    const css = await fetch(base + "/style.css");
    await css.text();
    eq(css.status, 200, "未带口令也能取到 style.css（否则页面无样式）");
    eq((css.headers.get("content-type") || "").startsWith("text/css"), true, "style.css 以 text/css 返回");
    const js = await fetch(base + "/app.js");
    await js.text();
    eq(js.status, 200, "未带口令也能取到 app.js（否则页面卡在加载中）");
    const vendor = await fetch(base + "/vendor/hls.light.min.js");
    await vendor.text();
    eq(vendor.status, 200, "未带口令也能取到 hls.js");
    const manifest = await fetch(base + "/manifest.webmanifest");
    await manifest.text();
    eq(manifest.status, 200, "未带口令也能取到 manifest.webmanifest");
    const icon = await fetch(base + "/icons/icon-192.png");
    await icon.arrayBuffer();
    eq(icon.status, 200, "未带口令也能取到图标");
    const shell = await fetch(base + "/index.html");
    const shellHtml = await shell.text();
    eq(shell.status, 401, "index.html 仍要口令，外壳不外泄");
    ok(shellHtml.includes("需要访问口令"), "直接要 index.html 同样落到登录页");
    const missing = await fetch(base + "/no-such.css");
    await missing.text();
    eq(missing.status, 404, "放行的静态路径缺文件时是 404，不会退化成登录页");
    const apiRes = await fetch(base + "/api/metrics");
    const apiBody = await apiRes.json();
    eq(apiRes.status, 401, "数据接口未带口令返回 401");
    eq(apiBody.code, "TOKEN_REQUIRED", "数据接口回 TOKEN_REQUIRED 让前端弹口令框");
    const health = await fetch(base + "/health");
    await health.text();
    eq(health.status, 200, "/health 不受口令限制，容器健康检查仍可用");
    const headerPage = await fetch(base + "/", { headers: { authorization: "Bearer s3cret" } });
    await headerPage.text();
    eq(headerPage.status, 200, "带 Authorization 头同样通过整站口令");

    // issue #26/#29：整页导航带不上 Authorization 头，靠前端同步的 cookie 记住口令，
    // 刷新/新标签页才不会被踢回登录页；API 仍不认 cookie。
    const cookiePage = await fetch(base + "/", { headers: { cookie: "hg_access=s3cret" } });
    const cookieHtml = await cookiePage.text();
    eq(cookiePage.status, 200, "带前端同步的访问 cookie 刷新页面仍是 200");
    ok(cookieHtml.includes("app.js"), "带 cookie 直接拿到应用壳（刷新不用再输口令）");
    const cookieIndex = await fetch(base + "/index.html", { headers: { cookie: "hg_access=s3cret" } });
    await cookieIndex.text();
    eq(cookieIndex.status, 200, "index.html 同样认访问 cookie");
    const cookieApi = await fetch(base + "/api/metrics", { headers: { cookie: "hg_access=s3cret" } });
    const cookieApiBody = await cookieApi.json();
    eq(cookieApi.status, 401, "API 不认 cookie，仍必须带 Authorization 或 ?at=");
    eq(cookieApiBody.code, "TOKEN_REQUIRED", "只带 cookie 调接口仍是 TOKEN_REQUIRED");
    const badCookie = await fetch(base + "/", { headers: { cookie: "hg_access=wrong" } });
    const badCookieHtml = await badCookie.text();
    eq(badCookie.status, 401, "错误的访问 cookie 仍被拦下");
    ok(badCookieHtml.includes("visibilitychange"), "登录页会在其它标签页登录后自动探测并恢复");
    const gateAppSrc = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
    ok(gateAppSrc.includes("syncAccessCookie(fromQuery)"), "app.js 读取 ?at= 口令后写入访问 cookie");
    ok(gateAppSrc.includes("syncAccessCookie(tokenCache)"), "app.js 设置/清除口令时同步更新 cookie");
  } finally {
    await new Promise((resolve) => gateServer.close(resolve));
  }
}


section("账号自助删除（issue #35）");

{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "delaccount-"));
  const db = openDb(tmp);
  const store = new UserStore(db);
  const pwKey = "pass" + "word";
  try {
    const a = await store.register("delete_me", "secret1");
    const b = await store.register("keep_me", "secret2");
    eq(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1, "删除账号：连接已启用 foreign_keys 级联");
    for (const u of [a, b]) {
      store.putHistory(u.user.id, { source: "hongguo", id: "1001", title: "记录", epIdx: 1, pos: 12, dur: 100 });
      store.addFavorite(u.user.id, { source: "hongguo", id: "1001", title: "收藏" });
      store.addFollow(u.user.id, { source: "hongguo", id: "1001", title: "追剧" });
      store.setPrefs(u.user.id, { rate: 1.5 });
    }
    let wrong = null;
    try { await store.deleteAccount(a.user.id, "wrong-pass"); } catch (error) { wrong = error; }
    eq(wrong && wrong.code, "UNAUTHORIZED", "删除账号：密码错误被拒绝");
    eq(wrong && wrong.message, "密码不正确", "删除账号：密码错误有明确提示");
    ok(store.auth(a.token) != null, "删除账号：密码错误时令牌仍有效");
    eq(store.listHistory(a.user.id).length, 1, "删除账号：密码错误时观看历史未动");
    eq(store.listFavorites(a.user.id).length, 1, "删除账号：密码错误时收藏未动");
    eq(store.listFollows(a.user.id).length, 1, "删除账号：密码错误时追剧未动");
    eq(store.getPrefs(a.user.id).rate, 1.5, "删除账号：密码错误时播放偏好未动");
    let ghost = null;
    try { await store.deleteAccount(999999, "secret1"); } catch (error) { ghost = error; }
    eq(ghost && ghost.code, "UNAUTHORIZED", "删除账号：不存在的账号被拒绝");

    const deleted = await store.deleteAccount(a.user.id, "secret1");
    eq(deleted.ok, true, "删除账号：正确密码删除成功");
    eq(store.auth(a.token), null, "删除账号：该账号所有旧令牌立即失效");
    eq(store.listHistory(a.user.id).length, 0, "删除账号：服务端观看历史清空");
    eq(store.listFavorites(a.user.id).length, 0, "删除账号：服务端收藏清空");
    eq(store.listFollows(a.user.id).length, 0, "删除账号：服务端追剧清空");
    eq(store.getPrefs(a.user.id).rate, null, "删除账号：服务端播放偏好清空");
    for (const table of ["auth_tokens", "history", "favorites", "follows", "prefs"]) {
      eq(Number(db.prepare("SELECT COUNT(*) AS n FROM " + table + " WHERE user_id = ?").get(a.user.id).n), 0, "删除账号：" + table + " 无残留行");
    }
    eq(Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?").get(a.user.id).n), 0, "删除账号：users 行已删除");
    let relogin = null;
    try { await store.login("delete_me", "secret1"); } catch (error) { relogin = error; }
    eq(relogin && relogin.code, "UNAUTHORIZED", "删除账号：已删账号无法再登录");
    ok(store.auth(b.token) != null && store.auth(b.token).username === "keep_me", "删除账号：另一账号仍可正常登录");
    eq(store.listHistory(b.user.id).length, 1, "删除账号：另一账号观看历史保留");
    eq(store.listFavorites(b.user.id).length, 1, "删除账号：另一账号收藏保留");
    eq(store.listFollows(b.user.id).length, 1, "删除账号：另一账号追剧保留");
    eq(store.getPrefs(b.user.id).rate, 1.5, "删除账号：另一账号播放偏好保留");

    const server = createServer({
      provider: { metrics: () => ({}) },
      sources: { activeId: "builtin", list: () => ({ sources: [{ id: "builtin" }] }) },
      catalog: {}, users: store, webDir: path.join(HERE, "..", "web"), version: "0.0.0", token: "s3cret",
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const headers = { "content-type": "application/json", "x-auth-token": b.token, authorization: "Bearer s3cret" };
    try {
      const anonymous = await fetch(base + "/api/auth/me", { method: "DELETE", headers: { "content-type": "application/json" }, body: "{}" });
      await anonymous.text();
      eq(anonymous.status, 401, "删除账号接口：未登录不能删除");
      const wrongRes = await fetch(base + "/api/auth/me", { method: "DELETE", headers, body: JSON.stringify({ [pwKey]: "not-the-password" }) });
      const wrongBody = await wrongRes.json();
      eq(wrongRes.status, 401, "删除账号接口：密码错误返回 401");
      eq(wrongBody.error, "密码不正确", "删除账号接口：密码错误返回明确文案");
      ok(store.auth(b.token) != null, "删除账号接口：密码错误不会删号");
      const gone = await fetch(base + "/api/auth/me", { method: "DELETE", headers, body: JSON.stringify({ [pwKey]: "secret2" }) });
      const goneBody = await gone.json();
      eq(gone.status, 200, "删除账号接口：本人凭正确密码删除返回 200");
      eq(goneBody.ok, true, "删除账号接口：删除返回 ok");
      const after = await fetch(base + "/api/auth/me", { headers: { "x-auth-token": b.token, authorization: "Bearer s3cret" } });
      await after.text();
      eq(after.status, 401, "删除账号接口：删除后旧令牌访问 /api/auth/me 是 401");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    const appSrc = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
    const htmlSrc = fs.readFileSync(path.join(HERE, "..", "web", "index.html"), "utf8");
    ok(htmlSrc.includes('id="delAccountModal"') && htmlSrc.includes('id="btnDeleteAccount"'), "删除账号：账号菜单与确认弹窗已接入页面");
    ok(appSrc.includes("openDeleteAccount") && appSrc.includes("confirmDeleteAccount"), "删除账号：前端打开与确认逻辑存在");
    ok(appSrc.includes("deleteJson('/api/auth/me', body)"), "删除账号：前端调用 DELETE /api/auth/me 并提交密码");
    ok(appSrc.includes("localStorage.removeItem(RATE_PREFIX + String(uid))"), "删除账号：前端清掉该账号的倍速偏好");
    ok(appSrc.includes("histClear();") && appSrc.includes("clearTimeout(pushTimer);"), "删除账号：前端清本地观看记录并取消待推送历史");
  } finally {
    try { db.close(); } catch {}
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

section("手机倍速与起播档位（issue #21）");

{
  const appSource = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
  // 只截取「档位判定 + 起播选择」这段纯函数，用桩环境跑，验证没有 MSE 时不会默认起播转码清单。
  const from = appSource.indexOf("  function hlsJsUsable() {");
  const to = appSource.indexOf("  // 当前剧的键（源|剧 id）", from);
  ok(from > 0 && to > from, "app.js 能找到档位判定与起播选择代码段");
  const slice = appSource.slice(from, to);
  ok(slice.includes("function startPlayableOption"), "代码段包含 startPlayableOption");
  ok(slice.includes("function directPlayableOption"), "代码段包含 directPlayableOption");
  const build = (win) => {
    const state = { qualityOptions: [], hevcCap: false, hlsMode: false, hlsLive: false, qualityKey: "auto", rate: 1 };
    const optionByKey = (key) => state.qualityOptions.find((o) => o.key === key) || null;
    const factory = new Function("state", "window", "hevcSupported", "optionByKey", slice + "\n return { qualityGate, defaultPlayableOption, directPlayableOption, startPlayableOption, hlsJsUsable, liveRateLimited };");
    return Object.assign({ state, optionByKey }, factory(state, win, () => false, optionByKey));
  };
  const tier = (key, height, extra) => Object.assign({ key, label: key, height, codec: "h264", url: "/u/" + key, transcode: false, hls: false }, extra || {});

  // iPhone Safari：没有 MSE，官方档位全是服务端转码清单，只有 360P 兼容是直连。
  const ios = build({});
  ios.state.qualityOptions = [
    tier("auto", 1080, { hls: true, transcode: true, codec: "hevc" }),
    tier("1080", 1080, { hls: true, transcode: true, codec: "hevc" }),
    tier("720", 720, { hls: true, transcode: true, codec: "vvc" }),
    tier("compat", 360),
  ];
  eq(ios.hlsJsUsable(), false, "没有 MSE 时判定 hls.js 不可用");
  eq(ios.defaultPlayableOption().key, "auto", "默认档位仍是「自动（最高）」");
  eq(ios.startPlayableOption().key, "auto", "没有非兼容直连高清档时仍按原逻辑起播，不主动降到 360P");
  ios.state.hlsMode = true;
  ios.state.hlsLive = true;
  ios.state.qualityKey = "compat";
  eq(ios.liveRateLimited(), false, "当前档为直连时不提示倍速失效");
  ios.state.qualityKey = "auto";
  eq(ios.liveRateLimited(), true, "原生播转码清单时提示倍速可能不生效");

  // 有直连高清档时取最高直连档，而不是一律退到 360P。
  const iosHd = build({});
  iosHd.state.qualityOptions = [
    tier("auto", 1080, { hls: true, transcode: true, codec: "vvc" }),
    tier("1080", 1080),
    tier("720", 720),
  ];
  eq(iosHd.startPlayableOption().key, "1080", "有直连高清档时取分辨率最高的直连档");

  // 桌面端 hls.js 可用：维持原逻辑，仍起播「自动（最高）」。
  const desk = build({ Hls: { isSupported: () => true } });
  desk.state.qualityOptions = [
    tier("auto", 1080, { hls: true, transcode: true, codec: "hevc" }),
    tier("1080", 1080, { hls: true, transcode: true, codec: "hevc" }),
    tier("compat", 360),
  ];
  eq(desk.hlsJsUsable(), true, "桌面端 hls.js 可用");
  eq(desk.startPlayableOption().key, "auto", "hls.js 可用时仍起播「自动（最高）」");
  desk.state.hlsMode = true;
  desk.state.hlsLive = true;
  eq(desk.liveRateLimited(), false, "hls.js 播转码清单不算倍速失效");
}

section("自动连播控制层保持静默（issue #38）");

{
  const appSource = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
  const uiFrom = appSource.indexOf("  var fsIdleTimer = null;");
  const uiTo = appSource.indexOf("  function syncFullBtn() {", uiFrom);
  ok(uiFrom > 0 && uiTo > uiFrom, "app.js 能找到控制层显示/淡出/静默函数段");
  const uiSlice = appSource.slice(uiFrom, uiTo);
  ok(uiSlice.includes("function quietPlayerUiForAutoNext") && uiSlice.includes("function wakePlayerUi"),
    "控制层函数段包含自动续播静默与用户唤醒入口");

  // 用最小 DOM/定时器桩直接跑 app.js 里的控制层函数：ui-idle = 控制层已淡出，ui-sticky = 需要保持显示。
  const buildUi = (playerOpen = true) => {
    const classes = new Set();
    const box = {
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        contains(name) { return classes.has(name); },
      },
    };
    const timers = new Map();
    let timerId = 0;
    const video = { paused: false };
    // 本地定制按「播放器是否已打开」决定静默；真实页面里对应 #player 是否带 hidden。
    const player = { classList: { contains: (name) => name === "hidden" ? !playerOpen : false } };
    const factory = new Function("document", "$", "setTimeout", "clearTimeout", uiSlice +
      "\n return { showPlayerUi, wakePlayerUi, releasePlayerUi, resetPlayerUi, quietPlayerUiForAutoNext };");
    const ui = factory(
      { querySelector: (sel) => sel === ".player-inner" ? box : null },
      (id) => id === "video" ? video : (id === "player" ? player : null),
      (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
      (id) => { timers.delete(id); }
    );
    return { ui, box, video, timers };
  };
  const runOnlyTimer = (env) => {
    const entries = [...env.timers.entries()];
    eq(entries.length, 1, "播放中应恰好有一个待触发的控制层淡出定时器");
    const ms = entries[0][1].ms;
    env.timers.delete(entries[0][0]);
    entries[0][1].fn();
    return ms;
  };

  const auto = buildUi();
  auto.ui.showPlayerUi();
  ok(!auto.box.classList.contains("ui-idle"), "普通起播/操作仍会显示控制层");
  eq([...auto.timers.values()][0].ms, 2600, "无操作仍然 2.6 秒后淡出控制层");
  runOnlyTimer(auto);
  ok(auto.box.classList.contains("ui-idle"), "2.6 秒无操作后控制层进入 ui-idle");

  eq(auto.ui.quietPlayerUiForAutoNext(true), true, "自动续播前控制层已淡出 → 进入静默");
  auto.ui.showPlayerUi(true); // resetPlayerChrome / showPlayerLoading 都会走到这里
  ok(auto.box.classList.contains("ui-idle"), "静默自动续播时内部 showPlayerUi 不能揭开控制层");
  ok(!auto.box.classList.contains("ui-sticky"), "静默自动续播期间不能给控制层加 ui-sticky");
  eq(auto.timers.size, 0, "静默期间不排淡出定时器");
  auto.ui.showPlayerUi(); // 新流的 play / loadedmetadata / canplay 也会走到这里
  ok(auto.box.classList.contains("ui-idle"), "新一集起播事件也不能揭开控制层");

  auto.ui.wakePlayerUi();
  ok(!auto.box.classList.contains("ui-idle"), "用户触摸/鼠标/按键可唤出静默中的控制层");
  eq(runOnlyTimer(auto), 2600, "用户唤出后仍按 2.6 秒规则淡出");
  ok(auto.box.classList.contains("ui-idle"), "用户唤出后无操作会再次淡出");
  auto.ui.wakePlayerUi(true);
  ok(!auto.box.classList.contains("ui-idle") && auto.box.classList.contains("ui-sticky"),
    "菜单/拖动等需要保持显示的操作可 sticky 显示");
  auto.ui.resetPlayerUi();
  ok(!auto.box.classList.contains("ui-idle") && !auto.box.classList.contains("ui-sticky"), "resetPlayerUi 清空显示状态");

  // 本地定制：只要换集前播放器已经打开（自动或手动），新一集都保持静默；
  // 首次从详情页打开（播放器仍隐藏）才照常显示控制层。
  const visible = buildUi(true);
  eq(visible.ui.quietPlayerUiForAutoNext(true), true, "播放器已打开时即使工具栏亮着，自动换集也进入静默");
  ok(visible.box.classList.contains("ui-idle"), "进入静默时立即收起正在显示的工具栏");
  const manual = buildUi(true);
  manual.box.classList.add("ui-idle");
  eq(manual.ui.quietPlayerUiForAutoNext(true), true, "自动换集（播放器已打开）进入静默");
  eq(manual.ui.quietPlayerUiForAutoNext(false), true, "手动换集（播放器已打开）也进入静默");
  manual.ui.showPlayerUi();
  ok(manual.box.classList.contains("ui-idle"), "手动换集期间控制层保持收起");
  const firstOpen = buildUi(false);
  eq(firstOpen.ui.quietPlayerUiForAutoNext(true), false, "首次从详情页打开播放器时不进入静默，照常显示控制层");
  const closed = buildUi(true);
  closed.box.classList.add("ui-idle");
  eq(closed.ui.quietPlayerUiForAutoNext(true), true, "关闭播放器前处于静默");
  closed.ui.resetPlayerUi();
  closed.ui.showPlayerUi();
  ok(!closed.box.classList.contains("ui-idle"), "关闭播放器后解除静默，下次打开正常显示控制层");

  // resetPlayerChrome 在自动续播静默时必须保留 ui-idle（它原来无条件移除），普通换集仍照旧清掉。
  const chromeFrom = appSource.indexOf("  function resetPlayerChrome() {");
  const chromeTo = appSource.indexOf("  function seekToRatio(", chromeFrom);
  ok(chromeFrom > 0 && chromeTo > chromeFrom, "app.js 能找到 resetPlayerChrome");
  const chromeSlice = appSource.slice(chromeFrom, chromeTo);
  let sleepMenuClosedByReset = 0;
  const makeResetChrome = (env, quiet) => new Function(
    "fsBox", "fsQuietAutoNext", "showPlayerUi", "hidePlayerLoading", "closeRateMenu", "closeQualityMenu",
    "closeEpisodePanel", "syncVolumeUi", "syncPlayerTimeline", "closeSleepMenu", chromeSlice + "\n return resetPlayerChrome;")(
      () => env.box, quiet, env.ui.showPlayerUi, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => { sleepMenuClosedByReset += 1; });
  const quietChrome = buildUi();
  quietChrome.ui.showPlayerUi();
  runOnlyTimer(quietChrome);
  quietChrome.ui.quietPlayerUiForAutoNext(true);
  makeResetChrome(quietChrome, true)();
  eq(sleepMenuClosedByReset, 1, "换集 resetPlayerChrome 会收起定时关闭菜单");
  ok(quietChrome.box.classList.contains("ui-idle"), "自动续播 resetPlayerChrome 不得清掉 ui-idle 重新亮出控制层");
  eq(quietChrome.timers.size, 0, "自动续播 resetPlayerChrome 后仍保持静默，不排淡出定时器");
  const loudChrome = buildUi();
  loudChrome.box.classList.add("ui-idle");
  makeResetChrome(loudChrome, false)();
  ok(!loudChrome.box.classList.contains("ui-idle"), "普通换集 resetPlayerChrome 仍照旧显示控制层");
  ok(appSource.includes("quietPlayerUiForAutoNext(autoNext)"), "playEpisode 在自动续播前记录静默状态");

  // 自然片尾浏览器先 pause 再 ended；这个 pause 不能提前亮工具栏，否则进入下一集前 ui-idle 已经丢了。
  const naturalFrom = appSource.indexOf("  function naturalEndWillAutoNext(v) {");
  const naturalTo = appSource.indexOf("  // 末集播完", naturalFrom);
  ok(naturalFrom > 0 && naturalTo > naturalFrom, "app.js 能找到自然片尾自动连播判定");
  const naturalSlice = appSource.slice(naturalFrom, naturalTo);
  const st = { autoNext: true, autoNextLatch: false };
  let canNext = true, allowed = true, atRealEnd = false;
  const willAuto = new Function("state", "canAutoNext", "autoNextAllowed", "realEnd", naturalSlice +
    "\n return naturalEndWillAutoNext;")(st, () => canNext, () => allowed, () => atRealEnd);
  eq(willAuto({ ended: true }), true, "自然播完（v.ended）且连播开启 → pause 不提前亮出控制层");
  eq(willAuto({ ended: false }), false, "用户中途暂停不按自然片尾静默处理，照常显示控制层");
  atRealEnd = true;
  eq(willAuto({ ended: false }), true, "临近片尾的 pause 也按自动连播处理");
  atRealEnd = false; st.autoNextLatch = true;
  eq(willAuto({ ended: false }), true, "timeupdate 已排定自动连播时 pause 不亮出控制层");
  st.autoNextLatch = false; allowed = false;
  eq(willAuto({ ended: true }), false, "后台/弹层挡住连播时仍照常显示控制层");
  allowed = true; canNext = false;
  eq(willAuto({ ended: true }), false, "末集播完仍照常显示控制层");
  canNext = true; st.autoNext = false;
  eq(willAuto({ ended: true }), false, "关闭自动连播后仍照常显示控制层");
  ok(appSource.includes("var autoEndPending = naturalEndWillAutoNext(v);") &&
    appSource.includes("if (v.paused && !autoEndPending) showPlayerUi(true);"),
    "pause 监听按自然片尾自动连播判定决定是否显示控制层");
}


section("定时关闭与 HLS 完成预取（issue #44）");

{
  const appSource = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");

  // 定时关闭：直接执行 app.js 中的真实函数段，用最小 DOM/时钟桩验证边界、倒计时与清理。
  const sleepFrom = appSource.indexOf("  // ---- 定时关闭（睡眠定时器）----");
  const sleepTo = appSource.indexOf("  function renderEpisodePanel() {", sleepFrom);
  ok(sleepFrom > 0 && sleepTo > sleepFrom, "app.js 能找到定时关闭函数段");
  const sleepSlice = appSource.slice(sleepFrom, sleepTo);
  const buildSleep = () => {
    const mk = (hidden) => {
      const cls = new Set(hidden ? ["hidden"] : []);
      return {
        textContent: "", value: "30",
        classList: {
          add(...names) { names.forEach((n) => cls.add(n)); },
          remove(...names) { names.forEach((n) => cls.delete(n)); },
          contains(n) { return cls.has(n); },
          toggle(n, force) {
            if (force === undefined) { if (cls.has(n)) { cls.delete(n); return false; } cls.add(n); return true; }
            if (force) cls.add(n); else cls.delete(n);
            return !!force;
          },
        },
      };
    };
    const els = { player: mk(false), sleepMenu: mk(true), btnSleep: mk(false), sleepHint: mk(false), sleepCustom: mk(false) };
    let now = 1700000000000;
    let nextId = 1;
    const timers = new Map();
    const calls = { toast: [], closed: 0, released: 0, woken: 0, rate: 0, quality: 0, panel: 0 };
    const state = { sleepDeadline: 0, sleepTimer: null, sleepMinutes: 0, sleepMode: "off" };
    const factory = new Function("state", "$", "setInterval", "clearInterval", "fmtDur", "toast", "closePlayer",
      "releasePlayerUi", "wakePlayerUi", "closeRateMenu", "closeQualityMenu", "closeEpisodePanel", "Date",
      sleepSlice + "\n return { sleepRemainingSec, sleepLabel, sleepHintText, updateSleepUi, clearSleepTimer, tickSleep, startSleep, startSleepSeries, cancelSleep, closeSleepMenu, toggleSleepMenu };");
    const api = factory(
      state, (id) => els[id] || null,
      (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
      (id) => { timers.delete(id); },
      (sec) => { const m = Math.floor(sec / 60); const s = sec % 60; return m + ":" + String(s).padStart(2, "0"); },
      (msg) => calls.toast.push(msg),
      () => { calls.closed += 1; }, () => { calls.released += 1; }, () => { calls.woken += 1; },
      () => { calls.rate += 1; }, () => { calls.quality += 1; }, () => { calls.panel += 1; },
      { now: () => now }
    );
    return { api, state, els, timers, calls, advance(ms) { now += ms; }, now() { return now; } };
  };

  const a = buildSleep();
  a.els.sleepMenu.classList.remove("hidden");
  eq(a.api.startSleep(4), false, "定时关闭拒绝少于 5 分钟");
  ok(a.calls.toast.includes("定时关闭最短 5 分钟"), "少于 5 分钟提示最短 5 分钟");
  eq(a.state.sleepMode, "off", "非法短时间不启动定时");
  eq(a.timers.size, 0, "非法短时间不创建倒计时");
  ok(!a.els.sleepMenu.classList.contains("hidden"), "非法输入保留菜单供用户修改");
  eq(a.api.startSleep(721), false, "定时关闭拒绝超过 720 分钟");
  ok(a.calls.toast.includes("定时关闭最长 12 小时"), "超过 720 分钟提示最长 12 小时");
  eq(a.api.startSleep(NaN), false, "定时关闭拒绝非数字输入");
  eq(a.api.startSleep(30), true, "默认 30 分钟可启动");
  eq(a.state.sleepMode, "time", "启动后进入倒计时模式");
  eq(a.state.sleepMinutes, 30, "记录 30 分钟");
  eq(a.state.sleepDeadline, a.now() + 30 * 60000, "截止时间为当前时间 + 30 分钟");
  eq(a.timers.size, 1, "启动后恰好一个每秒计时器");
  eq(a.timers.values().next().value.ms, 1000, "倒计时每秒 tick 一次");
  eq(a.els.btnSleep.textContent, "30:00", "工具栏按钮显示剩余 30:00");
  ok(a.els.btnSleep.classList.contains("on"), "倒计时中按钮高亮");
  ok(a.els.sleepMenu.classList.contains("hidden"), "启动后收起菜单");
  eq(a.calls.released, 1, "收起菜单后释放控制层");
  ok(a.els.sleepHint.textContent.includes("30:00"), "提示行显示剩余时间");
  eq(a.calls.toast[a.calls.toast.length - 1], "将在 30 分钟后关闭播放器", "启动提示 30 分钟");
  a.advance(61000);
  a.timers.values().next().value.fn();
  eq(a.els.btnSleep.textContent, "28:59", "61 秒后剩余 28:59（按绝对截止时间）");
  eq(a.calls.closed, 0, "倒计时未到不关闭播放器");
  a.advance(30 * 60000 - 61000);
  a.timers.values().next().value.fn();
  eq(a.calls.closed, 1, "倒计时到期关闭播放器");
  eq(a.state.sleepMode, "off", "到期后模式复位 off");
  eq(a.state.sleepDeadline, 0, "到期后清空截止时间");
  eq(a.state.sleepMinutes, 0, "到期后清空分钟数");
  eq(a.state.sleepTimer, null, "到期后清空计时器句柄");
  eq(a.timers.size, 0, "到期后 interval 已清除");
  eq(a.els.btnSleep.textContent, "定时", "到期后按钮恢复「定时」");
  ok(!a.els.btnSleep.classList.contains("on"), "到期后按钮取消高亮");
  eq(a.calls.toast[a.calls.toast.length - 1], "定时关闭：已退出播放", "到期提示已退出播放");

  const b = buildSleep();
  eq(b.api.startSleep(5), true, "5 分钟快捷档可启动");
  const firstTimer = b.timers.keys().next().value;
  b.advance(1000);
  eq(b.api.startSleep(10), true, "重新设置 10 分钟");
  eq(b.timers.size, 1, "重新设定不会留下两个计时器");
  ok(!b.timers.has(firstTimer), "重新设定先清除旧计时器");
  eq(b.state.sleepDeadline, b.now() + 10 * 60000, "重新设定按新的截止时间计算");
  b.api.cancelSleep(false);
  eq(b.state.sleepMode, "off", "取消后模式复位");
  eq(b.timers.size, 0, "取消后计时器清除");
  eq(b.calls.closed, 0, "手动取消不会关闭播放器");
  eq(b.calls.toast[b.calls.toast.length - 1], "已取消定时关闭", "取消给出提示");
  const toastCount = b.calls.toast.length;
  b.api.cancelSleep(false);
  eq(b.calls.toast.length, toastCount, "本来未开启时取消不重复提示");

  const c = buildSleep();
  c.api.startSleepSeries();
  eq(c.state.sleepMode, "series", "播完本剧进入 series 模式");
  eq(c.state.sleepDeadline, 0, "series 模式不使用截止时间");
  eq(c.timers.size, 0, "series 模式不创建倒计时");
  eq(c.els.btnSleep.textContent, "定时 本剧", "按钮显示「定时 本剧」");
  ok(c.els.btnSleep.classList.contains("on"), "series 模式按钮高亮");
  eq(c.els.sleepHint.textContent, "当前：播完本剧后关闭播放器", "series 模式提示文案");
  eq(c.calls.toast[c.calls.toast.length - 1], "已设置：播完本剧后关闭播放器", "series 启动提示");
  eq(c.calls.closed, 0, "设置播完本剧不会立刻关闭播放器");
  c.api.tickSleep();
  eq(c.state.sleepMode, "series", "倒计时 tick 不干扰 series 模式");
  c.api.toggleSleepMenu();
  ok(!c.els.sleepMenu.classList.contains("hidden"), "定时按钮可打开菜单");
  eq(c.els.sleepCustom.value, "30", "未开启时自定义框默认 30 分钟");
  eq(c.calls.rate, 1, "打开定时菜单会收起倍速菜单");
  eq(c.calls.quality, 1, "打开定时菜单会收起清晰度菜单");
  eq(c.calls.panel, 1, "打开定时菜单会收起选集面板");
  ok(c.calls.woken > 0, "打开定时菜单会唤出控制层");
  c.api.closeSleepMenu();
  c.api.startSleep(45);
  c.api.toggleSleepMenu();
  eq(c.els.sleepCustom.value, "45", "倒计时中重新打开菜单回填已设分钟数");
  ok(c.els.sleepHint.textContent.includes("45:00"), "重新打开菜单显示剩余时间");
  c.api.toggleSleepMenu();
  ok(c.els.sleepMenu.classList.contains("hidden"), "再次点定时按钮收起菜单");
  eq(c.state.sleepMode, "time", "收起菜单不影响正在运行的定时");

  // 末集结束：定时关闭分支调用 finishEpisode 后关闭播放器；未设置定时则只停在末集。
  const schedFrom = appSource.indexOf("  function scheduleAutoNext() {");
  const schedTo = appSource.indexOf("  // ---- 播放失败三级阶梯", schedFrom);
  ok(schedFrom > 0 && schedTo > schedFrom, "app.js 能找到 scheduleAutoNext");
  const schedSlice = appSource.slice(schedFrom, schedTo);
  const makeSched = (sleepMode, hasNext, allowed = true, target) => {
    const st = { epSwitching: false, autoNextLatch: false, sleepMode, line: 0, epIdx: 0, detail: { id: "season-1" } };
    const calls = { finished: 0, closed: 0, toast: [], next: [], seasons: [], timers: [] };
    const player = { classList: { contains: () => false } };
    const resolved = target !== undefined ? target : (hasNext ? { kind: "episode" } : null);
    const fn = new Function("state", "$", "autoNextAllowed", "nextAutoTarget", "finishEpisode", "closePlayer", "toast", "nextEpisode", "startNextSeason", "setTimeout",
      schedSlice + "\n return scheduleAutoNext;")(
      st, (id) => id === "player" ? player : {}, () => allowed, () => resolved,
      () => { calls.finished += 1; }, () => { calls.closed += 1; }, (m) => calls.toast.push(m),
      (opts) => calls.next.push(opts), (season) => calls.seasons.push(season),
      (f, ms) => { calls.timers.push({ f, ms }); return calls.timers.length; });
    return { st, calls, fn };
  };
  const lastSeries = makeSched("series", false);
  lastSeries.fn();
  eq(lastSeries.calls.finished, 1, "末集 + 播完本剧：先 finishEpisode 落盘暂停");
  eq(lastSeries.calls.closed, 1, "末集 + 播完本剧：随后关闭播放器");
  eq(lastSeries.calls.toast[lastSeries.calls.toast.length - 1], "定时关闭：已播完本剧", "末集关闭给出已播完本剧提示");
  eq(lastSeries.calls.timers.length, 0, "末集不再安排下一集");
  const lastOff = makeSched("off", false);
  lastOff.fn();
  eq(lastOff.calls.finished, 1, "未设定时：末集照常 finishEpisode");
  eq(lastOff.calls.closed, 0, "未设定时：末集不关闭播放器");
  const midSeries = makeSched("series", true);
  midSeries.fn();
  eq(midSeries.calls.closed, 0, "播完本剧：非末集不提前关闭播放器");
  eq(midSeries.calls.timers.length, 1, "播完本剧：非末集安排自动续播");
  eq(midSeries.calls.timers[0].ms, 300, "自动续播沿用 300ms 延迟");
  midSeries.calls.timers[0].f();
  eq(midSeries.calls.next.length, 1, "300ms 后切到下一集");
  eq(midSeries.calls.next[0].auto, true, "非末集以自动方式续播");
  ok(appSource.includes("if (state.sleepMode === 'series' && !canAutoNext()) {"), "ended 监听同样处理末集 + 播完本剧");

  // #49：当前季末集结束后统一走同一 scheduleAutoNext；有下一可播季则自动加载下一季第 1 集。
  const season2 = { id: "season-2", season: 2, playable: true };
  const nextSeason = makeSched("off", true, true, { kind: "season", season: season2 });
  nextSeason.fn();
  eq(nextSeason.calls.timers.length, 1, "跨季自动连播沿用 300ms 延迟");
  nextSeason.calls.timers[0].f();
  eq(nextSeason.calls.seasons.length, 1, "300ms 后加载下一季");
  eq(nextSeason.calls.seasons[0].id, "season-2", "传入的是下一可播季");
  eq(nextSeason.calls.next.length, 0, "跨季时不误调用下一集");
  const nextSeasonSeries = makeSched("series", true, true, { kind: "season", season: season2 });
  nextSeasonSeries.fn();
  eq(nextSeasonSeries.calls.finished, 1, "播完本剧 + 跨季目标：先落盘暂停");
  eq(nextSeasonSeries.calls.closed, 1, "播完本剧 + 跨季目标：保持原行为关闭播放器");
  eq(nextSeasonSeries.calls.timers.length, 0, "播完本剧不自动跨季");
  eq(nextSeasonSeries.calls.seasons.length, 0, "播完本剧不加载下一季");
  const lastOffSeason = makeSched("off", false);
  lastOffSeason.fn();
  eq(lastOffSeason.calls.toast[lastOffSeason.calls.toast.length - 1], "已播完最后一季", "无下一季时提示已播完最后一季");
  eq(lastOffSeason.calls.timers.length, 0, "无下一季时不排任何自动切换");

  // HLS：只有 live → VOD（ENDLIST）那一刻触发一次 prefetchNext，重复的 VOD 更新不重复预取。
  const liveFrom = appSource.indexOf("      function syncLive(d) {");
  const liveTo = appSource.indexOf("      hls.on(window.Hls.Events.LEVEL_LOADED", liveFrom);
  ok(liveFrom > 0 && liveTo > liveFrom, "app.js 能找到 attachHls 的 syncLive");
  const liveSlice = appSource.slice(liveFrom, liveTo);
  const makeLive = (initial) => {
    const st = { hlsLive: initial };
    let count = 0;
    let seen = null;
    const video = {};
    const fn = new Function("state", "$", "prefetchNext", liveSlice + "\n return syncLive;")(
      st, (id) => id === "video" ? video : null, (v) => { count += 1; seen = v; });
    return { st, fn, count: () => count, seen: () => seen, video };
  };
  const l = makeLive(true);
  l.fn(null); l.fn({});
  eq(l.count(), 0, "无 details 的事件不触发预取");
  eq(l.st.hlsLive, true, "无 details 的事件不改变直播状态");
  l.fn({ details: { live: true } });
  eq(l.count(), 0, "直播中（无 ENDLIST）不提前预取下一集");
  l.fn({ details: { live: false } });
  eq(l.st.hlsLive, false, "ENDLIST 后 hlsLive 置 false");
  eq(l.count(), 1, "直播转 VOD 时调用 prefetchNext 一次");
  ok(l.seen() === l.video, "prefetchNext 收到当前 video 元素");
  l.fn({ details: { live: false } });
  l.fn({ details: { live: false } });
  eq(l.count(), 1, "后续 LEVEL_UPDATED 仍为 VOD 不重复预取");
  const l2 = makeLive(true);
  l2.fn({ details: { live: false } });
  eq(l2.count(), 1, "首份清单已带 ENDLIST 时也触发一次预取");
  const l3 = makeLive(false);
  l3.fn({ details: { live: false } });
  eq(l3.count(), 0, "本来就是 VOD 状态时不重复触发");
}

section("OTA 运行文件清单");

{
  const payload = listPayloadFiles(HERE + "/..");
  ok(payload.length > 20, "运行文件清单非空（" + payload.length + " 个）");
  ok(payload.every((rel) => isAllowedPath(rel)), "清单内全部是允许热更的路径");
  ok(!payload.includes("server/updater.mjs"), "清单不含 updater.mjs");
  ok(!payload.includes("server/start.mjs"), "清单不含 start.mjs");
  ok(payload.includes("web/app.js"), "清单包含 web/app.js");
  ok(payload.includes("server/index.mjs"), "清单包含 server/index.mjs");
  ok(!payload.some((rel) => rel.startsWith("server/node_modules/")), "清单不含依赖目录");
  const payloadSdk = payload.filter((rel) => rel.startsWith("server/sdk-playback/"));
  eq(payloadSdk.length, 0, "#32 OTA 清单不含 SDK Python 资源，旧更新器仍可校验");
  const factory = listFactoryFiles(HERE + "/..");
  ok(factory.length > payload.length, "出厂清单比 OTA 清单多出 SDK 资源（出厂 " + factory.length + " / OTA " + payload.length + "）");
  ok(payload.every((rel) => factory.includes(rel)), "出厂清单保留全部 OTA 运行文件");
  const sdk = factory.filter((rel) => rel.startsWith("server/sdk-playback/"));
  ok(sdk.length >= 22, "#32 出厂清单包含完整 SDK 资源（" + sdk.length + " 个）");
  ok(sdk.includes("server/sdk-playback/resolve_cli.py"), "#32 出厂清单包含 SDK 解析器 resolve_cli.py");
  ok(sdk.includes("server/sdk-playback/phone_account/medusa_wire_tables.json"), "#32 出厂清单包含 SDK 线协议表");
  ok(sdk.includes("server/sdk-playback/NOTICE.md"), "#32 出厂清单包含 SDK 来源说明");
  ok(!sdk.some((rel) => rel.includes("__pycache__")), "#32 出厂清单不含 SDK 的 Python 缓存");
  const fakeRoot = path.join(os.tmpdir(), "hg-sdk-root");
  const fakeHere = path.join(fakeRoot, "data", "runtime", "server");
  const candidates = sdkScriptCandidates({
    here: fakeHere,
    env: { UPDATE_FACTORY_DIR: path.join(fakeRoot, ".factory"), SOURCES_DIR: path.join(fakeRoot, "sources", "builtin") },
    argv: [process.execPath, path.join(fakeRoot, "server", "start.mjs")],
  });
  const mirrorSdk = path.resolve(path.join(fakeRoot, "server", "sdk-playback", "resolve_cli.py"));
  ok(candidates.includes(mirrorSdk), "#32 运行层缺少 SDK 时列出镜像内置解析器作为回退");
  ok(candidates[0] === path.join(fakeHere, "sdk-playback", "resolve_cli.py"), "#32 运行层有 SDK 时仍优先使用运行层副本");
}

section("旧镜像 OTA 引导层兼容（issue #40）");

{
  const httpSource = fs.readFileSync(path.join(HERE, "http.mjs"), "utf8");
  ok(httpSource.includes('from "./update-limits.mjs"'), "http.mjs 从可热更新的 update-limits.mjs 读取 OTA 上限");
  ok(!/^\s*import[^;\n]*from "\.\/updater\.mjs"/m.test(httpSource), "http.mjs 不再从镜像引导层 updater.mjs import 常量");
  ok(listPayloadFiles(HERE + "/..").includes("server/update-limits.mjs"), "#40 OTA 补丁清单包含 server/update-limits.mjs");
  eq(otaLimits.MAX_MANIFEST_BYTES, 2 * 1024 * 1024, "共享清单上限与既定值一致");
  eq(otaLimits.MAX_ARCHIVE_BYTES, 64 * 1024 * 1024, "共享补丁包上限与既定值一致");
  eq(otaLimits.MAX_UNPACKED_BYTES, 128 * 1024 * 1024, "共享解包上限与既定值一致");
  eq(otaLimits.MAX_FILES, 1000, "共享文件数上限与既定值一致");

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-issue40-"));
  let nodeModulesLink = null;
  try {
    const runtimeServer = path.join(tmp, "runtime", "server");
    await fsp.mkdir(path.dirname(runtimeServer), { recursive: true });
    await fsp.cp(HERE, runtimeServer, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(HERE, src).split(path.sep).join("/");
        return !(rel === "node_modules" || rel.startsWith("node_modules/") || rel === "sdk-playback" || rel.startsWith("sdk-playback/"));
      },
    });
    nodeModulesLink = path.join(runtimeServer, "node_modules");
    await fsp.symlink(path.join(HERE, "node_modules"), nodeModulesLink, process.platform === "win32" ? "junction" : "dir");
    const legacyBootstrap = path.join(tmp, "legacy-bootstrap-updater.mjs");
    await fsp.writeFile(legacyBootstrap,
      "// 模拟 v0.19.1 及更早镜像内的 updater：有运行 API，但不导出 MAX_* 常量。\n" +
      "const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;\n" +
      "const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;\n" +
      "export const legacyUpdater = true;\n");
    await fsp.writeFile(path.join(runtimeServer, "updater.mjs"),
      "export * from " + JSON.stringify(pathToFileURL(legacyBootstrap).href) + ";\n");
    const probe = "const http = await import(" + JSON.stringify(pathToFileURL(path.join(runtimeServer, "http.mjs")).href) + ");\n" +
      "if (typeof http.createServer !== 'function') process.exit(3);\n" +
      "console.log('legacy-http-import-ok');\n";
    let out = "";
    let err = null;
    try {
      out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      err = error;
    }
    ok(!err && out.trim() === "legacy-http-import-ok",
      "旧镜像的 updater 转发缺少 MAX_* 导出时，新 http.mjs 仍可加载",
      err ? String(err.stderr || err.message).slice(0, 500) : out.trim());
  } finally {
    // 先移除指向真实依赖的链接，再删临时目录：Windows 上递归删目录可能跟随 junction，
    // 直接 rm(tmp) 会清空仓库的 server/node_modules。
    if (nodeModulesLink) {
      try {
        if (process.platform === "win32") await fsp.rmdir(nodeModulesLink);
        else await fsp.unlink(nodeModulesLink);
      } catch {}
    }
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------- 汇总

section("OTA 重启确认与更新可用性（v0.17.3 回归）");

{
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-ota-boot-"));
  const repo = "kid941005/hongguo-web";
  const OLD = `console.log("old");`;
  const NEW = `console.log("new");`;
  const VERSION = "0.17.3";
  const TAG = "v" + VERSION;
  const BASE = "0.15.0";
  const STATE_PATH = (ctx) => path.join(ctx.dataDir, "updates", "state.json");
  const PENDING_PATH = (ctx) => path.join(ctx.dataDir, "updates", "pending.json");
  // 最小运行目录：运行层与只读出厂层各有一份旧页面，数据目录独立。
  const makeApp = (name) => {
    const ctx = { root: path.join(tmp, name), dataDir: path.join(tmp, name, "data"), appRoot: path.join(tmp, name, "app"), factoryDir: path.join(tmp, name, "factory") };
    for (const base of [ctx.appRoot, ctx.factoryDir]) {
      fs.mkdirSync(path.join(base, "web"), { recursive: true });
      fs.writeFileSync(path.join(base, "web", "index.html"), "<!doctype html><title>fixture</title>");
      fs.writeFileSync(path.join(base, "web", "app.js"), OLD);
    }
    return ctx;
  };
  const makeUpdater = (ctx, logs, fetchImpl) => createUpdater({
    appRoot: ctx.appRoot,
    dataDir: ctx.dataDir,
    baseVersion: BASE,
    logger: (line) => logs.push(line),
    env: { UPDATE_REPO: repo, UPDATE_FACTORY_DIR: ctx.factoryDir, UPDATE_HEALTHY_DELAY_SECONDS: "3", UPDATE_RESTART: "0", UPDATE_ALLOW_UNSIGNED: "1" },
    restart: () => {},
    fetchImpl: fetchImpl || (async (url) => { throw new Error("unexpected url " + String(url)); }),
  });
  const makePatchFetch = () => {
    const host = "https://github.com/" + repo;
    const newBuf = Buffer.from(NEW);
    const gz = buildTarGz([{ path: "web/app.js", data: newBuf }], { mtime: 1700000000 });
    const manifest = {
      schema: 1, app: "hongguo-web", version: VERSION, releasedAt: "2026-12-16T00:00:00Z",
      archive: { name: "patch.tar.gz", sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length },
      files: [{ path: "web/app.js", sha256: crypto.createHash("sha256").update(newBuf).digest("hex"), size: newBuf.length }],
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest));
    return async (url) => {
      const u = String(url);
      if (u === host + "/releases/latest") return new Response(null, { status: 302, headers: { location: host + "/releases/tag/" + TAG } });
      if (u === host + "/releases/download/" + TAG + "/update-manifest.json") return new Response(manifestBuf, { status: 200 });
      if (u === host + "/releases/download/" + TAG + "/patch.tar.gz") return new Response(gz, { status: 200 });
      throw new Error("unexpected url " + u);
    };
  };

  // A. 真实下载并应用补丁 → 首次监听写 readyAt → 观察窗口内再次重启：窗口未通过必须回滚旧版本。
  {
    const ctx = makeApp("second-boot");
    const logs = [];
    const fetchImpl = makePatchFetch();
    const first = makeUpdater(ctx, logs, fetchImpl);
    const checked = await first.check({ force: true });
    ok(checked.available && checked.latest.version === VERSION, "OTA 回归：检查发现新补丁");
    const applied = await first.applyNow();
    eq(applied.version, VERSION, "OTA 回归：补丁下载校验并应用");
    eq(fs.readFileSync(path.join(ctx.appRoot, "web", "app.js"), "utf8"), NEW, "OTA 回归：运行层写入新文件");
    eq(first.status().pending && first.status().pending.version, VERSION, "OTA 回归：应用后进入待重启确认");
    first.stopScheduler();

    const boot1 = makeUpdater(ctx, logs, fetchImpl);
    const r1 = await boot1.preflight();
    eq(r1.pending, true, "OTA 回归：补丁后首次启动保持待确认");
    eq(boot1.effectiveVersion(), VERSION, "OTA 回归：首次启动加载新版本");
    eq(boot1.status().pending && boot1.status().pending.boots, 1, "OTA 回归：首次启动计入第 1 次引导");
    boot1.ready();
    const savedPending = JSON.parse(fs.readFileSync(PENDING_PATH(ctx), "utf8"));
    ok(Number(savedPending.readyAt) > 0, "OTA 回归：监听成功后立即持久化 readyAt");
    eq(boot1.status().applied.length, 0, "OTA 回归：观察窗口未到不提前记为生效");
    ok(logs.some((line) => line.includes(`"event":"ota_boot_ready"`)), "OTA 回归：日志记录监听成功");
    boot1.stopScheduler(); // 模拟观察窗口内进程被再次重启

    const boot2 = makeUpdater(ctx, logs, fetchImpl);
    const r2 = await boot2.preflight();
    eq(r2.pending, false, "OTA 回归：观察窗口内重启后不再挂起待确认");
    eq(r2.rolledBack, true, "OTA 回归：观察窗口未完成前再次重启必须回滚");
    eq(r2.reason, "observation_incomplete", "OTA 回归：回滚原因标记为观察窗口未完成");
    const st = boot2.status();
    eq(st.version, BASE, "OTA 回归：回滚后版本回到基线");
    eq(st.applied.length, 0, "OTA 回归：未通过观察窗口不得记为生效");
    eq(st.pending, null, "OTA 回归：回滚后清除 pending");
    ok(!fs.existsSync(PENDING_PATH(ctx)), "OTA 回归：pending.json 已移除");
    eq(fs.readFileSync(path.join(ctx.appRoot, "web", "app.js"), "utf8"), OLD, "OTA 回归：观察窗口内重启恢复旧文件");
    ok(st.lastBoot && st.lastBoot.rolledBack === true, "OTA 回归：状态记录启动回滚");
    ok(logs.some((line) => line.includes(`"event":"ota_boot_observation_incomplete"`)), "OTA 回归：日志记录观察窗口未完成");
    ok(logs.some((line) => line.includes(`"event":"ota_rollback_ok"`) && line.includes("observation_incomplete")), "OTA 回归：日志记录回滚完成");
    eq(boot2.updateInfo().available, true, "OTA 回归：回滚后重新提示同一版本可更新");
    eq(boot2.status().latest && boot2.status().latest.available, true, "OTA 回归：回滚后状态接口可更新");
    const savedState = JSON.parse(fs.readFileSync(STATE_PATH(ctx), "utf8"));
    eq(savedState.lastCheck && savedState.lastCheck.latest.available, true, "OTA 回归：回滚后持久化可用标志恢复为是");
    boot2.stopScheduler();
  }

  // B. 首次监听后不重启：观察窗口到期自动生效；手动回滚后应重新检测到可更新并可再次应用。
  {
    const ctx = makeApp("healthy-window");
    const logs = [];
    const fetchImpl = makePatchFetch();
    const first = makeUpdater(ctx, logs, fetchImpl);
    await first.check({ force: true });
    await first.applyNow();
    first.stopScheduler();
    const boot = makeUpdater(ctx, logs, fetchImpl);
    eq((await boot.preflight()).pending, true, "OTA 观察窗口：首次启动待确认");
    boot.ready();
    const readyState = boot.status();
    eq(readyState.pending && readyState.pending.version, VERSION, "OTA 观察窗口：监听后仍在窗口内等待");
    eq(readyState.applied.length, 0, "OTA 观察窗口：计时开始前尚未生效");
    const deadline = Date.now() + 5500;
    while (Date.now() < deadline && boot.status().applied.length === 0) await sleep(100);
    const healthy = boot.status();
    eq(healthy.applied.length, 1, "OTA 观察窗口：到期自动记为生效");
    eq(healthy.applied[0] && healthy.applied[0].version, VERSION, "OTA 观察窗口：到期生效版本正确");
    eq(healthy.pending, null, "OTA 观察窗口：到期清除待确认");
    eq(healthy.version, VERSION, "OTA 观察窗口：到期后版本为新版本");
    eq(boot.updateInfo().available, false, "OTA 观察窗口：到期后同一版本不再提示可更新");
    eq(boot.job.phase, "idle", "OTA 观察窗口：到期后更新任务回到空闲");
    boot.stopScheduler();

    await boot.rollback();
    const rolled = boot.status();
    eq(rolled.version, BASE, "OTA 回滚：版本回到补丁前");
    eq(rolled.applied.length, 0, "OTA 回滚：清除生效记录");
    eq(boot.updateInfo().available, true, "OTA 回滚：重新提示新版本可更新");
    eq(rolled.latest && rolled.latest.available, true, "OTA 回滚：状态接口恢复可用标志");
    const rolledRaw = JSON.parse(fs.readFileSync(STATE_PATH(ctx), "utf8"));
    eq(rolledRaw.lastCheck && rolledRaw.lastCheck.latest.available, true, "OTA 回滚：持久化的可用标志同步为是");
    eq(fs.readFileSync(path.join(ctx.appRoot, "web", "app.js"), "utf8"), OLD, "OTA 回滚：恢复旧文件");
    const reapplied = await boot.applyNow();
    eq(reapplied.version, VERSION, "OTA 回滚：可再次应用同一补丁");
    eq(boot.status().pending && boot.status().pending.version, VERSION, "OTA 回滚：再次应用后等待重启确认");
    eq(fs.readFileSync(path.join(ctx.appRoot, "web", "app.js"), "utf8"), NEW, "OTA 回滚：再次应用写回新文件");
    boot.stopScheduler();
  }

  // C. 监听成功前崩溃（无 readyAt）：第二次引导仍按原语义回滚。
  {
    const ctx = makeApp("crash-before-listen");
    const logs = [];
    const backupDir = path.join(ctx.dataDir, "updates", "backup", VERSION);
    fs.mkdirSync(path.join(backupDir, "web"), { recursive: true });
    fs.writeFileSync(path.join(backupDir, "web", "app.js"), OLD);
    fs.writeFileSync(path.join(ctx.appRoot, "web", "app.js"), NEW);
    fs.mkdirSync(path.dirname(PENDING_PATH(ctx)), { recursive: true });
    fs.writeFileSync(PENDING_PATH(ctx), JSON.stringify({ version: VERSION, files: [{ path: "web/app.js", hadOriginal: true }], backupDir, boots: 0, startedAt: 1, tag: TAG, sha256: "" }));
    fs.writeFileSync(STATE_PATH(ctx), JSON.stringify({ schema: 1, applied: [], lastCheck: { at: Date.now(), latest: { version: VERSION, available: true } } }));
    const boot1 = makeUpdater(ctx, logs);
    const r1 = await boot1.preflight();
    eq(r1.pending, true, "OTA 启动失败：首次引导待确认");
    const p1 = JSON.parse(fs.readFileSync(PENDING_PATH(ctx), "utf8"));
    eq(p1.boots, 1, "OTA 启动失败：首次引导计数为 1");
    ok(!p1.readyAt, "OTA 启动失败：未监听成功不写 readyAt");
    eq(fs.readFileSync(path.join(ctx.appRoot, "web", "app.js"), "utf8"), NEW, "OTA 启动失败：首次引导不回滚");
    boot1.stopScheduler();
    const boot2 = makeUpdater(ctx, logs);
    const r2 = await boot2.preflight();
    eq(r2.rolledBack, true, "OTA 启动失败：监听前崩溃的补丁在下次启动回滚");
    const st = boot2.status();
    eq(st.version, BASE, "OTA 启动失败：回滚后版本回到基线");
    eq(st.applied.length, 0, "OTA 启动失败：回滚后无生效记录");
    eq(st.pending, null, "OTA 启动失败：回滚后清除 pending");
    eq(st.lastBoot && st.lastBoot.rolledBack, true, "OTA 启动失败：记录启动回滚状态");
    eq(fs.readFileSync(path.join(ctx.appRoot, "web", "app.js"), "utf8"), OLD, "OTA 启动失败：回滚恢复旧文件");
    ok(!fs.existsSync(PENDING_PATH(ctx)), "OTA 启动失败：回滚后移除 pending.json");
    eq(boot2.updateInfo().available, true, "OTA 启动失败：回滚后可重新检测到新版");
    eq(st.latest && st.latest.available, true, "OTA 启动失败：回滚后状态接口可更新");
    ok(logs.some((line) => line.includes(`"event":"ota_rollback_ok"`)), "OTA 启动失败：日志记录回滚");
    boot2.stopScheduler();
  }

  // D. 恢复出厂后可用标志也应由当前生效版本派生。
  {
    const ctx = makeApp("factory-availability");
    const logs = [];
    const backupDir = path.join(ctx.dataDir, "updates", "backup", VERSION);
    fs.writeFileSync(path.join(ctx.appRoot, "web", "app.js"), NEW);
    fs.mkdirSync(path.dirname(STATE_PATH(ctx)), { recursive: true });
    fs.writeFileSync(STATE_PATH(ctx), JSON.stringify({ schema: 1, applied: [{ version: VERSION, appliedAt: 1, files: [{ path: "web/app.js", hadOriginal: true }], backupDir, tag: TAG, sha256: "" }], lastCheck: { at: Date.now(), latest: { version: VERSION, available: false } } }));
    const updater = makeUpdater(ctx, logs);
    await updater.preflight();
    eq(updater.status().version, VERSION, "OTA 恢复出厂：初始为已更新版本");
    eq(updater.updateInfo().available, false, "OTA 恢复出厂：已更新时无可用更新");
    await updater.restoreFactory("FACTORY_RESET");
    const st = updater.status();
    eq(st.version, BASE, "OTA 恢复出厂：版本回到基线");
    eq(st.applied.length, 0, "OTA 恢复出厂：清除生效记录");
    eq(updater.updateInfo().available, true, "OTA 恢复出厂：恢复后重新提示可更新");
    eq(st.latest && st.latest.available, true, "OTA 恢复出厂：状态接口恢复可用标志");
    const raw = JSON.parse(fs.readFileSync(STATE_PATH(ctx), "utf8"));
    eq(raw.lastCheck && raw.lastCheck.latest.available, true, "OTA 恢复出厂：持久化可用标志同步为是");
    eq(fs.readFileSync(path.join(ctx.appRoot, "web", "app.js"), "utf8"), OLD, "OTA 恢复出厂：恢复出厂旧文件");
    updater.stopScheduler();
  }

  await fsp.rm(tmp, { recursive: true, force: true });
}



section("手动上传更新包（issue #33）");

{
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-upload-"));
  const root = path.join(tmp, "app");
  fs.mkdirSync(path.join(root, "web"), { recursive: true });
  fs.mkdirSync(path.join(root, "server", "vendor"), { recursive: true });
  const oldApp = "console.log('manual-old');";
  fs.writeFileSync(path.join(root, "web", "app.js"), oldApp);
  fs.writeFileSync(path.join(root, "server", "vendor", "keep.mjs"), "export const keep = 1;");
  const nextApp = Buffer.from("console.log('manual-new');");
  const added = Buffer.from("export const manualAdded = true;");
  const gz = buildTarGz([
    { path: "web/app.js", data: nextApp },
    { path: "server/vendor/manual-added.mjs", data: added },
  ], { mtime: 1700000000 });
  const files = [
    { path: "web/app.js", sha256: crypto.createHash("sha256").update(nextApp).digest("hex"), size: nextApp.length },
    { path: "server/vendor/manual-added.mjs", sha256: crypto.createHash("sha256").update(added).digest("hex"), size: added.length },
  ];
  const base = { schema: 1, app: "hongguo-web", version: "0.20.0", releasedAt: "2026-12-18T00:00:00Z",
    archive: { name: "hongguo-web-patch-0.20.0.tar.gz", sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length },
    files, htmlUrl: "https://github.com/example/hongguo-web/releases/tag/v0.20.0" };
  const signed = signManifest(base, privatePem);
  let networkCalls = 0;
  const updater = createUpdater({ appRoot: root, dataDir: path.join(root, "data"), baseVersion: "0.19.1",
    logger: () => {}, restart: () => {}, publicKey: publicPem,
    fetchImpl: async () => { networkCalls += 1; throw new Error("offline"); },
    env: { UPDATE_REPO: "", UPDATE_MANIFEST_URL: "", UPDATE_RESTART: "0", UPDATE_ALLOW_UNSIGNED: "0" } });
  const uploadError = (u, manifest, archive) => { try { u.startUploadedApply({ manifest, archive }); return null; } catch (error) { return error; } };

  eq(updater.status().configured, false, "手动上传：未配置在线更新源也可用");
  let ue = uploadError(updater, base, gz);
  ok(ue && ue.code === "UPDATE_BAD_MANIFEST" && /缺少发布者签名/.test(ue.message), "手动上传：未签名清单被拒绝，不能绕过验签");
  ue = uploadError(updater, { ...signed, version: "0.20.1" }, gz);
  ok(ue && ue.code === "UPDATE_BAD_MANIFEST" && /签名校验失败/.test(ue.message), "手动上传：篡改已签名的版本号后验签失败");
  const badArchive = Buffer.from(gz); badArchive[badArchive.length - 1] ^= 0xff;
  ue = uploadError(updater, signed, badArchive);
  ok(ue && ue.code === "UPDATE_BAD_PATCH", "手动上传：补丁包末字节被改动时哈希校验失败");
  ue = uploadError(updater, signed, gz.subarray(0, gz.length - 1));
  ok(ue && ue.code === "UPDATE_BAD_PATCH", "手动上传：截断补丁包被大小校验拒绝");
  const olderSigned = signManifest({ ...base, version: "0.19.1" }, privatePem);
  ue = uploadError(updater, olderSigned, gz);
  ok(ue && ue.code === "UPDATE_NO_UPDATE", "手动上传：不高于当前版本的补丁被拒绝");
  eq(fs.readFileSync(path.join(root, "web", "app.js"), "utf8"), oldApp, "手动上传：所有被拒请求均未改动现有文件");
  eq(updater.status().pending, null, "手动上传：所有被拒请求均未产生 pending 记录");
  eq(updater.status().job.phase, "idle", "手动上传：校验失败不启动写入任务");

  const started = updater.startUploadedApply({ manifest: signed, archive: gz });
  eq(started.started, true, "手动上传：合法签名补丁已开始应用");
  eq(started.version, "0.20.0", "手动上传：返回目标版本");
  const st = updater.status();
  eq(st.pending && st.pending.version, "0.20.0", "手动上传：写入后记录待重启确认版本");
  eq(st.job.error, "", "手动上传：完整应用链路无错误");
  eq(st.job.phase, "restart_required", "手动上传：禁止自动重启时停在等待重启");
  eq(st.configured, false, "手动上传：成功后仍不需要在线更新源");
  eq(fs.readFileSync(path.join(root, "web", "app.js"), "utf8"), "console.log('manual-new');", "手动上传：已覆盖目标文件");
  eq(fs.readFileSync(path.join(root, "server", "vendor", "manual-added.mjs"), "utf8"), added.toString(), "手动上传：已创建归档中的新文件");
  eq(networkCalls, 0, "手动上传：全程未发起任何网络请求");
  ok(!fs.existsSync(path.join(root, "data", "updates", "staging", "0.20.0")), "手动上传：应用完成后清除了临时 staging");

  const newerSigned = signManifest({ ...base, version: "0.20.1" }, privatePem);
  ue = uploadError(updater, newerSigned, gz);
  ok(ue && ue.code === "UPDATE_PENDING", "手动上传：等待重启确认期间拒绝再次上传");
  eq(fs.readFileSync(path.join(root, "web", "app.js"), "utf8"), "console.log('manual-new');", "手动上传：重复上传被拒后文件保持已应用版本");
  await fsp.rm(tmp, { recursive: true, force: true });

  // 在线检查尚未结束时，手动上传必须被同一个单写者锁拒绝。
  const tmp2 = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-upload-busy-"));
  const root2 = path.join(tmp2, "app");
  fs.mkdirSync(path.join(root2, "web"), { recursive: true });
  fs.writeFileSync(path.join(root2, "web", "app.js"), "console.log('busy-old');");
  let releaseCheck;
  const gate = new Promise((resolve) => { releaseCheck = resolve; });
  const busyUpdater = createUpdater({ appRoot: root2, dataDir: path.join(root2, "data"), baseVersion: "0.19.1", logger: () => {}, restart: () => {},
    publicKey: publicPem, fetchImpl: async () => { await gate; throw new Error("offline"); },
    env: { UPDATE_REPO: "example/hongguo-web", UPDATE_RESTART: "0", UPDATE_PUBLIC_MIRRORS: "0", UPDATE_ALLOW_UNSIGNED: "0" } });
  const checking = busyUpdater.check({ force: true }).catch(() => null);
  let busyError = null; try { busyUpdater.startUploadedApply({ manifest: signed, archive: gz }); } catch (error) { busyError = error; }
  ok(busyError && busyError.code === "UPDATE_BUSY", "手动上传：在线检查进行中时被单写者锁拒绝");
  releaseCheck(); await checking;
  eq(fs.readFileSync(path.join(root2, "web", "app.js"), "utf8"), "console.log('busy-old');", "手动上传：忙时被拒不会改动文件");
  busyUpdater.stopScheduler();
  await fsp.rm(tmp2, { recursive: true, force: true });

  // HTTP 层：multipart 守卫、管理口令、内容/大小校验与真正的文件上传。
  const tmp3 = await fsp.mkdtemp(path.join(os.tmpdir(), "hg-upload-http-"));
  const hroot = path.join(tmp3, "app");
  fs.mkdirSync(path.join(hroot, "web"), { recursive: true });
  fs.writeFileSync(path.join(hroot, "web", "app.js"), "console.log('http-old');");
  const hUpdater = createUpdater({ appRoot: hroot, dataDir: path.join(hroot, "data"), baseVersion: "0.19.1", logger: () => {}, restart: () => {},
    publicKey: publicPem, fetchImpl: async () => { throw new Error("unexpected network"); },
    env: { UPDATE_REPO: "", UPDATE_MANIFEST_URL: "", UPDATE_RESTART: "0", UPDATE_ALLOW_UNSIGNED: "0" } });
  const makeUpdServer = (tok) => createServer({ provider: { metrics: () => ({}) }, sources: { activeId: "builtin", list: () => ({ sources: [{ id: "builtin" }] }) },
    catalog: {}, webDir: path.join(HERE, "..", "web"), version: "0.19.1", updater: hUpdater, token: tok });
  const formFor = (manifestText, archiveBuf) => {
    const form = new FormData();
    if (manifestText !== null) form.append("manifest", new Blob([manifestText], { type: "application/json" }), "update-manifest.json");
    if (archiveBuf !== null) form.append("archive", new Blob([archiveBuf], { type: "application/gzip" }), "patch.tar.gz");
    return form;
  };
  const openServer = makeUpdServer("");
  await new Promise((resolve) => openServer.listen(0, "127.0.0.1", resolve));
  const openBase = "http://127.0.0.1:" + openServer.address().port;
  try {
    const res = await fetch(openBase + "/api/update/upload", { method: "POST", body: formFor(JSON.stringify(signed), gz) });
    const body = await res.json();
    eq(res.status, 403, "手动上传接口：未设置站点口令时管理写入口默认拒绝");
    eq(body.code, "PROTECTED", "手动上传接口：无口令部署不能被匿名上传更新包");
    eq(fs.readFileSync(path.join(hroot, "web", "app.js"), "utf8"), "console.log('http-old');", "手动上传接口：匿名请求没有写入文件");
  } finally {
    await new Promise((resolve) => openServer.close(resolve));
  }

  const server = makeUpdServer("site-secret");
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const endpoint = baseUrl + "/api/update/upload";
  const auth = { authorization: "Bearer site-secret" };
  try {
    let res = await fetch(endpoint, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    let body = await res.json();
    eq(res.status, 400, "手动上传接口：JSON 请求体被拒（只允许 multipart/form-data）");
    eq(body.code, "BAD_INPUT", "手动上传接口：写接口 Content-Type 守卫保持有效");

    res = await fetch(endpoint, { method: "POST", body: formFor(JSON.stringify(signed), gz) });
    body = await res.json();
    eq(res.status, 401, "手动上传接口：设置了站点口令时未携带口令返回 401");

    res = await fetch(endpoint, { method: "POST", headers: auth, body: formFor(null, gz) });
    body = await res.json();
    eq(res.status, 400, "手动上传接口：缺少更新清单文件返回 400");
    ok(/同时上传/.test(body.error || ""), "手动上传接口：缺少清单时有明确提示");

    res = await fetch(endpoint, { method: "POST", headers: auth, body: formFor(JSON.stringify(base), gz) });
    body = await res.json();
    eq(body.code, "UPDATE_BAD_MANIFEST", "手动上传接口：未签名清单被 updater 验签拒绝");
    eq(res.status, 502, "手动上传接口：清单验签失败映射为 502");

    res = await fetch(endpoint, { method: "POST", headers: auth, body: formFor("not-json", gz) });
    body = await res.json();
    eq(body.code, "UPDATE_BAD_MANIFEST", "手动上传接口：畸形清单 JSON 返回明确错误");

    res = await fetch(endpoint, { method: "POST", headers: auth, body: formFor(JSON.stringify(signed), badArchive) });
    body = await res.json();
    eq(body.code, "UPDATE_BAD_PATCH", "手动上传接口：归档哈希不符被拒绝");
    eq(fs.readFileSync(path.join(hroot, "web", "app.js"), "utf8"), "console.log('http-old');", "手动上传接口：校验失败的请求没有写入文件");

    res = await fetch(endpoint, { method: "POST", headers: auth, body: formFor(JSON.stringify(signed), gz) });
    body = await res.json();
    eq(res.status, 202, "手动上传接口：合法清单与归档返回 202");
    eq(body.started, true, "手动上传接口：返回已启动标记");
    eq(body.version, "0.20.0", "手动上传接口：返回目标版本");
    eq(hUpdater.status().pending && hUpdater.status().pending.version, "0.20.0", "手动上传接口：服务端写入后进入待重启确认");
    eq(fs.readFileSync(path.join(hroot, "web", "app.js"), "utf8"), "console.log('manual-new');", "手动上传接口：multipart 二进制归档被完整还原并应用");
    eq(fs.readFileSync(path.join(hroot, "server", "vendor", "manual-added.mjs"), "utf8"), added.toString(), "手动上传接口：归档中的新文件成功落盘");

    res = await fetch(endpoint, { method: "POST", headers: auth, body: formFor(JSON.stringify(newerSigned), gz) });
    body = await res.json();
    eq(res.status, 409, "手动上传接口：有补丁待重启确认时返回 409");
    eq(body.code, "UPDATE_PENDING", "手动上传接口：待重启期间拒绝另一份更新包");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmp3, { recursive: true, force: true });
  }

  const webIndex = fs.readFileSync(path.join(HERE, "..", "web", "index.html"), "utf8");
  const webJs = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
  const webCss = fs.readFileSync(path.join(HERE, "..", "web", "style.css"), "utf8");
  ok(webIndex.includes('id="otaManualCard"') && webIndex.includes('id="otaManifestFile"') && webIndex.includes('id="otaArchiveFile"') && webIndex.includes('id="btnOtaUpload"'), "手动更新界面：设置页有清单/补丁包选择、上传按钮与入口卡片");
  ok(webIndex.includes('id="otaManualDownload"') && webIndex.includes("打开发布页手动下载"), "手动更新界面：提供发布页手动下载链接入口");
  ok(webJs.includes("request('/api/update/upload', null, { method: 'POST', body: form, timeoutMs: 300000 })"), "手动更新前端：以 multipart FormData 上传（不手写 Content-Type）");
  ok(webJs.includes("if (manifestFile.size > 2 * 1024 * 1024)") && webJs.includes("if (archiveFile.size > 64 * 1024 * 1024)"), "手动更新前端：上传前检查清单与补丁包大小上限");
  ok(webJs.includes("dl.href = manualLink") && webJs.includes("dl.removeAttribute('href')"), "手动更新前端：只在有安全发布页链接时展示下载入口");
  ok(webJs.includes("var manualLocked = busy || !!state.ota.busy || !!st.pending || !!st.restartRequired"), "手动更新前端：忙碌、待重启或等待命中时禁用上传与文件选择");
  ok(webCss.includes(".ota-manual-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))"), "手动更新界面：响应式文件选择布局已提供样式");
}


 section("推荐受众偏好与重排（issue #39）");

 {
   eq(normalizeAudience("male"), "male", "受众：male 原样保留");
   eq(normalizeAudience("男频"), "male", "受众：男频归一为 male");
   eq(normalizeAudience(" 女频 "), "female", "受众：女频归一为 female");
   eq(normalizeAudience("unknown-input"), "all", "受众：不认识的值回落到全部");
   eq(audienceLabel("female"), "女频", "受众：female 展示为女频");

   const basePool = [
     { id: "m1", title: "战神归来", bang: "榜一", score: 10 },
     { id: "m2", title: "战神归来第二季", bang: "榜一", score: 9 },
     { id: "f1", title: "闪婚老公", bang: "榜二", score: 8 },
     { id: "u1", title: "无名故事", bang: "榜三", score: 7 },
     { id: "m3", title: "修仙掌门", bang: "榜二", score: 6 },
     { id: "f2", title: "千金归来", bang: "榜三", score: 5 },
   ];
   eq(audienceProfile({ title: "战神归来" }).audience, "male", "受众：明确男频标题归 male");
   eq(audienceProfile({ title: "闪婚老公" }).audience, "female", "受众：明确女频标题归 female");
   eq(audienceProfile({ title: "无名故事" }).audience, "unknown", "受众：没有信号时保持待确认（unknown）");
   eq(familyKey(basePool[1]), familyKey(basePool[0]), "系列：第二季与第一季归并为一个系列");
   eq(familyKey({ title: "蜜梨传3" }), "蜜梨传", "系列：尾部数字季数能归并");

   const allOrder = arrangeRecommend(basePool, "all");
   eq(allOrder.length, basePool.length, "重排：全部模式不丢任何候选");
   eq(new Set(allOrder).size, basePool.length, "重排：全部模式不复制对象，只重排");
   eq(allOrder.map((it) => it.id).join(","), "m1,f1,u1,m3,f2,m2", "重排：四榜轮转在前，同系列后续季度放末尾");

   const maleOrder = arrangeRecommend(basePool, "male");
   eq(maleOrder.map((it) => it.id).join(","), "m1,m3,u1,m2", "男频：有把握的男频优先、待确认保留、确定女频移除");
   const femaleOrder = arrangeRecommend(basePool, "female");
   eq(femaleOrder.map((it) => it.id).join(","), "f1,f2,u1", "女频：有把握的女频优先、待确认保留、确定男频移除");
   eq(femaleOrder.some((it) => it.id.startsWith("m")), false, "女频：不混入确定男频的剧");
 }

 {
   const appSource = fs.readFileSync(path.join(HERE, "..", "web", "app.js"), "utf8");
   const indexHtml = fs.readFileSync(path.join(HERE, "..", "web", "index.html"), "utf8");
   const styleCss = fs.readFileSync(path.join(HERE, "..", "web", "style.css"), "utf8");
   ok(indexHtml.includes('id="audienceBar"') && indexHtml.includes('data-audience="male"') && indexHtml.includes('data-audience="female"'), "推荐界面：已加入全部/男频/女频选项");
   ok(indexHtml.includes("本地估算，仅供参考"), "推荐界面：明确标注偏好是本地关键词估算");
   ok(styleCss.includes(".audience-options") && styleCss.includes(".audience-btn.active"), "推荐界面：受众选项已有样式与选中态");
   ok(appSource.includes("api('/api/recommend', { page: 1, audience: aud }") && appSource.includes("postJson('/api/for-you', { seeds: seeds, audience: aud }"), "推荐请求：首次加载与猜你喜欢都携带受众偏好");
   ok(appSource.includes("audience: audiencePref()"), "推荐请求：翻页也携带当前受众偏好");
   ok(appSource.includes("syncAudienceBar();") && appSource.includes("var AUDIENCE_KEY = 'hg_audience';"), "推荐界面：列表渲染同步受众条，选择保存在 hg_audience");

   const from = appSource.indexOf("  // ---- 推荐受众偏好（全部 / 男频 / 女频）----");
   const to = appSource.indexOf("  function renderChips() {", from);
   ok(from > 0 && to > from, "推荐界面：app.js 能定位受众偏好函数段");
   const slice = appSource.slice(from, to);
   const store = new Map();
   const storage = { getItem(k) { return store.has(k) ? store.get(k) : null; }, setItem(k, v) { store.set(k, String(v)); } };
   const makeBtn = (value) => {
     const cls = new Set(value === "all" ? ["active"] : []);
     const attrs = { "data-audience": value, "aria-pressed": value === "all" ? "true" : "false" };
     return {
       classList: { toggle(name, on) { if (on) cls.add(name); else cls.delete(name); }, contains(name) { return cls.has(name); } },
       getAttribute(name) { return attrs[name]; },
       setAttribute(name, value) { attrs[name] = String(value); }, attrs,
     };
   };
   const buttons = [makeBtn("all"), makeBtn("male"), makeBtn("female")];
   const barCls = new Set(["hidden"]);
   const bar = { classList: { toggle(name, on) { if (on) barCls.add(name); else barCls.delete(name); }, contains(name) { return barCls.has(name); } } };
   const box = { children: buttons };
   const elements = { audienceBar: bar, audienceOptions: box };
   const stateStub = { mode: "home" };
   const reloads = [];
   const factory = new Function("localStorage", "$", "state", "loadRecommend", "loadForYou", slice + "\n return { audiencePref, syncAudienceBar, setAudiencePref };");
   const pref = factory(storage, (id) => elements[id] || null, stateStub, () => reloads.push("recommend"), () => reloads.push("foryou"));
   eq(pref.audiencePref(), "all", "前端偏好：默认全部");
   pref.syncAudienceBar();
   eq(bar.classList.contains("hidden"), true, "前端偏好：非推荐/猜你喜欢视图隐藏受众选项");
   stateStub.mode = "recommend";
   pref.syncAudienceBar();
   eq(bar.classList.contains("hidden"), false, "前端偏好：为你推荐显示受众选项");
   eq(buttons[0].getAttribute("aria-pressed"), "true", "前端偏好：默认全部按钮为选中态");
   pref.setAudiencePref("female");
   eq(storage.getItem("hg_audience"), "female", "前端偏好：选择女频后写入本地持久化");
   eq(reloads.join(","), "recommend", "前端偏好：切换后重载当前推荐页");
   pref.syncAudienceBar();
   eq(buttons[2].getAttribute("aria-pressed"), "true", "前端偏好：女频按钮同步选中态");
   eq(buttons[0].getAttribute("aria-pressed"), "false", "前端偏好：全部按钮同时取消选中态");
   stateStub.mode = "foryou";
   pref.setAudiencePref("male");
   eq(reloads.join(","), "recommend,foryou", "前端偏好：猜你喜欢页面切换后重载猜你喜欢而非推荐页");
   pref.setAudiencePref("bogus");
   eq(storage.getItem("hg_audience"), "all", "前端偏好：非法值回落到全部");
 }

 {
   const seenAud = [];
   const service = createRecommend({
     catalog: {
       async recommend(page, aud) { seenAud.push(aud); return { items: [
         { id: "m1", source: "hongguo", title: "战神归来", cover: "c", tags: [], desc: "" },
         { id: "m2", source: "hongguo", title: "修仙掌门", cover: "c", tags: [], desc: "" },
         { id: "f1", source: "hongguo", title: "闪婚老公", cover: "c", tags: [], desc: "" },
         { id: "u1", source: "hongguo", title: "无名故事", cover: "c", tags: [], desc: "" },
       ] }; },
       async home() { return { items: [] }; },
     },
     log: { error() {} },
   });
   const male = await service.forYou({ seeds: [], audience: "男频" });
   eq(male.basis.audience, "male", "猜你喜欢：传男频时结果记录 audience=male");
   eq(male.items.some((it) => audienceOf(it) === "female"), false, "猜你喜欢：男频过滤掉确定女频的候选");
   ok(male.items.some((it) => audienceOf(it) === "unknown") && male.items.some((it) => audienceOf(it) === "male"), "猜你喜欢：男频保留待确认与已确定男频候选");
   eq(seenAud.length, 2, "猜你喜欢：男频从推荐目录取两页候选");
   eq(seenAud.every((aud) => aud === "male"), true, "猜你喜欢：目录推荐同样收到归一化后的 male");

   const all = await service.forYou({ seeds: [], audience: "all" });
   eq(all.basis.audience, "all", "猜你喜欢：全部值返回 all 结果");
   eq(all.cached, false, "猜你喜欢：不同受众不会误用前一个受众的缓存");
   ok(all.items.some((it) => audienceOf(it) === "female"), "猜你喜欢：全部模式仍包含女频候选");
   const allAgain = await service.forYou({ seeds: [], audience: "all" });
   eq(allAgain.cached, true, "猜你喜欢：同受众同条件命中缓存");
   const maleAgain = await service.forYou({ seeds: [], audience: "male" });
   eq(maleAgain.basis.audience, "male", "猜你喜欢：男频缓存与全部缓存分开保存");
   ok(maleAgain.cached === true, "猜你喜欢：男频二次请求仍能命中自己的缓存");
 }

 {
   let gotGet = null, gotPost = null;
   const apiServer = createServer({
     provider: { metrics: () => ({}) },
     sources: { activeId: "builtin", list: () => ({ sources: [] }) },
     catalog: { async recommend(page, aud) { gotGet = { page, aud }; return { items: [], page, hasMore: false, total: 0 }; } },
     recommend: { async forYou(opts) { gotPost = opts; return { items: [], basis: { audience: opts.audience } }; } },
     webDir: path.join(HERE, "..", "web"),
     version: "0.0.0",
     token: "s3cret",
   });
   await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
   const apiBase = "http://127.0.0.1:" + apiServer.address().port;
   try {
     let res = await fetch(apiBase + "/api/recommend?page=2&audience=female", { headers: { authorization: "Bearer s3cret" } });
     await res.json();
     eq(res.status, 200, "推荐接口：GET 携带 audience 参数正常返回");
     eq(gotGet && gotGet.aud, "female", "推荐接口：GET audience 原样交给目录层归一化");
     eq(gotGet && gotGet.page, 2, "推荐接口：GET 仍正确解析 page 参数");
     res = await fetch(apiBase + "/api/for-you", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer s3cret" }, body: JSON.stringify({ seeds: [], audience: "female" }) });
     await res.json();
     eq(res.status, 200, "猜你喜欢接口：POST 携带 audience 正常返回");
     eq(gotPost && gotPost.audience, "female", "猜你喜欢接口：POST 把 audience 传给推荐服务");
   } finally {
     await new Promise((resolve) => apiServer.close(resolve));
   }
 }

await runPerfRegression({ ok, eq });

console.log("");
if (failures.length) {
  console.log("FAIL selftest: " + passed + " passed, " + failures.length + " failed");
  for (const item of failures) console.log("  - " + item);
  process.exit(1);
}
console.log("PASS selftest: " + passed + " assertions");
