// 服务端 HLS 转码：把红果的 H.266/VVC 档位转成 H.264 的分片 HLS（fMP4）后交给 hls.js 播放。
//
// 为什么不用旧的「管道 fMP4」：边转边推的碎片流没有 Content-Length、也不支持 Range，
// 浏览器拿到的 duration 会随时间一起长（等于「已产出多长就多长」），进度条总长是假的、
// 拖动会直接回到开头。改成 HLS 后，清单（EVENT 类型）会不断追加分片，播放器知道真实总时长，
// 也能按分片随机访问，拖动就不再失效。
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { fail } from "./errors.mjs";
import { QUALITIES } from "./stream.mjs";
import { transcodeAvailable, ensureTranscodeAvailable, ensureTranscodeEncoderInfo, stageVvcInput, stageHevcInput, stageHevcStream, pumpHevcStream, hevcTranscodeEnabled, dropStage, h264Args, shutdownTranscode } from "./transcode.mjs";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const HERE = path.dirname(fileURLToPath(import.meta.url));
// 数值型 env 统一校验：非有限值/空值回退默认，并夹到合理区间，避免 Infinity/NaN 让超时或并发上限失效。
function envNumber(name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
// 2 秒一个分片：转码慢于播放时等待粒度更小，2× 倍速下的卡顿更短、起播也更快。
const SEGMENT_SEC = 2;
const MAX_CONCURRENT = Math.floor(envNumber("TRANSCODE_MAX_CONCURRENT", 2, 1, 64));
// 槽位满时先排队等一会儿（默认 8s），而不是立刻 503——同一个人连看/多端同看时
// 1080P 才不会因为「刚好有 2 个转码在跑」被前端降成 540P。
const QUEUE_WAIT_MS = Math.floor(envNumber("TRANSCODE_QUEUE_WAIT_MS", 8000, 0, 120000));
// P0-2：转码任务若长时间无人取清单/分片（关页面、切走），就主动终止，别让 ffmpeg 白白占槽位与内存。
// 默认 5 分钟：覆盖常见暂停/缓冲，避免 60s 就回收导致回来播放时裸 404；测试可用 HLS_TC_IDLE_MS 缩短。
const IDLE_MS = Math.floor(envNumber("HLS_TC_IDLE_MS", 5 * 60 * 1000, 20, 24 * 60 * 60 * 1000));
// 转码结果留 30 分钟：够同一集被反复起播/拖动，也不会把临时目录撑爆（容器里 /tmp 是 tmpfs）。
const TTL_MS = Math.floor(envNumber("HLS_TC_TTL_MS", 30 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000));
// 单个转码任务的硬超时：ffmpeg 卡死时若不主动 kill，running 计数永不归零，最终把并发槽位占满导致转码永久不可用。
const JOB_TIMEOUT_MS = Math.floor(envNumber("TRANSCODE_JOB_TIMEOUT_MS", 10 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000));
// 空闲扫描间隔默认 15s；允许用环境变量缩短以做确定性测试。
const SWEEP_INTERVAL_MS = Math.floor(envNumber("HLS_TC_SWEEP_INTERVAL_MS", 15 * 1000, 10, 60 * 60 * 1000));
// 首片等待上限：仅用于测试注入；默认 25s，超时且任务仍存活时返回 BUSY（而非误报 UPSTREAM_ERROR）。
const FIRST_SEGMENT_WAIT_MS = Math.floor(envNumber("HLS_TC_FIRST_SEGMENT_WAIT_MS", 25000, 50, 10 * 60 * 1000));
// 目录按 DATA_DIR 派生实例标识隔离：同机不同实例不会扫描/清理对方的 hg-hls 根目录。
const INSTANCE_ID = createHash("sha256")
  .update(path.resolve(process.env.DATA_DIR || path.join(HERE, "..", "data")))
  .digest("hex")
  .slice(0, 12);
const ROOT = process.env.HLS_TC_ROOT
  ? path.resolve(String(process.env.HLS_TC_ROOT))
  : path.join(os.tmpdir(), "hg-hls", INSTANCE_ID);
const SEGMENT_RE = /^seg_\d{5}\.m4s$/;
const INIT_NAME = "init.mp4";
// 跨重启的转码结果磁盘缓存：独立于 ROOT 下的临时任务目录，stopAll/shutdown 不会删除，
// 新进程启动后同一 epId+quality 可直接复用已完成的 HLS 文件（新 gen），无需重新取流/转码。
// 可用 HLS_TC_CACHE_DIR 指定目录；HLS_TC_CACHE_TTL_MS 控制有效期；HLS_TC_CACHE_MAX_BYTES=0 可关闭。
const DISK_CACHE_VERSION = 1;
const DISK_CACHE_DIR = process.env.HLS_TC_CACHE_DIR
  ? path.resolve(String(process.env.HLS_TC_CACHE_DIR))
  : path.join(path.resolve(process.env.DATA_DIR || path.join(HERE, "..", "data")), "hls-cache");
const DISK_CACHE_TTL_MS = Math.floor(envNumber("HLS_TC_CACHE_TTL_MS", 24 * 60 * 60 * 1000, 60 * 1000, 30 * 24 * 60 * 60 * 1000));
const DISK_CACHE_MAX_BYTES = Math.floor(envNumber("HLS_TC_CACHE_MAX_BYTES", 2 * 1024 * 1024 * 1024, 0, 1024 * 1024 * 1024 * 1024));
const DISK_STATS = { hits: 0, misses: 0, publishes: 0, errors: 0, expired: 0, evictions: 0 };
const jobs = new Map();
let running = 0;
let shuttingDown = false;
let sweeper = null;
const STATS = { started: 0, done: 0, failed: 0, cancelled: 0, encoderFallbacks: 0, lastError: "", lastAt: 0 };
// 最近一个任务的阶段耗时（毫秒），用于定位起播瓶颈；只保留数值与档位名。
let lastTimings = null;

export function hlsTranscodeRoot() {
  return ROOT;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

// 启动时清理本实例 ROOT 下已死亡进程留下的任务目录：任务目录名带 -p<pid>- 归属，
// 同 DATA_DIR 的另一个活进程（含当前进程）目录与不同实例根目录都不会被误删。
export function cleanupStaleHlsDirs() {
  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(ROOT, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /-p(\d+)-[^-]*$/.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || pidAlive(pid)) continue;
    try {
      fs.rmSync(path.join(ROOT, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch { /* 下次启动再清 */ }
  }
  return removed;
}

export function hlsTranscodeStats() {
  const livePids = [];
  for (const job of jobs.values()) {
    const child = job.child;
    if (child && child.pid && child.exitCode === null && child.signalCode === null) livePids.push(child.pid);
  }
  return { available: transcodeAvailable(), active: running, jobs: jobs.size, queued: Array.from(jobs.values()).filter((job) => job.state === "preparing" && !job.slotHeld).length, limit: MAX_CONCURRENT, queueWaitMs: QUEUE_WAIT_MS, ttlMs: TTL_MS, jobTimeoutMs: JOB_TIMEOUT_MS, idleMs: IDLE_MS, shuttingDown, livePids, ...STATS, diskCache: { ...DISK_STATS, ttlMs: DISK_CACHE_TTL_MS, maxBytes: DISK_CACHE_MAX_BYTES }, lastTimings };
}

// 磁盘缓存目录统计（按需扫描，不放进高频 hlsTranscodeStats 热路径）。
export function hlsDiskCacheStats() {
  const out = { dir: DISK_CACHE_DIR, version: DISK_CACHE_VERSION, ttlMs: DISK_CACHE_TTL_MS, maxBytes: DISK_CACHE_MAX_BYTES, entries: 0, bytes: 0, ...DISK_STATS };
  let entries = [];
  try { entries = fs.readdirSync(DISK_CACHE_DIR, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(DISK_CACHE_DIR, entry.name, "meta.json"), "utf8"));
      if (meta && meta.version === DISK_CACHE_VERSION) { out.entries += 1; out.bytes += Number(meta.bytes) || 0; }
    } catch { /* 损坏目录由 sweep 清理 */ }
  }
  return out;
}

function jobKey(epId, quality) {
  return String(epId) + "-" + String(quality);
}

function safeJobKey(key) {
  return key.replace(/[^A-Za-z0-9_.-]/g, "_");
}

// 访问刷新：HEAD 清单、GET 清单与分片都算活跃，同时推进 lastAccess 与 touched，供 idle 与 TTL 使用；失败任务不再续命。
function touchJob(job, now = Date.now()) {
  if (!job || job.state === "failed") return;
  job.lastAccess = now;
  job.touched = now;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cancellationError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason == null ? "转码任务已取消" : String(reason));
  error.name = "AbortError";
  return error;
}

function throwIfCancelled(job) {
  if (job.controller.signal.aborted) throw cancellationError(job.controller.signal);
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancellationError(signal));
    const onAbort = () => { clearTimeout(timer); reject(cancellationError(signal)); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// 即使底层 provider/cache 还没有真正中断请求，也让准备阶段在取消/超时后立刻退出，绝不继续 spawn。
function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancellationError(signal));
    let done = false;
    const onAbort = () => { if (done) return; done = true; reject(cancellationError(signal)); };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { if (done) return; done = true; signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { if (done) return; done = true; signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

// 准备阶段若在 abort 之后才 resolve 出暂存目录，也要负责回收，避免取消后泄漏 hg-tc 目录。
function raceStage(factory, signal) {
  const task = Promise.resolve().then(factory);
  task.then((staged) => {
    if (signal.aborted && staged && staged.dir) dropStage(staged.dir);
  }, () => {});
  return raceAbort(task, signal);
}

// 先同步占住 jobs[key]，再异步等槽位：等待期间同 key 的请求只会复用这个任务，不会双建、不会覆盖目录。
async function acquireSlot(job) {
  const signal = job.controller.signal;
  const deadline = Date.now() + QUEUE_WAIT_MS;
  while (running >= MAX_CONCURRENT) {
    throwIfCancelled(job);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const error = fail("BUSY", "同时转码数已达上限（" + MAX_CONCURRENT + "），请稍后重试");
      error.retryAfter = 3;
      throw error;
    }
    await sleepAbortable(Math.min(150, remaining), signal);
  }
  throwIfCancelled(job);
  // 从这里到 running++ 没有 await，槽位授予是原子的。
  job.slotHeld = true;
  running += 1;
  STATS.started += 1;
}

// 槽位只在这里释放一次（runJob 的 finally）；调用方都等到 ffmpeg close 后才走到这里。
function releaseSlot(job) {
  if (job.slotHeld) {
    job.slotHeld = false;
    running = Math.max(0, running - 1);
  }
  job.released = true;
  job.touched = Date.now();
}

function timingSnapshot(job, phase) {
  const t = job.timings || {};
  const base = job.startedAt;
  const span = (from, to) => (Number.isFinite(t[from]) && Number.isFinite(t[to]) ? t[to] - t[from] : -1);
  return {
    phase,
    at: Date.now(),
    epId: /^\d{1,30}$/.test(String(job.epId)) ? job.epId : "",
    quality: String(job.quality || ""),
    cacheHit: Boolean(t.cacheHit),
    diskCacheHit: Boolean(job.diskCacheHit),
    slotWaitMs: Number.isFinite(t.slotAt) ? t.slotAt - base : -1,
    streamMs: span("slotAt", "streamAt"),
    stageMs: span("streamAt", "stageAt"),
    spawnMs: span("stageAt", "spawnAt"),
    firstSegmentMs: span("spawnAt", "firstSegmentAt"),
    firstSegmentTotalMs: Number.isFinite(t.firstSegmentAt) ? t.firstSegmentAt - base : -1,
    doneMs: Number.isFinite(t.doneAt) ? t.doneAt - base : -1,
    headBytes: Number.isFinite(t.headBytes) ? t.headBytes : -1,
  };
}

function markFirstSegment(job) {
  if (!job || Number.isFinite(job.timings && job.timings.firstSegmentAt)) return;
  if (!job.timings) job.timings = {};
  job.timings.firstSegmentAt = Date.now();
  lastTimings = timingSnapshot(job, "first-segment");
  logJob(job.logger, { event: "hls_first_segment", ...lastTimings });
}

function logJob(logger, payload) {
  if (typeof logger !== "function") return;
  try { logger(payload); } catch { /* 日志回调不能影响槽位释放 */ }
}

// 注入 spawnImpl 的测试默认不读写持久缓存（避免假的转码输出污染真实缓存，也不改变既有“重建必须 spawn”的断言）；
// 传 diskCache:true 可显式启用，用于验证跨实例复用。
function diskCacheAllowed(diskCache, spawnImpl) {
  if (DISK_CACHE_MAX_BYTES <= 0) return false;
  if (diskCache === false) return false;
  if (diskCache === true) return true;
  return typeof spawnImpl !== "function";
}

// 读取并严格校验一个缓存条目：版本/分片时长/剧集/档位必须匹配，清单与它引用的全部分片及 init 必须存在且非空。
function readDiskCacheEntry(epId, quality) {
  const key = safeJobKey(jobKey(epId, quality));
  const dir = path.join(DISK_CACHE_DIR, key);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    if (!meta || meta.version !== DISK_CACHE_VERSION || meta.segmentSec !== SEGMENT_SEC) return null;
    if (String(meta.epId) !== String(epId) || String(meta.quality) !== String(quality)) return null;
    if (!Number.isFinite(meta.completedAt) || !Number.isFinite(meta.lastAccess)) return null;
    const initStat = fs.statSync(path.join(dir, INIT_NAME));
    if (!initStat.isFile() || initStat.size <= 0) return null;
    const playlist = fs.readFileSync(path.join(dir, "index.m3u8"), "utf8");
    const lines = playlist.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && line.charAt(0) !== "#");
    if (!lines.length) return null;
    for (const line of lines) {
      // 清单只允许纯分片文件名：带路径/URL 的行一律视为损坏条目，避免把外部地址带进播放列表。
      if (!SEGMENT_RE.test(line)) return null;
      const stat = fs.statSync(path.join(dir, line));
      if (!stat.isFile() || stat.size <= 0) return null;
    }
    return { dir, key, meta };
  } catch {
    return null;
  }
}

