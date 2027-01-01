import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import zlib from "node:zlib";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fail } from "../errors.mjs";
import { safeFetch, PRIVATE_FETCH_ALLOWED } from "../net.mjs";

// 元信息与核心方法约定，与糖葫芦（THLRedGuo / CatPaw）单文件源保持一致。
const RE_ID = /\bid\s*:\s*["']([^"']+)["']/;
// spider 对象内的 id 才是真身份；文件别处（注释/示例）出现的 id: 字面量不能当元信息。
const RE_SPIDER_ID = /\bspider\s*=\s*\{[\s\S]{0,8000}?\bid\s*:\s*["']([^"']+)["']/;
const RE_NAME = /\bname\s*:\s*["']([^"']+)["']/;
const RE_VER = /\bversion\s*:\s*["']([^"']+)["']/;
const RE_UPDATE_URL = /\bupdateUrl\s*:\s*["']([^"']+)["']/;
const CORE_METHODS = ["home", "category", "detail", "search", "play"];
const LOG_LIMIT = 120;
const LOG_CHARS = 400;

const WORKER_LOAD_TIMEOUT = 45000;
const WORKER_OLD_MB = Math.max(32, Number(process.env.SOURCE_WORKER_MAX_OLD_MB) || 64);
const WORKER_YOUNG_MB = Math.max(8, Number(process.env.SOURCE_WORKER_MAX_YOUNG_MB) || 16);
const WORKER_STACK_MB = Math.max(2, Number(process.env.SOURCE_WORKER_STACK_MB) || 4);
const WORKER_URL = new URL("./worker.mjs", import.meta.url);
const WORKER_ENTRY = fileURLToPath(WORKER_URL);
const HGHUBX_WORKER_ENTRY = fileURLToPath(new URL("./hghubx-worker.mjs", import.meta.url));
const WORKER_SOURCE_DIR = path.dirname(WORKER_ENTRY);

const MB = 1024 * 1024;
function positiveNumberEnv(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}
function positiveIntEnv(name, fallback) {
  return Math.max(1, Math.floor(positiveNumberEnv(name, fallback)));
}

// 宿主侧资源上限（所有源共享全局额度，单源另有每实例并发额度）。
// 这些限制只约束恶意/失控源，不改变正常源脚本可观察到的 fetch 语义。
export const FETCH_LIMITS = Object.freeze({
  maxResponseBytes: positiveIntEnv("SOURCE_FETCH_MAX_BYTES", 32 * MB),
  perSourceConcurrency: positiveIntEnv("SOURCE_FETCH_PER_SOURCE", 4),
  globalConcurrency: positiveIntEnv("SOURCE_FETCH_GLOBAL", 8),
  callMaxRequests: positiveIntEnv("SOURCE_FETCH_CALL_MAX_REQUESTS", 64),
  callRatePerSecond: positiveNumberEnv("SOURCE_FETCH_CALL_RATE", 20),
  callRateBurst: positiveIntEnv("SOURCE_FETCH_CALL_BURST", 20),
  callMaxInflightBytes: positiveIntEnv("SOURCE_FETCH_CALL_MAX_BYTES", 32 * MB),
  globalMaxInflightBytes: positiveIntEnv("SOURCE_FETCH_GLOBAL_MAX_BYTES", 64 * MB),
});

function formatBytes(bytes) {
  if (bytes >= MB && bytes % MB === 0) return bytes / MB + "MB";
  if (bytes >= 1024 && bytes % 1024 === 0) return bytes / 1024 + "KB";
  return bytes + " 字节";
}

// 公平信号量：排队等待也响应 AbortSignal，abort 时立刻从队列移除。
class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }

  acquire(signal) {
    if (signal && signal.aborted) return Promise.reject(semaphoreAbortReason(signal));
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(this._releaser());
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(semaphoreAbortReason(signal));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  _releaser() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._release();
    };
  }

  _release() {
    const waiter = this.waiters.shift();
    if (!waiter) {
      this.active -= 1;
      return;
    }
    if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
    // 直接把名额交给下一个等待者，active 保持不变。
    waiter.resolve(this._releaser());
  }
}

