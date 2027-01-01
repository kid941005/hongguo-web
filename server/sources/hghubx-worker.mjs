// HGhubX v1 源子进程主线程：启动插件 worker_thread，提供 host.* 桥接与旧版 catalog 协议适配。
import fs from "node:fs";
import path from "node:path";
import { Worker, MessageChannel } from "node:worker_threads";
import { runHgCrypto, runHtmlQuery } from "./hghubx-ops.mjs";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REQUEST_BODY = 256 * 1024;
const MAX_STORAGE_KEYS = 2000;
const MAX_STORAGE_VALUE = 128 * 1024;
const TOKEN_PREFIX = "hg1.";
const FETCH_METHODS = new Set(["GET", "POST", "HEAD", "PUT", "DELETE"]);
// 上游宿主契约：这 6 个逐跳/传输头由宿主静默丢弃，不抛错；Cookie 走独立的 cookies 管线。
const DROPPED_TRANSPORT_HEADERS = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-authorization"]);
const MAX_COOKIE_COUNT = 32;
const MAX_COOKIE_NAME_BYTES = 128;
const MAX_COOKIE_VALUE_BYTES = 4096;
const MAX_COOKIE_HEADER_BYTES = 8192;
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

let thread = null;
let port = null;
let signal = null;
let manifest = null;
let allowedOrigins = [];
let cookieOrigins = [];
const cookieJar = new Map();
let storageFile = null;
const storage = new Map();
let availableMethods = new Set();
let booted = false;
let lastBeat = Date.now();
let beatTimer = null;
let fetchSeq = 0;
const fetchPending = new Map();
const pluginPending = new Map();

function fail(message, code) {
  const error = new Error(String(message == null ? "源执行失败" : message));
  if (code) error.code = code;
  return error;
}

function send(message) {
  try { if (process.connected) process.send(message); } catch {}
}

function safeCode(code) {
  return typeof code === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(code) ? code : "";
}

function errorToWire(error, fallbackCode) {
  const out = { message: String((error && error.message) || error || "源执行失败").slice(0, 600) };
  const code = safeCode(error && error.code) || fallbackCode;
  if (code) out.code = code;
  return out;
}

function normalizePattern(origin) {
  return String(origin == null ? "" : origin).trim().replace(/\/+$/, "").toLowerCase();
}

function originMatches(patterns, url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return false; }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const origin = parsed.origin.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  for (const pattern of patterns) {
    if (!pattern.includes("*")) { if (origin === pattern) return true; continue; }
    const match = /^https:\/\/\*\.([^\/:*]+)$/.exec(pattern);
    // 与上游 origin_entry_matches 一致：通配仅匹配严格子域（不含基域本身），且不接受显式端口。
    if (match && !parsed.port && hostname.length > match[1].length && hostname.endsWith("." + match[1])) return true;
  }
  return false;
}

function originAllowed(url) {
  return originMatches(allowedOrigins, url);
}

// Cookie 只对业务 origins 生效：publishOrigins（发布/上传）与 mediaOrigins 一律不发送、不采集。
function cookieAllowed(url) {
  return originMatches(cookieOrigins, url);
}

function loadStorage() {
  storage.clear();
  if (!storageFile) return;
  try {
    if (!fs.existsSync(storageFile)) return;
    const parsed = JSON.parse(fs.readFileSync(storageFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && key.length <= 256) storage.set(key, value);
      }
    }
  } catch {}
}

function persistStorage() {
  if (!storageFile) return;
  const obj = {};
  for (const [key, value] of storage) obj[key] = value;
  const body = JSON.stringify(obj);
  if (Buffer.byteLength(body, "utf8") > 4 * 1024 * 1024) throw fail("源 storage 超过上限", "STORAGE_LIMIT");
  try {
    fs.mkdirSync(path.dirname(storageFile), { recursive: true });
    const temp = storageFile + "." + process.pid + ".tmp";
    fs.writeFileSync(temp, body, "utf8");
    fs.renameSync(temp, storageFile);
  } catch (error) {
    throw fail("源 storage 写入失败: " + String((error && error.message) || error), "STORAGE_IO");
  }
}

function storageSet(key, value) {
  if (!key || key.length > 256) throw fail("storage key 无效（1-256 字符）", "STORAGE_INVALID");
  if (Buffer.byteLength(value, "utf8") > MAX_STORAGE_VALUE) throw fail("storage value 超过 128KB 上限", "STORAGE_LIMIT");
  if (!storage.has(key) && storage.size >= MAX_STORAGE_KEYS) throw fail("storage 条目超过上限", "STORAGE_LIMIT");
  const had = storage.has(key);
  const previous = storage.get(key);
  storage.set(key, value);
  try { persistStorage(); } catch (error) {
    if (had) storage.set(key, previous); else storage.delete(key);
    throw error;
  }
}

function storageDelete(key) {
  if (!storage.has(key)) return;
  const previous = storage.get(key);
  storage.delete(key);
  try { persistStorage(); } catch (error) { storage.set(key, previous); throw error; }
}

