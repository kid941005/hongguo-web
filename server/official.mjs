import path from "node:path";
import axios from "axios";
import { gzipSync } from "node:zlib";
import { randomBytes, createHash } from "node:crypto";
import argus from "./sign/argus.cjs";
import v5 from "./sign/v5.cjs";
import { fileURLToPath } from "node:url";
import { createDeviceStore } from "./device.mjs";
import { createSdkPlayback } from "./sdk-playback.mjs";

// 红果（番茄小说 App，aid=8662）官方播放取址。
//
// 取址顺序（v0.14.31）：preload → SDK v5（1080P）→ 单集 video_model（720P 兜底）→ 旧签名链。
//   - preload 无需签名/设备注册，实测可返回 360P–1080P 全档与 CENC 密钥，是首选入口。
//   - SDK v5 需要 Python3 + unicorn + pycryptodome，能取 1080P/720P 全档；生产镜像已内置。
//   - 单集 video_model 默认复用 60 秒设备身份（只有业务错误才换号），主机按 reading → b → hl → lf 回退。
//   - 单集与旧链的空正文 / 403 / 429 进入全局冷却；冷却期只保留 preload 与 SDK，不反复注册/轰炸上游。
// 旧链路（video_tab / multi_video_model）保留作最后兜底，纯 HTTP 签名对匿名设备多为 200 空正文。
// 紧急回退：HONGGUO_OFFICIAL_UNSIGNED=1 时改用旧的「无签名 + 注册身份」请求（仅在确认上游放开时使用）。
const MODEL_HOST = "https://api5-normal-sinfonlineb.fqnovel.com";
const MODEL_PATH = "/novel/player/multi_video_model/v1/";
const TAB_HOST = "https://api5-normal-sinfonlineb.fqnovel.com";
const TAB_PATH = "/reading/bookapi/video_tab/multi_video_model/v1/";

// ── preload 接口（2026-12-01 实测可用，无需签名）──────────────────────────────
// 上游在 2026-11 关闭了纯 HTTP 签名链路（一律 200 空正文），但 App 启动预热用的
// /novel/player/multi_video_model/preload/v1 仍然对匿名请求返回完整 video_model
// （360P–1080P 全档、HEVC + CENC）。这条链路不依赖设备注册/签名，是最稳的取址入口。
// 参数（query/UA/Referer/body）来自上游 App 的真实请求，实测 4 个 sinfonline 镜像均可用。
const PRELOAD_HOSTS = [
  "https://api5-normal-sinfonlineb.fqnovel.com",
  "https://api5-normal-sinfonlinec.fqnovel.com",
  "https://api5-normal-lq.fqnovel.com",
];
const PRELOAD_PATH = "/novel/player/multi_video_model/preload/v1";
const PRELOAD_QUERY =
  "klink_egdi=AAI29o4dI-eMiO73_SRSbZ_0By1v3fUSriNeu8-L951MoXhWT88pzj5B&iid=3788260546453235&device_id=538083340353620&ac=wifi&channel=oppo_8662_64&aid=8662&app_name=novelread&version_code=71532&version_name=7.1.5.32&device_platform=android&os=android&ssmix=a&device_type=SM-N9860&device_brand=Samsung&language=zh&os_api=28&os_version=9&manifest_version_code=71532&resolution=900*1600&dpi=320&update_version_code=71532&host_abi=arm64-v8a&dragon_device_type=pad&pv_player=71532&compliance_status=0&need_personal_recommend=1&player_so_load=1&is_android_pad_screen=0";
const PRELOAD_UA =
  "com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)";
const PRELOAD_BIZ_PARAM = {
  detail_page_version: 0,
  device_level: 3,
  disable_digg_stat: false,
  need_all_video_definition: true,
  need_mp4_align: false,
  use_os_player: false,
  use_server_dns: false,
  video_platform: 1024,
};

// ── V5 签名取址（2026-11-16 上游启用；旧 x-argus/x-ladon 已被判伪造，回 200 空正文）──
// 参考 jackotom/hongguo-drama 7.5 与 N3urda/hongguoTV / drpys：POST player/v1，
// 每发用 SM3 + x-helios/x-medusa/x-ss-stub 签名，设备档改用 PGT-AN10 / Android 12 / 7.4.3.32。
const PLAYER_HOST = "https://api5-normal-sinfonlineb.fqnovel.com";
const PLAYER_PATH = "/novel/player/multi_video_model/player/v1";
const V5_DEVICE = {
  aid: "8662",
  app_name: "novelread",
  version_code: "74332",
  version_name: "7.4.3.32",
  channel: "vivo_8662_64",
  device_platform: "android",
  device_type: "PGT-AN10",
  os_version: "12",
  update_version_code: "74332",
};
const V5_UA =
  "com.phoenix.read/73932 (Linux; U; Android 12; zh_CN_#Hans; PGT-AN10; Build/V417IR;tt-ok/3.12.13.20)";

// ── 0.16.30 单集 video_model 接口（currentApp 协议）────────────────────────────
// hongguoTV 0.16.30 改用 App 当前版本的单集接口：query 74332→74732 / 7.4.7.32，
// 正文是「扁平 JSON」而不是 mixed_video_id_map，且响应直接从 data.video_model 取。
// 该接口经 reading.snssdk.com，签名仍需 V5（x-khronos/x-helios/x-medusa）。
const CURRENT_APP_HOSTS = [
  "reading.snssdk.com",
  "api5-normal-sinfonlineb.fqnovel.com",
  "api5-normal-hl.fqnovel.com",
  "api5-normal-lf.fqnovel.com",
];
const CURRENT_APP_PATH = "/novel/player/video_model/v1/";

// 取址计划（纯函数，便于 selftest 钉住顺序与冷却语义）：
//   默认：video_tab(1080P) → preload → SDK → currentApp(720P) → 旧签名链
//   first：currentApp → preload → SDK → video_tab → 旧签名链
//   冷却：跳过 currentApp 与旧签名链，只保留 preload / SDK。
export function officialFetchPlan({ currentAppMode = "1", sdkAvailable = false, cooling = false } = {}) {
  const mode = String(currentAppMode == null ? "" : currentAppMode).trim().toLowerCase();
  const off = mode === "0" || mode === "off" || mode === "false";
  const first = mode === "first";
  const coolingNow = Boolean(cooling);
  const currentApp = !off && !coolingNow;
  // video_tab GET 与单集 POST 共用 currentApp 开关与冷却：前者能取 1080P，后者通常只有 720P。
  const currentAppTab = currentApp;
  const order = [];
  // 实测（2026-12）video_tab 是同画质里最快且唯一稳定的取址通道（约 0.5s，直接给 1080P），
  // 先试它可避免每次起播先白等 preload 空响应与 SDK 失败（合计约 3.3s）。
  if (!first && currentAppTab) order.push("currentAppTab");
  if (first && currentApp) order.push("currentApp");
  order.push("preload");
  if (sdkAvailable) order.push("sdk");
  if (!first && currentApp) order.push("currentApp");
  if (first && currentAppTab) order.push("currentAppTab");
  if (!coolingNow) order.push("signed");
  return {
    mode,
    off,
    cooling: coolingNow,
    preload: true,
    sdk: Boolean(sdkAvailable),
    firstCurrentApp: first && currentApp,
    currentApp,
    currentAppTab,
    signed: !coolingNow,
    order,
  };
}
const CURRENT_APP_DEVICE = {
  aid: "8662",
  app_name: "novelread",
  version_code: "74732",
  version_name: "7.4.7.32",
  update_version_code: "74732",
  manifest_version_code: "74732",
  os: "android",
  ssmix: "a",
  channel: "update_64",
  device_platform: "android",
  device_type: "25053RT47C",
  device_brand: "Redmi",
  os_version: "16",
  os_api: "36",
  ac: "wifi",
  language: "zh",
  host_abi: "arm64-v8a",
};
const CURRENT_APP_UA = "okhttp/4.12.0";
// currentApp 协议的 video_tab GET：与单集 POST 共用 7.4.7.32 设备档，但走播放器 GET。
// 上游 0.16.30 的 addPreferredQuality 用它把「单集 POST 只有 720P」补到 1080P。
const CURRENT_APP_TAB_HOSTS = [
  "api5-normal-sinfonlineb.fqnovel.com",
  "api5-normal-hl.fqnovel.com",
  "api5-normal-lf.fqnovel.com",
];
const CURRENT_APP_TAB_PATH = "/reading/bookapi/video_tab/multi_video_model/v1/";
const CURRENT_APP_TAB_UA =
  "com.phoenix.read/73932 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; " +
  "Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";
