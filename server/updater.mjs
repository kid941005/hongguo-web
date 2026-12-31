import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MAX_MANIFEST_BYTES, MAX_ARCHIVE_BYTES, MAX_UNPACKED_BYTES, MAX_FILES } from "./update-limits.mjs";
export { MAX_MANIFEST_BYTES, MAX_ARCHIVE_BYTES, MAX_UNPACKED_BYTES, MAX_FILES } from "./update-limits.mjs";

// 轻量 OTA（应用级热更新）：
//   - 镜像里带一份只读出厂基线（/app/.factory），发布时把 web/、server/ 与内置源 sources/builtin/ 打成 tar.gz 补丁；
//   - 客户端只下载补丁包，校验 SHA-256 后覆盖运行目录，重启进程生效；
//   - 重启后先确认新进程能监听成功；观察窗口内再次重启不消耗回滚机会，只有监听前崩溃才回滚；
//   - 出厂恢复 = 用 .factory 覆盖回来，不依赖网络。
//
// 设计约束：
//   1) 默认不自动更新（mode=notify），只有显式选择 idle/realtime 才会自动应用；
//   2) 补丁只能改 web/、server/ 与 sources/builtin/ 下的运行文件，绝不碰 package.json / node_modules / data；
//   3) updater.mjs 与 start.mjs 自身不参与热更新——它们负责回滚，坏了就没有恢复手段；
//   4) 清单必须通过内置 Ed25519 公钥验签；公共加速镜像默认关闭，仅用于转发已签名的官方资产。
//      哈希/路径/语法检查仍执行，但只有签名才是发布者信任根。

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const MANIFEST_NAME = "update-manifest.json";
// 公共加速前缀只能转发官方资产；清单必须通过内置公钥验签，第三方无法凭自造清单/归档获信。
// 默认关闭（历史行为是默认开启），需要时显式 UPDATE_PUBLIC_MIRRORS=1。
const PUBLIC_UPDATE_MIRROR_PREFIXES = [
  "https://gh-proxy.com/",
  "https://gh-proxy.org/",
  "https://ghproxy.imciel.com/",
];
const SCHEMA = 1;
export const UPDATE_SIGNING_KEY_ID = "hongguo-ota-2026-12";
export const UPDATE_SIGNING_PUBLIC_KEY = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA3EivKM642hvG2DvQNu5Xn/Dppud6yBoVJsh4QUBnLYA=\n-----END PUBLIC KEY-----\n";
const OUTER = "hongguo-web";
const BOOTSTRAP_FILES = new Set(["server/updater.mjs", "server/start.mjs"]);
const UPDATABLE_EXT = /\.(?:mjs|cjs|js|json|html|css|svg|png|jpe?g|webp|ico|woff2?|map|webmanifest)$/i;
// SDK 播放解析器依赖 Python 源码、线协议表和来源说明；这些只进出厂快照。
// 热更新清单继续沿用旧版能校验的白名单，避免旧更新器拒绝新清单；旧镜像的运行层缺少时由 sdk-playback 回退读取镜像内副本。
const SDK_PAYLOAD_EXT = /\.(?:py|json|md)$/i;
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
  if (parts[0] === "sources") {
    // 内置源只接受单文件 JS 源；不携带文档、配置或用户数据。
    return parts.length === 3 && parts[1] === "builtin" && /\.js$/i.test(parts[2]);
  }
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

// 签名覆盖除 signature 外的全部清单字段；键按字典序规范化为 UTF-8 JSON，
// 避免不同 JSON 序列化/键顺序让同一份清单产生不同签名。
function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}
export function manifestSigningPayload(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw err("UPDATE_BAD_MANIFEST", "更新清单不是 JSON 对象");
  const copy = { ...input };
  delete copy.signature;
  return Buffer.from(canonicalJson(copy), "utf8");
}
export function signManifest(manifest, privateKeyPem, keyId = UPDATE_SIGNING_KEY_ID) {
  const copy = { ...manifest };
  delete copy.signature;
  const value = crypto.sign(null, manifestSigningPayload(copy), crypto.createPrivateKey(privateKeyPem)).toString("base64");
  return { ...copy, signature: { alg: "ed25519", keyId, value } };
}
export function verifyManifestSignature(input, publicKeyPem = UPDATE_SIGNING_PUBLIC_KEY) {
  const sig = input && input.signature;
  if (!sig || typeof sig !== "object") throw err("UPDATE_BAD_MANIFEST", "更新清单缺少发布者签名");
  if (sig.alg !== "ed25519" || sig.keyId !== UPDATE_SIGNING_KEY_ID) throw err("UPDATE_BAD_MANIFEST", "更新清单签名算法或密钥不受信任");
  if (typeof sig.value !== "string" || !/^[A-Za-z0-9+/=]{40,256}$/.test(sig.value)) throw err("UPDATE_BAD_MANIFEST", "更新清单签名格式无效");
  let ok = false;
  try {
    ok = crypto.verify(null, manifestSigningPayload(input), crypto.createPublicKey(publicKeyPem), Buffer.from(sig.value, "base64"));
  } catch { ok = false; }
  if (!ok) throw err("UPDATE_BAD_MANIFEST", "更新清单签名校验失败：不是受信任发布者签名的清单");
  return true;
}

// ---------------------------------------------------------------- helpers

// 内置源也随运行层更新。未显式配置或仍沿用镜像默认 SOURCES_DIR 时，指向 appRoot/sources/builtin；
// 显式自定义的其他目录原样保留（供用户自备外部源目录）。返回值供进程内使用，不改变 env。
export function resolveBuiltinSourcesDir({ root, appRoot = root, configured = process.env.SOURCES_DIR } = {}) {
  const imageRoot = path.resolve(root);
  const runtimeRoot = path.resolve(appRoot || root);
  const runtimeDefault = path.join(runtimeRoot, "sources", "builtin");
  const raw = String(configured || "").trim();
  if (!raw) return runtimeDefault;
  if (runtimeRoot !== imageRoot && path.resolve(raw) === path.join(imageRoot, "sources", "builtin")) {
    return runtimeDefault;
  }
  return raw;
}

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
  walk("sources/builtin");
  return out.sort();
}

