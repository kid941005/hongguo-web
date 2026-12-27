import { Readable } from "node:stream";
import { fail } from "./errors.mjs";
import { safeFetch, mediaAllowPrivate } from "./net.mjs";
import { createUpstreamGuard, isRejectStatus, upstreamCooldown } from "./upstream-guard.mjs";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// 浏览器只连本站、服务端转发时，才有机会在上游连续 403/429/5xx 后主动停手。
// 按 origin 分桶：一个图床挂了不能连累另一个 CDN；/api/media 与 /api/hls 共用同一桶。
const UPSTREAM = createUpstreamGuard({ name: "media" });
// 媒体流空闲超时（毫秒）：默认 20 秒；仅用于把“下游背压不应误杀”的行为做成可快速复现的测试，非法值回退默认。
function mediaIdleMs() {
  const raw = process.env.MEDIA_IDLE_TIMEOUT_MS;
  if (raw === undefined || String(raw).trim() === "") return 20000;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 20000;
  return Math.max(50, Math.min(600000, Math.floor(value)));
}
const MEDIA_IDLE_TIMEOUT_MS = mediaIdleMs();

export function mediaGuardStats() {
  return UPSTREAM.stats();
}

function cleanUa(value) {
  return String(value || "").replace(/[\r\n]/g, "").trim().slice(0, 300);
}

function upstreamHeaders(referer, extra) {
  const headers = { "user-agent": UA, ...(extra || {}) };
  if (referer) {
    headers.referer = referer;
    try { headers.origin = new URL(referer).origin; } catch { /* referer 不是合法 URL 就不带 origin */ }
  }
  return headers;
}

// 浏览器习惯用开放式 Range（bytes=0-）要整段，但部分上游 CDN（如西饭的 dj.youlishipin.com）
// 对无上界的 Range 会直接挂起不响应，客户端等到超时变 502。这里统一归一化成有界块，
// 浏览器拿到 content-range 后会自然续发下一段，行为与整段响应一致。
const RANGE_CHUNK = 2 * 1024 * 1024;

function boundRange(value) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(value || "").trim());
  if (!m || m[2]) return value;
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start)) return value;
  return "bytes=" + start + "-" + (start + RANGE_CHUNK - 1);
}

// 图片代理失败时回内置占位图（200）而不是错误码：
// 海报上游 403（如牛牛的图床）经代理变成 502 后，浏览器里是整屏破图 + 控制台一片红；
// 回一张灰底占位图，用户看到的只是「这张海报没有」，页面其余部分照常。
const FALLBACK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320" viewBox="0 0 240 320">' +
  '<rect width="240" height="320" fill="#1b1b22"/>' +
  '<rect x="60" y="130" width="120" height="8" rx="4" fill="#33333d"/>' +
  '<rect x="80" y="152" width="80" height="8" rx="4" fill="#2a2a33"/>' +
  '<text x="120" y="196" font-family="sans-serif" font-size="16" fill="#4a4a57" text-anchor="middle">暂无海报</text>' +
  "</svg>";

const IMAGE_PATH = /\.(?:jpe?g|png|webp|gif|avif|bmp|ico)$/i;

// 只透传「确实是媒体」的 content-type。上游把错误页/登录页/JSON 当视频返回时，
// 原样透传 text/html 会让它在本站同源下被当页面执行（review S4），也把代理变成开放网页代理。
const MEDIA_TYPE =
  /^(?:video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|image\/(?:jpeg|png|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon)|application\/(?:vnd\.apple\.mpegurl|x-mpegurl|octet-stream|mp4|dash\+xml)|text\/plain)$/i;
const ACTIVE_MEDIA_TYPE = /^(?:image\/svg\+xml|text\/html|application\/xhtml\+xml|text\/xml|application\/xml)/i;
const MEDIA_CSP = "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; sandbox";

