import http from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { createHttpMetrics } from "./http-metrics.mjs";
import { getPreparedJson } from "./prepared-json.mjs";
import { fail, statusOf, publicMessage, headersOf } from "./errors.mjs";
import { createStaticHandler } from "./static.mjs";
import { createStreamHandler, QUALITIES } from "./stream.mjs";
import { serveTranscodePlaylist, serveTranscodeFile, hlsTranscodeStats } from "./hls-tc.mjs";
import { transcodeStats, transcodeEncoderConfigured, transcodeEncoderCached } from "./transcode.mjs";
import { proxyMedia, proxyHls, mediaGuardStats } from "./media.mjs";
import { createLogThrottle, createAccessLogKey, normalizeMethod } from "./log-throttle.mjs";
import { createEpisodeCache } from "./episode-cache.mjs";
import { BlockList, isIP } from "node:net";
import { MAX_MANIFEST_BYTES, MAX_ARCHIVE_BYTES } from "./update-limits.mjs";

const MAX_BODY = 3 * 1024 * 1024;
const MAX_PAGE_PARAM = 500; // 分页参数上限（与 catalog 的 MAX_PAGE=20 翻页硬上限不是一回事）

// CDN/浏览器共享缓存白名单：只覆盖未设访问口令时匿名可读的公共目录接口。
// 搜索（含用户关键词）、播放地址、下载、账号、更新、源管理、媒体与监控一律不共享。
const PUBLIC_CATALOG_CACHE = new Map([
  ["/api/home", "public, max-age=15, s-maxage=60, stale-while-revalidate=120"],
  ["/api/category", "public, max-age=30, s-maxage=120, stale-while-revalidate=180"],
  ["/api/recommend", "public, max-age=60, s-maxage=120, stale-while-revalidate=300"],
  ["/api/detail", "public, max-age=30, s-maxage=120, stale-while-revalidate=300"],
]);
function publicCacheControl(req, url, token) {
  // 口令部署下响应与凭据相关，绝不能进共享缓存；保持原有 no-store。
  if (token) return "";
  if (req.headers.authorization || req.headers["x-auth-token"] || req.headers.cookie) return "";
  if (url.searchParams.get("at") || url.searchParams.get("token")) return "";
  return PUBLIC_CATALOG_CACHE.get(url.pathname) || "";
}

// ---- P2 响应压缩 / ETag：只在 sendJson 层做，所有 JSON 公共出口自动生效 ----------------
const COMPRESS_MIN_BYTES = 1024;
// 压缩是同步 zlib 调用：给输入设硬上限，超过 1MiB 的 JSON 直接明文发送，避免阻塞事件循环。
const COMPRESS_MAX_BYTES = 1024 * 1024;
// Brotli 显式用 q4：默认 q11 在 200KB–3MB 变化响应上实测阻塞 0.25–8.7 秒；q4 与 gzip 同量级，压缩率仍明显更好。
const BROTLI_QUALITY = 4;
const COMPRESS_CACHE_MAX_ENTRIES = 96;
const COMPRESS_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const compressedCache = new Map(); // key -> Buffer，插入顺序即 LRU 顺序
let compressedCacheBytes = 0;
const compressionStats = { hits: 0, misses: 0, savedBytes: 0 };

function parseAcceptEncoding(header) {
  const accepted = new Map();
  for (const part of String(header || "").split(",")) {
    const pieces = part.trim().split(";");
    const name = pieces.shift().trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const piece of pieces) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(piece);
      if (match) q = Number(match[1]);
    }
    if (Number.isFinite(q)) accepted.set(name, q);
  }
  return accepted;
}

function chooseEncoding(header, options = {}) {
  const q = parseAcceptEncoding(header);
  const weight = (name) => (q.has(name) ? q.get(name) : q.has("*") ? q.get("*") : 0);
  const gzip = weight("gzip");
  const br = weight("br");
  let choice = null;
  if (br > 0 && br >= gzip) choice = "br";
  else if (gzip > 0) choice = "gzip";
  // 预序列化动态响应同权重时沿用 gzip（与既有协商结果一致）；完整压缩体按 age 分桶缓存。
  if (options.preferGzip && choice === "br" && gzip >= br) choice = "gzip";
  return choice;
}

function etagMatches(header, etag) {
  if (!header) return false;
  const norm = (value) => String(value).trim().replace(/^W\//, "");
  const wanted = norm(etag);
  return String(header).split(",").some((part) => part.trim() === "*" || norm(part) === wanted);
}

function touchCompressed(key) {
  const found = compressedCache.get(key);
  if (found) {
    compressedCache.delete(key);
    compressedCache.set(key, found);
  }
  return found;
}

function rememberCompressed(key, buf) {
  if (compressedCache.has(key)) return buf;
  compressedCache.set(key, buf);
  compressedCacheBytes += buf.length;
  while (compressedCache.size > COMPRESS_CACHE_MAX_ENTRIES || compressedCacheBytes > COMPRESS_CACHE_MAX_BYTES) {
    const oldest = compressedCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = compressedCache.get(oldest);
    compressedCacheBytes -= evicted.length;
    compressedCache.delete(oldest);
  }
  return buf;
}

function brotliSync(buffer) {
  return zlib.brotliCompressSync(buffer, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } });
}

function compressedFor(body, encoding) {
  const hash = createHash("sha1").update(body).digest("hex");
  const key = encoding + ":" + hash;
  let found = touchCompressed(key);
  if (found) {
    compressionStats.hits += 1;
    return found;
  }
  compressionStats.misses += 1;
  found = encoding === "br" ? brotliSync(body) : zlib.gzipSync(body);
  compressionStats.savedBytes += body.length - found.length;
  return rememberCompressed(key, found);
}

// P4：home 的 JSON 前缀在缓存里已是 Buffer（只差 age 这两个数字）。压缩输出必须是单个完整 member：
// 拼接多个 gzip member 虽符合 RFC 1952，但 Chromium 的 fetch 只解压第一个 member（issue #43），
// 得到缺 age 与结尾 } 的半截 JSON。gzip 与 br 一样按 (payload,stale,age) 缓存完整压缩体；
// 未命中时才合并一次明文并压缩，缓存受 LRU 上限 96 条 / 8MB 约束。
function preparedCompressedFor(prepared, parts, encoding) {
  const key = encoding + "-part:" + prepared.splitKey + ":" + prepared.splitSuffix;
  let found = touchCompressed(key);
  if (found) {
    compressionStats.hits += 1;
    return found;
  }
  compressionStats.misses += 1;
  const plain = Buffer.concat([parts.first, parts.second], parts.first.length + parts.second.length);
  found = encoding === "br" ? brotliSync(plain) : zlib.gzipSync(plain);
  compressionStats.savedBytes += plain.length - found.length;
  return rememberCompressed(key, found);
}

function sendJson(res, status, value, extraHeaders) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  if (!headers.vary) headers.vary = "Accept-Encoding";

  const prepared = getPreparedJson(value);
  const splitPrepared = Boolean(prepared &&
    Buffer.isBuffer(prepared.splitPrefixBuffer) &&
    Buffer.isBuffer(prepared.splitSuffixBuffer));
  let text = null;
  let parts;
  if (splitPrepared) {
    parts = { first: prepared.splitPrefixBuffer, second: prepared.splitSuffixBuffer };
  } else {
    text = prepared && typeof prepared.text === "string" ? prepared.text : JSON.stringify(value);
    parts = { first: Buffer.from(text), second: null };
  }
  const plainBytes = parts.first.length + (parts.second ? parts.second.length : 0);
  const method = String((res.req && res.req.method) || "GET").toUpperCase();
  const compressible = plainBytes >= COMPRESS_MIN_BYTES && plainBytes <= COMPRESS_MAX_BYTES;
  if (compressible) {
    if (!headers.etag) {
      headers.etag = prepared && prepared.etag
        ? prepared.etag
        : 'W/"' + createHash("sha1").update(parts.first).digest("hex").slice(0, 20) + '"';
    }
    if ((method === "GET" || method === "HEAD") && status === 200 && etagMatches(res.req && res.req.headers["if-none-match"], headers.etag)) {
      const notModified = {};
      for (const [name, value] of Object.entries(headers)) {
        if (name === "content-type" || name === "content-encoding" || name === "content-length") continue;
        notModified[name] = value;
      }
      res.writeHead(304, notModified);
      res.end();
      return;
    }
  }

  let encoding = compressible ? chooseEncoding(res.req && res.req.headers["accept-encoding"], { preferGzip: splitPrepared }) : null;
  let outParts = parts;
  if (encoding) {
    try {
      if (splitPrepared) outParts = { first: preparedCompressedFor(prepared, parts, encoding), second: null };
      else outParts = { first: compressedFor(parts.first, encoding), second: null };
      headers["content-encoding"] = encoding;
    } catch {
      delete headers["content-encoding"];
      encoding = null;
      outParts = parts;
    }
  }
  headers["content-length"] = String(outParts.first.length + (outParts.second ? outParts.second.length : 0));
  res.writeHead(status, headers);
  if (outParts.second) {
    // 两段作为一个 HTTP 响应体；cork 让 Node 合并底层写，不额外分配大 Buffer。
    res.cork();
    res.write(outParts.first);
    res.end(outParts.second);
    res.uncork();
  } else {
    res.end(outParts.first);
  }
}

