import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { withTimeout } from "./util.mjs";
import { probeMp4Head } from "./mp4.mjs";
import { createLogThrottle } from "./log-throttle.mjs";

// 内置红果分集的「解密后落盘」缓存。
//
// 为什么放在解密之后：上游 stream 的 chunk(start,end) 每次都要做 CENC 分块解密，
// 一集被反复拖动/重播时会重复解密、重复打上游；落盘的已经是可直接按 Range 读的 MP4，
// 后续请求只走本地磁盘，既省上游风控次数，也让切集/回拖的响应稳定在毫秒级。
//
// 边界：
// - 只缓存内置红果；第三方 JS 源是浏览器直连/代理，不经过这里。
// - 只缓存完整文件；半截文件绝不对外当 Range 源（否则播放器会拿到缺段 MP4）。
// - 下载串行（默认 1 路），预热只排队不抢占正在播放的取流。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ID_RE = /^(?:\d{1,30}|v1_[A-Za-z0-9_-]{20,40})$/;
const QUALITY_RE = /^(?:auto|compat|1080p|720p|540p|480p|360p)$/;

function envInt(name, fallback, min = 0) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

function defaultDir() {
  if (process.env.EPISODE_CACHE_DIR && process.env.EPISODE_CACHE_DIR.trim()) {
    return path.resolve(process.env.EPISODE_CACHE_DIR.trim());
  }
  const data = process.env.DATA_DIR && process.env.DATA_DIR.trim()
    ? path.resolve(process.env.DATA_DIR.trim())
    : path.resolve(HERE, "..", "data");
  return path.join(data, "episode-cache");
}