// 是不是图片请求：先看 Accept（<img> 会带 image/*），再看路径后缀（部分源用无后缀的图床地址）。
function wantsImage(req, url) {
  const accept = String(req.headers.accept || "");
  if (/image\//i.test(accept)) return true;
  try {
    return IMAGE_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function sendFallbackImage(res, reason) {
  const body = Buffer.from(FALLBACK_SVG);
  res.writeHead(200, {
    "content-type": "image/svg+xml; charset=utf-8",
    "content-security-policy": "default-src 'none'; script-src 'none'; object-src 'none'; sandbox",
    "content-length": body.length,
    // 短缓存：上游恢复后一分钟内就能换回真海报，不会一直占位；只进浏览器私有缓存，避免共享缓存投毒。
    "cache-control": "private, max-age=60",
    "access-control-allow-origin": "*",
    "x-media-fallback": String(reason || "error").slice(0, 40),
  });
  res.end(body);
}

// 透传 Range 的视频代理：浏览器只连本站，避免 CORS 与防盗链。
export async function proxyMedia(req, res, { url, referer, ua }) {
  const image = wantsImage(req, url);
  const gate = UPSTREAM.acquire(url, "proxy");
  if (gate.wait) throw upstreamCooldown(gate.wait, "媒体上游");
  // HEAD 必须也用 HEAD 打上游：否则上游返回的 body 没人消费，连接会一直挂到超时。
  const method = req.method === "HEAD" ? "HEAD" : "GET";
  const userAgent = cleanUa(ua);
  const headers = upstreamHeaders(referer, userAgent ? { "user-agent": userAgent } : null);
  if (req.headers.range) headers.range = boundRange(req.headers.range);

  // 客户端断开时中断上游请求/响应体，避免继续下载与占用连接；只在抓取响应头阶段监听，进入流式阶段后换成本地清理。
  const ac = new AbortController();
  const onClientClose = () => { if (!res.writableEnded) ac.abort(); };
  if (typeof res.once === "function") res.once("close", onClientClose);
  const detachClientClose = () => { if (typeof res.off === "function") res.off("close", onClientClose); };
  let upstream;
  try {
    // safeFetch 对每次连接和每次重定向都做 DNS 校验，并把连接固定到已校验的地址。
    upstream = await safeFetch(url, {
      method,
      headers,
      redirect: "follow",
      timeoutMs: 20000,
      signal: ac.signal,
      // 仅当 ALLOW_PRIVATE_MEDIA=1 且目标主机命中 MEDIA_PRIVATE_ALLOWLIST 时放行内网；每一跳重定向都重新判定。
      allowPrivate: mediaAllowPrivate,
      message: "不允许代理内网地址（如确需内网媒体服务器，需同时设置 ALLOW_PRIVATE_MEDIA=1 并把目标主机加入 MEDIA_PRIVATE_ALLOWLIST）",
    });
  } catch (error) {
    detachClientClose();
    // 客户端自己断开触发的中止不是上游故障，不计入熔断并安静结束。
    if (error && error.code === "ABORTED") return;
    UPSTREAM.transient(gate);
    if (error && error.code === "BAD_URL") throw error;
    // 图片请求连不上上游时回占位图，别让整排海报因为一个图床挂掉而全红。
    if (image) return sendFallbackImage(res, "error");
    throw fail(error && error.code === "TIMEOUT" ? "TIMEOUT" : "UPSTREAM", "媒体上游请求失败");
  }
  detachClientClose();
  // 抓响应头期间客户端已断开：不再写响应，并丢弃刚拿到的上游响应体。
  if (ac.signal.aborted || res.destroyed) {
    try { upstream.discard(); } catch { /* 已关闭 */ }
    return;
  }

  // 上游 4xx/5xx（416 除外）不是可透传的媒体内容，直接按代理失败处理，避免浏览器把错误页当视频。
  if (!upstream.ok && upstream.status !== 416) {
    try { upstream.discard(); } catch {}
    if (isRejectStatus(upstream.status)) UPSTREAM.reject(gate, "媒体上游 HTTP " + upstream.status);
    else UPSTREAM.transient(gate);
    if (image) return sendFallbackImage(res, "http-" + upstream.status);
    throw fail("UPSTREAM", "媒体上游返回 HTTP " + upstream.status);
  }
  UPSTREAM.success(gate);

  const out = {};
  for (const key of ["content-length", "accept-ranges", "content-range", "etag", "last-modified"]) {
    const value = upstream.headers.get(key);
    if (value) out[key] = value;
  }
  if (!out["accept-ranges"]) out["accept-ranges"] = "bytes";
  const upstreamType = String(upstream.headers.get("content-type") || "").split(";")[0].trim();
  const isMedia = MEDIA_TYPE.test(upstreamType);
  out["content-type"] = isMedia ? upstream.headers.get("content-type") : "application/octet-stream";
  // 代理 URL 由用户输入决定，上游响应不可信；禁止共享缓存存储，避免缓存投毒/跨用户串内容。
  out["cache-control"] = "private, no-store";
  out["x-content-type-options"] = "nosniff";
  out["content-security-policy"] = MEDIA_CSP;
  if (ACTIVE_MEDIA_TYPE.test(upstreamType)) {
    // SVG/XML 是可执行文档，不能作为本站同源内容返回。
    out["content-type"] = "application/octet-stream";
    out["content-disposition"] = "attachment; filename=\"media.bin\"";
    delete out["access-control-allow-origin"];
  } else if (isMedia) out["access-control-allow-origin"] = "*";
  res.writeHead(upstream.status, out);
  if (req.method === "HEAD" || !upstream.body) return res.end();

  const body = Readable.fromWeb(upstream.body);
  // 上游只回了响应头却不再吐数据时，20 秒空闲就断开，别让连接与播放槽位永久挂住。
  // 空闲只按“上游是否吐数据且下游可接收”计时：下游背压（pipe 因 res.write 返回 false 而 pause）期间暂停计时，
  // 否则慢速客户端/大文件下载会被误判成上游卡死并中途断流。
  let idleTimer = null;
  let paused = false;
  const clearIdle = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };
  const armIdle = () => {
    clearIdle();
    if (paused) return;
    idleTimer = setTimeout(() => { body.destroy(new Error("媒体上游读取超时")); }, MEDIA_IDLE_TIMEOUT_MS);
    if (idleTimer.unref) idleTimer.unref();
  };
  body.on("data", armIdle);
  body.on("pause", () => { paused = true; clearIdle(); });
  body.on("resume", () => { paused = false; armIdle(); });
  body.on("end", () => { clearIdle(); });
  body.on("error", () => {
    clearIdle();
    ac.abort();
    if (!res.destroyed) res.destroy();
  });
  const onResClose = () => {
    clearIdle();
    if (!res.writableEnded) ac.abort();
    body.destroy();
  };
  res.once("close", onResClose);
  armIdle();
  body.pipe(res);
}

// HLS 清单重写：把分片与子清单全部改成本站代理地址。
// 重写出来的本站地址要带上两类凭据，浏览器媒体请求都带不了自定义头：
//   token(st) —— 源自己在上游地址里声明的 token，原样转发给上游；
//   auth(at)  —— 本站访问口令，只出现在本站地址上，用于后续分片请求的鉴权。
//
// 判定子清单不能只看 URL 里有没有 "m3u8"：EXT-X-KEY 的 URI 是密钥、EXT-X-MAP 的 URI 是 init 段，
// 即使地址里带 m3u8 字样也必须当媒体代理。这里按标签语义分三类：
//   manifest —— EXT-X-STREAM-INF 的下一行，一定是子清单
//   media    —— 密钥 / init 段 / fMP4 part / preload hint，一定是二进制
//   auto     —— 其它（EXT-X-MEDIA、I-FRAME-STREAM-INF 等），按路径后缀判断
const MEDIA_URI_TAGS = /^#EXT-X-(?:KEY|SESSION-KEY|MAP|PART|PRELOAD-HINT):/i;

function classifyManifest(abs, hint) {
  if (hint === "manifest") return true;
  if (hint === "media") return false;
  try {
    return /\.m3u8?$/i.test(new URL(abs).pathname);
  } catch {
    return false;
  }
}

export async function proxyHls(req, res, { url, referer, token, ua, auth = "" }) {
  const userAgent = cleanUa(ua);
  const gate = UPSTREAM.acquire(url, "proxy");
  if (gate.wait) throw upstreamCooldown(gate.wait, "媒体上游");
  // 客户端断开时中断清单请求/正文读取，避免无人接收时还占着上游连接。
  const ac = new AbortController();
  const onClientClose = () => { if (!res.writableEnded) ac.abort(); };
  if (typeof res.once === "function") res.once("close", onClientClose);
  const detachClientClose = () => { if (typeof res.off === "function") res.off("close", onClientClose); };
  let upstream;
  try {
    upstream = await safeFetch(url, {
      headers: upstreamHeaders(referer, userAgent ? { "user-agent": userAgent } : null),
      redirect: "follow",
      timeoutMs: 15000,
      signal: ac.signal,
      allowPrivate: mediaAllowPrivate,
      message: "不允许代理内网地址（如确需内网媒体服务器，需同时设置 ALLOW_PRIVATE_MEDIA=1 并把目标主机加入 MEDIA_PRIVATE_ALLOWLIST）",
    });
  } catch (error) {
    detachClientClose();
    if (error && error.code === "ABORTED") return;
    UPSTREAM.transient(gate);
    if (error && error.code === "BAD_URL") throw error;
    throw fail(error && error.code === "TIMEOUT" ? "TIMEOUT" : "UPSTREAM", "清单拉取失败");
  }
  if (ac.signal.aborted || res.destroyed) {
    detachClientClose();
    try { upstream.discard(); } catch { /* 已关闭 */ }
    return;
  }
  if (!upstream.ok) {
    detachClientClose();
    upstream.discard();
    if (isRejectStatus(upstream.status)) UPSTREAM.reject(gate, "清单上游 HTTP " + upstream.status);
    else UPSTREAM.transient(gate);
    throw fail("UPSTREAM", "清单拉取失败: HTTP " + upstream.status);
  }

  const base = upstream.url || url;
  let text;
  try {
    text = await upstream.text();
  } catch (error) {
    detachClientClose();
    if (error && error.code === "ABORTED") return;
    UPSTREAM.transient(gate);
    throw fail("UPSTREAM", "清单读取失败");
  }
  detachClientClose();
  // 上游把错误页（HTML/JSON）当清单返回时直接报错，别重写后喂给播放器。
  if (!/^\uFEFF?\s*#EXTM3U/.test(text)) {
    UPSTREAM.reject(gate, "上游返回的不是 HLS 清单");
    throw fail("UPSTREAM", "上游返回的不是 HLS 清单");
  }
  UPSTREAM.success(gate);

  // auth 是本站的访问口令（at），只写回本站代理地址，不会进入上游 target（u 是编码后的整条上游地址）。
  const suffix =
    (referer ? "&r=" + encodeURIComponent(referer) : "") +
    (token ? "&st=" + encodeURIComponent(token) : "") +
    (auth ? "&at=" + encodeURIComponent(auth) : "") +
    (userAgent ? "&ua=" + encodeURIComponent(userAgent) : "");
  const rewrite = (raw, hint) => {
    let abs;
    try {
      abs = new URL(raw, base).toString();
    } catch {
      return raw;
    }
    return (classifyManifest(abs, hint) ? "/api/hls?u=" : "/api/media?u=") + encodeURIComponent(abs) + suffix;
  };

  let expectVariant = false;
  const rewritten = text
    .split(/\r\n|\n|\r/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        // 变体清单的 URI 在 EXT-X-STREAM-INF 的下一行，这里只做标记。
        expectVariant = /^#EXT-X-STREAM-INF:/i.test(trimmed);
        const hint = MEDIA_URI_TAGS.test(trimmed) ? "media" : "auto";
        if (trimmed.indexOf('URI="') === -1) return line;
        return line.replace(/URI="([^"]*)"/g, (_m, u) => 'URI="' + rewrite(u, hint) + '"');
      }
      const hint = expectVariant ? "manifest" : "auto";
      expectVariant = false;
      return rewrite(trimmed, hint);
    })
    .join("\n");

  res.writeHead(200, {
    "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  });
  res.end(rewritten);
}