function writeMetaAtomic(dir, meta) {
  const target = path.join(dir, "meta.json");
  const tmp = target + ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex");
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta));
    fs.renameSync(tmp, target);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    try { fs.writeFileSync(target, JSON.stringify(meta)); } catch { /* 访问时间更新失败不影响命中 */ }
  }
}

// 发布：把已完成的临时任务文件复制到 CACHE_ROOT/.tmp-*，写 meta 后原子改名成最终条目。
// 任何失败只记录计数，不影响已完成的转码播放（临时目录仍可用到 TTL/stopAll）。
async function publishDiskCache(job) {
  if (!job.diskCacheEnabled || job.persistent || job.state !== "done" || DISK_CACHE_MAX_BYTES <= 0) return;
  let names = [];
  try {
    names = fs.readdirSync(job.dir).filter((name) => name === "index.m3u8" || name === INIT_NAME || SEGMENT_RE.test(name));
  } catch {
    return;
  }
  if (!names.includes("index.m3u8") || !names.includes(INIT_NAME) || !names.some((name) => SEGMENT_RE.test(name))) return;
  fs.mkdirSync(DISK_CACHE_DIR, { recursive: true });
  const key = safeJobKey(job.key);
  const finalDir = path.join(DISK_CACHE_DIR, key);
  const tmpDir = path.join(DISK_CACHE_DIR, ".tmp-" + process.pid + "-" + job.gen.slice(0, 16));
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    let bytes = 0;
    for (const name of names) {
      const src = path.join(job.dir, name);
      const dst = path.join(tmpDir, name);
      await fs.promises.copyFile(src, dst);
      bytes += fs.statSync(dst).size;
    }
    const now = Date.now();
    const meta = {
      version: DISK_CACHE_VERSION,
      epId: job.epId,
      quality: job.quality,
      encoder: job.encoder || "",
      segmentSec: SEGMENT_SEC,
      completedAt: now,
      lastAccess: now,
      bytes,
      files: names.length,
    };
    writeMetaAtomic(tmpDir, meta);
    // 期间若已有别的实例发布了有效条目则保留它；损坏/过期条目替换掉。
    if (readDiskCacheEntry(job.epId, job.quality)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return;
    }
    if (fs.existsSync(finalDir)) fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, finalDir);
    DISK_STATS.publishes += 1;
    sweepDiskCache();
  } catch (error) {
    DISK_STATS.errors += 1;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// 按有效期与总大小 LRU 回收磁盘缓存；正被内存任务引用的条目（命中后正在播放）不删。
function sweepDiskCache(now = Date.now()) {
  if (DISK_CACHE_MAX_BYTES <= 0) return;
  let entries = [];
  try { entries = fs.readdirSync(DISK_CACHE_DIR, { withFileTypes: true }); } catch { return; }
  const referenced = new Set();
  for (const job of jobs.values()) if (job.persistent && job.dir) referenced.add(path.resolve(job.dir));
  const kept = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(DISK_CACHE_DIR, entry.name);
    if (entry.name.startsWith(".tmp-")) {
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > 10 * 60 * 1000) fs.rmSync(full, { recursive: true, force: true });
      } catch { /* ignore */ }
      continue;
    }
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(full, "meta.json"), "utf8")); } catch { /* 损坏 */ }
    const valid = meta && meta.version === DISK_CACHE_VERSION && meta.segmentSec === SEGMENT_SEC
      && Number.isFinite(meta.completedAt) && Number.isFinite(meta.lastAccess);
    if (!valid) {
      if (!referenced.has(path.resolve(full))) {
        try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* 下次再清 */ }
      }
      continue;
    }
    if (now - meta.lastAccess > DISK_CACHE_TTL_MS && !referenced.has(path.resolve(full))) {
      try { fs.rmSync(full, { recursive: true, force: true }); DISK_STATS.expired += 1; } catch { /* ignore */ }
      continue;
    }
    kept.push({ dir: full, meta });
  }
  kept.sort((a, b) => a.meta.lastAccess - b.meta.lastAccess);
  let total = kept.reduce((sum, item) => sum + (Number(item.meta.bytes) || 0), 0);
  for (const item of kept) {
    if (total <= DISK_CACHE_MAX_BYTES) break;
    if (referenced.has(path.resolve(item.dir))) continue;
    try {
      fs.rmSync(item.dir, { recursive: true, force: true });
      total -= Number(item.meta.bytes) || 0;
      DISK_STATS.evictions += 1;
    } catch { /* ignore */ }
  }
}