function semaphoreAbortReason(signal) {
  if (signal && signal.reason && signal.reason.code) return signal.reason;
  return fail("SOURCE_LOAD", "请求已取消");
}

const GLOBAL_FETCH_SEMAPHORE = new Semaphore(FETCH_LIMITS.globalConcurrency);
let globalInflightBytes = 0;

function reserveInflightBytes(call, bytes) {
  if (call.ended) throw fail("SOURCE_LOAD", "源调用已结束，取消在途请求");
  if (call.inflightBytes + bytes > FETCH_LIMITS.callMaxInflightBytes) {
    throw fail("TOO_BIG", "源调用在途响应超过 " + formatBytes(FETCH_LIMITS.callMaxInflightBytes) + " 上限");
  }
  if (globalInflightBytes + bytes > FETCH_LIMITS.globalMaxInflightBytes) {
    throw fail("TOO_BIG", "源 fetch 在途响应总量超过 " + formatBytes(FETCH_LIMITS.globalMaxInflightBytes) + " 上限");
  }
  call.inflightBytes += bytes;
  globalInflightBytes += bytes;
}

function releaseInflightBytes(call, bytes) {
  if (!bytes) return;
  globalInflightBytes = Math.max(0, globalInflightBytes - bytes);
  if (call) call.inflightBytes = Math.max(0, call.inflightBytes - bytes);
}

function takeFetchQuota(call) {
  if (!call || call.ended) throw fail("SOURCE_LOAD", "源调用已结束，无法发起 fetch");
  if (call.fetchCount >= FETCH_LIMITS.callMaxRequests) {
    throw fail("RATE_LIMITED", "源调用 fetch 请求数超过上限");
  }
  const now = Date.now();
  const elapsed = Math.max(0, now - call.lastRefill);
  call.tokens = Math.min(FETCH_LIMITS.callRateBurst, call.tokens + (elapsed * FETCH_LIMITS.callRatePerSecond) / 1000);
  call.lastRefill = now;
  if (call.tokens < 1) throw fail("RATE_LIMITED", "源调用 fetch 速率超过上限");
  call.tokens -= 1;
  call.fetchCount += 1;
}

function parseEncodings(header) {
  return String(header || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item && item !== "identity");
}

// Content-Encoding: deflate 多数服务端用 zlib 包装，也有服务端发裸 deflate；按 zlib 头嗅探。
function createDeflateDecoder() {
  let inner = null;
  return new Transform({
    highWaterMark: 16 * 1024,
    transform(chunk, _encoding, callback) {
      if (!inner) {
        const zlibWrapped = chunk.length >= 2 && (chunk[0] & 0x0f) === 8 && (((chunk[0] << 8) + chunk[1]) % 31) === 0;
        inner = zlibWrapped
          ? zlib.createInflate({ chunkSize: 16 * 1024 })
          : zlib.createInflateRaw({ chunkSize: 16 * 1024 });
        inner.on("data", (data) => { this.push(data); });
        inner.on("end", () => { this.push(null); });
        inner.on("error", (error) => { this.destroy(error); });
      }
      if (inner.write(chunk)) callback();
      else inner.once("drain", callback);
    },
    flush(callback) {
      if (!inner) { callback(); return; }
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        callback(error);
      };
      inner.once("end", () => done());
      inner.once("error", (error) => done(error));
      inner.end();
    },
    destroy(error, callback) {
      if (inner && !inner.destroyed) inner.destroy();
      callback(error);
    },
  });
}

function createDecoder(encoding) {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip({ chunkSize: 16 * 1024 });
    case "br":
      return zlib.createBrotliDecompress({ chunkSize: 16 * 1024 });
    case "deflate":
      return createDeflateDecoder();
    default:
      throw fail("UPSTREAM", "不支持的响应压缩编码: " + encoding);
  }
}