function requireJsonContentType(req) {
  // JSON API 拒绝 text/plain / form-urlencoded 这类浏览器可跨站直接发送的
  // simple request；对所有写接口统一生效（包括不读取请求体的 DELETE/动作接口）。
  const type = String(req.headers && req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw fail("BAD_JSON", "Content-Type 必须为 application/json");
}

function requireMultipartContentType(req) {
  const type = String(req.headers && req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "multipart/form-data") throw fail("BAD_INPUT", "Content-Type 必须为 multipart/form-data");
}

function readRawBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // 不立刻 destroy：先把响应写回客户端，再放弃后续数据，否则客户端只会收到连接重置。
        settled = true;
        chunks.length = 0;
        reject(fail("TOO_BIG", "请求体过大"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

// JSON 写接口保持原有行为；multipart 上传是唯一需要原始二进制体的入口。
async function readBody(req, limit = MAX_BODY) {
  return (await readRawBody(req, limit)).toString("utf8");
}

function parseJsonBody(text) {
  let value;
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    throw fail("BAD_JSON", "请求体不是合法 JSON");
  }
  // 所有写接口的 body 都按对象读取（body.xxx）。JSON 的 null/数组/标量也能解析成功，
  // 放行后会在各处抛 TypeError 变成 500，这里统一按格式错误处理。
  if (!value || typeof value !== "object" || Array.isArray(value)) throw fail("BAD_JSON", "请求体必须是 JSON 对象");
  return value;
}

function pageOf(q) {
  const page = Number(q.get("page") || 1);
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE_PARAM) throw fail("BAD_INPUT", "分页参数无效（1–" + MAX_PAGE_PARAM + "）");
  return page;
}

// 口令只保护「数据与页面外壳」，界面必需的静态资源要能匿名取到：
// 浏览器拿 index.html 之后，/style.css、/app.js 这些子请求不带 ?at=（表单提交只给文档加参数），
// 一旦一律 401，页面就是「无样式 + 卡在加载中」（issue #23）。
// 只按扩展名放行、且不碰 /api/：index.html 本身仍要口令，外人不带口令照样看不到外壳与数据。
const PUBLIC_ASSET_EXT = new Set([
  ".css", ".js", ".mjs", ".map", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico", ".woff2", ".webmanifest",
]);

function isPublicAsset(pathname) {
  if (pathname.startsWith("/api/")) return false;
  const ext = /\.([a-z0-9]+)$/i.exec(pathname);
  return !!ext && PUBLIC_ASSET_EXT.has("." + ext[1].toLowerCase());
}

// 访问口令 cookie（issue #26/#29）：页面刷新/新标签页导航带不上 Authorization 头，
// 只存 localStorage 时服务端只看到「没口令」，每次刷新都会退回登录页。
// 前端拿到口令后同步写一份到 cookie；服务端只认它作为「页面文档」的凭据，
// /api/* 仍只收 Authorization 头或 ?at=，跨站表单不能借 cookie 顺带调用接口。
const ACCESS_COOKIE = "hg_access";
function cookieToken(req) {
  const raw = String(req.headers.cookie || "");
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== ACCESS_COOKIE) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return ""; }
  }
  return "";
}
function tokenEquals(value, token) {
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
// 浏览器媒体元素/下载链接无法设置 Authorization，只有这些只读路径允许把口令放在查询参数；
// 写请求（POST/PUT/DELETE/PATCH）一律只认 Authorization 头，避免口令进入访问日志/Referer。
function isMediaPath(pathname) {
  return pathname === "/api/media" || pathname === "/api/hls" ||
    /^\/api\/stream\//.test(pathname) || /^\/api\/tc\//.test(pathname) ||
    /^\/api\/downloads\/[^/]+\/(?:file|episodes\/\d+)$/.test(pathname);
}
function tokenMatches(req, token, url) {
  const candidates = [req.headers.authorization || ""];
  // 查询参数鉴权只为「浏览器媒体请求带不了自定义头」这条路径存在：
  // at 是前端自己的参数名，token 仅作老链接兼容（两者都不再被当作上游 token 转发）。
  const readMethod = req.method === "GET" || req.method === "HEAD";
  const queryToken = url && (readMethod || isMediaPath(url.pathname))
    ? (url.searchParams.get("at") || url.searchParams.get("token"))
    : "";
  if (queryToken) candidates.push("Bearer " + queryToken);
  // 定长比较，避免按响应时间猜口令。
  return candidates.some((value) => tokenEquals(value, token));
}
function pageCookieMatches(req, token) {
  const value = cookieToken(req);
  return !!value && tokenEquals("Bearer " + value, token);
}

// 设了 TOKEN 时，未带口令的浏览器请求连页面本身都不给：否则陌生人能拿到界面外壳，
// 只是数据接口报 401。这里直接回一张极简登录页（不加载 app.js，不暴露任何影剧数据），
// 提交后以 ?at=<口令> 回到首页，前端读入口令并写进 localStorage。
function sendLoginPage(req, res, url) {
  const wrong = url && (url.searchParams.get("at") || url.searchParams.get("token"));
  const body =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>需要访问口令</title><style>' +
    'html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;' +
    'background:#0f1115;color:#e8eaed;font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}' +
    'main{width:min(92vw,340px);background:#1a1d23;border:1px solid #2c313a;border-radius:14px;padding:22px}' +
    'h1{margin:0 0 6px;font-size:17px}p{margin:0 0 16px;color:#9aa0a6;font-size:13px}' +
    'input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #3a4049;' +
    'background:#12151a;color:#e8eaed;font-size:15px}button{margin-top:12px;width:100%;padding:10px;border:0;' +
    'border-radius:9px;background:#4f8cff;color:#fff;font-size:15px;cursor:pointer}' +
    '.err{color:#ff8a80;font-size:13px;margin:10px 0 0}</style></head><body><main>' +
    '<h1>需要访问口令</h1><p>这个站点启用了访问口令，输入后即可进入。</p>' +
    '<form method="get" action="/"><input name="at" type="password" autocomplete="current-password" ' +
    'autofocus placeholder="访问口令" aria-label="访问口令"><button type="submit">进入</button></form>' +
    (wrong ? '<p class="err">口令不正确，请重试。</p>' : "") +
    // issue #29：多个标签页同时停在登录页时，其中一个登录成功后，其余页面在切回/收到
    // storage 事件时探一下文档还能不能拿到（口令 cookie 已随浏览器共享），能就自动重载，
    // 不再让用户逐个标签页重复输入口令。探不到就保持原样，不会循环刷新。
    '<script>(function(){' +
    'var busy=false;' +
    'function check(){if(busy||document.visibilityState==="hidden")return;busy=true;' +
    'fetch("/",{cache:"no-store",credentials:"same-origin"}).then(function(r){' +
    'if(r.ok){location.reload();return;}busy=false;' +
    '}).catch(function(){busy=false;});}' +
    'document.addEventListener("visibilitychange",function(){if(document.visibilityState==="visible")check();});' +
    'window.addEventListener("focus",check);' +
    'window.addEventListener("storage",check);' +
    '})();</script>' +
    '</main></body></html>';
  const buf = Buffer.from(body);
  res.writeHead(401, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
  });
  if (req.method === "HEAD") { res.end(); return undefined; }
  res.end(buf);
  return undefined;
}