function initDiskCache() {
  if (DISK_CACHE_MAX_BYTES <= 0) return;
  try { fs.mkdirSync(DISK_CACHE_DIR, { recursive: true }); } catch { return; }
  // 启动时只清理超过 10 分钟的 .tmp-* 半成品：同机滚动重启或共享 DATA_DIR 的其它进程可能正在发布，
  // 不能按名字删掉它们正在写入的目录；更近的残留交给 sweepDiskCache 到期回收。
  try {
    for (const entry of fs.readdirSync(DISK_CACHE_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(".tmp-")) continue;
      const full = path.join(DISK_CACHE_DIR, entry.name);
      try {
        if (Date.now() - fs.statSync(full).mtimeMs > 10 * 60 * 1000) fs.rmSync(full, { recursive: true, force: true });
      } catch { /* 另一个实例刚删除或正在使用，忽略 */ }
    }
  } catch { /* ignore */ }
  sweepDiskCache();
}

async function createJob({ provider, epId, quality, logger, cache = null, spawnImpl = null, diskCache = undefined }) {
  if (shuttingDown) {
    const closing = fail("BUSY", "服务正在关闭，转码不可用");
    closing.retryAfter = 3;
    throw closing;
  }
  // 编码器探测异步单飞（不再 execFileSync 阻塞事件循环）；await 之后到 jobs.set 之间仍全部同步，保持原子占位。
  const encInfo = await ensureTranscodeEncoderInfo();
  if (shuttingDown) {
    const closing = fail("BUSY", "服务正在关闭，转码不可用");
    closing.retryAfter = 3;
    throw closing;
  }
  const key = jobKey(epId, quality);
  const existing = jobs.get(key);
  if (existing) {
    // 失败任务不能永久缓存：否则同一集同档在 TTL(30min) 内永远命中失败结果、无法重试。
    // 只有已经退出并释放槽位的失败任务才可被替换。
    if (existing.state === "failed" && existing.released) {
      if (jobs.get(key) === existing) jobs.delete(key);
      fs.rmSync(existing.dir, { recursive: true, force: true });
    } else {
      existing.touched = Date.now();
      existing.lastAccess = Date.now();
      return existing;
    }
  }
  const diskAllowed = diskCacheAllowed(diskCache, spawnImpl);
  if (diskAllowed) {
    const cached = readDiskCacheEntry(epId, quality);
    const now = Date.now();
    if (cached && now - cached.meta.lastAccess <= DISK_CACHE_TTL_MS) {
      DISK_STATS.hits += 1;
      writeMetaAtomic(cached.dir, { ...cached.meta, lastAccess: now });
      const controller = new AbortController();
      const job = {
        key,
        gen: randomBytes(18).toString("base64url"),
        epId: String(epId),
        quality: String(quality),
        dir: cached.dir,
        playlist: path.join(cached.dir, "index.m3u8"),
        state: "done",
        error: "",
        touched: now,
        lastAccess: now,
        startedAt: now,
        child: null,
        cancelled: false,
        cancelKind: "",
        cancelReason: "",
        controller,
        slotHeld: false,
        released: true,
        spawnImpl: null,
        dirRemoved: false,
        logger: typeof logger === "function" ? logger : null,
        // firstSegmentAt 留给 waitForPlaylist→markFirstSegment 打点，lastTimings 才能反映这次命中。
        timings: { doneAt: now },
        persistent: true,
        diskCacheHit: true,
        diskCacheEnabled: true,
        diskCacheKey: cached.key,
      };
      job.encoder = cached.meta.encoder || encInfo.active;
      if (encInfo.configured !== encInfo.active) STATS.encoderFallbacks += 1;
      jobs.set(key, job);
      job.promise = Promise.resolve();
      return job;
    }
    if (cached) {
      // 超过缓存有效期的条目不再复用，顺手删掉；本轮按 miss 重新转码。
      try { fs.rmSync(cached.dir, { recursive: true, force: true }); DISK_STATS.expired += 1; } catch { /* ignore */ }
    }
    DISK_STATS.misses += 1;
  }
  fs.mkdirSync(ROOT, { recursive: true });
  // 每个任务独占一个目录：即使旧任务目录还没来得及异步删除，新任务也不会写入/移除别人的分片。
  // 目录名内含创建进程 pid，供下次启动只回收已死亡进程的遗留目录。
  const safeKey = safeJobKey(key);
  const dir = fs.mkdtempSync(path.join(ROOT, safeKey + "-p" + process.pid + "-"));
  const controller = new AbortController();
  const job = {
    key,
    // F10：每次新建转码任务都生成不可预测的代次，清单里的分片/初始化地址都带 ?gen=。
    // 旧任务被回收/重建/重启/换编码器后 gen 自然不同，旧 URL 无法命中新任务。
    gen: randomBytes(18).toString("base64url"),
    epId: String(epId),
    quality: String(quality),
    dir,
    playlist: path.join(dir, "index.m3u8"),
    state: "preparing",
    error: "",
    touched: Date.now(),
    lastAccess: Date.now(),
    startedAt: Date.now(),
    child: null,
    cancelled: false,
    cancelKind: "",
    cancelReason: "",
    controller,
    slotHeld: false,
    released: false,
    spawnImpl: typeof spawnImpl === "function" ? spawnImpl : null,
    dirRemoved: false,
    logger: typeof logger === "function" ? logger : null,
    timings: {},
    persistent: false,
    diskCacheHit: false,
    diskCacheEnabled: diskAllowed,
    diskCacheKey: safeKey,
  };
  job.encoder = encInfo.active;
  if (encInfo.configured !== encInfo.active) STATS.encoderFallbacks += 1;
  // 到此为止全部是同步操作；原子占位后其他请求只会拿到同一个 job。
  jobs.set(key, job);
  job.promise = runJob(job, { provider, logger, cache });
  return job;
}