// 2026-12 上游 drama 10.7.1 的 player 签名族单集入口。multi 在本地实测仍为空正文，
// 单集 GET 可返回完整的 1080P 五档；它只作为下面 V5 video_tab 无模型时的兜底。
const PLAYER_SINGLE_TAB_URL = "https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/video_tab/video_model/v1/";
const PLAYER_SINGLE_DEVICE = {
  aid: "8662",
  app_name: "novelread",
  version_code: "74332",
  version_name: "7.4.3.32",
  channel: "vivo_8662_64",
  device_platform: "android",
  device_type: "PGT-AN10",
  os_version: "12",
  update_version_code: "74332",
};
const signPlaybackV5 = v5.signPlaybackV5;

// 空响应后的全局冷却：这段时间内不再打上游，直接让调用方回落 360P 兼容通道。
const EMPTY_COOLDOWN = 90 * 1000;

// 参考实现的设备基座（红果 7.1.3.32 / Redmi 25053RT47C 匿名档）。
// 注意：video_tab 用 73932 播放器版本、旧 POST 链路用 74332，两处版本不同，不能混用。
const BASE_DEVICE = {
  ac: "wifi",
  channel: "update_64",
  aid: "8662",
  app_name: "novelread",
  version_code: "71332",
  version_name: "7.1.3.32",
  device_platform: "android",
  os: "android",
  ssmix: "a",
  device_type: "25053RT47C",
  device_brand: "Redmi",
  language: "zh",
  os_api: "36",
  os_version: "16",
  manifest_version_code: "71332",
  resolution: "1280*2772",
  dpi: "520",
  update_version_code: "71332",
  host_abi: "arm64-v8a",
  dragon_device_type: "phone",
  pv_player: "71332",
  compliance_status: "0",
  need_personal_recommend: "1",
  player_so_load: "1",
  is_android_pad_screen: "0",
};
const VIDEO_TAB_DEVICE = {
  ...BASE_DEVICE,
  version_code: "73932",
  version_name: "7.3.9.32",
  manifest_version_code: "73932",
  update_version_code: "73932",
  pv_player: "73932",
};
const PLAYBACK_DEVICE = {
  ...BASE_DEVICE,
  version_code: "74332",
  version_name: "7.4.3.32",
  manifest_version_code: "74332",
  update_version_code: "74332",
  pv_player: "74332",
};

// UA 里的版本号必须与 device.version_code 同步（参考实现就是 replace 出来的）。
const VIDEO_UA_TEMPLATE =
  "com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; " +
  "Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";

const UA = VIDEO_UA_TEMPLATE.replace("71332", "73932");
// 旧无签名兜底路径沿用的参数名（等价映射）。
const DEVICE_PARAMS = PLAYBACK_DEVICE;
const TAB_DEVICE_PARAMS = BASE_DEVICE;

const BIZ_PARAM = {
  detail_page_version: 0,
  device_level: 3,
  disable_digg_stat: false,
  need_all_video_definition: true,
  need_mp4_align: false,
  use_os_player: false,
  use_server_dns: false,
  video_platform: 1024,
};

const MODEL_TTL = 10 * 60 * 1000; // 模型缓存 10 分钟（签名 URL 有效期约 6 小时）
const MODEL_FAIL_TTL = 10 * 1000; // 失败缓存 10 秒，避免反复打上游风控
const DEVICE_TTL = 6 * 60 * 60 * 1000;
const MODEL_TIMEOUT = 12000;

// 质量档位：按分辨率从高到低，前端清晰度菜单直接用。

// 与 Python urllib.parse.quote / 官方客户端的编码保持一致（额外转义 !'()），
// 因为 x-argus 的 query hash 覆盖整串 query，编码方式必须与实际 URL 完全相同。
function encodeValue(value) {
  return encodeURIComponent(String(value == null ? "" : value)).replace(/[!'()]/g, (ch) =>
    "%" + ch.charCodeAt(0).toString(16).toUpperCase()
  );
}

function buildQuery(values) {
  return Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => encodeValue(key) + "=" + encodeValue(value))
    .join("&");
}

export function dataDir() {
  const fromEnv = process.env.DATA_DIR;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
}

// 纯函数：给定集号/身份/时间戳即可算出签名请求（导出以便 selftest 用金标向量对拍）。
export function signPlaybackRequest({ epId, identity, ts, ticket, randField, ladonRandom, legacy }) {
  // 未显式给出时生成随机源（生产路径），测试时传入固定值以便对拍。
  if (randField === undefined || randField === null) randField = randomBytes(4).readInt32LE(0);
  if (!ladonRandom) ladonRandom = randomBytes(4);
  else if (!Buffer.isBuffer(ladonRandom)) ladonRandom = Buffer.from(ladonRandom);
  const device = legacy ? PLAYBACK_DEVICE : VIDEO_TAB_DEVICE;
  const base = { ...device, device_id: identity.device_id, iid: identity.iid };
  if (identity.cdid) base.cdid = identity.cdid;
  const values = legacy
    ? {}
    : {
        video_id: String(epId),
        video_id_type: "0",
        device_level: "1",
        need_all_video_definition: "1",
        need_mp4_align: "0",
        use_os_player: "0",
        video_platform: "1024",
        source: "0",
        from_video_id: "",
      };
  const query = buildQuery({ ...base, ...values, ts: String(ts), _rticket: String(ticket) });
  const payload = JSON.stringify({
    biz_param: BIZ_PARAM,
    mixed_video_id_map: { 1004: [String(epId)] },
  });
  const body = legacy ? gzipSync(Buffer.from(payload, "utf8")) : null;
  // x-ss-stub 是「请求体（gzip 后字节）的 md5」，大写。
  const stub = body ? createHash("md5").update(body).digest("hex") : "";
  // ★ installId 必须传空串：带上 iid 时 x-argus 直接判伪造，上游回 200 空正文。
  const headers = {
    "User-Agent": VIDEO_UA_TEMPLATE.replace("71332", device.version_code),
    Accept: "application/json; charset=utf-8,application/x-protobuf",
    "x-ss-req-ticket": String(ts * 1000),
    "sdk-version": "2",
    "x-xs-from-web": "0",
    "passport-sdk-version": legacy ? "5051452" : "50561",
    "x-ss-dp": String(device.aid),
    "x-khronos": String(ts),
    "x-ladon": argus.Ladon.encrypt(ts, argus.PlayerSigner.LICENSE_ID, 8662, ladonRandom),
    "x-argus": argus.Argus.sign(
      query,
      stub,
      ts,
      8662,
      argus.PlayerSigner.LICENSE_ID,
      identity.device_id,
      "",
      randField
    ),
    "x-tt-dt": "",
    "x-tt-store-region": "cn",
    "x-tt-store-region-src": "did",
  };
  if (body) {
    headers["Content-Type"] = "application/json; charset=UTF-8";
    headers["Content-Encoding"] = "gzip";
    headers["x-ss-stub"] = stub;
  } else {
    headers["x-tt-request-tag"] = "t=0;n=0";
  }
  return {
    url: (legacy ? MODEL_HOST + MODEL_PATH : TAB_HOST + TAB_PATH) + "?" + query,
    method: legacy ? "post" : "get",
    body,
    headers,
  };
}

// 红果 7.10.7+ 的 player 签名族（drama 10.7.1 的 signPlayer）。与 V5 不同，
// 这里 x-argus 的 installId 必须固定为空串；x-ss-stub 是空体摘要（不发送非空值）。
// 导出纯函数：固定时间/随机源即可与上游金标向量逐字节对拍。
export function signPlayerSingleRequest({ epId, identity, now, ts, randField, ladonRandom } = {}) {
  if (randField === undefined || randField === null) randField = randomBytes(4).readInt32LE(0);
  if (!ladonRandom) ladonRandom = randomBytes(4);
  else if (!Buffer.isBuffer(ladonRandom)) ladonRandom = Buffer.from(ladonRandom);
  const ticket = typeof now === "number" ? now : Date.now();
  const khronos = typeof ts === "number" ? ts : Math.floor(ticket / 1000);
  // 参数顺序与上游 tabRequest 一致，签名覆盖最终 query 字节。
  const values = {
    ...PLAYER_SINGLE_DEVICE,
    iid: String(identity.iid),
    cdid: String(identity.cdid || ""),
    device_id: String(identity.device_id),
    video_id: String(epId),
    video_id_type: "0",
    device_level: "1",
    need_all_video_definition: "true",
    need_mp4_align: "false",
    use_os_player: "false",
    video_platform: "1024",
    source: "0",
    from_video_id: "",
    ts: String(khronos),
    _rticket: String(ticket),
  };
  const query = buildQuery(values);
  const licenseId = argus.PlayerSigner.LICENSE_ID;
  const headers = {
    "User-Agent": VIDEO_UA_TEMPLATE.replace("71332", PLAYER_SINGLE_DEVICE.version_code),
    Accept: "application/json; charset=utf-8,application/x-protobuf",
    "x-ss-req-ticket": String(khronos * 1000),
    "sdk-version": "2",
    "x-xs-from-web": "0",
    "passport-sdk-version": "5051452",
    "x-ss-dp": PLAYER_SINGLE_DEVICE.aid,
    "x-khronos": String(khronos),
    "x-ladon": argus.Ladon.encrypt(khronos, licenseId, 8662, ladonRandom),
    // 空请求体：stub=""；installId 固定 ""（不能传 iid），否则上游回 200 空正文。
    "x-argus": argus.Argus.sign(query, "", khronos, 8662, licenseId, String(identity.device_id), "", randField),
    "x-ss-stub": "",
    "Content-Type": "application/json; charset=UTF-8",
  };
  return { url: PLAYER_SINGLE_TAB_URL + "?" + query, method: "get", body: null, headers };
}