function normalizeRequestHeaders(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  const keys = Object.keys(input);
  if (keys.length > 64) throw fail("请求头数量过多", "INVALID_INPUT");
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (DROPPED_TRANSPORT_HEADERS.has(lower)) continue;
    if (lower === "cookie") continue; // 统一由 cookies 管线合并与限额，见 fetchForGuest
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) throw fail("请求头名称无效: " + key, "INVALID_HEADER");
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" && typeof value !== "number") throw fail("请求头值必须是字符串: " + key, "INVALID_HEADER");
    Object.defineProperty(out, key, { value: String(value), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function cookieNameValid(name) {
  return typeof name === "string" && name.length > 0 && Buffer.byteLength(name, "utf8") <= MAX_COOKIE_NAME_BYTES && COOKIE_NAME_RE.test(name);
}

function cookieValueValid(value) {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= MAX_COOKIE_VALUE_BYTES && !/[\r\n;]/.test(value);
}

// cookies 入参接受 Record<string,string|null> 或 "k=v; ..." 串；null/空值不发送，__proto__ 等名字按普通数据校验。
function parseRequestCookies(input) {
  const pairs = [];
  if (input === undefined || input === null) return pairs;
  if (typeof input === "string") {
    for (const part of input.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const name = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (!name || !value) continue;
      if (!cookieNameValid(name) || !cookieValueValid(value)) continue;
      pairs.push([name, value]);
    }
    return pairs;
  }
  if (typeof input === "object" && !Array.isArray(input)) {
    for (const [name, raw] of Object.entries(input)) {
      if (raw === undefined || raw === null) continue;
      const value = String(raw);
      if (!value) continue;
      if (!cookieNameValid(name) || !cookieValueValid(value)) continue;
      pairs.push([name, value]);
    }
  }
  return pairs;
}

function putCookie(map, name, value) {
  if (map.has(name)) map.delete(name);
  map.set(name, value);
}

// Jar 按 origin 隔离（host-only 语义）：A 源设置的 Cookie 绝不会被带给另一个业务 origin 或 publishOrigin。
function jarFor(origin) {
  let jar = cookieJar.get(origin);
  if (!jar) { jar = new Map(); cookieJar.set(origin, jar); }
  return jar;
}

// 合并 jar 与显式 Cookie：显式 cookies 参数 > headers.Cookie > jar。
function composeCookieHeader(jar, explicitPairs) {
  const map = new Map();
  for (const [name, value] of jar) if (value) putCookie(map, name, value);
  for (const [name, value] of explicitPairs) putCookie(map, name, value);
  while (map.size > MAX_COOKIE_COUNT) map.delete(map.keys().next().value);
  const parts = [];
  let bytes = 0;
  for (const [name, value] of map) {
    if (!value) continue;
    const part = name + "=" + value;
    const added = Buffer.byteLength(part, "utf8") + (parts.length ? 2 : 0);
    if (bytes + added > MAX_COOKIE_HEADER_BYTES) break;
    parts.push(part);
    bytes += added;
  }
  return parts.join("; ");
}

// runtime 会把多个 Set-Cookie 用 ", " 合并成单值；按“逗号后紧跟 name=”切分，避开 Expires 的日期逗号与引号内逗号。
function splitSetCookieHeader(value) {
  if (Array.isArray(value)) return value.flatMap((item) => splitSetCookieHeader(String(item)));
  if (typeof value !== "string" || !value.trim()) return [];
  const out = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "\n" || ch === "\r") { out.push(current); current = ""; continue; }
    if (quoted) {
      current += ch;
      if (ch === "\\" && i + 1 < value.length) { current += value[i + 1]; i += 1; }
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') { quoted = true; current += ch; continue; }
    if (ch === "," && /^[ \t]*[^;,\s=]+=/.test(value.slice(i + 1))) { out.push(current); current = ""; continue; }
    current += ch;
  }
  out.push(current);
  return out.map((item) => item.trim()).filter(Boolean);
}

function parseSetCookie(line, now) {
  const semi = line.indexOf(";");
  const pair = (semi < 0 ? line : line.slice(0, semi)).trim();
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!cookieNameValid(name) || !cookieValueValid(value)) return null;
  let maxAge = null;
  let expires = null;
  if (semi >= 0) {
    for (const attr of line.slice(semi + 1).split(";")) {
      const aeq = attr.indexOf("=");
      const aname = (aeq < 0 ? attr : attr.slice(0, aeq)).trim().toLowerCase();
      const avalue = aeq < 0 ? "" : attr.slice(aeq + 1).trim();
      if (aname === "max-age" && /^-?\d+$/.test(avalue)) maxAge = Number(avalue);
      else if (aname === "expires" && expires === null) { const t = Date.parse(avalue); if (Number.isFinite(t)) expires = t; }
    }
  }
  let cleared = value === "";
  if (maxAge !== null) cleared = maxAge <= 0;
  else if (expires !== null) cleared = expires <= now;
  return { name, value: cleared ? "" : value };
}

function collectResponseCookies(jar, rawHeaders, now) {
  const touched = new Map();
  const sources = [];
  for (const [key, value] of Object.entries(rawHeaders || {})) {
    const lower = String(key).toLowerCase();
    if (lower === "set-cookie" || lower === "set-cookie2") sources.push(value);
  }
  for (const value of sources) {
    for (const line of splitSetCookieHeader(value)) {
      const parsed = parseSetCookie(line, now);
      if (!parsed) continue;
      if (parsed.value) {
        if (jar.has(parsed.name)) jar.delete(parsed.name);
        jar.set(parsed.name, parsed.value);
        while (jar.size > MAX_COOKIE_COUNT) jar.delete(jar.keys().next().value);
      } else {
        jar.delete(parsed.name);
      }
      putCookie(touched, parsed.name, parsed.value);
    }
  }
  return touched;
}

