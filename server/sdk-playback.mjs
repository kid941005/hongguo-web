// 红果官方高清（1080P HEVC）取址桥 —— 调用 phone_account SDK v5 解析器。
//
// 背景：2026-11-23 起，上游播放接口对「纯 HTTP 签名」一律返回 HTTP 200 + 0 字节，
// 只有用官方 SDK（libmetasec_ml.so）算出 X-Medusa digest、再向 mssdk 换 SDI token，
// 才能拿到 1080P/720P 的 video_model 与 CENC 内容密钥。
//
// 实现来源：GPL-3.0，派生自 woshishiq1/drpys → waligoraamodio288-rgb/hongguo-desktop-releases
// v1.0.104 → jackotom/hongguo-drama 8.1（commit b20413b）的 scripts/sdk-playback。
// 完整来源与许可见同目录 SOURCE.md 与项目 THIRD-PARTY-NOTICES.md。
//
// 本模块只负责「拉起子进程 + 排队 + 超时 + 解析 JSON」，不实现签名算法。
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 新镜像的出厂基线含完整 SDK；从旧镜像 OTA 到本版时运行层可以没有子目录，回退读取不可变镜像内的副本。
export function sdkScriptCandidates({ here = HERE, env = process.env, argv = process.argv } = {}) {
  const out = [path.join(here, "sdk-playback", "resolve_cli.py")];
  const factoryDir = String(env.UPDATE_FACTORY_DIR || "").trim();
  if (factoryDir) out.push(path.resolve(factoryDir, "..", "server", "sdk-playback", "resolve_cli.py"));
  if (argv && argv[1]) out.push(path.resolve(path.dirname(String(argv[1])), "sdk-playback", "resolve_cli.py"));
  const sourcesDir = String(env.SOURCES_DIR || "").trim();
  if (sourcesDir) out.push(path.resolve(sourcesDir, "..", "..", "server", "sdk-playback", "resolve_cli.py"));
  return Array.from(new Set(out));
}
const MAX_STDOUT = 2 * 1024 * 1024;

// 记录本进程创建过的 SDK 通道：official/provider 内部自建实例，index 关停时通过模块级钩子统一回收。
const instances = new Set();

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function sdkError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.sdkPlayback = true;
  return error;
}

function cancelledError(reason, fallbackCode = "SDK_CANCELLED", fallbackMessage = "SDK 取址已取消") {
  if (reason && typeof reason === "object" && reason.sdkPlayback) return reason;
  const message = reason instanceof Error
    ? reason.message
    : (reason == null ? fallbackMessage : String(reason));
  const error = new Error(message || fallbackMessage);
  error.name = "AbortError";
  error.code = reason && typeof reason === "object" && typeof reason.code === "string" && reason.code.startsWith("SDK_")
    ? reason.code
    : fallbackCode;
  error.sdkPlayback = true;
  return error;
}

