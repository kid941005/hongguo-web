import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { provider } from "./provider.mjs";
import { SourceManager } from "./sources/manager.mjs";
import { createCatalog } from "./catalog.mjs";
import { pruneCatalogCachePartitions } from "./catalog-cache.mjs";
import { createServer } from "./http.mjs";
import { createMonitor } from "./monitor.mjs";
import { createRecommend } from "./recommend.mjs";
import { openDb } from "./db.mjs";
import { UserStore } from "./users.mjs";
import { hlsTranscodeStats, shutdownHlsTranscode } from "./hls-tc.mjs";
import { shutdownAllSdkPlayback } from "./sdk-playback.mjs";
import { getUpdater, initUpdater } from "./updater.mjs";
import { createDownloads } from "./downloads.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 兼容直接用 `node server/index.mjs` 启动：旧 compose 或 NAS 的「执行命令」会覆盖镜像 CMD，
// 绕过 server/start.mjs 的可写运行层准备。那样 OTA 补丁会被写到只读的 /app，报 EROFS。
// 检测到「index.mjs 是主模块 + 镜像带出厂基线」时转交 start.mjs；start.mjs 导入的是运行层里的
// index.mjs（argv[1] 是 start.mjs），因此不会再次进入本分支。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const factoryDir = String(process.env.UPDATE_FACTORY_DIR || "").trim() || path.join(ROOT, ".factory");
  const wantsCluster = !process.env.HG_ROLE && Math.max(1, Math.floor(Number(process.env.WEB_CONCURRENCY || 1) || 1)) > 1;
  if (fs.existsSync(path.join(factoryDir, "factory-meta.json")) || wantsCluster) {
    if (fs.existsSync(path.join(factoryDir, "factory-meta.json"))) process.env.UPDATE_FACTORY_DIR = factoryDir;
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [path.join(ROOT, "server", "start.mjs"), ...process.argv.slice(2)], {
      stdio: "inherit",
      env: process.env,
    });
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
      process.on(signal, () => { try { child.kill(signal); } catch { /* 子进程已退出 */ } });
    }
    child.on("exit", (code, signal) => process.exit(code === null ? (signal ? 1 : 0) : code));
    await new Promise(() => {}); // 由子进程退出时结束；本文件后续启动逻辑不再执行
  }
}
// 运行层（DATA_DIR/runtime）里没有 package.json（它不参与热更），缺失时用环境变量兜底。
let pkgVersion = "0.0.0";
try {
  pkgVersion = String(JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || "0.0.0");
} catch { /* runtime overlay 没有 package.json，正常 */ }
const BASE_VERSION = process.env.APP_VERSION && process.env.APP_VERSION !== "dev"
  ? String(process.env.APP_VERSION)
  : pkgVersion;

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");

// OTA 启动：start.mjs 会先做 preflight；直接 node server/index.mjs 启动时在这里补一次。
// 如果 preflight 判定上一個补丁启动失败并已还原文件，直接退出让容器重新拉起旧代码。
let updater = getUpdater();
if (!updater) {
  updater = initUpdater({ appRoot: ROOT, dataDir: DATA_DIR, baseVersion: BASE_VERSION });
  const boot = await updater.preflight();
  if (boot.rolledBack) {
    console.error(JSON.stringify({ event: "ota_rolled_back_restart_required", version: boot.version || "" }));
    process.exit(0);
  }
}
const version = updater.effectiveVersion();
const BUILTIN_DIR = process.env.SOURCES_DIR || path.join(ROOT, "sources", "builtin");
const TOKEN = process.env.TOKEN || "";
const MAX_STREAMS = Number(process.env.MAX_STREAMS || 6);
const SOURCE_AUTO_UPDATE = process.env.SOURCE_AUTO_UPDATE !== "0";
const updateIntervalHours = Number(process.env.SOURCE_UPDATE_INTERVAL_HOURS);
const SOURCE_UPDATE_INTERVAL_HOURS = Number.isFinite(updateIntervalHours) && updateIntervalHours > 0 ? updateIntervalHours : 6;
const updateStartDelaySeconds = Number(process.env.SOURCE_UPDATE_START_DELAY_SECONDS);
const SOURCE_UPDATE_START_DELAY_SECONDS = Number.isFinite(updateStartDelaySeconds) && updateStartDelaySeconds >= 0 ? updateStartDelaySeconds : 15;

