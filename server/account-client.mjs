// 红果账号上游协议客户端：扫码登录（passport）、资料/历史/收藏读取与写回。
// - 固定域名白名单：账号 API 仅 api5-normal-sinfonlinea.fqnovel.com；passport 仅 PASSPORT_TRUSTED_HOSTS。
// - 所有响应体读取有上限；不自动跟随重定向；错误/日志不包含上游 URL、请求头、响应体或凭据。
// - session 形状 { cookie: string, token: string }，只作为方法参数与请求头使用。
// - 导出 createAccountClient({ fetchImpl, now, sleep, device, deviceProvider?, readbackDelays?, timeoutMs?, signer?, dataDir? })。
//   fetchImpl/now/sleep/readbackDelays 可注入，便于离线测试。

import crypto from "node:crypto";
import zlib from "node:zlib";

export const ACCOUNT_API_BASE = "https://api5-normal-sinfonlinea.fqnovel.com";
export const PASSPORT_BASE = "https://hongguoduanju.com";
export const PASSPORT_TRUSTED_HOSTS = Object.freeze(["hongguoduanju.com", "www.hongguoduanju.com", "security.snssdk.com"]);
export const MAX_ACCOUNT_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_PASSPORT_BODY_BYTES = 1024 * 1024;
export const MAX_QR_IMAGE_BYTES = 512 * 1024;
export const MAX_QR_REDIRECTS = 5;
export const MAX_FAVORITE_PAGES = 20;
export const FAVORITE_PAGE_SIZE = 100;
export const DEFAULT_READBACK_DELAYS = Object.freeze([0, 300, 800, 1500]);
export const DEFAULT_TIMEOUT_MS = 20000;
export const COOLDOWN_DEFAULT_SECONDS = 90;
export const COOLDOWN_MIN_SECONDS = 30;
export const COOLDOWN_MAX_SECONDS = 600;
export const AUTH_COOKIE_NAMES = Object.freeze([
  "sessionid", "sessionid_ss", "sid_tt", "sid_guard", "sid_ucp_v1", "ssid_ucp_v1",
  "tt_sessionid", "uid_tt", "uid_tt_ss", "passport_csrf_token", "passport_auth_status", "passport_auth_status_ss",
]);
export const SESSION_COOKIE_NAMES = Object.freeze([
  "sessionid", "sessionid_ss", "sid_tt", "sid_guard", "sid_ucp_v1", "ssid_ucp_v1", "tt_sessionid",
]);
export const PASSPORT_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
export const ACCOUNT_APP = Object.freeze({
  versionName: "7.3.9.32", versionCode: 73932, aid: 8662, appName: "novelread",
  packageName: "com.phoenix.read", seriesBookType: 2,
});
export const ACCOUNT_DEVICE_DEFAULTS = Object.freeze({
  channel: "update_64", model: "25053RT47C", brand: "Redmi", osVersion: "16", osAPI: 36,
  resolution: "1280x2772", dpi: 520, pad: false, build: "BP2A.250605.031.A3",
});
export const QR_PATHS = Object.freeze({
  generate: "/passport/web/get_qrcode/",
  poll: "/passport/web/check_qrconnect/",
});
const ACCOUNT_NETWORK_MESSAGE = "无法连接红果账号服务，请稍后重试";
const PASSPORT_NETWORK_MESSAGE = "暂时无法连接红果扫码登录服务，请稍后重试";
const NUMERIC_ID = /^[0-9]{1,24}$/;
const INT64_MAX_DIGITS = "9223372036854775807";

export class AccountClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AccountClientError";
    this.code = code;
  }
}

function fail(code, message, extra) {
  const err = new AccountClientError(code, message);
  if (extra && typeof extra === "object") Object.assign(err, extra);
  return err;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function toInt(value) {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const s = value.trim();
    if (/^[+-]?[0-9]+(\.[0-9]+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? Math.trunc(n) : 0;
    }
  }
  return 0;
}

function toStr(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return String(value);
  return "";
}

function firstNonEmpty() {
  for (let i = 0; i < arguments.length; i++) {
    const s = toStr(arguments[i]);
    if (s.trim()) return s;
  }
  return "";
}

function firstPositive() {
  for (let i = 0; i < arguments.length; i++) {
    const n = toInt(arguments[i]);
    if (n > 0) return n;
  }
  return 0;
}

function mapField(obj, key) {
  if (!isPlainObject(obj)) return null;
  const v = obj[key];
  return isPlainObject(v) ? v : null;
}

export function parseTimestamp(value) {
  let n = toInt(value);
  if (n <= 0) return 0;
  if (n < 1000000000000) n *= 1000;
  return n;
}

export function validHeaderToken(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 8192) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x21 || c > 0x7e || c === 0x3b) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 设备参数（账号协议 deviceQueryPairs 的固定顺序）
// ---------------------------------------------------------------------------

function normalizeDevice(device) {
  if (!isPlainObject(device)) throw fail("HG_DEVICE_INVALID", "红果设备身份无效");
  const deviceId = toStr(device.deviceId !== undefined ? device.deviceId : device.device_id).trim();
  const iid = toStr(device.iid).trim();
  const cdid = toStr(device.cdid).trim();
  const openudid = toStr(device.openudid).trim();
  const ok = (s) => s.length > 0 && s.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(s);
  if (!ok(deviceId) || !ok(iid) || !ok(cdid) || !ok(openudid)) {
    throw fail("HG_DEVICE_INVALID", "红果设备身份无效");
  }
  return { deviceId, iid, cdid, openudid };
}

export function deviceQueryPairs(device, modelOverrides) {
  const d = normalizeDevice(device);
  const m = Object.assign({}, ACCOUNT_DEVICE_DEFAULTS, isPlainObject(modelOverrides) ? modelOverrides : {});
  const pad = m.pad === true;
  return [
    ["iid", d.iid],
    ["device_id", d.deviceId],
    ["ac", "wifi"],
    ["channel", String(m.channel)],
    ["aid", String(ACCOUNT_APP.aid)],
    ["app_name", ACCOUNT_APP.appName],
    ["cdid", d.cdid],
    ["version_code", String(ACCOUNT_APP.versionCode)],
    ["version_name", ACCOUNT_APP.versionName],
    ["device_platform", "android"],
    ["os", "android"],
    ["ssmix", "a"],
    ["device_type", String(m.model)],
    ["device_brand", String(m.brand)],
    ["language", "zh"],
    ["os_api", String(m.osAPI)],
    ["os_version", String(m.osVersion)],
    ["manifest_version_code", String(ACCOUNT_APP.versionCode)],
    ["resolution", String(m.resolution)],
    ["dpi", String(m.dpi)],
    ["update_version_code", String(ACCOUNT_APP.versionCode)],
    ["host_abi", "arm64-v8a"],
    ["dragon_device_type", pad ? "pad" : "phone"],
    ["pv_player", String(ACCOUNT_APP.versionCode)],
    ["compliance_status", "0"],
    ["need_personal_recommend", "1"],
    ["player_so_load", "1"],
    ["is_android_pad_screen", pad ? "1" : "0"],
    ["openudid", d.openudid],
  ];
}

