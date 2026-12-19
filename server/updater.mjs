import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// 轻量 OTA（应用级热更新）：
//   - 镜像里带一份只读出厂基线（/app/.factory），发布时把 web/ 与 server/ 打成 tar.gz 补丁；
//   - 客户端只下载补丁包，校验 SHA-256 后覆盖运行目录，重启进程生效；
//   - 重启后先确认新进程能监听成功；观察窗口内再次重启不消耗回滚机会，只有监听前崩溃才回滚；
//   - 出厂恢复 = 用 .factory 覆盖回来，不依赖网络。
//
// 设计约束：
//   1) 默认不自动更新（mode=notify），只有显式选择 idle/realtime 才会自动应用；
//   2) 补丁只能改 web/ 与 server/ 下的运行时代码，绝不碰 package.json / node_modules / data；
//   3) updater.mjs 与 start.mjs 自身不参与热更新——它们负责回滚，坏了就没有恢复手段；
//   4) 不做代码签名；官方线路优先，失败后可回退公共 GitHub 加速镜像（第三方仅转发，可关闭），
//      清单与归档的校验和、路径、语法检查始终必须一致。

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const MANIFEST_NAME = "update-manifest.json";
// 仅转发官方 GitHub Release 资产的公共加速前缀。第三方仍能看到访问目标，且能替换清单内容，
// 因此官方线路优先、github 模式完全禁用；可用 UPDATE_PUBLIC_MIRRORS=0 关闭这些兜底线路。
const PUBLIC_UPDATE_MIRROR_PREFIXES = [
  "https://gh-proxy.com/",
  "https://gh-proxy.org/",
  "https://ghproxy.imciel.com/",
];
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 1000;
const SCHEMA = 1;
const OUTER = "hongguo-web";
const BOOTSTRAP_FILES = new Set(["server/updater.mjs", "server/start.mjs"]);
const UPDATABLE_EXT = /\.(?:mjs|cjs|js|json|html|css|svg|png|jpe?g|webp|ico|woff2?|map|webmanifest)$/i;
const SKIP_DIRS = new Set([
  "node_modules", "data", "hongguo-data", ".git", ".dsh-project-memory",
  "sdk-playback", "__pycache__", ".venv", "venv",
]);

function err(code, message, cause) {
  const error = new Error(message || code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function nowIso() { return new Date().toISOString(); }
function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }
function isSha256(v) { return typeof v === "string" && /^[a-f0-9]{64}$/i.test(v); }
function clampInt(v, min, max, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}
function removeQuiet(file) {
  try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* best effort */ }
}
function posix(p) { return String(p).replace(/\\/g, "/"); }

// 补丁路径白名单。所有路径都按 POSIX 相对路径判断；window 下也接受反斜杠输入但会先归一化。
export function isAllowedPath(rel) {
  const p = posix(rel);
  if (!p || p.startsWith("/") || p.includes("\0")) return false;
  const parts = p.split("/");
  if (parts.some((x) => !x || x === "." || x === "..")) return false;
  if (BOOTSTRAP_FILES.has(p)) return false;
  if (parts[0] === "web") return p.length > 4 && UPDATABLE_EXT.test(p);
  if (parts[0] !== "server") return false;
  const rest = parts.slice(1).join("/");
  if (!rest || rest === "package.json" || rest === "pnpm-lock.yaml") return false;
  if (SKIP_DIRS.has(parts[1])) return false;
  // 只允许运行时代码/静态资源；server/vendor 的 cjs、sign 的向量也属于运行时代码。
  const sub = parts[1];
  if (sub === "vendor" || sub === "sign" || sub === "sources" || sub === "scripts") {
    return UPDATABLE_EXT.test(rest);
  }
  // server 根目录只放 *.mjs / *.cjs，避免把 README/配置混进补丁。
  return parts.length === 2 && /\.(?:mjs|cjs)$/i.test(parts[1]);
}

export function compareVersions(a, b) {
  const norm = (v) => String(v || "").replace(/^v/i, "").split(/[.+-]/).filter(Boolean);
  const aa = norm(a), bb = norm(b);
  const len = Math.max(aa.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    const x = aa[i], y = bb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else {
      const c = String(x).localeCompare(String(y));
      if (c !== 0) return c < 0 ? -1 : 1;
    }
  }
  return 0;
}
export function isNewer(latest, current) { return compareVersions(latest, current) > 0; }

export function normalizeSettings(input, defaults = {}) {
  const src = input && typeof input === "object" ? input : {};
  const base = {
    mode: ["off", "notify", "idle", "realtime"].includes(defaults.mode) ? defaults.mode : "notify",
    line: ["auto", "github", "mirror"].includes(defaults.line) ? defaults.line : "auto",
    windowStart: clampInt(defaults.windowStart, 0, 23, 3),
    windowEnd: clampInt(defaults.windowEnd, 0, 23, 6),
    checkIntervalMinutes: clampInt(defaults.checkIntervalMinutes, 15, 1440, 360),
  };
  const out = { ...base };
  if (src.mode !== undefined) {
    if (!["off", "notify", "idle", "realtime"].includes(src.mode)) throw err("BAD_INPUT", "自动更新策略只能是 off / notify / idle / realtime");
    out.mode = src.mode;
  }
  if (src.line !== undefined) {
    if (!["auto", "github", "mirror"].includes(src.line)) throw err("BAD_INPUT", "更新线路只能是 auto / github / mirror");
    out.line = src.line;
  }
  for (const key of ["windowStart", "windowEnd"]) {
    if (src[key] !== undefined) out[key] = clampInt(src[key], 0, 23, -1);
    if (out[key] < 0) throw err("BAD_INPUT", "更新时段必须是 0–23 点");
  }
  if (src.checkIntervalMinutes !== undefined) {
    out.checkIntervalMinutes = clampInt(src.checkIntervalMinutes, 15, 1440, -1);
    if (out.checkIntervalMinutes < 0) throw err("BAD_INPUT", "检查间隔必须在 15–1440 分钟之间");
  }
  return out;
}

// ---------------------------------------------------------------- tar.gz

function octal(value, width) {
  return Math.max(0, Number(value) || 0).toString(8).padStart(width - 1, "0") + "\0";
}
function pad512(buf) {
  const rest = buf.length % 512;
  return rest ? Buffer.concat([buf, Buffer.alloc(512 - rest)]) : buf;
}
export function buildTarGz(files, options = {}) {
  const mtime = options.mtime || Math.floor(Date.now() / 1000);
  const blocks = [];
  for (const entry of files || []) {
    const name = posix(entry.path);
    if (!isAllowedPath(name)) throw err("UPDATE_BAD_MANIFEST", "补丁里包含不允许的路径：" + name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ""));
    let prefix = "";
    let short = name;
    if (Buffer.byteLength(name) > 100) {
      const idx = name.lastIndexOf("/");
      if (idx <= 0 || Buffer.byteLength(name.slice(0, idx)) > 155) throw err("UPDATE_BAD_MANIFEST", "路径过长：" + name);
      prefix = name.slice(0, idx);
      short = name.slice(idx + 1);
    }
    const header = Buffer.alloc(512, 0);
    header.write(short, 0, 100, "utf8");
    header.write(octal(0o644, 8), 100, 8, "ascii");
    header.write(octal(0, 8), 108, 8, "ascii");
    header.write(octal(0, 8), 116, 8, "ascii");
    header.write(octal(data.length, 12), 124, 12, "ascii");
    header.write(octal(mtime, 12), 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("root", 265, 32, "ascii");
    header.write("root", 297, 32, "ascii");
    header.write(prefix, 345, 155, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header, pad512(data));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 });
}