async function cancelResponseBody(response) {
  try {
    if (response && response.body && typeof response.body.cancel === "function") {
      await response.body.cancel();
      return;
    }
  } catch {}
  try { if (response && typeof response.discard === "function") response.discard(); } catch {}
}

function normalizeStreamError(error, abortError) {
  if (abortError) return abortError;
  if (error && typeof error.code === "string") {
    if (["TOO_BIG", "RATE_LIMITED", "TIMEOUT", "SOURCE_LOAD", "UPSTREAM", "BUSY"].includes(error.code)) return error;
    if (/^(Z_|ERR_ZLIB)/.test(error.code)) return fail("UPSTREAM", "响应解压失败");
    if (error.code === "ABORT_ERR" || error.name === "AbortError") return fail("TIMEOUT", "网络请求超时");
  }
  if (error && error.name === "AbortError") return fail("TIMEOUT", "网络请求超时");
  if (error instanceof Error) return error;
  return fail("UPSTREAM", "读取响应失败");
}

// 所有宿主侧取回（runtime fetch 的 JSON/文本/字节与 manager 下载源文件）共用此函数：
// 流式读取、按 Content-Encoding 解压、对解压后的输出累计字节；超过阈值立即让 sink 失败，
// pipeline 随即 destroy 全部流并取消底层响应体（关闭 socket），绝不先整包缓冲再检查。
export async function readResponseLimited(response, options = {}) {
  const label = options.label || "响应";
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes >= 0
    ? Math.floor(options.maxBytes)
    : FETCH_LIMITS.maxResponseBytes;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 12000;
  const signal = options.signal || null;
  const onOutputBytes = typeof options.onOutputBytes === "function" ? options.onOutputBytes : null;
  const maxLabel = formatBytes(maxBytes);
  const encodings = parseEncodings(response && response.headers ? response.headers.get("content-encoding") : "");
  const declared = Number(response && response.headers ? response.headers.get("content-length") : NaN);
  // 只在未压缩（identity）时信任 Content-Length 做提前拒绝；压缩响应即使声明很小也必须解压计数。
  if (!encodings.length && Number.isFinite(declared) && declared > maxBytes) {
    await cancelResponseBody(response);
    throw fail("TOO_BIG", label + "超过 " + maxLabel + " 上限");
  }
  if (!response || !response.body) return Buffer.alloc(0);

  const controller = new AbortController();
  let abortError = null;
  let raw = null;
  let idleTimer = null;
  const clearIdle = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };
  const abort = (error) => {
    if (abortError) return;
    abortError = error || fail("TIMEOUT", "网络请求超时");
    clearIdle();
    try { controller.abort(abortError); } catch {}
    try { if (raw && !raw.destroyed) raw.destroy(abortError); } catch {}
  };
  const armIdle = () => {
    clearIdle();
    idleTimer = setTimeout(() => abort(fail("TIMEOUT", "网络请求超时")), timeoutMs);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  };
  const onExternalAbort = () => {
    const reason = signal && signal.reason;
    abort(reason && reason.code ? reason : fail("SOURCE_LOAD", "请求已取消"));
  };

  const streams = [];
  let sink = null;
  try {
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    if (abortError) throw abortError;
    raw = Readable.fromWeb(response.body);
    raw.on("error", () => {});
    streams.push(raw);
    const watcher = new Transform({
      transform(chunk, _encoding, callback) {
        armIdle();
        callback(null, chunk);
      },
    });
    streams.push(watcher);
    for (const encoding of encodings.slice().reverse()) streams.push(createDecoder(encoding));

    let total = 0;
    const chunks = [];
    sink = new Writable({
      highWaterMark: 64 * 1024,
      write(chunk, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (total + buf.length > maxBytes) {
          callback(fail("TOO_BIG", label + "超过 " + maxLabel + " 上限"));
          return;
        }
        try {
          if (onOutputBytes) onOutputBytes(buf.length);
        } catch (error) {
          callback(error);
          return;
        }
        total += buf.length;
        chunks.push(buf);
        armIdle();
        callback();
      },
    });
    armIdle();
    await pipeline(...streams, sink, { signal: controller.signal });
    if (abortError) throw abortError;
    return Buffer.concat(chunks, total);
  } catch (error) {
    throw normalizeStreamError(error, abortError);
  } finally {
    clearIdle();
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    for (const stream of streams) {
      try { if (!stream.destroyed) stream.destroy(); } catch {}
    }
    try { if (sink && !sink.destroyed) sink.destroy(); } catch {}
  }
}