// 播放通道监控：定时深探针 + 状态翻转告警（可选 webhook），默认开启、10 分钟一轮。
const PLAYBACK_MONITOR = process.env.PLAYBACK_MONITOR !== "0";
const monitorMinutes = Number(process.env.PLAYBACK_MONITOR_INTERVAL_MINUTES);
const PLAYBACK_MONITOR_INTERVAL_MINUTES = Number.isFinite(monitorMinutes) && monitorMinutes >= 1 ? monitorMinutes : 10;
const alertThreshold = Number(process.env.PLAYBACK_ALERT_THRESHOLD);
const PLAYBACK_ALERT_THRESHOLD = Number.isFinite(alertThreshold) && alertThreshold >= 1 ? Math.floor(alertThreshold) : 3;
const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL || "";

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("PORT 无效: " + process.env.PORT);
  process.exit(1);
}

// 未设 TOKEN 时管理写接口一律拒绝（不再凭内网来源放行）；启动日志明确告警，避免误以为默认受保护。
if (!TOKEN) {
  console.warn(JSON.stringify({
    event: "no_access_token",
    message: "未设置 TOKEN：所有管理操作（源导入、清缓存、下载、OTA 设置）均被拒绝；请配置 TOKEN 后重试",
  }));
}

const sources = new SourceManager({ builtinDir: BUILTIN_DIR, dataDir: DATA_DIR });
const catalogCacheDir = process.env.CATALOG_CACHE_DIR === "0"
  ? ""
  : (process.env.CATALOG_CACHE_DIR || path.join(DATA_DIR, "catalog-cache"));
// 单进程模式（非集群 worker）清理以前集群模式留下的 backend/read-N 分片目录；集群主进程会自行清理过期分片。
if (catalogCacheDir && !process.env.HG_CLUSTER) {
  const pruned = pruneCatalogCachePartitions(catalogCacheDir, null);
  if (pruned.dirs || pruned.files) console.log(JSON.stringify({ event: "catalog_cache_pruned", ...pruned }));
}
const catalog = createCatalog({
  provider,
  sources,
  cacheDir: catalogCacheDir,
  version,
  cacheOptions: {
    maxEntries: Number(process.env.CATALOG_CACHE_MAX_ENTRIES || 512) || 512,
    maxBytes: Number(process.env.CATALOG_CACHE_MAX_BYTES || 32 * 1024 * 1024) || 32 * 1024 * 1024,
    maxEntryBytes: Number(process.env.CATALOG_CACHE_MAX_ENTRY_BYTES || 256 * 1024) || 256 * 1024,
  },
});
// 下载落盘目录就在数据卷里（compose 把 NAS 目录挂到 /app/data），因此「保存到 NAS」无需额外配置。
const downloads = createDownloads({
  catalog,
  provider,
  dataDir: DATA_DIR,
  ffmpeg: process.env.FFMPEG_PATH || "ffmpeg",
  selfBase: process.env.DOWNLOAD_BASE_URL || "http://127.0.0.1:" + PORT,
  token: TOKEN,
  concurrency: Number(process.env.DOWNLOAD_CONCURRENCY || 1) || 1,
});
const monitor = PLAYBACK_MONITOR
  ? createMonitor({
    provider,
    catalog,
    intervalMs: PLAYBACK_MONITOR_INTERVAL_MINUTES * 60 * 1000,
    threshold: PLAYBACK_ALERT_THRESHOLD,
    webhookUrl: ALERT_WEBHOOK_URL,
    version,
  })
  : null;
const db = openDb(DATA_DIR);
const users = new UserStore(db);
const recommend = createRecommend({ catalog, users, sources });
const server = createServer({
  provider,
  sources,
  catalog,
  users,
  monitor,
  recommend,
  webDir: path.join(ROOT, "web"),
  token: TOKEN,
  version,
  maxStreams: Number.isInteger(MAX_STREAMS) && MAX_STREAMS > 0 ? MAX_STREAMS : 6,
  updater,
  downloads,
});

// 更新任务的安全闸门：正在播放的内置流、转码任务、下载任务任一存在时不自动应用补丁。
updater.setRestartHandler((reason) => shutdown(reason || "update"));
updater.setSafeHandler(() => {
  const hls = hlsTranscodeStats();
  const streams = typeof server.activeStreams === "function" ? server.activeStreams() : 0;
  const transcodes = Number(hls.active || 0) || 0;
  const downloadsActive = typeof server.downloads === "object" && server.downloads ? server.downloads.active() : 0;
  const ok = streams === 0 && transcodes === 0 && downloadsActive === 0;
  return {
    ok,
    streams,
    transcodes,
    downloads: downloadsActive,
    hls: transcodes,
    reason: ok ? "" : "有正在播放/转码/下载的任务，暂不自动更新",
  };
});


server.on("error", (error) => {
  const hint = error.code === "EADDRINUSE" ? "（端口被占用，换个 PORT 或先停掉占用进程）" : "";
  console.error(JSON.stringify({ event: "listen_failed", code: error.code || "", message: String(error.message || error) + hint }));
  process.exit(1);
});