function parseOctal(buf) {
  const s = buf.toString("ascii").replace(/\0.*$/, "").trim();
  if (!s) return 0;
  const n = parseInt(s, 8);
  return Number.isFinite(n) ? n : 0;
}

// 极简 ustar 解包：只接受普通文件，拒绝目录/符号链接/硬链接/GNU 长文件名，
// 并做路径白名单 + 解压后总大小限制，避免 tar 路径穿越与 zip bomb。
export function extractTarGz(buffer) {
  let raw;
  try {
    raw = zlib.gunzipSync(buffer, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    throw err("UPDATE_EXTRACT", "补丁包解压失败（不是合法 gzip）", error);
  }
  const files = new Map();
  let offset = 0;
  let total = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const expected = parseOctal(header.subarray(148, 156));
    let actual = 0;
    for (let i = 0; i < 512; i += 1) actual += i >= 148 && i < 156 ? 32 : header[i];
    if (expected !== actual) throw err("UPDATE_EXTRACT", "补丁包 tar 头校验失败");
    const type = String.fromCharCode(header[156] || 48);
    if (type !== "0" && type !== "\0") throw err("UPDATE_EXTRACT", "补丁包只能包含普通文件");
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const rel = posix(prefix ? prefix + "/" + name : name);
    if (!isAllowedPath(rel)) throw err("UPDATE_EXTRACT", "补丁包包含不允许的路径：" + rel);
    if (files.has(rel)) throw err("UPDATE_EXTRACT", "补丁包包含重复文件：" + rel);
    const size = parseOctal(header.subarray(124, 136));
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ARCHIVE_BYTES) throw err("UPDATE_EXTRACT", "补丁文件大小异常：" + rel);
    total += size;
    if (total > MAX_UNPACKED_BYTES) throw err("UPDATE_EXTRACT", "补丁解压后超过大小上限");
    const start = offset + 512;
    if (start + size > raw.length) throw err("UPDATE_EXTRACT", "补丁包被截断");
    files.set(rel, raw.subarray(start, start + size));
    offset = start + Math.ceil(size / 512) * 512;
  }
  if (!files.size) throw err("UPDATE_EXTRACT", "补丁包为空");
  if (files.size > MAX_FILES) throw err("UPDATE_EXTRACT", "补丁文件数量超限");
  return files;
}

// ---------------------------------------------------------------- manifest

export function validateManifest(input) {
  const m = input && typeof input === "object" ? input : null;
  if (!m) throw err("UPDATE_BAD_MANIFEST", "更新清单不是 JSON 对象");
  if (Number(m.schema) !== SCHEMA) throw err("UPDATE_BAD_MANIFEST", "不支持的更新清单版本");
  if (m.app && m.app !== OUTER) throw err("UPDATE_BAD_MANIFEST", "更新清单不属于 hongguo-web");
  const version = String(m.version || "").trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(version)) throw err("UPDATE_BAD_MANIFEST", "更新版本号无效");
  const archive = m.archive && typeof m.archive === "object" ? m.archive : null;
  if (!archive) throw err("UPDATE_BAD_MANIFEST", "更新清单缺少 archive");
  const name = String(archive.name || "").trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/.test(name) || name.includes("/")) throw err("UPDATE_BAD_MANIFEST", "补丁包文件名无效");
  if (!isSha256(archive.sha256)) throw err("UPDATE_BAD_MANIFEST", "补丁包 sha256 无效");
  const size = Number(archive.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_ARCHIVE_BYTES) throw err("UPDATE_BAD_MANIFEST", "补丁包大小无效");
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > MAX_FILES) throw err("UPDATE_BAD_MANIFEST", "更新清单文件列表无效");
  const seen = new Set();
  let total = 0;
  const files = m.files.map((item) => {
    const rel = posix(item && item.path);
    if (!isAllowedPath(rel)) throw err("UPDATE_BAD_MANIFEST", "更新清单包含不允许的路径：" + rel);
    if (seen.has(rel)) throw err("UPDATE_BAD_MANIFEST", "更新清单包含重复路径：" + rel);
    seen.add(rel);
    if (!isSha256(item.sha256)) throw err("UPDATE_BAD_MANIFEST", "文件 sha256 无效：" + rel);
    const fileSize = Number(item.size);
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > MAX_ARCHIVE_BYTES) throw err("UPDATE_BAD_MANIFEST", "文件大小无效：" + rel);
    total += fileSize;
    if (total > MAX_UNPACKED_BYTES) throw err("UPDATE_BAD_MANIFEST", "更新文件总大小超限");
    return { path: rel, sha256: String(item.sha256).toLowerCase(), size: fileSize };
  });
  let archiveUrl = "";
  if (archive.url !== undefined && archive.url !== "") {
    if (typeof archive.url !== "string" || !/^https?:\/\//i.test(archive.url)) throw err("UPDATE_BAD_MANIFEST", "补丁包地址无效");
    archiveUrl = archive.url;
  }
  return {
    schema: SCHEMA,
    app: OUTER,
    version,
    releasedAt: typeof m.releasedAt === "string" ? m.releasedAt.slice(0, 64) : "",
    notes: typeof m.notes === "string" ? m.notes.slice(0, 4000) : "",
    archive: { name, sha256: String(archive.sha256).toLowerCase(), size, url: archiveUrl },
    files,
    totalSize: total,
    htmlUrl: typeof m.htmlUrl === "string" ? m.htmlUrl.slice(0, 500) : "",
  };
}

// ---------------------------------------------------------------- helpers

export function listPayloadFiles(appRoot) {
  const out = [];
  function walk(rel) {
    const full = path.join(appRoot, rel.split("/").join(path.sep));
    let stat;
    try { stat = fs.statSync(full); } catch { return; }
    if (!stat.isDirectory()) return;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      const childRel = rel + "/" + entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(childRel);
      } else if (entry.isFile() && isAllowedPath(childRel)) {
        out.push(childRel);
      }
    }
  }
  walk("web");
  walk("server");
  return out.sort();
}

