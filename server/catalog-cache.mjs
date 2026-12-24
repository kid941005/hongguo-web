// 有界、原子写入的目录磁盘缓存（仅公开目录数据：home / category）。
// 不缓存搜索词、用户态、播放地址或任何上游签名。写入失败只降级为内存缓存。
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const SCHEMA = 1;
const DEFAULTS = {
  maxEntries: 512,
  maxBytes: 32 * 1024 * 1024,
  maxEntryBytes: 256 * 1024,
};

function digest(kind, key, fetchedAt, payloadJson) {
  return createHash("sha256").update(kind + "\0" + key + "\0" + String(fetchedAt) + "\0" + payloadJson).digest("hex");
}

export function createCatalogDiskCache(options = {}) {
  const dir = options.dir ? path.resolve(String(options.dir)) : "";
  if (!dir) return null;
  const maxEntries = Math.max(1, Number(options.maxEntries || DEFAULTS.maxEntries) || DEFAULTS.maxEntries);
  const maxBytes = Math.max(1, Number(options.maxBytes || DEFAULTS.maxBytes) || DEFAULTS.maxBytes);
  const maxEntryBytes = Math.min(maxBytes, Math.max(1, Number(options.maxEntryBytes || DEFAULTS.maxEntryBytes) || DEFAULTS.maxEntryBytes));
  const log = typeof options.logger === "function" ? options.logger : () => {};
  const stats = {
    enabled: true, dir, entries: 0, bytes: 0, maxEntries, maxBytes, maxEntryBytes,
    hits: 0, misses: 0, writes: 0, writeErrors: 0, evictions: 0, corruptions: 0, clears: 0, skipped: 0,
  };
  const index = new Map(); // file -> { kind, key, bytes, fetchedAt, lastAccess }
  let epoch = 0;
  let queue = Promise.resolve();
  let lastErrorLogAt = 0;

  function warn(message) {
    const now = Date.now();
    if (now - lastErrorLogAt < 30000) return;
    lastErrorLogAt = now;
    try { log({ event: "catalog_disk_cache_error", message: String(message || "") }); } catch { /* 日志失败不影响服务 */ }
  }

  function fileOf(kind, key) {
    return createHash("sha256").update(String(kind) + "\0" + String(key)).digest("hex") + ".json";
  }

  function parseEnvelope(text) {
    const data = JSON.parse(text);
    if (!data || data.schema !== SCHEMA || typeof data.kind !== "string" || typeof data.key !== "string") return null;
    if (!Number.isFinite(data.fetchedAt) || !data.payload || typeof data.payload !== "object" || Array.isArray(data.payload)) return null;
    const payloadJson = JSON.stringify(data.payload);
    if (!payloadJson || data.checksum !== digest(data.kind, data.key, data.fetchedAt, payloadJson)) return null;
    return data;
  }

  const ready = (async () => {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const names = await fs.promises.readdir(dir);
      for (const name of names) {
        const full = path.join(dir, name);
        if (name.startsWith(".tmp-")) { try { await fs.promises.unlink(full); } catch { /* 另一个进程可能已删 */ } continue; }
        if (!name.endsWith(".json")) continue;
        try {
          const stat = await fs.promises.stat(full);
          if (!stat.isFile() || stat.size > maxEntryBytes) { try { await fs.promises.unlink(full); } catch {} continue; }
          const data = parseEnvelope(await fs.promises.readFile(full, "utf8"));
          if (!data || fileOf(data.kind, data.key) !== name) { stats.corruptions += 1; try { await fs.promises.unlink(full); } catch {} continue; }
          index.set(name, { kind: data.kind, key: data.key, bytes: stat.size, fetchedAt: data.fetchedAt, lastAccess: data.fetchedAt });
        } catch { stats.corruptions += 1; try { await fs.promises.unlink(full); } catch {} }
      }
      stats.entries = index.size;
      stats.bytes = Array.from(index.values()).reduce((sum, row) => sum + row.bytes, 0);
      // 启动扫描后立即按当前上限收敛：调小条目/字节预算或分片数后，旧分片里已有的条目
      // 不能因为「只读不写」而长期超限；按最久未访问优先淘汰并落盘删除。
      await evictUntil(0, 0);
    } catch (error) {
      warn(error);
    }
  })();

  async function removeFile(name) {
    const row = index.get(name);
    if (row) {
      index.delete(name);
      stats.bytes = Math.max(0, stats.bytes - row.bytes);
      stats.entries = index.size;
    }
    try { await fs.promises.unlink(path.join(dir, name)); } catch (error) { if (error && error.code !== "ENOENT") warn(error); }
  }

  async function evictUntil(extraEntries, extraBytes) {
    while (index.size > 0 && (index.size + extraEntries > maxEntries || stats.bytes + extraBytes > maxBytes)) {
      let oldestName = null;
      let oldest = null;
      for (const [name, row] of index) {
        if (!oldest || row.lastAccess < oldest.lastAccess) { oldest = row; oldestName = name; }
      }
      if (!oldestName) break;
      await removeFile(oldestName);
      stats.evictions += 1;
    }
  }

  async function evictFor(incoming) {
    await evictUntil(1, incoming);
  }

  async function doPut(kind, key, payload, fetchedAt, snapshot) {
    if (snapshot !== epoch) return false;
    let payloadJson;
    try { payloadJson = JSON.stringify(payload); } catch { return false; }
    if (!payloadJson || payloadJson.length > maxEntryBytes) { stats.skipped += 1; return false; }
    const name = fileOf(kind, key);
    const envelope = JSON.stringify({ schema: SCHEMA, kind, key, fetchedAt, checksum: digest(kind, key, fetchedAt, payloadJson), payload }) ;
    const bytes = Buffer.byteLength(envelope);
    if (bytes > maxEntryBytes) { stats.skipped += 1; return false; }
    await ready;
    if (snapshot !== epoch) return false;
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const existing = index.get(name);
    if (existing) {
      index.delete(name);
      stats.bytes = Math.max(0, stats.bytes - existing.bytes);
      stats.entries = index.size;
    }
    await evictFor(bytes);
    if (snapshot !== epoch) return false;
    const tmp = path.join(dir, ".tmp-" + process.pid + "-" + randomBytes(8).toString("hex"));
    try {
      await fs.promises.writeFile(tmp, envelope, { mode: 0o600, flag: "wx" });
      if (snapshot !== epoch) { await fs.promises.unlink(tmp).catch(() => {}); return false; }
      try {
        await fs.promises.rename(tmp, path.join(dir, name));
      } catch (error) {
        if (error && (error.code === "EPERM" || error.code === "EEXIST" || error.code === "EACCES")) {
          await fs.promises.unlink(path.join(dir, name)).catch(() => {});
          await fs.promises.rename(tmp, path.join(dir, name));
        } else throw error;
      }
      if (snapshot !== epoch) { await fs.promises.unlink(path.join(dir, name)).catch(() => {}); return false; }
      index.set(name, { kind, key, bytes, fetchedAt, lastAccess: Date.now() });
      stats.entries = index.size;
      stats.bytes = Array.from(index.values()).reduce((sum, row) => sum + row.bytes, 0);
      stats.writes += 1;
      return true;
    } catch (error) {
      try { await fs.promises.unlink(tmp); } catch {}
      stats.writeErrors += 1;
      warn(error);
      return false;
    }
  }

  return {
    dir,
    stats() { return { ...stats }; },
    async get(kind, key) {
      try { await ready; } catch { return null; }
      const snapshot = epoch;
      const name = fileOf(kind, key);
      if (!index.has(name)) { stats.misses += 1; return null; }
      try {
        const stat = await fs.promises.stat(path.join(dir, name));
        if (snapshot !== epoch) { stats.misses += 1; return null; }
        if (!stat.isFile() || stat.size > maxEntryBytes) { stats.misses += 1; await removeFile(name); return null; }
        const data = parseEnvelope(await fs.promises.readFile(path.join(dir, name), "utf8"));
        if (snapshot !== epoch) { stats.misses += 1; return null; }
        if (!data || data.kind !== kind || data.key !== key) {
          stats.misses += 1;
          stats.corruptions += 1;
          await removeFile(name);
          return null;
        }
        const row = index.get(name);
        if (row) row.lastAccess = Date.now();
        stats.hits += 1;
        return { fetchedAt: data.fetchedAt, payload: data.payload };
      } catch (error) {
        stats.misses += 1;
        if (error && error.code !== "ENOENT") stats.corruptions += 1;
        // 文件被外部清理/损坏时同步剔除索引行，避免 entries/bytes 长期虚高。
        if (snapshot === epoch) await removeFile(name);
        return null;
      }
    },
    put(kind, key, payload, meta = {}) {
      const fetchedAt = Number.isFinite(meta.fetchedAt) ? meta.fetchedAt : Date.now();
      const snapshot = epoch;
      // 单写者队列：按入队顺序落盘；失败仅统计并降级。
      queue = queue.then(() => doPut(kind, key, payload, fetchedAt, snapshot)).catch((error) => { stats.writeErrors += 1; warn(error); });
      return queue;
    },
    clearSync() {
      epoch += 1;
      const removed = index.size;
      const bytes = stats.bytes;
      index.clear();
      stats.entries = 0;
      stats.bytes = 0;
      stats.clears += 1;
      try { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
      catch (error) { warn(error); }
      return { removed, bytes };
    },
    async flush() {
      try { await ready; await queue; } catch (error) { warn(error); }
      return { ...stats };
    },
  };
}

