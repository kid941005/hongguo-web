// 媒体库 NFO 导出：把已下载的分集以媒体服务器（Emby / 飞牛影视等）可识别的
// 目录与命名整理到独立目录（默认 DATA_DIR/media-library），原下载目录保持不变。
// 只做本地整理，不访问网络、不调用任何外部程序。
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const MEDIA_LIBRARY_SUBDIR = "media-library";
export const NFO_XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
// 文件名按 UTF-8 字节与字符数保守限制：兼容 Linux NAME_MAX=255 且为较长的 DATA_DIR 留出路径余量。
const FOLDER_MAX_BYTES = 120;
const MEDIA_BASE_MAX_BYTES = 180;
const MAX_TITLE = 300;
const MAX_PLOT = 8000;
const MAX_TAGS = 24;
const MAX_TAG = 80;
const REPLACE_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const REPLACE_RETRY_DELAYS_MS = [10, 20, 40, 80, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
const LINK_FALLBACK_CODES = new Set(["EXDEV", "EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "EINVAL"]);

export function mediaLibraryRoot(dataDir) {
  return path.join(path.resolve(dataDir), MEDIA_LIBRARY_SUBDIR);
}

// 清理文本中 XML 1.0 不允许的字符与孤立代理项，避免生成媒体服务器无法解析的 NFO。
function cleanText(value, maxChars) {
  let text = String(value == null ? "" : value);
  if (typeof text.toWellFormed === "function") text = text.toWellFormed();
  text = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g, "")
    .trim();
  const chars = Array.from(text);
  if (chars.length > maxChars) text = chars.slice(0, maxChars).join("").trim();
  return text;
}

export function xmlEscape(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;",
  }[ch]));
}

function pushText(lines, tag, value) {
  if (value) lines.push("  <" + tag + ">" + xmlEscape(value) + "</" + tag + ">");
}