export function createEpisodeCache({
  provider,
  dir = defaultDir(),
  enabled = String(process.env.EPISODE_CACHE || "1") !== "0",
  maxFiles = envInt("EPISODE_CACHE_MAX_FILES", 30, 1),
  maxBytes = envInt("EPISODE_CACHE_MAX_BYTES", 2 * 1024 * 1024 * 1024, 1),
  maxFileBytes = envInt("EPISODE_CACHE_MAX_FILE_MB", 512, 1) * 1024 * 1024,
  ttlMs = envInt("EPISODE_CACHE_TTL_HOURS", 24, 0) * 60 * 60 * 1000,
  concurrency = envInt("EPISODE_CACHE_CONCURRENCY", 1, 1),
  chunkSize = 4 * 1024 * 1024,
  logger = console.log,
} = {}) {
  let active = Boolean(enabled && provider);
  let dirReady = false;
  let initPromise = null;
  const queue = [];
  const inflight = new Map();
  let running = 0;
  const metrics = {
    hits: 0,
    misses: 0,
    fills: 0,
    failures: 0,
    skipped: 0,
    expired: 0,
    cleared: 0,
    bytesWritten: 0,
    entries: 0,
    lastError: "",
    lastFillAt: 0,
  };
  const failLog = createLogThrottle({ intervalMs: 60 * 1000, logger: (line) => logger(line) });

  function keyOf(epId, wanted) {
    const id = String(epId || "");
    const quality = String(wanted || "auto").toLowerCase();
    if (!ID_RE.test(id) || !QUALITY_RE.test(quality)) return null;
    return { id, quality, base: id + "." + quality };
  }

  function fileOf(base) {
    return path.join(dir, base + ".mp4");
  }

  function metaOf(base) {
    return path.join(dir, base + ".json");
  }

  async function ensureDir() {
    if (!active) throw new Error("缓存未启用");
    if (dirReady) return;
    if (!initPromise) {
      initPromise = (async () => {
        await fsp.mkdir(dir, { recursive: true });
        dirReady = true;
        await cleanup();
      })().catch((error) => {
        active = false;
        metrics.lastError = String((error && error.message) || error).slice(0, 300);
        logger(
          JSON.stringify({
            event: "episode_cache_disabled",
            dir,
            message: metrics.lastError,
          })
        );
        throw error;
      });
    }
    await initPromise;
  }

  function entryFrom(meta, file) {
    const total = Number(meta.bytes) || 0;
    const quality = String(meta.quality || meta.wanted || "auto");
    const codec = String(meta.codec || "");
    const channel = String(meta.channel || "cache");
    return {
      source: "cache",
      total,
      quality,
      codec,
      channel,
      file,
      // 供 stream.mjs 真正按 Range 直出，不再逐块解密。
      createReadStream(start, end) {
        return fs.createReadStream(file, { start, end });
      },
      // 供转码/自检复用同一套 chunk 接口。
      async chunk(start, end) {
        const from = Math.max(0, Number(start) || 0);
        const to = Math.min(total - 1, Number(end));
        if (to < from) return Buffer.alloc(0);
        const buffer = Buffer.alloc(to - from + 1);
        const handle = await fsp.open(file, "r");
        try {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
          return bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
        } finally {
          await handle.close().catch(() => {});
        }
      },
    };
  }

  // 读一个缓存文件并校验。wanted 是调用方要的档位；缓存文件的 quality 是当初上游实际给的档位，
  // 所以「auto 预热、按 1080p 播放」这种常见组合要靠这里的档位匹配放行，而不是看文件名。
  async function loadEntry(file, metaFile, wanted) {
    try {
      const [rawMeta, stat] = await Promise.all([fsp.readFile(metaFile, "utf8"), fsp.stat(file)]);
      const meta = JSON.parse(rawMeta);
      if (!meta || Number(meta.bytes) !== stat.size || !stat.isFile()) return null;
      const actual = String(meta.quality || meta.wanted || "auto");
      if (wanted !== "auto" && actual !== wanted) return null;
      if (ttlMs > 0 && Date.now() - stat.mtimeMs > ttlMs) {
        metrics.expired += 1;
        await removeFiles(file, metaFile);
        return null;
      }
      // 触碰 mtime 作为 LRU：清理时按最近使用淘汰，而不是按写入时间。
      await fsp.utimes(file, new Date(), new Date()).catch(() => {});
      return entryFrom(meta, file);
    } catch {
      return null;
    }
  }

  async function open(epId, wanted) {
    if (!active) return null;
    const key = keyOf(epId, wanted);
    if (!key) return null;
    try {
      await ensureDir();
    } catch {
      metrics.misses += 1;
      return null;
    }
    // 先精确命中；未命中再试同一集的 auto 缓存（档位未定时预热会发 auto，
    // 而播放器选 1080p 时走 /api/tc/.../1080p，文件名不同但实际字节是同一集）。
    const candidates = [key.base];
    if (key.quality !== "auto") candidates.push(key.id + ".auto");
    for (const base of candidates) {
      const entry = await loadEntry(fileOf(base), metaOf(base), key.quality);
      if (entry) {
        metrics.hits += 1;
        return entry;
      }
    }
    metrics.misses += 1;
    return null;
  }

  async function download(job) {
    // 排队期间别的请求可能已经写好了，先查一次，避免重复下载。
    const existing = await open(job.epId, job.wanted);
    if (existing) return existing;
    const key = keyOf(job.epId, job.wanted);
    if (!key) throw new Error("缓存键无效");
    const file = fileOf(key.base);
    const metaFile = metaOf(key.base);
    const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".part";
    const startedAt = Date.now();
    let handle = null;
    try {
      const stream = await provider.stream(job.epId, { quality: job.wanted, track: false });
      const total = Number(stream.total) || 0;
      if (!total) throw new Error("上游没有返回分集长度");
      if (total > maxFileBytes) throw new Error("分集超过缓存单文件上限（" + maxFileBytes + " 字节）");
      handle = await fsp.open(tmp, "w");
      let offset = 0;
      while (offset < total) {
        const end = Math.min(offset + chunkSize - 1, total - 1);
        const chunk = Buffer.from(
          await withTimeout(stream.chunk(offset, end), 30000, "缓存分块读取超时")
        );
        const want = end - offset + 1;
        if (chunk.length !== want) throw new Error("缓存分块长度不一致（" + chunk.length + "/" + want + "）");
        // 只缓存真正能播的完整文件：首块不是 MP4 box 时，宁可这次预热失败，也别把坏文件落盘后当缓存命中。
        if (offset === 0) {
          const probe = probeMp4Head(chunk);
          if (!probe.ok) throw new Error("首块不是 MP4（" + (probe.reason || probe.box || "unknown") + "）");
        }
        await handle.write(chunk, 0, chunk.length, offset);
        offset += chunk.length;
      }
      await handle.sync();
      await handle.close();
      handle = null;
      // 单进程内理论上没有并发写同名文件；仍做一次兜底，避免上次异常退出留下残片。
      await fsp.rm(file, { force: true }).catch(() => {});
      await fsp.rename(tmp, file);
      const meta = {
        epId: job.epId,
        wanted: job.wanted,
        quality: String(stream.quality || job.wanted),
        codec: String(stream.codec || ""),
        channel: String(stream.channel || ""),
        bytes: total,
        createdAt: Date.now(),
      };
      await fsp.writeFile(metaFile, JSON.stringify(meta));
      metrics.fills += 1;
      metrics.bytesWritten += total;
      metrics.lastFillAt = Date.now();
      logger(
        JSON.stringify({
          event: "episode_cache_filled",
          epId: job.epId,
          quality: meta.quality,
          codec: meta.codec,
          bytes: total,
          ms: Date.now() - startedAt,
          reason: job.reason || "prewarm",
        })
      );
      await cleanup();
      return entryFrom(meta, file);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      metrics.failures += 1;
      metrics.lastError = String((error && error.message) || error).slice(0, 300);
      failLog("episode-cache", {
        event: "episode_cache_failed",
        epId: job.epId,
        quality: job.wanted,
        message: metrics.lastError,
      });
      throw error;
    }
  }

  function pump() {
    if (running >= concurrency) return;
    const job = queue.shift();
    if (!job) return;
    running += 1;
    Promise.resolve()
      .then(() => download(job))
      .then(job.resolve, job.reject)
      .finally(() => {
        running -= 1;
        pump();
      });
  }

  // 返回 Promise（已缓存则立即 resolve）；队列满返回 null，调用方回 200 busy，不要当错误。
  function prewarm(epId, wanted, options = {}) {
    if (!active) return null;
    const key = keyOf(epId, wanted);
    if (!key) return null;
    if (inflight.has(key.base)) return inflight.get(key.base);
    if (queue.length >= 2) {
      metrics.skipped += 1;
      return null;
    }
    const task = new Promise((resolve, reject) => {
      queue.push({ epId: key.id, wanted: key.quality, reason: options.reason || "prewarm", resolve, reject });
      pump();
    });
    inflight.set(key.base, task);
    // 失败由调用方决定是否记录；这里挂一个空 catch，避免预热请求未等待时出现 unhandledRejection。
    task.catch(() => {}).finally(() => {
      if (inflight.get(key.base) === task) inflight.delete(key.base);
    });
    return task;
  }

  async function removeFiles(file, metaFile) {
    await Promise.all([
      fsp.rm(file, { force: true }).catch(() => {}),
      fsp.rm(metaFile, { force: true }).catch(() => {}),
    ]);
  }

  async function cleanup() {
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    const now = Date.now();
    const entries = [];
    for (const name of names) {
      if (name.endsWith(".part")) {
        const full = path.join(dir, name);
        try {
          const stat = await fsp.stat(full);
          if (now - stat.mtimeMs > 60 * 60 * 1000) await fsp.rm(full, { force: true }).catch(() => {});
        } catch {}
        continue;
      }
      if (!name.endsWith(".mp4")) continue;
      const full = path.join(dir, name);
      try {
        const stat = await fsp.stat(full);
        entries.push({ name, base: name.slice(0, -4), file: full, meta: path.join(dir, name.slice(0, -4) + ".json"), size: stat.size, mtime: stat.mtimeMs });
      } catch {}
    }
    entries.sort((a, b) => a.mtime - b.mtime);
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    let count = entries.length;
    for (const item of entries) {
      const expired = ttlMs > 0 && now - item.mtime > ttlMs;
      if (!expired && count <= maxFiles && total <= maxBytes) continue;
      await removeFiles(item.file, item.meta);
      count -= 1;
      total -= item.size;
    }
    metrics.entries = count;
  }

  async function clear() {
    if (!dirReady) {
      try { await ensureDir(); } catch { return 0; }
    }
    let names = [];
    try { names = await fsp.readdir(dir); } catch { return 0; }
    let removed = 0;
    for (const name of names) {
      if (!/\.(?:mp4|json|part)$/.test(name)) continue;
      try {
        await fsp.rm(path.join(dir, name), { force: true });
        removed += 1;
      } catch {}
    }
    metrics.entries = 0;
    metrics.cleared += removed;
    return removed;
  }

  function stats() {
    return {
      enabled: active,
      ...metrics,
      inflight: inflight.size,
      queued: queue.length,
      running,
      maxFiles,
      maxBytes,
      maxFileBytes,
      ttlMs,
    };
  }

  return { open, prewarm, clear, stats, dir };
}