// 解析 player 签名族单集响应：data.video_model 可能是对象、JSON 串或 Base64 JSON。
// 只接受本集、可播放且带非空 video_list 的模型；校验逻辑对齐上游 fetchSingleEpisodeModel。
export function parsePlayerSingleResponse(text, epId) {
  const raw = typeof text === "string" ? text : JSON.stringify(text == null ? "" : text);
  if (!raw.trim()) throw new Error("video_tab(player) 空响应");
  const preserveIds = (value) => value.replace(
    /("(?:vid|episode_id|video_id)"\s*:\s*)(-?\d{16,})(?=\s*[,}\]])/g,
    '$1"$2"'
  );
  let root;
  try { root = JSON.parse(preserveIds(raw)); }
  catch { throw new Error("video_tab(player) 响应不是 JSON"); }
  if (!root || typeof root !== "object" || Array.isArray(root))
    throw new Error("video_tab(player) 响应不是对象");
  const businessCode = (row) => {
    const value = row && (row.code != null ? row.code : row.Code);
    return Number(value != null ? value : 0);
  };
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data) ? root.data : {};
  let model = data.video_model;
  if (typeof model === "string") {
    const encoded = model.trim();
    if (!encoded) throw new Error("video_tab(player) 缺少 video_model");
    try {
      const json = encoded.startsWith("{") ? encoded : Buffer.from(encoded, "base64").toString("utf8");
      model = JSON.parse(preserveIds(json));
    } catch { throw new Error("video_tab(player) 的 video_model 无法解析"); }
  }
  if (!model || typeof model !== "object" || Array.isArray(model))
    throw new Error(data.video_model ? "video_tab(player) 单集播放信息无效" : "video_tab(player) 缺少 video_model");
  for (const row of [root, data, model]) {
    if (businessCode(row) !== 0) throw new Error("video_tab(player) 返回业务错误码 " + businessCode(row));
    if ([row.can_play, row.has_permission].some((flag) => /^(false|0)$/i.test(String(flag))))
      throw new Error("video_tab(player) 暂未提供本集播放信息");
    const rawVideoId = row.video_id == null ? "" : String(row.video_id).trim();
    const numericVideoId = /^[1-9]\d*$/.test(rawVideoId) ? rawVideoId : null;
    if ([row.vid, row.episode_id, numericVideoId].some((id) => {
      const value = id == null ? "" : String(id).trim();
      return value && value !== "0" && value !== String(epId);
    })) throw new Error("video_tab(player) 返回的分集编号与请求不符");
  }
  if (!Array.isArray(model.video_list) || !model.video_list.length)
    throw new Error("video_tab(player) 没有 video_list");
  return model;
}