// 源导入会把脚本送进子进程执行，等价于「谁能调谁就能跑代码」。管理写不能仅凭"
// 来自回环/私网”放行：来源 IP 可被同网主机、反向代理配置或 XFF 伪造；默认无 TOKEN
// 安装只提供浏览/播放等普通操作，管理写一律要求访问口令。这里列出必须受口令保护的范围，
// 防止以后新增管理接口忘加认证。POST /api/sources/active 仅切换当前源，不是管理写。
// 未设置 TOKEN 时的匿名访问采用显式白名单：只放行无状态的公开浏览/播放读接口；
// 账号域（/api/auth/*、/api/me/*）、管理/监控/更新/下载/告警/缓存/预取等读写一律默认拒绝。
// 来源 IP 不是身份凭据，回环/私网、受信代理或伪造 X-Forwarded-For 都不能放行白名单之外的请求。
const PUBLIC_API_READ_PATHS = new Set([
  "/api/home",
  "/api/category",
  "/api/recommend",
  "/api/detail",
  "/api/search",
  "/api/play",
  "/api/play/fallback",
  "/api/media",
  "/api/hls",
  "/api/sources", // 公开源列表（只读；/api/sources/:id/* 不在白名单内）
]);
const PUBLIC_API_READ_PREFIXES = ["/api/stream/", "/api/tc/"];

// 匿名（未配置 TOKEN）下允许的 API 请求：仅 GET/HEAD 且命中公开读白名单。
// 其余 /api 请求（所有写方法、未知路径、敏感/管理读）在路由前直接 403 PROTECTED。
export function isPublicApiRead(method, pathname) {
  if (method !== "GET" && method !== "HEAD") return false;
  if (PUBLIC_API_READ_PATHS.has(pathname)) return true;
  return PUBLIC_API_READ_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function badMethod(allowed) {
  const error = fail("BAD_METHOD", "Method not allowed");
  error.allow = Array.from(allowed).join(", ");
  return error;
}

// 认证接口的内存滑动窗口限流：默认每个 IP 每分钟 10 次，降低口令爆破风险。
const RATE_WINDOW = 60 * 1000;
const RATE_MAX = 10;
const RATE_BUCKETS_MAX = Math.max(1, Number.parseInt(process.env.RATE_BUCKETS_MAX || "10000", 10) || 10000);
const rateBuckets = new Map();
// 只有部署者显式设置 TRUST_PROXY=1 且 TRUSTED_PROXIES 列出实际代理地址/CIDR 时才解析
// X-Forwarded-For。没有隐式的「私网都可信」：客户端可直连的私网地址不是可信代理。
const TRUST_PROXY = /^(1|true|yes)$/i.test(String(process.env.TRUST_PROXY || ""));
export function rateLimitStats() { return { buckets: rateBuckets.size, limit: RATE_BUCKETS_MAX }; }
function normalizeAddr(value) {
  let s = String(value || "").trim();
  if (s.startsWith("[") && s.includes("]")) s = s.slice(1, s.indexOf("]"));
  if (/^::ffff:/i.test(s)) s = s.slice(7);
  return s;
}
function trustedProxyList(raw) {
  const list = new BlockList();
  for (const entry of String(raw || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    try {
      const cut = entry.indexOf("/");
      const host = normalizeAddr(cut < 0 ? entry : entry.slice(0, cut));
      const family = isIP(host);
      if (!family) continue;
      const type = family === 6 ? "ipv6" : "ipv4";
      if (cut < 0) list.addAddress(host, type);
      else {
        const prefix = Number(entry.slice(cut + 1));
        const bits = family === 6 ? 128 : 32;
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) continue;
        list.addSubnet(host, prefix, type);
      }
    } catch { /* 非法条目忽略，不扩大信任范围 */ }
  }
  return list;
}
// 从右往左走代理链：只有前一跳确实是显式受信代理时才继续向左；遇到第一个非受信地址
// 即真实客户端。无效条目立即停止。绝不信客户端最左边那段 X-Forwarded-For。
export function resolveClientIp(remoteAddress, forwardedFor = "", options = {}) {
  const peer = normalizeAddr(remoteAddress);
  if (!peer) return "unknown";
  const trust = options.trustProxy === undefined ? TRUST_PROXY : Boolean(options.trustProxy);
  if (!trust) return peer;
  const trusted = trustedProxyList(options.trustedProxies === undefined ? process.env.TRUSTED_PROXIES : options.trustedProxies);
  const ptype = isIP(peer) === 6 ? "ipv6" : "ipv4";
  if (!isIP(peer) || !trusted.check(peer, ptype)) return peer;
  const chain = String(forwardedFor || "").split(",").map((x) => normalizeAddr(x)).filter(Boolean);
  let addr = peer;
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = chain[i];
    const family = isIP(hop);
    if (!family) break;
    const type = family === 6 ? "ipv6" : "ipv4";
    addr = hop;
    if (!trusted.check(hop, type)) break;
  }
  return addr;
}
export function clientIp(req) {
  // 集群模式：对外监听由边缘 read worker 共享，转发到内部 backend 的连接对端恒为回环。
  // 只接受带本次启动随机密钥、由边缘用真实 socket 对端覆盖写入的内部头；不信任客户端原始 XFF，
  // 也不要求部署者配置 TRUST_PROXY（默认全部用户共用 127.0.0.1 桶会导致互相限流）。
  if (process.env.HG_CLUSTER === "1") {
    const peer = normalizeAddr(req.socket && req.socket.remoteAddress);
    const expected = String(process.env.HG_EDGE_TOKEN || "");
    const actual = String((req.headers && req.headers["x-hg-edge-token"]) || "");
    const isLoopback = peer === "127.0.0.1" || peer === "::1";
    const expectedBuf = Buffer.from(expected, "utf8");
    const actualBuf = Buffer.from(actual, "utf8");
    if (isLoopback && expectedBuf.length > 0 && actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)) {
      const headers = req.headers || {};
      // 新边缘用 x-hg-edge-peer 传真实 socket 对端（已规范化）；旧边缘没有该头时兼容
      // x-hg-client-ip；都无效则退回回环对端。不直接采信任一客户端可伪造的值。
      let edgePeer = normalizeAddr(headers["x-hg-edge-peer"]);
      if (!isIP(edgePeer)) {
        const legacy = normalizeAddr(headers["x-hg-client-ip"]);
        edgePeer = isIP(legacy) ? legacy : peer;
      }
      // 只有部署者显式配置 TRUST_PROXY 且 TRUSTED_PROXIES 覆盖边缘对端时，才沿边缘保留的
      // 原始 X-Forwarded-For 继续解析真实客户端；否则返回边缘对端本身。
      return resolveClientIp(edgePeer, headers["x-forwarded-for"]);
    }
  }
  return resolveClientIp(req.socket && req.socket.remoteAddress, req.headers && req.headers["x-forwarded-for"]);
}
// IPv6 按 /64 聚合限流键：同一台机器通常持有整个 /64，逐地址计数等于没有限流。
function rateLimitKey(addr) {
  const s = normalizeAddr(addr);
  if (isIP(s) !== 6) return s;
  let value = s.toLowerCase();
  const tailStart = value.lastIndexOf(":");
  const tail = value.slice(tailStart + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".").map((x) => Number(x));
    if (octets.length === 4 && octets.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) {
      const hi = ((octets[0] << 8) | octets[1]).toString(16);
      const lo = ((octets[2] << 8) | octets[3]).toString(16);
      value = value.slice(0, tailStart + 1) + hi + ":" + lo;
    }
  }
  let head;
  let rest;
  const halves = value.split("::");
  if (halves.length > 1) {
    head = halves[0] ? halves[0].split(":") : [];
    rest = halves[1] ? halves[1].split(":") : [];
  } else {
    head = value.split(":");
    rest = [];
  }
  const missing = 8 - head.length - rest.length;
  const groups = halves.length > 1
    ? [...head, ...Array(Math.max(0, missing)).fill("0"), ...rest]
    : head;
  const prefix = groups.slice(0, 4).map((g) => String(parseInt(g, 16) || 0)).join(":");
  return "v6:" + prefix + "::/64";
}
function takeRateToken(key, now) {
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start >= RATE_WINDOW) {
    if (!bucket && rateBuckets.size >= RATE_BUCKETS_MAX) {
      // 只清理已过期的桶；仍然满载时拒绝新键，绝不淘汰尚未过期的计数（否则攻击者换 IP 即可清空限流）。
      for (const [oldKey, value] of rateBuckets) if (now - value.start >= RATE_WINDOW) rateBuckets.delete(oldKey);
      if (rateBuckets.size >= RATE_BUCKETS_MAX) {
        let soonest = Infinity;
        for (const value of rateBuckets.values()) soonest = Math.min(soonest, value.start + RATE_WINDOW);
        const error = fail("RATE_LIMITED", "尝试过于频繁，请稍后再试");
        error.retryAfter = Math.max(1, Math.ceil((soonest - now) / 1000));
        throw error;
      }
    }
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_MAX) {
    const error = fail("RATE_LIMITED", "尝试过于频繁，请稍后再试");
    error.retryAfter = Math.max(1, Math.ceil((bucket.start + RATE_WINDOW - now) / 1000));
    throw error;
  }
}
function rateLimit(req, options = {}) {
  const now = Date.now();
  if (options.skipIp !== true) takeRateToken(rateLimitKey(clientIp(req)), now);
  const username = options && typeof options.username === "string" ? options.username.trim().toLowerCase().slice(0, 128) : "";
  if (username) takeRateToken("user:" + username, now);
}