export function buildAccountUserAgent(modelOverrides) {
  const m = Object.assign({}, ACCOUNT_DEVICE_DEFAULTS, isPlainObject(modelOverrides) ? modelOverrides : {});
  return ACCOUNT_APP.packageName + "/" + ACCOUNT_APP.versionCode + " (Linux; U; Android " + m.osVersion + "; zh_CN; " + m.model
    + "; Build/" + m.build + "; Cronet/TTNetVersion:8d40f833 2026-03-03 QuicVersion:21ac1950 2025-11-18)";
}

// ---------------------------------------------------------------------------
// 历史 / 收藏响应解析（归一化）
// ---------------------------------------------------------------------------

export function parseCloudProgress(row) {
  if (!isPlainObject(row)) return null;
  const id = firstNonEmpty(row.book_id_str, row.book_id, row.series_id);
  if (!NUMERIC_ID.test(id)) return null;
  let bookType = toInt(row.book_type);
  if (bookType <= 0) bookType = ACCOUNT_APP.seriesBookType;
  // 账号同步只覆盖短剧系列（book_type=2）；单本/有声书等不在范围内。
  if (bookType !== ACCOUNT_APP.seriesBookType) return null;
  let idx = toInt(row.vid_index);
  if (idx <= 0) idx = toInt(row.chapter_index);
  const count = firstPositive(row.episode_cnt, row.episode_count);
  const episodeIdRaw = firstNonEmpty(row.vid, row.item_id_str, row.item_id);
  const posMs = Math.max(toInt(row.current_play_position), 0);
  const durMs = Math.max(toInt(row.duration), 0);
  const updatedRaw = firstPositive(
    row.read_timestamp_ms, row.update_timestamp_ms, row.read_timestamp, row.read_time,
    row.last_read_time, row.update_time, row.modify_time
  );
  const item = {
    id,
    idx1: Math.max(idx, 0),
    count,
    title: toStr(row.book_name),
    cover: toStr(row.thumb_url),
    posMs,
    durMs,
    updatedAt: parseTimestamp(updatedRaw),
  };
  if (episodeIdRaw && episodeIdRaw !== "0" && NUMERIC_ID.test(episodeIdRaw)) item.episodeId = episodeIdRaw;
  return item;
}

export function parseCloudFavorites(obj) {
  const data = mapField(obj, "data");
  if (!data) throw fail("HG_FAVORITES_FORMAT", "账户收藏数据格式已变化");
  if (!Object.prototype.hasOwnProperty.call(data, "video_shelf_info")) {
    throw fail("HG_FAVORITES_FORMAT", "账户收藏列表格式已变化");
  }
  const shelf = data.video_shelf_info;
  if (shelf !== null && shelf !== undefined && !Array.isArray(shelf)) {
    throw fail("HG_FAVORITES_FORMAT", "账户收藏列表格式已变化");
  }
  const rows = Array.isArray(shelf) ? shelf : [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const video = isPlainObject(row.video_data) ? row.video_data : row;
    const id = firstNonEmpty(video.series_id, row.series_id, row.book_id);
    if (!NUMERIC_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      title: firstNonEmpty(row.series_title, video.title, row.book_name),
      cover: firstNonEmpty(row.series_cover_url, video.cover, video.cover_url, video.thumb_url, row.thumb_url),
      count: firstPositive(video.episode_cnt, video.episode_count, row.episode_cnt),
      collectTimeMs: parseTimestamp(row.collect_time),
    });
  }
  if (rows.length > 0 && out.length === 0) throw fail("HG_FAVORITES_FORMAT", "账户收藏条目格式已变化");
  return out;
}

// ---------------------------------------------------------------------------
// 冷却解析
// ---------------------------------------------------------------------------

export function cooldownSecondsFrom(apiData, apiMessage) {
  let secs = isPlainObject(apiData) ? toInt(apiData.min_ban_time) : 0;
  if (secs <= 0) {
    const m = /"?min_ban_time"?\s*[:=]\s*(\d+)/.exec(toStr(apiMessage));
    if (m) secs = Number(m[1]);
  }
  if (secs > 0) return Math.min(COOLDOWN_MAX_SECONDS, Math.max(COOLDOWN_MIN_SECONDS, secs));
  return COOLDOWN_DEFAULT_SECONDS;
}

// ---------------------------------------------------------------------------
// 扫码：二维码图片、授权跳转白名单、Cookie 会话构造
// ---------------------------------------------------------------------------

export function decodeQRImage(value) {
  const invalid = () => fail("HG_QR_BAD_IMAGE", "扫码登录服务没有返回有效二维码，请刷新");
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_QR_IMAGE_BYTES * 2) throw invalid();
  let text = value;
  const marker = text.indexOf("base64,");
  if (marker >= 0) text = text.slice(marker + 7);
  text = text.replace(/[\r\n]/g, "");
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw invalid();
  const bytes = Buffer.from(text, "base64");
  if (bytes.length === 0 || bytes.length > MAX_QR_IMAGE_BYTES) throw invalid();
  const png = bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!png && !jpeg) throw invalid();
  return { bytes, mime: png ? "image/png" : "image/jpeg" };
}

export function qrExpiryMs(expireTime, nowMs) {
  const v = toInt(expireTime);
  if (v > 1000000000) return v * 1000;
  if (v > 0) return nowMs + Math.min(v, 600) * 1000;
  return nowMs + 180 * 1000;
}

export function trustedRedirect(fromUrl, raw) {
  const invalid = () => fail("HG_QR_REDIRECT", "扫码登录的授权地址无效");
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) throw invalid();
  let u;
  try {
    u = new URL(text, fromUrl);
  } catch {
    throw invalid();
  }
  if (u.protocol !== "https:") throw invalid();
  if (u.username !== "" || u.password !== "") throw invalid();
  if (u.port !== "" && u.port !== "443") throw invalid();
  const host = u.hostname.toLowerCase();
  const own = new URL(PASSPORT_BASE + "/");
  const trustedHost = PASSPORT_TRUSTED_HOSTS.indexOf(host) !== -1;
  const ownHost = u.host === own.host;
  if (!trustedHost && !ownHost) throw invalid();
  const path = u.pathname;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(path);
  } catch {
    throw invalid();
  }
  const pathOk = (path === "/" || path.startsWith("/passport/"))
    && (decodedPath === "/" || decodedPath.startsWith("/passport/"));
  if (!pathOk) throw invalid();
  if (decodedPath.indexOf("\0") !== -1 || decodedPath.indexOf("\\") !== -1) throw invalid();
  if (decodedPath.split("/").some((seg) => seg === "." || seg === "..")) throw invalid();
  return u;
}

