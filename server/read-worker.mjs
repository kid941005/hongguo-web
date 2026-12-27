// 边缘只读 worker：通过 Node cluster 与其他 read worker 共享公共监听端口。
//  - 有效鉴权的 GET/HEAD 目录查询（home/category/recommend/detail/search）在本进程本地响应，
//    不经过任何公共代理，因此目录读可随 worker 数横向吃满多核。
//  - 其余请求（/health、未授权读、写接口、媒体流、转码、静态页、下载、OTA 等）由本进程转发到
//    内部 backend（HG_BACKEND_PORT），完整单实例语义仍只由 backend 承担。
//  - 不打开 SQLite、不创建下载任务、不启动 OTA/监控/自动更新/预热。
// 由 server/cluster.mjs 在 WEB_CONCURRENCY>1 时启动。
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { provider } from "./provider.mjs";
import { SourceManager } from "./sources/manager.mjs";
import { createCatalog } from "./catalog.mjs";
import { createServer } from "./http.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const PORT = Number(process.env.PORT || 0);
const HOST = process.env.HOST || "0.0.0.0";
const BACKEND_PORT = Number(process.env.HG_BACKEND_PORT || 0);
const TOKEN = process.env.TOKEN || "";
const BUILTIN_DIR = process.env.SOURCES_DIR || path.join(ROOT, "sources", "builtin");
const READ_PATHS = new Set(["/api/home", "/api/category", "/api/recommend", "/api/detail", "/api/search"]);
let version = process.env.HG_VERSION || process.env.APP_VERSION || "";
if (!version || version === "dev") {
  try { version = String(JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || "0.0.0"); }
  catch { version = "0.0.0"; }
}
const cacheDir = process.env.CATALOG_CACHE_DIR === "0"
  ? ""
  : (process.env.CATALOG_CACHE_DIR || path.join(DATA_DIR, "catalog-cache"));