function responseCookiesOut(touched, jar) {
  const cookies = Object.create(null);
  const parts = [];
  let bytes = 0;
  for (const [name, value] of touched) {
    Object.defineProperty(cookies, name, { value, enumerable: true, writable: true, configurable: true });
    if (!value) continue;
    // cookies 保留本次所有收到的 Set-Cookie（含被 Jar 淘汰的项，保持既有契约）；cookieHeader 则必须是
    // 本次仍然生效的值：已被后续 Set-Cookie 覆盖/清除，或因超过 32 个被 Jar 淘汰的最旧项不再声称生效。
    if (!jar || jar.get(name) !== value) continue;
    const part = name + "=" + value;
    const added = Buffer.byteLength(part, "utf8") + (parts.length ? 2 : 0);
    if (parts.length >= MAX_COOKIE_COUNT || bytes + added > MAX_COOKIE_HEADER_BYTES) continue;
    parts.push(part);
    bytes += added;
  }
  return { cookies, cookieHeader: parts.join("; ") };
}

function toBuffer(value) {
  if (value == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (Array.isArray(value)) return Buffer.from(value);
  return Buffer.alloc(0);
}

function parentFetch(payload, callId) {
  const id = ++fetchSeq;
  return new Promise((resolve, reject) => {
    fetchPending.set(id, { resolve, reject });
    send({ type: "fetch", id, callId: callId == null ? null : callId, payload });
  });
}

function dropBodyHeaders(headers) {
  for (const key of Object.keys(headers)) {
    if (/^(content-length|content-type|transfer-encoding)$/i.test(key)) delete headers[key];
    else if (/^(authorization|cookie|proxy-authorization|host)$/i.test(key)) { /* keep same-origin auth */ }
  }
}

function stripSensitiveHeaders(headers) {
  for (const key of Object.keys(headers)) {
    if (/^(authorization|cookie|proxy-authorization|host)$/i.test(key)) delete headers[key];
  }
}

async function fetchForGuest(payload, callId, op) {
  const req = payload && payload.req && typeof payload.req === "object" ? payload.req : {};
  const rawUrl = String(req.url == null ? "" : req.url).trim();
  if (!rawUrl) throw fail("host.fetch 缺少 url", "INVALID_INPUT");
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw fail("host.fetch 地址无效", "INVALID_URL"); }
  if (parsed.protocol !== "https:") throw fail("host.fetch 只允许 https 地址", "INSECURE_URL");
  if (!originAllowed(parsed.toString())) throw fail("目标地址不在 manifest.network 来源白名单内: " + parsed.host, "ORIGIN_NOT_ALLOWED");
  const method = op === "browser" ? "GET" : String(req.method || "GET").toUpperCase();
  if (!FETCH_METHODS.has(method)) throw fail("host.fetch 不支持方法: " + method, "METHOD_NOT_ALLOWED");
  let headers = normalizeRequestHeaders(req.headers);
  // 显式 Cookie：先 headers.Cookie，再 cookies 参数（同名以后者为准），与 jar 合并后统一限额。
  const explicitPairs = [];
  if (req.headers && typeof req.headers === "object" && !Array.isArray(req.headers)) {
    for (const key of Object.keys(req.headers)) if (key.toLowerCase() === "cookie") explicitPairs.push(...parseRequestCookies(req.headers[key]));
  }
  explicitPairs.push(...parseRequestCookies(req.cookies));
  const cookieEnabled = cookieAllowed(parsed.toString());
  const initialOrigin = parsed.origin.toLowerCase();
  const jar = cookieEnabled ? jarFor(initialOrigin) : null;
  const initialCookieHeader = jar ? composeCookieHeader(jar, explicitPairs) : "";
  if (initialCookieHeader) Object.defineProperty(headers, "Cookie", { value: initialCookieHeader, enumerable: true, writable: true, configurable: true });
  let body;
  if (method !== "GET" && method !== "HEAD") {
    if (req.bodyB64 !== undefined && req.bodyB64 !== null && req.bodyB64 !== "") {
      body = Buffer.from(String(req.bodyB64), "base64");
    } else if (req.body !== undefined && req.body !== null) {
      body = String(req.body);
    }
    if (body !== undefined) {
      const size = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body, "utf8");
      if (size > MAX_REQUEST_BODY) throw fail("请求体超过 256KB 上限", "BODY_TOO_LARGE");
    }
  }
  const rawTimeout = Number(req.timeoutMs);
  const timeout = Math.max(2000, Math.min(20000, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 10000));
  const redirect = req.redirect === "manual" ? "manual" : "follow";
  const responseType = req.responseType === "base64" ? "base64" : "text";
  const deadline = Date.now() + timeout;
  let currentUrl = parsed.toString();
  let currentMethod = method;
  let currentHeaders = Object.assign({}, headers);
  let currentBody = body;
  let result = null;
  const responseCookies = new Map();
  // 一旦重定向离开初始 origin，本次请求剩余的所有跳（含同 origin 与返回初始 origin）都不再收发 Cookie。
  let leftInitialOrigin = false;
  for (let hop = 0; hop <= 5; hop += 1) {
    if (!originAllowed(currentUrl)) throw fail("重定向目标不在 manifest.network 来源白名单内", "ORIGIN_NOT_ALLOWED");
    const remaining = Math.max(500, deadline - Date.now());
    result = await parentFetch({ url: currentUrl, method: currentMethod, headers: currentHeaders, body: currentBody, redirect: "manual", timeoutMs: Math.min(timeout, remaining) }, callId);
    const status = Number(result && result.status) || 0;
    const respHeaders = (result && result.headers && typeof result.headers === "object") ? result.headers : {};
    // 仅初始业务 origin 的同源响应可写入 Cookie；跨 origin、publishOrigins、mediaOrigins 不采集。
    let hopOrigin = "";
    try { hopOrigin = new URL(currentUrl).origin.toLowerCase(); } catch {}
    if (jar && !leftInitialOrigin && hopOrigin === initialOrigin) {
      for (const [name, value] of collectResponseCookies(jar, respHeaders, Date.now())) putCookie(responseCookies, name, value);
    }
    const location = respHeaders.location || respHeaders.Location || "";
    const isRedirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    if (redirect !== "follow" || !isRedirect || !location) break;
    if (hop === 5) throw fail("上游重定向次数过多", "TOO_MANY_REDIRECTS");
    let nextUrl;
    try { nextUrl = new URL(String(location), currentUrl).toString(); } catch { throw fail("上游重定向地址无效", "BAD_REDIRECT"); }
    if (!originAllowed(nextUrl)) throw fail("重定向目标不在 manifest.network 来源白名单内: " + (() => { try { return new URL(nextUrl).host; } catch { return nextUrl; } })(), "ORIGIN_NOT_ALLOWED");
    let nextMethod = currentMethod;
    let nextBody = currentBody;
    const nextHeaders = Object.assign({}, currentHeaders);
    if (status === 303 || ((status === 301 || status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")) {
      nextMethod = "GET"; nextBody = undefined; dropBodyHeaders(nextHeaders);
    }
    let sameOrigin = false;
    let nextOrigin = "";
    try { const nextU = new URL(nextUrl); sameOrigin = nextU.origin === new URL(currentUrl).origin; nextOrigin = nextU.origin.toLowerCase(); } catch {}
    if (nextOrigin !== initialOrigin) leftInitialOrigin = true;
    if (!sameOrigin) stripSensitiveHeaders(nextHeaders);
    else if (jar && !leftInitialOrigin) {
      // 同源重定向：用已合并新 Set-Cookie 的 jar 重算下一跳 Cookie（显式 Cookie 继续携带）。
      for (const key of Object.keys(nextHeaders)) if (key.toLowerCase() === "cookie") delete nextHeaders[key];
      const nextCookie = composeCookieHeader(jar, explicitPairs);
      if (nextCookie) Object.defineProperty(nextHeaders, "Cookie", { value: nextCookie, enumerable: true, writable: true, configurable: true });
    }
    currentUrl = nextUrl; currentMethod = nextMethod; currentBody = nextBody; currentHeaders = nextHeaders;
  }
  const status = Number(result && result.status) || 0;
  const rawHeaders = (result && result.headers && typeof result.headers === "object") ? result.headers : {};
  const outHeaders = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = String(key).toLowerCase();
    if (lower === "set-cookie" || lower === "set-cookie2") continue;
    outHeaders[lower] = String(value);
  }
  const buf = toBuffer(result && result.bytes);
  if (buf.length > MAX_RESPONSE_BYTES) throw fail("上游响应超过 2MB 上限", "RESPONSE_TOO_LARGE");
  const text = responseType === "base64" ? "" : (result && typeof result.text === "string" ? result.text : buf.toString("utf8"));
  const outCookie = responseCookiesOut(responseCookies, jar);
  const out = { ok: status >= 200 && status < 300, status, url: currentUrl, headers: outHeaders, cookies: outCookie.cookies, cookieHeader: outCookie.cookieHeader, text };
  if (responseType === "base64") out.bodyBase64 = buf.toString("base64");
  return out;
}