function safeCoverUrl(value) {
  const text = cleanText(value, 4000);
  if (!text) return "";
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function normalizeNfoTags(tags) {
  const list = Array.isArray(tags) ? tags : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const tag = cleanText(raw, MAX_TAG);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function normalizeNfoText(value, maxChars = MAX_PLOT) {
  return cleanText(value, maxChars);
}

// 标准 Kodi / Emby 电视剧 NFO。只写真实已知字段：年份、评分、演员等未知数据不编造。
function posterThumb(meta) {
  const local = String(meta && meta.poster || "");
  if (/^poster\.(jpg|png|webp)$/.test(local)) return local;
  return safeCoverUrl(meta && meta.cover);
}

// 仅输出来源明确提供且值合法的补充元数据；缺失就不写，绝不用占位值冒充。
function appendRichMeta(lines, meta) {
  const year = Number(meta && (meta.year != null ? meta.year : meta.releaseYear));
  if (Number.isInteger(year) && year >= 1900 && year <= 2100) pushText(lines, "year", String(year));
  const date = cleanText(meta && (meta.premiered || meta.releaseDate), 40);
  if (/^\d{4}-\d{2}(-\d{2})?$/.test(date)) pushText(lines, "premiered", date);
  const rating = Number(meta && (meta.rating != null ? meta.rating : meta.score));
  if (Number.isFinite(rating) && rating > 0 && rating <= 10) {
    // 仅写标准数值评分，不把未知来源的站内评分冒充 IMDb。
    lines.push("  <rating>" + rating + "</rating>");
  }
  pushText(lines, "country", cleanText(meta && meta.area, 120));
  for (const raw of Array.isArray(meta && meta.actors) ? meta.actors : []) {
    const actor = cleanText(raw, 120);
    if (actor) lines.push("  <actor><name>" + xmlEscape(actor) + "</name></actor>");
  }
  pushText(lines, "director", cleanText(meta && meta.director, 200));
}

export function buildTvshowNfo(meta = {}) {
  const lines = [NFO_XML_HEADER, "<tvshow>"];
  pushText(lines, "title", cleanText(meta.title, MAX_TITLE) || "未命名短剧");
  const plot = cleanText(meta.description != null ? meta.description : (meta.desc != null ? meta.desc : meta.plot), MAX_PLOT);
  if (plot) lines.push("  <plot>" + xmlEscape(plot) + "</plot>");
  for (const tag of normalizeNfoTags(meta.tags)) pushText(lines, "genre", tag);
  if (typeof meta.finished === "boolean") pushText(lines, "status", meta.finished ? "Ended" : "Continuing");
  appendRichMeta(lines, meta);
  const cover = posterThumb(meta);
  if (cover) lines.push('  <thumb aspect="poster">' + xmlEscape(cover) + "</thumb>");
  lines.push("  <lockdata>true</lockdata>");
  lines.push("</tvshow>");
  return lines.join("\n") + "\n";
}

// 全集合并后的单个长视频使用 Kodi/Emby 电影 NFO：介绍是短剧本身的 plot，而不是某集标题。
export function buildMovieNfo(meta = {}) {
  const lines = [NFO_XML_HEADER, "<movie>"];
  pushText(lines, "title", cleanText(meta.title, MAX_TITLE) || "未命名短剧");
  const plot = cleanText(meta.description != null ? meta.description : (meta.desc != null ? meta.desc : meta.plot), MAX_PLOT);
  if (plot) lines.push("  <plot>" + xmlEscape(plot) + "</plot>");
  for (const tag of normalizeNfoTags(meta.tags)) pushText(lines, "genre", tag);
  appendRichMeta(lines, meta);
  const cover = posterThumb(meta);
  if (cover) lines.push('  <thumb aspect="poster">' + xmlEscape(cover) + "</thumb>");
  lines.push("  <lockdata>true</lockdata>");
  lines.push("</movie>");
  return lines.join("\n") + "\n";
}

// 每集同名 .nfo：显式写明第 1 季与集号，与媒体库文件名 S01Exx 保持一致。
export function buildEpisodeNfo(meta = {}) {
  const position = Number.isInteger(meta.index) && meta.index >= 0 ? meta.index : 0;
  const epNo = position + 1;
  const lines = [NFO_XML_HEADER, "<episodedetails>"];
  pushText(lines, "title", cleanText(meta.name != null ? meta.name : meta.title, MAX_TITLE) || ("第 " + epNo + " 集"));
  pushText(lines, "showtitle", cleanText(meta.seriesTitle || meta.showTitle, MAX_TITLE));
  lines.push("  <season>1</season>");
  lines.push("  <episode>" + epNo + "</episode>");
  lines.push("  <lockdata>true</lockdata>");
  lines.push("</episodedetails>");
  return lines.join("\n") + "\n";
}

export function truncateUtf8(text, maxBytes) {
  let out = "";
  let used = 0;
  for (const ch of String(text == null ? "" : text)) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function safeComponent(value, fallback, maxBytes) {
  let text = String(value == null ? "" : value);
  if (typeof text.toWellFormed === "function") text = text.toWellFormed();
  text = text
    .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");
  text = truncateUtf8(text, maxBytes).trim().replace(/^[. ]+|[. ]+$/g, "");
  if (!text) text = fallback;
  if (WINDOWS_RESERVED.test(text)) text = "_" + text;
  return text;
}

export function libraryFolderBase(title) {
  return safeComponent(title, "短剧", FOLDER_MAX_BYTES);
}

// 状态文件里的目录名同样不可信：只接受本模块规范化后原样不变的单个普通目录名（避开保留设备名/尾随点空格）。
export function isLibraryFolderName(folder) {
  if (typeof folder !== "string" || !folder || folder === "." || folder === "..") return false;
  if (folder !== path.basename(folder) || /[\/]/.test(folder)) return false;
  return safeComponent(folder, "", FOLDER_MAX_BYTES) === folder;
}

// 媒体服务器按 SxxExx 解析集号；标题只放在同一文件名的后缀部分，过长时优先保留可解析主体。
export function episodeBaseName(seriesTitle, episodeTitle, index) {
  const position = Number.isInteger(index) && index >= 0 ? index : 0;
  const epNo = String(position + 1).padStart(2, "0");
  const suffix = " - S01E" + epNo;
  const series = safeComponent(seriesTitle, "短剧", MEDIA_BASE_MAX_BYTES - Buffer.byteLength(suffix, "utf8") - 16);
  let base = series + suffix;
  const ep = safeComponent(episodeTitle, "", 60);
  if (ep) {
    const candidate = base + " - " + ep;
    if (Buffer.byteLength(candidate, "utf8") <= MEDIA_BASE_MAX_BYTES) base = candidate;
  }
  return base;
}

// 路径比较按平台语义：Windows 不区分大小写；所有目录入口都校验不是符号链接/目录联接，并确认真实路径仍在媒体库根内。
function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function samePath(a, b) {
  return comparablePath(a) === comparablePath(b);
}
function pathWithin(parent, child) {
  const rel = path.relative(comparablePath(parent), comparablePath(child));
  return !!rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
async function lstatOrNull(file) {
  try { return await fsp.lstat(file); } catch (error) { if (error && error.code === "ENOENT") return null; throw error; }
}
function unsafePath(message) {
  const error = new Error(message);
  error.code = "NFO_UNSAFE_PATH";
  return error;
}
async function existingLibraryRoot(libraryRoot) {
  const root = path.resolve(libraryRoot);
  const rootStat = await lstatOrNull(root);
  if (!rootStat) return "";
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw unsafePath("媒体库根目录不能是符号链接或普通文件");
  const realRoot = await fsp.realpath(root);
  const realStat = await fsp.lstat(realRoot);
  if (realStat.isSymbolicLink() || !realStat.isDirectory()) throw unsafePath("媒体库根目录不合法");
  return realRoot;
}
// dir 必须是真实 parentReal 的直接子目录；拒绝链接/联接，创建后再 lstat + realpath 复核。
async function ensureSafeChildDirectory(parentReal, dir, label) {
  let stat = await lstatOrNull(dir);
  if (!stat) {
    try { await fsp.mkdir(dir); } catch (error) { if (!error || error.code !== "EEXIST") throw error; }
    stat = await lstatOrNull(dir);
  }
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw unsafePath(label + "不能是符号链接或普通文件");
  const real = await fsp.realpath(dir);
  if (!samePath(path.dirname(real), parentReal)) throw unsafePath(label + "越出媒体库目录");
  return real;
}
// 提交重命名前再拒绝链接/目录目标；普通临时文件用独占方式创建。
async function assertPlainTarget(file) {
  const stat = await lstatOrNull(file);
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw unsafePath("媒体库目标位置被非普通文件占用");
}
function safeManagedSeasonName(name) {
  return typeof name === "string" && name !== "." && name !== ".." && name === path.basename(name) &&
    !/[\/\u0000-\u001f]/.test(name) && (name.endsWith(".mp4") || name.endsWith(".nfo"));
}
async function unlinkRegularNoFollow(file) {
  const stat = await lstatOrNull(file);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  await fsp.unlink(file);
  return true;
}

let tmpSeq = 0;
function tempPath(dir, label) {
  return path.join(dir, ".hg-nfo-" + process.pid + "-" + (++tmpSeq).toString(36) + "-" + crypto.randomBytes(3).toString("hex") + "." + label);
}

async function replaceFile(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      if (!REPLACE_RETRY_CODES.has(error && error.code) || attempt >= REPLACE_RETRY_DELAYS_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, REPLACE_RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function atomicWrite(file, text) {
  await assertPlainTarget(file);
  const tmp = tempPath(path.dirname(file), "tmp");
  let handle = null;
  try {
    handle = await fsp.open(tmp, "wx");
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await assertPlainTarget(file);
    await replaceFile(tmp, file);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

// 用硬链接把已完成分集放进媒体库目录（同一份数据，不占额外空间）；文件系统不支持时退回复制。
async function placeEpisode(source, target) {
  const rawStat = await fsp.lstat(source);
  if (rawStat.isSymbolicLink() || !rawStat.isFile()) throw new Error("已完成的分集不是普通文件");
  let existing = null;
  try {
    existing = await fsp.lstat(target);
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error("媒体库目标位置被非普通文件占用");
    const sameInode = rawStat.ino !== 0 && existing.ino === rawStat.ino && existing.dev === rawStat.dev;
    if (existing.size === rawStat.size && (sameInode || Math.abs(existing.mtimeMs - rawStat.mtimeMs) <= 2)) {
      return { mode: sameInode ? "hardlink" : "copy", reused: true };
    }
  }
  const tmp = tempPath(path.dirname(target), "media");
  try {
    try {
      await fsp.link(source, tmp);
      await replaceFile(tmp, target);
      return { mode: "hardlink", reused: false };
    } catch (error) {
      if (!error || !LINK_FALLBACK_CODES.has(error.code)) throw error;
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    await fsp.copyFile(source, tmp);
    try {
      await fsp.utimes(tmp, rawStat.atime, rawStat.mtime);
    } catch { /* 时间戳仅用于判断复制件是否过期，失败不影响可用性 */ }
    await replaceFile(tmp, target);
    return { mode: "copy", reused: false };
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

// 媒体库目录的归属标记与受管清单只写在本模块创建的剧集目录内；tasks.json 中的 files/tvshow 不再作为删除依据。
// 清单在写文件之前先持久化并集，失败时宁可多登记不存在的名字，也不会留下未登记的孤儿；下次成功刷新/删除时再压实。
const SERIES_OWNER_FILE = ".hongguo-library-owner";
const SERIES_OWNER_TEXT = "hongguo-web managed media library series v1\n";
const SERIES_MANIFEST_FILE = ".hongguo-nfo-manifest.json";
const MAX_MANIFEST_FILES = 4000;

async function createOwnedSeriesDir(root, seriesDir) {
  let created = false;
  let stat = await lstatOrNull(seriesDir);
  if (!stat) {
    try { await fsp.mkdir(seriesDir); created = true; }
    catch (error) { if (!error || error.code !== "EEXIST") throw error; }
    stat = await lstatOrNull(seriesDir);
  }
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw unsafePath("媒体库剧集目录不能是链接或普通文件");
  const real = await fsp.realpath(seriesDir);
  if (!samePath(path.dirname(real), root)) throw unsafePath("媒体库剧集目录越界");
  const marker = path.join(real, SERIES_OWNER_FILE);
  let markerStat = await lstatOrNull(marker);
  if (!markerStat) {
    if (!created) throw unsafePath("媒体库同名目录不是本功能创建，拒绝占用或改写");
    try {
      await fsp.writeFile(marker, SERIES_OWNER_TEXT, { flag: "wx", mode: 0o600 });
    } catch (error) {
      await fsp.rmdir(real).catch(() => {});
      throw error;
    }
    markerStat = await lstatOrNull(marker);
  }
  if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.size > 128 ||
      (await fsp.readFile(marker, "utf8")) !== SERIES_OWNER_TEXT) {
    throw unsafePath("媒体库剧集目录归属标记不合法");
  }
  return { real, created };
}

const SERIES_MANIFEST_VERSION = 2;
// 合法上限为 MAX_MANIFEST_FILES+1 条（2000 集及 tvshow），最坏序列化约数 MB；写入与读取共用同一字节上限，
// 保证本模块写出的合法清单必可被自己重新读取；超过上限时在落盘前拒绝，不产生不可管理产物。
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
// 清单用仅本机可读的随机密钥认证（密钥在媒体库父目录即 DATA_DIR，不随系列目录暴露）；同时绑定文件身份，
// 防止往清单追加用户文件、或把同名用户文件伪造成本模块产物后被刷新/删除误清理。
const LIBRARY_KEY_FILE = ".hongguo-nfo-library.key";
async function loadLibraryKey(libraryRoot, create = false) {
  const keyFile = path.join(path.dirname(path.resolve(libraryRoot)), LIBRARY_KEY_FILE);
  let stat = await lstatOrNull(keyFile);
  if (!stat) {
    if (!create) return null;
    await fsp.mkdir(path.dirname(keyFile), { recursive: true });
    try { await fsp.writeFile(keyFile, crypto.randomBytes(32).toString("base64url") + "\n", { flag: "wx", mode: 0o600 }); }
    catch (error) { if (!error || error.code !== "EEXIST") throw error; }
    stat = await lstatOrNull(keyFile);
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 128) throw unsafePath("媒体库受管清单密钥文件不合法");
  const text = (await fsp.readFile(keyFile, "utf8")).trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) throw unsafePath("媒体库受管清单密钥文件不合法");
  const key = Buffer.from(text, "base64url");
  if (key.length !== 32) throw unsafePath("媒体库受管清单密钥文件不合法");
  return key;
}
function manifestSlot(kind, name) { return kind + "\u0000" + name; }
function manifestSignature(key, entry) {
  const identity = entry.identity === null ? null : [entry.identity.dev, entry.identity.ino, entry.identity.size, entry.identity.mtimeNs];
  const payload = JSON.stringify(["hongguo-nfo-manifest-v2", entry.kind, entry.name, identity]);
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}
function identityOfStat(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs) };
}
function validIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "dev,ino,mtimeNs,size") return false;
  return keys.every((key) => typeof value[key] === "string" && /^[0-9]{1,40}$/.test(value[key]));
}
function sameIdentity(a, b) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}
function signedManifestEntry(key, kind, name, identity) {
  const entry = { kind, name, identity: identity === null ? null : { dev: identity.dev, ino: identity.ino, size: identity.size, mtimeNs: identity.mtimeNs } };
  entry.signature = manifestSignature(key, entry);
  return entry;
}
function verifyManifestEntry(key, raw) {
  if (!key || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.kind !== "tvshow" && raw.kind !== "season") return null;
  if (typeof raw.name !== "string" || typeof raw.signature !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(raw.signature)) return null;
  if (raw.kind === "tvshow" ? raw.name !== "tvshow.nfo" : !safeManagedSeasonName(raw.name)) return null;
  if (raw.identity !== null && !validIdentity(raw.identity)) return null;
  const expected = manifestSignature(key, raw);
  const given = Buffer.from(raw.signature, "base64url");
  const want = Buffer.from(expected, "base64url");
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  return { kind: raw.kind, name: raw.name, identity: raw.identity === null ? null : { dev: raw.identity.dev, ino: raw.identity.ino, size: raw.identity.size, mtimeNs: raw.identity.mtimeNs }, signature: raw.signature };
}
async function readSeriesManifest(seriesReal, key) {
  const file = path.join(seriesReal, SERIES_MANIFEST_FILE);
  const stat = await lstatOrNull(file);
  if (!stat) return { exists: false, entries: [], complete: false, reason: "missing" };
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw unsafePath("媒体库受管清单不是普通文件或过大");
  let parsed;
  try { parsed = JSON.parse(await fsp.readFile(file, "utf8")); }
  catch { return { exists: true, entries: [], complete: false, reason: "corrupt" }; }
  // 旧格式、损坏或任一未通过 HMAC/身份结构校验的条目都不进入受信集合；刷新可据此修复重写，
  // 删除则必须因 complete=false 保留归属标记，不能把无法核验的文件变成永久孤儿。
  if (!parsed || parsed.version !== SERIES_MANIFEST_VERSION || !Array.isArray(parsed.entries) || parsed.entries.length > MAX_MANIFEST_FILES + 1) {
    return { exists: true, entries: [], complete: false, reason: "shape" };
  }
  const entries = new Map();
  let complete = true;
  for (const raw of parsed.entries) {
    const entry = verifyManifestEntry(key, raw);
    if (!entry) { complete = false; continue; }
    const slot = manifestSlot(entry.kind, entry.name);
    if (entries.has(slot)) { complete = false; continue; }
    entries.set(slot, entry);
  }
  return { exists: true, entries: Array.from(entries.values()), complete, reason: complete ? "" : "unverified_entries" };
}
async function writeSeriesManifest(seriesReal, key, entries) {
  const list = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || seen.has(manifestSlot(entry.kind, entry.name))) continue;
    const signed = signedManifestEntry(key, entry.kind, entry.name, entry.identity);
    if (signed.signature !== entry.signature) throw unsafePath("媒体库受管清单签名不一致");
    seen.add(manifestSlot(entry.kind, entry.name));
    list.push(signed);
  }
  if (list.length > MAX_MANIFEST_FILES + 1) throw unsafePath("媒体库受管清单过大");
  list.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  // files/tvshow 仅保留为人类可读的登记索引，读取与删除只信任上面的签名条目。
  const data = { version: SERIES_MANIFEST_VERSION, files: list.filter((entry) => entry.kind === "season").map((entry) => entry.name), tvshow: list.some((entry) => entry.kind === "tvshow" && entry.name === "tvshow.nfo"), entries: list };
  const text = JSON.stringify(data) + "\n";
  if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) throw unsafePath("媒体库受管清单过大");
  await atomicWrite(path.join(seriesReal, SERIES_MANIFEST_FILE), text);
}
async function recordManagedFile(entries, seriesReal, key, kind, name, file) {
  const stat = await fsp.lstat(file, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile()) throw unsafePath("媒体库受管文件不是普通文件");
  const entry = signedManifestEntry(key, kind, name, identityOfStat(stat));
  entries.set(manifestSlot(kind, name), entry);
  await writeSeriesManifest(seriesReal, key, Array.from(entries.values()));
}
// 只删除同时满足：签名有效、磁盘文件为普通非链接文件、设备/Inode/大小/修改时间与签名登记完全一致。
async function removeTrustedManagedFile(dir, key, entry) {
  if (!entry || !entry.identity || !verifyManifestEntry(key, entry)) return false;
  if (entry.kind === "tvshow" ? entry.name !== "tvshow.nfo" : (entry.kind !== "season" || !safeManagedSeasonName(entry.name))) return false;
  const file = path.join(dir, entry.name);
  let stat;
  try { stat = await fsp.lstat(file, { bigint: true }); } catch (error) { if (error && error.code === "ENOENT") return false; throw error; }
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  if (!sameIdentity(identityOfStat(stat), entry.identity)) return false;
  await fsp.unlink(file);
  return true;
}

async function ownedSeriesAtRoot(libraryRoot, folder) {
  if (!isLibraryFolderName(folder)) throw unsafePath("媒体库剧集目录名不合法");
  const root = await existingLibraryRoot(libraryRoot);
  if (!root) return null;
  const seriesDir = path.join(root, folder);
  const stat = await lstatOrNull(seriesDir);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafePath("媒体库剧集目录不能是链接或普通文件");
  const real = await fsp.realpath(seriesDir);
  if (!samePath(path.dirname(real), root)) throw unsafePath("媒体库剧集目录越界");
  const marker = path.join(real, SERIES_OWNER_FILE);
  const markerStat = await lstatOrNull(marker);
  if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.size > 128 ||
      (await fsp.readFile(marker, "utf8")) !== SERIES_OWNER_TEXT) {
    throw unsafePath("媒体库剧集目录不属于本功能，拒绝清理");
  }
  return { root, seriesReal: real };
}