// 子进程只拿到运行源所需的最小环境，绝不下传管理令牌、更新令牌或部署配置。
function workerEnv() {
  const env = { NODE_ENV: process.env.NODE_ENV || "production" };
  for (const key of ["SystemRoot", "SYSTEMROOT", "TZ"]) {
    if (typeof process.env[key] === "string" && process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function parseMeta(code) {
  const id = RE_SPIDER_ID.exec(code) || RE_ID.exec(code);
  const name = RE_NAME.exec(code);
  const version = RE_VER.exec(code);
  const updateUrl = RE_UPDATE_URL.exec(code);
  return {
    id: id ? id[1] : "",
    name: name ? name[1] : "",
    version: version ? version[1] : "",
    updateUrl: updateUrl ? updateUrl[1] : "",
  };
}

export function validateMeta(code) {
  const meta = parseMeta(code);
  const problems = [];
  if (!meta.id) problems.push('缺少 id: "..."');
  else if (!/^[\w.\-]{1,64}$/.test(meta.id)) problems.push("id 只能包含字母、数字、下划线、点、横线（1–64 位）");
  if (!meta.name) problems.push('缺少 name: "..."');
  if (meta.version && !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(meta.version)) problems.push("version 不是 x.y.z 形式");
  if (!/\bspider\b/.test(code)) problems.push("没有 spider 对象");
  if (/^\s*(import|export)\s/m.test(code)) problems.push("含 ES Module 语法（沙箱不支持）");
  if (/\brequire\s*\(/.test(code)) problems.push("含 require()（沙箱不支持）");
  const missing = CORE_METHODS.filter((method) => !new RegExp("\\b" + method + "\\s*[:(]").test(code));
  if (missing.length) problems.push("缺少方法: " + missing.join(", "));
  return { meta, problems };
}

// 每个源一个独立子进程（Node Permission Model）：模块级状态（缓存、会话）在多次调用之间保留。
// 即使 JS 沙箱被绕过，子进程也只能读取 server/sources 下的运行层代码，无法读数据目录、
// 环境凭据或创建子进程；主进程仅通过 IPC 执行 fetch/返回结果，并强制执行限流与限长。
export class SourceRuntime {
  constructor({ code, meta, file, storageFile = null }) {
    this.code = code;
    this.meta = meta;
    this.file = file;
    // 仅 HGhubX 源使用：dataDir/source-storage 下的源级 KV 文件；为 null 时只保留内存态（自检/临时测试）。
    this.storageFile = storageFile;
    this.worker = null;
    this.loading = null;
    this.loadCancel = null;
    this.readyState = "idle";
    this.pendingCalls = new Map();
    this.callSeq = 0;
    this.logs = [];
    this.disposed = false;
    this.activeFetches = new Map();
    this.bootCall = null;
    this.fetchSemaphore = new Semaphore(FETCH_LIMITS.perSourceConcurrency);
  }

  pushLog(line) {
    this.logs.push(String(line).slice(0, LOG_CHARS));
    while (this.logs.length > LOG_LIMIT) this.logs.shift();
  }

  // 并发安全：同时到达的请求共享同一次装载。
  async ensure() {
    if (this.disposed) throw fail("SOURCE_LOAD", "源已释放");
    if (this.readyState === "ready" && this.worker) return;
    if (!this.loading) {
      this.loading = this.startWorker().finally(() => { this.loading = null; });
    }
    await this.loading;
  }

  startWorker() {
    if (this.disposed) return Promise.reject(fail("SOURCE_LOAD", "源已释放"));
    this.terminateWorker();
    const isHg = Boolean(this.meta && this.meta.type === "hghubx");
    const entry = isHg ? HGHUBX_WORKER_ENTRY : WORKER_ENTRY;
    let worker;
    try {
      const permissionArgs = [
        "--permission",
        "--allow-fs-read=" + WORKER_SOURCE_DIR,
      ];
      if (isHg) {
        permissionArgs.push("--allow-worker");
        // HGhubX 插件宿主会同步写源级 storage（临时文件 + rename），因此仅放行固定数据目录和当前源存储文件。
        if (this.storageFile) {
          // rename/持久化需要目录级读写；guest 没有 fs 权限，只能通过 host.storage 读写自己的固定文件。
          const storageDir = path.dirname(this.storageFile);
          permissionArgs.push("--allow-fs-read=" + storageDir);
          permissionArgs.push("--allow-fs-write=" + storageDir);
        }
      }
      worker = fork(entry, [], {
        execArgv: permissionArgs.concat([
          "--max-old-space-size=" + WORKER_OLD_MB,
          "--max-semi-space-size=" + WORKER_YOUNG_MB,
        ]),
        env: workerEnv(),
        serialization: "advanced",
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
    } catch (error) {
      return Promise.reject(fail("SOURCE_LOAD", "源运行时创建失败: " + String((error && error.message) || error)));
    }
    worker.unref();
    try { if (worker.channel && typeof worker.channel.unref === "function") worker.channel.unref(); } catch {}
    this.worker = worker;
    this.readyState = "starting";
    // init() 里的 fetch 也有限额；宿主在收到 ready / load-error 后回收 init 的遗留请求。
    this.bootCall = {
      id: "init", ended: false, fetchCount: 0, tokens: FETCH_LIMITS.callRateBurst,
      lastRefill: Date.now(), inflightBytes: 0, fetches: new Set(),
    };

    let cancelLoad = null;
    const bootPromise = new Promise((resolve, reject) => {
      let settled = false;
      let monitor = null;
      let lastBeat = Date.now();
      const heartbeatMs = positiveIntEnv("SOURCE_WORKER_HEARTBEAT_MS", 1000);
      const stallMs = Math.max(positiveIntEnv("SOURCE_WORKER_STALL_TIMEOUT_MS", 10000), heartbeatMs * 3);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.loadCancel === cancelLoad) this.loadCancel = null;
        if (error) {
          if (monitor) {
            clearInterval(monitor);
            if (this.workerMonitor === monitor) this.workerMonitor = null;
            monitor = null;
          }
          this.terminateWorker();
          reject(error);
        } else {
          // 加载成功后看门狗继续运行，覆盖调用期、await 后续微任务与定时器回调中的死循环。
          this.endBootCall(fail("SOURCE_LOAD", "源调用已结束，取消在途请求"));
          this.readyState = "ready";
          resolve();
        }
      };
      cancelLoad = (error) => finish(error || fail("SOURCE_LOAD", "源运行时已回收"));
      this.loadCancel = cancelLoad;
      const timer = setTimeout(() => {
        finish(fail("SOURCE_LOAD", "源脚本加载超时"));
      }, WORKER_LOAD_TIMEOUT);

      // 心跳看门狗：源脚本（含 await 之后的微任务、setTimeout 回调）如果在 guest 里死循环，
      // 会阻塞 worker 的事件循环导致心跳停止；这里在有限时间内回收并让在途调用失败。
      monitor = setInterval(() => {
        if (this.worker !== worker) {
          clearInterval(monitor);
          if (this.workerMonitor === monitor) this.workerMonitor = null;
          monitor = null;
          return;
        }
        if (Date.now() - lastBeat <= stallMs) return;
        const fired = monitor;
        monitor = null;
        clearInterval(fired);
        if (this.workerMonitor === fired) this.workerMonitor = null;
        this.pushLog("源进程心跳超时（" + stallMs + "ms 无响应），已回收");
        const stalled = fail("TIMEOUT", "源进程无响应，已回收");
        if (!settled) {
          finish(stalled);
          return;
        }
        this.terminateWorker();
        this.failPending(stalled);
      }, Math.max(25, Math.min(1000, Math.floor(heartbeatMs / 2))));
      if (monitor.unref) monitor.unref();
      this.workerMonitor = monitor;

      worker.on("message", (message) => {
        if (!message || typeof message !== "object") return;
        if (message.type === "log") { this.pushLog(message.line); return; }
        if (message.type === "heartbeat") { lastBeat = Date.now(); return; }
        if (message.type === "ready") { finish(); return; }
        if (message.type === "load-error") {
          finish(fail("SOURCE_LOAD", "源脚本执行失败: " + ((message.error && message.error.message) || "未知错误")));
          return;
        }
        if (message.type === "crash") {
          const failure = fail("SOURCE_CRASH", "源进程运行期异常: " + ((message.error && message.error.message) || "未知错误"));
          if (!settled) {
            finish(failure);
            return;
          }
          if (this.worker === worker) {
            this.worker = null;
            this.readyState = "dead";
          }
          this.failPending(failure);
          // 运行期异常后该 isolate 状态不可信，直接回收，避免留下半死进程。
          try { worker.kill(); } catch {}
          return;
        }
        if (message.type === "fetch") { this.handleFetch(message); return; }
        if (message.type === "result") { this.resolveCall(message); return; }
      });
      worker.on("error", (error) => {
        const failure = error && error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? fail("SOURCE_OOM", "源脚本内存超限")
          : fail("SOURCE_LOAD", "源脚本执行失败: " + String((error && error.message) || error));
        if (!settled) {
          finish(failure);
          this.failPending(failure);
          return;
        }
        // 已就绪后发生错误（含运行期 OOM）：标记不可用并让所有在途调用失败。
        if (this.worker === worker) {
          this.worker = null;
          this.readyState = "dead";
        }
        this.failPending(failure);
      });
      worker.on("exit", (code) => {
        if (!settled) {
          finish(fail("SOURCE_LOAD", "源进程异常退出: " + code));
          return;
        }
        if (this.worker === worker) {
          this.worker = null;
          this.readyState = "dead";
          this.failPending(fail("SOURCE_CRASH", "源进程异常退出: " + code));
        }
      });
      try {
        worker.send({
          type: "boot",
          code: this.code,
          file: this.file,
          heartbeatMs,
          callbackTimeoutMs: positiveIntEnv("SOURCE_TIMER_CALLBACK_TIMEOUT_MS", 5000),
          sourceType: isHg ? "hghubx" : "js",
          manifest: isHg ? this.meta.manifest : null,
          storageFile: isHg ? this.storageFile : null,
        }, (error) => {
          if (error) finish(fail("SOURCE_LOAD", "源脚本加载失败: " + String((error && error.message) || error)));
        });
      } catch (error) {
        finish(fail("SOURCE_LOAD", "源脚本加载失败: " + String((error && error.message) || error)));
      }
    });
    return bootPromise.finally(() => {
      if (this.loadCancel === cancelLoad) this.loadCancel = null;
    });
  }

  handleFetch(message) {
    const worker = this.worker;
    const payload = (message && message.payload && typeof message.payload === "object") ? message.payload : {};
    const send = (body) => {
      try {
        if (worker && this.worker === worker) worker.send(Object.assign({ type: "fetch-result", id: message.id }, body));
      } catch {}
    };
    const sendError = (error) => send({
      ok: false,
      error: {
        code: (error && error.code) || "HTTP_0",
        message: String((error && error.message) || "网络请求失败"),
      },
    });
    if (this.disposed || !worker || this.worker !== worker) {
      sendError(fail("SOURCE_LOAD", "源已释放"));
      return;
    }
    const pending = message.callId === "init" ? this.bootCall : this.pendingCalls.get(message.callId);
    if (!pending || pending.ended) {
      sendError(fail("SOURCE_LOAD", "源调用已结束，取消在途请求"));
      return;
    }
    try {
      takeFetchQuota(pending);
    } catch (error) {
      sendError(error);
      return;
    }
    const record = {
      id: message.id,
      callId: pending.id,
      call: pending,
      controller: new AbortController(),
      abortReason: null,
      bytes: 0,
      abort: null,
    };
    record.abort = (error) => {
      if (!record.abortReason) record.abortReason = error || fail("SOURCE_LOAD", "请求已取消");
      try { record.controller.abort(record.abortReason); } catch {}
    };
    pending.fetches.add(record);
    this.activeFetches.set(message.id, record);

    const run = async () => {
      let releaseSource = null;
      let releaseGlobal = null;
      try {
        if (record.abortReason) throw record.abortReason;
        releaseSource = await this.fetchSemaphore.acquire(record.controller.signal);
        if (record.abortReason) throw record.abortReason;
        releaseGlobal = await GLOBAL_FETCH_SEMAPHORE.acquire(record.controller.signal);
        if (record.abortReason) throw record.abortReason;
        const timeoutMs = Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : 12000;
        const response = await safeFetch(String(payload.url || ""), {
          method: String(payload.method || "GET").toUpperCase(),
          headers: payload.headers || {},
          body: payload.body,
          redirect: payload.redirect || "follow",
          timeoutMs,
          signal: record.controller.signal,
          allowPrivate: PRIVATE_FETCH_ALLOWED,
          message: "源脚本不允许访问内网地址（如确需内网，设置 ALLOW_PRIVATE_FETCH=1）",
        });
        if (record.abortReason) {
          await cancelResponseBody(response);
          throw record.abortReason;
        }
        const buffer = await readResponseLimited(response, {
          maxBytes: FETCH_LIMITS.maxResponseBytes,
          timeoutMs,
          signal: record.controller.signal,
          label: "源脚本请求的响应",
          onOutputBytes: (bytes) => {
            if (record.abortReason) throw record.abortReason;
            reserveInflightBytes(record.call, bytes);
            record.bytes += bytes;
          },
        });
        if (record.abortReason) throw record.abortReason;
        const headers = {};
        response.headers.forEach((value, key) => { headers[key] = value; });
        // Node/undici 的 Headers.forEach 会把多个 Set-Cookie 逐条回调，对象赋值只剩最后一条；
        // 用 getSetCookie() 取全量并按 ", " 合并保留（旧实现没有该 API 时保持 forEach 结果）。
        if (typeof response.headers.getSetCookie === "function") {
          const setCookies = response.headers.getSetCookie();
          if (Array.isArray(setCookies) && setCookies.length) headers["set-cookie"] = setCookies.join(", ");
        }
        send({
          ok: true,
          result: {
            status: response.status,
            ok: response.ok,
            url: response.url,
            headers: headers,
            text: buffer.toString("utf8"),
            bytes: new Uint8Array(buffer),
          },
        });
      } catch (error) {
        sendError(record.abortReason || error);
      } finally {
        try { if (releaseGlobal) releaseGlobal(); } catch {}
        try { if (releaseSource) releaseSource(); } catch {}
        releaseInflightBytes(record.call, record.bytes);
        record.bytes = 0;
        try { pending.fetches.delete(record); } catch {}
        if (this.activeFetches.get(message.id) === record) this.activeFetches.delete(message.id);
      }
    };
    run().catch(() => {});
  }

  abortCallFetches(callId, error) {
    for (const record of Array.from(this.activeFetches.values())) {
      if (record.callId === callId) record.abort(error);
    }
  }

  abortAllFetches(error) {
    for (const record of Array.from(this.activeFetches.values())) record.abort(error);
  }

  endBootCall(error) {
    const boot = this.bootCall;
    this.bootCall = null;
    if (!boot) return;
    boot.ended = true;
    this.abortCallFetches("init", error || fail("SOURCE_LOAD", "源调用已结束，取消在途请求"));
  }

  resolveCall(message) {
    const pending = this.pendingCalls.get(message.id);
    if (!pending) return;
    this.pendingCalls.delete(message.id);
    pending.ended = true;
    clearTimeout(pending.timer);
    this.abortCallFetches(pending.id, fail("SOURCE_LOAD", "源调用已结束，取消在途请求"));
    if (message.error) {
      const error = new Error(String((message.error && message.error.message) || "源执行失败"));
      error.code = (message.error && message.error.code) || "SOURCE_ERROR";
      this.pushLog("[" + pending.method + "] 失败 " + (Date.now() - pending.started) + "ms: " + error.message);
      pending.reject(error);
      return;
    }
    this.pushLog("[" + pending.method + "] ok " + (Date.now() - pending.started) + "ms");
    const json = message.json;
    if (json == null) { pending.resolve(null); return; }
    try { pending.resolve(JSON.parse(json)); } catch { pending.resolve(json); }
  }

  failPending(error) {
    const calls = Array.from(this.pendingCalls.values());
    this.pendingCalls.clear();
    this.abortAllFetches(error);
    for (const pending of calls) {
      pending.ended = true;
      clearTimeout(pending.timer);
      try { pending.reject(error); } catch {}
    }
  }

  terminateWorker() {
    const worker = this.worker;
    this.worker = null;
    this.readyState = "dead";
    if (this.workerMonitor) {
      clearInterval(this.workerMonitor);
      this.workerMonitor = null;
    }
    if (this.bootCall) {
      this.bootCall.ended = true;
      this.bootCall = null;
    }
    const cancelLoad = this.loadCancel;
    this.loadCancel = null;
    // 回收运行时也取消尚未装载完成的 ensure()，避免等待者永久挂起。
    if (cancelLoad) {
      try { cancelLoad(fail("SOURCE_LOAD", "源运行时已回收")); } catch {}
    }
    this.abortAllFetches(fail("SOURCE_LOAD", "源运行时已回收"));
    if (!worker) return;
    try { worker.removeAllListeners(); } catch {}
    try { worker.kill(); } catch {}
  }

  async call(method, args = [], timeoutMs = 40000) {
    await this.ensure();
    if (this.disposed || !this.worker || this.readyState !== "ready") throw fail("SOURCE_LOAD", "源运行时不可用");
    const id = ++this.callSeq;
    const started = Date.now();
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      const pending = {
        id: id,
        resolve: resolve,
        reject: reject,
        timer: null,
        method: method,
        started: started,
        ended: false,
        fetchCount: 0,
        tokens: FETCH_LIMITS.callRateBurst,
        lastRefill: Date.now(),
        inflightBytes: 0,
        fetches: new Set(),
      };
      const timer = setTimeout(() => {
        const current = this.pendingCalls.get(id);
        if (!current) return;
        this.pendingCalls.delete(id);
        current.ended = true;
        this.pushLog("[" + method + "] 超时 " + (Date.now() - started) + "ms");
        const error = fail("TIMEOUT", "源响应超时: " + method);
        this.abortCallFetches(id, error);
        // 只有最后一个在途调用超时才回收 worker；否则仅结束当前请求，避免误伤并发调用。
        if (this.pendingCalls.size === 0) {
          this.terminateWorker();
          this.failPending(error);
        }
        reject(error);
      }, timeoutMs);
      pending.timer = timer;
      this.pendingCalls.set(id, pending);
      try {
        worker.send({ type: "invoke", id: id, method: method, args: args });
      } catch (error) {
        clearTimeout(timer);
        pending.ended = true;
        this.pendingCalls.delete(id);
        reject(fail("SOURCE_LOAD", "源运行时不可用: " + String((error && error.message) || error)));
      }
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.bootCall = null;
    this.failPending(fail("SOURCE_LOAD", "源已释放"));
    this.terminateWorker();
  }
}