export function buildCookieSession(cookies, token) {
  const map = cookies instanceof Map
    ? cookies
    : (isPlainObject(cookies) ? new Map(Object.entries(cookies)) : new Map());
  const picked = new Map();
  for (const entry of map) {
    const name = entry[0];
    const value = entry[1];
    if (AUTH_COOKIE_NAMES.indexOf(name) === -1) continue;
    if (typeof value !== "string" || !validHeaderToken(value)) continue;
    picked.set(name, value);
  }
  const tok = typeof token === "string" && validHeaderToken(token) ? token : "";
  let hasSession = false;
  for (const name of SESSION_COOKIE_NAMES) {
    if (picked.has(name)) { hasSession = true; break; }
  }
  if (!tok && !hasSession) throw fail("HG_QR_NO_CREDENTIALS", "官网尚未下发登录态，请重新登录");
  const names = Array.from(picked.keys()).sort();
  const cookie = names.map((name) => name + "=" + picked.get(name)).join("; ");
  return { cookie, token: tok };
}

// ---------------------------------------------------------------------------
// Cookie jar（按域名/路径匹配，仅用于单次扫码尝试的内存中）
// ---------------------------------------------------------------------------

function parseSetCookieHeader(line) {
  if (typeof line !== "string") return null;
  const parts = line.split(";");
  const first = parts[0];
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  let value = first.slice(eq + 1).trim();
  if (!name || !/^[\x21-\x3a\x3c-\x7e]+$/.test(name)) return null;
  if (value.length >= 2 && value.charAt(0) === "\"" && value.charAt(value.length - 1) === "\"") {
    value = value.slice(1, -1);
  }
  const cookie = { name, value, domain: null, path: null, secure: false, maxAge: null, expires: null };
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const ieq = part.indexOf("=");
    const attr = (ieq < 0 ? part : part.slice(0, ieq)).trim().toLowerCase();
    const av = ieq < 0 ? "" : part.slice(ieq + 1).trim();
    if (attr === "domain") {
      const d = av.replace(/^\./, "").toLowerCase();
      if (d && /^[a-z0-9.-]+$/.test(d)) cookie.domain = d;
    } else if (attr === "path") {
      if (av.charAt(0) === "/") cookie.path = av;
    } else if (attr === "secure") {
      cookie.secure = true;
    } else if (attr === "max-age") {
      const n = Number(av);
      if (Number.isFinite(n)) cookie.maxAge = Math.trunc(n);
    } else if (attr === "expires") {
      const t = Date.parse(av);
      if (Number.isFinite(t)) cookie.expires = t;
    }
  }
  return cookie;
}

function setCookieHeaders(resp) {
  const headers = resp && resp.headers;
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    try {
      const list = headers.getSetCookie();
      if (Array.isArray(list)) return list.filter((v) => typeof v === "string");
    } catch { /* ignore */ }
  }
  if (typeof headers.raw === "function") {
    try {
      const raw = headers.raw();
      if (raw && Array.isArray(raw["set-cookie"])) return raw["set-cookie"].filter((v) => typeof v === "string");
    } catch { /* ignore */ }
  }
  if (typeof headers === "object") {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "set-cookie") {
        const v = headers[key];
        if (Array.isArray(v)) return v.filter((s) => typeof s === "string");
        if (typeof v === "string") return [v];
      }
    }
  }
  if (typeof headers.get === "function") {
    try {
      const single = headers.get("set-cookie");
      if (single) return [String(single)];
    } catch { /* ignore */ }
  }
  return [];
}

export function createCookieJar(now) {
  const readNow = () => {
    const raw = Number(typeof now === "function" ? now() : (now === undefined ? Date.now() : now));
    return Number.isFinite(raw) ? raw : Date.now();
  };
  const entries = new Map();
  let seq = 0;

  function defaultPath(pathname) {
    if (!pathname || pathname.charAt(0) !== "/") return "/";
    const idx = pathname.lastIndexOf("/");
    if (idx <= 0) return "/";
    return pathname.slice(0, idx);
  }

  function domainMatches(host, domain) {
    return host === domain || host.endsWith("." + domain);
  }

  function pathMatches(reqPath, cookiePath) {
    if (reqPath === cookiePath) return true;
    if (!reqPath.startsWith(cookiePath)) return false;
    return cookiePath.charAt(cookiePath.length - 1) === "/" || reqPath.charAt(cookiePath.length) === "/";
  }

  function storeFromResponse(urlValue, resp) {
    let url;
    try {
      url = urlValue instanceof URL ? urlValue : new URL(String(urlValue));
    } catch {
      return;
    }
    const host = url.hostname.toLowerCase();
    for (const line of setCookieHeaders(resp)) {
      const c = parseSetCookieHeader(line);
      if (!c) continue;
      let domain = host;
      let hostOnly = true;
      if (c.domain) {
        if (!domainMatches(host, c.domain)) continue;
        domain = c.domain;
        hostOnly = false;
      }
      const cookiePath = c.path || defaultPath(url.pathname);
      const key = (hostOnly ? "h:" : "d:") + domain + "|" + cookiePath + "|" + c.name;
      const nowMs = readNow();
      let expiresAt = null;
      if (c.maxAge !== null) {
        if (c.maxAge <= 0) { entries.delete(key); continue; }
        expiresAt = nowMs + c.maxAge * 1000;
      } else if (c.expires !== null) {
        if (c.expires <= nowMs) { entries.delete(key); continue; }
        expiresAt = c.expires;
      }
      const existing = entries.get(key);
      entries.set(key, {
        name: c.name, value: c.value, domain, hostOnly, path: cookiePath,
        secure: c.secure, expiresAt, order: existing ? existing.order : seq++,
      });
    }
  }

  function cookiesFor(urlValue) {
    let url;
    try {
      url = urlValue instanceof URL ? urlValue : new URL(String(urlValue));
    } catch {
      return [];
    }
    const host = url.hostname.toLowerCase();
    const reqPath = url.pathname || "/";
    const nowMs = readNow();
    const out = [];
    for (const entry of Array.from(entries.entries())) {
      const key = entry[0];
      const c = entry[1];
      if (c.expiresAt !== null && c.expiresAt <= nowMs) { entries.delete(key); continue; }
      if (c.hostOnly ? host !== c.domain : !domainMatches(host, c.domain)) continue;
      if (!pathMatches(reqPath, c.path)) continue;
      if (c.secure && url.protocol !== "https:") continue;
      out.push(c);
    }
    out.sort((a, b) => (b.path.length - a.path.length) || (a.order - b.order));
    return out;
  }

  function cookieHeaderFor(urlValue) {
    return cookiesFor(urlValue)
      .filter((c) => validHeaderToken(c.name) && validHeaderToken(c.value))
      .map((c) => c.name + "=" + c.value)
      .join("; ");
  }

  return { storeFromResponse, cookiesFor, cookieHeaderFor };
}

// ---------------------------------------------------------------------------
// 通用响应读取 / 带超时 fetch
// ---------------------------------------------------------------------------

function headerValue(resp, name) {
  const headers = resp && resp.headers;
  if (!headers) return null;
  if (typeof headers.get === "function") {
    try {
      const v = headers.get(name);
      if (v !== null && v !== undefined) return String(v);
    } catch { /* ignore */ }
  }
  if (typeof headers === "object") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        const v = headers[key];
        if (Array.isArray(v)) return v.length ? String(v[0]) : null;
        if (v !== undefined && v !== null) return String(v);
      }
    }
  }
  return null;
}

async function discardBody(resp) {
  try {
    if (resp && resp.body && typeof resp.body.cancel === "function") await resp.body.cancel();
  } catch { /* ignore */ }
}

