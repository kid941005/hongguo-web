import net from "node:net";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { fail } from "./errors.mjs";

// 网络地址策略：默认拒绝内网/本机地址，避免把本服务当作 SSRF 跳板。
// ALLOW_PRIVATE_MEDIA=1 只作为总开关，还必须配合 MEDIA_PRIVATE_ALLOWLIST（逗号分隔的精确 host
// 或以 . / *. 开头的域名后缀）才放行 /api/media、/api/hls 访问对应内网主机；默认一律拒绝。
// ALLOW_PRIVATE_FETCH=1 放行 JS 源 fetch 与「按 URL 导入源」，默认关闭。
const ALLOW_MEDIA = process.env.ALLOW_PRIVATE_MEDIA === "1";
export const PRIVATE_FETCH_ALLOWED = process.env.ALLOW_PRIVATE_FETCH === "1";

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function isPrivateIPv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const [a, b, c, d] = parts.map((part) => Number(part));
  if (![a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8、10/8、127/8
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmark
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24、192.0.2/24
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113/24
  if (a >= 224) return true; // 224/4 multicast、240/4 reserved、255.255.255.255
  return false;
}

// 把合法 IPv6 字面量解析成 8 个 16-bit 组；支持 :: 压缩、末尾内嵌 IPv4（点分十进制）与 zone id。
// 解析失败返回 null（调用方按不可信地址拒绝）。
function parseIPv6Groups(value) {
  let s = String(value || "").trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zoneAt = s.indexOf("%");
  if (zoneAt >= 0) s = s.slice(0, zoneAt);
  if (s.includes(".")) {
    const cut = s.lastIndexOf(":");
    if (cut < 0) return null;
    const parts = s.slice(cut + 1).split(".");
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
    const nums = parts.map((part) => Number(part));
    if (nums.some((n) => n > 255)) return null;
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    s = s.slice(0, cut + 1) + hi + ":" + lo;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groupRe = /^[0-9a-f]{1,4}$/;
  if (![...head, ...tail].every((group) => groupRe.test(group))) return null;
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null; // "::" 至少压缩一组
    return [
      ...head.map((group) => parseInt(group, 16)),
      ...Array(missing).fill(0),
      ...tail.map((group) => parseInt(group, 16)),
    ];
  }
  if (head.length !== 8) return null;
  return head.map((group) => parseInt(group, 16));
}

// IPv6 地址采用默认拒绝策略：只允许 2000::/3 内的普通全球单播，其余全部视为不可访问。
// 因此 ::、::1、IPv4-compatible ::/96、IPv4-mapped ::ffff:0:0/96、IPv4-translated
// ::ffff:0:0:0/96、NAT64 well-known 64:ff9b::/96、NAT64 local-use 64:ff9b:1::/48、
// discard-only 100::/64、SRv6 5f00::/16、ULA fc00::/7、link-local fe80::/10、
// 已废弃 site-local fec0::/10、multicast ff00::/8 等前缀一律返回 true（拒绝）。
function isPrivateIPv6(host) {
  const groups = parseIPv6Groups(host);
  if (!groups) return true; // 无法解析的 IPv6 字面量按不可信地址处理
  const [g0, g1] = groups;
  if ((g0 & 0xe000) !== 0x2000) return true;
  // 2000::/3 内的特殊用途块：
  // 2001::/23 IETF Protocol Assignments（含 Teredo 2001::/32、benchmarking 2001:2::/48、ORCHID 2001:10::/28 等）
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0) return true;
  // 2001:db8::/32 documentation
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 2002::/16 6to4（可内嵌 IPv4 映射到内网，直接整体拒绝）
  if (g0 === 0x2002) return true;
  // 3fff::/20 documentation
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return true;
  return false;
}

