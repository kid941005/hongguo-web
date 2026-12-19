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
//   合并后的真实顺序：playerTab（player 签名 GET video_tab）
//                      → signed（V5/旧签名链）→ preload → sdk → currentAppTab → currentApp
//   first：currentApp 提到最前；off：完全移除 currentApp 两条；
//   冷却：跳过 currentApp 与旧签名链，只保留 playerTab / preload / SDK。
export function officialFetchPlan({ currentAppMode = "1", sdkAvailable = false, cooling = false } = {}) {
  const mode = String(currentAppMode == null ? "" : currentAppMode).trim().toLowerCase();
  const off = mode === "0" || mode === "off" || mode === "false";
  const first = mode === "first";
  const coolingNow = Boolean(cooling);
  const currentApp = !off && !coolingNow;
  // video_tab GET 与单集 POST 共用 currentApp 开关与冷却：前者能取 1080P，后者通常只有 720P。
  const currentAppTab = currentApp;
  const order = [];
  if (first && currentApp) {
    order.push("currentApp");
    if (currentAppTab) order.push("currentAppTab");
  }
  // player 签名 GET video_tab：2026-12-19 实测唯一稳定返回 360P–1080P 全档的通道
  // （上游拒绝 video_tab 的 V5/Medusa 签名，回 200 空正文）。
  order.push("playerTab");
  if (!coolingNow) order.push("signed");
  order.push("preload");
  if (sdkAvailable) order.push("sdk");
  if (!first && currentAppTab) order.push("currentAppTab");
  if (!first && currentApp) order.push("currentApp");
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
const signPlaybackV5 = v5.signPlaybackV5;

// 空响应后的全局冷却：这段时间内不再打上游，直接让调用方回落 360P 兼容通道。
const EMPTY_COOLDOWN = 90 * 1000;

// SDK 会话交换（mssdk get_token）被上游按 IP 限流后的冷却。
// 上游按 IP 限流，冷却窗口至少几十秒；这段时间里反复重试只会把窗口越拖越长。
// 冷却期内官方通道直接走旧签名链（仍然能给 1080P 全档）。
const SDK_QUIET_MS = 60 * 1000;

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
// 风控/限流类失败的缓存要短：上游很快恢复，缓存 10 秒会让用户「再点一次」
// 直接吃到旧错误，表现成「怎么都看不了」。确定性失败（集不存在等）仍按 10 秒缓存。
const MODEL_FAIL_TTL_TRANSIENT = 2 * 1000;
const MODEL_TIMEOUT = 12000;

// 上游「瞬态」失败的共同特征：SDK 会话交换被限流/风控、空正文、网络抖动。
// 这类失败隔几百毫秒重试通常就恢复，必须与「确定性失败」分开处理。
//
// 「playback model unavailable」是 SDK 通道最常见的瞬态形态：会话交换本身成功，
// 但上游在限流窗口里不吐 video_model（实测连续解析不同集时约 1/3 概率）。
// 它的报文里既没有「空响应」也没有「限流」字样，早先漏在这里 → 一次失败就
// 直接降级成 360P 兼容档，用户看到的是「没有高清档、也播不了」。
const TRANSIENT_UPSTREAM =
  /sdk-response-empty|sdk-exchange-refused|sdk-session-status|playback model unavailable|空响应|限流|风控|冷却中|timeout|ETIMEDOUT|ECONN|EAI_AGAIN|socket hang up/i;
export function isTransientUpstreamError(error) {
  const text = String(
    (error && (error.code ? error.code + " " : "") + ((error && error.message) || error)) || ""
  );
  return TRANSIENT_UPSTREAM.test(text);
}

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

// 红果官方档位的编码：bytevc1 = H.265/HEVC，bytevc2 = H.266/VVC。
// VVC 目前没有任何浏览器能解，必须单独标出来，否则会被误当成 HEVC 去试。
function codecOf(raw) {
  const s = String(raw || "").toLowerCase();
  if (/bytevc2|vvc|h266/.test(s)) return "vvc";
  if (/bytevc1|hevc|hev|hvc|h265/.test(s)) return "hevc";
  if (/avc|h264/.test(s)) return "h264";
  return "unknown";
}

// 把上游播放模型（video_list）归一成内部档位列表。
// 导出到模块级是为了让 selftest 能离线校验「主/备 URL 都保留」这条不变量 ——
// CDN 节点降级（main 403 → backup）依赖它。
export function tiersOfModel(model, deriveContentKey) {
  const list = Array.isArray(model.video_list) ? model.video_list : [];
  const tiers = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const meta = item.video_meta || {};
    const mainUrl = String(item.main_url || "").trim();
    const backupUrl = String(item.backup_url || "").trim();
    // 主/备 URL 都是签名地址：上游每次解析会随机挑 CDN 节点，其中约 1/6 的节点
    // 会返回失效签名（实测 v5-bd-daily-reading-video 恒 403，其余节点 206）。
    // 两个地址都要留住 —— 主节点 403 时可以立刻换备用节点，不必重新解析模型。
    const url = mainUrl || backupUrl;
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
      backupUrl: url === mainUrl ? backupUrl : "",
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
  };
  // 空响应后的全局冷却截止时间（见 EMPTY_COOLDOWN）。
  let quietUntil = 0;
  // SDK 通道的限流冷却：上游按 IP 限流 get_token 时，连打三次只是把窗口拖长。
  // 冷却期内直接跳过 SDK、立刻走主链（play 延迟从 13s 降到 1s 上下）。
  let sdkQuietUntil = 0;
  // 播放取址用的「一次性设备身份」（含 cdid）。60 秒内复用，避免每发都注册把注册接口打成风控。
  // （只有业务错误才换号。）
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

  // 丢掉当前播放身份：上游对「设备身份」是一次性的 —— 同一份身份再取一次址
  // 会回 200 空正文。空正文的含义是「这份身份废了」，不是「整个上游限流」，
  // 所以正确的处置是换一份新身份重试，而不是把整条官方通道冻住。
  //
  // 2026-12-17 实测踩过的坑：第 11 集取址遇到一次空正文 → 旧逻辑置 90 秒全局
  // 冷却 → 这一集和别的集全部 502，用户看到的是「这集卡住/剧坏了」。
  function invalidatePlayIdentity() {
    playIdentity = null;
    playIdentityAt = 0;
    stats.identityInvalidated = (stats.identityInvalidated || 0) + 1;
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
      // 空正文 = 这份身份/签名被上游拒了，不是出口 IP 被限流。
      // 2026-12-19 实测：V5 签名的 currentApp / currentAppTab 一律回 200 + 0 字节。
      // 这里绝不能写全局冷却 —— 那会把唯一还能用的 player 签名通道一起冻住 90 秒。
      // 按本地惯例：丢掉这份身份、换新的重试。
      invalidatePlayIdentity();
      const error = new Error(label + " 空响应（身份失效，换身份重试）");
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
      // 空正文 = 这份设备身份废了（上游对身份一次性），不是全局限流。
      // 换一份新身份重试，不要把整条官方通道冻住 90 秒。
      invalidatePlayIdentity();
      throw new Error(label + " 空响应（身份失效，换身份重试）");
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
      // 空正文 = 这份设备身份废了（上游对身份一次性），不是全局限流。
      // 换一份新身份重试，不要把整条官方通道冻住 90 秒。
      invalidatePlayIdentity();
      throw new Error("video_tab(v5) 空响应（身份失效，换身份重试）");
    }
    return parseTabModel(text, epId);
  }

  // currentApp 协议的无正文 GET video_tab（0.16.30 addPreferredQuality 通道）：
  // 单集 POST /novel/player/video_model/v1/ 通常只给 720P，而 video_tab GET 在
  // 同一份 7.4.7.32 设备身份下仍返回 360P–1080P 全档。签名同样走 V5，
  // query 用 currentApp 设备档（74732 / 7.4.7.32 / 25053RT47C / Android 16）。
  // 空正文/403 不写全局冷却：这个接口失败不代表单集 POST 也失败，必须保留 720P 兜底。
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
    throw lastError || new Error("video_tab(currentApp) 取址失败");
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
      // 空正文 = 这份身份废了（上游对身份一次性），不是全局限流。
      // 丢身份、换新的重试，不要把整条官方通道冻住 90 秒。
      invalidatePlayIdentity();
      throw new Error(label + " 空响应（身份失效，换身份重试）");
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
        if (cached.error) {
          const ttl = isTransientUpstreamError(cached.error)
            ? MODEL_FAIL_TTL_TRANSIENT
            : MODEL_FAIL_TTL;
          if (Date.now() - cached.time < ttl) throw cached.error;
        }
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

  // 取址顺序（v0.14.31 起）：preload → SDK（1080P）→ currentApp（720P 兜底）→ 旧签名链。
  // 冷却只约束 currentApp 与旧签名链；空正文/403/429 进入全局冷却，避免把 IP 打进惩罚窗。
  // 并发合并：/api/play 和 /api/stream 常同时要同一集的 model，合并成一次上游请求，
  // 也避免「play 侧超时放弃、stream 侧又看到失败缓存」直接掉到 360P。
  async function runFetch(key, options = {}) {
    const token = options.token || null;
    const signal = options.signal;
    const remember = (target, entry) => {
      throwIfAborted(signal);
      if (!_remember(target, entry, token)) throw abortError(signal ? signal.reason : "取址已被新请求取代");
    };
    throwIfAborted(signal);
    const unsigned = String(process.env.HONGGUO_OFFICIAL_UNSIGNED || "") === "1";
    let lastError = null;
    // SDK 通道失败的原因：其它通道兜底也失败时要一起报出来，否则用户只看到
    // 「主链失败」，看不到真正卡住的是 SDK 限流。
    // 声明必须在函数作用域 —— 放块内会在块外访问时抛
    // ReferenceError: legacyFallbackError is not defined，把真实原因盖掉。
    let legacyFallbackError = null;
    // 冷却期的报错要保留在最终消息里：否则冷却时先试的兜底通道会把「冷却」这个
    // 真正的根因盖掉，用户只看到一个无关的上游错误。
    let coolingError = null;
    // 取址计划（上游 0.17.4 引入，纯函数，selftest 钉住顺序与冷却语义）：
    //   playerTab（player 签名 GET video_tab）→ signed（V5/旧签名链）
    //   → preload（免签）→ sdk → currentAppTab → currentApp（单集 POST）
    // HONGGUO_CURRENT_APP=first 把 currentApp 提到最前；=0/off 关闭 currentApp 两条。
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
      try {
        const model = await currentAppFetch({ epId: key, options });
        throwIfAborted(signal);
        if (!model) return null;
        stats.currentAppOk = (stats.currentAppOk || 0) + 1;
        return model;
      } catch (error) {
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
      if (!plan.currentAppTab) {
        if (plan.cooling) stats.currentAppTabSkipped = (stats.currentAppTabSkipped || 0) + 1;
        return null;
      }
      if (currentAppTabTried) return null;
      currentAppTabTried = true;
      try {
        const model = await currentAppTabFetch({ epId: key, options });
        throwIfAborted(signal);
        if (!model) return null;
        stats.currentAppTabOk = (stats.currentAppTabOk || 0) + 1;
        return model;
      } catch (error) {
        throwIfAborted(signal);
        stats.currentAppTabFailed = (stats.currentAppTabFailed || 0) + 1;
        stats.lastCurrentAppTabError = String((error && error.message) || error).slice(0, 300);
        return null;
      }
    };
    // first 模式：currentApp 两条最先试（上游的「currentApp 优先」开关）。
    if (plan.firstCurrentApp) {
      const first = (await tryCurrentAppTab()) || (await tryCurrentApp());
      if (first) {
        quietUntil = 0;
        remember(key, { time: Date.now(), value: first });
        stats.ok += 1;
        return first;
      }
    }
    // 上游 v0.19 把 preload / SDK / currentApp 放在最前面（它们的签名链路当时还有效）。
    // 2026-12-19 实测：preload（免签）与 currentApp/currentAppTab（V5 签名）全部回 200 空正文，
    // 上游已拒绝 V5/Medusa 签名；唯一还活着的是 player 签名的 GET video_tab。
    // 因此主链固定走 player 签名（见下），上游这三条降级为兜底，放在主链之后。

    // 可重试判据：空正文 / 业务错误码 / 缺条目。网络错误、403/429 直接放弃，别白打上游。
    const retriable = /空响应|错误码|缺少条目|没有 video_model|video_list/;
    // ── 主链：player 签名 GET video_tab → V5 GET video_tab → V5 POST 主/备 → 旧 model POST ──
    //
    // 为什么把 player 签名放最前：上游现在**拒绝 video_tab 的 V5/Medusa 签名**
    // （回 200 + 0 字节），但**player 签名（x-argus/x-ladon）的同一个 GET 正常**，
    // 实测直接拿到 22KB 正文 + 1080P 全档（360p/480p/540p/720p/1080p，全 HEVC）。
    // 上游参考实现（jackotom/hongguo-drama）也是这么做的：源码注释明写
    // 「video_tab 属于 player 家族，离线 V5/Medusa 签名会被空正文拒绝」，
    // 并把该路由的 auth 从 v5 降级成 player。
    //
    // 身份一次性：player 签名回空正文 = 这份身份废了 → 丢弃身份、换新的重试一次。
    //
    // 2026-12-19 实测：上游的 preload（免签）与 currentApp/currentAppTab（V5 签名）
    // 全部回 200 空正文，整条上游旧链已经不可用；因此主链固定走 player 签名，
    // 上游那三条通道降级为兜底（放在主链与 SDK 之后），只在主链也失败时才试。
    if (options.skipLegacy) {
      // 调用方告知旧链已熔断：不再白等 12s，直接跳到后面的兜底通道。
      lastError = new Error("旧签名链路处于冷却中（官方 SDK 通道不可用），请稍后重试");
    } else if (Date.now() < quietUntil) {
      // 冷却只由 403/429 触发（出口 IP 真被风控）：空正文不再进冷却，
      // 否则会把唯一还能用的 player 签名通道一起冻住 90 秒。
      coolingError = new Error("官方通道冷却中（上次空正文，稍后自动恢复）");
      lastError = coolingError;
    } else if (unsigned) {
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
          return model;
        } catch (error) {
          throwIfAborted(signal);
          lastError = error;
          if (Date.now() < quietUntil) break;
          if (!retriable.test(String((error && error.message) || error))) break;
        }
      }
    } else {
      const chain = [
        () => signedFetch({ epId: key, legacy: false, options }),
        () => signedFetch({ epId: key, legacy: false, options: { ...options, freshIdentity: true } }),
        () => v5TabFetch({ epId: key, options }),
        () => v5TabFetch({ epId: key, options: { ...options, freshIdentity: true } }),
        () => v5Fetch({ epId: key, options }),
        () => v5Fetch({ epId: key, alternate: true, options }),
        () => signedFetch({ epId: key, legacy: true, options: { ...options, freshIdentity: true } }),
      ];
      // 空正文最多容忍 4 发（够覆盖「换身份重试 + 换签名家族」），再多就是自己制造风控。
      let emptyTries = 0;
      for (let idx = 0; idx < chain.length; idx += 1) {
        try {
          const model = await chain[idx]();
          quietUntil = 0; // 成功即解除冷却（上一发空正文可能只是单发失败）
          remember(key, { time: Date.now(), value: model });
          stats.ok += 1;
          return model;
        } catch (error) {
          throwIfAborted(signal);
          lastError = error;
          const message = String((error && error.message) || error);
          if (/风控|HTTP 403|HTTP 429/.test(message)) break;
          if (/空响应/.test(message)) {
            // 空正文 = 这份身份废了（已在取址函数里把身份丢掉）；
            // 链子里下一发会用新身份。够试几发就停，别连打上游。
            emptyTries += 1;
            if (emptyTries >= 4) break;
            continue;
          }
          if (!retriable.test(message)) break;
          if (Date.now() < quietUntil) break; // 一进入冷却就停，别继续换身份/接口把惩罚窗拖长
        }
      }
    }
    // ── 兜底 1：上游 preload（免签 POST）────────────────────────────────────────
    if (plan.preload) {
      try {
        const model = await preloadFetch(key, options);
        throwIfAborted(signal);
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        return model;
      } catch (error) {
        throwIfAborted(signal);
        lastError = error;
        stats.preloadFailed = (stats.preloadFailed || 0) + 1;
        stats.lastPreloadError = String((error && error.message) || error).slice(0, 300);
      }
    }
    // ── 兜底 2：官方 SDK 通道（能给 CENC 密钥）──────────────────────────────────
    // SDK 只先试一次，失败立刻走下一条（实测 0.2–0.5s）：
    // 上游把 SDK 的播放 POST 闸住时（2026-12-17 实测），退避 1+3+8s 会把
    // /api/play 的 10s 预算整个吃掉，后面的通道根本没机会跑。
    const trySdk = async () => {
      try {
        // SDK 子进程接口不接受 signal：停止等待并禁止回填，晚到的结果会被丢弃。
        const model = await raceAbort(Promise.resolve().then(() => sdkPlayback.resolve(key)), signal);
        throwIfAborted(signal);
        quietUntil = 0;
        sdkQuietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        return { ok: true, model };
      } catch (error) {
        throwIfAborted(signal);
        stats.sdkFailed = (stats.sdkFailed || 0) + 1;
        stats.lastSdkError = String((error && error.message) || error).slice(0, 300);
        stats.lastSdkErrorAt = Date.now();
        if (error) error.sdkChannel = true;
        // 限流类失败：拉闸一段时间，别再连打上游把惩罚窗拖长。
        // 冷却期内请求直接走别的通道，延迟从 13s 降到 1s 上下。
        if (isTransientUpstreamError(error)) {
          sdkQuietUntil = Date.now() + SDK_QUIET_MS;
          stats.sdkQuietUntil = sdkQuietUntil;
        }
        return { ok: false, error };
      }
    };
    if (plan.sdk && sdkPlayback && sdkPlayback.available) {
      if (Date.now() < sdkQuietUntil) {
        // 限流冷却中：不再白打上游，直接走后面的通道。
        stats.sdkSkipped = (stats.sdkSkipped || 0) + 1;
        const waitSec = Math.ceil((sdkQuietUntil - Date.now()) / 1000);
        legacyFallbackError = new Error("官方 SDK 通道限流冷却中（还有 " + waitSec + "s）");
      } else {
        const sdk = await trySdk();
        if (sdk.ok) return sdk.model;
        legacyFallbackError = sdk.error;
      }
    }
    // ── 兜底 3：上游 currentAppTab（video_tab GET，V5 签名）────────────────────────
    // 冷却期/关闭时由 helper 内部跳过（并计入 skipped），这里照常调用，
    // 否则「冷却期跳过了 currentApp」这条状态就永远记不上。
    {
      const model = await tryCurrentAppTab();
      if (model) {
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        return model;
      }
    }
    // ── 兜底 4：上游 currentApp（单集 video_model POST，V5 签名）───────────────────
    {
      const model = await tryCurrentApp();
      if (model) {
        quietUntil = 0;
        remember(key, { time: Date.now(), value: model });
        stats.ok += 1;
        return model;
      }
    }
    // 全都失败：再回头试一次 SDK（带一点退避）。
    // 上游旧链也被关掉、而 SDK 只是瞬态抖动时，这是最后的机会。
    if (legacyFallbackError && sdkPlayback && sdkPlayback.available && Date.now() >= sdkQuietUntil) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const retry = await trySdk();
      if (retry.ok) return retry.model;
      legacyFallbackError = retry.error;
    }
    // 所有通道都失败：把冷却原因与 SDK 的原因都带进错误消息 —— 否则用户看到的只是
    // 「主链失败」，而真正卡住的是冷却或 SDK 限流，排查方向会被带偏。
    if (coolingError && lastError && lastError !== coolingError) {
      lastError.message = coolingError.message + "；" + String(lastError.message || lastError);
    }
    if (legacyFallbackError && lastError) {
      const sdkNote = String((legacyFallbackError && legacyFallbackError.message) || legacyFallbackError).slice(0, 160);
      lastError.message = String(lastError.message || lastError) + "（SDK 通道同样失败：" + sdkNote + "）";
    }
    throwIfAborted(signal);
    if (!lastError) lastError = new Error("官方取址失败");
    remember(key, { time: Date.now(), error: lastError });
    markError(lastError);
    throw lastError;
  }
  // 档位归一逻辑在模块级 tiersOfModel（可被 selftest 离线校验）。
  function tiersOf(model) {
    return tiersOfModel(model, deriveContentKey);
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
    // 诊断/备用取址：直接试旧签名链（纯 HTTP 签名，不消耗官方 SDK 的会话配额）。
    // 官方 SDK 通道被上游按 IP 限流时，这是唯一可能还能拿到高清的路径。
    async debugLegacyFetch(epId, { freshIdentity = false, host } = {}) {
      return v5TabFetch({ epId, options: { freshIdentity }, host });
    },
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
    async stream(epId, quality = "auto", options = {}) {
      const model = await fetchModel(epId, options);
      const tiers = tiersOf(model);
      const tier = pickTier(tiers, quality);
      if (!tier) throw new Error("官方接口没有可用清晰度");
      return {
        tier,
        tiers,
        stream: {
          url: tier.url,
          backupUrl: tier.backupUrl || "",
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