async function readBodyLimited(resp, maxBytes, tooLargeMessage, networkMessage, timed) {
  const declaredRaw = headerValue(resp, "content-length");
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await discardBody(resp);
      throw fail("HG_RESPONSE_TOO_LARGE", tooLargeMessage);
    }
  }
  const body = resp && resp.body;
  if (!body || typeof body.getReader !== "function") {
    // 不可流式限量的响应体不能先无界 arrayBuffer/text 读入再判断大小。
    await discardBody(resp);
    throw fail("HG_BAD_RESPONSE", "红果账号接口响应体不可读");
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let oversized = false;
  const timeoutPromise = timed ? timed.timeoutPromise : null;
  const race = (p) => (timeoutPromise ? Promise.race([p, timeoutPromise]) : p);
  try {
    for (;;) {
      const step = await race(reader.read());
      if (!step || step.done) break;
      const value = step.value;
      const chunk = Buffer.isBuffer(value)
        ? value
        : (value instanceof Uint8Array
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(String(value), "utf8"));
      total += chunk.length;
      if (total > maxBytes) {
        oversized = true;
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
      chunks.push(chunk);
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* ignore */ }
    if (err && typeof err.code === "string" && err.code.indexOf("HG_") === 0) throw err;
    if (timed && timed.timedOut()) throw fail("HG_TIMEOUT", networkMessage);
    throw fail("HG_NETWORK", networkMessage);
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  if (oversized) throw fail("HG_RESPONSE_TOO_LARGE", tooLargeMessage);
  return Buffer.concat(chunks, total);
}

// 启动一次受超时约束的请求；超时计时器一直覆盖到调用方读完响应体并显式 finish()。
function beginTimedRequest(fetchImpl, url, init, timeoutMs, networkMessage) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const finalInit = controller ? Object.assign({}, init, { signal: controller.signal }) : init;
  let timer = null;
  let timedOut = false;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { if (controller) controller.abort(); } catch { /* ignore */ }
      reject(fail("HG_TIMEOUT", networkMessage));
    }, timeoutMs);
  });
  // 比赛结束后超时 Promise 可能仍被拒绝，避免产生未处理的 rejection。
  timeoutPromise.catch(() => {});
  const responsePromise = Promise.resolve().then(() => fetchImpl(url, finalInit)).then((resp) => {
    if (!resp || typeof resp !== "object") throw fail("HG_BAD_RESPONSE", "红果账号接口返回格式异常");
    return resp;
  }).catch((err) => {
    if (err && typeof err.code === "string" && err.code.indexOf("HG_") === 0) throw err;
    if (timedOut) throw fail("HG_TIMEOUT", networkMessage);
    throw fail("HG_NETWORK", networkMessage);
  });
  responsePromise.catch(() => {});
  return {
    response: Promise.race([responsePromise, timeoutPromise]),
    timeoutPromise,
    timedOut: () => timedOut,
    finish() { if (timer) { clearTimeout(timer); timer = null; } },
  };
}

// ---------------------------------------------------------------------------
// 写请求原始 JSON 数字（book_id / vid 超过 2^53，必须保持完整数字串）
// ---------------------------------------------------------------------------

class RawNumber {
  constructor(digits) {
    this.digits = String(digits);
  }
}

function stringifyPayload(value) {
  const marker = "@@HG_RAW_NUMBER_" + crypto.randomBytes(6).toString("hex") + "_";
  const raws = [];
  const json = JSON.stringify(value, (key, v) => {
    if (v instanceof RawNumber) {
      const token = marker + raws.length + "@@";
      raws.push(v.digits);
      return token;
    }
    return v;
  });
  const re = new RegExp("\"" + marker + "([0-9]+)@@\"", "g");
  return json.replace(re, (m, idx) => {
    const d = raws[Number(idx)];
    return d === undefined ? "0" : d;
  });
}

function canonicalDigits(id) {
  return String(id).replace(/^0+(?=[0-9])/, "");
}

function exceedsInt64(digits) {
  return digits.length > INT64_MAX_DIGITS.length
    || (digits.length === INT64_MAX_DIGITS.length && BigInt(digits) > BigInt(INT64_MAX_DIGITS));
}

function bookIdJsonNumber(id) {
  const d = canonicalDigits(id);
  return d && exceedsInt64(d) ? INT64_MAX_DIGITS : d;
}

function episodeVidDigits(episodeId) {
  if (!NUMERIC_ID.test(episodeId)) return null;
  const d = canonicalDigits(episodeId);
  if (!d || BigInt(d) <= 0n) return null;
  if (exceedsInt64(d)) return null;
  return d;
}

function encodeQueryComponent(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
}

function setHeader(headers, name, value) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower && key !== name) delete headers[key];
  }
  headers[name] = value;
}

function normalizeSession(session) {
  if (!isPlainObject(session)) throw fail("HG_SESSION_INVALID", "红果账号连接状态无效");
  const cookie = typeof session.cookie === "string" ? session.cookie : "";
  const token = typeof session.token === "string" ? session.token : "";
  if (!cookie && !token) throw fail("HG_SESSION_INVALID", "红果账号连接状态无效");
  if (/[\r\n\0]/.test(cookie) || /[\r\n\0]/.test(token)) throw fail("HG_SESSION_INVALID", "红果账号连接状态无效");
  if (token && !validHeaderToken(token)) throw fail("HG_SESSION_INVALID", "红果账号连接状态无效");
  return { cookie, token };
}