async function handleOp(msg) {
  const { id, op, payload, sync, callId } = msg;
  try {
    let result = null;
    // 插件线程的 op.payload 是宿主 shim JSON.stringify 后的字符串，这里统一解析成对象。
    const data = typeof payload === "string" ? JSON.parse(payload) : (payload && typeof payload === "object" ? payload : {});
    if (op === "crypto") result = runHgCrypto(String(data.method || ""), Array.isArray(data.args) ? data.args : []);
    else if (op === "htmlQuery") result = runHtmlQuery(String(data.html == null ? "" : data.html), String(data.selector == null ? "" : data.selector));
    else if (op === "storage.get") { const key = String(data.key == null ? "" : data.key); result = storage.has(key) ? storage.get(key) : null; }
    else if (op === "storage.set") { storageSet(String(data.key == null ? "" : data.key), String(data.value == null ? "" : data.value)); result = null; }
    else if (op === "storage.delete") { storageDelete(String(data.key == null ? "" : data.key)); result = null; }
    else if (op === "fetch" || op === "browser") result = await fetchForGuest(data, callId, op);
    else throw fail("不支持的宿主调用: " + op, "HOST_UNSUPPORTED");
    // 插件线程的 guest shim 会对 reply.result 再做一次 JSON.parse，因此成功结果统一序列化为 JSON 文本。
    port.postMessage({ kind: "reply", id, sync: !!sync, ok: true, result: JSON.stringify(result === undefined ? null : result) });
  } catch (error) {
    port.postMessage({ kind: "reply", id, sync: !!sync, ok: false, error: errorToWire(error) });
  } finally {
    try { Atomics.store(signal, 0, id); Atomics.notify(signal, 0, 1); } catch {}
  }
}