export function isPrivateHost(hostname) {
  let host = String(hostname || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  // IPv6 字面量可带 zone id（如 fe80::1%eth0；URL 中编码为 %25eth0）：分类前去掉，仅按地址前缀判断。
  const zoneAt = host.indexOf("%");
  if (zoneAt >= 0 && host.includes(":")) host = host.slice(0, zoneAt);
  host = host.replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;

  const version = net.isIP(host);
  if (version === 4) return isPrivateIPv4(host);
  if (version === 6) return isPrivateIPv6(host);
  return false;
}

function parseHttpUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw fail("BAD_URL", "地址无效");
  }
  if (!/^https?:$/.test(parsed.protocol)) throw fail("BAD_URL", "仅支持 http(s) 地址");
  return parsed;
}

function bareHost(hostname) {
  return String(hostname || "").replace(/^\[|\]$/g, "");
}

function normalizeAllowlistHost(entry) {
  return bareHost(String(entry || "").trim().toLowerCase()).replace(/\.$/, "");
}

// 媒体内网白名单：必须同时满足 ALLOW_PRIVATE_MEDIA=1 与主机命中 MEDIA_PRIVATE_ALLOWLIST。
// 裸主机名精确匹配；以 "." 或 "*." 开头表示域名后缀（按 DNS 标签边界，匹配后缀自身及子域）。
// 仅匹配 URL.hostname，不看 userinfo/端口/路径，防止 user@host 形式绕过。
export function isPrivateMediaHostAllowed(hostname, {
  allowPrivateMedia = ALLOW_MEDIA,
  allowlist = process.env.MEDIA_PRIVATE_ALLOWLIST || "",
} = {}) {
  if (allowPrivateMedia !== true && allowPrivateMedia !== "1") return false;
  const host = normalizeAllowlistHost(hostname);
  if (!host) return false;
  for (const rawEntry of String(allowlist || "").split(",")) {
    let entry = String(rawEntry || "").trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith("*.")) entry = entry.slice(1);
    if (entry.startsWith(".")) {
      const suffix = normalizeAllowlistHost(entry.slice(1));
      if (!suffix) continue;
      if (host === suffix || host.endsWith("." + suffix)) return true;
    } else {
      const exact = normalizeAllowlistHost(entry);
      if (exact && host === exact) return true;
    }
  }
  return false;
}

// 供 safeFetch 的 allowPrivate 策略使用（每跳重定向都会用新 URL 重新调用）。
export function mediaAllowPrivate(target) {
  let parsed;
  try {
    parsed = target instanceof URL ? target : new URL(String(target));
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return isPrivateMediaHostAllowed(parsed.hostname);
}

async function resolvePublicHost(hostname, message) {
  const host = bareHost(hostname);
  if (isPrivateHost(host)) throw fail("BAD_URL", message);
  if (net.isIP(host)) return [host];
  let records;
  try {
    // 获取全部 A/AAAA，任一解析到内网都拒绝，防止 DNS 记录混入内网地址。
    records = await dnsPromises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw fail("BAD_URL", message);
  }
  if (!records.length) throw fail("BAD_URL", message);
  for (const record of records) {
    if (isPrivateHost(record.address)) throw fail("BAD_URL", message);
  }
  return records.map((record) => record.address);
}

// 兼容旧调用：显式校验 URL 及其 DNS 解析结果。真正的请求请优先用 safeFetch，
// 它会在建立连接时用自定义 lookup 固定使用已校验的地址，避免 DNS Rebinding 的 TOCTOU。
export async function assertPublicUrl(url, message = "不允许访问内网地址", allowPrivate = false) {
  const parsed = parseHttpUrl(url);
  if (!allowPrivate) await resolvePublicHost(parsed.hostname, message);
  return parsed;
}

function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (typeof input.forEach === "function" && typeof input.get === "function") {
    input.forEach((value, key) => { out[key] = String(value); });
    return out;
  }
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (pair && pair[0] != null && pair[1] != null) out[String(pair[0])] = String(pair[1]);
    }
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value != null) out[key] = String(value);
  }
  return out;
}