// 启动并等待 ffmpeg 真正退出（close，不只是 exit）。取消/超时时先 SIGKILL 并关 stdin，等 close 后
// 才由 runJob 的 finally 释放槽位，期间槽位仍被占用但任务状态保持 preparing/running。
function runFfmpeg(job, args, staged) {
  return new Promise((resolve) => {
    const signal = job.controller.signal;
    let child = null;
    let stderr = "";
    let settled = false;
    const finish = (ok, message) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve({ ok, message });
    };
    function onAbort() {
      try { if (child && child.stdin && !child.stdin.destroyed) child.stdin.destroy(); } catch { /* 已关闭 */ }
      try { if (child) child.kill("SIGKILL"); } catch { /* 进程可能刚好自行退出 */ }
    }
    try {
      const streaming = Boolean(staged && staged.kind === "hevc-stream");
      const spawnFn = typeof job.spawnImpl === "function" ? job.spawnImpl : spawn;
      child = spawnFn(FFMPEG, args, { cwd: job.dir, windowsHide: true, stdio: [streaming ? "pipe" : "ignore", "ignore", "pipe"] });
      if (!job.timings) job.timings = {};
      job.timings.spawnAt = Date.now();
    } catch (error) {
      return finish(false, "转码进程启动失败：" + String((error && error.message) || error));
    }
    job.child = child;
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    if (child.stderr) child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    if (staged && staged.kind === "hevc-stream") {
      // pump 的失败交由 close/error 统一处理；取消时它也可能因分片请求未返回而悬挂，但不再有写权限。
      pumpHevcStream(child, staged, signal).catch(() => {
        try { if (child.stdin && !child.stdin.destroyed) child.stdin.destroy(); } catch { /* 已关闭 */ }
      });
    }
    child.once("error", (error) => {
      finish(false, "转码进程启动失败：" + String((error && error.message) || error));
    });
    child.once("close", (code, exitSignal) => {
      if (code === 0) return finish(true);
      finish(false, (stderr || "ffmpeg 退出码 " + (code == null ? String(exitSignal || "unknown") : code)).slice(-400));
    });
  });
}