function callPlugin(callId, method, input) {
  if (!availableMethods.has(method)) return Promise.reject(fail("源不支持方法: " + method, "METHOD_NOT_SUPPORTED"));
  return new Promise((resolve, reject) => {
    pluginPending.set(callId, { resolve, reject });
    port.postMessage({ kind: "call", id: callId, method, argsJson: JSON.stringify([input === undefined ? {} : input]) });
  });
}

// ---------- 旧版 catalog 协议适配（home/category/search/detail/play） ----------
function pick(...values) {
  for (const value of values) if (value !== undefined && value !== null && value !== "") return value;
  return undefined;
}

function normTags(value) {
  const out = [];
  const add = (item) => {
    const text = typeof item === "string" || typeof item === "number" ? String(item).trim() : (item && typeof item === "object" ? String(pick(item.name, item.tag, item.title, item.label, "") || "").trim() : "");
    if (text && !out.includes(text)) out.push(text);
  };
  if (Array.isArray(value)) value.forEach(add);
  else if (typeof value === "string") value.split(/[,，\/|]+/).forEach(add);
  return out.slice(0, 12);
}

function rowsOf(result) {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== "object") return [];
  for (const key of ["items", "list", "videos", "results", "rows", "records"]) {
    if (Array.isArray(result[key])) return result[key];
  }
  if (result.data && typeof result.data === "object") {
    if (Array.isArray(result.data)) return result.data;
    for (const key of ["items", "list", "videos", "results", "rows"]) if (Array.isArray(result.data[key])) return result.data[key];
  }
  return [];
}

function paginationOf(raw, requestedPage, size, itemCount) {
  const root = raw && typeof raw === "object" ? raw : {};
  const p = root.pagination && typeof root.pagination === "object" ? root.pagination : (root.pageInfo && typeof root.pageInfo === "object" ? root.pageInfo : {});
  const page = Number(p.page ?? root.page ?? root.currentPage) || requestedPage;
  let pageCount = Number(p.pages ?? p.pagecount ?? p.pageCount ?? p.totalPages ?? root.pages ?? root.pagecount ?? root.pageCount) || 0;
  const total = Number(p.total ?? p.total_count ?? root.total ?? root.totalCount) || 0;
  if (!pageCount && total > 0) pageCount = Math.max(1, Math.ceil(total / size));
  let hasMore;
  if (typeof p.hasMore === "boolean") hasMore = p.hasMore;
  else if (typeof root.hasMore === "boolean") hasMore = root.hasMore;
  else if (pageCount > 0) hasMore = page < pageCount;
  else hasMore = itemCount >= size;
  if (itemCount === 0) hasMore = false;
  return { page, pageCount, hasMore };
}

function cardToVod(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") raw = { id: raw, title: raw };
  const id = pick(raw.id, raw.video_id, raw.vid, raw.videoId, raw.vod_id, raw.path, raw.key);
  if (id === undefined) return null;
  const tags = normTags(pick(raw.tags, raw.tag, raw.vod_tag));
  const rawRemarks = pick(raw.update_label, raw.vod_remarks, raw.remarks, raw.note, raw.status_text, raw.subtitle, raw.episode_label);
  let remarks = rawRemarks === undefined ? "" : String(rawRemarks);
  if (!remarks) {
    const n = Number(pick(raw.episode_count, raw.total_episodes, raw.episodes_count, 0)) || 0;
    if (n > 0) remarks = raw.is_finished ? "全" + n + "集" : "更新至" + n + "集";
  }
  const year = pick(raw.year, raw.vod_year);
  const area = pick(raw.area, raw.vod_area);
  const score = Number(pick(raw.score, raw.rating, NaN));
  const heat = pick(raw.heat, raw.hot, raw.popularity, raw.play_count, raw.views);
  const vod = {
    vod_id: String(id),
    vod_name: String(pick(raw.title, raw.name, raw.video_title, raw.vod_name, id) || id),
    vod_pic: String(pick(raw.cover, raw.pic, raw.cover_url, raw.pic_url, raw.thumbnail, raw.thumb, raw.img, raw.vod_pic, "") || ""),
    vod_remarks: remarks,
    vod_tag: tags.join(","),
    vod_content: String(pick(raw.description, raw.content, raw.desc, raw.intro, raw.vod_content, "") || "").slice(0, 2000),
  };
  if (year !== undefined) vod.vod_year = String(year);
  if (area !== undefined) vod.vod_area = String(area);
  if (Number.isFinite(score) && score > 0) vod.score = score;
  if (heat !== undefined) vod.heat = heat;
  return vod;
}