function createPinnedLookup(message, allowPrivate) {
  return function pinnedLookup(hostname, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const lookupOptions = { ...(options || {}), all: true, verbatim: true };
    dns.lookup(hostname, lookupOptions, (error, addresses) => {
      if (error) return callback(error);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: 6 }];
      if (!list.length) return callback(fail("BAD_URL", message));
      if (!allowPrivate && list.some((item) => isPrivateHost(item.address))) {
        return callback(fail("BAD_URL", message));
      }
      if (options && options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

function responseHeaders(res) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value != null) {
      headers.set(key, value);
    }
  }
  return headers;
}

const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

function abortError() {
  const error = new Error("请求已取消");
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

function wrapResponse(res, url, method, timeoutMs, signal) {
  const headers = responseHeaders(res);
  const noBody = method === "HEAD" || res.statusCode < 200 || res.statusCode === 204 || res.statusCode === 304;
  const body = noBody ? null : Readable.toWeb(res);
  const onAbort = () => res.destroy(abortError());
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const releaseAbort = () => { if (signal) signal.removeEventListener("abort", onAbort); };
  res.once("close", releaseAbort);
  let bufferPromise = null;
  const readBuffer = () => {
    if (noBody) return Promise.resolve(Buffer.alloc(0));
    if (!bufferPromise) {
      bufferPromise = (async () => {
        const chunks = [];
        let total = 0;
        let idleTimer = null;
        const armIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => res.destroy(timeoutError()), timeoutMs > 0 ? timeoutMs : 30000);
          if (idleTimer.unref) idleTimer.unref();
        };
        armIdle();
        try {
          if (signal && signal.aborted) throw abortError();
          for await (const chunk of res) {
            armIdle();
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buffer.length;
            if (total > MAX_BUFFERED_BYTES) throw fail("TOO_BIG", "上游响应超过 64MB 上限");
            chunks.push(buffer);
          }
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
          releaseAbort();
        }
        return Buffer.concat(chunks);
      })();
    }
    return bufferPromise;
  };
  res.on("error", () => {});
  return {
    status: res.statusCode,
    statusText: res.statusMessage || "",
    ok: res.statusCode >= 200 && res.statusCode < 300,
    url,
    headers,
    body,
    discard: () => {
      releaseAbort();
      if (typeof res.destroy === "function") res.destroy();
      else res.resume();
    },
    text: async () => (await readBuffer()).toString("utf8"),
    json: async () => JSON.parse((await readBuffer()).toString("utf8")),
    arrayBuffer: async () => {
      const buffer = await readBuffer();
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  };
}