// 清理不再属于当前缓存拓扑的分片目录：keep 为 null/[] 表示单进程模式（清掉所有 backend/read-N 分片）；
// 集群模式传入当前保留的分片名，同时清理单进程模式遗留的根级缓存文件（只认本模块生成的命名）。
export function pruneCatalogCachePartitions(root, keep = null) {
  const base = root ? path.resolve(String(root)) : "";
  if (!base) return { dirs: 0, files: 0 };
  const keepSet = new Set(Array.isArray(keep) ? keep : []);
  let entries;
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return { dirs: 0, files: 0 }; }
  let dirs = 0;
  let files = 0;
  for (const entry of entries) {
    const full = path.join(base, entry.name);
    if (entry.isDirectory()) {
      if (!/^(?:backend|read-\d+)$/.test(entry.name) || keepSet.has(entry.name)) continue;
      try { fs.rmSync(full, { recursive: true, force: true }); dirs += 1; } catch { /* 下次启动再试 */ }
    } else if (Array.isArray(keep) && entry.isFile()) {
      if (/^[0-9a-f]{64}\.json$/.test(entry.name) || entry.name.startsWith(".tmp-")) {
        try { fs.unlinkSync(full); files += 1; } catch { /* 下次启动再试 */ }
      }
    }
  }
  return { dirs, files };
}