export function createOfficial({ register, deriveContentKey, devices, sdk } = {}) {
  if (typeof register !== "function" || typeof deriveContentKey !== "function")
    throw new Error("createOfficial 需要 register / deriveContentKey");

  const cache = new Map(); // epId -> { time, value } | { time, error }
  // 2026-11-23 起上游把播放授权升级为 SDK 门控：纯 HTTP 签名一律 200 空正文。
  // 优先用官方 SDK v5 取 model（可拿到 1080P/720P 全档 + CENC 密钥），失败再走旧的签名链。
  // 允许注入 SDK 适配器（selftest 用假实现钉住「SDK 先于 currentApp」的顺序）；
  // 生产不传时按环境变量创建真实子进程通道。
  const sdkPlayback =
    sdk !== undefined
      ? sdk
      : String(process.env.HONGGUO_SDK_PLAYBACK || "1") === "0"
        ? null
        : createSdkPlayback();
  const CACHE_MAX = Math.max(16, Number(process.env.HONGGUO_MODEL_CACHE_MAX || 512) || 512);
  // 写入统一走这里：刷新插入顺序 + 超上限时淘汰最旧，避免长期运行内存单调增长。
  function _remember(key, entry, token) {
    // 旧一代请求（已被 invalidate / clearCache / force 取代或中止）不得回填任何值或失败缓存。
    if (token && (!token.active || token.key !== key)) return false;
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      cache.delete(oldest);
    }
    return true;
  }
  // epId -> { token, task }（同一集并发请求合并；每次取址有独立代次与 AbortController）
  const inflight = new Map();
  let generationSeq = 0;
  function abortError(reason) {
    if (reason instanceof Error && reason.officialAborted) return reason;
    const message = reason instanceof Error ? reason.message : (reason == null ? "官方取址已取消" : String(reason));
    const error = new Error(message || "官方取址已取消");
    error.name = "AbortError";
    error.code = "OFFICIAL_ABORTED";
    error.officialAborted = true;
    return error;
  }
  function throwIfAborted(signal) {
    if (signal && signal.aborted) throw abortError(signal.reason);
  }
  function raceAbort(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError(signal.reason));
      let done = false;
      const onAbort = () => { if (done) return; done = true; reject(abortError(signal.reason)); };
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => { if (done) return; done = true; signal.removeEventListener("abort", onAbort); resolve(value); },
        (error) => { if (done) return; done = true; signal.removeEventListener("abort", onAbort); reject(error); }
      );
    });
  }
  function cancelInflight(key, reason) {
    const running = inflight.get(key);
    if (!running) return false;
    inflight.delete(key);
    running.token.active = false;
    running.token.controller.abort(abortError(reason));
    return true;
  }
  // 设备身份（B3）：持久化 + 校验 + 节流轮换都交给 device.mjs，
  // 这里只负责「什么时候用旧身份、什么时候必须换」。
  // 身份仓库允许由调用方注入：搜索通道与播放通道必须共用同一份设备身份，
  // 否则两个通道各自注册、各自轮换，等于凭空多一倍设备 churn（更容易撞风控）。
  const store =
    devices ||
    createDeviceStore({
      file: path.join(dataDir(), "device.json"),
      envId: process.env.HONGGUO_DEVICE_ID,
      envIid: process.env.HONGGUO_INSTALL_ID,
      register,
    });

  const stats = {
    requests: 0,
    ok: 0,
    empty: 0,
    signed: 0,
    failed: 0,
    rotated: 0,
    lastError: "",
    lastErrorAt: 0,
    registered: 0,
    invalidated: 0,
    currentAppOk: 0,
    currentAppFailed: 0,
    currentAppSkipped: 0,
    currentAppRetries: 0,
    currentAppRisk: 0,
    currentAppHttp: 0,
    currentAppTabOk: 0,
    currentAppTabFailed: 0,
    lastCurrentAppTabError: "",
    playerSingleOk: 0,
    playerSingleFailed: 0,
    lastPlayerSingleError: "",
    // 最近一次取址的通道耗时（毫秒），只用于观测起播瓶颈；不含任何上游原文。
    lastFetch: null,
  };
  // 空响应后的全局冷却截止时间（见 EMPTY_COOLDOWN）。
  let quietUntil = 0;
  // 播放取址用的设备身份（含 cdid）。60 秒内复用，只有业务错误才换号。
  let playIdentity = null;
  let playIdentityAt = 0;
  // 设备身份现状随 /api/metrics 一起暴露（source / 轮换次数 / 被节流次数），只含脱敏设备号。
  Object.defineProperty(stats, "device", {
    get: () => {
      const base = store.stats();
      const id = playIdentity && playIdentity.device_id ? String(playIdentity.device_id) : "";
      // 播放通道身份脱敏后暴露给 /api/metrics，便于确认当前设备与最近一次换号时间。
      const masked = id ? (id.length <= 8 ? "***" : id.slice(0, 4) + "***" + id.slice(-3)) : "";
      return { ...base, playDevice: masked, playDeviceAt: playIdentityAt };
    },
    enumerable: true,
  });
  Object.defineProperty(stats, "cooldown", {
    get: () => ({ active: Date.now() < quietUntil, until: quietUntil }),
    enumerable: true,
  });

  function markError(error) {
    stats.failed += 1;
    stats.lastError = String((error && error.message) || error).slice(0, 300);
    stats.lastErrorAt = Date.now();
  }

  // 播放取址的身份：必须带 cdid（与注册 payload 同一份）。
  // 默认复用 60 秒内的身份；只有 currentApp 业务错误才 fresh=true 换号，
  // 避免每次取址都注册、把注册接口打成风控（对齐 hongguoTV 的 PlaybackDeviceSession）。
  async function getPlayIdentity(fresh = false) {
    if (!fresh && playIdentity && Date.now() - playIdentityAt < 60 * 1000) return playIdentity;
    let identity;
    const pinned = String(process.env.HONGGUO_DEVICE_ID || "").trim();
    if (pinned) {
      // store 里的身份是共享对象：浅拷贝后再补 cdid，避免把一次性 cdid 写回长期身份。
      identity = { ...(await store.get({ maxAgeMs: DEVICE_TTL })) };
      if (!identity.cdid)
        identity.cdid = randomBytes(16).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
    } else {
      identity = await register();
      stats.registered += 1;
    }
    playIdentity = identity;
    playIdentityAt = Date.now();
    return identity;
  }

  // 非签名兜底路径统一走持久化身份仓库（旧行为，只在 HONGGUO_OFFICIAL_UNSIGNED=1 时用）。
  async function getPlainIdentity(fresh = false) {
    const identity = fresh
      ? await store.refresh("fresh")
      : await store.get({ maxAgeMs: DEVICE_TTL });
    if (identity.source !== "env") stats.registered = store.stats().registers;
    return identity;
  }

  function parseModel(text, epId) {
    const root = JSON.parse(text);
    if (!root || typeof root !== "object") throw new Error("model 响应不是对象");
    const code = Number(root.code != null ? root.code : root.Code != null ? root.Code : 0);
    if (code !== 0) throw new Error("model 返回错误码 " + code);
    const data = root.data || {};
    // 只认本集条目：以前缺条目时静默回落到第一条，会把「第 30 集」播成「第 1 集」（review S7）。
    const entry = data[String(epId)];
    if (!entry || typeof entry !== "object") throw new Error("model 响应缺少本集条目");
    let model = entry.video_model;
    if (typeof model === "string") model = JSON.parse(model);
    if (!model || !Array.isArray(model.video_list) || !model.video_list.length)
      throw new Error("model 没有 video_list");
    return model;
  }

  // video_tab 的响应结构与 multi_video_model 不同：data.video_model_data[epId].video_model。
  function parseTabModel(text, epId) {
    const root = JSON.parse(text);
    if (!root || typeof root !== "object") throw new Error("video_tab 响应不是对象");
    const code = Number(root.code != null ? root.code : root.Code != null ? root.Code : 0);
    if (code !== 0) throw new Error("video_tab 返回错误码 " + code);
    const data = root.data || {};
    const rows = data.video_model_data || data;
    const entry = rows && typeof rows === "object" ? rows[String(epId)] : null;
    if (!entry || typeof entry !== "object") throw new Error("video_tab 响应缺少本集条目");
    let model = entry.video_model;
    if (typeof model === "string") model = JSON.parse(model);
    if (!model || !Array.isArray(model.video_list) || !model.video_list.length)
      throw new Error("video_tab 没有 video_list");
    return model;
  }

  // player/v1 的响应结构：data['1004'][epId].video_model（或 data.video_model_data[epId]）。
  function parsePlayerModel(text, epId) {
    const root = JSON.parse(text);
    if (!root || typeof root !== "object") throw new Error("player 响应不是对象");
    const code = Number(root.code != null ? root.code : root.Code != null ? root.Code : 0);
    if (code !== 0) throw new Error("player 返回错误码 " + code);
    const data = root.data || {};
    const rows = data["1004"] || data.video_model_data || data;
    const entry = rows && typeof rows === "object" ? rows[String(epId)] : null;
    if (!entry || typeof entry !== "object") throw new Error("player 响应缺少本集条目");
    let model = entry.video_model;
    if (typeof model === "string") model = JSON.parse(model);
    if (!model || typeof model !== "object" || Array.isArray(model)) throw new Error("player 没有 video_model");
    if (!Array.isArray(model.video_list) || !model.video_list.length) throw new Error("player 没有 video_list");
    return model;
  }

  // currentApp 单集接口的响应：优先 data.video_model（object 或 JSON string），
  // 兼容 data['1004'][epId].video_model。
  function parseCurrentAppModel(text, epId) {
    const root = JSON.parse(text);
    if (!root || typeof root !== "object") throw new Error("video_model 响应不是对象");
    const code = Number(root.code != null ? root.code : root.Code != null ? root.Code : 0);
    if (code !== 0) throw new Error("video_model 返回错误码 " + code);
    const data = root.data || {};
    let model = data.video_model;
    if (typeof model === "string") model = JSON.parse(model);
    // data.video_model 可能是空对象，此时应回退到 data['1004'][epId] / video_model_data 中的有效条目。
    if (!model || typeof model !== "object" || Array.isArray(model) || Object.keys(model).length === 0) {
      const rows = data["1004"] || data.video_model_data || data;
      const entry = rows && typeof rows === "object" ? rows[String(epId)] : null;
      model = entry && typeof entry === "object" ? entry.video_model : null;
      if (typeof model === "string") model = JSON.parse(model);
    }
    if (!model || typeof model !== "object" || Array.isArray(model)) throw new Error("video_model 响应缺少 model");
    if (!Array.isArray(model.video_list) || !model.video_list.length) throw new Error("video_model 没有 video_list");
    return model;
  }

  // 单集 video_model（0.16.30 currentApp 协议）：POST /novel/player/video_model/v1/
  // 扁平 JSON 正文，device_level=4 保留 HEVC；签名走 V5（字段 21=369 / 7.4.7.32）。
  // v0.14.31 对抗性审查修复：
  //   - 身份默认复用 60 秒缓存；只有业务错误才换新身份，避免每次取址都注册；
  //   - 主机按 reading → b → hl → lf 回退；403/429/空正文进入全局冷却，不再打镜像；
  //   - 冷却期内直接跳过，由调用方继续 SDK/旧链或回落 360P。
  async function currentAppRequest({ epId, host, identity, signal }) {
    const values = {
      ...CURRENT_APP_DEVICE,
      iid: String(identity.iid),
      cdid: String(identity.cdid || ""),
      device_id: String(identity.device_id),
    };
    const payload = JSON.stringify({
      video_id: String(epId),
      video_id_type: 0,
      device_level: 4,
      need_all_video_definition: true,
      need_mp4_align: false,
      use_os_player: false,
      video_platform: 1024,
      source: 4,
      from_video_id: "",
    });
    const body = gzipSync(Buffer.from(payload, "utf8"));
    const base = "https://" + host + CURRENT_APP_PATH;
    const signed = signPlaybackV5({ base, values, body, now: Date.now() });
    throwIfAborted(signal);
    stats.requests += 1;
    stats.signed += 1;
    let resp;
    try {
      resp = await axios.request({
        signal,
        url: signed.url,
        method: "post",
        headers: {
          ...signed.headers,
          "User-Agent": CURRENT_APP_UA,
          Accept: "application/json",
          "Content-Type": "application/json; charset=utf-8",
          "Content-Encoding": "gzip",
          "x-ss-stub": createHash("md5").update(body).digest("hex").toUpperCase(),
        },
        data: body,
        timeout: MODEL_TIMEOUT,
        responseType: "text",
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        transformRequest: [(data) => data],
        validateStatus: () => true,
      });
      // 自定义适配器/慢响应即使没理会 signal，晚到的旧响应也不得继续改写冷却或统计。
      throwIfAborted(signal);
    } catch (error) {
      throwIfAborted(signal);
      const wrapped = new Error("video_model 网络错误: " + String((error && error.message) || error).slice(0, 160));
      wrapped.code = "CURRENT_APP_TRANSIENT";
      throw wrapped;
    }
    const label = "video_model";
    if (resp.status === 403 || resp.status === 429) {
      stats.currentAppRisk = (stats.currentAppRisk || 0) + 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      const error = new Error(label + " HTTP " + resp.status + "（风控）");
      error.code = "CURRENT_APP_RISK";
      throw error;
    }
    const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
    if (resp.status !== 200) {
      stats.currentAppHttp = (stats.currentAppHttp || 0) + 1;
      const error = new Error(label + " HTTP " + resp.status);
      error.code = resp.status >= 500 ? "CURRENT_APP_TRANSIENT" : "CURRENT_APP_HTTP";
      throw error;
    }
    if (!text.trim()) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      const error = new Error(label + " 空响应（上游限流）");
      error.code = "CURRENT_APP_EMPTY";
      throw error;
    }
    try {
      return parseCurrentAppModel(text, epId);
    } catch (error) {
      stats.currentAppRetries = (stats.currentAppRetries || 0) + 1;
      error.code = "CURRENT_APP_PARSE";
      throw error;
    }
  }

  async function currentAppFetch({ epId, options = {} } = {}) {
    const signal = options.signal;
    throwIfAborted(signal);
    // 官网兜底返回的 v1_ 字符串不是 App video_id，单集接口只接受纯数字 vid；直接跳过。
    if (!/^[1-9]\d{9,29}$/.test(String(epId))) {
      stats.currentAppSkipped = (stats.currentAppSkipped || 0) + 1;
      return null;
    }
    if (Date.now() < quietUntil) {
      stats.currentAppSkipped = (stats.currentAppSkipped || 0) + 1;
      return null;
    }
    const hosts = Array.isArray(options.currentAppHosts) && options.currentAppHosts.length
      ? options.currentAppHosts
      : CURRENT_APP_HOSTS;
    let identity = await getPlayIdentity(Boolean(options.freshIdentity));
    throwIfAborted(signal);
    let rotated = false;
    let lastError = null;
    for (const host of hosts) {
      for (;;) {
        try {
          return await currentAppRequest({ epId, host, identity, signal });
        } catch (error) {
          throwIfAborted(signal);
          lastError = error;
          const code = error && error.code;
          if (code === "CURRENT_APP_RISK" || code === "CURRENT_APP_EMPTY") throw error;
          if (code === "CURRENT_APP_PARSE" && !rotated && !options.freshIdentity) {
            rotated = true;
            identity = await getPlayIdentity(true);
            continue;
          }
          break;
        }
      }
    }
    throw lastError || new Error("video_model 取址失败");
  }
  // ── 签名请求（主路径）：query / header / body 与参考实现逐字段一致 ──────────────
  // legacy=false → 签名 GET video_tab（73932 播放器档）；legacy=true → 签名 POST multi_video_model（74332）。
  const signedRequest = (args) => signPlaybackRequest(args);


  // V5 签名取址：POST player/v1，body 为 gzip(payload)，签名头覆盖 query+body。
  async function v5Fetch({ epId, alternate = false, options = {} }) {
    throwIfAborted(options.signal);
    const identity = await getPlayIdentity(Boolean(options.freshIdentity));
    throwIfAborted(options.signal);
    const payload = JSON.stringify({
      biz_param: { ...BIZ_PARAM, disable_video_relate_book: false },
      mixed_video_id_map: { 1004: [String(epId)] },
      dr_scene: "player",
    });
    const body = gzipSync(Buffer.from(payload, "utf8"));
    const base = alternate ? PLAYER_HOST.replace("sinfonlineb.", "sinfonlinea.") : PLAYER_HOST;
    const signed = signPlaybackV5({
      base: base + PLAYER_PATH,
      values: {
        ...V5_DEVICE,
        iid: String(identity.iid),
        cdid: String(identity.cdid || ""),
        device_id: String(identity.device_id),
      },
      body,
      now: Date.now(),
    });
    stats.requests += 1;
    stats.signed += 1;
    const resp = await axios.request({
      signal: options.signal,
      url: signed.url,
      method: "post",
      headers: {
        ...signed.headers,
        "User-Agent": V5_UA,
        Accept: "application/json",
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
      },
      data: body,
      timeout: MODEL_TIMEOUT,
      responseType: "text",
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      transformRequest: [(data) => data],
      validateStatus: () => true,
    });
    throwIfAborted(options.signal);
    const label = alternate ? "player(v5-alt)" : "player(v5)";
    if (resp.status === 403 || resp.status === 429) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error(label + " HTTP " + resp.status + "（风控）");
    }
    const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
    if (resp.status !== 200) throw new Error(label + " HTTP " + resp.status);
    if (!text.trim()) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error(label + " 空响应（上游限流）");
    }
    return parsePlayerModel(text, epId);
  }

  // V5 无正文 GET video_tab（2026-11-20 的历史通道，现作最后兜底，对齐 jackotom/hongguo-drama 7.7）。
  // 与 V5 POST 的区别：method=GET、body=null（正文摘要按空串算）、不发 x-ss-stub / x-ss-req-ticket、
  // 不发 Content-Type/Content-Encoding；query 里带 video_id 等 video_tab 专属字段，走 73932 播放器档。
  async function v5TabFetch({ epId, options = {}, host } = {}) {
    throwIfAborted(options.signal);
    const identity = await getPlayIdentity(Boolean(options.freshIdentity));
    throwIfAborted(options.signal);
    const base = host || (TAB_HOST + TAB_PATH);
    const signed = signPlaybackV5({
      base,
      values: {
        ...V5_DEVICE,
        iid: String(identity.iid),
        cdid: String(identity.cdid || ""),
        device_id: String(identity.device_id),
        video_id: String(epId),
        video_id_type: "0",
        device_level: "1",
        need_all_video_definition: "1",
        need_mp4_align: "0",
        use_os_player: "0",
        video_platform: "1024",
        source: "0",
        from_video_id: "",
      },
      body: null,
      now: Date.now(),
    });
    stats.requests += 1;
    stats.signed += 1;
    const resp = await axios.request({
      signal: options.signal,
      url: signed.url,
      method: "get",
      headers: { ...signed.headers, "User-Agent": UA, Accept: "application/json" },
      timeout: MODEL_TIMEOUT,
      responseType: "text",
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      validateStatus: () => true,
    });
    throwIfAborted(options.signal);
    if (resp.status === 403 || resp.status === 429) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error("video_tab(v5) HTTP " + resp.status + "（风控）");
    }
    const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
    if (resp.status !== 200) throw new Error("video_tab(v5) HTTP " + resp.status);
    if (!text.trim()) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error("video_tab(v5) 空响应（上游限流）");
    }
    return parseTabModel(text, epId);
  }

  // currentApp 协议的无正文 GET video_tab（0.16.30 addPreferredQuality 通道）：
  // 单集 POST /novel/player/video_model/v1/ 通常只给 720P，而 video_tab GET 在
  // 同一份 7.4.7.32 设备身份下仍返回 360P–1080P 全档。签名同样走 V5，
  // query 用 currentApp 设备档（74732 / 7.4.7.32 / 25053RT47C / Android 16）。
  // 空正文/403 不写全局冷却：这个接口失败不代表单集 POST 也失败，必须保留 720P 兜底。
  // player 签名族单集 GET：仅由 currentAppTabFetch 在 V5 三台主机都未取得模型后调用一次。
  // 与 V5 主链共用同一匿名身份；无 SDK、无 Cookie、不进入 V5 的 empty/全局冷却判定。
  async function playerSingleFetch({ epId, identity, options = {} } = {}) {
    const signal = options.signal;
    throwIfAborted(signal);
    const req = signPlayerSingleRequest({ epId, identity, now: Date.now() });
    stats.requests += 1;
    stats.signed += 1;
    const resp = await axios.request({
      signal,
      url: req.url,
      method: req.method,
      headers: req.headers,
      timeout: MODEL_TIMEOUT,
      responseType: "text",
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      validateStatus: () => true,
    });
    throwIfAborted(signal);
    if (resp.status === 403 || resp.status === 429) {
      const error = new Error("video_tab(player) HTTP " + resp.status + "（风控）");
      error.code = "PLAYER_SINGLE_RISK";
      throw error;
    }
    if (resp.status !== 200) {
      const error = new Error("video_tab(player) HTTP " + resp.status);
      error.code = "PLAYER_SINGLE_HTTP";
      throw error;
    }
    const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data == null ? "" : resp.data);
    return parsePlayerSingleResponse(text, epId);
  }

  async function currentAppTabFetch({ epId, options = {} } = {}) {
    const signal = options.signal;
    throwIfAborted(signal);
    if (!/^[1-9]\d{9,29}$/.test(String(epId))) return null;
    if (Date.now() < quietUntil) return null;
    const identity = await getPlayIdentity(Boolean(options.freshIdentity));
    const hosts = Array.isArray(options.currentAppHosts) && options.currentAppHosts.length
      ? options.currentAppHosts
      : CURRENT_APP_TAB_HOSTS;
    let lastError = null;
    for (const host of hosts) {
      throwIfAborted(signal);
      try {
        const signed = signPlaybackV5({
          base: "https://" + host + CURRENT_APP_TAB_PATH,
          values: {
            ...CURRENT_APP_DEVICE,
            iid: String(identity.iid),
            cdid: String(identity.cdid || ""),
            device_id: String(identity.device_id),
            video_id: String(epId),
            video_id_type: "0",
            device_level: "1",
            need_all_video_definition: "1",
            need_mp4_align: "0",
            use_os_player: "0",
            video_platform: "1024",
            source: "0",
            from_video_id: "",
          },
          body: null,
          now: Date.now(),
        });
        stats.requests += 1;
        stats.signed += 1;
        const resp = await axios.request({
          signal,
          url: signed.url,
          method: "get",
          headers: {
            ...signed.headers,
            "User-Agent": CURRENT_APP_TAB_UA,
            Accept: "application/json; charset=utf-8",
            "Accept-Language": "zh-CN,zh;q=0.9",
          },
          timeout: MODEL_TIMEOUT,
          responseType: "text",
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          validateStatus: () => true,
        });
        throwIfAborted(signal);
        if (resp.status === 403 || resp.status === 429) {
          const error = new Error("video_tab(currentApp) HTTP " + resp.status + "（风控）");
          error.code = "CURRENT_APP_TAB_RISK";
          throw error;
        }
        const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
        if (resp.status !== 200) {
          const error = new Error("video_tab(currentApp) HTTP " + resp.status);
          error.code = "CURRENT_APP_TAB_HTTP";
          throw error;
        }
        if (!text.trim()) {
          const error = new Error("video_tab(currentApp) 空响应（上游限流）");
          error.code = "CURRENT_APP_TAB_EMPTY";
          throw error;
        }
        return parseTabModel(text, epId);
      } catch (error) {
        throwIfAborted(signal);
        lastError = error;
        const code = error && error.code;
        // 403/429 或空正文说明出口 IP 已被风控，换主机没有意义；网络/5xx 可以换路。
        // 空正文不写全局冷却（避免挡住单集 POST 的 720P 兜底），但也不在三台主机上重复打。
        if (code === "CURRENT_APP_TAB_RISK" || code === "CURRENT_APP_TAB_EMPTY") break;
      }
    }
    // V5 已无可用模型（空响应/业务拒绝/HTTP 失败）：换用 player 签名族单集 GET 兜底。
    // 不覆盖 V5 主链，也不把失败扩大成全局冷却；仅这一次兜底失败才让 stage 失败。
    try {
      const model = await playerSingleFetch({ epId, identity, options });
      stats.playerSingleOk += 1;
      return model;
    } catch (error) {
      throwIfAborted(signal);
      stats.playerSingleFailed += 1;
      stats.lastPlayerSingleError = String((error && error.message) || error).slice(0, 300);
      throw lastError || error;
    }
  }

  async function signedFetch({ epId, legacy, options = {} }) {
    throwIfAborted(options.signal);
    const identity = await getPlayIdentity(Boolean(options.freshIdentity));
    throwIfAborted(options.signal);
    const ticket = typeof options.ticket === "number" ? options.ticket : Date.now();
    const ts = typeof options.ts === "number" ? options.ts : Math.floor(ticket / 1000);
    const req = signedRequest({
      epId,
      identity,
      ts,
      ticket,
      randField: options.randField,
      ladonRandom: options.ladonRandom,
      legacy,
    });
    if (legacy && options.freshIdentity) req.headers.Connection = "close";
    stats.requests += 1;
    stats.signed += 1;
    const resp = await axios.request({
      signal: options.signal,
      url: req.url,
      method: req.method,
      headers: req.headers,
      data: req.body || undefined,
      timeout: MODEL_TIMEOUT,
      responseType: "text",
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      // 已经是 gzip 字节，不要再让 axios 序列化/压缩一次。
      transformRequest: [(data) => data],
      validateStatus: () => true,
    });
    throwIfAborted(options.signal);
    const label = legacy ? "model" : "video_tab";
    if (resp.status === 403 || resp.status === 429) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error(label + " HTTP " + resp.status + "（风控）");
    }
    const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
    if (resp.status !== 200) throw new Error(label + " HTTP " + resp.status);
    if (!text.trim()) {
      stats.empty += 1;
      // 空正文 = 出口 IP 已被限流。设全局冷却，避免把惩罚窗越拖越长。
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error(label + " 空响应（上游限流）");
    }
    return legacy ? parseModel(text, epId) : parseTabModel(text, epId);
  }

  // ── 无签名兜底（只由 HONGGUO_OFFICIAL_UNSIGNED=1 触发，保留旧行为）─────────────
  async function requestTabUnsigned(epId, options = {}) {
    throwIfAborted(options.signal);
    const id = await getPlainIdentity(Boolean(options.freshIdentity));
    throwIfAborted(options.signal);
    const ts = Math.floor(Date.now() / 1000);
    const query = buildQuery({
      ...TAB_DEVICE_PARAMS,
      device_id: id.device_id,
      iid: id.iid,
      video_id: String(epId),
      video_id_type: "0",
      device_level: "1",
      need_all_video_definition: "1",
      need_mp4_align: "0",
      use_os_player: "0",
      video_platform: "1024",
      source: "0",
      from_video_id: "",
      ts: String(ts),
      _rticket: String(ts * 1000),
    });
    stats.requests += 1;
    const resp = await axios.get(TAB_HOST + TAB_PATH + "?" + query, {
      signal: options.signal,
      headers: { "User-Agent": UA, Accept: "application/json; charset=utf-8,application/x-protobuf" },
      timeout: MODEL_TIMEOUT,
      responseType: "text",
      validateStatus: () => true,
    });
    throwIfAborted(options.signal);
    const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
    if (resp.status !== 200) throw new Error("video_tab HTTP " + resp.status);
    if (!text.trim()) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error("video_tab 空响应（上游限流）");
    }
    return parseTabModel(text, epId);
  }

  // preload 取址：无需签名，直接拿到完整 video_model（含 CENC 密钥信息）。
  // 失败（HTTP 非 200 / 空正文 / 结构不符）时抛错，由 runFetch 继续走 SDK / 旧签名链。
  async function preloadFetch(epId, options = {}) {
    throwIfAborted(options.signal);
    if (String(process.env.HONGGUO_PRELOAD || "1") === "0") throw new Error("preload 已禁用");
    const id = String(epId);
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error("preload 只支持纯数字分集 id");
    const body = JSON.stringify({
      biz_param: PRELOAD_BIZ_PARAM,
      dr_scene: "preload",
      mixed_video_id_map: { 1004: [id] },
    });
    let lastError = null;
    for (const host of PRELOAD_HOSTS) {
      stats.requests += 1;
      try {
        const resp = await axios.request({
          signal: options.signal,
          url: host + PRELOAD_PATH + "?" + PRELOAD_QUERY,
          method: "post",
          headers: {
            "User-Agent": PRELOAD_UA,
            Referer: "https://novelquickapp.com/",
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          data: body,
          timeout: MODEL_TIMEOUT,
          responseType: "text",
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          validateStatus: () => true,
        });
        throwIfAborted(options.signal);
        if (resp.status !== 200) {
          lastError = new Error("preload HTTP " + resp.status);
          continue;
        }
        const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
        if (!text.trim()) {
          lastError = new Error("preload 空响应");
          continue;
        }
        stats.preloadOk = (stats.preloadOk || 0) + 1;
        return parseModel(text, id);
      } catch (error) {
        throwIfAborted(options.signal);
        lastError = error;
      }
    }
    throw lastError || new Error("preload 取址失败");
  }

  async function requestModelUnsigned(epId, options = {}) {
    throwIfAborted(options.signal);
    const id = await getPlainIdentity(Boolean(options.freshIdentity));
    throwIfAborted(options.signal);
    const ts = Math.floor(Date.now() / 1000);
    const query = buildQuery({ ...DEVICE_PARAMS, device_id: id.device_id, iid: id.iid, ts: String(ts), _rticket: String(ts * 1000) });
    const body = JSON.stringify({
      biz_param: BIZ_PARAM,
      mixed_video_id_map: { 1004: [String(epId)] },
    });
    stats.requests += 1;
    const resp = await axios.post(MODEL_HOST + MODEL_PATH + "?" + query, body, {
      signal: options.signal,
      headers: {
        "User-Agent": UA,
        Accept: "application/json; charset=utf-8,application/x-protobuf",
        "Content-Type": "application/json; charset=UTF-8",
      },
      timeout: MODEL_TIMEOUT,
      responseType: "text",
      validateStatus: () => true,
    });
    throwIfAborted(options.signal);
    const text = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || {});
    if (resp.status !== 200) throw new Error("model HTTP " + resp.status);
    if (!text.trim()) {
      stats.empty += 1;
      quietUntil = Date.now() + EMPTY_COOLDOWN;
      throw new Error("model 空响应（上游限流）");
    }
    return parseModel(text, epId);
  }

  // 三级降级：普通身份 → 补 cdid/openudid → 重新注册设备身份。
  // 并发合并：/api/play 和 /api/stream 常同时要同一集的 model，合并成一次上游请求，
  // 也避免「play 侧超时放弃、stream 侧又看到失败缓存」直接掉到 360P。
  async function fetchModel(epId, options = {}) {
    const key = String(epId);
    if (!options.force) {
      const cached = cache.get(key);
      if (cached) {
        if (cached.value && Date.now() - cached.time < MODEL_TTL) return cached.value;
        if (cached.error && Date.now() - cached.time < MODEL_FAIL_TTL) throw cached.error;
        cache.delete(key); // 已过期：顺手删掉，别把内存当垃圾场
      }
      const running = inflight.get(key);
      if (running) return running.task;
    } else {
      // 强制刷新：旧一代仍在途的响应只能被丢弃，不能覆盖/回填新一代的结果。
      cancelInflight(key, "取址已被新的强制刷新取代");
      cache.delete(key);
    }
    const token = { id: ++generationSeq, key, active: true, controller: new AbortController() };
    const runOptions = { ...options, token, signal: token.controller.signal };
    const entry = { token, task: null };
    // 同步装入 inflight，再启动异步取址；同集非 force 调用只会 join 这个 entry。
    entry.task = runFetch(key, runOptions).finally(() => {
      token.active = false;
      if (inflight.get(key) === entry) inflight.delete(key);
    });
    inflight.set(key, entry);
    return entry.task;
  }

  // 取址顺序（默认）：video_tab（1080P）→ preload → SDK → currentApp（720P 兜底）→ 旧签名链。
  // 冷却只约束 currentApp 与旧签名链；空正文/403/429 进入全局冷却，避免把 IP 打进惩罚窗。
  // 并发合并：/api/play 和 /api/stream 常同时要同一集的 model，合并成一次上游请求，
  // 也避免「play 侧超时放弃、stream 侧又看到失败缓存」直接掉到 360P。
  async function runFetch(key, options = {}) {
    const token = options.token || null;
    const signal = options.signal;
    const fetchStartedAt = Date.now();
    const fetchStageMs = { preloadMs: -1, sdkMs: -1, currentAppTabMs: -1, currentAppMs: -1 };
    const finishFetch = (winner) => {
      stats.lastFetch = {
        at: Date.now(),
        // 分集 id 超出 Number 安全整数范围，必须保留字符串，否则监控里尾数会被舍入。
        id: /^\d+$/.test(String(key)) ? String(key) : "",
        totalMs: Date.now() - fetchStartedAt,
        ...fetchStageMs,
        winner,
      };
    };
    const remember = (target, entry) => {
      throwIfAborted(signal);
      if (!_remember(target, entry, token)) throw abortError(signal ? signal.reason : "取址已被新请求取代");
    };
    throwIfAborted(signal);
    const unsigned = String(process.env.HONGGUO_OFFICIAL_UNSIGNED || "") === "1";
    let lastError = null;
    // 0.16.30 单集 video_model（currentApp 协议）。
    // 默认顺序：video_tab（1080P，同画质最快）→ preload → SDK → 单集 currentApp（通常 720P）→ 旧签名链。
    // HONGGUO_CURRENT_APP=first 时仍可把单集 currentApp 提到最前；=0/off 关闭。
    const currentAppMode = String(process.env.HONGGUO_CURRENT_APP || "1").trim().toLowerCase();
    const plan = officialFetchPlan({
      currentAppMode,
      sdkAvailable: Boolean(sdkPlayback && sdkPlayback.available),
      cooling: Date.now() < quietUntil,
    });
    let currentAppTried = false;
    const tryCurrentApp = async () => {
      if (!plan.currentApp) {
        if (plan.cooling) stats.currentAppSkipped += 1;
        return null;
      }
      if (currentAppTried) return null;
      currentAppTried = true;
      const stageStart = Date.now();
      try {
        const model = await currentAppFetch({ epId: key, options });
        fetchStageMs.currentAppMs = Date.now() - stageStart;
        throwIfAborted(signal);
        if (!model) return null;
        stats.currentAppOk = (stats.currentAppOk || 0) + 1;
        return model;
      } catch (error) {
        fetchStageMs.currentAppMs = Date.now() - stageStart;
        throwIfAborted(signal);
        lastError = error;
        stats.currentAppFailed = (stats.currentAppFailed || 0) + 1;
        stats.lastCurrentAppError = String((error && error.message) || error).slice(0, 300);
        stats.lastCurrentAppErrorAt = Date.now();
        return null;
      }
    };
    // currentApp 协议的 video_tab GET：同一设备身份下可取 1080P，优先于只有 720P 的单集 POST。
    let currentAppTabTried = false;
    const tryCurrentAppTab = async () => {
      if (!plan.currentAppTab || currentAppTabTried) return null;
      currentAppTabTried = true;
      const stageStart = Date.now();
      try {
        const model = await currentAppTabFetch({ epId: key, options });
        fetchStageMs.currentAppTabMs = Date.now() - stageStart;
        throwIfAborted(signal);
        if (!model) return null;
        stats.currentAppTabOk = (stats.currentAppTabOk || 0) + 1;
        return model;
      } catch (error) {
        fetchStageMs.currentAppTabMs = Date.now() - stageStart;
        throwIfAborted(signal);
        stats.currentAppTabFailed = (stats.currentAppTabFailed || 0) + 1;
        stats.lastCurrentAppTabError = String((error && error.message) || error).slice(0, 300);
        return null;
      }
    };
    if (plan.firstCurrentApp) {
      const model = await tryCurrentApp();
      if (model) {
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        finishFetch("currentApp");
        return model;
      }
    }
    // 默认计划首选 video_tab GET：同一设备身份下直接返回 1080P 全档，且不需要起 Python SDK。
    // 先于 preload/SDK 执行，失败时才继续后面的兜底通道（冷却/关闭时 plan.currentAppTab 为 false）。
    if (!plan.firstCurrentApp && plan.currentAppTab) {
      const model = await tryCurrentAppTab();
      if (model) {
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        finishFetch("currentAppTab");
        return model;
      }
    }
    // 0) 首选 preload 通道：无需签名/设备注册，直接返回完整 video_model（全档 HEVC + CENC）。
    //    2026-12-01 起这是唯一稳定可用的取址入口，失败才继续 SDK / currentApp / 旧签名链。
    const preloadStartedAt = Date.now();
    try {
      const model = await preloadFetch(key, options);
      fetchStageMs.preloadMs = Date.now() - preloadStartedAt;
      throwIfAborted(signal);
      quietUntil = 0;
      remember(key, { time: Date.now(), value: model });
      stats.ok += 1;
      finishFetch("preload");
      return model;
    } catch (error) {
      fetchStageMs.preloadMs = Date.now() - preloadStartedAt;
      throwIfAborted(signal);
      lastError = error;
      stats.preloadFailed = (stats.preloadFailed || 0) + 1;
      stats.lastPreloadError = String((error && error.message) || error).slice(0, 300);
    }
    // 1) SDK v5 通道：能拿 1080P/720P 全档与 CENC 密钥。失败（含未安装 Python）时才走 currentApp/旧链。
    // 注意：旧链的「空正文冷却」不影响 SDK 通道——冷却只说明纯 HTTP 签名已失效，SDK 仍可能成功。
    if (plan.sdk && sdkPlayback) {
      const sdkStartedAt = Date.now();
      try {
        // SDK 子进程接口不接受 signal：停止等待并禁止回填，晚到的结果会被丢弃。
        const model = await raceAbort(Promise.resolve().then(() => sdkPlayback.resolve(key)), signal);
        fetchStageMs.sdkMs = Date.now() - sdkStartedAt;
        throwIfAborted(signal);
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        finishFetch("sdk");
        return model;
      } catch (error) {
        fetchStageMs.sdkMs = Date.now() - sdkStartedAt;
        throwIfAborted(signal);
        lastError = error;
        stats.sdkFailed = (stats.sdkFailed || 0) + 1;
        stats.lastSdkError = String((error && error.message) || error).slice(0, 300);
        stats.lastSdkErrorAt = Date.now();
      }
    }
    // 1.5) first 模式的 video_tab 兜底（默认模式已在最前面试过，tried 标志保证不会重复请求）。
    {
      const model = await tryCurrentAppTab();
      if (model) {
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        finishFetch("currentAppTab");
        return model;
      }
    }
    // 2) 单集 video_model：只作为 SDK 之后的高优先级兜底（通常 720P，低于 SDK 的 1080P）。
    //    同一次 runFetch 最多试一次；first 模式已在前面试过，这里不会重复。
    {
      const model = await tryCurrentApp();
      if (model) {
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        finishFetch("currentApp");
        return model;
      }
    }
    if (Date.now() < quietUntil) throw new Error("官方通道冷却中（上次空正文，稍后自动恢复）");
    // 可重试判据：空正文 / 业务错误码 / 缺条目。网络错误、403/429 直接放弃，别白打上游。
    const retriable = /空响应|错误码|缺少条目|没有 video_model|video_list/;
    if (unsigned) {
      const attempts = [
        () => requestTabUnsigned(key, options),
        () => requestTabUnsigned(key, { ...options, freshIdentity: true }),
        () => requestModelUnsigned(key, { ...options, freshIdentity: true }),
      ];
      for (const attempt of attempts) {
        try {
          const model = await attempt();
          remember(key, { time: Date.now(), value: model });
          stats.ok += 1;
          finishFetch("unsigned");
          return model;
        } catch (error) {
          throwIfAborted(signal);
          lastError = error;
          if (Date.now() < quietUntil) break;
          if (!retriable.test(String((error && error.message) || error))) break;
        }
      }
    } else {
      // 主链路：V5 无正文 GET video_tab → V5 POST 主/备 host → 旧 video_tab → 旧 POST。
      // 2026-11-20 起上游对 V5 POST 与旧 x-argus 链路一律回 200 空正文，GET video_tab 才是可用通道。
      const chain = [
        () => v5TabFetch({ epId: key, options }),
        () => v5Fetch({ epId: key, options }),
        () => v5Fetch({ epId: key, alternate: true, options }),
        () => signedFetch({ epId: key, legacy: false, options: { ...options, freshIdentity: true } }),
        () => signedFetch({ epId: key, legacy: true, options: { ...options, freshIdentity: true } }),
      ];
      for (let idx = 0; idx < chain.length; idx += 1) {
        try {
          const model = await chain[idx]();
          quietUntil = 0; // 成功即解除冷却（上一发空正文可能只是单发失败）
          remember(key, { time: Date.now(), value: model });
          stats.ok += 1;
          finishFetch("signed");
          return model;
        } catch (error) {
          throwIfAborted(signal);
          lastError = error;
          const message = String((error && error.message) || error);
          if (/风控|HTTP 403|HTTP 429/.test(message)) break;
          if (!retriable.test(message)) break;
          if (Date.now() < quietUntil) break; // 一进入冷却就停，别继续换身份/接口把惩罚窗拖长
        }
      }
    }
    throwIfAborted(signal);
    if (!lastError) lastError = new Error("官方取址失败");
    remember(key, { time: Date.now(), error: lastError });
    finishFetch("failed");
    markError(lastError);
    throw lastError;
  }
  // 红果官方档位的编码：bytevc1 = H.265/HEVC，bytevc2 = H.266/VVC。
  // VVC 目前没有任何浏览器能解，必须单独标出来，否则会被误当成 HEVC 去试。
  function codecOf(raw) {
    const s = String(raw || "").toLowerCase();
    if (/bytevc2|vvc|h266/.test(s)) return "vvc";
    if (/bytevc1|hevc|hev|hvc|h265/.test(s)) return "hevc";
    if (/avc|h264/.test(s)) return "h264";
    return "unknown";
  }

  function tiersOf(model) {
    const list = Array.isArray(model.video_list) ? model.video_list : [];
    const tiers = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const meta = item.video_meta || {};
      const url = String(item.main_url || item.backup_url || "").trim();
      if (!/^https?:\/\//i.test(url)) continue;
      const pixelHeight = Number(meta.vheight) || 0;
      const pixelWidth = Number(meta.vwidth) || 0;
      if (!pixelHeight) continue;
      const definition = String(meta.definition || "").trim().toLowerCase();
      // definition 是「1080p」这类档位名；vwidth/vheight 是竖屏像素（1080x1920）。
      // 菜单里按习惯用档位名（1080P/720P），像素尺寸单独保留。
      const matched = /^(\d{3,4})p$/.exec(definition);
      const nominal = matched ? Number(matched[1]) : pixelHeight;
      const key = nominal + "p";
      const spade = item.spade_a || (item.encrypt_info && item.encrypt_info.spade_a) || "";
      let contentKey = null;
      if (spade) {
        try {
          contentKey = deriveContentKey(spade);
        } catch {
          contentKey = null; // 派生失败说明该档不是 CENC，按明文处理
        }
      }
      const codec = codecOf(meta.codec_type);
      tiers.push({
        key,
        label: nominal + "P",
        height: nominal,
        width: pixelWidth,
        pixelWidth,
        pixelHeight,
        codec,
        bitrate: Number(meta.bitrate) || 0,
        size: Number(meta.size) || 0,
        url,
        contentKey,
      });
    }
    // 去重（同一 definition 只留码率最高的一条），按高度降序。
    const best = new Map();
    for (const tier of tiers) {
      const prev = best.get(tier.key);
      if (!prev || tier.bitrate > prev.bitrate) best.set(tier.key, tier);
    }
    return Array.from(best.values()).sort((a, b) => b.height - a.height);
  }

  function pickTier(tiers, quality) {
    if (!tiers.length) return null;
    const wanted = String(quality || "auto").toLowerCase();
    if (wanted === "compat") return null;
    if (wanted === "auto") {
      // 默认档优先给浏览器能解的（HEVC / H.264）；全是 VVC 时才退回最高档。
      return tiers.find((tier) => tier.codec !== "vvc") || tiers[0];
    }
    const exact = tiers.find((tier) => tier.key === wanted);
    if (exact) return exact;
    const height = Number(wanted.replace(/p$/, ""));
    if (Number.isFinite(height) && height > 0) {
      const lower = tiers.filter((tier) => tier.height <= height);
      if (lower.length) return lower[0]; // 已按高度降序，取不超过目标的最大档
      return tiers[tiers.length - 1]; // 目标高于全部可用档，退到最小档
    }
    return tiers[0];
  }

  return {
    stats,
    // 首块解密出来不是 MP4 时，说明这份播放模型（签名 URL + 内容密钥）已失效，
    // 清掉这一集的缓存，让下一次取址重新打上游（A3）。失败缓存同样清掉，
    // 否则 MODEL_FAIL_TTL 内的重取会直接命中上次的错误。
    invalidate(epId) {
      const key = String(epId);
      cache.delete(key);
      // 在途旧请求立即中止并失去回填资格（即使底层 axios/SDK 晚些才结束）。
      cancelInflight(key, "缓存已失效，旧取址作废");
      stats.invalidated += 1;
      return true;
    },
    // 运维：清空本模块的播放模型缓存（含失败缓存）。返回清掉的条目数，
    // 用于 /api/cache/clear 的回执，方便确认「清缓存」真的清到了东西。
    clearCache() {
      const size = cache.size;
      cache.clear();
      for (const key of Array.from(inflight.keys())) cancelInflight(key, "缓存已清空，旧取址作废");
      return size;
    },
    async info(epId, options = {}) {
      const model = await fetchModel(epId, options);
      const tiers = tiersOf(model);
      return { tiers, expire: Number(model.url_expire) || 0, duration: Number(model.video_duration) || 0 };
    },
    // 返回可直接交给 vendor 的 prepareHeader/remoteRange/decryptPartial 的 stream 对象。
    async stream(epId, quality = "auto") {
      const model = await fetchModel(epId);
      const tiers = tiersOf(model);
      const tier = pickTier(tiers, quality);
      if (!tier) throw new Error("官方接口没有可用清晰度");
      return {
        tier,
        tiers,
        stream: {
          url: tier.url,
          key: tier.contentKey,
          codec: tier.codec,
          quality: tier.label,
          ua: UA,
          referer: "https://novel.snssdk.com/",
          channel: "official",
        },
      };
    },
  };
}