await downloads.ready.catch(() => {});
server.listen(PORT, HOST, () => {
  console.log(
    JSON.stringify({ event: "listening", url: "http://" + HOST + ":" + PORT, version, active: sources.activeId, sources: sources.list().sources.length }),
  );
  // 后台预热搜索池（不阻塞启动，失败只记日志）。
  setTimeout(() => {
    Promise.resolve(catalog.warmup && catalog.warmup()).catch(() => {});
  }, 1500).unref();
  if (SOURCE_AUTO_UPDATE) {
    sources.startAutoUpdate({
      intervalMs: SOURCE_UPDATE_INTERVAL_HOURS * 60 * 60 * 1000,
      initialDelayMs: SOURCE_UPDATE_START_DELAY_SECONDS * 1000,
    });
  }
  // 首轮探针等预热跑完再开始，避免和推荐池抓取抢上游配额。
  if (monitor) monitor.start({ initialDelayMs: 20000 });
  // 监听成功即确认这次启动可用：
  // - 新 bootstrap（commitsReadyAt）：ready() 先把 readyAt 落盘（之后重启不回滚），观察窗口到期记为生效；
  // - 旧镜像（v0.17.2 及更早）的 bootstrap 不认识 readyAt：它仍是"观察窗口内再重启就回滚"的旧逻辑。
  //   这里调用旧 updater 公开的 markHealthy() 在监听成功当下确认生效，让修复能随运行层补丁一次到位，
  //   不必等用户重新拉取镜像；旧版 ready() 随后看到没有 pending 会直接返回。
  if (updater.commitsReadyAt) {
    updater.ready();
  } else {
    try {
      if (updater.status().pending) {
        updater.markHealthy();
        console.log(JSON.stringify({ event: "ota_legacy_ready_committed", version: updater.effectiveVersion() }));
        // 旧 updater 的 markHealthy 不会重算 lastCheck.latest.available；监听后强制复查一次（刚联网下载过补丁），
        // 避免运行的是新版本、界面却仍提示可更新同一版本。失败不影响已确认的生效状态。
        Promise.resolve()
          .then(() => updater.check({ force: true }))
          .catch((error) => console.error(JSON.stringify({ event: "ota_legacy_recheck_failed", message: String((error && error.message) || error) })));
      }
    } catch (error) {
      console.error(JSON.stringify({ event: "ota_legacy_ready_failed", message: String((error && error.message) || error) }));
    }
    updater.ready();
  }
  updater.startScheduler();
});

process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({ event: "unhandled_rejection", message: String((reason && reason.message) || reason) }));
});

// 兜底：定时器/缓存清理等异步路径抛出的未捕获异常不应让进程静默退出；
// 记录后走受控关闭流程，避免在状态不确定时继续服务（Docker 会自动拉起）。
process.on("uncaughtException", (error) => {
  console.error(JSON.stringify({
    event: "uncaught_exception",
    message: String((error && error.message) || error),
    stack: String((error && error.stack) || "").slice(0, 2000),
  }));
  try { shutdown("uncaught_exception"); } catch { process.exit(1); }
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(JSON.stringify({ event: "shutdown", signal }));
  try { updater.stopScheduler(); } catch {}
  try { if (monitor) monitor.stop(); } catch {}
  try { sources.close(); } catch {}
  // 先停止接收新连接；已经进入的请求也不能再派生新的转码/SDK 进程。
  try { server.close(); } catch {}
  try { server.closeIdleConnections && server.closeIdleConnections(); } catch {}
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    try { db.close(); } catch {}
    process.exit(0);
  };
  // P2-10：显式关停并等待 FFmpeg/HLS 任务与官方 SDK 子进程全部 close 后才退出。
  // 两个模块都幂等且拒绝新任务；任何一项失败也要收尾，不能把子进程留在后台继续跑。
  Promise.allSettled([
    shutdownHlsTranscode(String(signal || "shutdown")),
    shutdownAllSdkPlayback(String(signal || "shutdown")),
    catalog.flushCache ? catalog.flushCache() : Promise.resolve(),
  ])
    .then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          console.error(JSON.stringify({ event: "shutdown_cleanup_failed", signal, message: String((result.reason && result.reason.message) || result.reason) }));
        }
      }
      finish();
    });
  // 兜底：异常文件系统/无法回收的子进程不能无限阻塞；给正常 SIGKILL->close 留 8 秒。
  setTimeout(() => {
    if (!exited) console.error(JSON.stringify({ event: "shutdown_timeout", signal }));
    finish();
  }, 8000).unref();
}
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => shutdown(signal));