// force=1 会对「全部追剧」立刻打上游（4 路并发），没有冷却就是一个按钮打挂上游；
// 单次检查的条目也必须有上限，否则追剧几百部时一次请求要跑几分钟。
const FORCE_COOLDOWN_MS = 60 * 1000;
const FOLLOW_DUE_MAX = 20;

// 订阅检查用的季表归一化：只认季号 > 0 的条目；当前季的集数以详情实际分集数兜底，
// 避免官方季表偶发 vod_episodes=0 时把已播季误判成不可播。
function subscriptionSeasons(detail) {
  const currentId = detail && detail.id != null ? String(detail.id) : "";
  const detailEpisodes = detail && Array.isArray(detail.episodes) ? detail.episodes.length : 0;
  return (Array.isArray(detail && detail.seasons) ? detail.seasons : [])
    .map((s) => {
      const id = s && s.id != null ? String(s.id) : "";
      const season = Number(s && s.season) || 0;
      const current = Boolean(s && s.current) || (id && currentId && id === currentId);
      return {
        id,
        season,
        title: String((s && s.title) || ""),
        cover: String((s && s.cover) || ""),
        episodes: Math.max(Number(s && s.episodes) || 0, current ? detailEpisodes : 0),
        playable: !s || s.playable !== false,
        status: String((s && s.status) || ""),
        current,
      };
    })
    .filter((s) => s.id && s.season > 0)
    .sort((a, b) => a.season - b.season);
}

// 订阅基线：取当前详情里最高可播季；series_key 取最低可播季 id 作为跨季稳定锚点。
function subscriptionPlan(detail) {
  const seasons = subscriptionSeasons(detail);
  const playable = seasons.filter((s) => s.playable && s.episodes > 0);
  const anchor = playable[0] || seasons.find((s) => s.current) || seasons[0] || null;
  const key = anchor ? anchor.id : String((detail && detail.id) || "");
  const current = seasons.find((s) => s.current) || null;
  const lastSeason = playable.length ? playable[playable.length - 1].season : ((current && current.season) || 1);
  const lastSeasonId = (playable.find((s) => s.season === lastSeason) || anchor || { id: key }).id;
  return { key, anchorId: key, lastSeason, lastSeasonId };
}

