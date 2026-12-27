// 集群测试替身 worker：不联网、不碰真实数据；按 HG_ROLE 模拟 backend / read 两种契约。
//  - backend：内部端口完整数据面（鉴权、健康、目录读、指标、清缓存、源导入）。
//  - read：通过 Node cluster 共享公共端口，仅本地响应有效鉴权的 GET/HEAD /api/home；
//    其余请求转发到 HG_BACKEND_PORT，并在后端成功响应后通过 IPC 上报 cache-cleared / sources-changed。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const role = process.env.HG_ROLE || "backend";
const port = Number(process.env.PORT || 0);
const host = process.env.HOST || "127.0.0.1";
const backendPort = Number(process.env.HG_BACKEND_PORT || 0);
const dataDir = process.env.DATA_DIR || "";
const token = process.env.TOKEN || "";
const state = { role, pid: process.pid, cleared: 0, reloaded: 0, home: 0, clearAt: null, reloadAt: null };
function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(body);
}
function sendToPrimary(message) {
  try { if (typeof process.send === "function" && process.connected) process.send(message); } catch {}
}
function authorized(req, url) {
  if (!token) return true;
  const expected = "Bearer " + token;
  if (String(req.headers.authorization || "") === expected) return true;
  const qt = url.searchParams.get("at") || url.searchParams.get("token");
  return Boolean(qt) && "Bearer " + qt === expected;
}
function proxy(req, res, pathname) {
  if (!backendPort) return json(res, 503, { error: "backend unavailable", code: "UPSTREAM_ERROR" });
  const headers = { ...req.headers };
  const connectionTokens = String(headers.connection || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  for (const name of ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) delete headers[name];
  for (const name of connectionTokens) delete headers[name];
  // 与真实 read-worker 相同的新边缘协议：剥离客户端伪造的内部头，按真实 socket 对端重写并追加 XFF。
  for (const name of ["x-hg-client-ip", "x-hg-edge-token", "x-hg-edge-peer"]) delete headers[name];
  let peer = String((req.socket && req.socket.remoteAddress) || "").trim();
  if (peer.startsWith("[") && peer.includes("]")) peer = peer.slice(1, peer.indexOf("]"));
  if (/^::ffff:/i.test(peer)) peer = peer.slice(7);
  if (peer) {
    const originalXff = String(headers["x-forwarded-for"] || "").trim();
    headers["x-forwarded-for"] = originalXff ? originalXff + ", " + peer : peer;
    headers["x-hg-edge-peer"] = peer;
    if (process.env.HG_EDGE_TOKEN) {
      headers["x-hg-edge-token"] = process.env.HG_EDGE_TOKEN;
      headers["x-hg-client-ip"] = peer;
    }
  }
  const method = String(req.method || "GET").toUpperCase();
  const upstream = http.request({ host: "127.0.0.1", port: backendPort, path: req.url, method: req.method, headers }, (ures) => {
    const status = ures.statusCode || 502;
    res.writeHead(status, ures.headers);
    let notified = false;
    const notify = () => {
      if (notified) return;
      notified = true;
      if (status === 200 && method === "POST" && pathname === "/api/cache/clear") sendToPrimary({ type: "cache-cleared" });
      else if (status >= 200 && status < 300 && method !== "GET" && method !== "HEAD" && pathname.startsWith("/api/sources")) sendToPrimary({ type: "sources-changed" });
    };
    ures.on("end", notify);
    ures.on("close", () => { if (ures.complete) notify(); });
    ures.pipe(res);
  });
  upstream.on("error", () => { if (!res.headersSent) json(res, 503, { error: "backend unavailable", code: "UPSTREAM_ERROR" }); else res.destroy(); });
  res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
  req.pipe(upstream);
}
let inflight = 0;
const inflightResponses = new Set();
let closing = false;
const server = http.createServer((req, res) => {
  inflight += 1;
  inflightResponses.add(res);
  let done = false;
  const onDone = () => {
    if (done) return;
    done = true;
    inflight -= 1;
    inflightResponses.delete(res);
    if (closing) try { server.closeIdleConnections && server.closeIdleConnections(); } catch {}
  };
  res.once("finish", onDone);
  res.once("close", onDone);
  const url = new URL(req.url || "/", "http://localhost");
  const method = String(req.method || "GET").toUpperCase();
  const pathname = url.pathname;
  if (role === "read") {
    // 有效鉴权的目录读本地响应；其余（含 /health、未授权读、写、指标）全部转发内部 backend。
    if ((method === "GET" || method === "HEAD") && pathname === "/api/home" && authorized(req, url)) {
      state.home += 1;
      return json(res, 200, { ...state, at: Date.now() });
    }
    return proxy(req, res, pathname);
  }
  if (pathname === "/health") return json(res, 200, { ok: true, version: "fixture-1" });
  if (token && req.headers.authorization !== "Bearer " + token) {
    return json(res, 401, { error: "bad token", code: "TOKEN_REQUIRED" });
  }
  if (pathname === "/api/home" && (method === "GET" || method === "HEAD")) {
    state.home += 1;
    return json(res, 200, { ...state, at: Date.now() });
  }
  if (pathname === "/api/cache/clear" && method === "POST") {
    if (url.searchParams.get("fail") === "1") return json(res, 500, { error: "forced failure", code: "UPSTREAM_ERROR" });
    return json(res, 200, { ok: true, cleared: { backend: true } });
  }
  if (pathname === "/api/sources/import" && method === "POST") {
    try {
      fs.mkdirSync(path.join(dataDir, "sources"), { recursive: true });
      fs.writeFileSync(path.join(dataDir, "sources", "extra.js"), "// fixture source " + Date.now() + "\n");
      return json(res, 200, { ok: true });
    } catch (error) { return json(res, 500, { error: String(error.message || error), code: "INTERNAL_ERROR" }); }
  }
  if (pathname === "/api/metrics" && method === "GET") return json(res, 200, { role: "backend", pid: process.pid, home: state.home });
  return json(res, 404, { error: "not found", code: "NOT_FOUND" });
});
server.listen(port, host, () => {
  const addr = server.address();
  console.log(JSON.stringify({ event: "fixture_worker_listening", role, host, port: addr && typeof addr === "object" ? addr.port : port, pid: process.pid }));
  if (role === "read") sendToPrimary({ type: "read-ready", pid: process.pid, port: addr && typeof addr === "object" ? addr.port : port });
});
process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "clear-cache") { state.cleared += 1; state.clearAt = Date.now(); }
  if (message.type === "reload-sources") { state.reloaded += 1; state.reloadAt = Date.now(); }
  if (message.type === "shutdown") shutdown();
});
let shutdownPromise = null;
function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  closing = true;
  const timeoutMs = Number(process.env.HG_READ_SHUTDOWN_TIMEOUT_MS || process.env.HG_SHUTDOWN_TIMEOUT_MS) > 0 ? Number(process.env.HG_READ_SHUTDOWN_TIMEOUT_MS || process.env.HG_SHUTDOWN_TIMEOUT_MS) : 2000;
  shutdownPromise = new Promise((resolve) => {
    let finished = false;
    let serverClosed = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { for (const res of inflightResponses) res.destroy(); } catch {}
      try { server.closeAllConnections && server.closeAllConnections(); } catch {}
      resolve();
      process.exit(0);
    };
    const maybe = () => { if (inflight === 0 && serverClosed) finish(); };
    const timer = setTimeout(finish, timeoutMs);
    if (timer.unref) timer.unref();
    try { server.close(() => { serverClosed = true; maybe(); }); } catch { serverClosed = true; }
    try { server.closeIdleConnections && server.closeIdleConnections(); } catch {}
    maybe();
  });
  return shutdownPromise;
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