function resolveInside(root, rel) {
  const target = path.resolve(root, rel.split("/").join(path.sep));
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw err("UPDATE_BAD_MANIFEST", "目标路径逃逸：" + rel);
  }
  return target;
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".ota-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, data);
  try { fs.chmodSync(tmp, 0o644); } catch { /* fs may not support chmod */ }
  fs.renameSync(tmp, file);
}

function copyAtomic(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + ".ota-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  fs.copyFileSync(src, tmp);
  try { fs.chmodSync(tmp, 0o644); } catch { /* ignore */ }
  fs.renameSync(tmp, dest);
}

function validateStagedSyntax(stagingRoot, files) {
  for (const item of files) {
    const full = path.join(stagingRoot, item.path.split("/").join(path.sep));
    if (/\.(?:mjs|cjs|js)$/i.test(item.path)) {
      const result = spawnSync(process.execPath, ["--check", full], { timeout: 15000, encoding: "utf8" });
      if (result.status !== 0) {
        const detail = String((result.stderr || result.error && result.error.message || "")).trim().slice(0, 500);
        throw err("UPDATE_BAD_PATCH", "补丁文件语法检查失败：" + item.path + (detail ? "（" + detail + "）" : ""));
      }
    } else if (/\.json$/i.test(item.path)) {
      try { JSON.parse(fs.readFileSync(full, "utf8")); }
      catch (error) { throw err("UPDATE_BAD_PATCH", "补丁 JSON 解析失败：" + item.path, error); }
    }
  }
}

function safePublicUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch { return ""; }
}

// ---------------------------------------------------------------- updater

