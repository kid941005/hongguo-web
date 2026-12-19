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
// 实际档位的固定顺序：open(auto) 优先具体实际档（画质最高者在前），compat/auto 作为兜底。
const QUALITY_ORDER = ["1080p", "720p", "540p", "480p", "360p", "compat", "auto"];

function normalizeQuality(value, fallback = "auto") {
  const quality = String(value || "").toLowerCase();
  if (QUALITY_RE.test(quality)) return quality;
  const fb = String(fallback || "auto").toLowerCase();
  return QUALITY_RE.test(fb) ? fb : "auto";
}

// 一个缓存的旧 meta 可能没有 aliases（v0.18.0 及之前按 wanted 命名、meta.quality 记实际档）。
// 这里统一推导：显式别名 ∪ meta.wanted ∪ 实际档位。旧 meta 因此仍能按 wanted 与实际档读取。
function aliasesOf(meta, actual) {
  const set = new Set();
  if (meta && Array.isArray(meta.aliases)) {
    for (const item of meta.aliases) {
      const quality = String(item || "").toLowerCase();
      if (QUALITY_RE.test(quality)) set.add(quality);
    }
  }
  if (meta) {
    const wanted = String(meta.wanted || "").toLowerCase();
    if (QUALITY_RE.test(wanted)) set.add(wanted);
  }
  if (QUALITY_RE.test(actual)) set.add(actual);
  return set;
}

