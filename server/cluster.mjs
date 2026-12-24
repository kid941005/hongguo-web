// 可选的只读副本多进程模式（WEB_CONCURRENCY>1）。
//
// 架构：原生 cluster 共享公共端口，避免主进程成为单核 HTTP 代理瓶颈。
//  - 主进程：只做进程编排、健康检查、源目录观察与广播，不再代理任何 HTTP 请求。
//  - backend worker × 1：完整单实例（媒体、转码、下载、账号、源管理、OTA、监控、预热全部唯一），
//    只监听 127.0.0.1 的内部端口，不直接对外。
//  - read worker × WEB_CONCURRENCY：各自监听公共端口（Node cluster 共享 handle，由内核/Node 原生分发连接），
//    有效鉴权的 GET/HEAD 目录查询本地响应；其余路由（健康检查、写接口、媒体、静态页、未授权读等）
//    由该边缘 worker 转发到内部 backend。这样目录读不再经过任何公共单核代理，写/媒体仍只落在后端。
//  - read worker 不打开 SQLite、不写下载/源/OTA 状态、不跑定时任务；MAX_STREAMS/转码/下载并发、
//    登录限流、HLS 任务亲和、SQLite 单写、OTA 安全闸门保持原语义。
import http from "node:http";
import net from "node:net";
import path from "node:path";
import fs from "node:fs";
import cluster from "node:cluster";
import { randomBytes } from "node:crypto";
import { pruneCatalogCachePartitions } from "./catalog-cache.mjs";