function normClass(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") { const text = String(raw); return text ? { type_id: text, type_name: text } : null; }
  const id = pick(raw.id, raw.type_id, raw.cate_id, raw.cate, raw.key, raw.value, raw.slug);
  if (id === undefined) return null;
  return { type_id: String(id), type_name: String(pick(raw.name, raw.label, raw.title, raw.type_name, id) || id) };
}

function classRowsOf(result) {
  if (Array.isArray(result)) return result;
  if (result && typeof result === "object") {
    for (const key of ["items", "channels", "classes", "categories", "list", "class"]) if (Array.isArray(result[key])) return result[key];
    if (result.data && typeof result.data === "object") {
      if (Array.isArray(result.data)) return result.data;
      for (const key of ["items", "channels", "classes", "categories", "list", "class"]) if (Array.isArray(result.data[key])) return result.data[key];
    }
  }
  return [];
}

async function resolveClasses(callId) {
  const manifestChannels = manifest && manifest.catalog && Array.isArray(manifest.catalog.channels) ? manifest.catalog.channels : [];
  let classes = manifestChannels.map(normClass).filter(Boolean);
  if (classes.length) return classes;
  for (const name of ["categories", "channels", "classes"]) {
    if (!availableMethods.has(name)) continue;
    try {
      const result = await callPlugin(callId, name, {});
      classes = classRowsOf(result).map(normClass).filter(Boolean);
      if (classes.length) return classes;
    } catch {}
  }
  return [];
}

function mapItems(raw) {
  const list = [];
  for (const item of rowsOf(raw)) { const vod = cardToVod(item); if (vod) list.push(vod); }
  return list;
}

async function virtualHome(callId) {
  const classes = await resolveClasses(callId).catch(() => []);
  let raw;
  if (availableMethods.has("home")) raw = await callPlugin(callId, "home", { page: 1, size: 24 });
  else if (availableMethods.has("category") && classes.length) raw = await callPlugin(callId, "category", { cate: classes[0].type_id, page: 1, size: 24 });
  else raw = { items: [] };
  const list = mapItems(raw);
  const pg = paginationOf(raw, 1, 24, list.length);
  return { class: classes, list, page: pg.page, pagecount: pg.pageCount, hasMore: pg.hasMore };
}

async function virtualCategory(callId, tid, pageNo, extend) {
  const page = Math.max(1, Math.floor(Number(pageNo) || 1));
  const input = { cate: String(tid == null ? "" : tid), page, size: 24 };
  if (extend && typeof extend === "object" && !Array.isArray(extend)) {
    for (const key of ["sort", "order", "year", "area", "lang", "by", "filter"]) if (extend[key] !== undefined && extend[key] !== null) input[key] = extend[key];
  }
  const raw = await callPlugin(callId, "category", input);
  const list = mapItems(raw);
  const pg = paginationOf(raw, page, 24, list.length);
  return { list, page: pg.page, pagecount: pg.pageCount, hasMore: pg.hasMore };
}

async function virtualSearch(callId, keyword, pageNo) {
  const page = Math.max(1, Math.floor(Number(pageNo) || 1));
  const kw = String(keyword == null ? "" : keyword);
  const raw = await callPlugin(callId, "search", { q: kw, page, size: 24 });
  const list = mapItems(raw);
  const pg = paginationOf(raw, page, 24, list.length);
  return { keyword: kw, list, page: pg.page, pagecount: pg.pageCount, hasMore: pg.hasMore };
}

function encodeToken(payload) {
  return TOKEN_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeToken(token) {
  if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX)) return null;
  try {
    const value = JSON.parse(Buffer.from(token.slice(TOKEN_PREFIX.length), "base64url").toString("utf8"));
    return Array.isArray(value) && value.length >= 2 ? value : null;
  } catch { return null; }
}

