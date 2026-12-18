/**
 * 列表卡片元数据缓存（issue #34）。
 *
 * 上游详情页与 App video_detail 都可能拿不到标题/封面，但首页、分类、搜索卡片与
 * 推荐榜单仍带着可用元数据。记住已经见过的卡片，并在详情元数据为空时按剧集 id
 * 回填；同时把 HEIC 封面换成无需签名的 JPEG 地址。缓存落盘到 DATA_DIR，重启后也
 * 能用（最多保留 max 条，限制单字段长度）。
 */
import fs from "node:fs";
import path from "node:path";

const CACHE_SCHEMA = 1;
const ID_RE = /^[1-9]\d{9,29}$/;

function clean(value, max) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim().slice(0, max);
}

/**
 * 搜索结果的封面常是带签名的 HEIC，Windows/Chrome 不渲染。列表/详情统一换成同 hash 的
 * 公共 JPEG 地址（字节头条同路径的 .image）。只处理 fqnovelpic 的 /novel-pic/ 路径，
 * 其它地址原样返回。
 */
export function normalizeCoverUrl(value) {
  const raw = clean(value, 2000);
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (!/(?:^|\.)fqnovelpic\.com$/i.test(u.hostname)) return raw;
    const m = u.pathname.match(/^\/novel-pic\/([^/~]+?)(?:~[^/]*)?\.heic$/i);
    if (!m) return raw;
    return `https://p3-novel.byteimg.com/novel-pic/${m[1]}~tplv-shrink:640:0.image`;
  } catch {
    return raw;
  }
}

export function normalizeCardMetadata(value) {
  if (!value || typeof value !== "object") return null;
  const id = clean(value.id ?? value.url, 40);
  if (!ID_RE.test(id)) return null;
  const title = clean(value.title, 200);
  const cover = clean(normalizeCoverUrl(value.cover ?? value.img ?? ""), 1000);
  // 没有标题也没有封面的占位结果不进入缓存，避免把「未命名」写进去。
  if (!title && !cover) return null;
  return {
    id,
    title,
    cover,
    description: clean(value.description ?? value.content ?? "", 4000),
    badge: clean(value.badge ?? value.remarks ?? "", 120),
    tags: clean(value.tags ?? value.tname ?? "", 240),
  };
}

/** 用已缓存的非空字段补齐详情结果；详情本身给出的非空字段优先。 */
export function mergeCardMetadata(base, saved) {
  const b = base && typeof base === "object" ? base : {};
  const s = saved && typeof saved === "object" ? saved : {};
  const pick = (key) => clean(b[key], 4000) || clean(s[key], 4000);
  return {
    ...b,
    id: clean(b.id ?? s.id, 40),
    title: pick("title"),
    cover: clean(normalizeCoverUrl(pick("cover")), 1000),
    description: pick("description"),
    badge: pick("badge"),
    tags: pick("tags"),
  };
}

export function createCardMetaStore(options = {}) {
  const file = options.file ? path.resolve(options.file) : "";
  const max = Number.isInteger(options.max) && options.max > 0 ? options.max : 3000;
  const debounceMs = Number.isFinite(options.debounceMs) ? Math.max(0, options.debounceMs) : 1000;
  const cache = new Map();
  let loaded = false;
  let dirty = false;
  let timer = null;

  function load() {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || parsed.schema !== CACHE_SCHEMA || !Array.isArray(parsed.items)) return;
      for (const raw of parsed.items.slice(-max)) {
        const meta = normalizeCardMetadata(raw);
        if (meta) {
          delete meta.id;
          cache.set(clean(raw.id, 40), meta);
        }
      }
    } catch {
      // 文件不存在/损坏都从空缓存起步；之后的成功写入会修复文件。
    }
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!file || !dirty) return false;
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        tmp,
        JSON.stringify({
          schema: CACHE_SCHEMA,
          items: Array.from(cache, ([id, meta]) => ({ id, ...meta })),
        }) + "\n"
      );
      fs.renameSync(tmp, file);
      dirty = false;
      return true;
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
      return false;
    }
  }

  function schedule() {
    if (!file) return;
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, debounceMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function remember(value) {
    load();
    const meta = normalizeCardMetadata(value);
    if (!meta) return false;
    const { id, ...fields } = meta;
    const old = cache.get(id) || {};
    const next = mergeCardMetadata(fields, old);
    delete next.id;
    if (JSON.stringify(old) === JSON.stringify(next)) return false;
    cache.delete(id);
    cache.set(id, next);
    while (cache.size > max) cache.delete(cache.keys().next().value);
    schedule();
    return true;
  }

  function rememberMany(items) {
    let changed = false;
    for (const item of Array.from(items || [])) changed = remember(item) || changed;
    return changed;
  }

  function get(id) {
    load();
    const hit = cache.get(clean(id, 40));
    return hit ? { ...hit } : null;
  }

  function close() {
    const saved = dirty ? flush() : true;
    return saved;
  }

  return { remember, rememberMany, get, flush, close, load, size: () => { load(); return cache.size; } };
}