// 清理一部已无完成任务对应的媒体库视图：只删除本模块磁盘清单登记的文件，绝不递归删除目录或用户海报/字幕/额外分集。
// 任一路径出现链接/联接、目录归属不符或越界时拒绝操作，保留现场交由用户处理。
export async function removeSeriesFiles({ libraryRoot, folder }) {
  const owned = await ownedSeriesAtRoot(libraryRoot, folder);
  if (!owned) return { removed: 0 };
  const { root, seriesReal } = owned;
  // 密钥/清单缺失、损坏或存在无法验证的条目时，无法证明哪些文件属于本模块：保留全部归属证据，绝不降格成“空清单”后删标记。
  const key = await loadLibraryKey(root, false);
  if (!key) throw unsafePath("媒体库受管清单密钥缺失，保留归属标记与已登记文件供修复");
  const manifest = await readSeriesManifest(seriesReal, key);
  if (!manifest.exists) throw unsafePath("媒体库受管清单缺失，保留归属标记与已登记文件供修复");
  if (!manifest.complete) throw unsafePath("媒体库受管清单损坏或含无法验证条目，保留归属标记与已登记文件供修复");
  const seasonDir = path.join(seriesReal, "Season 01");
  let seasonStat = await lstatOrNull(seasonDir);
  if (seasonStat) {
    if (seasonStat.isSymbolicLink() || !seasonStat.isDirectory()) throw unsafePath("媒体库季目录不能是链接或普通文件");
    if (!samePath(path.dirname(await fsp.realpath(seasonDir)), seriesReal)) throw unsafePath("媒体库季目录越界");
  }
  // 删除前先逐个记账：只有「实际文件与签名身份完全一致」或「目标确实不存在」才算可结清。
  // identity=null 的待写入占位仍可能对应已落盘但尚未登记的文件；目标存在时绝不能当作空条目后连归属标记一起删掉。
  const plan = [];
  const unresolved = [];
  for (const entry of manifest.entries) {
    const dir = entry.kind === "tvshow" ? seriesReal : seasonDir;
    const file = path.join(dir, entry.name);
    let stat;
    try { stat = await fsp.lstat(file, { bigint: true }); }
    catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    if (!entry.identity || stat.isSymbolicLink() || !stat.isFile() || !sameIdentity(identityOfStat(stat), entry.identity)) {
      unresolved.push(entry.name);
      continue;
    }
    plan.push({ dir, entry });
  }
  if (unresolved.length) {
    throw unsafePath("媒体库存在待登记、被替换或无法确认归属的文件，保留归属标记与清单供修复");
  }
  let removed = 0;
  for (const { dir, entry } of plan) {
    if (await removeTrustedManagedFile(dir, key, entry)) removed += 1;
    else throw unsafePath("媒体库文件身份在清理期间发生变化，保留归属标记与清单供修复");
  }
  // 只有清单中每个条目均已清理或确认不存在，才移除本模块自己的清单/归属标记；用户自建文件保留，目录非空时自然保留。
  for (const marker of [SERIES_MANIFEST_FILE, SERIES_OWNER_FILE]) {
    try { await unlinkRegularNoFollow(path.join(seriesReal, marker)); }
    catch (error) { if (!error || error.code !== "ENOENT") throw error; }
  }
  for (const dir of [seasonStat ? seasonDir : "", seriesReal]) {
    if (!dir) continue;
    try { await fsp.rmdir(dir); } catch (error) { if (!error || !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
  }
  return { removed };
}

// 写入一部剧的完整媒体库视图：tvshow.nfo、Season 01/分集 nfo、硬链接（或复制）的 MP4。
// 只操作本模块创建的剧集目录；删除依据是带 HMAC 且绑定文件身份的磁盘清单，绝不采信调用方或 tasks.json 的文件名列表。
export async function writeSeriesNfo({ libraryRoot, folder, meta = {}, episodes = [], managedFiles = [] }) {
  if (!isLibraryFolderName(folder)) throw new Error("媒体库剧集目录名不合法");
  if (!Array.isArray(episodes) || !episodes.length) throw new Error("没有可写入媒体库的已完成分集");
  const sorted = episodes.slice().sort((a, b) => a.index - b.index);
  const prepared = [];
  const desired = new Set();
  const title = meta.title || "短剧";
  // 写盘前完成全部源文件与命名校验：缺失的分集不会留下半套 NFO/视频。
  for (const ep of sorted) {
    if (!ep || !Number.isInteger(ep.index) || ep.index < 0 || typeof ep.rawFile !== "string" || !ep.rawFile) throw new Error("分集信息不合法");
    const sourceStat = await fsp.lstat(ep.rawFile);
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) throw new Error("已完成的分集不是普通文件");
    const base = episodeBaseName(title, ep.name, ep.index);
    const nfoName = base + ".nfo";
    const mediaName = base + ".mp4";
    prepared.push({ ep, base, nfoName, mediaName });
    desired.add(nfoName);
    desired.add(mediaName);
  }
  const rootPath = path.resolve(libraryRoot);
  let rootStat = await lstatOrNull(rootPath);
  if (!rootStat) {
    await fsp.mkdir(path.dirname(rootPath), { recursive: true });
    try { await fsp.mkdir(rootPath); } catch (error) { if (!error || error.code !== "EEXIST") throw error; }
  }
  const root = await existingLibraryRoot(rootPath);
  if (!root) throw unsafePath("媒体库根目录不存在");
  // 密钥放在真实媒体库根的父目录（生产环境即 DATA_DIR），绝不跟随媒体库内可被替换的路径创建。
  const key = await loadLibraryKey(root, true);
  const seriesDir = path.join(root, folder);
  const owned = await createOwnedSeriesDir(root, seriesDir);
  const seriesReal = owned.real;
  const seasonDir = path.join(seriesDir, "Season 01");
  const seasonReal = await ensureSafeChildDirectory(seriesReal, seasonDir, "媒体库季目录");
  const manifest = await readSeriesManifest(seriesReal, key);
  const entries = new Map(manifest.entries.map((entry) => [manifestSlot(entry.kind, entry.name), entry]));
  const previous = manifest.entries;
  // 已存在同名的有效身份条目必须保留到本次新文件真正落盘并重新登记为止：刷新若在首个文件写入前失败，
  // 旧清单仍能证明旧文件归属；只有从未登记或仍是待写占位（identity=null）的目标才新写占位签名。
  const registerPending = (kind, name) => {
    const slot = manifestSlot(kind, name);
    const existing = entries.get(slot);
    if (!existing || !existing.identity) entries.set(slot, signedManifestEntry(key, kind, name, null));
  };
  for (const name of desired) registerPending("season", name);
  registerPending("tvshow", "tvshow.nfo");
  await writeSeriesManifest(seriesReal, key, Array.from(entries.values()));
  let hardlinks = 0;
  let copies = 0;
  // 每个文件落盘后立即登记真实身份；中途失败时，已登记且身份吻合的文件可由后续删除安全清理，
  // 已写但尚未登记的文件宁可成为无法证明归属的孤儿，也绝不误删用户替换的同名文件。
  await atomicWrite(path.join(seriesReal, "tvshow.nfo"), buildTvshowNfo({ ...meta, title }));
  await recordManagedFile(entries, seriesReal, key, "tvshow", "tvshow.nfo", path.join(seriesReal, "tvshow.nfo"));
  for (const { ep, nfoName, mediaName } of prepared) {
    await atomicWrite(path.join(seasonReal, nfoName), buildEpisodeNfo({ title: ep.name, name: ep.name, index: ep.index, seriesTitle: title }));
    await recordManagedFile(entries, seriesReal, key, "season", nfoName, path.join(seasonReal, nfoName));
    const placed = await placeEpisode(ep.rawFile, path.join(seasonReal, mediaName));
    await recordManagedFile(entries, seriesReal, key, "season", mediaName, path.join(seasonReal, mediaName));
    if (placed.mode === "hardlink") hardlinks += 1;
    else copies += 1;
  }
  // 只清理：之前有签名且身份完全匹配、本次不再需要的受管文件，以及本模块命名的临时残留。
  // 用户新增的海报、字幕、额外分集、修改/替换过的同名文件均不动。
  for (const entry of previous) {
    if (entry.kind !== "season" || desired.has(entry.name)) continue;
    try { await removeTrustedManagedFile(seasonReal, key, entry); }
    catch (error) { if (!error || error.code !== "ENOENT") throw error; }
  }
  for (const name of await fsp.readdir(seasonReal)) {
    if (!/^\.hg-nfo-[A-Za-z0-9_-]+\.(tmp|media)$/.test(name)) continue;
    try { await unlinkRegularNoFollow(path.join(seasonReal, name)); } catch (error) { if (!error || error.code !== "ENOENT") throw error; }
  }
  const current = [];
  for (const name of desired) {
    const entry = entries.get(manifestSlot("season", name));
    if (!entry || !entry.identity) throw unsafePath("媒体库受管文件身份未登记");
    current.push(entry);
  }
  const tvEntry = entries.get(manifestSlot("tvshow", "tvshow.nfo"));
  if (!tvEntry || !tvEntry.identity) throw unsafePath("媒体库剧集元数据身份未登记");
  current.push(tvEntry);
  await writeSeriesManifest(seriesReal, key, current);
  const mode = hardlinks > 0 && copies > 0 ? "mixed" : (copies > 0 ? "copy" : "hardlink");
  return { dir: seriesDir, episodes: sorted.length, mode, managed: Array.from(desired) };
}