async function runJob(job, { provider, logger, cache = null }) {
  const signal = job.controller.signal;
  let staged = null;
  let deadlineTimer = null;
  try {
    // 总截止时间从真正开始执行就计时，覆盖排队、取流、预处理与整个 ffmpeg 生命周期。
    deadlineTimer = setTimeout(() => {
      if (signal.aborted) return;
      job.cancelKind = "timeout";
      job.cancelReason = "转码超时（超过 " + Math.round(JOB_TIMEOUT_MS / 1000) + " 秒），已终止";
      job.controller.abort(new Error(job.cancelReason));
    }, JOB_TIMEOUT_MS);
    if (deadlineTimer.unref) deadlineTimer.unref();
    await acquireSlot(job);
    job.timings.slotAt = Date.now();
    throwIfCancelled(job);
    // 解密缓存里已经有完整文件时，转码直接读本地，不再重复取址/解密；没有才回上游。
    // F02：缓存命中还必须与本次转码请求的编码/真实档位匹配（例如 720p 任务命中的 compat/h264 360p
    // 回落实体不可转码），不匹配时丢弃缓存并回退 provider.stream 重新取流，而不是直接报上游冷却。
    const sourceUsable = (candidate) => {
      if (!candidate) return false;
      const codec = String(candidate.codec || "").trim().toLowerCase();
      const actual = String(candidate.quality ?? candidate.actual ?? "").trim().toLowerCase();
      if (actual !== String(job.quality).toLowerCase()) return false;
      if (codec === "vvc") return true;
      if (codec === "hevc" && hevcTranscodeEnabled()) return true;
      return false;
    };
    let stream = null;
    let cacheHit = false;
    if (cache) {
      try {
        stream = await raceAbort(Promise.resolve().then(() => cache.open(job.epId, job.quality)), signal);
      } catch (error) {
        if (signal.aborted) throw cancellationError(signal);
        stream = null;
      }
      if (stream && !sourceUsable(stream)) stream = null;
      if (stream) cacheHit = true;
    }
    if (!stream) {
      stream = await raceAbort(Promise.resolve().then(() => provider.stream(job.epId, { quality: job.quality, signal })), signal);
    }
    job.timings.streamAt = Date.now();
    job.timings.cacheHit = cacheHit;
    throwIfCancelled(job);
    const codec = String(stream.codec || "").trim().toLowerCase();
    const actualQuality = String(stream.quality ?? stream.actual ?? "").trim().toLowerCase();
    // 官方高清通道不可用（限流/熔断）时，provider 会静默回落成 360P 的 H.264 兼容流。
    // 那不是 VVC/HEVC，硬拿去转码只会在 mp4 解析处报「找不到视频轨」，对用户毫无意义；
    // 这里直接给出可读原因，让前端提示「稍后重试 / 选 360P」。
    if (!sourceUsable(stream)) {
      if (codec === "vvc" || (codec === "hevc" && hevcTranscodeEnabled())) {
        throw fail(
          "UPSTREAM_COOLDOWN",
          "上游实际返回 " + (actualQuality || "未知档位") + "（" + codec + "），与请求的 " + job.quality + " 档不一致，无法提供 " + job.quality + " 转码；请稍后重试，或改选其它档位"
        );
      }
      throw fail(
        "UPSTREAM_COOLDOWN",
        "官方高清通道暂时不可用（当前已回落 " + (actualQuality || "360P") + "），无法提供 " + job.quality + " 转码；请稍后重试，或直接选择 360P 兼容线路"
      );
    }
    if (codec === "vvc") {
      staged = await raceStage(() => stageVvcInput(stream, signal), signal);
    } else {
      // P0-1：先试「边下边转」（只读到 moov 就开转），失败再回落到整集下载。
      staged = await raceStage(() => stageHevcStream(stream, signal), signal);
      throwIfCancelled(job);
      if (!staged) staged = await raceStage(() => stageHevcInput(stream, signal), signal);
    }
    job.timings.stageAt = Date.now();
    job.timings.headBytes = Number(staged && (staged.headLen || staged.bytesIn)) || 0;
    throwIfCancelled(job);
    job.state = "running";
    // 每 SEGMENT_SEC 秒一个分片，并强制在同样整数倍处插关键帧——否则 x264 默认 GOP 会让分片忽长忽短，
    // hls.js 的起播/拖动都会变慢。EVENT 类型清单允许播放中继续追加分片。
    const args = h264Args(staged, { encoder: job.encoder }).concat([
      "-force_key_frames", `expr:gte(t,n_forced*${SEGMENT_SEC})`,
      "-f", "hls",
      "-hls_time", String(SEGMENT_SEC),
      "-hls_list_size", "0",
      "-hls_playlist_type", "event",
      "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", INIT_NAME,
      "-hls_segment_filename", "seg_%05d.m4s",
      "-hls_flags", "temp_file+independent_segments",
      "index.m3u8",
    ]);
    const result = await runFfmpeg(job, args, staged);
    throwIfCancelled(job);
    if (!result.ok) throw new Error(result.message || "转码失败");
    job.state = "done";
    job.error = "";
    job.timings.doneAt = Date.now();
    STATS.done += 1;
    STATS.lastAt = Date.now();
    if (Number.isFinite(job.timings.firstSegmentAt)) lastTimings = timingSnapshot(job, "done");
    // 先发布持久缓存（最佳努力），再记完成日志；发布失败不影响本次播放，也不改 job.state。
    if (job.diskCacheEnabled) {
      try { await publishDiskCache(job); } catch { DISK_STATS.errors += 1; }
    }
    logJob(logger, { event: "hls_transcode_done", epId: job.epId, quality: job.quality, encoder: job.encoder, timings: timingSnapshot(job, "done") });
  } catch (error) {
    if (job.cancelKind === "idle" || job.cancelled) {
      job.state = "failed";
      job.error = job.cancelReason || "无人观看，已自动取消转码";
      STATS.cancelled += 1;
      STATS.lastAt = Date.now();
      logJob(logger, { event: "hls_transcode_cancelled", epId: job.epId, quality: job.quality });
    } else {
      job.state = "failed";
      job.error = job.cancelKind === "timeout" ? job.cancelReason : String((error && error.message) || error);
      job.failureCode = error && error.code;
      STATS.failed += 1;
      STATS.lastError = job.error;
      STATS.lastAt = Date.now();
      logJob(logger, { event: "hls_transcode_failed", epId: job.epId, quality: job.quality, encoder: job.encoder, error: job.error });
    }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    job.child = null;
    if (staged && staged.dir) dropStage(staged.dir);
    // 失败/取消（含超时、空闲、关停）的任务不再可播放：立即回收目录，不等 30 分钟 TTL。
    if (job.state === "failed") {
      try {
        fs.rmSync(job.dir, { recursive: true, force: true });
        job.dirRemoved = true;
      } catch { /* 交由 stopAll / 启动清理兜底 */ }
    }
    releaseSlot(job);
  }
}