const sources = new SourceManager({ builtinDir: BUILTIN_DIR, dataDir: DATA_DIR });
const catalog = createCatalog({
  provider,
  sources,
  cacheDir,
  version,
  cacheOptions: {
    maxEntries: Number(process.env.CATALOG_CACHE_MAX_ENTRIES || 512) || 512,
    maxBytes: Number(process.env.CATALOG_CACHE_MAX_BYTES || 32 * 1024 * 1024) || 32 * 1024 * 1024,
    maxEntryBytes: Number(process.env.CATALOG_CACHE_MAX_ENTRY_BYTES || 256 * 1024) || 256 * 1024,
  },
});
// 本地目录处理器：只负责目录读路由；不直接监听端口，由 edge server 在本进程内调用。
const localServer = createServer({
  provider,
  sources,
  catalog,
  webDir: path.join(ROOT, "web"),
  token: TOKEN,
  version,
  maxStreams: 1,
});
function log(event, extra) {
  try { console.log(JSON.stringify({ event, ...(extra || {}) })); } catch { /* 日志失败不影响服务 */ }
}
function sendToPrimary(message) {
  try {
    if (typeof process.send === "function" && process.connected) process.send(message);
  } catch { /* 主进程退出中，忽略 */ }
}
function bearerMatches(req, url) {
  if (!TOKEN) return true;
  const expected = Buffer.from("Bearer " + TOKEN);
  const candidates = [String(req.headers.authorization || "")];
  const qt = url.searchParams.get("at") || url.searchParams.get("token");
  if (qt) candidates.push("Bearer " + qt);
  return candidates.some((value) => {
    const actual = Buffer.from(value);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}
function sendUnavailable(res) {
  if (res.headersSent) { res.destroy(); return; }
  const body = JSON.stringify({ error: "服务正在重启，请稍后重试", code: "UPSTREAM_ERROR" });
  res.writeHead(503, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "retry-after": "2",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-connection", "proxy-authenticate",
  "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
]);
// 内部信任头：只能由边缘副本根据真实 socket 对端重新生成；客户端自带的同名头一律先剥离。
const INTERNAL_EDGE_HEADERS = ["x-hg-client-ip", "x-hg-edge-token", "x-hg-edge-peer"];
function normalizePeer(value) {
  let peer = String(value || "").trim();
  if (peer.startsWith("[") && peer.includes("]")) peer = peer.slice(1, peer.indexOf("]"));
  if (/^::ffff:/i.test(peer)) peer = peer.slice(7);
  return peer;
}
function buildEdgeHeaders(req, edgeToken = process.env.HG_EDGE_TOKEN || "") {
  const headers = { ...req.headers };
  const connectionTokens = String(headers.connection || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  for (const name of HOP_BY_HOP) delete headers[name];
  for (const name of connectionTokens) delete headers[name];
  // 客户端伪造的 x-hg-edge-peer / x-hg-edge-token / x-hg-client-ip 全部丢弃，随后只写入边缘真实观察值。
  for (const name of INTERNAL_EDGE_HEADERS) delete headers[name];
  const peer = normalizePeer(req.socket && req.socket.remoteAddress);
  if (peer) {
    // 保留客户端/反代原始 X-Forwarded-For 链并追加边缘看到的真实 socket 对端，绝不覆盖原始链。
    const originalXff = String(headers["x-forwarded-for"] || "").trim();
    headers["x-forwarded-for"] = originalXff ? originalXff + ", " + peer : peer;
    headers["x-hg-edge-peer"] = peer;
    if (edgeToken) {
      headers["x-hg-edge-token"] = edgeToken;
      // 兼容尚未迁移的旧后端；新后端只信 x-hg-edge-peer + 原始 XFF（经 TRUST_PROXY/TRUSTED_PROXIES 解析）。
      headers["x-hg-client-ip"] = peer;
    }
  }
  return headers;
}
function forwardToBackend(req, res, pathname) {
  if (!BACKEND_PORT) { sendUnavailable(res); return; }
  const headers = buildEdgeHeaders(req);
  const method = String(req.method || "GET").toUpperCase();
  const upstream = http.request({
    host: "127.0.0.1",
    port: BACKEND_PORT,
    path: req.url,
    method: req.method,
    headers,
  }, (ures) => {
    const status = ures.statusCode || 502;
    res.writeHead(status, ures.headers);
    let notified = false;
    const notify = () => {
      if (notified) return;
      notified = true;
      // 后端成功清缓存 → 通知 primary 广播所有只读副本清本地内存。
      if (status === 200 && method === "POST" && pathname === "/api/cache/clear") {
        sendToPrimary({ type: "cache-cleared" });
      } else if (status >= 200 && status < 300 && method !== "GET" && method !== "HEAD" && pathname.startsWith("/api/sources")) {
        // 源管理写成功 → 通知 primary 立即广播重载（后台文件变化仍由 primary 目录观察兜底）。
        sendToPrimary({ type: "sources-changed" });
      }
    };
    ures.on("end", notify);
    ures.on("close", () => { if (ures.complete) notify(); });
    ures.on("error", () => { if (!res.headersSent) sendUnavailable(res); else res.destroy(); });
    ures.pipe(res);
  });
  upstream.setTimeout(65000, () => upstream.destroy(new Error("upstream_timeout")));
  upstream.on("error", () => {
    if (!res.headersSent) sendUnavailable(res);
    else res.destroy();
  });
  res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
}

let inflight = 0;
const inflightResponses = new Set();
let drainCheck = null;
let closing = false;
function trackRequest(req, res) {
  inflight += 1;
  inflightResponses.add(res);
  let done = false;
  const onDone = () => {
    if (done) return;
    done = true;
    inflight -= 1;
    inflightResponses.delete(res);
    if (!closing) return;
    // 在途请求完成后连接变为空闲：只关闭空闲连接，让 server.close 能尽快自然完成。
    try { server.closeIdleConnections && server.closeIdleConnections(); } catch {}
    if (drainCheck) drainCheck();
  };
  res.once("finish", onDone);
  res.once("close", onDone);
}
const server = http.createServer((req, res) => {
  trackRequest(req, res);
  let url;
  try { url = new URL(req.url || "/", "http://localhost"); } catch { forwardToBackend(req, res, ""); return; }
  const method = String(req.method || "GET").toUpperCase();
  const localRead = (method === "GET" || method === "HEAD") && READ_PATHS.has(url.pathname) && bearerMatches(req, url);
  if (localRead) {
    // createServer 已挂载完整请求监听器（安全头/指标/访问日志/错误层）；未监听时直接派发。
    localServer.emit("request", req, res);
    return;
  }
  forwardToBackend(req, res, url.pathname);
});
server.on("clientError", (_error, socket) => { try { socket.destroy(); } catch { /* 已关闭 */ } });
server.on("error", (error) => {
  log("read_worker_listen_failed", { message: String((error && error.message) || error) });
  process.exit(1);
});
// 在 cluster worker 中，多个 read worker 对同一 PORT/HOST 调用 listen 会共享 primary 创建的监听 handle。
server.listen(PORT, HOST, () => {
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : PORT;
  log("read_worker_listening", { port, host: HOST, pid: process.pid, version, backendPort: BACKEND_PORT });
  sendToPrimary({ type: "read-ready", pid: process.pid, port });
});
// 优雅关停：停止接收新连接 → 只关闭空闲连接 → 等待在途 HTTP 请求排空；
// 达到有界超时（HG_READ_SHUTDOWN_TIMEOUT_MS / HG_SHUTDOWN_TIMEOUT_MS，默认 5s）后强制关闭剩余连接并 flushCache 退出 0。
const READ_SHUTDOWN_TIMEOUT_MS = (() => {
  const raw = process.env.HG_READ_SHUTDOWN_TIMEOUT_MS || process.env.HG_SHUTDOWN_TIMEOUT_MS;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : 5000;
})();
let serverClosed = false;
let shutdownPromise = null;
function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  closing = true;
  log("read_worker_shutdown", { signal, inflight, timeoutMs: READ_SHUTDOWN_TIMEOUT_MS });
  shutdownPromise = new Promise((resolve) => {
    let finished = false;
    let forceTimer = null;
    const finish = (forced) => {
      if (finished) return;
      finished = true;
      if (forceTimer) clearTimeout(forceTimer);
      if (forced) {
        log("read_worker_shutdown_forced", { signal, inflight });
        for (const res of inflightResponses) { try { res.destroy(); } catch {} }
        try { server.closeAllConnections && server.closeAllConnections(); } catch {}
      }
      Promise.resolve(catalog.flushCache ? catalog.flushCache() : null)
        .catch(() => {})
        .finally(() => { resolve(); process.exit(0); });
    };
    const maybeDrained = () => {
      if (finished) return;
      if (inflight === 0 && serverClosed) finish(false);
    };
    drainCheck = maybeDrained;
    forceTimer = setTimeout(() => finish(true), READ_SHUTDOWN_TIMEOUT_MS);
    if (forceTimer.unref) forceTimer.unref();
    try {
      server.close(() => { serverClosed = true; maybeDrained(); });
    } catch { serverClosed = true; }
    if (!server.listening) serverClosed = true;
    try { server.closeIdleConnections && server.closeIdleConnections(); } catch {}
    maybeDrained();
  });
  return shutdownPromise;
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "shutdown") { shutdown(String(message.reason || "cluster_shutdown")); return; }
  if (message.type === "clear-cache") {
    try {
      // 每个只读副本拥有独立缓存子目录；必须同时清内存与自己的磁盘分片，推进 catalogEpoch，
      // 防止清缓存前已发起的上游请求在广播后落盘，下一次重启又读到旧数据。
      const catalogCleared = catalog.clearCache ? catalog.clearCache() : null;
      const providerCleared = typeof provider.clearCache === "function" ? provider.clearCache() : null;
      log("read_worker_cache_cleared", { catalog: catalogCleared, provider: providerCleared });
    } catch (error) {
      log("read_worker_cache_clear_failed", { message: String((error && error.message) || error) });
    }
    return;
  }
  if (message.type === "reload-sources") {
    try {
      sources.reload();
      // 源变化同样失效本副本的磁盘分片（旧源指纹键虽不会命中，但避免无主旧条目占容量）。
      const catalogCleared = catalog.clearCache ? catalog.clearCache() : null;
      const providerCleared = typeof provider.clearCache === "function" ? provider.clearCache() : null;
      log("read_worker_sources_reloaded", { catalog: catalogCleared, provider: providerCleared });
    } catch (error) {
      log("read_worker_sources_reload_failed", { message: String((error && error.message) || error) });
    }
  }
});
process.on("uncaughtException", (error) => {
  log("read_worker_uncaught", { message: String((error && error.message) || error) });
  process.exit(1);
});