function isRetryableReadError(err) {
  if (!err || typeof err.code !== "string") return false;
  if (err.code === "HG_NETWORK" || err.code === "HG_TIMEOUT") return true;
  if (err.code === "HG_HTTP_STATUS" && Number(err.status) >= 500 && Number(err.status) <= 599) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

export function createAccountClient(options) {
  const opts = isPlainObject(options) ? options : {};
  const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  const nowOpt = opts.now;
  const now = () => {
    const raw = typeof nowOpt === "function" ? nowOpt() : (nowOpt === undefined ? Date.now() : nowOpt);
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : Date.now();
  };
  const sleep = typeof opts.sleep === "function"
    ? opts.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const delaysRaw = Array.isArray(opts.readbackDelays) ? opts.readbackDelays : DEFAULT_READBACK_DELAYS;
  const readbackDelays = delaysRaw.length > 0
    ? delaysRaw.map((n) => { const v = Number(n); return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0; })
    : [0];
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const deviceModel = Object.assign({}, ACCOUNT_DEVICE_DEFAULTS, isPlainObject(opts.deviceModel) ? opts.deviceModel : {});
  const accountUserAgent = buildAccountUserAgent(deviceModel);
  const signerOpt = opts.signer && typeof opts.signer === "object" ? opts.signer : null;
  let signerPromise = null;
  let devicePromise = null;

  function currentNow() {
    return Math.trunc(now());
  }

  async function resolveDeviceOnce() {
    let candidate;
    if (typeof opts.deviceProvider === "function") candidate = await opts.deviceProvider();
    else if (typeof opts.device === "function") candidate = await opts.device();
    else if (opts.device !== undefined && opts.device !== null) candidate = await opts.device;
    else if (typeof opts.dataDir === "string" && opts.dataDir.trim()) {
      const mod = await import("./account-device.mjs");
      candidate = await mod.loadAccountDevice({
        dataDir: opts.dataDir, fetchImpl, now, timeoutMs: Number(opts.registerTimeoutMs) > 0 ? Number(opts.registerTimeoutMs) : undefined,
      });
    } else {
      throw fail("HG_DEVICE_MISSING", "未配置红果设备身份");
    }
    return normalizeDevice(candidate);
  }

  async function getDevice() {
    if (!devicePromise) {
      devicePromise = Promise.resolve().then(resolveDeviceOnce).catch((err) => {
        devicePromise = null;
        throw err;
      });
    }
    return devicePromise;
  }

  async function getSigner() {
    if (signerOpt) return signerOpt;
    if (!signerPromise) {
      signerPromise = import("./account-sign.cjs").then((mod) => {
        const s = mod.default || mod;
        if (!s || typeof s.signGET !== "function" || typeof s.signPOST !== "function") throw new Error("bad sign module");
        return s;
      }).catch(() => {
        signerPromise = null;
        throw fail("HG_SIGN_UNAVAILABLE", "红果账号签名组件不可用");
      });
    }
    return signerPromise;
  }

  function cooldownError(apiErr) {
    const seconds = cooldownSecondsFrom(apiErr && apiErr.apiData, apiErr && apiErr.apiMessage);
    return fail("HG_COOLDOWN", "红果写入冷却中，请稍后再试", { cooldownSeconds: seconds, apiCode: 100 });
  }

  async function accountRequestOnce(req) {
    if (typeof req.guard === "function") req.guard();
    const device = req.device;
    const signer = req.signer;
    const nowMs = req.nowMs;
    const pairs = deviceQueryPairs(device, deviceModel).concat(
      (req.params || []).map((pair) => [String(pair[0]), String(pair[1])])
    );
    let wire = null;
    let signed;
    try {
      if (req.payload !== undefined) {
        const jsonText = typeof req.payload === "string" ? req.payload : stringifyPayload(req.payload);
        wire = zlib.gzipSync(Buffer.from(jsonText, "utf8"));
        signed = await signer.signPOST({
          path: req.path, pairs, nowMillis: nowMs, deviceId: device.deviceId,
          versionName: ACCOUNT_APP.versionName, body: wire,
        });
      } else {
        signed = await signer.signGET({
          path: req.path, pairs, nowMillis: nowMs, deviceId: device.deviceId,
          versionName: ACCOUNT_APP.versionName,
        });
      }
    } catch (err) {
      if (err && typeof err.code === "string" && err.code.indexOf("HG_") === 0) throw err;
      throw fail("HG_SIGN_UNAVAILABLE", "红果账号签名组件不可用");
    }
    if (!signed || typeof signed.query !== "string" || !isPlainObject(signed.headers)) {
      throw fail("HG_SIGN_UNAVAILABLE", "红果账号签名组件不可用");
    }
    // 签名模块加载/签名期间连接可能已断开或换绑：真正发起网络请求前再检查一次。
    if (typeof req.guard === "function") req.guard();
    const headers = Object.assign({}, signed.headers);
    const session = req.session ? normalizeSession(req.session) : null;
    setHeader(headers, "User-Agent", accountUserAgent);
    setHeader(headers, "x-ss-dp", String(ACCOUNT_APP.aid));
    setHeader(headers, "lc", "101");
    setHeader(headers, "x-reading-request", String(nowMs) + "-" + String(crypto.randomInt(0, 0x7fffffff)));
    if (wire) {
      setHeader(headers, "Content-Encoding", "gzip");
      setHeader(headers, "Content-Type", "application/json; charset=UTF-8");
    }
    if (session) {
      if (session.cookie) setHeader(headers, "Cookie", session.cookie);
      if (session.token) setHeader(headers, "x-tt-token", session.token);
    }
    const url = ACCOUNT_API_BASE + req.path + "?" + signed.query;
    const init = { method: req.method, headers, redirect: "manual" };
    if (wire) init.body = wire;
    const timed = beginTimedRequest(fetchImpl, url, init, timeoutMs, ACCOUNT_NETWORK_MESSAGE);
    let body;
    try {
      const resp = await timed.response;
      if (Number(resp.status) !== 200) {
        await discardBody(resp);
        throw fail("HG_HTTP_STATUS", "红果账号请求失败（HTTP " + Number(resp.status) + "）", { status: Number(resp.status) });
      }
      body = await readBodyLimited(resp, MAX_ACCOUNT_BODY_BYTES, "红果账号接口响应过大", ACCOUNT_NETWORK_MESSAGE, timed);
    } finally {
      timed.finish();
    }
    const rawText = body.toString("utf8");
    if (rawText.length === 0) throw fail("HG_EMPTY_RESPONSE", "红果账号接口返回空响应，请稍后重试");
    let obj;
    try {
      obj = JSON.parse(stripBom(rawText));
    } catch {
      throw fail("HG_BAD_RESPONSE", "红果账号接口返回格式异常");
    }
    if (!isPlainObject(obj)) throw fail("HG_BAD_RESPONSE", "红果账号接口返回格式异常");
    const code = toInt(obj.code);
    if (code !== 0) {
      throw fail("HG_API", "红果账号接口返回错误（" + code + "）", {
        apiCode: code,
        apiMessage: toStr(obj.message),
        apiData: isPlainObject(obj.data) ? obj.data : null,
      });
    }
    return obj;
  }

  async function accountRequest(req) {
    const method = req.method;
    const maxAttempts = method === "GET" && req.retry !== false ? 2 : 1;
    let lastErr;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (typeof req.guard === "function") req.guard();
      try {
        const device = await getDevice();
        const signer = await getSigner();
        return await accountRequestOnce(Object.assign({}, req, { device, signer, nowMs: currentNow() }));
      } catch (err) {
        lastErr = err;
        if (attempt + 1 < maxAttempts && isRetryableReadError(err)) continue;
        throw err;
      }
    }
    throw lastErr;
  }

  // ----- 资料 -----

  async function fetchProfile(session) {
    const s = normalizeSession(session);
    let obj;
    try {
      obj = await accountRequest({ method: "GET", path: "/reading/user/info/v1/", session: s });
    } catch (err) {
      if (err && (err.code === "HG_API" || err.code === "HG_TIMEOUT")) throw err;
      obj = await accountRequest({ method: "GET", path: "/reading/user/info/v", session: s });
    }
    const data = mapField(obj, "data");
    if (!data || data.is_login === false) {
      throw fail("HG_PROFILE_UNAVAILABLE", "扫码账号暂时无法连接红果账号数据，请重试");
    }
    let userId = firstNonEmpty(data.user_id_str, data.user_id, data.uid);
    const bizUserId = toStr(data.biz_user_id).trim();
    const name = firstNonEmpty(data.user_name, data.name);
    const avatarUrl = firstNonEmpty(data.avatar_url, data.avatar);
    if (userId === "0") userId = "";
    if (!bizUserId || bizUserId === "0") {
      if (userId) throw fail("HG_NOT_PROVISIONED", "该账号尚未在官方红果 App 初始化资料，请先在手机红果 App 登录一次");
      throw fail("HG_PROFILE_UNAVAILABLE", "扫码账号暂时无法连接红果账号数据，请重试");
    }
    return { name, avatarUrl, userId, bizUserId };
  }

  // ----- 历史 -----

  async function readHistory(session, pageOptions) {
    const s = normalizeSession(session);
    const o = pageOptions === undefined ? {} : pageOptions;
    if (!isPlainObject(o)) throw fail("HG_HISTORY_INVALID", "历史分页参数无效");
    const offsetRaw = o.offset === undefined ? 0 : Number(o.offset);
    const limitRaw = o.limit === undefined ? 100 : Number(o.limit);
    if (!Number.isInteger(offsetRaw) || offsetRaw < 0) throw fail("HG_HISTORY_INVALID", "历史分页参数无效");
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 1000) throw fail("HG_HISTORY_INVALID", "历史分页参数无效");
    const params = [
      ["book_type", String(ACCOUNT_APP.seriesBookType)],
      ["offset", String(offsetRaw)],
      ["limit", String(limitRaw)],
      ["query_soft_deleted", "false"],
      ["is_first_load", offsetRaw === 0 ? "true" : "false"],
      ["last_min_read_timestamp_ms", "0"],
      ["full_field", "false"],
    ];
    const obj = await accountRequest({ method: "GET", path: "/reading/bookapi/read_history/list/v", params, session: s });
    const data = mapField(obj, "data");
    if (!data) throw fail("HG_HISTORY_FORMAT", "云端历史数据格式已变化");
    const rows = Array.isArray(data.data_list) ? data.data_list : [];
    let nextOffset = offsetRaw + rows.length;
    const serverNext = toInt(data.next_offset);
    if (serverNext > offsetRaw) nextOffset = serverNext;
    const total = toInt(data.total);
    let hasMore = rows.length > 0 && (total === 0 || nextOffset < total);
    if (typeof data.has_more === "boolean") hasMore = data.has_more && rows.length > 0;
    const items = [];
    for (const row of rows) {
      const item = parseCloudProgress(row);
      if (item) items.push(item);
    }
    return { items, hasMore, nextOffset };
  }

  async function uploadHistory(session, item, options = {}) {
    const s = normalizeSession(session);
    const guard = options && typeof options.guard === "function" ? options.guard : null;
    if (!isPlainObject(item)) throw fail("HG_HISTORY_INVALID", "历史条目格式无效");
    const id = toStr(item.id).trim();
    if (!NUMERIC_ID.test(id)) throw fail("HG_HISTORY_INVALID", "历史条目格式无效");
    const idx1 = toInt(item.idx1);
    if (idx1 < 1) throw fail("HG_HISTORY_INVALID", "历史条目格式无效");
    const count = Math.max(toInt(item.count), 0);
    const posMs = Math.max(toInt(item.posMs), 0);
    const durMs = Math.max(toInt(item.durMs), 0);
    const title = toStr(item.title).trim();
    const cover = toStr(item.cover).trim();
    const episodeId = toStr(item.episodeId).trim();
    const nowMs = currentNow();
    const updatedAtMs = parseTimestamp(item.updatedAt);
    const ts = updatedAtMs > 0 ? updatedAtMs : nowMs;
    const bookType = ACCOUNT_APP.seriesBookType;
    const entry = {
      book_id: new RawNumber(bookIdJsonNumber(id)),
      book_id_str: id,
      book_type: bookType,
      vid_index: idx1,
      chapter_index: idx1,
      read_timestamp_ms: ts,
      update_timestamp_ms: ts,
      current_play_position: posMs,
      player_accumulate_total_time: posMs,
      duration: durMs,
      episode_cnt: count,
      is_delete: false,
      use_soft_delete: false,
      is_listen_mode: false,
      effective_consumption_status: 1,
      genre_type: 2150,
    };
    const vidDigits = episodeId ? episodeVidDigits(episodeId) : null;
    if (vidDigits) entry.vid = new RawNumber(vidDigits);
    if (title) entry.book_name = title;
    if (cover) entry.thumb_url = cover;
    let obj;
    try {
      obj = await accountRequest({
        method: "POST", path: "/reading/bookapi/read_history/update/v",
        payload: { update_datas: [entry] }, session: s, guard,
      });
    } catch (err) {
      if (err && err.code === "HG_API" && err.apiCode === 100) throw cooldownError(err);
      throw err;
    }
    const data = mapField(obj, "data");
    const failedRows = data && Array.isArray(data.update_fail_datas) ? data.update_fail_datas : [];
    if (failedRows.length > 0) throw fail("HG_HISTORY_REJECTED", "云端拒绝了这次进度上报");
    if (!vidDigits) return { ok: true, progressOk: true };
    // 历史写已确认，但第二条进度写属于一次新的上游写；连接失效时不得再发。
    if (guard) guard();
    const rate = durMs > 0 ? Math.min(posMs / durMs, 1).toFixed(4) : "0";
    const progressPayload = {
      books: [{
        book_id: id,
        item_id: episodeId,
        vid_index: idx1,
        current_play_time: posMs,
        current_total_time: durMs,
        episode_count: count,
        read_timestamp_ms: ts,
        book_type: bookType,
        progress_rate: rate,
        player_cumulative_total_duration: posMs,
        is_listen_mode: false,
        effective_consumption_status: 1,
      }],
      write_mode: 1,
    };
    try {
      await accountRequest({
        method: "POST", path: "/reading/bookapi/read_progress/upload/v1/",
        payload: progressPayload, session: s, guard,
      });
    } catch (err) {
      // 连接失效是同步中止条件，不是可忽略的部分失败。
      if (err && err.code === "HONGGUO_CONNECTION_CHANGED") throw err;
      if (err && err.code === "HG_API" && err.apiCode === 100) {
        const ce = cooldownError(err);
        ce.historyOk = true;
        ce.progressOk = false;
        throw ce;
      }
      return { ok: true, progressOk: false, progressError: err && typeof err.code === "string" ? err.code : "HG_PROGRESS_FAILED" };
    }
    return { ok: true, progressOk: true };
  }

  // ----- 收藏 -----

  function favoritesIncomplete(causeCode, message) {
    const extra = typeof causeCode === "string" && causeCode ? { causeCode } : undefined;
    return fail("HG_FAVORITES_INCOMPLETE", message || "红果收藏列表读取不完整，请稍后重试", extra);
  }

  async function readFavorites(session) {
    const s = normalizeSession(session);
    let firstObj = null;
    let firstParsed = null;
    let firstError = null;
    try {
      firstObj = await accountRequest({ method: "GET", path: "/reading/bookapi/bookshelf/video/info/v1/", session: s });
      firstParsed = parseCloudFavorites(firstObj);
    } catch (err) {
      firstError = err;
      firstParsed = null;
    }
    if (!firstParsed) {
      try {
        const fallback = await accountRequest({ method: "GET", path: "/reading/bookapi/bookshelf/video/list/v", session: s });
        const fallbackData = mapField(fallback, "data");
        if (!fallbackData) throw fail("HG_FAVORITES_FORMAT", "红果收藏接口返回格式异常");
        if (fallbackData.has_more === true) throw fail("HG_FAVORITES_TRUNCATED", "红果收藏列表存在未读分页");
        const items = parseCloudFavorites(fallback);
        return { items, complete: true };
      } catch (err) {
        const causeCode = err && typeof err.code === "string" && err.code
          ? err.code
          : (firstError && firstError.code) || "HG_FAVORITES_FORMAT";
        throw favoritesIncomplete(causeCode);
      }
    }
    const merged = [];
    const seen = new Set();
    const addAll = (list) => {
      for (const item of list) {
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
      }
    };
    addAll(firstParsed);
    let obj = firstObj;
    let offset = 0;
    let pages = 1;
    for (;;) {
      const data = mapField(obj, "data");
      if (!data) throw favoritesIncomplete("HG_FAVORITES_FORMAT");
      const more = data.has_more === true;
      if (!more) return { items: merged, complete: true };
      if (pages >= MAX_FAVORITE_PAGES) throw favoritesIncomplete("HG_FAVORITES_TRUNCATED");
      const next = toInt(data.next_offset);
      const rows = Array.isArray(data.video_shelf_info) ? data.video_shelf_info : [];
      if (next <= offset || rows.length === 0) throw favoritesIncomplete("HG_FAVORITES_PAGINATION");
      offset = next;
      let nextObj;
      try {
        nextObj = await accountRequest({
          method: "GET", path: "/reading/bookapi/bookshelf/video/info/v1/",
          params: [["offset", String(offset)], ["count", String(FAVORITE_PAGE_SIZE)]], session: s,
        });
      } catch (err) {
        throw favoritesIncomplete(err && typeof err.code === "string" ? err.code : "HG_NETWORK");
      }
      const nextData = mapField(nextObj, "data");
      if (!nextData) throw favoritesIncomplete("HG_FAVORITES_FORMAT");
      let pageItems;
      try {
        pageItems = parseCloudFavorites(nextObj);
      } catch (err) {
        throw favoritesIncomplete(err && typeof err.code === "string" ? err.code : "HG_FAVORITES_FORMAT");
      }
      if (pageItems.length === 0 && nextData.has_more === true) throw favoritesIncomplete("HG_FAVORITES_EMPTY_PAGE");
      addAll(pageItems);
      pages++;
      obj = nextObj;
    }
  }

  async function setFavorite(session, idRaw, add) {
    const s = normalizeSession(session);
    const id = toStr(idRaw).trim();
    if (!NUMERIC_ID.test(id)) throw fail("HG_FAVORITE_INVALID", "剧集标识不合法");
    const wantAdd = Boolean(add);
    const entry = {
      book_id: id,
      book_type: ACCOUNT_APP.seriesBookType,
      modify_time: currentNow(),
      video_shelf_operate_type: wantAdd ? 0 : 1,
    };
    if (!wantAdd) entry.group_name = "";
    const payload = { is_cancelled: false, update_bookshelf_video_list: [entry] };
    try {
      await accountRequest({ method: "POST", path: "/reading/bookapi/bookshelf/video/update/v1/", payload, session: s });
    } catch (err) {
      if (err && err.code === "HG_API" && err.apiCode === 100) throw cooldownError(err);
      throw err;
    }
    return { ok: true };
  }

  // 可选便利方法：写后按 readbackDelays 重新读取收藏全量并确认目标状态（setFavorite 本身只写一次、不回读）。
  async function confirmFavorite(session, idRaw, add) {
    const s = normalizeSession(session);
    const id = toStr(idRaw).trim();
    if (!NUMERIC_ID.test(id)) throw fail("HG_FAVORITE_INVALID", "剧集标识不合法");
    const wantAdd = Boolean(add);
    let lastIncomplete = null;
    for (const delay of readbackDelays) {
      if (delay > 0) await sleep(delay);
      let res;
      try {
        res = await readFavorites(s);
      } catch (err) {
        if (err && err.code === "HG_FAVORITES_INCOMPLETE") lastIncomplete = err;
        continue;
      }
      if (!res || res.complete !== true) continue;
      const present = res.items.some((item) => item.id === id);
      if (present === wantAdd) return { ok: true, confirmed: true, items: res.items, complete: true };
    }
    if (lastIncomplete) throw lastIncomplete;
    throw fail("HG_FAVORITE_UNCONFIRMED", "收藏同步尚未确认，请稍后重试");
  }

  // ----- 扫码登录（passport） -----

  function passportQuery(params) {
    return params.map((pair) => encodeQueryComponent(pair[0]) + "=" + encodeQueryComponent(pair[1])).join("&");
  }

  async function passportGet(attempt, path) {
    const pairs = [
      ["aid", "513755"],
      ["next", PASSPORT_BASE + "/"],
      ["language", "zh"],
      ["is_from_ttaccountsdk", "1"],
      ["passport_jssdk_version", "3.4.10"],
      ["passport_jssdk_type", "normal"],
      ["account_sdk_source", "web"],
    ];
    if (attempt.token) pairs.push(["token", attempt.token]);
    const urlString = PASSPORT_BASE + path + "?" + passportQuery(pairs);
    const headers = {
      "User-Agent": PASSPORT_USER_AGENT,
      Origin: PASSPORT_BASE,
      Referer: PASSPORT_BASE + "/",
      Accept: "application/json, text/javascript",
    };
    const csrf = attempt.jar.cookiesFor(PASSPORT_BASE + "/").find((c) => c.name === "passport_csrf_token");
    if (csrf && csrf.value) headers["x-tt-passport-csrf-token"] = csrf.value;
    const timed = beginTimedRequest(
      fetchImpl, urlString, { method: "GET", headers, redirect: "manual" }, timeoutMs, PASSPORT_NETWORK_MESSAGE
    );
    let body;
    try {
      const resp = await timed.response;
      attempt.jar.storeFromResponse(urlString, resp);
      if (Number(resp.status) !== 200) {
        await discardBody(resp);
        throw fail("HG_PASSPORT_HTTP", "暂时无法连接红果扫码登录服务，请稍后重试", { status: Number(resp.status) });
      }
      body = await readBodyLimited(resp, MAX_PASSPORT_BODY_BYTES, "红果扫码登录服务响应过大", PASSPORT_NETWORK_MESSAGE, timed);
    } finally {
      timed.finish();
    }
    const text = stripBom(body.toString("utf8"));
    const bad = () => fail("HG_QR_BAD_RESPONSE", "扫码登录服务返回异常，请刷新二维码");
    if (!text.trim()) throw bad();
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      throw bad();
    }
    if (!isPlainObject(obj)) throw bad();
    const data = isPlainObject(obj.data) ? obj.data : null;
    if (!data) {
      const topCode = toInt(obj.code);
      if (topCode === 2035) throw fail("HG_QR_EXPIRED", "二维码已失效，请刷新二维码", { qrCode: 2035 });
      if (topCode !== 0) throw fail("HG_QR_ERROR", "官网暂时无法完成扫码登录（错误码 " + topCode + "），请刷新二维码", { qrCode: topCode });
      throw bad();
    }
    const captcha = data.captcha;
    if (captcha !== undefined && captcha !== null && captcha !== false && captcha !== "" && captcha !== 0) {
      throw fail("HG_QR_CAPTCHA", "官网要求额外安全验证，请稍后刷新二维码");
    }
    let code = toInt(data.error_code);
    if (code === 0) code = toInt(obj.code);
    if (code === 0) return data;
    if (code === 2035) throw fail("HG_QR_EXPIRED", "二维码已失效，请刷新二维码", { qrCode: 2035 });
    throw fail("HG_QR_ERROR", "官网暂时无法完成扫码登录（错误码 " + code + "），请刷新二维码", { qrCode: code });
  }

  const attempts = new Map();

  function pruneAttempts() {
    if (attempts.size < 128) return;
    const nowMs = currentNow();
    for (const pair of Array.from(attempts.entries())) {
      const att = pair[1];
      if (att.expiresAt > 0 && att.expiresAt <= nowMs) attempts.delete(pair[0]);
    }
    while (attempts.size >= 128) {
      const first = attempts.keys().next();
      if (first.done) break;
      attempts.delete(first.value);
    }
  }

  function dataUrlFor(decoded) {
    return "data:" + decoded.mime + ";base64," + decoded.bytes.toString("base64");
  }

  async function startQR() {
    const attempt = { key: "", token: "", jar: createCookieJar(now), expiresAt: 0, createdAt: currentNow() };
    const data = await passportGet(attempt, QR_PATHS.generate);
    const token = toStr(data.token);
    if (!token || token.length > 4096) {
      throw fail("HG_QR_MISSING_TOKEN", "扫码登录服务没有返回有效二维码，请刷新");
    }
    const decoded = decodeQRImage(toStr(data.qrcode));
    attempt.token = token;
    attempt.key = token;
    attempt.expiresAt = qrExpiryMs(data.expire_time, currentNow());
    pruneAttempts();
    attempts.set(token, attempt);
    return { token, image: dataUrlFor(decoded), expiresAt: attempt.expiresAt };
  }

  async function collectCredentials(attempt, redirectRaw) {
    let token = "";
    const redirect = typeof redirectRaw === "string" ? redirectRaw.trim() : "";
    if (redirect !== "") {
      let target = trustedRedirect(PASSPORT_BASE + "/", redirect);
      for (let hops = 0; ; hops++) {
        if (hops >= MAX_QR_REDIRECTS) throw fail("HG_QR_TOO_MANY_REDIRECTS", "登录确认跳转次数过多");
        const headers = { "User-Agent": PASSPORT_USER_AGENT, Referer: PASSPORT_BASE + "/" };
        const cookieHeader = attempt.jar.cookieHeaderFor(target);
        if (cookieHeader) headers.Cookie = cookieHeader;
        const timed = beginTimedRequest(
          fetchImpl, target.href, { method: "GET", headers, redirect: "manual" }, timeoutMs, PASSPORT_NETWORK_MESSAGE
        );
        try {
          const resp = await timed.response;
          attempt.jar.storeFromResponse(target, resp);
          const rawToken = headerValue(resp, "x-tt-token");
          const candidateToken = rawToken === null ? "" : rawToken.trim();
          if (candidateToken && validHeaderToken(candidateToken)) token = candidateToken;
          const status = Number(resp.status);
          if (status >= 300 && status < 400) {
            const loc = headerValue(resp, "location");
            await discardBody(resp);
            target = trustedRedirect(target, loc === null ? "" : loc);
            continue;
          }
          await discardBody(resp);
          if (status !== 200) {
            throw fail("HG_QR_CONFIRM_HTTP", "登录确认失败（HTTP " + status + "）", { status });
          }
          break;
        } finally {
          timed.finish();
        }
      }
    }
    const cookies = new Map();
    const origins = [PASSPORT_BASE + "/"].concat(
      PASSPORT_TRUSTED_HOSTS.map((host) => "https://" + host + "/")
    );
    for (const origin of origins) {
      for (const c of attempt.jar.cookiesFor(origin)) {
        if (!cookies.has(c.name) && validHeaderToken(c.value)) cookies.set(c.name, c.value);
      }
    }
    return buildCookieSession(cookies, token);
  }

  async function pollQR(tokenRaw) {
    const key = typeof tokenRaw === "string" ? tokenRaw : "";
    const attempt = key ? attempts.get(key) : null;
    if (!attempt) throw fail("HG_QR_GONE", "扫码登录已失效，请刷新二维码");
    let data;
    try {
      data = await passportGet(attempt, QR_PATHS.poll);
    } catch (err) {
      if (err && err.code === "HG_QR_EXPIRED") {
        if (attempts.get(key) === attempt) attempts.delete(key);
        return { status: "expired" };
      }
      throw err;
    }
    const status = toStr(data.status);
    if (status === "1" || status === "new") return { status: "waiting", expiresAt: attempt.expiresAt };
    if (status === "2" || status === "scanned") return { status: "scanned", expiresAt: attempt.expiresAt };
    if (status === "4" || status === "refresh") {
      const newToken = toStr(data.token);
      const newQr = toStr(data.qrcode);
      if (!newToken || newToken.length > 4096 || !newQr) throw fail("HG_QR_BAD_RESPONSE", "扫码登录服务返回异常，请刷新二维码");
      const decoded = decodeQRImage(newQr);
      const rawExpire = data.expire_time;
      if (rawExpire !== undefined && rawExpire !== null && rawExpire !== "" && toInt(rawExpire) > 0) {
        const nextExpiry = qrExpiryMs(rawExpire, currentNow());
        if (nextExpiry > attempt.expiresAt) attempt.expiresAt = nextExpiry;
      }
      attempt.token = newToken;
      return { status: "waiting", image: dataUrlFor(decoded), expiresAt: attempt.expiresAt };
    }
    if (status === "5" || status === "expired") {
      if (attempts.get(key) === attempt) attempts.delete(key);
      return { status: "expired" };
    }
    if (status === "6" || status === "cancelled" || status === "rejected") {
      if (attempts.get(key) === attempt) attempts.delete(key);
      return { status: "cancelled" };
    }
    if (status === "3" || status === "confirmed") {
      let session;
      let profile;
      try {
        session = await collectCredentials(attempt, toStr(data.redirect_url));
        profile = await fetchProfile(session);
      } catch (err) {
        if (attempts.get(key) === attempt) attempts.delete(key);
        throw err;
      }
      if (attempts.get(key) === attempt) attempts.delete(key);
      return { status: "connected", session, profile };
    }
    throw fail("HG_QR_BAD_STATUS", "扫码登录状态异常，请刷新二维码");
  }

  function cancelQR(tokenRaw) {
    const key = typeof tokenRaw === "string" ? tokenRaw : "";
    if (key) attempts.delete(key);
    return { ok: true };
  }

  return {
    startQR,
    pollQR,
    cancelQR,
    fetchProfile,
    readHistory,
    uploadHistory,
    readFavorites,
    setFavorite,
    confirmFavorite,
  };
}