// 等清单出现且至少写好一个分片：ffmpeg 要先转完第一个 4 秒分片才会落盘清单。
function waitForPlaylist(job, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (job.state === "failed") return resolve(false);
      try {
        const text = fs.readFileSync(job.playlist, "utf8");
        if (text.indexOf(".m4s") !== -1) { markFirstSegment(job); return resolve(true); }
      } catch {
        /* 清单还没写出来 */
      }
      if (job.state === "done") { if (fs.existsSync(job.playlist)) markFirstSegment(job); return resolve(fs.existsSync(job.playlist)); }
      if (Date.now() - started >= timeoutMs) return resolve(false);
      // 首片落盘到清单响应之间不应再白等一个长轮询周期：30ms 粒度最多多等约 30ms，也压低平均等待。
      setTimeout(tick, 30);
    };
    tick();
  });
}

function checkParams(req, quality, transcodeReady = false, available = false) {
  if (!(transcodeReady === true || available === true)) {
    throw fail(
      "CODEC_UNSUPPORTED",
      "该档位是 H.266/VVC 编码，浏览器无法解码，且服务端未安装 ffmpeg（设置 FFMPEG_PATH 后可用转码播放）"
    );
  }
  if (!["GET", "HEAD"].includes(req.method)) throw fail("BAD_METHOD", "只支持 GET / HEAD");
  if (!QUALITIES.has(String(quality))) throw fail("BAD_INPUT", "清晰度参数无效");
}

function playlistHeaders(job) {
  return {
    "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
    "cache-control": "no-store",
    "x-stream-transcode": "1",
    "x-stream-quality": job.quality,
    "x-hls-state": job.state,
  };
}

// HEAD 只查既有任务/元数据：绝不 createJob、不调用 provider、不等待/读取或改写完整清单。
function servePlaylistHead({ epId, quality, res }) {
  const job = jobs.get(jobKey(epId, quality));
  if (!job) throw fail("NOT_FOUND", "转码任务不存在（HEAD 仅查询已有任务，请先 GET 清单）");
  touchJob(job);
  let ready = false;
  try {
    const stat = fs.statSync(job.playlist);
    ready = stat.isFile();
  } catch { /* 清单尚未落盘 */ }
  if (ready) {
    // 与 GET 同头但不带 content-length：改写后的清单长度需读全文件才能算出，HEAD 不做该读取。
    res.writeHead(200, playlistHeaders(job));
    return res.end();
  }
  if (job.state === "failed") throw fail("UPSTREAM_ERROR", "转码失败：" + (job.error || "未知错误"));
  const pending = fail("BUSY", "转码清单尚未就绪，请先 GET 清单");
  pending.retryAfter = 1;
  throw pending;
}

// GET /api/tc/:epId/:q/index.m3u8 —— 返回（并在需要时启动）该档位的转码清单。
export async function serveTranscodePlaylist({ provider, epId, quality, req, res, logger, authSuffix = "", cache = null, spawnImpl = null, transcodeReady = false, diskCache = undefined }) {
  if (req.method === "HEAD") {
    if (!QUALITIES.has(String(quality))) throw fail("BAD_INPUT", "清晰度参数无效");
    if (!/^\d{1,30}$/.test(String(epId))) throw fail("BAD_INPUT", "剧集 id 无效");
    return servePlaylistHead({ epId, quality, res });
  }
  // 探测异步单飞且只在这里等待；HEAD 不等待/不探测。
  const available = transcodeReady === true ? true : await ensureTranscodeAvailable();
  checkParams(req, quality, transcodeReady, available);
  if (!/^\d{1,30}$/.test(String(epId))) throw fail("BAD_INPUT", "剧集 id 无效");
  const job = await createJob({ provider, epId, quality, logger, cache, spawnImpl, diskCache });
  touchJob(job);
  const ok = await waitForPlaylist(job, job.state === "done" ? 2000 : FIRST_SEGMENT_WAIT_MS);
  if (!ok) {
    if (job.state === "failed" && job.failureCode === "BUSY") {
      const busy = fail("BUSY", job.error || "同时转码数已达上限，请稍后重试");
      busy.retryAfter = 3;
      throw busy;
    }
    if (job.state === "failed") throw fail("UPSTREAM_ERROR", "转码失败：" + (job.error || "未知错误"));
    // 首片等待超时但任务仍在 preparing/running：不是失败，返回 503 BUSY + Retry-After，客户端稍后重试即可复用同一任务。
    if (job.state === "preparing" || job.state === "running") {
      const busy = fail("BUSY", "转码仍在进行中（首个分片尚未就绪），请稍后重试");
      busy.retryAfter = 3;
      throw busy;
    }
    throw fail("UPSTREAM_ERROR", "转码超时（首个分片未就绪），请稍后重试");
  }
  const raw = fs.readFileSync(job.playlist, "utf8");
  // 分片/初始化段必须写成绝对路径：hls.js 按「清单所在目录」解析相对地址时会丢掉 at 口令，
  // 带访问口令的部署下所有分片都会 401。
  const base = "/api/tc/" + encodeURIComponent(job.epId) + "/" + encodeURIComponent(job.quality);
  const query = mediaQuery(job.gen, authSuffix);
  const text = raw
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.indexOf("#EXT-X-MAP:") === 0) {
        return trimmed.replace(/URI="([^"]*)"/, (_m, uri) => 'URI="' + base + "/" + String(uri).split(/[\\/]/).pop() + query + '"');
      }
      if (trimmed.charAt(0) === "#") return line;
      return base + "/" + String(trimmed).split(/[\\/]/).pop() + query;
    })
    .join("\n");
  res.writeHead(200, { ...playlistHeaders(job), "content-length": Buffer.byteLength(text) });
  return res.end(text);
}