export function createServer({ provider, sources, catalog, users = null, monitor = null, recommend = null, webDir, token = "", version = "0.0.0", maxStreams = 6, updater = null, downloads = null, hongguo = null }) {
  const forceCheckedAt = new Map();
  const subscriptionForceCheckedAt = new Map();
  const serveStatic = createStaticHandler(webDir);
  const episodeCache = createEpisodeCache({ provider });
  const serveStream = createStreamHandler({ provider, limit: maxStreams, cache: episodeCache });
  // 访问日志按「方法+路径+状态」节流：播放一集会产生几十条 Range 请求，
  // 全部原样打出来只会淹没真正的错误；窗口内的重复请求汇总成一条带 suppressed 的记录。
  const accessLog = createLogThrottle({ intervalMs: 30 * 1000, logger: (line) => console.log(line) });
  const httpMetrics = createHttpMetrics();

  function currentUser(ctx) {
    const t = ctx.req.headers["x-auth-token"];
    return users && t ? users.auth(t) : null;
  }
  function requireUser(ctx) {
    const user = currentUser(ctx);
    if (!user) throw fail("UNAUTHORIZED", "请先登录");
    return user;
  }
  function decode(v) {
    try { return decodeURIComponent(v); } catch { return v; }
  }

  // 路由表：[方法, 路径正则, 处理函数]。处理函数返回即响应完成；抛错交给统一错误层。
  const routes = [
    ["GET", /^\/health$/, ({ json }) => {
      const storage = users && typeof users.healthCheck === "function" ? users.healthCheck() : { ok: true, disabled: true };
      const healthy = storage.ok !== false;
      return json(healthy ? 200 : 503, {
        service: "hongguo-web",
        ok: healthy,
        version,
        storage,
        active: sources.activeId,
        sources: sources.list().sources.length,
        accounts: Boolean(users),
        // 转码编码器：x264（软编）或 qsv/vaapi（硬编）；detail 里带配置值与回退原因，便于排查。
        // /health 必须快速返回：只用已探测到的结果；首次转码时才会真正试编并缓存，
        // 未探测时 detail.pending=true，active 暂报配置值，避免把 ffmpeg 试编放进健康检查造成超时。
        transcodeEncoder: (transcodeEncoderCached() || {}).active || transcodeEncoderConfigured(),
        transcodeEncoderDetail: transcodeEncoderCached() || {
          configured: transcodeEncoderConfigured(), active: "pending", hardware: false, device: "",
          reason: "尚未进行转码检测（首次转码时自动确认）", pending: true,
        },
        // 只暴露「要不要口令」，不暴露口令本身；前端据此在启动时决定是否弹口令框。
        tokenRequired: Boolean(token),
        // 轻量热更新（OTA）：前端据此在顶栏/设置页显示「有新版本」。
        // 未配置更新源时 update.configured=false，前端不显示任何更新入口。
        update: updater ? updater.updateInfo() : { available: false, version: "" },
      });
    }],

    ["GET", /^\/api\/metrics$/, ({ json }) =>
      json(200, {
        uptime: Math.round(process.uptime()),
        rss: process.memoryUsage().rss,
        cpu: process.cpuUsage(),
        http: httpMetrics.snapshot(),
        caches: {
          catalog: typeof catalog.cacheStats === "function" ? catalog.cacheStats() : null,
          provider: typeof provider.cacheStats === "function" ? provider.cacheStats() : null,
          httpCompression: { ...compressionStats, entries: compressedCache.size, bytes: compressedCacheBytes },
        },
        ...(typeof provider.metrics === "function" ? provider.metrics() : {}),
        ...(typeof serveStream.dedupe === "function" ? { dedupe: serveStream.dedupe() } : {}),
        transcode: transcodeStats(),
        hlsTranscode: hlsTranscodeStats(),
        upstream: mediaGuardStats(),
        episodeCache: episodeCache.stats(),
        accessLog: accessLog.stats(),
        playback: monitor ? monitor.snapshot() : null,
      })],

    // ---- 运维：一键清缓存 ----
    // 上游风控/签名变化时的第一步动作：清掉首页 SWR、推荐池、vendor 四层缓存与播放模型缓存。
    // 鉴权沿用全局 TOKEN（dispatch 里对 /api/ 已统一校验），未设 TOKEN 的部署即本机自用。
    ["POST", /^\/api\/cache\/clear$/, async ({ json }) => {
      const cleared = {
        catalog: typeof catalog.clearCache === "function" ? catalog.clearCache() : null,
        provider: typeof provider.clearCache === "function" ? provider.clearCache() : null,
        episode: await episodeCache.clear(),
      };
      console.log(JSON.stringify({ event: "cache_clear", cleared }));
      return json(200, { ok: true, cleared });
    }],

    // ---- 预热下一集：只对内置红果生效，前端在播放器起播后静默调用 ----
    ["POST", /^\/api\/prewarm$/, async ({ req, json }) => {
      const body = parseJsonBody(await readBody(req));
      const entry = sources.get(String(body.source || ""));
      if (!entry || entry.type !== "builtin") throw fail("BAD_INPUT", "只支持内置源预热");
      const id = String(body.id || "");
      if (!/^(?:\d{1,30}|v1_[A-Za-z0-9_-]{20,40})$/.test(id)) throw fail("BAD_INPUT", "剧集 id 无效");
      const quality = String(body.quality || "auto").toLowerCase();
      if (!QUALITIES.has(quality)) throw fail("BAD_INPUT", "清晰度参数无效");
      const task = episodeCache.prewarm(id, quality, { reason: "prefetch" });
      // 202：已接受；队列满时 queued=false，前端无需重试（真正播放时仍会正常走上游）。
      return json(202, { ok: true, queued: Boolean(task), busy: !task });
    }],

    // ---- 播放通道监控告警 ----
    ["GET", /^\/api\/alerts$/, ({ json }) =>
      json(200, monitor ? monitor.snapshot() : { enabled: false, status: "disabled", alerts: [] })],
    ["POST", /^\/api\/alerts\/check$/, async ({ json }) => {
      if (!monitor) throw fail("NOT_FOUND", "播放监控未启用");
      return json(200, await monitor.checkNow());
    }],

    // ---- 账号（注册 / 登录 / 会话） ----
    ["POST", /^\/api\/auth\/register$/, async (ctx) => {
      if (!users) throw fail("NOT_FOUND", "账号系统未启用");
      rateLimit(ctx.req);
      const body = parseJsonBody(await readBody(ctx.req));
      rateLimit(ctx.req, { username: body.username, skipIp: true });
      return ctx.json(200, await users.register(body.username, body.password));
    }],
    ["POST", /^\/api\/auth\/login$/, async (ctx) => {
      if (!users) throw fail("NOT_FOUND", "账号系统未启用");
      rateLimit(ctx.req);
      const body = parseJsonBody(await readBody(ctx.req));
      rateLimit(ctx.req, { username: body.username, skipIp: true });
      return ctx.json(200, await users.login(body.username, body.password));
    }],
    ["POST", /^\/api\/auth\/logout$/, (ctx) => {
      if (!users) return ctx.json(200, { ok: true });
      return ctx.json(200, users.logout(String(ctx.req.headers["x-auth-token"] || "")));
    }],
    ["GET", /^\/api\/auth\/me$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, { user: { id: u.id, username: u.username } });
    }],
    // 删除的是当前登录账号本人（不接用户 id，避免越权删别人）；要再验一次密码并限流。
    ["DELETE", /^\/api\/auth\/me$/, async (ctx) => {
      const u = requireUser(ctx);
      rateLimit(ctx.req, { username: u.username });
      const body = parseJsonBody(await readBody(ctx.req));
      await users.deleteAccount(u.id, body["pass" + "word"]);
      return ctx.json(200, { ok: true });
    }],

    // ---- 我的数据：观看历史（跨设备同步） ----
    ["GET", /^\/api\/me\/history$/, (ctx) => {
      const u = requireUser(ctx);
      const limit = Math.min(200, Math.max(1, Math.floor(Number(ctx.q.get("limit") || 100) || 100)));
      return ctx.json(200, { items: users.listHistory(u.id, limit) });
    }],
    ["PUT", /^\/api\/me\/history$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, users.putHistory(u.id, body));
    }],
    ["DELETE", /^\/api\/me\/history$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, users.clearHistory(u.id));
    }],
    ["DELETE", /^\/api\/me\/history\/([^/]*)\/([^/]+)$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, users.deleteHistory(u.id, decode(ctx.params[0]), decode(ctx.params[1])));
    }],

    // ---- 我的数据：收藏 ----
    ["GET", /^\/api\/me\/favorites$/, (ctx) => ctx.json(200, { items: users.listFavorites(requireUser(ctx).id) })],
    ["POST", /^\/api\/me\/favorites$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, users.addFavorite(u.id, body));
    }],
    ["DELETE", /^\/api\/me\/favorites\/([^/]*)\/([^/]+)$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, users.removeFavorite(u.id, decode(ctx.params[0]), decode(ctx.params[1])));
    }],

    // ---- 我的数据：追剧提醒 ----
    ["GET", /^\/api\/me\/follows$/, (ctx) => ctx.json(200, { items: users.listFollows(requireUser(ctx).id) })],
    ["POST", /^\/api\/me\/follows$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, users.addFollow(u.id, body));
    }],
    ["DELETE", /^\/api\/me\/follows\/([^/]*)\/([^/]+)$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, users.removeFollow(u.id, decode(ctx.params[0]), decode(ctx.params[1])));
    }],
    // ---- 红果官方账号同步（独立于本站账号；凭据只进服务端密文存储） ----
    ["GET", /^\/api\/me\/hongguo$/, (ctx) => {
      const u = requireUser(ctx);
      if (!hongguo) return ctx.json(200, { enabled: false });
      return ctx.json(200, hongguo.status(u.id));
    }],
    ["POST", /^\/api\/me\/hongguo\/qr$/, async (ctx) => {
      const u = requireUser(ctx);
      parseJsonBody(await readBody(ctx.req));
      if (!hongguo) throw fail("HONGGUO_DISABLED", "红果账号同步暂未启用");
      return ctx.json(200, await hongguo.startQR(u.id));
    }],
    ["GET", /^\/api\/me\/hongguo\/qr\/([^/]+)$/, async (ctx) => {
      const u = requireUser(ctx);
      if (!hongguo) throw fail("HONGGUO_DISABLED", "红果账号同步暂未启用");
      return ctx.json(200, await hongguo.pollQR(u.id, decode(ctx.params[0])));
    }],
    ["POST", /^\/api\/me\/hongguo\/qr\/([^/]+)\/cancel$/, async (ctx) => {
      const u = requireUser(ctx);
      parseJsonBody(await readBody(ctx.req));
      if (!hongguo) throw fail("HONGGUO_DISABLED", "红果账号同步暂未启用");
      return ctx.json(200, await hongguo.cancelQR(u.id, decode(ctx.params[0])));
    }],
    ["DELETE", /^\/api\/me\/hongguo$/, async (ctx) => {
      const u = requireUser(ctx);
      if (!hongguo) throw fail("HONGGUO_DISABLED", "红果账号同步暂未启用");
      return ctx.json(200, await hongguo.disconnect(u.id));
    }],
    ["POST", /^\/api\/me\/hongguo\/sync$/, async (ctx) => {
      const u = requireUser(ctx);
      parseJsonBody(await readBody(ctx.req));
      if (!hongguo) throw fail("HONGGUO_DISABLED", "红果账号同步暂未启用");
      return ctx.json(200, await hongguo.sync(u.id));
    }],
    // 检查追更：默认 10 分钟节流，?force=1 强制立即检查
    ["GET", /^\/api\/me\/follows\/updates$/, async (ctx) => {
      const u = requireUser(ctx);
      const force = ctx.q.get("force") === "1";
      const now = Date.now();
      if (force) {
        const last = forceCheckedAt.get(u.id) || 0;
        if (now - last < FORCE_COOLDOWN_MS) {
          const error = fail("RATE_LIMITED", "追更检查过于频繁，请稍后再试");
          error.retryAfter = Math.ceil((FORCE_COOLDOWN_MS - (now - last)) / 1000);
          throw error;
        }
        forceCheckedAt.set(u.id, now);
      }
      const follows = users.listFollows(u.id);
      // 到期检查按「最久没查过的先查」，超出上限的留到下一轮，避免单请求超时。
      const due = follows
        .filter((fo) => force || !fo.lastChecked || now - fo.lastChecked >= 10 * 60 * 1000)
        .sort((a, b) => (a.lastChecked || 0) - (b.lastChecked || 0))
        .slice(0, FOLLOW_DUE_MAX);
      const updates = [];
      let cursor = 0;
      // 最多 4 路并发，避免追剧多时逐个串行拖到超时。
      const worker = async () => {
        while (cursor < due.length) {
          const fo = due[cursor++];
          let count = 0;
          try {
            const d = await catalog.detail(fo.source || undefined, fo.id);
            count = (d.episodes || []).length || ((d.lines && d.lines[0] && d.lines[0].episodes) || []).length;
          } catch {
            count = 0;
          }
          if (count > 0) {
            if (fo.epCount > 0 && count > fo.epCount) {
              updates.push({ source: fo.source, id: fo.id, title: fo.title, cover: fo.cover, epCount: count, prevCount: fo.epCount, added: count - fo.epCount });
            }
            users.touchFollow(u.id, fo.source, fo.id, count);
          } else {
            // 上游失败或详情为空也记一次检查时间，否则这个条目每次请求都会重打同一个上游。
            users.markFollowChecked(u.id, fo.source, fo.id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, due.length) }, () => worker()));
      return ctx.json(200, { updates, follows: users.listFollows(u.id) });
    }],

    // ---- 我的数据：新一季订阅（issue #49） ----
    ["GET", /^\/api\/me\/subscriptions$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, {
        items: users.listSubscriptions(u.id),
        notices: users.listSubscriptionNotices(u.id),
        unread: users.unreadSubscriptionCount(u.id),
      });
    }],
    ["POST", /^\/api\/me\/subscriptions$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      const id = body && body.id != null ? String(body.id) : "";
      if (!id) throw fail("BAD_INPUT", "缺少剧集 id");
      const source = body.source ? String(body.source) : undefined;
      const d = await catalog.detail(source, id);
      const plan = subscriptionPlan(d);
      if (!plan.key) throw fail("BAD_INPUT", "无法识别剧集");
      const src = String(d.source || source || "");
      users.addSubscription(u.id, {
        source: src,
        key: plan.key,
        anchorId: plan.anchorId,
        title: d.title || (body.title || ""),
        cover: d.cover || (body.cover || ""),
        lastSeason: plan.lastSeason,
        lastSeasonId: plan.lastSeasonId,
      });
      const item = users.listSubscriptions(u.id).find((s) => s.source === src && s.key === plan.key) || null;
      return ctx.json(200, { ok: true, item });
    }],
    ["DELETE", /^\/api\/me\/subscriptions\/([^/]*)\/([^/]+)$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, users.removeSubscription(u.id, decode(ctx.params[0]), decode(ctx.params[1])));
    }],
    // 新季检查与追更检查使用同一套节流：默认 10 分钟、force=1 60 秒冷却、每次最多 20 个。
    ["GET", /^\/api\/me\/subscriptions\/updates$/, async (ctx) => {
      const u = requireUser(ctx);
      const force = ctx.q.get("force") === "1";
      const now = Date.now();
      if (force) {
        const last = subscriptionForceCheckedAt.get(u.id) || 0;
        if (now - last < FORCE_COOLDOWN_MS) {
          const error = fail("RATE_LIMITED", "订阅检查过于频繁，请稍后再试");
          error.retryAfter = Math.ceil((FORCE_COOLDOWN_MS - (now - last)) / 1000);
          throw error;
        }
        subscriptionForceCheckedAt.set(u.id, now);
      }
      const subs = users.listSubscriptions(u.id);
      const due = subs
        .filter((s) => force || !s.lastChecked || now - s.lastChecked >= 10 * 60 * 1000)
        .sort((a, b) => (a.lastChecked || 0) - (b.lastChecked || 0))
        .slice(0, FOLLOW_DUE_MAX);
      const updates = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < due.length) {
          const sub = due[cursor++];
          let d = null;
          try {
            d = await catalog.detail(sub.source || undefined, sub.anchorId || sub.key);
          } catch {
            users.markSubscriptionChecked(u.id, sub.source, sub.key);
            continue;
          }
          const seasons = subscriptionSeasons(d);
          const playable = seasons.filter((s) => s.playable && s.episodes > 0);
          if (!playable.length) {
            users.markSubscriptionChecked(u.id, sub.source, sub.key);
            continue;
          }
          const latest = playable[playable.length - 1];
          if (latest.season > sub.lastSeason) {
            const candidates = playable.filter((s) => s.season > sub.lastSeason).map((s) => ({
              title: d.title || sub.title || "",
              cover: s.cover || d.cover || sub.cover || "",
              season: s.season,
              seasonId: s.id,
              seasonTitle: s.title,
              episodes: s.episodes,
            }));
            const added = users.recordSubscriptionNotices(u.id, sub.source, sub.key, candidates, latest.season, latest.id);
            if (added && added.length) updates.push(...added);
          } else {
            users.markSubscriptionChecked(u.id, sub.source, sub.key);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, due.length) }, () => worker()));
      return ctx.json(200, {
        updates,
        items: users.listSubscriptions(u.id),
        notices: users.listSubscriptionNotices(u.id),
        unread: users.unreadSubscriptionCount(u.id),
      });
    }],
    ["POST", /^\/api\/me\/subscriptions\/read$/, (ctx) => {
      const u = requireUser(ctx);
      users.markSubscriptionNoticesRead(u.id);
      return ctx.json(200, { ok: true, unread: 0 });
    }],

    // ---- 我的数据：偏好设置（播放倍速，跨设备同步） ----
    ["GET", /^\/api\/me\/prefs$/, (ctx) => ctx.json(200, { prefs: users.getPrefs(requireUser(ctx).id) })],
    ["PUT", /^\/api\/me\/prefs$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, { ok: true, prefs: users.setPrefs(u.id, body) });
    }],

    // ---- 猜你喜欢（基于观看历史的推荐；登录用服务端历史，未登录用本地历史兜底） ----
    ["POST", /^\/api\/for-you$/, async (ctx) => {
      if (!recommend) throw fail("NOT_FOUND", "推荐服务未启用");
      const body = parseJsonBody(await readBody(ctx.req));
      const user = currentUser(ctx);
      return ctx.json(200, await recommend.forYou({ user, seeds: body.seeds, audience: body.audience }));
    }],

    // ---- 源管理 ----
    ["GET", /^\/api\/sources$/, ({ json }) => json(200, sources.list())],
    ["POST", /^\/api\/sources\/import$/, async ({ json, req }) => {
      const body = parseJsonBody(await readBody(req));
      const entry = await sources.install({ code: body.code, url: body.url });
      return json(200, {
        ok: true,
        source: { id: entry.id, name: entry.name, version: entry.version },
        sources: sources.list(),
      });
    }],
    ["POST", /^\/api\/sources\/active$/, async ({ json, req }) => {
      const body = parseJsonBody(await readBody(req));
      return json(200, { ok: true, ...sources.setActive(String(body.id || "")) });
    }],
    ["POST", /^\/api\/sources\/check-updates$/, async ({ json, req }) => {
      const body = parseJsonBody(await readBody(req));
      const results = await sources.checkAllUpdates({ force: body.force !== false });
      return json(200, { ok: true, results, sources: sources.list() });
    }],
    ["POST", /^\/api\/sources\/([\w.\-]+)\/check-update$/, async ({ json, params }) => {
      const result = await sources.checkUpdate(params[0], { force: true });
      return json(200, { ok: true, result, sources: sources.list() });
    }],
    ["POST", /^\/api\/sources\/([\w.\-]+)\/auto-update$/, async ({ json, params, req }) => {
      const body = parseJsonBody(await readBody(req));
      return json(200, { ok: true, ...sources.setAutoUpdate(params[0], Boolean(body.enabled)) });
    }],
    ["GET", /^\/api\/sources\/([\w.\-]+)\/log$/, ({ json, params }) =>
      json(200, { id: params[0], log: sources.logs(params[0]) })],
    ["GET", /^\/api\/sources\/([\w.\-]+)\/health$/, async ({ json, params, q }) =>
      json(200, await catalog.health(params[0], { deep: q.get("deep") === "1" }))],
    ["DELETE", /^\/api\/sources\/([\w.\-]+)$/, ({ json, params }) =>
      json(200, { ok: true, ...sources.remove(params[0]) })],

    // ---- 目录 ----
    ["GET", /^\/api\/home$/, async ({ json, q }) =>
      json(200, await catalog.home(q.get("source") || undefined, pageOf(q)))],
    ["GET", /^\/api\/recommend$/, async ({ json, q }) =>
      json(200, await catalog.recommend(pageOf(q), q.get("audience") || "all"))],
    ["GET", /^\/api\/category$/, async ({ json, q }) => {
      const tid = (q.get("tid") || "").trim();
      if (!tid) throw fail("BAD_INPUT", "缺少分类参数");
      let extend = {};
      const rawExtend = q.get("extend");
      if (rawExtend) {
        if (rawExtend.length > 2000) throw fail("BAD_INPUT", "分类筛选参数过长");
        extend = parseJsonBody(rawExtend);
      }
      return json(200, await catalog.category(q.get("source") || undefined, tid, pageOf(q), extend));
    }],
    ["GET", /^\/api\/search$/, async ({ json, q }) => {
      const keyword = (q.get("q") || "").trim();
      if (!keyword || keyword.length > 80) throw fail("BAD_INPUT", "请输入 1–80 字的关键词");
      const page = pageOf(q);
      const source = q.get("source") || "";
      if (source === "__all" || q.get("all") === "1") return json(200, await catalog.searchAll(keyword, page));
      return json(200, await catalog.search(source || undefined, keyword, page));
    }],
    // 播放降级：当前源播放失败时，按剧名到其它源找同一部剧
    ["GET", /^\/api\/play\/fallback$/, async ({ json, q }) => {
      const id = (q.get("id") || "").trim();
      if (!id) throw fail("BAD_INPUT", "缺少剧 id");
      const index = Number(q.get("index") || 0);
      return json(200, await catalog.playFallback(q.get("source") || undefined, {
        id,
        index: Number.isFinite(index) ? index : 0,
      }));
    }],
    ["GET", /^\/api\/detail$/, async ({ json, q }) => {
      const id = (q.get("id") || "").trim();
      if (!id) throw fail("BAD_INPUT", "缺少 id");
      return json(200, await catalog.detail(q.get("source") || undefined, id));
    }],
    ["GET", /^\/api\/play$/, async ({ json, q }) => {
      const id = (q.get("id") || "").trim();
      if (!id) throw fail("BAD_INPUT", "缺少剧集 id");
      return json(200, await catalog.play(q.get("source") || undefined, {
        flag: q.get("flag") || "",
        id,
        // 直连优先：仅第三方 JS 源生效（内置红果必须服务端解密/转码），返回上游直链 + 代理兜底地址。
        direct: q.get("direct") === "1",
        // 客户端声明 HEVC 解码能力后，内置 1080P HEVC 档直接回原片地址，不再强制转码（issue #45）。
        hevc: q.get("hevc") === "1",
      }));
    }],

    // ---- 下载（保存到 NAS：剧集落盘 / 合并长视频 / 直接播放已下载文件）----
    ["GET", /^\/api\/downloads$/, async ({ json }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.list());
    }],
    ["POST", /^\/api\/downloads$/, async ({ req, json }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(201, await downloads.create(parseJsonBody(await readBody(req))));
    }],
    // 保存目录设置必须排在 /:id 之前，否则 "settings" 会被当成任务 id。
    ["GET", /^\/api\/downloads\/settings$/, async ({ json }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, downloads.getSettings());
    }],
    ["POST", /^\/api\/downloads\/settings$/, async ({ req, json }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.setSettings(parseJsonBody(await readBody(req))));
    }],
    // 文件路由必须排在 /:id 之前（否则 "file"/"episodes" 会被当成任务 id）。
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/episodes\/(\d+)$/, async ({ req, res, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return downloads.serveFile(req, res, params[0], params[1]);
    }],
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/file$/, async ({ req, res, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return downloads.serveFile(req, res, params[0], "merged");
    }],
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.get(params[0]));
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/cancel$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.cancel(params[0]));
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/retry$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.retry(params[0]));
    }],
    // 手动生成/刷新已完成任务的媒体库 NFO（Emby / 飞牛）。即使关闭自动生成也可按需调用。
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/nfo$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.generateNfo(params[0]));
    }],
    ["DELETE", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.remove(params[0]));
    }],

    // ---- 媒体 ----
    ["GET", /^\/api\/media$/, async ({ req, res, q }) => {
      const target = q.get("u");
      if (!target) throw fail("BAD_INPUT", "缺少 u");
      await proxyMedia(req, res, { url: target, referer: q.get("r") || "", ua: q.get("ua") || "" });
    }],
    ["GET", /^\/api\/hls$/, async ({ req, res, q }) => {
      const target = q.get("u");
      if (!target) throw fail("BAD_INPUT", "缺少 u");
      // st 是「源自己在上游地址里声明的 token」，会原样带给上游 CDN；
      // at 是本站访问口令，只出现在重写后的本站地址上（上游地址整体作为 u 参数编码，
      // 口令不会进入上游请求），用于让 hls.js 后续的分片/子清单请求也能通过鉴权。
      await proxyHls(req, res, {
        url: target,
        referer: q.get("r") || "",
        token: q.get("st") || "",
        auth: q.get("at") || q.get("token") || "",
        ua: q.get("ua") || "",
      });
    }],

    // ---- 内置红果：服务端解密流 ----
    ["GET", /^\/api\/stream\/(\d{1,30}|v1_[A-Za-z0-9_-]{20,40})$/, async ({ req, res, params, q }) => {
      return serveStream(req, res, params[0], q.get("q") || "auto", q.get("vvc") === "1");
    }],

    // ---- 内置红果：VVC 档位的服务端 HLS 转码（可拖动进度）----
    // 清单里写的是绝对路径分片地址；带访问口令的部署要把 at 一路带到分片请求上，
    // 否则 hls.js 请求分片时没有口令，全部 401。
    ["GET", /^\/api\/tc\/(\d{1,30})\/([^/]+)\/index\.m3u8$/, async ({ req, res, params, url }) => {
      const at = url.searchParams.get("at");
      await serveTranscodePlaylist({
        provider,
        epId: params[0],
        quality: decode(params[1]),
        req,
        res,
        logger: (entry) => console.log(JSON.stringify(entry)),
        authSuffix: at ? "?at=" + encodeURIComponent(at) : "",
        cache: episodeCache,
      });
    }],
    ["GET", /^\/api\/tc\/(\d{1,30})\/([^/]+)\/([^/]+)$/, async ({ req, res, params }) => {
      await serveTranscodeFile({
        epId: params[0],
        quality: decode(params[1]),
        file: decode(params[2]),
        req,
        res,
        logger: (entry) => console.log(JSON.stringify(entry)),
      });
    }],
    // ---- 轻量热更新（OTA）----
    // 只有配置了 UPDATE_REPO / UPDATE_MANIFEST_URL 才有意义；未配置时除 status 外一律 503。
    ["GET", /^\/api\/update$/, ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, updater.status());
    }],
    ["POST", /^\/api\/update\/check$/, async ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, await updater.check({ force: true }));
    }],
    ["POST", /^\/api\/update\/apply$/, ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(202, updater.startApply());
    }],
    ["POST", /^\/api\/update\/upload$/, async ({ req, json }) => {
      if (!updater || typeof updater.startUploadedApply !== "function") throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持上传更新包");
      const raw = await readRawBody(req, MAX_MANIFEST_BYTES + MAX_ARCHIVE_BYTES + 1024 * 1024);
      let form;
      try { form = await new Response(raw, { headers: { "content-type": String(req.headers["content-type"] || "") } }).formData(); }
      catch { throw fail("BAD_INPUT", "上传内容不是有效的 multipart/form-data"); }
      const manifestPart = form.get("manifest");
      const archivePart = form.get("archive");
      const isFile = (part) => part && typeof part !== "string" && typeof part.arrayBuffer === "function" && Number.isFinite(part.size);
      if (!isFile(manifestPart) || !isFile(archivePart)) throw fail("BAD_INPUT", "请同时上传更新清单文件与补丁包文件");
      if (manifestPart.size === 0) throw fail("BAD_INPUT", "更新清单不能为空");
      if (manifestPart.size > MAX_MANIFEST_BYTES) throw fail("TOO_BIG", "更新清单超过大小上限");
      if (archivePart.size === 0) throw fail("BAD_INPUT", "补丁包不能为空");
      if (archivePart.size > MAX_ARCHIVE_BYTES) throw fail("TOO_BIG", "补丁包超过大小上限");
      let manifest;
      try { manifest = JSON.parse(Buffer.from(await manifestPart.arrayBuffer()).toString("utf8").replace(/^\uFEFF/, "")); }
      catch { throw fail("UPDATE_BAD_MANIFEST", "更新清单不是合法 JSON"); }
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw fail("UPDATE_BAD_MANIFEST", "更新清单必须是 JSON 对象");
      // 只接受原始 tar.gz；清单签名/哈希与归档内容仍由 updater.startUploadedApply 校验。
      const archive = Buffer.from(await archivePart.arrayBuffer());
      return json(202, updater.startUploadedApply({ manifest, archive }));
    }],
    ["POST", /^\/api\/update\/settings$/, async ({ req, json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, { ok: true, settings: updater.updateSettings(parseJsonBody(await readBody(req))) });
    }],
    ["POST", /^\/api\/update\/rollback$/, async ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, await updater.rollback());
    }],
    ["POST", /^\/api\/update\/factory-reset$/, async ({ req, json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      const body = parseJsonBody(await readBody(req));
      return json(200, await updater.restoreFactory(body.confirm));
    }],
  ];

  // 访问日志 key：已知 API 用路由表派生的稳定模板（如 /api/tc/:param1/:param2/:param3），
  // 未知 /api/* 与静态错误分别聚合，避免随机 pathname 无限造 key；原始 path 仍在日志 entry 中。
  const accessLogKey = createAccessLogKey(routes);

  async function dispatch(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    const publicCache = publicCacheControl(req, url, token);
    const json = (status, value, extraHeaders) => {
      const headers = publicCache && status === 200 ? { "cache-control": publicCache, ...(extraHeaders || {}) } : extraHeaders;
      return sendJson(res, status, value, headers);
    };
    const ctx = { req, res, url, q: url.searchParams, json, params: [] };

    // 写接口做同源校验：浏览器对跨站 POST/PUT/DELETE 会带 Origin（旧客户端至少带 Referer
    // 或 Sec-Fetch-Site）。所有写接口强制 JSON；命令行客户端仍须持有访问口令。
    if (url.pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      if (url.pathname === "/api/update/upload") requireMultipartContentType(req);
      else requireJsonContentType(req);
      const host = String(req.headers.host || "");
      const origin = String(req.headers.origin || "");
      let originHost = "";
      if (origin) {
        try { originHost = new URL(origin).host; } catch { throw fail("BAD_INPUT", "Origin 无效"); }
        if (!host || originHost !== host) throw fail("PROTECTED", "跨站写请求已被拒绝");
      }
      const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
      if (site === "cross-site") throw fail("PROTECTED", "跨站写请求已被拒绝");
      const referer = String(req.headers.referer || "");
      if (!origin && referer) {
        try { if (new URL(referer).host !== host) throw fail("PROTECTED", "跨站写请求已被拒绝"); } catch (e) { if (e && e.code) throw e; }
      }
    }

    // 口令保护整站：数据接口与页面外壳都要口令，只有 /health（容器健康检查）和界面必需的
    // 静态资源（isPublicAsset：css/js/图标/字体/webmanifest）放行。
    // 未带口令的 GET 给一张登录页，而不是让陌生人拿到界面外壳再一路 401。
    // TOKEN_REQUIRED 是独立业务码：前端据此弹「访问口令」输入框（PWA 无地址栏，只能靠界面填）。
    // 页面文档导航额外接受前端同步的 cookie（见 ACCESS_COOKIE）；API 一律不认 cookie。
    const isPageRequest = !url.pathname.startsWith("/api/") && (req.method === "GET" || req.method === "HEAD");
    const authed = tokenMatches(req, token, url) || (isPageRequest && pageCookieMatches(req, token));
    if (token && url.pathname !== "/health" && !isPublicAsset(url.pathname) && !authed) {
      // 已经出示口令但不对：按 IP 限流，避免登录页被拿来暴力猜口令；没出示过的正常放行去拿登录页。
      if (url.searchParams.get("at") || url.searchParams.get("token") || req.headers.authorization || cookieToken(req)) rateLimit(req);
      if (url.pathname.startsWith("/api/") || !["GET", "HEAD"].includes(req.method)) {
        throw fail("TOKEN_REQUIRED", "服务访问口令不正确");
      }
      return sendLoginPage(req, res, url);
    }

    // 来源 IP 不是身份凭据。未设置访问口令时只允许显式白名单内的无状态公开读接口；
    // 所有写请求、账号/我的数据、源日志/健康检查/管理读与未知 /api 一律拒绝。
    if (!token && url.pathname.startsWith("/api/") && !isPublicApiRead(req.method, url.pathname)) {
      throw fail("PROTECTED", "未设置 TOKEN：仅开放公开浏览与播放；该操作需要访问口令，请设置 TOKEN 环境变量后重试");
    }

    let pathMatched = false;
    const allowed = new Set();
    for (const [method, pattern, handler] of routes) {
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      pathMatched = true;
      if (method === "GET") {
        allowed.add("GET");
        allowed.add("HEAD");
      } else {
        allowed.add(method);
      }
      // HEAD 视作 GET（Node 会自动丢弃响应体）
      if (method !== req.method && !(method === "GET" && req.method === "HEAD")) continue;
      ctx.params = match.slice(1);
      return handler(ctx);
    }
    if (pathMatched) throw badMethod(allowed);
    if (url.pathname.startsWith("/api/")) throw fail("NOT_FOUND", "接口不存在");
    if (!["GET", "HEAD"].includes(req.method)) throw badMethod(["GET", "HEAD"]);
    // 浏览器即使页面已声明 data: 图标仍会固定请求 /favicon.ico，这里用 PWA 图标兜底，避免每次刷新多一条 404。
    if (url.pathname === "/favicon.ico") return serveStatic(req, res, "/icons/icon-192.png");
    return serveStatic(req, res, url.pathname);
  }

  // 供 OTA 安全闸门判断「现在能不能自动重启」：有活跃解密流就不动。
  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    const startedHr = performance.now();
    // 访问日志：只记 API 与失败的静态请求。一个页面几十个静态资源，全记会把日志刷爆，
    // 而 4xx/5xx 的静态请求（缺文件、路径拼错）恰恰是最需要看到的。
    res.on("finish", () => {
      let pathname = req.url || "/";
      try { pathname = new URL(pathname, "http://localhost").pathname; } catch { /* 非法 URL 原样记 */ }
      const isApi = pathname.startsWith("/api/");
      if (isApi || pathname === "/health") {
        httpMetrics.record(normalizeMethod(req.method) + " " + accessLogKey.normalize(pathname, res.statusCode), performance.now() - startedHr, res.statusCode);
      }
      if (!isApi && res.statusCode < 400) return;
      accessLog(accessLogKey(req.method, pathname, res.statusCode), {
        event: "access",
        method: req.method,
        path: pathname,
        status: res.statusCode,
        ms: Date.now() - startedAt,
      });
    });
    // 统一安全响应头（静态页、媒体、流也覆盖）。
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    dispatch(req, res).catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!error || !error.code) {
        let failedPath = req.url || "/";
        try { failedPath = new URL(failedPath, "http://localhost").pathname; } catch { /* 非法 URL 原样记 */ }
        console.error(JSON.stringify({ event: "request_failed", path: failedPath, message: String((error && error.message) || error) }));
      }
      const code = (error && error.code) || "UPSTREAM_ERROR";
      sendJson(
        res,
        statusOf(code),
        { error: publicMessage(error), code },
        headersOf(code, error)
      );
    });
  });
  // 供 OTA 安全闸门判断「现在能不能自动重启」：有活跃解密流就不动。
  if (typeof serveStream.active === "function") server.activeStreams = serveStream.active;
  // 供 OTA 安全闸门统计「有没有下载任务在跑」。
  if (downloads) server.downloads = downloads;
  return server;
}