// 出厂基线/恢复出厂专用清单：额外带上 SDK 的 Python 解析器。OTA 清单用 listPayloadFiles，保持旧客户端可校验。
export function listFactoryFiles(appRoot) {
  const out = listPayloadFiles(appRoot);
  function walk(full, rel) {
    let stat;
    try { stat = fs.statSync(full); } catch { return; }
    if (!stat.isDirectory()) return;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      const childRel = rel + "/" + entry.name;
      const childFull = path.join(full, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(childFull, childRel);
      } else if (entry.isFile() && SDK_PAYLOAD_EXT.test(entry.name)) {
        out.push(childRel);
      }
    }
  }
  walk(path.join(appRoot, "server", "sdk-playback"), "server/sdk-playback");
  return Array.from(new Set(out)).sort();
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
      const result = spawnSync(process.execPath, ["--check", full], { timeout: 15000, encoding: "utf8", windowsHide: true });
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

// ---------------------------------------------------------------- bounded response body
// 响应体只允许流式读取：先逐块解码并计数，再交给调用方；超过上限立即停止读取并释放底层流。
// Node 内置 fetch（undici）会按 content-encoding 自动解压（响应头仍保留原值，type="basic"）；
// 手工构造的 Response / 测试桩不会自动解压，所以只在未自动解压时按响应头做流式解码。
function abortResponse(res) {
  const body = res && res.body;
  if (!body) return;
  try { body.destroy?.(new Error("updater response aborted")); } catch { /* ignore */ }
  try {
    const result = body.cancel?.();
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch { /* ignore */ }
  try { res.destroy?.(); } catch { /* ignore */ }
}

function toChunkBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(value || []);
}

async function* rawBodyChunks(res) {
  const body = res && res.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    let ended = false;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) { ended = true; break; }
        if (step.value != null) yield toChunkBuffer(step.value);
      }
    } finally {
      if (!ended) {
        try { await reader.cancel("updater stopped reading"); } catch { /* best effort */ }
      }
      try { body.destroy?.(); } catch { /* ignore */ }
      try { res.destroy?.(); } catch { /* ignore */ }
    }
    return;
  }
  if (body && typeof body[Symbol.asyncIterator] === "function") {
    const iterator = body[Symbol.asyncIterator]();
    let ended = false;
    try {
      while (true) {
        const step = await iterator.next();
        if (step.done) { ended = true; break; }
        if (step.value != null) yield toChunkBuffer(step.value);
      }
    } finally {
      if (!ended) {
        try { await iterator.return?.(); } catch { /* best effort */ }
      }
      try { body.destroy?.(); } catch { /* ignore */ }
      try { res.destroy?.(); } catch { /* ignore */ }
    }
    return;
  }
  // 兼容没有 body 流的旧测试桩；有 body 时绝不走整读回退。
  if (res && typeof res.arrayBuffer === "function") {
    const ab = await res.arrayBuffer();
    const buf = ab instanceof ArrayBuffer ? Buffer.from(ab) : Buffer.from(ab || []);
    if (buf.length) yield buf;
    return;
  }
  throw err("UPDATE_DOWNLOAD", "下载响应无法读取");
}

function looksGzip(buf) {
  return Boolean(buf && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b);
}
function looksZlib(buf) {
  return Boolean(buf && buf.length >= 2 && (buf[0] & 0x0f) === 8 && (((buf[0] << 8) + buf[1]) % 31 === 0));
}
function createContentDecoder(encoding, firstChunk) {
  const parts = String(encoding || "").toLowerCase().split(",").map((x) => x.trim()).filter((x) => x && x !== "identity");
  const enc = parts.length ? parts[parts.length - 1].replace(/^x-/, "") : "";
  if (enc === "gzip" && looksGzip(firstChunk)) return zlib.createGunzip();
  if (enc === "deflate") return looksZlib(firstChunk) ? zlib.createInflate() : zlib.createInflateRaw();
  if (enc === "br") return zlib.createBrotliDecompress();
  return null;
}

async function* decodedBodyChunks(res) {
  const raw = rawBodyChunks(res);
  let encoding = "";
  try { encoding = String(res && res.headers && res.headers.get ? res.headers.get("content-encoding") || "" : "").toLowerCase().trim(); } catch { encoding = ""; }
  // 真实 fetch 已经完成解压，不能再按响应头解一次（否则 tar.gz 归档会被误当成 HTTP 压缩层）。
  if (!encoding || (res && res.type === "basic")) { yield* raw; return; }
  const iterator = raw[Symbol.asyncIterator]();
  // 探测 gzip/zlib 魔数必须跨分块凑够 2 字节，否则 1 字节分块可绕过解压后计限。
  const previewChunks = [];
  let previewLength = 0;
  let peekDone = false;
  try {
    while (previewLength < 2) {
      const step = await iterator.next();
      if (step.done) { peekDone = true; break; }
      const chunk = toChunkBuffer(step.value);
      if (!chunk.length) continue;
      previewChunks.push(chunk);
      previewLength += chunk.length;
    }
  } catch (error) {
    try { await iterator.return?.(); } catch { /* best effort */ }
    throw error;
  }
  if (!previewChunks.length) return;
  const preview = previewChunks.length === 1 ? previewChunks[0] : Buffer.concat(previewChunks);
  const decoder = createContentDecoder(encoding, preview);
  if (!decoder) {
    try {
      for (const chunk of previewChunks) yield chunk;
      while (true) { const step = await iterator.next(); if (step.done) break; yield step.value; }
    } finally {
      try { await iterator.return?.(); } catch { /* best effort */ }
    }
    return;
  }
  async function* withFirst() {
    let ended = peekDone;
    try {
      for (const chunk of previewChunks) yield chunk;
      while (!ended) {
        const step = await iterator.next();
        if (step.done) { ended = true; break; }
        yield step.value;
      }
    } finally {
      if (!ended) { try { await iterator.return?.(); } catch { /* best effort */ } }
    }
  }
  const source = Readable.from(withFirst());
  const onSourceError = (error) => { try { decoder.destroy(error); } catch { /* ignore */ } };
  source.on("error", onSourceError);
  source.pipe(decoder);
  try {
    for await (const chunk of decoder) yield toChunkBuffer(chunk);
  } catch (error) {
    if (error && error.code === "UPDATE_DOWNLOAD") throw error;
    throw err("UPDATE_DOWNLOAD", "下载内容解压失败：" + String(error && error.message || error), error);
  } finally {
    source.off("error", onSourceError);
    try { decoder.destroy(); } catch { /* ignore */ }
    try { source.destroy(); } catch { /* ignore */ }
  }
}