function log(event, extra) {
  try { console.log(JSON.stringify({ event, ...(extra || {}) })); } catch { /* 日志失败不影响服务 */ }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
function healthGet(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 1500, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { if (body.length < 65536) body += chunk; });
      res.on("end", () => {
        if (res.statusCode !== 200) return resolve(null);
        try { const json = JSON.parse(body); resolve(json && json.ok ? json : null); } catch { resolve(null); }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runCluster({ root, dataDir, concurrency, workerExec = "" }) {
  const env = process.env;
  // 边缘 → 内部 backend 的可信客户端 IP 传递密钥：每次集群启动随机生成，只通过子进程环境变量下发，
  // 外部请求无法伪造内部头绕过按 IP 限流（read-worker 会用真实 socket 对端覆盖该头）。
  const edgeToken = randomBytes(24).toString("hex");
  // 统一使用 Node cluster 原生 round-robin：Linux 默认即 RR；Windows 默认 SCHED_NONE 会把共享 handle 的连接几乎全交给一个 worker，必须显式指定。
  cluster.schedulingPolicy = cluster.SCHED_RR;
  // 仅测试注入：用轻量替身 worker 验证共享端口路由/故障切换/广播，不需要真实外部源。
  if (workerExec) cluster.setupPrimary({ exec: path.resolve(workerExec), args: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const publicPort = Number(env.PORT || 8787);
  const publicHost = env.HOST || "0.0.0.0";
  // WEB_CONCURRENCY = 对外只读边缘 worker 数；另有 1 个内部 backend 进程。
  const readCount = Math.max(1, Math.floor(Number(concurrency) || 1));
  const backendPort = await freePort();
  // 持久目录缓存按进程分片：每个 worker 只读写自己的子目录，避免多进程共用单索引导致
  // 条目互相不可见/误删、启动清理临时文件误伤在写进程，以及 clear 后被其它进程写回旧数据。
  // 用户配置的是集群总预算，这里按 backend + 只读副本数均分，保证磁盘总量仍受上限约束。
  const cacheDisabled = env.CATALOG_CACHE_DIR === "0";
  const cacheRoot = path.resolve(env.CATALOG_CACHE_DIR || path.join(dataDir, "catalog-cache"));
  const cacheParts = readCount + 1;
  const positiveInt = (value, fallback) => {
    const n = Math.floor(Number(value || fallback));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const totalCacheEntries = positiveInt(env.CATALOG_CACHE_MAX_ENTRIES, 512);
  const totalCacheBytes = positiveInt(env.CATALOG_CACHE_MAX_BYTES, 32 * 1024 * 1024);
  const totalCacheEntryBytes = positiveInt(env.CATALOG_CACHE_MAX_ENTRY_BYTES, 256 * 1024);
  function cacheEnvFor(partition) {
    if (cacheDisabled) return { CATALOG_CACHE_DIR: "0" };
    const maxBytes = Math.max(1, Math.floor(totalCacheBytes / cacheParts));
    return {
      CATALOG_CACHE_DIR: path.join(cacheRoot, partition),
      CATALOG_CACHE_MAX_ENTRIES: String(Math.max(1, Math.floor(totalCacheEntries / cacheParts))),
      CATALOG_CACHE_MAX_BYTES: String(maxBytes),
      CATALOG_CACHE_MAX_ENTRY_BYTES: String(Math.min(totalCacheEntryBytes, maxBytes)),
    };
  }
  if (!cacheDisabled) {
    // 分片数与 WEB_CONCURRENCY 绑定：清理不再属于当前拓扑的旧分片/单进程遗留根级缓存文件，
    // 避免缩容或切回单进程后旧分片长期占盘、脱离总预算。
    const keepPartitions = ["backend", ...Array.from({ length: readCount }, (_, slot) => "read-" + slot)];
    const pruned = pruneCatalogCachePartitions(cacheRoot, keepPartitions);
    if (pruned.dirs || pruned.files) log("cluster_cache_pruned", pruned);
  }

  const roles = new Map(); // worker.id -> { role, slot, gen }
  const readers = new Map(); // slot -> worker
  const readerReady = new Set(); // slot
  let backendWorker = null;
  let backendReady = false;
  let generation = 0;
  let booting = false;
  let stopping = false;
  let backendVersion = "";
  let bootTimer = null;
  let announcedListening = false;

  function workerEnv(role, port, host, extra = {}) {
    return {
      ...env,
      HG_ROLE: role,
      HG_CLUSTER: "1",
      HG_EDGE_TOKEN: edgeToken,
      PORT: String(port),
      HOST: host,
      ...extra,
    };
  }
  function spawnBackend(gen) {
    const worker = cluster.fork(workerEnv("backend", backendPort, "127.0.0.1", { HG_VERSION: backendVersion || "", ...cacheEnvFor("backend") }));
    roles.set(worker.id, { role: "backend", gen });
    backendWorker = worker;
    log("cluster_backend_spawned", { pid: worker.process.pid, port: backendPort, generation: gen });
    return worker;
  }
  function spawnReader(slot, gen, appRoot, version) {
    const extra = {
      HG_APP_ROOT: appRoot,
      HG_VERSION: version || "",
      HG_BACKEND_PORT: String(backendPort),
      ...cacheEnvFor("read-" + slot),
    };
    if (appRoot !== root && !env.SOURCES_DIR) extra.SOURCES_DIR = path.join(root, "sources", "builtin");
    // PORT/HOST 是公共监听地址；多个 read worker 通过 Node cluster 共享该监听 handle。
    const worker = cluster.fork(workerEnv("read", publicPort, publicHost, extra));
    roles.set(worker.id, { role: "read", slot, gen });
    readers.set(slot, worker);
    readerReady.delete(slot);
    log("cluster_reader_spawned", { pid: worker.process.pid, port: publicPort, slot, generation: gen });
    return worker;
  }
  function stopWorker(worker, reason) {
    if (!worker) return;
    try { worker.send({ type: "shutdown", reason }); } catch { /* IPC 可能已断开 */ }
    try { worker.process && worker.process.kill("SIGTERM"); } catch { /* 已退出 */ }
  }
  function stopAllReaders(reason) {
    for (const worker of readers.values()) stopWorker(worker, reason);
    readers.clear();
    readerReady.clear();
  }
  function broadcastReaders(message) {
    let sent = 0;
    for (const worker of readers.values()) {
      if (!worker.isConnected()) continue;
      try { worker.send(message); sent += 1; } catch { /* 正在退出的副本跳过 */ }
    }
    return sent;
  }
  // 后端源目录/配置变化（导入、删除、切换、自动更新）→ 通知只读副本重载并失效目录缓存。
  // 主进程直接观察共享数据目录的 stat 签名，因此后台自动更新也能覆盖，无需逐路由拦截。
  function sourcesSignature() {
    try {
      const parts = [];
      try { const st = fs.statSync(path.join(dataDir, "config.json")); parts.push("config:" + st.size + ":" + st.mtimeMs); } catch {}
      const dir = path.join(dataDir, "sources");
      let names = [];
      try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".js")).sort(); } catch {}
      for (const name of names) {
        try { const st = fs.statSync(path.join(dir, name)); parts.push(name + ":" + st.size + ":" + st.mtimeMs); } catch {}
      }
      return parts.join("|");
    } catch { return ""; }
  }
  let lastSourcesSignature = null; // null=尚未初始化；空字符串是合法的「无用户源」签名，不能当未初始化。
  function watchSources() {
    if (stopping || !backendReady) return;
    const signature = sourcesSignature();
    if (lastSourcesSignature === null) { lastSourcesSignature = signature; return; }
    if (signature !== lastSourcesSignature) {
      lastSourcesSignature = signature;
      const sent = broadcastReaders({ type: "reload-sources" });
      log("cluster_sources_changed", { readers: sent });
    }
  }
  function currentAppRoot() {
    const factoryDir = String(env.UPDATE_FACTORY_DIR || "").trim();
    const runtimeDir = path.resolve(env.UPDATE_RUNTIME_DIR || path.join(dataDir, "runtime"));
    return factoryDir && fs.existsSync(path.join(factoryDir, "factory-meta.json")) ? runtimeDir : root;
  }

  async function runBoot() {
    if (stopping) return;
    const gen = ++generation;
    backendReady = false;
    readerReady.clear();
    const backend = spawnBackend(gen);
    let health = null;
    const deadline = Date.now() + 90000;
    while (!stopping && Date.now() < deadline && backendWorker === backend && backend.isConnected()) {
      health = await healthGet(backendPort);
      if (health) break;
      await sleep(120);
    }
    if (stopping || !health || backendWorker !== backend) {
      if (!stopping && backendWorker === backend) {
        log("cluster_backend_boot_timeout", { pid: backend.process && backend.process.pid });
        stopWorker(backend, "boot_timeout");
      }
      return;
    }
    backendVersion = String(health.version || backendVersion || "");
    backendReady = true;
    const appRoot = currentAppRoot();
    log("cluster_backend_ready", { port: backendPort, version: backendVersion, appRoot });
    for (let slot = 0; slot < readCount; slot += 1) {
      if (stopping || gen !== generation) return;
      spawnReader(slot, gen, appRoot, backendVersion);
    }
    // 每个 read worker 监听成功后通过 IPC 上报 read-ready；共享端口无法靠 health 轮询区分个体。
    const readyDeadline = Date.now() + 45000;
    while (!stopping && gen === generation && Date.now() < readyDeadline && readerReady.size < readCount) await sleep(50);
    if (!stopping && gen === generation) {
      log("cluster_ready", { publicPort, backendPort, readers: readerReady.size, version: backendVersion });
      if (!announcedListening) {
        announcedListening = true;
        log("listening", {
          url: "http://" + publicHost + ":" + publicPort,
          version: backendVersion,
          mode: "cluster",
          workers: readCount,
          readWorkers: readCount,
          backendPort,
        });
      }
    }
  }
  function ensureBoot() {
    if (stopping || booting || backendWorker) return;
    booting = true;
    runBoot().catch((error) => log("cluster_boot_failed", { message: String((error && error.message) || error) }))
      .finally(() => { booting = false; });
  }
  function scheduleBoot(delayMs = 250) {
    if (stopping || bootTimer) return;
    bootTimer = setTimeout(() => { bootTimer = null; ensureBoot(); }, delayMs);
  }

  cluster.on("message", (worker, message) => {
    const info = roles.get(worker.id);
    if (!info || !message || typeof message !== "object") return;
    if (info.role === "read" && message.type === "read-ready") {
      if (readers.get(info.slot) !== worker || info.gen !== generation) return;
      readerReady.add(info.slot);
      log("cluster_reader_ready", { pid: worker.process && worker.process.pid, slot: info.slot, port: publicPort });
      return;
    }
    if (info.role === "read" && info.gen === generation && message.type === "cache-cleared") {
      // 边缘 worker 只在后端返回 200 后上报；失败响应不会触发广播。
      const sent = broadcastReaders({ type: "clear-cache" });
      log("cluster_cache_cleared", { readers: sent, pid: worker.process && worker.process.pid });
      return;
    }
    if (info.role === "read" && info.gen === generation && message.type === "sources-changed") {
      // 源管理写接口成功：立即广播重载。若目录观察已先一步处理同一签名则不再重复广播。
      const signature = sourcesSignature();
      if (signature && signature === lastSourcesSignature) return;
      lastSourcesSignature = signature;
      const sent = broadcastReaders({ type: "reload-sources" });
      log("cluster_sources_changed", { readers: sent, trigger: "api" });
    }
  });

  cluster.on("exit", (worker, code, signal) => {
    const info = roles.get(worker.id);
    roles.delete(worker.id);
    if (!info) return;
    if (info.role === "backend") {
      if (backendWorker === worker) backendWorker = null;
      backendReady = false;
      log("cluster_backend_exit", { pid: worker.process && worker.process.pid, code, signal, stopping });
      if (stopping) return;
      generation += 1;
      stopAllReaders("backend_restart");
      scheduleBoot(350);
    } else if (info.role === "read") {
      if (readers.get(info.slot) === worker) { readers.delete(info.slot); readerReady.delete(info.slot); }
      log("cluster_reader_exit", { pid: worker.process && worker.process.pid, port: publicPort, slot: info.slot, code, signal, stopping });
      if (stopping || info.gen !== generation || !backendReady || !backendWorker) return;
      setTimeout(() => {
        if (stopping || info.gen !== generation || !backendReady || !backendWorker) return;
        if (readers.has(info.slot)) return;
        spawnReader(info.slot, info.gen, currentAppRoot(), backendVersion);
      }, 150);
    }
  });

  process.on("uncaughtException", (error) => {
    log("cluster_primary_uncaught", { message: String((error && error.message) || error) });
    shutdown("uncaught_exception");
  });
  process.on("unhandledRejection", (reason) => {
    log("cluster_primary_unhandled_rejection", { message: String((reason && reason.message) || reason) });
  });

  let closing = false;
  function shutdown(signal) {
    if (closing) return;
    closing = true;
    stopping = true;
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
    log("cluster_shutdown", { signal, workers: Object.keys(cluster.workers || {}).length });
    const alive = Object.values(cluster.workers || {}).filter(Boolean);
    for (const worker of alive) stopWorker(worker, "shutdown");
    const deadline = Date.now() + 8000;
    const timer = setInterval(() => {
      const remaining = Object.values(cluster.workers || {}).filter(Boolean);
      if (remaining.length === 0 || Date.now() >= deadline) {
        clearInterval(timer);
        for (const worker of remaining) { try { worker.process && worker.process.kill("SIGKILL"); } catch {} }
        setTimeout(() => process.exit(0), 100);
      }
    }, 100);
    timer.unref();
  }
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => shutdown(signal));
  // 仅父进程 IPC 可用（测试/容器编排）；外部网络无法触达。
  process.on("message", (message) => { if (message && message.type === "shutdown") shutdown(String(message.reason || "ipc_shutdown")); });

  ensureBoot();
  setInterval(watchSources, 1000).unref();
  // 公共端口由 read worker 监听；等待首个 backend 就绪（read worker 会在其后启动）。
  const listenDeadline = Date.now() + 95000;
  while (!backendReady && Date.now() < listenDeadline) {
    if (!booting && !backendWorker) ensureBoot();
    await sleep(120);
  }
  if (!backendReady) {
    log("cluster_start_failed", { message: "backend not ready" });
    shutdown("start_failed");
    return new Promise(() => {});
  }
  // runCluster 生命周期与进程一致，直到信号退出。
  await new Promise(() => {});
}