// 已完成分片/初始化段一旦原子落盘即不可变：允许浏览器私有缓存长期复用；带 at 口令也只进私有缓存。
// 仅对带当前任务代次 gen 的 URL 下发（见 serveTranscodeFile 的 gen 校验）；无/旧/错 gen 一律 404 no-store。
const IMMUTABLE_CACHE = "private, max-age=31536000, immutable";

// 清单里的分片/初始化地址查询串：gen 必带，访问口令 authSuffix（'?at=x' 或 '&at=x' 或 ''）统一拼成 &at=...
function mediaQuery(gen, authSuffix) {
  const extra = String(authSuffix || "").replace(/^[?&]+/, "").replace(/[?&]+$/, "");
  return "?gen=" + encodeURIComponent(gen) + (extra ? "&" + extra : "");
}

// 分片/初始化请求的 gen 从原始 URL 查询串解析（http.mjs 只传 req，不传 gen）。
function genFromRequest(req) {
  const raw = req && typeof req.url === "string" ? req.url : "";
  if (!raw) return "";
  try {
    return new URL(raw, "http://localhost").searchParams.get("gen") || "";
  } catch {
    return "";
  }
}

// 导出纯函数便于单测：ETag 由「任务代次（可选）+ 分片文件名 + 字节数 + mtime」构成；
// 文件被重写或新任务同尺寸同 mtime 的巧合下，gen 不同也保证 ETag 不同。
export function transcodeFileEtag(name, stat, gen = "") {
  const prefix = gen ? String(gen) + "-" : "";
  return '"' + prefix + String(name) + "-" + Number(stat.size).toString(16) + "-" + Math.floor(Number(stat.mtimeMs)).toString(16) + '"';
}