export function createUpdater(options = {}) {
  const appRoot = path.resolve(options.appRoot || APP_ROOT);
  const dataDir = path.resolve(options.dataDir || path.join(appRoot, "data"));
  const updatesDir = path.join(dataDir, "updates");
  const stateFile = path.join(updatesDir, "state.json");
  const settingsFile = path.join(updatesDir, "settings.json");
  const pendingFile = path.join(updatesDir, "pending.json");
  const baseVersion = String(options.baseVersion || process.env.APP_VERSION || "0.0.0");
  const logger = options.logger || ((line) => console.log(line));
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  let restartHandler = typeof options.restart === "function" ? options.restart : null;
  let safeHandler = typeof options.isSafe === "function" ? options.isSafe : null;
  const now = options.now || (() => Date.now());
  const env = options.env || process.env;
  const repo = String(env.UPDATE_REPO || "").trim();
  const manifestUrl = String(env.UPDATE_MANIFEST_URL || "").trim();
  const mirrorUrl = String(env.UPDATE_MIRROR_URL || "").trim();
  const publicMirrorsEnabled = String(env.UPDATE_PUBLIC_MIRRORS || "1").trim() !== "0";
  const githubToken = String(env.UPDATE_GITHUB_TOKEN || "").trim();
  const autoEnabled = String(env.UPDATE_AUTO || "1") !== "0";
  const factoryDir = path.resolve(env.UPDATE_FACTORY_DIR || path.join(updatesDir, "factory"));
  const restartEnabled = String(env.UPDATE_RESTART || "1") !== "0";
  const healthyDelayMs = clampInt(env.UPDATE_HEALTHY_DELAY_SECONDS, 3, 300, 20) * 1000;

  let state = { schema: SCHEMA, applied: [], lastCheck: null };
  let settings = normalizeSettings({}, {
    mode: "notify",
    line: "auto",
    checkIntervalMinutes: clampInt(env.UPDATE_CHECK_INTERVAL_MINUTES, 15, 1440, 360),
  });
  let pending = null;
  let release = null;
  let job = { phase: "idle", startedAt: 0, finishedAt: 0, progress: 0, total: 0, message: "", error: "" };
  let lastError = "";
  let restartRequired = false;
  let preflighted = false;
  let healthyTimer = null;
  let schedulerTimer = null;
  let lastBoot = null;

  function log(event, extra) {
    try { logger(JSON.stringify({ event: "ota_" + event, ...(extra || {}) })); } catch { /* ignore */ }
  }
  function configured() { return Boolean(manifestUrl || repo); }
  function ensureDirs() { fs.mkdirSync(updatesDir, { recursive: true }); }
  function loadState() {
    const raw = readJson(stateFile, null);
    if (raw && Number(raw.schema) === SCHEMA && Array.isArray(raw.applied)) state = raw;
    else state = { schema: SCHEMA, applied: [], lastCheck: null };
  }
  function saveState() { writeJsonAtomic(stateFile, state); }
  function loadSettings() {
    const raw = readJson(settingsFile, {});
    try { settings = normalizeSettings(raw, settings); } catch { /* 保留默认值 */ }
  }
  function saveSettings() { writeJsonAtomic(settingsFile, settings); }
  function readPending() {
    const raw = readJson(pendingFile, null);
    return raw && typeof raw === "object" && Array.isArray(raw.files) ? raw : null;
  }
  function savePending(value) { writeJsonAtomic(pendingFile, value); }
  function clearPending() { removeQuiet(pendingFile); pending = null; }
  function effectiveVersion() {
    if (pending && pending.version) return String(pending.version);
    if (state.applied.length) return String(state.applied[state.applied.length - 1].version);
    return baseVersion;
  }
  function safe() {
    if (!safeHandler) return { ok: true, streams: 0, transcodes: 0, hls: 0, reason: "" };
    try {
      const result = safeHandler() || {};
      return {
        ok: result.ok !== false,
        streams: Number(result.streams || 0) || 0,
        transcodes: Number(result.transcodes || 0) || 0,
        hls: Number(result.hls || 0) || 0,
        reason: String(result.reason || ""),
      };
    } catch (error) {
      return { ok: false, streams: 0, transcodes: 0, hls: 0, reason: "无法确认播放/转码状态：" + String(error.message || error) };
    }
  }
  function isBusy() { return ["preparing", "downloading", "verifying", "applying", "restarting"].includes(job.phase); }
  function setJob(patch) { job = { ...job, ...patch }; }
  // 是否真有比当前生效版本更新的补丁：不能只看上次检查时写下的 available，
  // 生效/回滚/恢复出厂都会改变当前版本，旧标志会把同一版本当成可更新，或让回滚后检测不到新版。
  function latestAvailable() {
    const l = state.lastCheck && state.lastCheck.latest;
    return Boolean(l && l.version && isNewer(l.version, effectiveVersion()));
  }
  function syncAvailability() {
    const l = state.lastCheck && state.lastCheck.latest;
    if (l) l.available = Boolean(l.version && isNewer(l.version, effectiveVersion()));
  }
  function publicLatest() {
    const l = state.lastCheck && state.lastCheck.latest;
    if (!l) return null;
    return {
      version: l.version || "",
      available: latestAvailable(),
      publishedAt: l.publishedAt || "",
      notes: l.notes || "",
      size: Number(l.size || 0) || 0,
      htmlUrl: safePublicUrl(l.htmlUrl || "") || "",
    };
  }
  function status() {
    return {
      configured: configured(),
      repo: repo || "",
      version: effectiveVersion(),
      baseVersion,
      mode: settings.mode,
      line: settings.line,
      windowStart: settings.windowStart,
      windowEnd: settings.windowEnd,
      checkIntervalMinutes: settings.checkIntervalMinutes,
      autoEnabled,
      latest: publicLatest(),
      lastCheckAt: (state.lastCheck && state.lastCheck.at) || 0,
      lastError: lastError || "",
      applied: state.applied.map((x) => ({ version: x.version, appliedAt: x.appliedAt, files: (x.files || []).length })),
      pending: pending ? { version: pending.version, boots: Number(pending.boots || 0) } : null,
      restartRequired,
      job: { ...job },
      safe: safe(),
      lastBoot,
      mirror: Boolean(mirrorUrl) || publicMirrorsEnabled,
      mirrorCustom: Boolean(mirrorUrl),
      mirrorPublic: publicMirrorsEnabled,
      factoryReady: fs.existsSync(path.join(factoryDir, "web", "index.html")),
    };
  }
  function updateInfo() {
    const l = publicLatest();
    return l && l.available ? { available: true, version: l.version } : { available: false, version: "" };
  }

  function inWindow(date = new Date()) {
    const hour = date.getHours();
    const a = settings.windowStart, b = settings.windowEnd;
    if (a === b) return true;
    return a < b ? hour >= a && hour < b : hour >= a || hour < b;
  }

  async function fetchBuffer(url, maxBytes = MAX_MANIFEST_BYTES, timeoutMs = 20000) {
    if (typeof fetchImpl !== "function") throw err("UPDATE_DOWNLOAD", "当前 Node 不支持 fetch");
    const headers = { "user-agent": "hongguo-web-updater/1", accept: "*/*" };
    let hostname = "";
    try {
      hostname = new URL(url).hostname;
      if (githubToken && hostname === "api.github.com") headers.authorization = "Bearer " + githubToken;
    } catch { /* 非 URL 交给 fetch 报错 */ }
    let res;
    try {
      res = await fetchImpl(url, { headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw err("UPDATE_DOWNLOAD", "下载失败：" + String(error.message || error), error);
    }
    if (!res || !res.ok) {
      const code = res && res.status;
      const hint = code === 403 || code === 429
        ? (hostname === "api.github.com" ? "（GitHub 接口限流，可稍后重试或配置 UPDATE_GITHUB_TOKEN）" : "（请求被拒绝或限流，可稍后重试）")
        : "";
      throw err("UPDATE_DOWNLOAD", "下载失败：HTTP " + code + hint);
    }
    const length = Number(res.headers && res.headers.get && res.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxBytes) throw err("UPDATE_DOWNLOAD", "下载内容超过大小上限");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw err("UPDATE_DOWNLOAD", "下载内容超过大小上限");
    return buf;
  }

  // UPDATE_MIRROR_URL 兼容三种写法：{url} 替换完整官方地址；含 {tag}/{asset} 的模板；或纯前缀。
  function fillMirrorTemplate(template, officialUrl, tag, assetName) {
    if (template.includes("{url}")) return template.replaceAll("{url}", officialUrl);
    let base = template.replace(/\/+$/, "");
    const hasAsset = base.includes("{asset}");
    if (base.includes("{tag}")) base = base.replaceAll("{tag}", encodeURIComponent(tag || "latest"));
    if (hasAsset) base = base.replaceAll("{asset}", encodeURIComponent(assetName));
    return hasAsset ? base : base + "/" + encodeURIComponent(assetName);
  }
  function officialArchiveBase(tag) {
    return "https://github.com/" + repo + "/releases/download/" + encodeURIComponent(tag) + "/";
  }
  function archiveCandidates(primary, tag, manifest) {
    const out = [];
    if (primary) out.push({ url: primary, kind: "github", source: "github" });
    if (mirrorUrl) {
      out.push({ url: fillMirrorTemplate(mirrorUrl, primary, tag, manifest.archive.name), kind: "mirror", source: "custom" });
    }
    // 只代理本仓库的官方 Release 资产：自定义 UPDATE_MANIFEST_URL 不会被发给公共镜像。
    const officialRelease = "https://github.com/" + repo + "/releases/download/";
    const publicAllowed = publicMirrorsEnabled && !(settings.line === "mirror" && mirrorUrl);
    if (publicAllowed && repo && typeof primary === "string" && primary.startsWith(officialRelease)) {
      for (const prefix of PUBLIC_UPDATE_MIRROR_PREFIXES) {
        out.push({ url: prefix + primary, kind: "mirror", source: "builtin", mirror: prefix.replace(/^https:\/\/|\/$/g, "") });
      }
    }
    const seen = new Set();
    return out.filter((x) => {
      if (!safePublicUrl(x.url) || seen.has(x.url)) return false;
      seen.add(x.url);
      return true;
    });
  }

  // GitHub Releases 的公开页面重定向不消耗 API 配额：api.github.com 未认证按 IP 限 60 次/小时，
  // 家用宽带/NAS 常在共享出口 IP 上被别的用户打满，直接返回 403，导致「检查更新失败」。
  // 因此优先用 https://github.com/<repo>/releases/latest 的 302 Location 取最新 tag，再按约定
  // 从 /releases/download/<tag>/ 下载清单与补丁；API 仅作为兜底（可取到发布时间与备注）。
  async function resolveReleaseViaWeb() {
    const latestUrl = "https://github.com/" + repo + "/releases/latest";
    const headers = { "user-agent": "hongguo-web-updater/1", accept: "text/html,*/*" };
    let res;
    try {
      res = await fetchImpl(latestUrl, { headers, redirect: "manual", signal: AbortSignal.timeout(20000) });
    } catch (error) {
      throw err("UPDATE_DOWNLOAD", "下载失败：" + String(error.message || error), error);
    }
    let location = "";
    if (res && res.status >= 300 && res.status < 400) location = String(res.headers.get("location") || "");
    // 某些代理会自行跟随重定向（status 200），此时用最终 URL 里解析 tag。
    if (!location && res && res.url) location = String(res.url);
    const found = /\/releases\/tag\/([^/?#]+)/.exec(location);
    if (!found) throw err("UPDATE_DOWNLOAD", "GitHub Release 页面没有返回最新版本（HTTP " + (res && res.status) + "）");
    const tag = decodeURIComponent(found[1]);
    if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(tag)) throw err("UPDATE_DOWNLOAD", "最新版本号无效：" + tag);
    const base = "https://github.com/" + repo + "/releases/download/" + encodeURIComponent(tag) + "/";
    const manifestUrl = base + MANIFEST_NAME;
    const raw = await fetchBuffer(manifestUrl);
    let json;
    try { json = JSON.parse(raw.toString("utf8")); }
    catch (error) { throw err("UPDATE_BAD_MANIFEST", "更新清单不是合法 JSON", error); }
    const manifest = validateManifest(json);
    const archiveUrl = manifest.archive.url || new URL(encodeURIComponent(manifest.archive.name), base).href;
    return {
      manifest,
      tag,
      publishedAt: "",
      htmlUrl: "https://github.com/" + repo + "/releases/tag/" + encodeURIComponent(tag),
      archiveUrls: archiveCandidates(archiveUrl, tag, manifest),
      manifestUrl,
    };
  }

  function publicMirrorTargets() {
    return PUBLIC_UPDATE_MIRROR_PREFIXES.map((prefix) => ({
      template: prefix + "{url}",
      name: prefix.replace(/^https:\/\/|\/$/g, ""),
      custom: false,
    }));
  }

  // 镜像不能给出官方 tag，因此直接走 GitHub 的 latest/download/<asset> 别名（会重定向到当前正式版）。
  // 返回的归档地址仍以官方 github.com 为主，校验和、白名单与语法检查全部照旧。
  async function resolveReleaseViaMirrorAliases(targets, mode) {
    const alias = "https://github.com/" + repo + "/releases/latest/download/" + MANIFEST_NAME;
    const failures = [];
    for (const target of targets) {
      const url = target.template.replaceAll("{url}", alias);
      try {
        log("mirror_manifest_start", { mirror: target.name, mode });
        const raw = await fetchBuffer(url, MAX_MANIFEST_BYTES, target.custom ? 20000 : 12000);
        let json;
        try { json = JSON.parse(raw.toString("utf8")); }
        catch (error) { throw err("UPDATE_BAD_MANIFEST", "更新清单不是合法 JSON", error); }
        const manifest = validateManifest(json);
        const tag = manifest.version.startsWith("v") ? manifest.version : "v" + manifest.version;
        const archiveUrl = officialArchiveBase(tag) + encodeURIComponent(manifest.archive.name);
        log("release_resolved", { via: target.custom ? "custom_mirror" : "public_mirror", mirror: target.name, tag });
        return {
          manifest,
          tag,
          publishedAt: manifest.releasedAt || "",
          htmlUrl: "https://github.com/" + repo + "/releases/tag/" + encodeURIComponent(tag),
          archiveUrls: archiveCandidates(archiveUrl, tag, manifest),
          manifestUrl: url,
        };
      } catch (error) {
        const message = String(error && error.message || error);
        failures.push(target.name + "：" + message);
        log("mirror_manifest_failed", { mirror: target.name, mode, message: message.slice(0, 200) });
      }
    }
    const prefix = mode === "mirror" ? "镜像线路失败：" : "公共镜像也失败：";
    throw err("UPDATE_DOWNLOAD", prefix + failures.join("；"));
  }

  async function resolveReleaseViaApi() {
    const apiUrl = "https://api.github.com/repos/" + repo + "/releases/latest";
    const raw = await fetchBuffer(apiUrl, MAX_MANIFEST_BYTES, 25000);
    let releaseJson;
    try { releaseJson = JSON.parse(raw.toString("utf8")); }
    catch (error) { throw err("UPDATE_DOWNLOAD", "GitHub Release 响应不是合法 JSON", error); }
    if (!releaseJson || !releaseJson.tag_name) throw err("UPDATE_DOWNLOAD", "GitHub Release 响应缺少 tag_name");
    const assets = Array.isArray(releaseJson.assets) ? releaseJson.assets : [];
    const manifestAsset = assets.find((a) => a && a.name === MANIFEST_NAME);
    if (!manifestAsset || !manifestAsset.browser_download_url) throw err("UPDATE_DOWNLOAD", "Release 里没有 " + MANIFEST_NAME);
    const manifestRaw = await fetchBuffer(manifestAsset.browser_download_url);
    let manifestJson;
    try { manifestJson = JSON.parse(manifestRaw.toString("utf8")); }
    catch (error) { throw err("UPDATE_BAD_MANIFEST", "更新清单不是合法 JSON", error); }
    const manifest = validateManifest(manifestJson);
    const archiveAsset = assets.find((a) => a && a.name === manifest.archive.name);
    const archiveUrl = (archiveAsset && archiveAsset.browser_download_url) || new URL(manifest.archive.name, manifestAsset.browser_download_url).href;
    return {
      manifest,
      tag: String(releaseJson.tag_name || ""),
      publishedAt: String(releaseJson.published_at || ""),
      htmlUrl: String(releaseJson.html_url || ""),
      archiveUrls: archiveCandidates(archiveUrl, String(releaseJson.tag_name || ""), manifest),
      manifestUrl: manifestAsset.browser_download_url,
    };
  }

  async function resolveRelease() {
    if (manifestUrl) {
      const raw = await fetchBuffer(manifestUrl);
      let json;
      try { json = JSON.parse(raw.toString("utf8")); }
      catch (error) { throw err("UPDATE_BAD_MANIFEST", "更新清单不是合法 JSON", error); }
      const manifest = validateManifest(json);
      const base = new URL(manifestUrl);
      const archiveUrl = manifest.archive.url
        ? new URL(manifest.archive.url, base).href
        : new URL(manifest.archive.name, base).href;
      const tag = manifest.version.startsWith("v") ? manifest.version : "v" + manifest.version;
      return { manifest, tag, publishedAt: manifest.releasedAt, htmlUrl: manifest.htmlUrl, archiveUrls: archiveCandidates(archiveUrl, tag, manifest), manifestUrl };
    }
    if (!repo) throw err("UPDATE_NOT_CONFIGURED", "未配置更新源：请设置 UPDATE_REPO 或 UPDATE_MANIFEST_URL");
    if (settings.line === "mirror") {
      const custom = mirrorUrl.includes("{url}") ? [{ template: mirrorUrl, name: "UPDATE_MIRROR_URL", custom: true }] : [];
      const targets = custom.length ? custom : (publicMirrorsEnabled ? publicMirrorTargets() : []);
      if (targets.length) return await resolveReleaseViaMirrorAliases(targets, "mirror");
      if (!mirrorUrl) throw err("UPDATE_NO_MIRROR", "镜像加速已关闭：请配置 UPDATE_MIRROR_URL 或开启 UPDATE_PUBLIC_MIRRORS");
      // 兼容只写前缀或 {tag}/{asset} 的旧自定义镜像：仍需从官方页面取得 tag 后再从镜像下载。
    }
    let webError = null;
    try {
      const viaWeb = await resolveReleaseViaWeb();
      log("release_resolved", { via: "web", tag: viaWeb.tag });
      return viaWeb;
    } catch (error) {
      webError = error;
      log("release_web_failed", { message: String(error.message || error).slice(0, 200) });
    }
    let apiError = null;
    try { return await resolveReleaseViaApi(); }
    catch (error) { apiError = error; }
    const officialError = String(apiError.message || apiError) + "；网页线路也失败：" + String(webError.message || webError).slice(0, 160);
    const customFallback = mirrorUrl.includes("{url}") ? [{ template: mirrorUrl, name: "UPDATE_MIRROR_URL", custom: true }] : [];
    if (settings.line === "auto" && (publicMirrorsEnabled || customFallback.length)) {
      const targets = customFallback.concat(publicMirrorsEnabled ? publicMirrorTargets() : []);
      try { return await resolveReleaseViaMirrorAliases(targets, "auto"); }
      catch (mirrorError) { throw err("UPDATE_DOWNLOAD", officialError + "；" + String(mirrorError.message || mirrorError), apiError); }
    }
    throw err("UPDATE_DOWNLOAD", officialError, apiError);
  }
  async function check(opts = {}) {
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    if (!configured()) throw err("UPDATE_NOT_CONFIGURED", "未配置更新源：请设置 UPDATE_REPO 或 UPDATE_MANIFEST_URL");
    const force = Boolean(opts.force);
    const lastAt = Number(state.lastCheck && state.lastCheck.at) || 0;
    if (!force && lastAt && now() - lastAt < 60 * 1000 && state.lastCheck.latest) {
      return { ok: true, current: effectiveVersion(), latest: publicLatest(), available: Boolean(publicLatest().available), cached: true };
    }
    setJob({ phase: "checking", startedAt: now(), finishedAt: 0, progress: 0, total: 0, message: "正在检查更新", error: "" });
    try {
      const found = await resolveRelease();
      const current = effectiveVersion();
      const available = isNewer(found.manifest.version, current);
      release = found;
      const latest = {
        version: found.manifest.version,
        available,
        publishedAt: found.publishedAt,
        notes: found.manifest.notes,
        size: found.manifest.archive.size,
        htmlUrl: found.htmlUrl || found.manifest.htmlUrl,
        tag: found.tag,
        sha256: found.manifest.archive.sha256,
      };
      state.lastCheck = { at: now(), latest };
      saveState();
      lastError = "";
      setJob({ phase: "idle", finishedAt: now(), message: available ? "发现新版本 " + latest.version : "已是最新版本", error: "" });
      log("check_ok", { version: latest.version, available, current });
      return { ok: true, current, latest: publicLatest(), available };
    } catch (error) {
      lastError = String(error.message || error);
      state.lastCheck = { at: now(), latest: (state.lastCheck && state.lastCheck.latest) || null, error: lastError };
      saveState();
      setJob({ phase: "error", finishedAt: now(), message: "检查更新失败", error: lastError });
      log("check_failed", { message: lastError });
      throw error;
    }
  }

  function ensureFactory() {
    const marker = path.join(factoryDir, "web", "index.html");
    if (fs.existsSync(marker)) return factoryDir;
    if (state.applied.length) {
      throw err("UPDATE_NO_FACTORY", "缺少出厂基线（" + factoryDir + "），无法恢复出厂；请重新拉取镜像");
    }
    const files = listPayloadFiles(appRoot);
    if (!files.length) throw err("UPDATE_NO_FACTORY", "没有可快照的运行文件");
    for (const rel of files) {
      const src = path.join(appRoot, rel.split("/").join(path.sep));
      const dest = path.join(factoryDir, rel.split("/").join(path.sep));
      copyAtomic(src, dest);
    }
    writeJsonAtomic(path.join(factoryDir, "factory-meta.json"), { version: baseVersion, createdAt: nowIso() });
    log("factory_created", { dir: factoryDir, files: files.length });
    return factoryDir;
  }

  function restorePending(value) {
    const files = Array.isArray(value.files) ? value.files : [];
    for (const item of files) {
      const target = resolveInside(appRoot, item.path);
      if (item.hadOriginal) {
        const backup = path.join(value.backupDir, item.path.split("/").join(path.sep));
        if (!fs.existsSync(backup)) throw err("UPDATE_ROLLBACK", "回滚备份缺失：" + item.path);
        copyAtomic(backup, target);
      } else {
        removeQuiet(target);
      }
    }
  }

  function scheduleRestart(reason) {
    if (!restartEnabled || !restartHandler) {
      restartRequired = true;
      setJob({ phase: "restart_required", message: "补丁已写入，重启进程/容器后生效" });
      log("restart_required", { reason });
      return;
    }
    setJob({ phase: "restarting", message: "补丁已写入，正在重启服务" });
    log("restarting", { reason });
    const timer = setTimeout(() => {
      try { restartHandler(reason); } catch (error) {
        restartRequired = true;
        setJob({ phase: "restart_required", error: String(error.message || error) });
      }
    }, 600);
    if (timer.unref) timer.unref();
  }

  async function downloadArchive(found, dest) {
    let candidates = found.archiveUrls || [];
    if (settings.line === "github") candidates = candidates.filter((x) => x.kind === "github");
    if (settings.line === "mirror") candidates = candidates.filter((x) => x.kind === "mirror");
    if (!candidates.length) throw err("UPDATE_NO_MIRROR", "当前更新线路没有可用下载地址");
    const failures = [];
    for (const candidate of candidates) {
      try {
        log("download_start", { url: safePublicUrl(candidate.url), line: candidate.kind });
        await downloadFile(candidate.url, dest, found.manifest.archive);
        return candidate;
      } catch (error) {
        failures.push(String(error.message || error));
        removeQuiet(dest);
      }
    }
    throw err("UPDATE_DOWNLOAD", "所有下载线路失败：" + failures.slice(0, 3).join("；"));
  }

  async function downloadFile(url, dest, expected) {
    if (typeof fetchImpl !== "function") throw err("UPDATE_DOWNLOAD", "当前 Node 不支持 fetch");
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { "user-agent": "hongguo-web-updater/1", accept: "application/octet-stream" },
        redirect: "follow",
        signal: AbortSignal.timeout(120000),
      });
    } catch (error) {
      throw err("UPDATE_DOWNLOAD", "下载失败：" + String(error.message || error), error);
    }
    if (!res || !res.ok) throw err("UPDATE_DOWNLOAD", "下载失败：HTTP " + (res && res.status));
    const length = Number(res.headers && res.headers.get && res.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_ARCHIVE_BYTES) throw err("UPDATE_DOWNLOAD", "补丁包超过大小上限");
    setJob({ total: Number.isFinite(length) && length > 0 ? length : expected.size, progress: 0 });
    const hash = crypto.createHash("sha256");
    const fh = await fs.promises.open(dest, "w");
    let received = 0;
    try {
      if (res.body && typeof res.body[Symbol.asyncIterator] === "function") {
        for await (const chunk of res.body) {
          received += chunk.length;
          if (received > MAX_ARCHIVE_BYTES) throw err("UPDATE_DOWNLOAD", "补丁包超过大小上限");
          hash.update(chunk);
          await fh.write(chunk);
          if (received % (256 * 1024) < chunk.length) setJob({ progress: received });
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        received = buf.length;
        hash.update(buf);
        await fh.write(buf);
      }
    } finally {
      await fh.close();
    }
    if (received !== expected.size) throw err("UPDATE_DOWNLOAD", "补丁包大小不符：期望 " + expected.size + "，实际 " + received);
    const digest = hash.digest("hex");
    if (digest !== expected.sha256) throw err("UPDATE_DOWNLOAD", "补丁包 sha256 校验失败");
    setJob({ progress: received, total: received });
  }

  async function applyNow() {
    if (!configured()) throw err("UPDATE_NOT_CONFIGURED", "未配置更新源");
    if (pending) throw err("UPDATE_PENDING", "已有补丁等待重启确认，暂不能再次更新");
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    try {
      // 先检查再进入 preparing：check() 自身也用 isBusy() 防重入，若先设 preparing 会被自己拦下。
      if (!release || !latestAvailable()) await check({ force: true });
      setJob({ phase: "preparing", startedAt: now(), finishedAt: 0, progress: 0, total: 0, message: "准备更新", error: "" });
      const found = release;
      if (!found || !latestAvailable()) {
        throw err("UPDATE_NO_UPDATE", "当前已是最新版本");
      }
      const manifest = found.manifest;
      const staging = path.join(updatesDir, "staging", manifest.version);
      removeQuiet(staging);
      fs.mkdirSync(path.join(staging, "payload"), { recursive: true });
      const archivePath = path.join(staging, "patch.tar.gz");
      setJob({ phase: "downloading", message: "正在下载补丁 " + manifest.version, progress: 0, total: manifest.archive.size });
      await downloadArchive(found, archivePath);
      const archive = fs.readFileSync(archivePath);
      if (archive.length !== manifest.archive.size || sha256(archive) !== manifest.archive.sha256) {
        throw err("UPDATE_DOWNLOAD", "补丁包完整性校验失败");
      }
      setJob({ phase: "verifying", message: "正在校验补丁内容" });
      const entries = extractTarGz(archive);
      const expected = new Map(manifest.files.map((f) => [f.path, f]));
      for (const rel of entries.keys()) if (!expected.has(rel)) throw err("UPDATE_BAD_MANIFEST", "补丁包含清单外文件：" + rel);
      for (const item of manifest.files) {
        const buf = entries.get(item.path);
        if (!buf) throw err("UPDATE_BAD_MANIFEST", "补丁缺少文件：" + item.path);
        if (buf.length !== item.size) throw err("UPDATE_BAD_MANIFEST", "补丁文件大小不符：" + item.path);
        if (sha256(buf) !== item.sha256) throw err("UPDATE_BAD_MANIFEST", "补丁文件 sha256 不符：" + item.path);
        atomicWrite(path.join(staging, "payload", item.path.split("/").join(path.sep)), buf);
      }
      validateStagedSyntax(path.join(staging, "payload"), manifest.files);

      const backupDir = path.join(updatesDir, "backup", manifest.version);
      removeQuiet(backupDir);
      const backupFiles = [];
      for (const item of manifest.files) {
        const target = resolveInside(appRoot, item.path);
        let stat = null;
        try { stat = fs.lstatSync(target); } catch { /* 新文件 */ }
        if (stat && stat.isSymbolicLink()) throw err("UPDATE_APPLY", "拒绝覆盖符号链接：" + item.path);
        const hadOriginal = Boolean(stat && stat.isFile());
        if (hadOriginal) {
          const backup = path.join(backupDir, item.path.split("/").join(path.sep));
          copyAtomic(target, backup);
        }
        backupFiles.push({ path: item.path, hadOriginal });
      }
      pending = {
        version: manifest.version,
        files: backupFiles,
        backupDir,
        boots: 0,
        startedAt: now(),
        tag: found.tag,
        sha256: manifest.archive.sha256,
      };
      savePending(pending);
      setJob({ phase: "applying", message: "正在应用补丁 " + manifest.version, progress: 0, total: manifest.files.length });
      try {
        let done = 0;
        for (const item of manifest.files) {
          const src = path.join(staging, "payload", item.path.split("/").join(path.sep));
          const target = resolveInside(appRoot, item.path);
          copyAtomic(src, target);
          done += 1;
          setJob({ progress: done, total: manifest.files.length });
        }
      } catch (error) {
        try { restorePending(pending); } catch (rollbackError) { log("apply_rollback_failed", { message: String(rollbackError.message || rollbackError) }); }
        clearPending();
        throw err("UPDATE_APPLY", "写入补丁失败，已回滚：" + String(error.message || error), error);
      }
      removeQuiet(staging);
      lastError = "";
      scheduleRestart("apply");
      return { ok: true, version: manifest.version, restartRequired };
    } catch (error) {
      lastError = String(error.message || error);
      if (!["restart_required", "restarting"].includes(job.phase)) {
        setJob({ phase: "error", finishedAt: now(), message: "更新失败", error: lastError });
      }
      log("apply_failed", { message: lastError });
      throw error;
    }
  }

  function startApply() {
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    if (pending) throw err("UPDATE_PENDING", "已有补丁等待重启确认");
    const promise = applyNow();
    promise.catch(() => {});
    return { ok: true, started: true };
  }

  async function rollback() {
    if (pending) throw err("UPDATE_PENDING", "有补丁等待重启确认，请重启或等待自动回滚");
    if (!state.applied.length) throw err("UPDATE_NO_ROLLBACK", "没有可回滚的补丁");
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    const last = state.applied[state.applied.length - 1];
    setJob({ phase: "applying", startedAt: now(), message: "正在回滚到 " + (state.applied.length > 1 ? state.applied[state.applied.length - 2].version : baseVersion) });
    try {
      for (const item of last.files || []) {
        const target = resolveInside(appRoot, item.path);
        const backup = path.join(last.backupDir, item.path.split("/").join(path.sep));
        if (fs.existsSync(backup)) copyAtomic(backup, target);
        else removeQuiet(target);
      }
      state.applied.pop();
      syncAvailability();
      saveState();
      log("rollback_ok", { version: last.version });
      scheduleRestart("rollback");
      return { ok: true, restartRequired };
    } catch (error) {
      lastError = String(error.message || error);
      setJob({ phase: "error", finishedAt: now(), error: lastError });
      throw err("UPDATE_ROLLBACK", "回滚失败：" + lastError, error);
    }
  }

  async function restoreFactory(confirm) {
    if (confirm !== "FACTORY_RESET") throw err("BAD_INPUT", "恢复出厂需要确认参数 confirm=FACTORY_RESET");
    if (pending) throw err("UPDATE_PENDING", "有补丁等待重启确认，请先重启或等待自动回滚");
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    const factory = ensureFactory();
    setJob({ phase: "applying", startedAt: now(), message: "正在恢复镜像出厂版本" });
    try {
      const files = new Map();
      for (const entry of state.applied) for (const item of entry.files || []) files.set(item.path, true);
      for (const rel of files.keys()) {
        const target = resolveInside(appRoot, rel);
        const src = path.join(factory, rel.split("/").join(path.sep));
        if (fs.existsSync(src)) copyAtomic(src, target);
        else removeQuiet(target);
      }
      state.applied = [];
      syncAvailability();
      saveState();
      clearPending();
      restartRequired = true;
      log("factory_restored", { files: files.size });
      scheduleRestart("factory");
      return { ok: true, restartRequired };
    } catch (error) {
      lastError = String(error.message || error);
      setJob({ phase: "error", finishedAt: now(), error: lastError });
      throw err("UPDATE_RESTORE", "恢复出厂失败：" + lastError, error);
    }
  }

  function markHealthy() {
    if (!pending) return;
    const done = pending;
    const entry = {
      version: done.version,
      appliedAt: now(),
      files: (done.files || []).map((x) => ({ path: x.path, hadOriginal: Boolean(x.hadOriginal) })),
      backupDir: done.backupDir,
      tag: done.tag || "",
      sha256: done.sha256 || "",
    };
    state.applied.push(entry);
    syncAvailability();
    saveState();
    clearPending();
    restartRequired = false;
    setJob({ phase: "idle", finishedAt: now(), message: "更新 " + done.version + " 已生效", error: "" });
    log("healthy", { version: done.version });
  }

  async function preflight() {
    ensureDirs();
    loadState();
    loadSettings();
    try { ensureFactory(); } catch (error) { log("factory_missing", { message: String(error.message || error) }); }
    const boot = readPending();
    if (!boot) {
      pending = null;
      preflighted = true;
      return { pending: false };
    }
    const boots = Number(boot.boots || 0);
    if (boots >= 1) {
      // 上一次补丁进程已经成功监听：观察窗口内被再次重启（看门狗、编排器、手动重启）
      // 不是启动失败。直接把这次补丁记为生效，否则每次重启都会回滚到补丁前的旧版本。
      if (boot.readyAt) {
        log("boot_already_ready", { version: boot.version, boots });
        pending = boot;
        try {
          markHealthy();
          preflighted = true;
          return { pending: false, version: boot.version };
        } catch (error) {
          log("healthy_failed", { message: String(error.message || error) });
          preflighted = true;
          return { pending: true, version: boot.version, error: String(error.message || error) };
        }
      }
      log("boot_failed_rollback", { version: boot.version, boots });
      try {
        restorePending(boot);
        clearPending();
        lastBoot = { rolledBack: true, version: boot.version, at: nowIso() };
        log("rollback_ok", { version: boot.version });
        preflighted = true;
        return { pending: false, rolledBack: true, version: boot.version };
      } catch (error) {
        lastBoot = { rolledBack: false, version: boot.version, error: String(error.message || error) };
        log("rollback_failed", { message: String(error.message || error) });
        pending = boot;
        preflighted = true;
        return { pending: true, rolledBack: false, error: String(error.message || error) };
      }
    }
    boot.boots = boots + 1;
    savePending(boot);
    pending = boot;
    preflighted = true;
    log("boot_pending", { version: boot.version, boots: boot.boots });
    return { pending: true, version: boot.version };
  }

  function ready() {
    if (!preflighted) {
      throw err("UPDATE_NOT_READY", "updater 未执行 preflight");
    }
    if (pending) {
      // 必须先落盘“已监听成功”，再开始观察计时：此后无论进程何时退出/被重启，下次启动都
      // 只会确认生效而不会回滚；只有从未到达这里的启动失败才保留 boots 计数供回滚判定。
      if (!pending.readyAt) {
        pending.readyAt = now();
        try {
          savePending(pending);
          log("boot_ready", { version: pending.version, boots: Number(pending.boots || 0) });
        } catch (error) {
          log("boot_ready_save_failed", { message: String(error.message || error) });
        }
      }
      if (healthyTimer) clearTimeout(healthyTimer);
      healthyTimer = setTimeout(() => {
        try { markHealthy(); } catch (error) { log("healthy_failed", { message: String(error.message || error) }); }
      }, healthyDelayMs);
      if (healthyTimer.unref) healthyTimer.unref();
    }
  }

  async function tick() {
    if (!configured() || !autoEnabled || isBusy() || pending || restartRequired) return;
    const lastAt = Number(state.lastCheck && state.lastCheck.at) || 0;
    const due = !lastAt || now() - lastAt >= settings.checkIntervalMinutes * 60 * 1000;
    if (!due) return;
    try { await check({ force: false }); } catch (error) { log("auto_check_failed", { message: String(error.message || error) }); return; }
    const available = latestAvailable();
    if (!available) return;
    if (settings.mode === "notify" || settings.mode === "off") return;
    const info = safe();
    if (!info.ok) { log("auto_skip_busy", info); return; }
    if (settings.mode === "idle" && !inWindow()) { log("auto_skip_window", { hour: new Date().getHours() }); return; }
    try { startApply(); } catch (error) { log("auto_apply_failed", { message: String(error.message || error) }); }
  }

  function startScheduler() {
    if (!autoEnabled || schedulerTimer) return;
    schedulerTimer = setInterval(() => { tick().catch(() => {}); }, 60 * 1000);
    if (schedulerTimer.unref) schedulerTimer.unref();
    const first = setTimeout(() => { tick().catch(() => {}); }, 60 * 1000);
    if (first.unref) first.unref();
    log("scheduler_started", { mode: settings.mode, intervalMinutes: settings.checkIntervalMinutes, enabled: configured() });
  }

  function stopScheduler() {
    if (schedulerTimer) { clearInterval(schedulerTimer); schedulerTimer = null; }
    if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
  }

  function updateSettings(patch) {
    const next = normalizeSettings(patch, settings);
    settings = next;
    saveSettings();
    log("settings_updated", { ...settings });
    return { ...settings };
  }

  function setRestartHandler(fn) {
    if (typeof fn === "function") restartHandler = fn;
  }
  function setSafeHandler(fn) {
    if (typeof fn === "function") safeHandler = fn;
  }

  return {
    preflight,
    ready,
    status,
    updateInfo,
    check,
    startApply,
    applyNow,
    rollback,
    restoreFactory,
    markHealthy,
    startScheduler,
    stopScheduler,
    updateSettings,
    setRestartHandler,
    setSafeHandler,
    effectiveVersion,
    // 新引导会持久化 readyAt 并在观察窗口结束后记为生效；旧版 updater 没有这个能力标记。
    commitsReadyAt: true,
    getSettings: () => ({ ...settings }),
    get job() { return { ...job }; },
  };
}

// ---------------------------------------------------------------- singleton

let singleton = null;

export function initUpdater(options = {}) {
  singleton = createUpdater(options);
  return singleton;
}
export function getUpdater() { return singleton; }

export function updaterFromEnv(options = {}) {
  return createUpdater({
    appRoot: options.appRoot || APP_ROOT,
    dataDir: options.dataDir || process.env.DATA_DIR || path.join(APP_ROOT, "data"),
    baseVersion: options.baseVersion || process.env.APP_VERSION || "0.0.0",
    ...options,
  });
}