function timeoutError() {
  const error = new Error("网络请求超时");
  error.name = "TimeoutError";
  error.code = "TIMEOUT";
  return error;
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function requestOnce(parsed, { method, headers, body, signal, timeoutMs, allowPrivate, message }) {
  return new Promise((resolve, reject) => {
    const host = bareHost(parsed.hostname);
    if (!allowPrivate && isPrivateHost(host)) {
      reject(fail("BAD_URL", message));
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const requestHeaders = normalizeHeaders(headers);
    const bufferBody = body != null && method !== "GET" && method !== "HEAD"
      ? (typeof body === "string" || Buffer.isBuffer(body) || ArrayBuffer.isView(body) || body instanceof ArrayBuffer
        ? Buffer.from(body)
        : body instanceof URLSearchParams ? Buffer.from(body.toString()) : null)
      : null;
    if (bufferBody && !hasHeader(requestHeaders, "content-length")) {
      requestHeaders["content-length"] = String(bufferBody.length);
    }
    const options = {
      protocol: parsed.protocol,
      hostname: host,
      port: parsed.port ? Number(parsed.port) : undefined,
      path: parsed.pathname + parsed.search,
      method,
      headers: requestHeaders,
      lookup: createPinnedLookup(message, allowPrivate),
    };
    if (parsed.username || parsed.password) {
      options.auth = decodeURIComponent(parsed.username) + ":" + decodeURIComponent(parsed.password);
    }
    if (parsed.protocol === "https:") {
      options.servername = net.isIP(host) ? undefined : host;
    }

    let req;
    try {
      req = transport.request(options);
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => req.destroy(timeoutError()), timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      const error = new Error("请求已取消");
      error.name = "AbortError";
      req.destroy(error);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    req.once("response", (res) => {
      cleanup();
      resolve(wrapResponse(res, parsed.toString(), method, timeoutMs, signal));
    });
    req.once("error", (error) => {
      cleanup();
      reject(error);
    });

    if (body == null || method === "GET" || method === "HEAD") {
      req.end();
    } else if (bufferBody) {
      req.end(bufferBody);
    } else if (body instanceof Readable) {
      body.pipe(req);
    } else {
      req.end(String(body));
    }
  });
}

// 安全 fetch：支持重定向、超时与流式响应；每个跳转都在连接时校验 DNS 结果，
// 并把连接固定到校验过的地址，避免「先检查域名、后连接时被换成内网 IP」的 DNS Rebinding。
export async function safeFetch(input, {
  method = "GET",
  headers = {},
  body,
  signal,
  timeoutMs = 15000,
  redirect = "follow",
  allowPrivate = false,
  maxRedirects = 5,
  message = "不允许访问内网地址",
} = {}) {
  let parsed = parseHttpUrl(input);
  // allowPrivate 可为布尔值或 (parsedUrl)=>boolean 策略；策略在每一跳重定向后都会重新求值，
  // 因此公开地址 302 到内网（或未列入 MEDIA_PRIVATE_ALLOWLIST 的主机）仍会被拒绝。
  const allowFor = (target) => (typeof allowPrivate === "function" ? Boolean(allowPrivate(target)) : Boolean(allowPrivate));
  let hopAllowPrivate = allowFor(parsed);
  if (!hopAllowPrivate && isPrivateHost(parsed.hostname)) throw fail("BAD_URL", message);
  let currentMethod = String(method || "GET").toUpperCase();
  let currentBody = body;
  let currentHeaders = normalizeHeaders(headers);
  const replayableBody = (value) => value == null || typeof value === "string" || Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof URLSearchParams;

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const response = await requestOnce(parsed, {
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody,
      signal,
      timeoutMs,
      allowPrivate: hopAllowPrivate,
      message,
    });
    const location = response.headers.get("location");
    const follow = redirect === "follow" && REDIRECT_STATUS.has(response.status) && location;
    if (!follow) return response;

    response.discard();
    if (redirects === maxRedirects) throw fail("UPSTREAM", "上游重定向次数过多");
    // 307/308 必须保持方法与请求体：可重放的内存体（string/Buffer/ArrayBuffer 等）可重发，
    // 流式/一次性 body 无法重放，直接拒绝而不是悄悄发空体或挂起。
    if ((response.status === 307 || response.status === 308) && !replayableBody(currentBody) && currentMethod !== "GET" && currentMethod !== "HEAD") {
      throw fail("UPSTREAM", "307/308 重定向不支持重放流式请求体");
    }
    let next;
    try {
      next = new URL(location, parsed).toString();
    } catch {
      throw fail("UPSTREAM", "上游重定向地址无效");
    }
    parsed = parseHttpUrl(next);
    hopAllowPrivate = allowFor(parsed);
    if (!hopAllowPrivate && isPrivateHost(parsed.hostname)) throw fail("BAD_URL", message);
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")) {
      currentMethod = "GET";
      currentBody = undefined;
      for (const key of Object.keys(currentHeaders)) {
        if (/^(content-length|content-type|transfer-encoding)$/i.test(key)) delete currentHeaders[key];
      }
    }
    if (parsed.origin !== new URL(response.url).origin) {
      // 跨 origin（含 https→http 降级、端口变化）不携带凭据与旧 Host；只保留非敏感头。
      for (const key of Object.keys(currentHeaders)) {
        if (/^(authorization|cookie|proxy-authorization|host)$/i.test(key)) delete currentHeaders[key];
      }
    }
  }
  throw fail("UPSTREAM", "上游重定向次数过多");
}