export function etagMatches(header, etag) {
  if (!header) return false;
  const wanted = String(etag).trim().replace(/^W\//, "");
  return String(header).split(",").some((part) => {
    const value = part.trim();
    return value === "*" || value.replace(/^W\//, "") === wanted;
  });
}

// 读文件用 pipeline：读流出错或客户端中途断开时都能收敛，不会留下未处理的 error 事件。
async function pipeFile(target, res, options) {
  const stream = fs.createReadStream(target, options);
  stream.on("error", () => { if (!res.destroyed) res.destroy(); });
  try {
    await pipeline(stream, res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

// GET /api/tc/:epId/:q/<segment>?gen=... —— 按 Range 发分片；只服务「已存在且 gen 匹配」的任务。
// F01：这里绝不凭历史请求上下文自动 createJob / 调 provider / spawn ffmpeg——任意 epId/档位/分片名
// 都不能触发转码资源创建；无任务 404，空闲回收的旧任务可重试 BUSY，客户端应重新请求清单拿新 gen。
export async function serveTranscodeFile({ epId, quality, file, req, res, logger }) {
  if (!["GET", "HEAD"].includes(req.method)) throw fail("BAD_METHOD", "只支持 GET / HEAD");
  const name = String(file || "");
  if (name !== INIT_NAME && !SEGMENT_RE.test(name)) throw fail("BAD_INPUT", "分片名无效");
  if (!QUALITIES.has(String(quality))) throw fail("BAD_INPUT", "清晰度参数无效");
  if (!/^\d{1,30}$/.test(String(epId))) throw fail("BAD_INPUT", "剧集 id 无效");
  const job = jobs.get(jobKey(epId, quality));
  if (!job) throw fail("NOT_FOUND", "转码任务不存在（请先请求清单）");
  // F10：URL 必须携带当前任务代次且完全一致；缺失/旧代次/错误代次与任务不存在同语义（404，不泄露状态）。
  const gen = genFromRequest(req);
  if (!job.gen || !gen || gen !== job.gen) {
    throw fail("NOT_FOUND", "转码地址已失效或缺少任务代次，请重新请求清单");
  }
  if (job.state === "failed") {
    // 空闲回收的任务已释放槽位/清理目录：给可重试 BUSY（retryAfter=1），让播放器重新请求清单拿新任务与新 gen。
    if (job.cancelKind === "idle" || job.failureCode === "BUSY") {
      const busy = fail("BUSY", job.cancelKind === "idle" ? "转码任务因空闲已回收，请重新请求清单后重试" : (job.error || "同时转码数已达上限，请稍后重试"));
      busy.retryAfter = job.cancelKind === "idle" ? 1 : 3;
      throw busy;
    }
    throw fail("NOT_FOUND", "转码失败：" + (job.error || "未知错误"));
  }
  const target = path.join(job.dir, name);
  if (!fs.existsSync(target)) {
    // 播放器常常比转码快一步：短暂等一会儿（最多 10 秒），还不行就让它重试。
    const waited = await waitForFile(target, job, 10000);
    if (!waited) {
      if (job.state === "failed" && job.failureCode === "BUSY") {
        const busy = fail("BUSY", job.error || "同时转码数已达上限，请稍后重试");
        busy.retryAfter = 3;
        throw busy;
      }
      throw fail("NOT_FOUND", job.state === "failed" ? "转码失败：" + (job.error || "未知错误") : "分片尚未生成");
    }
  }
  const stat = fs.statSync(target);
  // 只有确认分片真实存在后才续活跃：反复请求不存在/越界分片的 404 或等待超时不能替卡住的任务续命，
  // 否则 idle 回收会被无效请求绕过（任务最长拖到 JOB_TIMEOUT_MS 并占满转码槽）。
  touchJob(job);
  const size = stat.size;
  const type = name === INIT_NAME ? "video/mp4" : "video/iso.segment";
  const etag = transcodeFileEtag(name, stat, job.gen);
  const common = {
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": IMMUTABLE_CACHE,
    "etag": etag,
  };
  const reqHeaders = (req && req.headers) || {};
  const range = parseRange(reqHeaders.range, size);
  if (range === null) {
    res.writeHead(416, { "content-range": "bytes */" + size, "cache-control": "no-store", "accept-ranges": "bytes" });
    return res.end();
  }
  // 仅 GET 且无 Range 时做条件请求命中；Range/206 保持正常分段语义。
  if (!range && req.method === "GET" && etagMatches(reqHeaders["if-none-match"], etag)) {
    res.writeHead(304, { "cache-control": IMMUTABLE_CACHE, "etag": etag, "accept-ranges": "bytes" });
    return res.end();
  }
  if (!range) {
    res.writeHead(200, { ...common, "content-length": size });
    if (req.method === "HEAD") return res.end();
    return pipeFile(target, res);
  }
  const [start, end] = range;
  res.writeHead(206, {
    ...common,
    "content-length": end - start + 1,
    "content-range": "bytes " + start + "-" + end + "/" + size,
  });
  if (req.method === "HEAD") return res.end();
  return pipeFile(target, res, { start, end });
}

function waitForFile(target, job, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (fs.existsSync(target)) return resolve(true);
      if (job.state === "failed") return resolve(false);
      if (job.state === "done" || Date.now() - started >= timeoutMs) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}

function parseRange(header, size) {
  // undefined = 没有 Range 头（整段返回）；null = Range 头非法（416）。
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === "") {
    if (m[2] === "") return null;
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Number(m[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return [start, Math.min(end, size - 1)];
}

// 取消全部排队/运行中任务并等待子进程 close / 槽位归零，随后回收任务目录与所有转码暂存目录。
// 不设置 shuttingDown，供只重启转码服务的调用方使用；关停进程请用 shutdownHlsTranscode。
export async function stopAllHlsTranscode(reason = "shutdown") {
  const label = String(reason || "shutdown");
  const activeJobs = Array.from(jobs.values());
  for (const job of activeJobs) {
    if (job.state !== "preparing" && job.state !== "running") continue;
    job.cancelled = true;
    job.cancelKind = "shutdown";
    job.cancelReason = "服务关闭，转码已取消";
    job.error = job.cancelReason;
    if (!job.controller.signal.aborted) job.controller.abort(new Error(job.cancelReason));
  }
  const pending = activeJobs.map((job) => job.promise).filter(Boolean);
  await Promise.allSettled(pending);
  // runJob finally 会等 close、释放槽位并删除失败目录；这里再兜底清掉全部任务目录并释放表项。
  let removedDirs = 0;
  for (const [key, job] of Array.from(jobs)) {
    if (job.state === "preparing" || job.state === "running") continue;
    if (job.persistent) {
      // 持久缓存命中任务：只回收内存表项，磁盘缓存目录由自己的 TTL/LRU 管理，stopAll/shutdown 不删。
      if (jobs.get(key) === job) jobs.delete(key);
      continue;
    }
    try {
      fs.rmSync(job.dir, { recursive: true, force: true });
      removedDirs += 1;
    } catch { /* 目录可能已由 finally 删除 */ }
    if (jobs.get(key) === job) jobs.delete(key);
  }
  // 一并等待 transcode 暂存目录（stageVvcInput/stageHevcInput 等）回收完成。
  if (typeof shutdownTranscode === "function") {
    try { await shutdownTranscode(); } catch { /* 继续返回关停统计 */ }
  }
  return { ...hlsTranscodeStats(), removedDirs, reason: label };
}

// 可等待的关停钩子：拒绝新任务、停 sweeper、取消并等待全部任务/子进程 close、回收目录与槽位。
export async function shutdownHlsTranscode(reason = "shutdown") {
  shuttingDown = true;
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  return stopAllHlsTranscode(reason);
}

// 定期清掉过期任务目录（只清已结束的；正在转的不动）。
sweeper = setInterval(() => {
  const now = Date.now();
  for (const [key, job] of jobs) {
    // lastAccess 与 touched 取较大者：HEAD/清单/分片任一访问都算活跃，idle 与 TTL 判定一致。
    const lastSeen = Math.max(Number(job.lastAccess) || 0, Number(job.touched) || 0);
    // P0-2：正在转但长时间没人取清单/分片（关页面、切走）→ 主动终止，释放槽位与内存。
    if (job.state === "preparing" || job.state === "running") {
      if (now - lastSeen < IDLE_MS) continue;
      job.cancelled = true;
      job.cancelKind = "idle";
      job.cancelReason = "无人观看，已自动取消转码";
      job.error = job.cancelReason;
      // 准备阶段（取流/下载/预处理）由 AbortSignal 中断；ffmpeg 由 runFfmpeg 的 abort 监听 SIGKILL。
      // 不在这里释放 running：必须等子进程 close 后由 runJob finally 统一释放。
      job.controller.abort(new Error(job.cancelReason));
      continue; // 等 runJob finally 归零 running，再按 TTL 清理目录
    }
    if (now - lastSeen < TTL_MS) continue;
    if (job.persistent) {
      // 命中磁盘缓存的任务到期只清内存表项；磁盘条目仍按 DISK_CACHE_TTL_MS/LRU 保留，可被下次请求瞬间重新命中。
      jobs.delete(key);
      continue;
    }
    fs.rm(job.dir, { recursive: true, force: true }, () => {});
    jobs.delete(key);
  }
  sweepDiskCache(now);
}, SWEEP_INTERVAL_MS);
if (sweeper.unref) sweeper.unref();

// 启动清理只针对本实例 ROOT 下已死亡进程的任务目录；其他实例根目录/活跃进程目录不动。
cleanupStaleHlsDirs();
// 磁盘缓存初始化：清理异常退出留下的 .tmp-* 半成品，并按 TTL/大小回收旧条目。
initDiskCache();