function cleanEpisodeTitle(value, epNum) {
  let text = String(value == null ? "" : value).replace(/[#$\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) text = "第 " + epNum + " 集";
  return text.slice(0, 80);
}

function toPublicError(error) {
  const message = String((error && error.message) || "源执行失败").slice(0, 300);
  const code = error && error.code;
  if (code === "SOURCE_LOAD" || code === "TIMEOUT" || code === "NOT_FOUND") return error;
  if (/不存在|无效|没有找到|未找到|无此|not\s*found|\b404\b/i.test(message)) return fail(message, "NOT_FOUND");
  return fail(message, "EMPTY");
}

async function virtualDetail(callId, catalogId) {
  const detailId = String(catalogId == null ? "" : catalogId);
  if (!detailId) throw fail("缺少剧集 id", "BAD_INPUT");
  let d;
  try { d = await callPlugin(callId, "detail", { id: detailId }); } catch (error) { throw toPublicError(error); }
  if (!d || typeof d !== "object" || Array.isArray(d)) throw fail("详情为空", "EMPTY");
  const videoId = pick(d.id, d.video_id, d.vid, detailId);
  let lineDefs = [];
  if (Array.isArray(d.lines) && d.lines.length) {
    lineDefs = d.lines.map((line, index) => ({
      name: String(pick(line && line.name, line && line.label, "线路" + (index + 1)) || "线路" + (index + 1)),
      episodes: Array.isArray(line && line.episodes) ? line.episodes : [],
    }));
  }
  if (!lineDefs.length || lineDefs.every((line) => line.episodes.length === 0)) {
    const episodes = Array.isArray(d.episodes) ? d.episodes : (Array.isArray(d.list) ? d.list : []);
    lineDefs = [{ name: "HGhubX", episodes }];
  }
  const froms = [];
  const urlParts = [];
  let totalEpisodes = 0;
  lineDefs.forEach((line, lineIndex) => {
    const parts = [];
    (line.episodes || []).forEach((ep, epIndex) => {
      if (ep === undefined || ep === null) return;
      const obj = typeof ep === "object" ? ep : { title: String(ep), url: String(ep) };
      const epNumRaw = pick(obj.ep_num, obj.ep, obj.episode, obj.number, obj.episode_num, obj.index);
      let epKey = Number(epNumRaw);
      if (!Number.isFinite(epKey) || epKey <= 0) epKey = epIndex + 1;
      const title = cleanEpisodeTitle(pick(obj.title, obj.name, obj.ep_name, obj.play_name, obj.label), epKey);
      parts.push(title + "$" + encodeToken([videoId, epKey, lineIndex]));
    });
    if (parts.length) {
      froms.push("HGhubX" + (froms.length ? " " + (froms.length + 1) : ""));
      urlParts.push(parts.join("#"));
      totalEpisodes += parts.length;
    }
  });
  const tags = normTags(d.tags);
  const vod = {
    vod_id: String(videoId),
    vod_name: String(pick(d.title, d.name, d.vod_name, videoId) || videoId),
    vod_pic: String(pick(d.cover, d.pic, d.cover_url, d.img, d.vod_pic, "") || ""),
    vod_play_from: froms.join("$$$"),
    vod_play_url: urlParts.join("$$$"),
    vod_tag: tags.join(","),
    vod_content: String(pick(d.description, d.content, d.desc, d.intro, d.vod_content, "") || "").slice(0, 4000),
  };
  if (totalEpisodes > 0) vod.vod_remarks = d.is_finished === false ? "更新至" + totalEpisodes + "集" : (d.is_finished === true ? "全" + totalEpisodes + "集" : "");
  const year = pick(d.year, d.vod_year); if (year !== undefined) vod.vod_year = String(year);
  const area = pick(d.area, d.vod_area); if (area !== undefined) vod.vod_area = String(area);
  const score = Number(pick(d.score, NaN)); if (Number.isFinite(score) && score > 0) vod.score = score;
  const heat = pick(d.heat, d.hot, d.like_count); if (heat !== undefined) vod.heat = heat;
  const author = d.author && typeof d.author === "object" ? pick(d.author.name, d.author.nickname) : pick(d.author, d.actor);
  if (author !== undefined) vod.vod_actor = String(author).slice(0, 120);
  if (d.director !== undefined) vod.vod_director = String(d.director).slice(0, 120);
  // catalog.detail 只接受数组或 { list: [...] }，裸 vod 对象会被判为「详情为空」。
  return { list: [vod] };
}

async function virtualPlay(callId, flag, token) {
  const decoded = decodeToken(String(token == null ? "" : token));
  if (!decoded) throw fail("播放标识无效，请刷新详情后重试", "BAD_INPUT");
  const [videoId, epKey, lineIndex] = decoded;
  const input = { id: videoId, ep: epKey };
  if (Number(lineIndex) > 0) input.line = Number(lineIndex) + 1;
  let out;
  try { out = await callPlugin(callId, "playback", input); } catch (error) { throw toPublicError(error); }
  if (typeof out === "string") return { url: out.trim(), headers: {} };
  if (!out || typeof out !== "object") return { url: "", headers: {}, error: "源未返回播放地址" };
  const streams = out.streams && typeof out.streams === "object" ? out.streams : {};
  let url = pick(out.video_url, out.url, out.play_url, out.playUrl, out.videoUrl, streams.main, streams.hevc);
  url = url == null ? "" : String(url).trim();
  const rawHeaders = out.headers && typeof out.headers === "object" && !Array.isArray(out.headers) ? out.headers : (out.header && typeof out.header === "object" && !Array.isArray(out.header) ? out.header : {});
  const headers = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof value === "string" || typeof value === "number") headers[key] = String(value);
  }
  if (!url) return { url: "", headers, error: String(pick(out.error, out.err, out.msg, "源未返回播放地址")) };
  return { url, headers };
}

async function handleInvoke(msg) {
  const id = msg.id;
  const method = String(msg.method || "");
  const args = Array.isArray(msg.args) ? msg.args : [];
  try {
    let out;
    if (method === "home") out = await virtualHome(id);
    else if (method === "category") out = await virtualCategory(id, args[0], args[1], args[3]);
    else if (method === "search") out = await virtualSearch(id, args[0], args[2]);
    else if (method === "detail") out = await virtualDetail(id, args[0]);
    else if (method === "play") out = await virtualPlay(id, args[0], args[1]);
    else throw fail("源不支持方法: " + method, "METHOD_NOT_SUPPORTED");
    send({ type: "result", id, json: JSON.stringify(out === undefined ? null : out) });
  } catch (error) {
    send({ type: "result", id, error: errorToWire(error, "UPSTREAM_ERROR") });
  }
}

function handleThreadMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "beat") { lastBeat = Date.now(); return; }
  if (msg.kind === "ready") {
    availableMethods = new Set(Array.isArray(msg.methods) ? msg.methods : []);
    booted = true;
    send({ type: "ready" });
    return;
  }
  if (msg.kind === "load-error") {
    booted = true;
    send({ type: "load-error", error: { message: String((msg.error && msg.error.message) || "源加载失败") } });
    return;
  }
  if (msg.kind === "call-result") {
    const pending = pluginPending.get(msg.id);
    if (!pending) return;
    pluginPending.delete(msg.id);
    if (msg.ok) {
      let value = null;
      try { value = msg.json ? JSON.parse(msg.json) : null; } catch (error) { pending.reject(fail("源返回的数据无法解析", "BAD_RESULT")); return; }
      pending.resolve(value);
    } else {
      const error = new Error(String((msg.error && msg.error.message) || "源执行失败"));
      if (msg.error && msg.error.code) error.code = msg.error.code;
      pending.reject(error);
    }
    return;
  }
  if (msg.kind === "op") { handleOp(msg).catch(() => {}); return; }
}

function boot(message) {
  manifest = message.manifest && typeof message.manifest === "object" ? message.manifest : null;
  storageFile = typeof message.storageFile === "string" && message.storageFile ? message.storageFile : null;
  loadStorage();
  const network = manifest && manifest.network && typeof manifest.network === "object" ? manifest.network : {};
  const origins = Array.isArray(network.origins) ? network.origins : [];
  const publishOrigins = Array.isArray(network.publishOrigins) ? network.publishOrigins : [];
  const mediaOrigins = Array.isArray(network.mediaOrigins) ? network.mediaOrigins : [];
  allowedOrigins = [];
  // host.fetch 白名单与上游一致：业务 origins + publishOrigins（mediaOrigins 仅用于直链/导航，不开放给脚本请求）。
  for (const item of origins.concat(publishOrigins)) {
    const pattern = normalizePattern(item);
    if (pattern && !allowedOrigins.includes(pattern)) allowedOrigins.push(pattern);
  }
  // Cookie Jar 只绑定业务 origins，publishOrigins 不参与收发；每次启动/重载源时清空（内存级，不落盘）。
  cookieOrigins = [];
  for (const item of origins) {
    const pattern = normalizePattern(item);
    if (pattern && !cookieOrigins.includes(pattern)) cookieOrigins.push(pattern);
  }
  cookieJar.clear();
  const baseOrigin = origins.map(normalizePattern).find((value) => value && !value.includes("*")) || "";
  const manifestId = manifest && manifest.id ? String(manifest.id) : "hghubx-source";
  const hostConfig = {
    sourceId: manifestId,
    name: manifest && manifest.name ? String(manifest.name) : manifestId,
    version: manifest && manifest.version ? String(manifest.version) : "",
    baseUrl: baseOrigin,
    origins: origins.map(normalizePattern).filter(Boolean),
    mediaOrigins: mediaOrigins.map(normalizePattern).filter(Boolean),
    publishOrigins: publishOrigins.map(normalizePattern).filter(Boolean),
    networkMode: "http",
    authToken: null,
  };
  const signalBuffer = new SharedArrayBuffer(4);
  signal = new Int32Array(signalBuffer);
  const channel = new MessageChannel();
  port = channel.port1;
  port.on("message", handleThreadMessage);
  lastBeat = Date.now();
  thread = new Worker(new URL("./hghubx-thread.mjs", import.meta.url), {
    workerData: { code: String(message.code || ""), filename: String(message.file || "hg-source.js"), hostConfig, workerPort: channel.port2, signalBuffer },
    transferList: [channel.port2],
    env: {},
    stdout: true,
    stderr: true,
  });
  thread.on("error", (error) => {
    const wasBooted = booted;
    booted = true;
    send({ type: wasBooted ? "crash" : "load-error", error: { message: String((error && error.message) || error).slice(0, 300) } });
  });
  thread.on("exit", (code) => {
    if (!booted) { booted = true; send({ type: "load-error", error: { message: "插件线程异常退出: " + code } }); }
    else send({ type: "crash", error: { message: "插件线程异常退出: " + code } });
  });
  beatTimer = setInterval(() => {
    const alive = Date.now() - lastBeat < 1200;
    if (!booted || alive || fetchPending.size > 0) send({ type: "heartbeat" });
  }, 250);
  if (beatTimer.unref) beatTimer.unref();
}

process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "boot") { try { boot(message); } catch (error) { send({ type: "load-error", error: { message: String((error && error.message) || error) } }); } return; }
  if (message.type === "invoke") { if (booted) handleInvoke(message); else send({ type: "result", id: message.id, error: { message: "源尚未就绪", code: "SOURCE_LOAD" } }); return; }
  if (message.type === "fetch-result") {
    const pending = fetchPending.get(message.id);
    if (!pending) return;
    fetchPending.delete(message.id);
    if (message.ok) pending.resolve(message.result);
    else { const error = new Error(String((message.error && message.error.message) || "网络请求失败")); if (message.error && message.error.code) error.code = message.error.code; pending.reject(error); }
    return;
  }
});

process.on("uncaughtException", (error) => {
  send({ type: booted ? "crash" : "load-error", error: { message: String((error && error.message) || error).slice(0, 300) } });
});
process.on("unhandledRejection", (error) => {
  send({ type: booted ? "crash" : "load-error", error: { message: String((error && error.message) || error).slice(0, 300) } });
});