export function createSdkPlayback(options = {}) {
  const python = String(options.python || process.env.HONGGUO_PYTHON || "python3").trim() || "python3";
  const cacheRoot = path.resolve(
    String(options.cacheDir || process.env.SDK_CACHE_DIR || path.join(process.env.DATA_DIR || "/app/data", "sdk-cache"))
  );
  const concurrency = positiveInt(options.concurrency || process.env.HONGGUO_SDK_CONCURRENCY, 2);
  const timeoutMs = positiveInt(options.timeoutMs || process.env.HONGGUO_SDK_TIMEOUT_MS, 45000);
  const queueMax = positiveInt(options.queueMax || process.env.HONGGUO_SDK_QUEUE_MAX, 8);
  const disabledMs = positiveInt(options.disabledMs, 5 * 60 * 1000);
  // spawnImpl 仅供测试/嵌入复用真实子进程生命周期；生产默认 node:child_process.spawn。
  const spawnImpl = typeof options.spawnImpl === "function" ? options.spawnImpl : spawn;
  const scriptCandidates = (Array.isArray(options.scriptCandidates) ? options.scriptCandidates : sdkScriptCandidates())
    .map((value) => String(value || ""))
    .filter(Boolean);
  function scriptPath() {
    for (const candidate of scriptCandidates) if (fs.existsSync(candidate)) return candidate;
    return "";
  }

  let active = 0;
  const waiting = [];
  let disabledUntil = 0;
  let lastError = "";
  let shuttingDown = false;
  let shutdownPromise = null;
  const live = new Map(); // child -> { pid, epId, startedAt }
  const jobs = new Set(); // 每个 resolve 请求的内部控制句柄（排队或运行中）
  const drainWaiters = [];

  const stats = {
    ok: 0,
    failed: 0,
    lastError: "",
    lastErrorAt: 0,
    disabledUntil: 0,
    running: 0,
    active: 0,
    waiting: 0,
    queueMax,
    spawned: 0,
    cancelled: 0,
    timedOut: 0,
    rejected: 0,
    livePids: [],
    shuttingDown: false,
  };

  function syncStats() {
    stats.running = active;
    stats.active = active;
    stats.waiting = waiting.length;
    stats.disabledUntil = disabledUntil;
    stats.shuttingDown = shuttingDown;
    stats.livePids = Array.from(live.values()).map((item) => item.pid);
  }

  function getStats() {
    syncStats();
    return {
      ...stats,
      livePids: stats.livePids.slice(),
      concurrency,
      timeoutMs,
    };
  }

  function notifyDrain() {
    syncStats();
    if (active !== 0 || waiting.length !== 0 || live.size !== 0 || jobs.size !== 0) return;
    while (drainWaiters.length) {
      const resolve = drainWaiters.shift();
      try { resolve(); } catch { /* 监听方异常不影响队列状态 */ }
    }
  }

  function busyError() {
    const error = sdkError("BUSY", "SDK 取址队列已满（上限 " + queueMax + "），请稍后重试");
    error.retryAfter = 3;
    return error;
  }

  function abortReason(signal) {
    const reason = signal && signal.reason;
    if (reason && typeof reason === "object" && reason.sdkPlayback) return reason;
    return cancelledError(reason, "SDK_CANCELLED");
  }

  function acquire(signal) {
    if (shuttingDown) return Promise.reject(sdkError("SDK_SHUTDOWN", "SDK 通道正在关闭"));
    if (signal.aborted) return Promise.reject(abortReason(signal));
    if (active < concurrency) {
      active += 1;
      syncStats();
      return Promise.resolve();
    }
    if (waiting.length >= queueMax) return Promise.reject(busyError());
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, granted: false, removed: false, onAbort: null };
      const onAbort = () => {
        if (entry.granted || entry.removed) return;
        entry.removed = true;
        const index = waiting.indexOf(entry);
        if (index !== -1) waiting.splice(index, 1);
        signal.removeEventListener("abort", onAbort);
        syncStats();
        notifyDrain();
        reject(abortReason(signal));
      };
      entry.onAbort = onAbort;
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      waiting.push(entry);
      syncStats();
    });
  }

  function release() {
    active = Math.max(0, active - 1);
    while (waiting.length) {
      const next = waiting.shift();
      next.signal.removeEventListener("abort", next.onAbort);
      if (next.removed || next.signal.aborted) continue;
      next.granted = true;
      active += 1;
      syncStats();
      next.resolve();
      return;
    }
    notifyDrain();
  }

  function spawnFailure(error) {
    const message = String((error && error.message) || error);
    if (/ENOENT|spawn .* ENOENT/.test(message)) return sdkError("SDK_UNAVAILABLE", "找不到 Python 解释器: " + python);
    return sdkError("SDK_FAILED", "SDK 进程启动失败: " + message);
  }

  function run(epId, job, script) {
    const signal = job.controller.signal;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortReason(signal));
      let child;
      try {
        const args = [script, "--video", String(epId), "--cache", cacheRoot];
        stats.spawned += 1;
        child = spawnImpl(python, args, {
          cwd: HERE,
          windowsHide: true,
          env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        return reject(spawnFailure(error));
      }
      if (!child || typeof child.once !== "function") return reject(sdkError("SDK_FAILED", "SDK 进程启动失败: 无效子进程"));
      let stdout = "";
      let stderr = "";
      let settled = false;
      let pendingError = null;
      if (child.pid) live.set(child, { pid: child.pid, epId: String(epId), startedAt: Date.now() });
      syncStats();

      const finalize = (error, model) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        live.delete(child);
        syncStats();
        if (error) reject(error);
        else resolve(model);
      };
      const abortAndKill = (error) => {
        if (settled) return;
        if (!pendingError) pendingError = error;
        try { if (typeof child.kill === "function") child.kill("SIGKILL"); } catch { /* 进程可能刚好退出 */ }
      };
      const onAbort = () => abortAndKill(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();

      if (child.stdout && typeof child.stdout.setEncoding === "function") {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          if (settled) return;
          stdout += chunk;
          if (stdout.length > MAX_STDOUT) abortAndKill(sdkError("SDK_FAILED", "SDK 输出过大"));
        });
      }
      if (child.stderr && typeof child.stderr.setEncoding === "function") {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => { if (stderr.length < 8192) stderr += chunk; });
      }
      child.once("error", (error) => {
        if (settled) return;
        const failure = spawnFailure(error);
        // spawn 本身失败（ENOENT 等）没有可等待 close 的进程；已有 pid 的异常走 kill + close。
        if (!child.pid) return finalize(failure);
        abortAndKill(failure);
      });
      child.once("close", (code) => {
        if (settled) return;
        if (pendingError) return finalize(pendingError);
        if (signal.aborted) return finalize(abortReason(signal));
        const text = stdout.trim();
        let parsed = null;
        if (text) {
          const line = text.split(/\r?\n/).filter(Boolean).pop();
          try { parsed = JSON.parse(line); } catch { /* 由下方统一报错 */ }
        }
        if (parsed && parsed.ok === true && parsed.model && Array.isArray(parsed.model.video_list)) {
          return finalize(null, parsed.model);
        }
        const detail = (parsed && parsed.error) || stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || ("退出码 " + code);
        if (/ModuleNotFoundError|No module named|ImportError/.test(detail + " " + stderr)) {
          return finalize(sdkError("SDK_UNAVAILABLE", "Python 依赖缺失: " + detail));
        }
        finalize(sdkError("SDK_FAILED", "SDK 取址失败: " + String(detail).slice(0, 300)));
      });
    });
  }

  async function resolve(epId, opts = {}) {
    const started = Date.now();
    const limit = positiveInt(opts && opts.timeoutMs, timeoutMs);
    const external = opts && opts.signal && typeof opts.signal.addEventListener === "function" ? opts.signal : null;
    let job = null;
    let timer = null;
    let externalListener = null;
    let slotHeld = false;
    try {
      if (shuttingDown) throw sdkError("SDK_SHUTDOWN", "SDK 通道正在关闭");
      if (Date.now() < disabledUntil) {
        throw sdkError("SDK_DISABLED", "SDK 通道暂时禁用（" + lastError + "）");
      }
      if (!/^[0-9]{5,30}$/.test(String(epId))) throw sdkError("SDK_FAILED", "非法的分集 id");
      if (external && external.aborted) throw cancelledError(external.reason, "SDK_CANCELLED");
      const script = scriptPath();
      if (!script) throw sdkError("SDK_UNAVAILABLE", "SDK 解析器缺失");
      try {
        fs.mkdirSync(cacheRoot, { recursive: true });
      } catch (error) {
        throw sdkError("SDK_UNAVAILABLE", "SDK 缓存目录不可写: " + error.message);
      }

      const controller = new AbortController();
      job = { controller, epId: String(epId), startedAt: started, timedOut: false };
      jobs.add(job);
      if (external) {
        externalListener = () => {
          if (!controller.signal.aborted) controller.abort(cancelledError(external.reason, "SDK_CANCELLED"));
        };
        external.addEventListener("abort", externalListener, { once: true });
      }
      // 一个计时器覆盖「排队 + 获槽 + 子进程」整段；到点后 abort 会唤醒排队等待或 kill 运行中的子进程。
      timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        job.timedOut = true;
        stats.timedOut += 1;
        controller.abort(sdkError("SDK_TIMEOUT", "SDK 取址超时（" + limit + "ms）"));
      }, limit);

      await acquire(controller.signal);
      slotHeld = true;
      // 获槽后复核：排队期间通道被禁用、服务开始关停或请求已取消，都不再 spawn。
      if (shuttingDown) throw sdkError("SDK_SHUTDOWN", "SDK 通道正在关闭");
      if (controller.signal.aborted) throw abortReason(controller.signal);
      if (Date.now() < disabledUntil) {
        throw sdkError("SDK_DISABLED", "SDK 通道暂时禁用（" + lastError + "）");
      }

      const model = await run(epId, job, script);
      if (controller.signal.aborted) throw abortReason(controller.signal);
      stats.ok += 1;
      stats.lastError = "";
      lastError = "";
      if (process.env.HONGGUO_SDK_DEBUG === "1") {
        console.log(JSON.stringify({ event: "sdk_playback_ok", epId: String(epId), ms: Date.now() - started }));
      }
      return model;
    } catch (error) {
      let failure = error;
      if (job && job.controller.signal.aborted) {
        const reason = job.controller.signal.reason;
        if (reason && reason.sdkPlayback) failure = reason;
      }
      stats.failed += 1;
      if (failure && (failure.code === "SDK_CANCELLED" || failure.code === "SDK_SHUTDOWN")) stats.cancelled += 1;
      if (failure && failure.code === "BUSY") stats.rejected += 1;
      lastError = String((failure && failure.message) || failure).slice(0, 300);
      stats.lastError = lastError;
      stats.lastErrorAt = Date.now();
      // 解释器/依赖缺失属于部署问题：短期禁用，避免每次播放都白等一次进程启动。
      if (failure && failure.code === "SDK_UNAVAILABLE") {
        disabledUntil = Date.now() + disabledMs;
        stats.disabledUntil = disabledUntil;
        console.error(JSON.stringify({ event: "sdk_playback_unavailable", message: lastError }));
      }
      syncStats();
      throw failure;
    } finally {
      if (timer) clearTimeout(timer);
      if (external && externalListener) external.removeEventListener("abort", externalListener);
      if (job) jobs.delete(job);
      if (slotHeld) release();
      notifyDrain();
    }
  }

  // 取消当前全部排队/运行中的请求并等待子进程 close、槽位释放；实例仍可继续接受后续请求。
  async function abortAll(reason) {
    const error = reason && typeof reason === "object" && reason.sdkPlayback
      ? reason
      : cancelledError(reason, "SDK_CANCELLED", reason == null ? "SDK 批量取消" : String(reason));
    for (const job of Array.from(jobs)) {
      if (!job.controller.signal.aborted) job.controller.abort(error);
    }
    if (active === 0 && waiting.length === 0 && live.size === 0 && jobs.size === 0) return getStats();
    await new Promise((resolve) => drainWaiters.push(resolve));
    return getStats();
  }

  // 关停：拒绝新请求，取消全部排队/运行中任务，等待所有子进程 close 且槽位归零。
  function shutdown(reason) {
    if (!shutdownPromise) {
      shuttingDown = true;
      syncStats();
      const error = reason && typeof reason === "object" && reason.sdkPlayback
        ? reason
        : sdkError("SDK_SHUTDOWN", reason == null ? "SDK 通道正在关闭，已取消取址" : "SDK 通道关闭（" + String(reason) + "）");
      shutdownPromise = abortAll(error).then(() => getStats());
    }
    return shutdownPromise;
  }

  syncStats();
  const instance = {
    enabled: true,
    cacheDir: cacheRoot,
    stats,
    get queueMax() { return queueMax; },
    get available() {
      return !shuttingDown && Date.now() >= disabledUntil;
    },
    getStats,
    resolve,
    abortAll,
    shutdown,
  };
  instances.add(instance);
  return instance;
}

// 模块级钩子：root 的 index.mjs 无需穿透 official/provider，即可在 graceful shutdown 时统一回收 SDK 子进程。
export async function shutdownAllSdkPlayback(reason) {
  const list = Array.from(instances);
  await Promise.allSettled(list.map((instance) => instance.shutdown(reason)));
  return list.map((instance) => instance.getStats());
}

export async function abortAllSdkPlayback(reason) {
  const list = Array.from(instances);
  await Promise.allSettled(list.map((instance) => instance.abortAll(reason)));
  return list.map((instance) => instance.getStats());
}

export function sdkPlaybackStats() {
  return Array.from(instances).map((instance) => instance.getStats());
}