async function consumeBoundedBody(res, maxBytes, limitMessage, onChunk) {
  let total = 0;
  for await (const chunk of decodedBodyChunks(res)) {
    if (!chunk || !chunk.length) continue;
    total += chunk.length;
    if (total > maxBytes) throw err("UPDATE_DOWNLOAD", limitMessage);
    if (onChunk) await onChunk(chunk);
  }
  return total;
}

// ---------------------------------------------------------------- updater

export function createUpdater(options = {}) {
  const appRoot = path.resolve(options.appRoot || APP_ROOT);
  const dataDir = path.resolve(options.dataDir || path.join(appRoot, "data"));
  const updatesDir = path.join(dataDir, "updates");
  const stateFile = path.join(updatesDir, "state.json");
  const settingsFile = path.join(updatesDir, "settings.json");
  const pendingFile = path.join(updatesDir, "pending.json");
  // 监听确认的辅助持久化标记：pending.json 落盘失败但监听确实成功时，保证重启后不会误回滚。
  const readyMarkerFile = path.join(updatesDir, "boot-ready.json");
  // 回滚/恢复出厂的文件事务日志：先写日志再动文件，进程中途崩溃由下次 preflight 续做。
  const rollbackJournalFile = path.join(updatesDir, "rollback.json");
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
  const publicMirrorsEnabled = String(env.UPDATE_PUBLIC_MIRRORS || "0").trim() === "1";
  const allowUnsigned = String(env.UPDATE_ALLOW_UNSIGNED || "0").trim() === "1";
  const manifestPublicKey = options.publicKey || UPDATE_SIGNING_PUBLIC_KEY;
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
  let observationSeq = 0;
  let schedulerTimer = null;
  let restartTimer = null;
  let restartSeq = 0;
  let lastBoot = null;

  function log(event, extra) {
    try { logger(JSON.stringify({ event: "ota_" + event, ...(extra || {}) })); } catch { /* ignore */ }
  }
  function configured() { return Boolean(manifestUrl || repo); }
  function ensureDirs() { fs.mkdirSync(updatesDir, { recursive: true }); }
  function pendingPatchId(value) {
    const explicit = String(value && value.patchId || "").trim();
    if (explicit) return explicit;
    return String(value && value.version || "") + ":" + String(value && value.sha256 || "");
  }
  function loadState() {
    const raw = readJson(stateFile, null);
    if (raw && Number(raw.schema) === SCHEMA && Array.isArray(raw.applied)) {
      const seenVersions = new Set();
      const seenPatches = new Set();
      const applied = [];
      for (const entry of raw.applied) {
        if (!entry || typeof entry !== "object") continue;
        const version = String(entry.version || "");
        const patchId = String(entry.patchId || "").trim();
        if ((version && seenVersions.has(version)) || (patchId && seenPatches.has(patchId))) continue;
        if (version) seenVersions.add(version);
        if (patchId) seenPatches.add(patchId);
        applied.push(entry);
      }
      state = { ...raw, schema: SCHEMA, applied };
    } else state = { schema: SCHEMA, applied: [], lastCheck: null };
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
  function readReadyMarker() {
    const raw = readJson(readyMarkerFile, null);
    return raw && typeof raw === "object" && raw.version ? raw : null;
  }
  function readyMarkerMatches(marker, boot) {
    if (!marker || !boot) return false;
    if (String(marker.version || "") !== String(boot.version || "")) return false;
    if (pendingPatchId(marker) !== pendingPatchId(boot)) return false;
    if (marker.startedAt != null && boot.startedAt != null && String(marker.startedAt) !== String(boot.startedAt)) return false;
    if (marker.backupDir && boot.backupDir && String(marker.backupDir) !== String(boot.backupDir)) return false;
    return true;
  }
  function saveReadyMarker(value) {
    writeJsonAtomic(readyMarkerFile, {
      version: String(value.version || ""),
      patchId: pendingPatchId(value),
      sha256: String(value.sha256 || ""),
      startedAt: value.startedAt != null ? value.startedAt : 0,
      boots: Number(value.boots || 0),
      backupDir: String(value.backupDir || ""),
      readyAt: Number(value.readyAt || now()),
    });
  }
  function clearPending() {
    removeQuiet(pendingFile);
    removeQuiet(readyMarkerFile);
    pending = null;
  }
  function effectiveVersion() {
    if (pending && pending.version) return String(pending.version);
    if (state.applied.length) return String(state.applied[state.applied.length - 1].version);
    return baseVersion;
  }
  function safe() {
    if (!safeHandler) return { ok: true, streams: 0, transcodes: 0, downloads: 0, downloadsActive: 0, hls: 0, reason: "" };
    try {
      const result = safeHandler() || {};
      const streams = Number(result.streams || 0) || 0;
      const transcodes = Number(result.transcodes || 0) || 0;
      const hls = Number(result.hls || 0) || 0;
      const downloadsRaw = result.downloads !== undefined ? result.downloads : result.downloadsActive;
      const activeRaw = result.downloadsActive !== undefined ? result.downloadsActive : result.downloads;
      const downloads = Number(downloadsRaw || 0) || 0;
      const downloadsActive = Number(activeRaw || 0) || 0;
      return {
        ok: result.ok !== false && streams === 0 && transcodes === 0 && hls === 0 && downloads === 0 && downloadsActive === 0,
        streams,
        transcodes,
        downloads,
        downloadsActive,
        hls,
        reason: String(result.reason || ""),
      };
    } catch (error) {
      return { ok: false, streams: 0, transcodes: 0, downloads: 0, downloadsActive: 0, hls: 0, reason: "无法确认播放/转码状态：" + String(error.message || error) };
    }
  }
  // P1-01：单写者。所有会 await 的变更操作进入前必须同步领取 token；令牌在操作结束前一直持有。
  // 仅看 job.phase 不足以互斥（checking 原先不在列表、check/apply 在首个 await 前还有窗口）。
  let activeKind = "";
  let opSeq = 0;
  let tickInFlight = false;
  function isBusy() { return Boolean(activeKind) || ["checking", "preparing", "downloading", "verifying", "applying", "restarting"].includes(job.phase); }
  function beginOp(kind) {
    if (activeKind || isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    activeKind = kind;
    return ++opSeq;
  }
  function endOp(token) { if (token === opSeq) activeKind = ""; }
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
    if (Number.isFinite(length) && length > maxBytes) {
      abortResponse(res);
      throw err("UPDATE_DOWNLOAD", "下载内容超过大小上限");
    }
    const chunks = [];
    await consumeBoundedBody(res, maxBytes, "下载内容超过大小上限", (chunk) => { chunks.push(chunk); });
    return Buffer.concat(chunks);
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
  function trustedManifest(json) {
    const manifest = validateManifest(json);
    if (json && json.signature !== undefined) verifyManifestSignature(json, manifestPublicKey);
    else if (!allowUnsigned) throw err("UPDATE_BAD_MANIFEST", "更新清单缺少发布者签名，已拒绝不可信来源（自建源可显式设置 UPDATE_ALLOW_UNSIGNED=1）");
    return manifest;
  }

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
    const manifest = trustedManifest(json);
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
        const manifest = trustedManifest(json);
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
    const manifest = trustedManifest(manifestJson);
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
      const manifest = trustedManifest(json);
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
  // 调用方必须已持有更新操作令牌；供 check 与 applyNow 的“先检查再应用”共用，禁止外部直接调用。
  async function checkInternal(opts = {}) {
    const force = Boolean(opts.force);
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

  async function check(opts = {}) {
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    if (!configured()) throw err("UPDATE_NOT_CONFIGURED", "未配置更新源：请设置 UPDATE_REPO 或 UPDATE_MANIFEST_URL");
    const force = Boolean(opts.force);
    const lastAt = Number(state.lastCheck && state.lastCheck.at) || 0;
    if (!force && lastAt && now() - lastAt < 60 * 1000 && state.lastCheck.latest) {
      return { ok: true, current: effectiveVersion(), latest: publicLatest(), available: Boolean(publicLatest().available), cached: true };
    }
    const token = beginOp("check");
    try { return await checkInternal(opts); }
    finally { endOp(token); }
  }

  function ensureFactory() {
    const marker = path.join(factoryDir, "web", "index.html");
    if (fs.existsSync(marker)) return factoryDir;
    if (state.applied.length) {
      throw err("UPDATE_NO_FACTORY", "缺少出厂基线（" + factoryDir + "），无法恢复出厂；请重新拉取镜像");
    }
    const files = listFactoryFiles(appRoot);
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

  function backupPathFor(backupDir, rel) {
    const raw = String(backupDir || "").trim();
    if (!raw) throw err("UPDATE_ROLLBACK", "缺少回滚备份目录");
    const base = path.resolve(raw);
    const relBase = path.relative(path.resolve(updatesDir), base);
    if (!relBase || relBase === ".." || relBase.startsWith(".." + path.sep) || path.isAbsolute(relBase)) {
      throw err("UPDATE_ROLLBACK", "回滚备份目录非法：" + raw);
    }
    return resolveInside(base, rel);
  }
  // 先完整预检，再开始任何写文件：备份缺失/不是普通文件必须在第一次写入前就失败，不能改完一半才报错。
  function planPendingRestore(value) {
    const files = value && Array.isArray(value.files) ? value.files : [];
    const plan = [];
    const seen = new Set();
    for (const item of files) {
      const rel = String(item && item.path || "");
      if (seen.has(rel)) throw err("UPDATE_ROLLBACK", "回滚清单包含重复路径：" + rel);
      seen.add(rel);
      const target = resolveInside(appRoot, rel);
      if (item.hadOriginal) {
        const backup = backupPathFor(value.backupDir, rel);
        let stat = null;
        try { stat = fs.lstatSync(backup); } catch { /* 下面统一报缺失 */ }
        if (!stat) throw err("UPDATE_ROLLBACK", "回滚备份缺失：" + rel);
        if (!stat.isFile()) throw err("UPDATE_ROLLBACK", "回滚备份不是普通文件：" + rel);
        plan.push({ target, backup });
      } else {
        plan.push({ target, backup: null });
      }
    }
    return plan;
  }
  function restorePlan(plan) {
    for (const step of plan) {
      if (step.backup) copyAtomic(step.backup, step.target);
      else removeQuiet(step.target);
    }
  }
  function restorePending(value) {
    restorePlan(planPendingRestore(value));
  }
  function planFactoryRestore(rels) {
    const plan = [];
    for (const rel of rels || []) {
      const target = resolveInside(appRoot, String(rel));
      const src = resolveInside(factoryDir, String(rel));
      let stat = null;
      try { stat = fs.lstatSync(src); } catch { /* 出厂基线没有该文件：OTA 新增的文件要删掉 */ }
      if (stat && !stat.isFile()) throw err("UPDATE_RESTORE", "出厂文件不是普通文件：" + rel);
      plan.push({ target, backup: stat ? src : null });
    }
    return plan;
  }
  function writeRollbackJournal(value) {
    writeJsonAtomic(rollbackJournalFile, { schema: 1, startedAt: nowIso(), ...value });
  }
  // 回滚/恢复出厂最后一次 saveState 前崩溃：文件已经改了但 applied 还没更新。续做文件还原并补提交 applied。
  function recoverRollbackJournal() {
    const journal = readJson(rollbackJournalFile, null);
    if (!journal || typeof journal !== "object") return false;
    if (Number(journal.schema) !== 1) throw err("UPDATE_ROLLBACK", "回滚日志版本无效");
    if (journal.kind === "factory") {
      if (!fs.existsSync(path.join(factoryDir, "web", "index.html"))) {
        throw err("UPDATE_ROLLBACK", "缺少出厂基线，无法续做恢复出厂");
      }
      const rels = Array.isArray(journal.files) ? journal.files.map(String) : [];
      restorePlan(planFactoryRestore(rels));
      state.applied = Array.isArray(journal.appliedAfter) ? journal.appliedAfter : [];
      syncAvailability();
      saveState();
      removeQuiet(rollbackJournalFile);
      removeQuiet(readyMarkerFile);
      lastBoot = { rolledBack: true, version: String(journal.version || baseVersion), at: nowIso(), reason: "rollback_journal" };
      log("rollback_journal_recovered", { kind: "factory", phase: String(journal.phase || "") });
      return true;
    }
    if (journal.kind === "rollback") {
      const entry = journal.entry;
      if (!entry || typeof entry !== "object") throw err("UPDATE_ROLLBACK", "回滚日志缺少生效记录");
      restorePlan(planPendingRestore(entry));
      state.applied = Array.isArray(journal.appliedAfter) ? journal.appliedAfter : state.applied.slice(0, -1);
      syncAvailability();
      saveState();
      removeQuiet(rollbackJournalFile);
      removeQuiet(readyMarkerFile);
      lastBoot = { rolledBack: true, version: String(journal.version || entry.version || ""), at: nowIso(), reason: "rollback_journal" };
      log("rollback_journal_recovered", { kind: "rollback", phase: String(journal.phase || "") });
      return true;
    }
    throw err("UPDATE_ROLLBACK", "回滚日志类型无效");
  }

  function cancelObservation() {
    observationSeq += 1;
    if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
  }
  function probeVerdict(result) {
    if (result === true) return { ok: true, reason: "" };
    if (result && typeof result === "object") return { ok: result.ok === true, reason: String(result.reason || "") };
    return { ok: false, reason: "健康探测未返回成功" };
  }
  function rollbackUnhealthyPending(reason, detail) {
    const failed = pending;
    if (!failed) return;
    const message = String(detail || reason || "健康检查失败").slice(0, 300);
    log("health_check_failed", { version: failed.version, reason: message });
    try {
      restorePending(failed);
      clearPending();
      syncAvailability();
      lastBoot = { rolledBack: true, version: failed.version, at: nowIso(), reason: "health_check_failed" };
      lastError = "健康检查失败，已回滚 " + failed.version;
      log("rollback_ok", { version: failed.version, reason: "health_check_failed" });
      try { scheduleRestart("health_check_failed"); } catch (error) {
        restartRequired = true;
        log("restart_failed", { reason: "health_check_failed", message: String(error.message || error) });
      }
    } catch (error) {
      lastError = String(error.message || error);
      lastBoot = { rolledBack: false, version: failed.version, at: nowIso(), reason: "health_check_failed", error: lastError };
      log("rollback_failed", { message: lastError });
      setJob({ phase: "error", finishedAt: now(), error: "健康检查失败且回滚失败：" + lastError });
    }
  }
  // 监听成功只代表进程开始服务，不等于补丁健康：整个观察窗口内周期探测本地 /health，
  // 任意一次失败立即回滚；窗口完整通过（最后一次探测也成功）才提交 applied。
  // 同步返回的 healthCheck 走同步续调，兼容只伪造 setTimeout 的旧测试；异步探测等结果再排下一次。
  function startObservation(healthCheck) {
    cancelObservation();
    const seq = observationSeq;
    let remaining = healthyDelayMs;
    const stepMs = Math.max(250, Math.min(2000, Math.floor(healthyDelayMs / 4) || 250));
    const finish = () => {
      if (seq !== observationSeq) return;
      healthyTimer = null;
      observationSeq += 1;
      try { markHealthy(); } catch (error) { log("healthy_failed", { message: String(error.message || error) }); }
    };
    const fail = (verdict) => {
      if (seq !== observationSeq) return;
      observationSeq += 1;
      healthyTimer = null;
      rollbackUnhealthyPending("health_check_failed", verdict && verdict.reason ? verdict.reason : "health check failed");
    };
    const schedule = () => {
      if (seq !== observationSeq) return;
      const delay = Math.max(1, Math.min(stepMs, remaining));
      healthyTimer = setTimeout(() => {
        if (seq !== observationSeq) return;
        healthyTimer = null;
        let result;
        try { result = typeof healthCheck === "function" ? healthCheck() : true; }
        catch (error) { fail({ reason: String(error.message || error) }); return; }
        if (result && typeof result.then === "function") {
          result.then((value) => {
            if (seq !== observationSeq) return;
            const verdict = probeVerdict(value);
            if (!verdict.ok) { fail(verdict); return; }
            remaining -= stepMs;
            if (remaining <= 0) finish(); else schedule();
          }, (error) => {
            if (seq !== observationSeq) return;
            fail({ reason: String(error && error.message || error) });
          });
          return;
        }
        const verdict = probeVerdict(result);
        if (!verdict.ok) { fail(verdict); return; }
        remaining -= stepMs;
        if (remaining <= 0) finish(); else schedule();
      }, delay);
      if (healthyTimer && healthyTimer.unref) healthyTimer.unref();
    };
    schedule();
  }

  function scheduleRestart(reason) {
    if (!restartEnabled || !restartHandler) {
      restartRequired = true;
      setJob({ phase: "restart_required", message: "补丁已写入，重启进程/容器后生效" });
      log("restart_required", { reason });
      return;
    }
    const seq = ++restartSeq;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    const fail = (error) => {
      if (seq !== restartSeq) return;
      const message = String(error && error.message || error);
      restartRequired = true;
      setJob({ phase: "restart_required", message: "重启服务失败：" + message, error: message });
      log("restart_failed", { reason, message: message.slice(0, 200) });
    };
    const attempt = () => {
      if (seq !== restartSeq) return;
      const info = safe();
      if (!info.ok) {
        restartRequired = true;
        setJob({ phase: "restart_required", message: "补丁已写入，等待播放/下载空闲后重启", error: "" });
        log("restart_waiting", { reason, safe: info });
        arm();
        return;
      }
      restartRequired = false;
      setJob({ phase: "restarting", message: "补丁已写入，正在重启服务", error: "" });
      log("restarting", { reason });
      try {
        const result = restartHandler(reason);
        if (result && typeof result.then === "function") result.then(undefined, (error) => fail(error));
      } catch (error) { fail(error); }
    };
    const arm = () => {
      if (seq !== restartSeq) return;
      restartTimer = setTimeout(() => {
        if (seq !== restartSeq) return;
        restartTimer = null;
        attempt();
      }, 600);
      if (restartTimer.unref) restartTimer.unref();
    };
    const initial = safe();
    if (!initial.ok) {
      restartRequired = true;
      setJob({ phase: "restart_required", message: "补丁已写入，等待播放/下载空闲后重启", error: "" });
      log("restart_waiting", { reason, safe: initial });
      arm();
      return;
    }
    setJob({ phase: "restarting", message: "补丁已写入，正在重启服务", error: "" });
    log("restarting", { reason });
    arm();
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
    if (Number.isFinite(length) && length > MAX_ARCHIVE_BYTES) {
      abortResponse(res);
      throw err("UPDATE_DOWNLOAD", "补丁包超过大小上限");
    }
    setJob({ total: Number.isFinite(length) && length > 0 ? length : expected.size, progress: 0 });
    const hash = crypto.createHash("sha256");
    const fh = await fs.promises.open(dest, "w");
    let received = 0;
    try {
      await consumeBoundedBody(res, MAX_ARCHIVE_BYTES, "补丁包超过大小上限", async (chunk) => {
        const before = received;
        received += chunk.length;
        hash.update(chunk);
        await fh.write(chunk);
        if (received % (256 * 1024) < received - before) setJob({ progress: received });
      });
    } finally {
      await fh.close();
    }
    if (received !== expected.size) throw err("UPDATE_DOWNLOAD", "补丁包大小不符：期望 " + expected.size + "，实际 " + received);
    const digest = hash.digest("hex");
    if (digest !== expected.sha256) throw err("UPDATE_DOWNLOAD", "补丁包 sha256 校验失败");
    setJob({ progress: received, total: received });
  }

  function acquireApply() {
    if (!configured()) throw err("UPDATE_NOT_CONFIGURED", "未配置更新源");
    if (pending) throw err("UPDATE_PENDING", "已有补丁等待重启确认，暂不能再次更新");
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    return beginOp("apply");
  }
  // 令牌在进入时同步领取，并跨越 check 与下载/写入全程；其他 check/apply/rollback/tick 都不能插入。
  async function runApply(token, supplied = null) {
    try {
      let found;
      let manifest;
      let archive;
      let staging;
      if (supplied) {
        // 手动上传的补丁已在 startUploadedApply 同步完成验签、哈希和版本检查，不再访问更新源。
        setJob({ phase: "preparing", startedAt: now(), finishedAt: 0, progress: 0, total: 0, message: "准备更新", error: "" });
        manifest = supplied.manifest;
        archive = supplied.archive;
        found = supplied.found || { manifest, tag: "manual", htmlUrl: manifest.htmlUrl || "" };
        staging = path.join(updatesDir, "staging", manifest.version);
        removeQuiet(staging);
        fs.mkdirSync(path.join(staging, "payload"), { recursive: true });
      } else {
        // 先检查再进入 preparing：check() 自身也用 isBusy() 防重入，若先设 preparing 会被自己拦下。
        if (!release || !latestAvailable()) await checkInternal({ force: true });
        setJob({ phase: "preparing", startedAt: now(), finishedAt: 0, progress: 0, total: 0, message: "准备更新", error: "" });
        found = release;
        if (!found || !latestAvailable()) {
          throw err("UPDATE_NO_UPDATE", "当前已是最新版本");
        }
        manifest = found.manifest;
        staging = path.join(updatesDir, "staging", manifest.version);
        removeQuiet(staging);
        fs.mkdirSync(path.join(staging, "payload"), { recursive: true });
        const archivePath = path.join(staging, "patch.tar.gz");
        setJob({ phase: "downloading", message: "正在下载补丁 " + manifest.version, progress: 0, total: manifest.archive.size });
        await downloadArchive(found, archivePath);
        archive = fs.readFileSync(archivePath);
        if (archive.length !== manifest.archive.size || sha256(archive) !== manifest.archive.sha256) {
          throw err("UPDATE_DOWNLOAD", "补丁包完整性校验失败");
        }
      }
      // 无论来源，后续都走同一套归档解包、白名单/哈希、语法、备份、回滚链路。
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
      const newPending = {
        version: manifest.version,
        patchId: pendingPatchId({ version: manifest.version, sha256: manifest.archive.sha256 }),
        files: backupFiles,
        backupDir,
        boots: 0,
        startedAt: now(),
        tag: found.tag,
        sha256: manifest.archive.sha256,
        state: "applying",
      };
      try { savePending(newPending); }
      catch (error) { pending = null; throw err("UPDATE_APPLY", "保存更新状态失败：" + String(error.message || error), error); }
      pending = newPending;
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
        // 文件全部落盘后才把 pending 提交为 restart_pending；此前崩溃由 preflight 恢复旧文件。
        const restartPending = { ...pending, state: "restart_pending" };
        savePending(restartPending);
        pending = restartPending;
      } catch (error) {
        let restoreError = null;
        try { restorePending(pending); } catch (rollbackError) {
          restoreError = rollbackError;
          log("apply_rollback_failed", { message: String(rollbackError.message || rollbackError) });
        }
        if (!restoreError) clearPending();
        const suffix = restoreError ? "，回滚未完成：" + String(restoreError.message || restoreError) : "，已回滚";
        throw err("UPDATE_APPLY", "写入补丁失败" + suffix + "：" + String(error.message || error), error);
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
    } finally { endOp(token); }
  }

  async function applyNow() {
    const token = acquireApply();
    return runApply(token);
  }

  function startApply() {
    const token = acquireApply();
    const promise = runApply(token);
    promise.catch(() => {});
    return { ok: true, started: true };
  }
  // 手动上传更新包：不依赖配置好的更新源，因此可以离线使用；但发布者签名、原始字节哈希、
  // 路径白名单、语法检查与回滚仍全部复用在线更新的同一条链路。验证在领取任务前同步完成。
  function startUploadedApply(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw err("UPDATE_BAD_MANIFEST", "更新清单格式错误");
    let raw;
    try { raw = JSON.parse(JSON.stringify(input.manifest)); }
    catch { throw err("UPDATE_BAD_MANIFEST", "更新清单格式错误"); }
    const manifest = trustedManifest(raw);
    const archive = input.archive;
    if (!Buffer.isBuffer(archive) || archive.length === 0) throw err("UPDATE_BAD_PATCH", "补丁包为空或格式错误");
    if (archive.length !== manifest.archive.size || sha256(archive) !== manifest.archive.sha256) {
      throw err("UPDATE_BAD_PATCH", "补丁包大小或 sha256 校验失败");
    }
    if (!isNewer(manifest.version, effectiveVersion())) {
      throw err("UPDATE_NO_UPDATE", "上传的更新包版本必须高于当前版本（当前 " + effectiveVersion() + "）");
    }
    if (pending) throw err("UPDATE_PENDING", "已有补丁等待重启确认，暂不能再次更新");
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    const token = beginOp("apply");
    const found = { manifest, tag: "manual", htmlUrl: manifest.htmlUrl || "" };
    const promise = runApply(token, { manifest, archive, found });
    promise.catch(() => {});
    return { ok: true, started: true, version: manifest.version };
  }

  async function rollback() {
    if (pending) throw err("UPDATE_PENDING", "有补丁等待重启确认，请重启或等待自动回滚");
    if (!state.applied.length) throw err("UPDATE_NO_ROLLBACK", "没有可回滚的补丁");
    if (isBusy()) throw err("UPDATE_BUSY", "更新任务正在进行中");
    const last = state.applied[state.applied.length - 1];
    setJob({ phase: "applying", startedAt: now(), message: "正在回滚到 " + (state.applied.length > 1 ? state.applied[state.applied.length - 2].version : baseVersion) });
    try {
      // 先预检全部备份（缺失/不是普通文件/目录越界）再写日志、动文件：
      // 旧实现遇到缺失备份会直接删除被热更改过的目标文件，把用户代码一起删掉。
      const plan = planPendingRestore(last);
      const beforeApplied = state.applied.slice();
      const appliedAfter = state.applied.slice(0, -1);
      const journal = { kind: "rollback", version: last.version, entry: last, appliedAfter };
      writeRollbackJournal({ ...journal, phase: "prepared" });
      restorePlan(plan);
      writeRollbackJournal({ ...journal, phase: "files_restored" });
      state.applied = appliedAfter;
      syncAvailability();
      try { saveState(); } catch (error) {
        state.applied = beforeApplied;
        syncAvailability();
        throw error;
      }
      removeQuiet(rollbackJournalFile);
      removeQuiet(readyMarkerFile);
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
      const files = new Set();
      for (const entry of state.applied) for (const item of entry.files || []) files.add(item.path);
      const rels = Array.from(files);
      const plan = planFactoryRestore(rels);
      const beforeApplied = state.applied.slice();
      const journal = { kind: "factory", version: baseVersion, files: rels, appliedAfter: [] };
      writeRollbackJournal({ ...journal, phase: "prepared" });
      restorePlan(plan);
      writeRollbackJournal({ ...journal, phase: "files_restored" });
      state.applied = [];
      syncAvailability();
      try { saveState(); } catch (error) {
        state.applied = beforeApplied;
        syncAvailability();
        throw error;
      }
      removeQuiet(rollbackJournalFile);
      clearPending();
      restartRequired = true;
      log("factory_restored", { files: rels.length });
      scheduleRestart("factory");
      return { ok: true, restartRequired };
    } catch (error) {
      lastError = String(error.message || error);
      setJob({ phase: "error", finishedAt: now(), error: lastError });
      throw err("UPDATE_RESTORE", "恢复出厂失败：" + lastError, error);
    }
  }

  function markHealthy() {
    cancelObservation();
    if (!pending) return;
    const done = pending;
    const patchId = pendingPatchId(done);
    const entry = {
      version: done.version,
      patchId,
      appliedAt: now(),
      files: (done.files || []).map((x) => ({ path: x.path, hadOriginal: Boolean(x.hadOriginal) })),
      backupDir: done.backupDir,
      tag: done.tag || "",
      sha256: done.sha256 || "",
    };
    // 先用一次原子 state.json 提交 applied（WAL 提交点），再由幂等键清理 pending；
    // 如果清理前崩溃，下次 preflight 能看到 applied 中已有同一版本/patchId，不会重复追加。
    const already = state.applied.some((item) => item && (
      String(item.version || "") === String(done.version || "") ||
      Boolean(item.patchId && String(item.patchId) === patchId)
    ));
    if (!already) {
      const beforeApplied = state.applied.slice();
      state.applied = state.applied.concat([entry]);
      syncAvailability();
      try { saveState(); } catch (error) {
        state.applied = beforeApplied;
        syncAvailability();
        throw err("UPDATE_STATE", "保存生效状态失败：" + String(error.message || error), error);
      }
    }
    clearPending();
    syncAvailability();
    restartRequired = false;
    setJob({ phase: "idle", finishedAt: now(), message: "更新 " + done.version + " 已生效", error: "" });
    log("healthy", { version: done.version, patchId });
  }

  async function preflight() {
    ensureDirs();
    loadState();
    loadSettings();
    try { ensureFactory(); } catch (error) { log("factory_missing", { message: String(error.message || error) }); }
    // 先把上次中断的回滚/恢复出厂文件事务续完，再决定本次启动如何处置 pending。
    try {
      if (recoverRollbackJournal()) {
        clearPending();
        preflighted = true;
        return { pending: false, rolledBack: true, version: lastBoot.version, reason: "rollback_journal" };
      }
    } catch (error) {
      const message = String(error.message || error);
      lastError = message;
      log("rollback_journal_failed", { message });
      const failedBoot = readPending();
      lastBoot = { rolledBack: false, version: failedBoot ? failedBoot.version : baseVersion, at: nowIso(), error: message };
      pending = failedBoot || null;
      preflighted = true;
      return { pending: Boolean(failedBoot), rolledBack: false, version: failedBoot ? failedBoot.version : baseVersion, error: message };
    }
    const boot = readPending();
    if (!boot) {
      pending = null;
      removeQuiet(readyMarkerFile);
      preflighted = true;
      return { pending: false };
    }
    if (boot.state === "applying") {
      // 写入目标文件阶段崩溃：pending 已先持久化为 applying，备份在写文件前已经完成；
      // 恢复旧文件后可安全移除 pending，不会把半应用版本当成新版本启动。
      log("apply_incomplete_rollback", { version: boot.version });
      try {
        restorePending(boot);
        clearPending();
        lastBoot = { rolledBack: true, version: boot.version, at: nowIso(), reason: "apply_incomplete" };
        log("rollback_ok", { version: boot.version, reason: "apply_incomplete" });
        preflighted = true;
        return { pending: false, rolledBack: true, version: boot.version };
      } catch (error) {
        lastBoot = { rolledBack: false, version: boot.version, error: String(error.message || error) };
        log("rollback_failed", { message: String(error.message || error) });
        pending = boot;
        preflighted = true;
        return { pending: true, rolledBack: false, version: boot.version, error: String(error.message || error) };
      }
    }
    // state.json 已提交 applied、但清理 pending/boot-ready 前崩溃：同版本/同 patchId 已生效，幂等清理即可，绝不能重复回滚。
    const patchId = pendingPatchId(boot);
    const committed = state.applied.some((item) => item && (
      Boolean(item.patchId && String(item.patchId) === patchId) ||
      String(item.version || "") === String(boot.version || "")
    ));
    if (committed) {
      log("boot_already_committed", { version: boot.version, patchId });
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
    const boots = Number(boot.boots || 0);
    if (boots >= 1) {
      // readyAt 只说明上一次进程曾经监听成功，不代表补丁健康。观察窗口尚未完整通过就再次重启
      // （看门狗/编排器/手动重启）或 ready 落盘后崩溃：补丁从未被确认，必须回滚，不能凭 readyAt 直接提交。
      const reason = boot.readyAt ? "observation_incomplete" : "boot_failed";
      log(boot.readyAt ? "boot_observation_incomplete" : "boot_failed_rollback", { version: boot.version, boots });
      try {
        restorePending(boot);
        clearPending();
        lastBoot = { rolledBack: true, version: boot.version, at: nowIso(), reason };
        log("rollback_ok", { version: boot.version, reason });
        preflighted = true;
        return { pending: false, rolledBack: true, version: boot.version, reason };
      } catch (error) {
        lastBoot = { rolledBack: false, version: boot.version, at: nowIso(), reason, error: String(error.message || error) };
        log("rollback_failed", { message: String(error.message || error) });
        pending = boot;
        preflighted = true;
        return { pending: true, rolledBack: false, version: boot.version, error: String(error.message || error) };
      }
    }
    boot.boots = boots + 1;
    savePending(boot);
    pending = boot;
    preflighted = true;
    log("boot_pending", { version: boot.version, boots: boot.boots });
    return { pending: true, version: boot.version };
  }

  function ready(options = {}) {
    if (!preflighted) {
      throw err("UPDATE_NOT_READY", "updater 未执行 preflight");
    }
    if (!pending) return;
    const healthCheck = options && typeof options.healthCheck === "function" ? options.healthCheck : () => true;
    // readyAt 只记录“进程曾监听成功”，用于重启时判断是观察窗口未完成还是从未监听；
    // 它不再作为生效依据，真正的提交只发生在整个观察窗口的探测全部成功之后。
    if (!pending.readyAt) {
      const confirmed = { ...pending, patchId: pendingPatchId(pending), readyAt: now() };
      try {
        savePending(confirmed);
        pending = confirmed;
        removeQuiet(readyMarkerFile);
        log("boot_ready", { version: confirmed.version, boots: Number(confirmed.boots || 0) });
      } catch (error) {
        let markerSaved = false;
        try { saveReadyMarker(confirmed); markerSaved = true; }
        catch (markerError) { log("boot_ready_marker_failed", { message: String(markerError.message || markerError) }); }
        cancelObservation();
        log("boot_ready_save_failed", { message: String(error.message || error), markerSaved });
        throw err("UPDATE_READY", "监听成功确认落盘失败：" + String(error.message || error), error);
      }
    }
    startObservation(healthCheck);
  }

  async function tick() {
    if (tickInFlight) return;
    tickInFlight = true;
    try {
      if (!configured() || !autoEnabled || isBusy() || pending || restartRequired) return;
      // 策略短路必须发生在任何网络访问之前：off 完全不自动检查；idle 只在允许的时间窗内检查。
      if (settings.mode === "off") return;
      if (settings.mode === "idle" && !inWindow()) return;
      const lastAt = Number(state.lastCheck && state.lastCheck.at) || 0;
      const due = !lastAt || now() - lastAt >= settings.checkIntervalMinutes * 60 * 1000;
      if (!due) return;
      try { await check({ force: false }); } catch (error) { log("auto_check_failed", { message: String(error.message || error) }); return; }
      const available = latestAvailable();
      if (!available) return;
      // check 期间设置/时间窗可能变化，应用前再次按最新策略与时间窗判断。
      const modeNow = settings.mode;
      if (modeNow === "notify" || modeNow === "off") return;
      const info = safe();
      if (!info.ok) { log("auto_skip_busy", info); return; }
      if (modeNow === "idle" && !inWindow()) { log("auto_skip_window", { hour: new Date().getHours() }); return; }
      try { startApply(); } catch (error) { log("auto_apply_failed", { message: String(error.message || error) }); }
    } finally { tickInFlight = false; }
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
    cancelObservation();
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
    startUploadedApply,
    applyNow,
    rollback,
    restoreFactory,
    markHealthy,
    startScheduler,
    stopScheduler,
    tick,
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