function candidateQualities(wanted) {
  if (wanted === "auto") return QUALITY_ORDER.slice();
  return [wanted, ...QUALITY_ORDER.filter((quality) => quality !== wanted)];
}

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
  // 同一集不同 wanted 可能落到同一个实际档实体（如 1080p 与 720p 都回落 720p）。
  // 下载段按集串行，避免并发重复写同一个实际档文件；只在下载期间持有，不阻塞 open。
  const epLocks = new Map();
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
    const quality = String(meta.actual || meta.quality || meta.wanted || "auto");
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

  // 读一个缓存文件并校验。缓存实体按「上游实际返回档位」存放：文件名 id.<actual>.mp4，
  // meta 记录 wanted/actual/aliases。wanted 可以是实际档、该实体记录过的别名，或 auto（任意实际档）。
  async function readValid(file, metaFile, wanted) {
    try {
      const [rawMeta, stat] = await Promise.all([fsp.readFile(metaFile, "utf8"), fsp.stat(file)]);
      const meta = JSON.parse(rawMeta);
      if (!meta || Number(meta.bytes) !== stat.size || !stat.isFile()) return null;
      const actual = normalizeQuality(meta.actual || meta.quality || meta.wanted || "auto");
      const aliases = aliasesOf(meta, actual);
      if (wanted !== "auto" && actual !== wanted && !aliases.has(wanted)) return null;
      if (ttlMs > 0 && Date.now() - stat.mtimeMs > ttlMs) {
        metrics.expired += 1;
        await removeFiles(file, metaFile);
        metrics.entries = Math.max(0, metrics.entries - 1);
        return null;
      }
      return { meta, actual, aliases, file, metaFile };
    } catch {
      return null;
    }
  }

  async function loadEntry(file, metaFile, wanted) {
    const found = await readValid(file, metaFile, wanted);
    if (!found) return null;
    // 触碰 mtime 作为 LRU：清理时按最近使用淘汰，而不是按写入时间。
    await fsp.utimes(file, new Date(), new Date()).catch(() => {});
    return entryFrom(found.meta, file);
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
    // 按实际档实体查找：wanted 档位本身优先，其次才是带该 wanted 别名的实际档实体；
    // auto 则按实际画质从高到低选一份（compat/未知 auto 垫底）。
    for (const quality of candidateQualities(key.quality)) {
      const base = key.id + "." + quality;
      const entry = await loadEntry(fileOf(base), metaOf(base), key.quality);
      if (entry) {
        metrics.hits += 1;
        return entry;
      }
    }
    metrics.misses += 1;
    return null;
  }

  async function writeMetaAtomic(metaFile, meta) {
    const tmpMeta = metaFile + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".part";
    try {
      await fsp.writeFile(tmpMeta, JSON.stringify(meta));
      await fsp.rm(metaFile, { force: true }).catch(() => {});
      await fsp.rename(tmpMeta, metaFile);
    } catch (error) {
      await fsp.rm(tmpMeta, { force: true }).catch(() => {});
      throw error;
    }
  }

  // 上游实际档位已有有效实体（例如先前由别的 wanted 写入同一实际档）：只补别名并复用，不重复落盘。
  async function reuseActual(job, actual) {
    const order = [actual, ...QUALITY_ORDER.filter((quality) => quality !== actual)];
    for (const quality of order) {
      const base = job.epId + "." + quality;
      const file = fileOf(base);
      const metaFile = metaOf(base);
      const found = await readValid(file, metaFile, actual);
      if (!found || found.actual !== actual) continue;
      const aliases = new Set(found.aliases);
      aliases.add(actual);
      aliases.add(job.wanted);
      const meta = { ...found.meta, actual, quality: actual, aliases: Array.from(aliases) };
      await writeMetaAtomic(metaFile, meta);
      await fsp.utimes(file, new Date(), new Date()).catch(() => {});
      metrics.hits += 1;
      return entryFrom(meta, file);
    }
    return null;
  }

  async function withEpisodeLock(epId, task) {
    const previous = epLocks.get(epId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chain = previous.then(() => gate);
    epLocks.set(epId, chain);
    await previous.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (epLocks.get(epId) === chain) epLocks.delete(epId);
    }
  }

  function download(job) {
    return withEpisodeLock(job.epId, () => downloadLocked(job));
  }

  async function downloadLocked(job) {
    // 排队/等待同集锁期间别的请求可能已经写好了，先查一次，避免重复下载。
    const existing = await open(job.epId, job.wanted);
    if (existing) return existing;
    const key = keyOf(job.epId, job.wanted);
    if (!key) throw new Error("缓存键无效");
    const startedAt = Date.now();
    let handle = null;
    let tmp = null;
    let file = null;
    let metaFile = null;
    let placed = false;
    try {
      const stream = await provider.stream(job.epId, { quality: job.wanted, track: false });
      const total = Number(stream.total) || 0;
      if (!total) throw new Error("上游没有返回分集长度");
      if (total > maxFileBytes) throw new Error("分集超过缓存单文件上限（" + maxFileBytes + " 字节）");
      // 缓存实体的身份是上游实际返回档位，而不是调用方 wanted（1080p 可回落 720p/compat/auto）。
      const actual = normalizeQuality(stream.quality, job.wanted);
      const reused = await reuseActual(job, actual);
      if (reused) return reused;
      const base = key.id + "." + actual;
      file = fileOf(base);
      metaFile = metaOf(base);
      tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".part";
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
      tmp = null;
      placed = true;
      const aliases = job.wanted === actual ? [actual] : [job.wanted, actual];
      const meta = {
        epId: job.epId,
        wanted: job.wanted,
        actual,
        quality: actual,
        aliases,
        codec: String(stream.codec || ""),
        channel: String(stream.channel || ""),
        bytes: total,
        createdAt: Date.now(),
      };
      await writeMetaAtomic(metaFile, meta);
      metrics.fills += 1;
      metrics.bytesWritten += total;
      metrics.lastFillAt = Date.now();
      logger(
        JSON.stringify({
          event: "episode_cache_filled",
          epId: job.epId,
          wanted: job.wanted,
          actual,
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
      if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
      // meta 写入失败等落盘后异常：不要把无 meta 的孤儿文件留在目录里占 LRU。
      if (placed && file) await fsp.rm(file, { force: true }).catch(() => {});
      if (placed && metaFile) await fsp.rm(metaFile, { force: true }).catch(() => {});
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
    // 在把结果交还调用方之前清理 inflight：await 返回后马上再次 prewarm 会重新查缓存并计入命中，
    // 而不是拿到刚完成、尚未清理的旧任务。
    const tracked = task.then(
      (value) => {
        if (inflight.get(key.base) === tracked) inflight.delete(key.base);
        return value;
      },
      (error) => {
        if (inflight.get(key.base) === tracked) inflight.delete(key.base);
        throw error;
      }
    );
    inflight.set(key.base, tracked);
    // 失败由调用方决定是否记录；这里挂一个空 catch，避免预热请求未等待时出现 unhandledRejection。
    tracked.catch(() => {});
    return tracked;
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
