import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { withTimeout } from "./util.mjs";
import { probeMp4Head } from "./mp4.mjs";
import { stageVvcInput, h264Args, dropStage } from "./transcode.mjs";
import { createEpisodeCache } from "./episode-cache.mjs";
import { byteRange } from "./stream.mjs";
import { fail } from "./errors.mjs";
import { mediaLibraryRoot, libraryFolderBase, writeSeriesNfo, removeSeriesFiles, normalizeNfoText, normalizeNfoTags, isLibraryFolderName } from "./nfo.mjs";

// 下载任务：把剧集落盘到数据卷（NAS 挂载点就是 DATA_DIR），支持「全集」与「合并为一个长视频」。
// 内置红果：走 provider.stream 服务端解密，逐块写 MP4；
// 第三方 JS 源：让 ffmpeg 读本站代理地址（/api/media 或 /api/hls），复用 SSRF 防护/防盗链/HLS 重写。
const CHUNK = 4 * 1024 * 1024;
const RETRYABLE_MEDIA_READ = /媒体 Range (?:请求失败|响应读取失败|响应不完整|.*超时)|分块读取超时/;
// 上限约束单个下载任务最终包含的集数，不是整部剧的集数（issue #41）。
// 上游存在 1000 集以上的短剧，默认给全集下载留出余量；超长剧可用 env 继续调大。
const MAX_EPISODES = Number(process.env.DOWNLOAD_MAX_EPISODES || 2000) || 2000;
// 目录命名：默认一剧一目录、后续任务复用（issue #20）；同名不同剧才追加 -2。
// 想回到旧版「每个任务一个 剧名-随机后缀 目录」时设 DOWNLOAD_FOLDER_SUFFIX=1。
const FOLDER_SUFFIX = /^(1|true|yes|on|id|random)$/i.test(String(process.env.DOWNLOAD_FOLDER_SUFFIX || "").trim());

function safeName(value, fallback = "download") {
  const raw = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  const text = Array.from(raw).slice(0, 80).join("").trim();
  return text || fallback;
}

// 保存目录：相对 DATA_DIR 的子路径（NAS 上的挂载目录），不允许 ../ 逃逸。
function normalizeSubdir(value) {
  const raw = String(value == null ? "" : value).replace(/\\/g, "/").trim();
  if (!raw) return "downloads";
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === ".." || /[\u0000-\u001f\u007f]/.test(part))) return null;
  return parts.join("/").slice(0, 120);
}

// child 是否严格位于 parent 目录之内（不含 parent 自身）。
function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function samePath(a, b) {
  return comparablePath(a) === comparablePath(b);
}
function isPathInside(parent, child) {
  const rel = path.relative(comparablePath(parent), comparablePath(child));
  return !!rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
// 对已存在的最深祖先做 realpath 后拼回其余部分，用于检查尚未创建的目录是否经符号链接指向别处。
function canonicalPathSync(value) {
  let current = path.resolve(value);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...tail.reverse()); } catch { /* 向上找存在的祖先 */ }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(value);
    tail.push(path.basename(current));
    current = parent;
  }
}
const DOWNLOAD_ROOT_MARKER = ".hongguo-downloads-root";
const DOWNLOAD_ROOT_MARKER_TEXT = "hongguo-web managed downloads root v2\n";
// 每个任务目录也需要自己的归属标记：仅有受信父目录不够，tasks.json 不能把同级用户目录伪造成任务。
const DOWNLOAD_OWNER_MARKER = ".hongguo-download-owner";
const DOWNLOAD_OWNER_MARKER_TEXT = "hongguo-web managed download directory v1\n";
// 旧版状态迁移无法证明目录归属，只能按文件名证据只读接管：单独的标记不授予写入/递归删除权限。
const DOWNLOAD_LEGACY_MARKER = ".hongguo-download-legacy";
const DOWNLOAD_LEGACY_MARKER_TEXT = "hongguo-web legacy download directory v1 (read-only)\n";
const MANAGED_LIBRARY_NAME = /^[^\\/\u0000-\u001f\u007f]+\.(mp4|nfo)$/;

// 只允许纯文件名：不能带路径分隔符、盘符、.. 或控制字符（tasks.json 被篡改时防路径穿越）。
function isPlainFileName(name) {
  if (typeof name !== "string" || !name) return false;
  if (name === "." || name === "..") return false;
  if (/[\/\\\u0000-\u001f\u007f]/.test(name)) return false;
  if (name !== path.basename(name)) return false;
  return true;
}

function canceledError() {
  const error = new Error("已取消下载");
  error.canceled = true;
  return error;
}

// Windows 上目标文件被并发读取、杀软或索引器短暂占用时，覆盖式 rename 会返回 EPERM/EBUSY/EACCES。
// 状态文件采用有限退避重试完成原子替换；仍失败则抛给上层，由保存机制暴露错误并保留旧快照。
const REPLACE_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const REPLACE_RETRY_DELAYS_MS = [10, 20, 40, 80, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
async function replaceFileWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      if (!REPLACE_RETRY_CODES.has(error && error.code) || attempt >= REPLACE_RETRY_DELAYS_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, REPLACE_RETRY_DELAYS_MS[attempt]));
    }
  }
}

// 解析 ffprobe 的帧率分数（如 "30000/1001"）；无效或 0/0 返回 0。
function parseFps(video) {
  for (const raw of [video && video.avg_frame_rate, video && video.r_frame_rate]) {
    const text = String(raw || "").trim();
    const match = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(text);
    let value = 0;
    if (match) {
      const den = Number(match[2]);
      value = den > 0 ? Number(match[1]) / den : 0;
    } else {
      value = Number(text);
    }
    if (Number.isFinite(value) && value > 0) return Math.round(value * 1000) / 1000;
  }
  return 0;
}

// 合并兼容性签名：-c copy 要求这些字段全部一致，不能只看编码和分辨率（issue #47）。
function mediaSignature(meta) {
  const m = meta || {};
  const fps = Number(m.fps) > 0 ? Number(m.fps).toFixed(3) : "unknown";
  const audio = m.audioCodec ? [m.audioCodec, Number(m.audioChannels) || 0, Number(m.audioSampleRate) || 0].join("/") : "none";
  return [m.codec || "?", (Number(m.width) || 0) + "x" + (Number(m.height) || 0), m.pixFmt || "?", fps, m.sar || "?", audio].join("|");
}

// 归一化目标：取面积最大的分集分辨率（上限 1920x1080，保持比例、宽高取偶数），帧率取各集最大值（1–60）。
function compatTarget(metas) {
  let best = null;
  for (const meta of metas) {
    const w = Number(meta && meta.width) || 0;
    const h = Number(meta && meta.height) || 0;
    if (w > 0 && h > 0 && (!best || w * h > best.w * best.h)) best = { w, h };
  }
  let width = 1280;
  let height = 720;
  if (best) {
    const fit = Math.min(1, 1920 / best.w, 1080 / best.h);
    width = Math.max(2, Math.floor((best.w * fit) / 2) * 2);
    height = Math.max(2, Math.floor((best.h * fit) / 2) * 2);
  }
  let fps = 0;
  for (const meta of metas) {
    const value = Number(meta && meta.fps) || 0;
    if (value > fps) fps = value;
  }
  fps = fps > 0 ? Math.min(60, Math.max(1, fps)) : 30;
  fps = Math.round(fps * 1000) / 1000;
  const vf = "scale=" + width + ":" + height + ":force_original_aspect_ratio=decrease:force_divisible_by=2," +
    "pad=" + width + ":" + height + ":(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=" + fps + ",format=yuv420p";
  return { width, height, fps, vf };
}

function statusOfTask(task) {
  const total = task.episodes.length;
  let done = 0;
  let failed = 0;
  let bytes = 0;
  let totalBytes = 0;
  for (const ep of task.episodes) {
    if (ep.status === "done") done += 1;
    if (ep.status === "failed") failed += 1;
    bytes += Number(ep.bytes) || 0;
    if (ep.total) totalBytes += Number(ep.total) || 0;
  }
  let percent = 0;
  if (totalBytes > 0) percent = Math.min(100, Math.round((bytes / totalBytes) * 100));
  else if (total > 0) percent = Math.round(((done + failed) / total) * 100);
  return { total, done, failed, bytes, totalBytes, percent };
}

export function createDownloads({
  catalog,
  provider,
  episodeCache = null,
  dataDir,
  ffmpeg = process.env.FFMPEG_PATH || "ffmpeg",
  selfBase = "http://127.0.0.1:" + (process.env.PORT || "8787"),
  token = "",
  concurrency = Number(process.env.DOWNLOAD_CONCURRENCY || 1) || 1,
  log = (line) => console.log(line),
  // 测试可注入假子进程；缺省走真实 spawn，生产行为不变。
  spawn: spawnProcess = spawn,
}) {
  const dataRoot = path.resolve(dataDir);
  episodeCache ||= createEpisodeCache({ provider, dir: path.join(dataRoot, "episode-cache") });
  // 任务状态固定放 DATA_DIR/downloads，避免改保存目录后历史任务丢失；实际文件放可配置子目录。
  const stateDir = path.join(dataRoot, "downloads");
  const stateFile = path.join(stateDir, "tasks.json");
  const settingsFile = path.join(stateDir, "settings.json");
  const MB = 1024 * 1024;
  const envPositive = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  // 第三方 JS 源下载/合并由 ffmpeg 子进程完成：必须有超时、单集大小与磁盘余量上限，避免挂死或写满数据卷。
  const ffmpegTimeoutMs = Math.round(envPositive("DOWNLOAD_FFMPEG_TIMEOUT_MS", 30 * 60 * 1000));
  const mergeTimeoutMs = Math.round(envPositive("DOWNLOAD_MERGE_TIMEOUT_MS", 60 * 60 * 1000));
  const maxEpisodeBytes = Math.round(envPositive("DOWNLOAD_MAX_EPISODE_MB", 4096) * MB);
  const maxMergeBytesEnv = Math.round(envPositive("DOWNLOAD_MAX_MERGE_MB", 0) * MB);
  const minFreeBytes = Math.round(envPositive("DOWNLOAD_MIN_FREE_MB", 512) * MB);
  const ffmpegPollMs = Math.max(50, Math.round(envPositive("DOWNLOAD_FFMPEG_POLL_MS", 500)));
  // 分集编码/分辨率/像素格式/帧率/音频参数不一致时，默认走 libx264+AAC 归一化再合并（issue #47）；
  // 设 DOWNLOAD_MERGE_COMPAT=0 可恢复旧行为：不一致时跳过合并并保留每集文件。
  const mergeCompat = !/^(0|false|no|off)$/i.test(String(process.env.DOWNLOAD_MERGE_COMPAT ?? "1").trim());

  // 任务目录必须是 DATA_DIR 之内、不是状态目录本身或其祖先、也不与媒体库重叠，并且必须是某个受信下载根的直接子目录。
  function isSafeTaskDir(dir) {
    if (typeof dir !== "string" || !dir) return false;
    const abs = path.resolve(dataRoot, dir);
    if (!isPathInside(dataRoot, abs)) return false;
    if (samePath(abs, stateDir) || isPathInside(abs, stateDir)) return false;
    if (pathsOverlap(abs, libraryRoot)) return false;
    const parent = comparablePath(path.dirname(abs));
    for (const root of downloadRoots) if (comparablePath(root) === parent) return true;
    return false;
  }
  function isSafeRootPath(dir) {
    if (typeof dir !== "string" || !dir) return false;
    const abs = path.resolve(dataRoot, dir);
    if (!isPathInside(dataRoot, abs)) return false;
    if (samePath(abs, stateDir) || isPathInside(abs, stateDir)) return false;
    if (pathsOverlap(abs, libraryRoot)) return false;
    return true;
  }
  async function ensureRootDir(dir) {
    let stat = null;
    try { stat = await fsp.lstat(dir); } catch (error) { if (!error || error.code !== "ENOENT") throw error; }
    if (!stat) {
      await fsp.mkdir(dir, { recursive: true });
      stat = await fsp.lstat(dir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("下载根目录不能是符号链接或普通文件");
    const realData = await fsp.realpath(dataRoot);
    const realDir = await fsp.realpath(dir);
    if (!samePath(realData, realDir) && !isPathInside(realData, realDir)) throw new Error("下载根目录越出数据目录");
    if (pathsOverlap(realDir, libraryRoot)) throw new Error("下载根目录不能与媒体库重叠");
    const marker = path.join(dir, DOWNLOAD_ROOT_MARKER);
    let markerStat = null;
    try { markerStat = await fsp.lstat(marker); } catch (error) { if (!error || error.code !== "ENOENT") throw error; }
    if (!markerStat) await fsp.writeFile(marker, DOWNLOAD_ROOT_MARKER_TEXT, { flag: "wx" });
    else if (markerStat.isSymbolicLink() || !markerStat.isFile()) throw new Error("下载根目录标记不合法");
    else if ((await fsp.readFile(marker, "utf8")) !== DOWNLOAD_ROOT_MARKER_TEXT) throw new Error("下载根目录标记不匹配");
    downloadRoots.add(path.resolve(dir));
  }

  // 数据卷剩余可用字节；文件系统不支持 statfs 时返回 null（不做磁盘判断）。
  async function freeBytes(dir) {
    try {
      const stat = await fsp.statfs(dir);
      const available = Number(stat.bavail != null ? stat.bavail : stat.bfree);
      const blockSize = Number(stat.bsize);
      if (!Number.isFinite(available) || !Number.isFinite(blockSize)) return null;
      return available * blockSize;
    } catch {
      return null;
    }
  }
  // NFO 媒体库固定放在数据卷内独立的 media-library 目录：与下载目录同文件系统才能硬链接（不占额外空间），
  // 同时避开原始分集与合并长视频，防止 Emby / 飞牛把同一集识别两遍。可用 DOWNLOAD_NFO=0 改默认值。
  const libraryRoot = mediaLibraryRoot(dataRoot);
  let defaultSubdir = normalizeSubdir(process.env.DOWNLOAD_DIR || "downloads") || "downloads";
  // RUN 环境的默认目录也必须校验（含真实路径与大小写）：重叠会把另一套写入误当成本任务的下载目录删除。
  if (pathsOverlap(path.join(dataRoot, defaultSubdir), libraryRoot) || !isPathInside(canonicalPathSync(dataRoot), canonicalPathSync(path.join(dataRoot, defaultSubdir)))) {
    log(JSON.stringify({ event: "downloads_default_dir_rejected", reason: "overlaps_library_or_outside_data" }));
    defaultSubdir = "downloads";
  }
  let subdir = defaultSubdir;
  let rootDir = path.join(dataRoot, subdir);
  // 只有本服务写入过根标记的真实下载根才可作为任务目录父级；tasks.json 篡改不能把任意 DATA_DIR 目录变成删除目标。
  const downloadRoots = new Set();
  let settingsQueue = Promise.resolve();
  let nfoEnabled = !/^(0|false|no|off)$/i.test(String(process.env.DOWNLOAD_NFO ?? "1").trim());
  // seriesKey -> { folder }：一部剧在媒体库里的固定目录名；保存在 tasks.json 顶层，删除/重试后可找回并清理。
  const librarySeries = new Map();
  const libraryLocks = new Map();
  const tasks = new Map();
  let queue = [];
  let running = 0;
  let loaded = false;
  let loadPromise = null;
  let saveTimer = null;
  let lastSaveAt = 0;
  let saveSeq = 0;
  let saveBatch = null;
  let saveLoopRunning = false;
  let lastSaveError = "";
  // 同一部剧的 create / retry 必须原子串行；否则并发请求都会在 await 之后才看到 tasks，
  // 于是各建一个任务并共用同一目录/临时文件。key 在第一个 await 之前先占位。
  const seriesLocks = new Map();
  const reservedDirs = new Set();

  function withSeriesLock(key, fn) {
    const previous = seriesLocks.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    seriesLocks.set(key, tail);
    tail.then(() => {
      if (seriesLocks.get(key) === tail) seriesLocks.delete(key);
    });
    return run;
  }

  function seriesKeyOf(source, seriesId) {
    return String(source) + "|" + String(seriesId);
  }

  async function rootHasMarker(dir) {
    try {
      const marker = path.join(dir, DOWNLOAD_ROOT_MARKER);
      const stat = await fsp.lstat(marker);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 128) return false;
      return (await fsp.readFile(marker, "utf8")) === DOWNLOAD_ROOT_MARKER_TEXT;
    } catch { return false; }
  }
  // 只恢复由本服务写过标记、仍是真实非链接目录且位于数据卷内/媒体库外的历史下载根。
  // 切换保存目录后旧任务目录仍是其历史根的合法直接子目录；不能因当前 rootDir 已改变就丢弃旧任务。
  async function restoreDownloadRoot(candidate) {
    if (typeof candidate !== "string" || !candidate || candidate.length > 4096) throw new Error("root_path_invalid");
    const abs = path.resolve(dataRoot, candidate);
    // 默认根恰为状态目录 data/downloads（标记与归属文件并存是既有布局）；只对它放行，其它状态目录/嵌套路径仍禁止。
    if (!samePath(abs, stateDir) && !isSafeRootPath(abs)) throw new Error("root_outside_or_overlaps");
    const stat = await lstatOrNull(abs);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("root_not_plain_directory");
    const realData = await fsp.realpath(dataRoot);
    const realDir = await fsp.realpath(abs);
    if (!isPathInside(realData, realDir)) throw new Error("root_realpath_outside_data");
    if (pathsOverlap(realDir, libraryRoot)) throw new Error("root_overlaps_library");
    if (!(await rootHasMarker(abs))) throw new Error("root_marker_invalid");
    if (!Array.from(downloadRoots).some((root) => samePath(root, abs))) downloadRoots.add(abs);
  }
  async function lstatOrNull(file) {
    try { return await fsp.lstat(file); } catch (error) { if (error && error.code === "ENOENT") return null; throw error; }
  }
  function unsafeDownloadDir(message) {
    const error = new Error(message);
    error.code = "DOWNLOAD_DIR_UNSAFE";
    return error;
  }
  function trustedParentOf(dir) {
    for (const root of downloadRoots) if (samePath(root, path.dirname(dir))) return root;
    return "";
  }
  // 只读校验：任务目录必须是受信根的真实直接子普通目录（非链接/联接）。
  // full=本服务新建并持有完整归属；legacy=旧版状态按证据只读接管，不授予写入或删除权限。
  async function taskDirAccess(dir) {
    try {
      if (!isSafeTaskDir(dir)) return "";
      const parent = trustedParentOf(dir);
      if (!parent || !(await rootHasMarker(parent))) return "";
      const parentStat = await fsp.lstat(parent);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return "";
      const dirStat = await fsp.lstat(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return "";
      const realParent = await fsp.realpath(parent);
      const realDir = await fsp.realpath(dir);
      if (!isPathInside(realParent, realDir) || !samePath(path.dirname(realDir), realParent)) return "";
      const realData = await fsp.realpath(dataRoot);
      if (!isPathInside(realData, realDir)) return "";
      if (pathsOverlap(realDir, libraryRoot)) return "";
      const validMarker = async (name, text) => {
        const marker = path.join(realDir, name);
        const stat = await lstatOrNull(marker);
        if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 128) return false;
        return (await fsp.readFile(marker, "utf8")) === text;
      };
      if (await validMarker(DOWNLOAD_OWNER_MARKER, DOWNLOAD_OWNER_MARKER_TEXT)) return "full";
      if (await validMarker(DOWNLOAD_LEGACY_MARKER, DOWNLOAD_LEGACY_MARKER_TEXT)) return "legacy";
      return "";
    } catch { return ""; }
  }
  async function taskDirIsOwned(dir) {
    return (await taskDirAccess(dir)) === "full";
  }
  async function assertOwnedTaskDir(dir) {
    if (!(await taskDirIsOwned(dir))) throw unsafeDownloadDir("任务目录不再受本服务管理（可能是链接、被替换或归属标记已丢失），拒绝读写");
  }
  async function writeOwnerMarker(dir) {
    await fsp.writeFile(path.join(dir, DOWNLOAD_OWNER_MARKER), DOWNLOAD_OWNER_MARKER_TEXT, { flag: "wx", mode: 0o600 });
  }
  function sameOrInside(parent, child) { return samePath(parent, child) || isPathInside(parent, child); }

  // 新任务只能使用本次原子 mkdir 成功创建的目录；同名旧目录/文件/链接一律跳过，绝不复用。
  // 同剧已有任务时沿用已带归属标记的同一目录。返回 created 用于创建任务失败时只回滚本次新建的目录。
  async function allocateTaskDir(source, seriesId, title, id) {
    const key = seriesKeyOf(source, seriesId);
    for (const task of tasks.values()) {
      if (!task.dir || seriesKeyOf(task.source, task.seriesId || task.id) !== key) continue;
      const access = await taskDirAccess(task.dir);
      if (access === "legacy") continue; // 旧版目录只读保留，新下载另建带完整归属的全新目录。
      if (access !== "full") {
        throw fail("BAD_INPUT", "这部剧的原任务目录不再受本服务管理，拒绝复用；请检查数据目录权限或联系管理员");
      }
      return { dir: task.dir, created: false };
    }
    const base = safeName(title, "download");
    const stem = FOLDER_SUFFIX ? base + "-" + String(id).slice(-6) : base;
    for (let n = 1; n <= 10000; n += 1) {
      const dir = path.join(rootDir, n === 1 ? stem : stem + "-" + n);
      if (!isSafeTaskDir(dir) || trustedParentOf(dir) === "") continue;
      try { await fsp.mkdir(dir); }
      catch (error) { if (error && (error.code === "EEXIST" || error.code === "ENOTDIR")) continue; throw error; }
      try {
        await writeOwnerMarker(dir);
        if (!(await taskDirIsOwned(dir))) throw new Error("新建任务目录无法通过归属校验");
        reservedDirs.add(dir);
        return { dir, created: true };
      } catch (error) {
        await fsp.unlink(path.join(dir, DOWNLOAD_OWNER_MARKER)).catch(() => {});
        await fsp.rmdir(dir).catch(() => {});
        throw error;
      }
    }
    throw new Error("没有可用的下载任务目录名");
  }

  function episodeEntry(detail, index) {
    const ep = detail.episodes[index] || {};
    const label = ep.name || "第 " + (index + 1) + " 集";
    return {
      index,
      epId: String(ep.id),
      name: label,
      file: String(index + 1).padStart(3, "0") + "-" + safeName(label, "ep" + (index + 1)) + ".mp4",
      status: "pending",
      bytes: 0,
      total: 0,
      error: "",
    };
  }

  async function ensureRoot() {
    await fsp.mkdir(stateDir, { recursive: true });
    await ensureRootDir(rootDir);
  }

  function readSettings() {
    subdir = defaultSubdir;
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      const saved = normalizeSubdir(parsed && parsed.subdir);
      // 设置文件按不可信输入校验：目录须真实位于数据目录内且不与 NFO 媒体库重叠，防两套写盘逻辑互相清理或跨出数据卷。
      if (saved) {
        const candidate = path.join(dataRoot, saved);
        const realData = canonicalPathSync(dataRoot);
        const realCandidate = canonicalPathSync(candidate);
        // 保存过的根若已变成链接/联接或普通文件，必须拒绝并回退安全默认，不能让后续 load 在后台静默失败。
        let existing = null;
        try { existing = fs.lstatSync(candidate); } catch (error) { if (!error || error.code !== "ENOENT") existing = true; }
        const shapeOk = !existing || (existing !== true && existing.isDirectory() && !existing.isSymbolicLink());
        if (shapeOk && isPathInside(realData, realCandidate) && !pathsOverlap(candidate, libraryRoot) && !pathsOverlap(realCandidate, libraryRoot)) subdir = saved;
        else log(JSON.stringify({ event: "downloads_saved_dir_rejected", reason: "symlink_file_or_unsafe_boundary" }));
      }
      if (parsed && typeof parsed.nfo === "boolean") nfoEnabled = parsed.nfo;
    } catch { /* 没有设置文件就用默认目录 */ }
    rootDir = path.join(dataRoot, subdir);
  }

  function pathsOverlap(a, b) {
    if (samePath(a, b) || isPathInside(a, b) || isPathInside(b, a)) return true;
    const ca = canonicalPathSync(a);
    const cb = canonicalPathSync(b);
    return samePath(ca, cb) || isPathInside(ca, cb) || isPathInside(cb, ca);
  }

  function getSettings() {
    return { subdir, dir: rootDir, base: dataRoot, defaultSubdir, nfo: nfoEnabled, nfoDir: libraryRoot };
  }

  function setSettings(body) {
    // 设置更新按到达顺序串行：每次都读取包含前一次成功修改的最新状态，避免并发部分更新互相覆盖。
    const run = settingsQueue.catch(() => {}).then(() => setSettingsNow(body));
    settingsQueue = run.catch(() => {});
    return run;
  }

  async function setSettingsNow(body) {
    await load();
    let next = subdir;
    let nextNfo = nfoEnabled;
    let changed = false;
    // 兼容旧客户端/脚本的 { dir: "..." } 写法；subdir 优先于旧字段。
    if (body && (body.subdir !== undefined || body.dir !== undefined)) {
      next = normalizeSubdir(body.subdir !== undefined ? body.subdir : body.dir);
      if (!next) throw fail("BAD_INPUT", "目录名无效：只能是 DATA_DIR 下的相对路径，不能包含 ..");
      changed = true;
    }
    if (body && body.nfo !== undefined) {
      if (typeof body.nfo !== "boolean") throw fail("BAD_INPUT", "NFO 开关必须是布尔值");
      nextNfo = body.nfo;
      changed = true;
    }
    if (!changed) throw fail("BAD_INPUT", "缺少要保存的设置");
    const target = path.join(dataRoot, next);
    if (samePath(target, dataRoot) || !isPathInside(dataRoot, target)) {
      throw fail("BAD_INPUT", "目录必须位于数据目录内");
    }
    if (pathsOverlap(target, libraryRoot)) {
      throw fail("BAD_INPUT", "保存目录不能与 NFO 媒体库目录（media-library）重叠");
    }
    await fsp.mkdir(target, { recursive: true });
    if (!isPathInside(canonicalPathSync(dataRoot), canonicalPathSync(target))) {
      throw fail("BAD_INPUT", "保存目录必须真实位于数据目录内且不能与媒体库重叠");
    }
    try { await ensureRootDir(target); }
    catch { throw fail("BAD_INPUT", "保存目录不能是符号链接、链接到媒体库或含冲突标记的目录"); }
    const tmp = settingsFile + "." + process.pid + "." + (++saveSeq) + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    try {
      await fsp.writeFile(tmp, JSON.stringify({ subdir: next, nfo: nextNfo }, null, 2));
      const handle = await fsp.open(tmp, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await replaceFileWithRetry(tmp, settingsFile);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      reportSaveError("set_settings", error);
      throw error;
    }
    const previousNfo = nfoEnabled;
    subdir = next;
    rootDir = target;
    nfoEnabled = nextNfo;
    // 开关切换后更新已完成任务的展示状态：关闭时待生成改为“仅手动”，重新开启时恢复待生成。
    if (previousNfo !== nextNfo) {
      for (const task of tasks.values()) {
        if (task.status !== "done" || !(task.episodes || []).some((ep) => ep && ep.status === "done" && ep.file)) continue;
        if (!nextNfo && task.library && task.library.status === "pending") task.library = { status: "disabled", dir: "", episodes: 0, error: "", mode: "", at: Date.now() };
        else if (nextNfo && task.library && task.library.status === "disabled") task.library = { status: "pending", dir: "", episodes: 0, error: "", mode: "", at: Date.now() };
      }
      try { await save(); } catch (error) { reportSaveError("set_settings_nfo_state", error); }
    }
    // 新目录立即生效；已有任务仍指向各自的原目录，避免历史文件“消失”。NFO 开关只影响后续自动生成，已有媒体库文件保留。
    return getSettings();
  }

  function reportSaveError(context, error) {
    const message = String((error && error.message) || error).slice(0, 300);
    lastSaveError = message;
    log(JSON.stringify({ event: "downloads_save_failed", context, message }));
    return error;
  }

  function snapshotTasks() {
    return Array.from(tasks.values()).map((task) => {
      const copy = {};
      // 下划线字段都是本次运行期的句柄/令牌（_proc/_runToken/_guard/_runDone 等），不落盘。
      for (const key of Object.keys(task)) if (!key.startsWith("_")) copy[key] = task[key];
      return copy;
    });
  }

  async function writeStateSnapshot() {
    const data = JSON.stringify({ version: 2, tasks: snapshotTasks(), librarySeries: Object.fromEntries(librarySeries), downloadRoots: Array.from(downloadRoots) });
    // 每次写盘独立 tmp，并在 rename 前 fsync；写失败只清理自己的 tmp，不影响旧状态文件。
    const tmp = stateFile + "." + process.pid + "." + (++saveSeq) + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    try {
      await fsp.writeFile(tmp, data);
      const handle = await fsp.open(tmp, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await replaceFileWithRetry(tmp, stateFile);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  // 单飞保存：同一时刻只允许一个写盘循环；写盘期间的新请求合并成下一轮快照（dirty 合并），
  // 每个调用方的 Promise 只在「包含它调用之后状态」的那次写盘成功后 resolve，失败则 reject。
  function save() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    lastSaveAt = Date.now();
    return new Promise((resolve, reject) => {
      if (!saveBatch) saveBatch = { waiters: [] };
      saveBatch.waiters.push({ resolve, reject });
      if (!saveLoopRunning) {
        saveLoopRunning = true;
        void runSaveLoop();
      }
    });
  }

  async function runSaveLoop() {
    try {
      while (saveBatch) {
        const batch = saveBatch;
        saveBatch = null;
        try {
          await writeStateSnapshot();
          lastSaveError = "";
          for (const waiter of batch.waiters) waiter.resolve();
        } catch (error) {
          lastSaveError = String((error && error.message) || error).slice(0, 300);
          for (const waiter of batch.waiters) waiter.reject(error);
        }
      }
    } finally {
      saveLoopRunning = false;
      if (saveBatch) {
        saveLoopRunning = true;
        void runSaveLoop();
      }
    }
  }

  // API 路径：保存失败必须让调用方（HTTP 层）感知并报错。
  async function persistApi(context) {
    try {
      await save();
    } catch (error) {
      reportSaveError(context, error);
      throw error;
    }
  }

  // 后台进度路径：不静默吞错，记录日志并通过 list().saveError 暴露告警。
  async function persistBackground(context) {
    try {
      await save();
    } catch (error) {
      reportSaveError(context, error);
    }
  }

  function scheduleSave() {
    if (Date.now() - lastSaveAt > 1000) {
      void persistBackground("progress");
      return;
    }
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      lastSaveAt = Date.now();
      void persistBackground("progress");
    }, 1000);
    if (saveTimer.unref) saveTimer.unref();
  }

  // ---- 媒体库 NFO（Emby / 飞牛影视）：独立目录、硬链接优先、复制兜底 ----
  function withLibraryLock(key, fn) {
    const previous = libraryLocks.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    libraryLocks.set(key, tail);
    tail.then(() => { if (libraryLocks.get(key) === tail) libraryLocks.delete(key); });
    return run;
  }

  function libraryDirOf(folder) {
    if (!isLibraryFolderName(folder)) return "";
    const dir = path.resolve(libraryRoot, folder);
    return path.dirname(dir) === path.resolve(libraryRoot) ? dir : "";
  }

  function pickLibraryFolder(title, key) {
    const base = libraryFolderBase(title);
    const used = new Set();
    for (const [otherKey, entry] of librarySeries) if (otherKey !== key) used.add(String(entry.folder).toLowerCase());
    for (let i = 1; i < 10000; i += 1) {
      const candidate = base + (i === 1 ? "" : "-" + i);
      if (used.has(candidate.toLowerCase())) continue;
      // 磁盘上已有同名目录（上次崩溃遗留或用户自己放的）也避开，绝不复用未知目录。
      if (fs.existsSync(path.join(libraryRoot, candidate))) continue;
      return candidate;
    }
    throw new Error("没有可用的媒体库剧集目录名");
  }

  // 把同一部剧所有任务里已完成的分集整理进固定媒体库目录；同一集号有多个任务时优先最近更新的任务。
  // 调用方负责在成功/失败后保存任务状态（本函数只在首次分配目录名时先持久化映射）。
  function reconcileSeriesLibrary(key) {
    return withLibraryLock(key, async () => {
      const group = Array.from(tasks.values()).filter((task) => seriesKeyOf(task.source, task.seriesId || task.id) === key);
      const ordered = group.slice().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      let entry = librarySeries.get(key) || null;
      const done = new Map();
      for (const task of ordered) {
        for (const ep of task.episodes || []) {
          if (!ep || ep.status !== "done" || !ep.file || !Number.isInteger(ep.index) || ep.index < 0 || done.has(ep.index)) continue;
          done.set(ep.index, { index: ep.index, name: ep.name || "", rawFile: path.join(task.dir, ep.file) });
        }
      }
      if (!done.size) {
        // 已经没有已完成分集（例如删除任务或只剩未下载项）：清理该剧的媒体库副本与映射。
        if (entry) {
          // 仅按上次登记的受管文件清单清理普通文件；绝不对整个剧集目录递归删除，用户放入的海报/字幕/额外分集必须保留。
          const oldDir = libraryDirOf(entry.folder);
          if (oldDir) await removeSeriesFiles({ libraryRoot, folder: entry.folder, entry });
          librarySeries.delete(key);
        }
        for (const task of group) {
          if (task.library && task.library.status === "done") task.library = { status: nfoEnabled ? "pending" : "disabled", dir: "", episodes: 0, error: "", mode: "", at: 0 };
        }
        return { removed: true, dir: "", episodes: 0, mode: "" };
      }
      const metaTask = ordered[0];
      const title = String(metaTask.title || metaTask.seriesId || "短剧");
      if (!entry) {
        entry = { folder: pickLibraryFolder(title, key), files: [], tvshow: false };
        librarySeries.set(key, entry);
        try {
          await save();
        } catch (error) {
          if (librarySeries.get(key) === entry) librarySeries.delete(key);
          throw error;
        }
      }
      // 优先用最近任务里带简介/标签的元数据，旧任务没有这些字段时只写已知标题、封面、完结状态。
      const richTask = ordered.find((task) => (typeof task.description === "string" && task.description) || (Array.isArray(task.tags) && task.tags.length)) || metaTask;
      // 受管文件清单由 NFO 模块从剧集目录内的磁盘清单读取；这里的 entry.files 仅作展示快照，绝不作为删除依据。
      const result = await writeSeriesNfo({
        libraryRoot,
        folder: entry.folder,
        managedFiles: [],
        meta: {
          title: String(richTask.title || title),
          description: typeof richTask.description === "string" ? richTask.description : "",
          tags: Array.isArray(richTask.tags) ? richTask.tags : [],
          cover: richTask.cover || "",
          finished: typeof richTask.finished === "boolean" ? richTask.finished : undefined,
        },
        episodes: Array.from(done.values()),
      });
      entry.files = result.managed;
      entry.tvshow = true;
      const at = Date.now();
      for (const task of group) {
        const hasDone = (task.episodes || []).some((ep) => ep && ep.status === "done" && ep.file);
        if (hasDone) task.library = { status: "done", dir: result.dir, episodes: result.episodes, error: "", mode: result.mode, at };
      }
      return result;
    });
  }

  // 自动生成遵循开关；手动「生成/刷新 NFO」即使关闭自动生成也可按需执行。任何失败都不影响已下载的视频。
  async function generateLibrary(task, { manual = false } = {}) {
    const hasDone = (task.episodes || []).some((ep) => ep && ep.status === "done" && ep.file);
    if (!hasDone) return false;
    if (!manual && !nfoEnabled) {
      if (task.library && task.library.status === "pending") task.library = { status: "disabled", dir: "", episodes: 0, error: "", mode: "", at: 0 };
      return false;
    }
    try {
      await reconcileSeriesLibrary(seriesKeyOf(task.source, task.seriesId || task.id));
      return true;
    } catch (error) {
      const current = tasks.get(task.id);
      if (current) {
        current.library = { status: "failed", dir: "", episodes: 0, error: "生成媒体库 NFO 失败，请检查数据目录写入权限与磁盘空间", mode: "", at: Date.now() };
        current.updatedAt = Date.now();
      }
      log(JSON.stringify({ event: "download_library_failed", taskId: task.id, message: String((error && error.message) || error).slice(0, 300) }));
      if (manual) throw fail("DOWNLOAD_NFO_FAILED", "生成媒体库 NFO 失败，请检查数据目录写入权限与磁盘空间");
      return false;
    }
  }

  async function generateNfo(id) {
    await load();
    const task = get(id);
    if (!(task.episodes || []).some((ep) => ep && ep.status === "done" && ep.file)) {
      throw fail("BAD_INPUT", "还没有已完成的分集，无法生成 NFO");
    }
    try {
      await generateLibrary(task, { manual: true });
    } catch (error) {
      // 生成失败也要落盘失败状态，轮询/重开面板时用户能看到原因并重试。
      await persistBackground("nfo_failed");
      throw error;
    }
    try {
      await persistApi("nfo");
    } catch (error) {
      throw fail("DOWNLOAD_NFO_FAILED", "生成媒体库 NFO 失败，请检查数据目录写入权限与磁盘空间");
    }
    return publicTask(get(id));
  }

  // 对外返回的精简结构：前端只拿展示需要的字段与播放地址。
  function publicTask(task) {
    const stat = statusOfTask(task);
    return {
      id: task.id,
      source: task.source,
      seriesId: task.seriesId || task.id,
      title: task.title,
      cover: task.cover || "",
      quality: task.quality,
      merge: !!task.merge,
      finished: !!task.finished,
      status: task.status,
      error: task.error || "",
      dir: task.dir,
      // 旧版目录仅只读接管：前端/API 使用者可据此提示“重试需新建下载、删除只删记录”。
      legacyDir: task.legacyDir === true,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      episodes: task.episodes.map((ep, position) => {
        // 对外链接用稳定的原始集号（episodeEntry.index），不用排序后的数组下标：
        // 追加分集重排数组后，旧链接仍然指向原来那一集。
        const epIndex = Number.isInteger(ep.index) ? ep.index : position;
        return {
          index: epIndex,
          name: ep.name,
          epId: ep.epId,
          status: ep.status,
          bytes: Number(ep.bytes) || 0,
          total: Number(ep.total) || 0,
          error: ep.error || "",
          codec: ep.codec || "",
          quality: ep.quality || "",
          fallback: ep.fallback || "",
          file: ep.status === "done" ? "/api/downloads/" + task.id + "/episodes/" + epIndex : "",
        };
      }),
      merged: {
        status: task.merged.status,
        bytes: Number(task.merged.bytes) || 0,
        error: task.merged.error || "",
        codec: task.merged.codec || "",
        duration: Number(task.merged.duration) || 0,
        mode: task.merged.mode || "",
        file: task.merged.status === "done" ? "/api/downloads/" + task.id + "/file" : "",
      },
      library: task.library && typeof task.library === "object" ? {
        status: task.library.status || "none",
        dir: task.library.status === "done" ? String(task.library.dir || "") : "",
        episodes: Number(task.library.episodes) || 0,
        error: String(task.library.error || ""),
        mode: String(task.library.mode || ""),
        at: Number(task.library.at) || 0,
      } : { status: "none", dir: "", episodes: 0, error: "", mode: "", at: 0 },
      progress: stat,
    };
  }

  function list() {
    return {
      dir: rootDir,
      nfo: nfoEnabled,
      nfoDir: libraryRoot,
      concurrency,
      saveError: lastSaveError || "",
      tasks: Array.from(tasks.values())
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(publicTask),
    };
  }

  function get(id) {
    const task = tasks.get(String(id || ""));
    if (!task) throw fail("NOT_FOUND", "下载任务不存在");
    return task;
  }

  function runningCount() {
    let count = 0;
    for (const task of tasks.values()) {
      if (task.status === "running" || task.status === "merging") count += 1;
    }
    return count;
  }

  function load() {
    if (loaded) return Promise.resolve();
    if (!loadPromise) {
      loadPromise = doLoad().catch((error) => {
        loadPromise = null;
        throw error;
      });
    }
    return loadPromise;
  }

  async function doLoad() {
    readSettings();
    librarySeries.clear();
    downloadRoots.clear();
    await ensureRoot();
    let raw = "";
    try {
      raw = await fsp.readFile(stateFile, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") {
        loaded = true;
        return;
      }
      // 读失败（权限/IO）不能当作「没有历史」继续：向上报错，下一次调用重试。
      throw error;
    }
    let parsed = null;
    let corrupt = "";
    try {
      parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tasks)) corrupt = "状态文件结构不合法";
    } catch (error) {
      corrupt = "JSON 解析失败：" + String((error && error.message) || error);
    }
    if (corrupt) {
      // 先原样另存 .corrupt 备份再重建空白状态：损坏文件/历史永远不被新快照覆盖。
      const backup = stateFile + ".corrupt-" + Date.now() + "-" + crypto.randomBytes(2).toString("hex");
      try {
        await fsp.writeFile(backup, raw, { flag: "wx" });
      } catch (error) {
        reportSaveError("backup_corrupt", error);
        throw error;
      }
      log(JSON.stringify({ event: "downloads_state_corrupt", reason: corrupt.slice(0, 200), backup }));
      await persistApi("recover_corrupt");
      loaded = true;
      return;
    }
    // 已带根列表的状态：先恢复本机仍存在且标记/边界复核通过的下载根，再加载任务；绝不因切换过下载子目录丢掉旧根下的合法任务。
    if (Array.isArray(parsed.downloadRoots)) {
      // 状态文件由本机数据卷持久化；根列表只接受当前标记与边界复核通过的目录，绝不新建/改写历史根。
      for (const candidate of parsed.downloadRoots.slice(0, 64)) {
        try { await restoreDownloadRoot(candidate); }
        catch (error) {
          log(JSON.stringify({ event: "downloads_root_restore_skipped", reason: String((error && error.message) || error).slice(0, 120) }));
        }
      }
    }
    // 历史下载根只有带本服务标记且通过边界检查才恢复；篡改 tasks.json 加入任意目录无效。
    // v0.23 的状态没有 downloadRoots，也没有任何标记。仅对这类旧状态做一次性迁移：逐个核验既有任务父目录与
    // 任务目录都是真实非链接目录、位于 DATA_DIR 且不碰状态目录/媒体库，补写根标记与任务归属标记后继续加载，绝不直接丢历史。
    // 已经有根标记的目录不再补任务标记，防止把旧格式状态文件篡改后混入受信根下的用户同级目录。
    // 迁移资格必须逐个任务证明：同一父目录下另一个合法任务不能替伪造任务背书。
    const legacyTaskRecords = new Set();
    let legacyTaskEvidence = null;
    const hasDownloadRoot = (dir) => Array.from(downloadRoots).some((root) => samePath(root, dir));
    if (!Array.isArray(parsed.downloadRoots)) {
      const realData = await fsp.realpath(dataRoot);
      // 旧版没有标记。只认与任务记录相符的目录：命名必须来自旧算法，已完成分集/合并文件必须真实存在；
      // 空目录只允许用于没有任何已完成文件的历史任务。带用户其它文件的同名目录不接管，防止伪造状态删除用户目录。
      legacyTaskEvidence = (task, dir) => {
        try {
          if (typeof task.title !== "string" || !task.id || !Array.isArray(task.episodes)) return false;
          const base = safeName(task.title, "download");
          const suffix = String(task.id).slice(-6).toLowerCase();
          const bn = path.basename(dir);
          const lower = bn.toLowerCase();
          const allowedName = lower === base.toLowerCase() || lower === base.toLowerCase() + "-" + suffix ||
            new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").toLowerCase() + "-\\d+$").test(lower);
          if (!allowedName) return false;
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          const plain = new Map();
          for (const entry of entries) {
            if (entry.isSymbolicLink()) return false;
            if (entry.isFile()) plain.set(entry.name, entry);
          }
          let evidence = 0;
          for (const ep of task.episodes) {
            if (!ep || typeof ep !== "object" || ep.status !== "done") continue;
            if (typeof ep.file !== "string" || !isPlainFileName(ep.file) || typeof ep.name !== "string" || !Number.isInteger(ep.index)) return false;
            const expected = String(ep.index + 1).padStart(3, "0") + "-" + safeName(ep.name, "ep" + (ep.index + 1)) + ".mp4";
            if (ep.file !== expected || !plain.has(expected)) return false;
            evidence += 1;
          }
          if (task.merged && task.merged.status === "done") {
            const file = task.merged.file;
            if (typeof file !== "string" || !isPlainFileName(file) || !/^.+[.]mp4$/i.test(file) || !plain.has(file)) return false;
            evidence += 1;
          }
          if (evidence > 0) return true;
          // 真正什么都没下过的旧任务目录应为空；残留未知文件/临时文件时保留原处（只跳过记录，不删除任何东西）。
          return entries.length === 0;
        } catch { return false; }
      };
      for (const rawTask of parsed.tasks) {
        if (!rawTask || typeof rawTask !== "object" || typeof rawTask.dir !== "string" || !rawTask.dir) continue;
        const candidateDir = path.resolve(dataRoot, rawTask.dir);
        const parent = path.dirname(candidateDir);
        if (!isPathInside(dataRoot, candidateDir) || !isPathInside(dataRoot, parent)) continue;
        const parentAlreadyTrusted = hasDownloadRoot(parent);
        if (!legacyTaskEvidence(rawTask, candidateDir)) {
          log(JSON.stringify({ event: "downloads_root_migration_skipped", taskId: String(rawTask.id || ""), reason: "legacy_dir_evidence_mismatch" }));
          continue;
        }
        if (parentAlreadyTrusted) {
          // ensureRoot 可能刚为当前保存目录写过根标记；只有本任务证据通过才登记迁移资格。
          legacyTaskRecords.add(rawTask);
          continue;
        }
        try {
          // 旧任务只能直接位于旧下载根下；不能借迁移在现有受信根内部再伪造一个新根。
          if (Array.from(downloadRoots).some((root) => isPathInside(root, parent))) throw new Error("parent_inside_trusted_root");
          if (!isSafeRootPath(parent)) throw new Error("parent_outside_or_overlaps");
          const pstat = await lstatOrNull(parent);
          if (!pstat || pstat.isSymbolicLink() || !pstat.isDirectory()) throw new Error("parent_not_plain_directory");
          const realParent = await fsp.realpath(parent);
          if (!isPathInside(realData, realParent) || samePath(realParent, realData) || pathsOverlap(realParent, libraryRoot)) throw new Error("parent_realpath_unsafe");
          const marker = path.join(parent, DOWNLOAD_ROOT_MARKER);
          const mstat = await lstatOrNull(marker);
          if (!mstat) {
            try {
              await fsp.writeFile(marker, DOWNLOAD_ROOT_MARKER_TEXT, { flag: "wx", mode: 0o600 });
            } catch (error) {
              if (!error || error.code !== "EEXIST") throw error;
            }
          }
          if (!(await rootHasMarker(parent))) throw new Error("root_marker_invalid");
          downloadRoots.add(path.resolve(parent));
          legacyTaskRecords.add(rawTask);
        } catch (error) {
          log(JSON.stringify({ event: "downloads_root_migration_skipped", taskId: String(rawTask.id || ""), reason: String((error && error.message) || error).slice(0, 120) }));
        }
      }
    }
    const rawLibrary = parsed.librarySeries && typeof parsed.librarySeries === "object" && !Array.isArray(parsed.librarySeries) ? parsed.librarySeries : {};
    const usedFolders = new Set();
    for (const [key, entry] of Object.entries(rawLibrary)) {
      // 目录名来自状态文件，必须重新校验：单个普通目录名、同盘（Windows 不分大小写）唯一，避免别名跨剧误清理。
      if (typeof key !== "string" || !key || !entry || typeof entry !== "object") continue;
      const folder = entry.folder;
      if (!isLibraryFolderName(folder)) continue;
      const folderKey = comparablePath(folder);
      if (usedFolders.has(folderKey)) {
        log(JSON.stringify({ event: "downloads_library_mapping_skipped", reason: "duplicate_folder" }));
        continue;
      }
      usedFolders.add(folderKey);
      // 旧状态里的 files/tvshow 可能被篡改；不再信任或载入为删除依据，实际受管清单以剧集目录内的磁盘清单为准。
      librarySeries.set(key, { folder, files: [], tvshow: false });
    }
    // 被过滤的原始任务不能随 load 快照悄悄消失：落盘前先把原始 tasks.json 原样隔离备份，再重写清洗后的状态。
    const skippedRawTasks = [];
    for (const rawTask of parsed.tasks) {
      if (!rawTask || typeof rawTask !== "object" || !rawTask.id || !Array.isArray(rawTask.episodes)) {
        if (rawTask && typeof rawTask === "object") skippedRawTasks.push({ taskId: String(rawTask.id || "").slice(0, 80), reason: "invalid_record" });
        continue;
      }
      if (!/^dl-[a-z0-9]+-[0-9a-f]{6}$/.test(String(rawTask.id))) {
        skippedRawTasks.push({ taskId: String(rawTask.id).slice(0, 80), reason: "invalid_task_id" });
        continue;
      }
      const task = rawTask;
      // tasks.json 是磁盘上的状态文件，不能无条件信任：目录/文件名必须落在 DATA_DIR 内，
      // 否则被篡改的状态可在 serveFile 读任意文件、或在 remove 时 rm 任意目录。
      const resolvedDir = typeof task.dir === "string" && task.dir ? path.resolve(dataRoot, task.dir) : "";
      if (!resolvedDir || !isSafeTaskDir(resolvedDir)) {
        log(JSON.stringify({ event: "downloads_state_task_skipped", taskId: String(task.id), reason: "invalid_dir" }));
        skippedRawTasks.push({ taskId: String(task.id), reason: "invalid_dir" });
        continue;
      }
      if (legacyTaskRecords.has(task)) {
        // 再次按该任务自身证据复核（迁移扫描与加载之间磁盘可能变化）；失败的任务不能被同父目录其它任务连带认领。
        if (typeof legacyTaskEvidence !== "function" || !legacyTaskEvidence(task, resolvedDir)) {
          log(JSON.stringify({ event: "downloads_state_task_skipped", taskId: String(task.id), reason: "legacy_dir_evidence_changed" }));
          skippedRawTasks.push({ taskId: String(task.id), reason: "legacy_dir_evidence_changed" });
          continue;
        }
        // 旧状态迁移：证据只够识别旧产物，不能证明目录由本服务独占，因此只能补“只读接管”标记；
        // 绝不把旧目录升级为可写/可递归删除的完整归属，避免伪造旧状态认领预置的用户目录。
        try {
          const dstat = await lstatOrNull(resolvedDir);
          if (!dstat || dstat.isSymbolicLink() || !dstat.isDirectory()) throw new Error("task_dir_not_plain_directory");
          const realParent = await fsp.realpath(path.dirname(resolvedDir));
          const realDir = await fsp.realpath(resolvedDir);
          if (!samePath(path.dirname(realDir), realParent)) throw new Error("task_dir_realpath_outside_root");
          // 已存在的完整归属/旧版只读标记（例如上次迁移写完标记但尚未持久化状态）原样保留，不降级也不覆盖。
          if (!(await lstatOrNull(path.join(realDir, DOWNLOAD_OWNER_MARKER))) &&
              !(await lstatOrNull(path.join(realDir, DOWNLOAD_LEGACY_MARKER)))) {
            await fsp.writeFile(path.join(realDir, DOWNLOAD_LEGACY_MARKER), DOWNLOAD_LEGACY_MARKER_TEXT, { flag: "wx", mode: 0o600 });
          }
        } catch (error) {
          log(JSON.stringify({ event: "downloads_owner_migration_skipped", taskId: String(task.id), reason: String((error && error.message) || error).slice(0, 120) }));
        }
      }
      const dirAccess = await taskDirAccess(resolvedDir);
      if (!dirAccess) {
        log(JSON.stringify({ event: "downloads_state_task_skipped", taskId: String(task.id), reason: "dir_not_owned" }));
        skippedRawTasks.push({ taskId: String(task.id), reason: "dir_not_owned" });
        continue;
      }
      task.legacyDir = dirAccess === "legacy";
      task.dir = resolvedDir;
      // 分集文件只允许是任务目录下的纯文件名（无分隔符、无 ..）。
      const cleanEpisodes = [];
      for (let position = 0; position < task.episodes.length; position += 1) {
        const ep = task.episodes[position];
        if (!ep || typeof ep !== "object") continue;
        if (!Number.isInteger(ep.index) || ep.index < 0) ep.index = position;
        const statusOk = ep.status === "pending" || ep.status === "running" || ep.status === "done" || ep.status === "failed";
        if (!statusOk) ep.status = "pending";
        if (typeof ep.file !== "string" || !isPlainFileName(ep.file)) {
          if (ep.status === "done" || ep.status === "failed") {
            // 已完成的条目指向非法路径：不能再对外提供，也不能参与合并。
            ep.status = "failed";
            ep.file = "";
            ep.bytes = 0;
            ep.error = "分集文件路径不合法，已忽略";
          } else {
            ep.file = String(ep.index + 1).padStart(3, "0") + "-" + safeName(ep.name, "ep" + (ep.index + 1)) + ".mp4";
          }
        }
        if (ep.error != null && typeof ep.error !== "string") ep.error = String(ep.error);
        cleanEpisodes.push(ep);
      }
      task.episodes = cleanEpisodes;
      if (!task.merged || typeof task.merged !== "object") {
        task.merged = { status: "none", file: "", bytes: 0, error: "", mode: "" };
      } else if (task.merged.status === "done" && !isPlainFileName(task.merged.file)) {
        task.merged = { status: "failed", file: "", bytes: 0, error: "合并文件路径不合法，已忽略" };
      } else if (task.merged.file && !isPlainFileName(task.merged.file)) {
        task.merged.file = "";
      }
      // NFO 所需元数据只保存清理后的文本/标签，旧任务缺少时留空，重新生成时按已知字段写。
      task.description = typeof task.description === "string" ? normalizeNfoText(task.description) : "";
      task.tags = normalizeNfoTags(task.tags);
      const rawLibraryState = task.library && typeof task.library === "object" ? task.library : {};
      const libraryStatus = ["none", "pending", "done", "failed", "disabled"].includes(rawLibraryState.status) ? rawLibraryState.status : "none";
      task.library = {
        status: libraryStatus,
        dir: libraryStatus === "done" && typeof rawLibraryState.dir === "string" && rawLibraryState.dir.length <= 1024 ? rawLibraryState.dir : "",
        episodes: Number.isFinite(Number(rawLibraryState.episodes)) ? Math.max(0, Math.floor(Number(rawLibraryState.episodes))) : 0,
        error: typeof rawLibraryState.error === "string" ? rawLibraryState.error.slice(0, 200) : "",
        mode: ["hardlink", "copy", "mixed", ""].includes(rawLibraryState.mode) ? rawLibraryState.mode : "",
        at: Number.isFinite(Number(rawLibraryState.at)) ? Math.max(0, Number(rawLibraryState.at)) : 0,
      };
      // 进程重启（含 OTA / 容器重建）时不可能还有任务在跑：标成「已中断」，可一键重试。
      if (task.status === "queued" || task.status === "running" || task.status === "merging") {
        task.status = "interrupted";
        task.error = "服务重启导致中断，可点「重试」继续";
        for (const ep of task.episodes) if (ep.status === "running") ep.status = "pending";
      }
      if (task.merged && task.merged.status === "running") {
        task.merged.status = "failed";
        task.merged.error = "合并被中断";
      }
      task._proc = null;
      task.canceled = false;
      tasks.set(task.id, task);
    }
    // 恢复时修复上次崩溃或关闭自动 NFO 留下的「已完成但待生成」：开启则幂等补做，关闭则明确标为仅手动。
    const recoverKeys = new Set();
    const hasDoneEpisode = (task) => (task.episodes || []).some((ep) => ep && ep.status === "done" && ep.file);
    for (const task of tasks.values()) {
      if (task.library.status !== "pending" || !hasDoneEpisode(task)) continue;
      if (!nfoEnabled) {
        task.library = { status: "disabled", dir: "", episodes: 0, error: "", mode: "", at: 0 };
      } else {
        recoverKeys.add(seriesKeyOf(task.source, task.seriesId || task.id));
      }
    }
    for (const key of recoverKeys) {
      try { await reconcileSeriesLibrary(key); }
      catch (error) {
        log(JSON.stringify({ event: "downloads_library_recover_failed", message: String((error && error.message) || error).slice(0, 200) }));
        for (const task of tasks.values()) {
          if (seriesKeyOf(task.source, task.seriesId || task.id) === key && task.library.status === "pending") {
            task.library = { status: "failed", dir: "", episodes: 0, error: "生成媒体库 NFO 失败，请检查数据目录写入权限与磁盘空间", mode: "", at: Date.now() };
          }
        }
      }
    }
    if (skippedRawTasks.length) {
      const backup = stateFile + ".skipped-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex") + ".json";
      try {
        await fsp.writeFile(backup, raw, { flag: "wx", mode: 0o600 });
      } catch (error) {
        // 没有成功保全原始快照就绝不覆盖 tasks.json；下次调用会重试加载。
        reportSaveError("backup_skipped", error);
        throw error;
      }
      log(JSON.stringify({ event: "downloads_state_skipped_backup", backup, count: skippedRawTasks.length, reasons: Array.from(new Set(skippedRawTasks.map((item) => item.reason))) }));
    }
    await persistApi("load");
    loaded = true;
  }

  function withAuth(url) {
    if (!token) return url;
    if (/[?&]at=/.test(url)) return url;
    return url + (url.indexOf("?") === -1 ? "?" : "&") + "at=" + encodeURIComponent(token);
  }

  function proxyUrlFor(task, episode) {
    return catalog.play(task.source, {
      flag: task.lineFlag || "flag",
      id: episode.epId,
    });
  }

  function makeGuard(task, runToken) {
    let rejectSignal;
    const signal = new Promise((_resolve, reject) => { rejectSignal = reject; });
    // 没有 wait 方时也先挂一个处理函数，避免取消时产生未处理拒绝。
    signal.catch(() => {});
    const guard = {
      canceled: false,
      signal,
      cancel() {
        if (guard.canceled) return;
        guard.canceled = true;
        rejectSignal(canceledError());
      },
      check() {
        if (task._runToken !== runToken || guard.canceled || task.canceled) throw canceledError();
      },
    };
    return guard;
  }

  function whileRunning(task, runToken, promise) {
    const guard = task._guard;
    if (task._runToken !== runToken || !guard) return Promise.reject(canceledError());
    if (guard.canceled || task.canceled) return Promise.reject(canceledError());
    return Promise.race([Promise.resolve(promise), guard.signal]);
  }

  function trackChild(task, child) {
    let resolveExit;
    const exit = new Promise((resolve) => { resolveExit = resolve; });
    let exited = false;
    const markExit = () => {
      if (exited) return;
      exited = true;
      if (task._proc === child) {
        task._proc = null;
        task._procExit = null;
      }
      resolveExit();
    };
    if (child && typeof child.once === "function") {
      child.once("exit", markExit);
      child.once("close", markExit);
      child.once("error", markExit);
    }
    task._proc = child;
    task._procExit = exit;
    return {
      exit,
      // 仅在子进程真的结束（exit/close/error）时才清空句柄；release 供已知已结束的路径调用。
      release: markExit,
    };
  }

  // 取消时先终止并等待子进程真正退出，避免旧进程还在写目录时新 run 已启动。
  async function stopChild(task) {
    const child = task._proc;
    const exit = task._procExit;
    if (!child) return;
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    if (!exit) return;
    let finished = false;
    let timer = null;
    await new Promise((resolve) => {
      const done = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      exit.then(done);
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        // SIGKILL 后再等进程真实退出；极少数不可杀状态 1s 后兜底。
        timer = setTimeout(done, 1000);
        if (timer.unref) timer.unref();
      }, 2000);
      if (timer.unref) timer.unref();
    });
  }

  function runFfmpeg(task, runToken, args, onProgress, options = {}) {
    const label = options.label || "ffmpeg";
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : ffmpegTimeoutMs;
    const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 0;
    const watchFile = options.watchFile || "";
    return new Promise((resolve, reject) => {
      const guard = task._guard;
      if (task._runToken !== runToken || task.canceled || (guard && guard.canceled)) {
        reject(canceledError());
        return;
      }
      let child;
      try {
        child = spawnProcess(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", ...args], {
          windowsHide: true,
        });
      } catch (error) {
        reject(new Error("无法启动 ffmpeg：" + String((error && error.message) || error)));
        return;
      }
      const tracker = trackChild(task, child);
      let settled = false;
      let stderr = "";
      let stdout = "";
      let timer = null;
      let poller = null;
      let checking = false;
      const clearTimers = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (poller) {
          clearInterval(poller);
          poller = null;
        }
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (error) reject(error);
        else resolve(value);
      };
      // 超时/超限/磁盘不足：先杀子进程，等它真正退出（最多 2s）再 reject，避免调用方清理临时文件时旧进程还在写盘。
      let abortError = null;
      const abort = (error) => {
        if (settled || abortError) return;
        // 记住中止原因：子进程被 SIGKILL 后 close 事件先于 tracker.exit 的 then 到达，必须用这个原因 reject，
        // 否则调用方只能看到笼统的「ffmpeg 处理失败（SIGKILL）」，丢失超时/超限/磁盘不足的可操作提示。
        abortError = error;
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        let graceTimer = setTimeout(() => finish(error), 2000);
        if (graceTimer.unref) graceTimer.unref();
        tracker.exit.then(() => {
          clearTimeout(graceTimer);
          finish(error);
        });
      };
      const checkLimits = async () => {
        if (settled || checking) return;
        checking = true;
        try {
          if (maxBytes > 0 && watchFile) {
            const stat = await fsp.stat(watchFile).catch(() => null);
            if (stat && stat.size > maxBytes) {
              abort(new Error(label + "输出超过大小上限（" + Math.round(maxBytes / MB) + " MB），已中止并清理临时文件"));
              return;
            }
          }
          if (minFreeBytes > 0) {
            const free = await freeBytes(task.dir || dataRoot);
            if (free !== null && free < minFreeBytes) {
              abort(new Error(label + "中止：数据卷剩余空间不足（低于 " + Math.round(minFreeBytes / MB) + " MB 安全余量），已清理临时文件"));
            }
          }
        } finally {
          checking = false;
        }
      };
      timer = setTimeout(() => {
        const shown = timeoutMs >= 1000 ? Math.round(timeoutMs / 1000) + " 秒" : Math.round(timeoutMs) + " 毫秒";
        abort(new Error(label + "超时（超过 " + shown + "），已终止并清理临时文件"));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      poller = setInterval(() => {
        void checkLimits();
      }, ffmpegPollMs);
      if (poller.unref) poller.unref();
      void checkLimits();
      child.stdout.on("data", (data) => {
        stdout += data.toString("utf8");
        if (stdout.length > 16000) stdout = stdout.slice(-16000);
        const lines = stdout.split(/\r?\n/);
        const values = {};
        for (const line of lines) {
          const at = line.indexOf("=");
          if (at > 0) values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
        }
        if (onProgress) onProgress(values);
      });
      child.stderr.on("data", (data) => {
        stderr += data.toString("utf8");
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      child.on("error", (error) => {
        tracker.release();
        clearTimers();
        if (abortError) {
          finish(abortError);
          return;
        }
        if (error && error.code === "ENOENT") finish(new Error("未找到 ffmpeg：第三方源下载、VVC 转码与合并需要 ffmpeg（部署镜像已内置）"));
        else finish(new Error("ffmpeg 启动失败：" + String((error && error.message) || error)));
      });
      child.on("close", (code, signal) => {
        tracker.release();
        clearTimers();
        if (settled) return;
        if (abortError) {
          finish(abortError);
          return;
        }
        if (task._runToken !== runToken) {
          finish(canceledError());
          return;
        }
        if (task.canceled || (guard && guard.canceled)) {
          finish(canceledError());
          return;
        }
        if (code === 0) {
          finish(null, { stderr });
          return;
        }
        const tail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ").slice(0, 300);
        finish(new Error("ffmpeg 处理失败（" + (signal || "退出码 " + code) + "）" + (tail ? "：" + tail : "")));
      });
    });
  }
  // ffprobe：确认「下载下来的到底是什么编码」。红果同一部剧的不同分集可能混 HEVC 与 H.266(VVC)，
  // 而 VVC 文件多数播放器放不了，也绝对不能和别的编码 concat 在一起。
  const ffprobe =
    process.env.FFPROBE_PATH ||
    (path.isAbsolute(ffmpeg)
      ? path.join(path.dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe")
      : "ffprobe");

  function runProbe(file, task = null, runToken = null) {
    return new Promise((resolve) => {
      const guard = task && task._guard;
      if (task && (task._runToken !== runToken || task.canceled || (guard && guard.canceled))) {
        resolve(null);
        return;
      }
      let child;
      try {
        child = spawnProcess(ffprobe, ["-v", "error", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,sample_aspect_ratio,channels,sample_rate", "-of", "json", file], { windowsHide: true });
      } catch {
        resolve(null);
        return;
      }
      if (task) trackChild(task, child);
      let out = "";
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        try { child.kill(); } catch { /* already exited */ }
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 15000);
      if (timer.unref) timer.unref();
      child.stdout.on("data", (data) => {
        out += data.toString("utf8");
        if (out.length > 262144) out = out.slice(-262144);
      });
      child.on("error", () => { clearTimeout(timer); finish(null); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) { finish(null); return; }
        try {
          const parsed = JSON.parse(out);
          const streams = parsed.streams || [];
          const video = streams.find((item) => item.codec_type === "video") || {};
          const audio = streams.find((item) => item.codec_type === "audio") || {};
          const duration = Number(parsed.format && parsed.format.duration) || 0;
          const size = Number(parsed.format && parsed.format.size) || 0;
          // 合并快路径（-c copy）的完整签名：视频编码/分辨率/像素格式/帧率/采样宽高比 + 音频编码/声道/采样率。
          // 任何一项不同都可能产出坏文件；缺字段时保持空值，兼容旧 fake ffprobe。
          const fps = parseFps(video);
          finish({
            codec: String(video.codec_name || "").toLowerCase(),
            width: Number(video.width) || 0,
            height: Number(video.height) || 0,
            pixFmt: String(video.pix_fmt || "").toLowerCase(),
            fps,
            sar: String(video.sample_aspect_ratio || "").trim(),
            audioCodec: String(audio.codec_name || "").toLowerCase(),
            audioChannels: Number(audio.channels) || 0,
            audioSampleRate: Number(audio.sample_rate) || 0,
            duration,
            size,
          });
        } catch {
          finish(null);
        }
      });
    });
  }

  async function probeEpisode(task, episode, runToken) {
    const meta = await whileRunning(task, runToken, runProbe(path.join(task.dir, episode.file), task, runToken));
    if (task._runToken !== runToken) throw canceledError();
    task._guard.check();
    if (!meta) return null;
    episode.meta = meta;
    episode.codec = meta.codec;
    episode.width = meta.width;
    episode.height = meta.height;
    episode.duration = Math.round(meta.duration * 1000) / 1000;
    return meta;
  }

  async function downloadBuiltin(task, episode, runToken) {
    const guard = task._guard;
    guard.check();
    await assertOwnedTaskDir(task.dir);
    const file = episode.file ? path.join(task.dir, episode.file) : "";
    if (!file) throw new Error("分集文件名缺失");
    // 临时分片按 task id + 本次 runToken 隔离，旧进程/并发任务绝不共用同一个 .part。
    const tmp = file + "." + task.id + "." + runToken + ".part";
    let stream = episodeCache && await episodeCache.open(episode.epId, task.quality || "auto", { allowVvc: true }).catch(() => null);
    let wanted = task.quality || "auto";
    const open = (quality, fresh) =>
      withTimeout(
        provider.stream(episode.epId, fresh ? { quality, track: false, fresh: true } : { quality, track: false }),
        30000,
        "取流超时"
      );
    try {
      if (!stream) stream = await whileRunning(task, runToken, open(wanted, false));
      guard.check();
    } catch (error) {
      if ((error && error.canceled) || task.canceled || guard.canceled) throw canceledError();
      guard.check();
      if (wanted !== "compat") {
        // 指定档位拿不到（该集没这档 / 上游风控）：退到官网明文 360P，至少能下下来。
        stream = await whileRunning(task, runToken, open("compat", false));
        guard.check();
        episode.fallback = "该集没有「" + wanted + "」档，已下载 360P 兼容版（H.264）";
        wanted = "compat";
      } else {
        // 上游取址偶发空响应：换新签名重试一次（与播放链路的容错一致）。
        stream = await whileRunning(task, runToken, open("compat", true));
        guard.check();
      }
    }
    guard.check();
    episode.quality = wanted;
    episode.codec = String(stream.codec || "").toLowerCase();
    episode.channel = stream.channel || "";
    const total = Number(stream.total) || 0;
    if (!total) throw new Error("上游没有返回分集长度");
    episode.total = total;
    // CDN 偶发断连不应让整集失败。重试同一分块；持续失败时重取地址，
    // 但只有长度和编码都一致才允许接着拼接，避免混入另一份媒体。
    const readChunk = async (start, end, options) => {
      for (let attempt = 0; ; attempt += 1) {
        guard.check();
        try {
          return await whileRunning(task, runToken, withTimeout(stream.chunk(start, end, options), 30000, "分块读取超时"));
        } catch (error) {
          if ((error && error.canceled) || task.canceled || guard.canceled) throw canceledError();
          if (attempt >= 2 || !RETRYABLE_MEDIA_READ.test(String((error && error.message) || error))) throw error;
          await whileRunning(task, runToken, new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1))));
          guard.check();
          if (attempt === 1 && typeof provider.invalidate === "function") {
            try {
              provider.invalidate(episode.epId);
              const fresh = await whileRunning(task, runToken, open(wanted, true));
              if (Number(fresh.total) === total && String(fresh.codec || "").toLowerCase() === episode.codec) {
                stream = fresh;
                episode.channel = fresh.channel || episode.channel;
              }
            } catch (refreshError) {
              if ((refreshError && refreshError.canceled) || task.canceled || guard.canceled) throw canceledError();
              // 新地址暂时取不到时，最后一次仍尝试原地址。
            }
          }
        }
      }
    };
    if (episode.codec === "vvc") {
      let staged = null;
      const output = tmp + ".mp4";
      try {
        const free = await freeBytes(task.dir);
        if (free !== null && free < minFreeBytes + total) throw new Error("数据卷剩余空间不足，无法转码该集");
        const stageAbort = new AbortController();
        guard.signal.catch(() => stageAbort.abort());
        staged = await whileRunning(task, runToken, stageVvcInput({ ...stream, chunk: readChunk }, stageAbort.signal));
        guard.check();
        await runFfmpeg(task, runToken, [
          ...h264Args(staged), "-movflags", "+faststart", output,
        ], (values) => {
          const size = Number(values.total_size) || 0;
          if (size > 0) episode.bytes = size;
          task.updatedAt = Date.now();
          scheduleSave();
        }, { label: "VVC 分集转码", timeoutMs: ffmpegTimeoutMs, maxBytes: maxEpisodeBytes, watchFile: output });
        guard.check();
        const stat = await fsp.stat(output).catch(() => null);
        if (!stat || !stat.size) throw new Error("VVC 分集转码结果为空");
        if (stat.size > maxEpisodeBytes) throw new Error("VVC 分集转码结果超过单集大小上限");
        await assertOwnedTaskDir(task.dir);
        await fsp.rm(file, { force: true }).catch(() => {});
        guard.check();
        await fsp.rename(output, file);
        episode.bytes = stat.size;
        episode.total = stat.size;
        episode.fallback = "已将 H.266/VVC 转码为 H.264 MP4";
        await probeEpisode(task, episode, runToken);
        return;
      } finally {
        await fsp.rm(output, { force: true }).catch(() => {});
        if (staged) await dropStage(staged.dir);
      }
    }
    let handle = await fsp.open(tmp, "w");
    try {
      guard.check();
      let offset = 0;
      while (offset < total) {
        guard.check();
        const end = Math.min(offset + CHUNK - 1, total - 1);
        const chunk = Buffer.from(await readChunk(offset, end));
        guard.check();
        const want = end - offset + 1;
        if (chunk.length !== want) throw new Error("分块长度不一致（" + chunk.length + "/" + want + "）");
        if (offset === 0) {
          const probe = probeMp4Head(chunk);
          if (!probe.ok) throw new Error("首块不是 MP4（" + (probe.reason || probe.box || "unknown") + "）");
        }
        await handle.write(chunk, 0, chunk.length, offset);
        guard.check();
        offset += chunk.length;
        episode.bytes = offset;
        task.updatedAt = Date.now();
        scheduleSave();
      }
      guard.check();
      await handle.sync();
      guard.check();
      await handle.close();
      handle = null;
      guard.check();
      await assertOwnedTaskDir(task.dir);
      await fsp.rm(file, { force: true }).catch(() => {});
      guard.check();
      await fsp.rename(tmp, file);
      guard.check();
      episode.bytes = total;
      episode.total = total;
      await probeEpisode(task, episode, runToken);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function downloadJs(task, episode, runToken) {
    const guard = task._guard;
    guard.check();
    await assertOwnedTaskDir(task.dir);
    const play = await whileRunning(task, runToken, withTimeout(proxyUrlFor(task, episode), 60000, "解析播放地址超时"));
    guard.check();
    const type = String((play && play.type) || "");
    let url = String((play && play.url) || "");
    if (!url) throw new Error("源没有返回播放地址");
    if (type !== "mp4" && type !== "hls") throw new Error("该源返回的地址格式不支持下载（" + (type || "unknown") + "）");
    if (url.startsWith("/")) url = selfBase + url;
    // 安全：只允许本站媒体代理地址。既不能把本站访问令牌（?at=）拼到第三方地址上，也不允许 ffmpeg 读取 file/concat 等本地协议。
    const selfPrefix = String(selfBase).replace(/\/+$/, "") + "/";
    if (!url.startsWith(selfPrefix)) throw new Error("下载地址必须走本站媒体代理（已拒绝非本站地址）");
    url = withAuth(url);
    const file = path.join(task.dir, episode.file);
    const tmp = file + "." + task.id + "." + runToken + ".part.mp4";
    try {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      guard.check();
      // 开始前先看数据卷余量，不足安全余量直接失败，不启动 ffmpeg。
      const free = await freeBytes(task.dir);
      if (free !== null && free < minFreeBytes) {
        throw new Error("数据卷剩余空间不足（低于 " + Math.round(minFreeBytes / MB) + " MB 安全余量），无法下载");
      }
      guard.check();
      await runFfmpeg(task, runToken, [
        "-protocol_whitelist", "http,https,tls,tcp,crypto",
        "-i", url, "-c", "copy", "-movflags", "+faststart", tmp,
      ], (values) => {
        const size = Number(values.total_size) || 0;
        if (size > 0) episode.bytes = size;
        task.updatedAt = Date.now();
        scheduleSave();
      }, { label: "第三方源下载", timeoutMs: ffmpegTimeoutMs, maxBytes: maxEpisodeBytes, watchFile: tmp });
      guard.check();
      const stat = await fsp.stat(tmp).catch(() => null);
      guard.check();
      if (!stat || !stat.size) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw new Error("下载结果为空（源地址可能已失效）");
      }
      if (stat.size > maxEpisodeBytes) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw new Error("第三方源下载结果超过单集大小上限（" + Math.round(maxEpisodeBytes / MB) + " MB），已丢弃");
      }
      guard.check();
      await assertOwnedTaskDir(task.dir);
      await fsp.rm(file, { force: true }).catch(() => {});
      guard.check();
      await fsp.rename(tmp, file);
      guard.check();
      episode.bytes = stat.size;
      episode.total = stat.size;
      await probeEpisode(task, episode, runToken);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  // 合并成品命名：优先沿用「剧名.mp4」（兼容既有任务与测试），但只要会撞上任何分集文件、
  // 同目录其它任务的合并成品或磁盘上已有的陌生文件，就改用带 task id 的独立文件名，绝不覆盖分集或别的任务成果。
  function pickMergeOutput(task) {
    const dir = task.dir;
    const base = safeName(task.title, "merged");
    const taken = new Set();
    for (const other of tasks.values()) {
      if (other === task) continue;
      if (!other.dir || path.resolve(other.dir) !== path.resolve(dir)) continue;
      if (other.merged && other.merged.file) taken.add(path.basename(String(other.merged.file)).toLowerCase());
      for (const ep of other.episodes || []) if (ep && ep.file) taken.add(path.basename(String(ep.file)).toLowerCase());
    }
    for (const ep of task.episodes || []) if (ep && ep.file) taken.add(path.basename(String(ep.file)).toLowerCase());
    // 自己上一次的合并成品允许被新成品替换（重试/重新合并）；其它已存在文件一律避开。
    const own = task.merged && task.merged.file ? path.basename(String(task.merged.file)).toLowerCase() : "";
    const candidates = [base + ".mp4", base + "-merged-" + task.id + ".mp4"];
    for (let i = 2; i < 1000; i += 1) candidates.push(base + "-merged-" + task.id + "-" + i + ".mp4");
    for (const name of candidates) {
      const lower = name.toLowerCase();
      if (taken.has(lower)) continue;
      if (lower !== own && fs.existsSync(path.join(dir, name))) continue;
      return path.join(dir, name);
    }
    return path.join(dir, base + "-merged-" + task.id + "-" + Date.now() + ".mp4");
  }


  async function merge(task, runToken) {
    const guard = task._guard;
    guard.check();
    await assertOwnedTaskDir(task.dir);
    // 合并顺序必须按分集序号，不能按追加顺序（issue #20 引入追加后可能乱序）。
    const done = task.episodes
      .filter((ep) => ep.status === "done" && ep.file)
      .sort((a, b) => a.index - b.index);
    if (done.length < 2) return;
    // 临时清单与输出分片按 task id + runToken 隔离，取消/重试不会与旧进程共用文件。
    const listFile = path.join(task.dir, ".concat-" + task.id + "-" + runToken + ".txt");
    const out = pickMergeOutput(task);
    const tmp = out + "." + task.id + "." + runToken + ".part.mp4";
    let renamedOut = false;
    // compat 归一化中间文件（每集一个），无论成功/失败/取消都在 finally 清理。
    const normFiles = [];
    try {
      // 合并前强制重新 probe 每一集（不能信任旧 meta）：缺失、探测失败、零时长或编码/分辨率不一致都不得合并。
      for (const ep of done) {
        guard.check();
        const meta = await whileRunning(task, runToken, runProbe(path.join(task.dir, ep.file), task, runToken));
        guard.check();
        if (!meta || !meta.codec || !(Number(meta.duration) > 0)) {
          const why = !meta ? "探测失败或无法解析" : (!meta.codec ? "缺少视频编码信息" : "时长无效（" + meta.duration + "s）");
          throw new Error("合并前探测未通过：第 " + (ep.index + 1) + " 集" + why + "，未合并（已保留每集文件）");
        }
        ep.meta = meta;
        ep.codec = meta.codec;
        ep.width = meta.width;
        ep.height = meta.height;
        ep.duration = Math.round(meta.duration * 1000) / 1000;
      }
      // 快路径（-c copy）要求完整媒体签名一致：编码/分辨率/像素格式/帧率/SAR/音频参数。
      // 任一不同都走 compat 归一化（libx264 yuv420p + AAC 48k stereo）再 concat，绝不直接 copy 混合流（issue #47）。
      const sigs = new Set(done.map((ep) => mediaSignature(ep.meta)));
      const compat = sigs.size > 1;
      if (compat && !mergeCompat) {
        task.merged = {
          status: "skipped",
          file: "",
          bytes: 0,
          error: "分集编码/分辨率/音频参数不一致（" + Array.from(sigs).join("、") + "），已保留每集文件、未合并",
          mode: "",
        };
        task.updatedAt = Date.now();
        await persistBackground("merge_skipped");
        return;
      }
      const target = compat ? compatTarget(done.map((ep) => ep.meta)) : null;
      // 合并会再写一份与分集合计等大的成品：先按各集实际大小估算，磁盘不够就不启动 ffmpeg，避免写到一半把卷写满。
      let inputBytes = 0;
      for (const ep of done) {
        const inputStat = await fsp.stat(path.join(task.dir, ep.file)).catch(() => null);
        if (inputStat) inputBytes += inputStat.size;
      }
      const maxMergeBytes = maxMergeBytesEnv > 0 ? maxMergeBytesEnv : maxEpisodeBytes * done.length;
      if (inputBytes > maxMergeBytes) {
        throw new Error("合并输出预计超过大小上限（" + Math.round(maxMergeBytes / MB) + " MB），未合并（已保留每集文件）");
      }
      const free = await freeBytes(task.dir);
      // copy 只需成品一份；compat 峰值 ≈ 原分集 + 归一化中间文件 + 最终合并文件，按约 3.2 倍输入保守估算。
      const estimated = compat ? inputBytes + Math.ceil(inputBytes * 2.2) : Math.ceil(inputBytes * 1.05);
      if (free !== null && free < estimated + minFreeBytes) {
        throw new Error(
          "磁盘剩余空间不足，无法合并（预计需要 " + Math.round((estimated + minFreeBytes) / MB) + " MB，剩余 " + Math.round(free / MB) + " MB），已保留每集文件"
        );
      }
      guard.check();
      task.status = "merging";
      task.merged = { status: "running", file: "", bytes: 0, error: "", mode: compat ? "compat" : "copy" };
      task.updatedAt = Date.now();
      await persistBackground("merge_start");
      guard.check();
      let listInputs = done;
      if (compat) {
        // 逐集归一化，避免 2000 集单次 filter_complex 的 argv/内存爆炸；统一分辨率/帧率/像素格式/SAR，音频统一 AAC 48k 双声道，无音轨补静音。
        let normBytes = 0;
        for (let i = 0; i < done.length; i++) {
          guard.check();
          const ep = done[i];
          const normFile = path.join(task.dir, ".norm-" + task.id + "-" + runToken + "-" + i + ".mp4");
          normFiles.push(normFile);
          await fsp.rm(normFile, { force: true }).catch(() => {});
          guard.check();
          const src = path.join(task.dir, ep.file);
          const hasAudio = !!ep.meta.audioCodec;
          const args = ["-i", src];
          if (!hasAudio) args.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo");
          args.push("-map", "0:v:0", "-map", hasAudio ? "0:a:0" : "1:a:0", "-sn", "-dn");
          args.push("-vf", target.vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p");
          args.push("-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2");
          if (!hasAudio) args.push("-shortest");
          args.push("-movflags", "+faststart", normFile);
          await runFfmpeg(task, runToken, args, () => {}, {
            label: "合并归一化（第 " + (ep.index + 1) + " 集）",
            timeoutMs: mergeTimeoutMs,
            maxBytes: maxMergeBytes,
            watchFile: normFile,
          });
          guard.check();
          const normStat = await fsp.stat(normFile).catch(() => null);
          if (!normStat || !normStat.size) throw new Error("合并归一化结果为空（第 " + (ep.index + 1) + " 集），已保留每集文件");
          normBytes += normStat.size;
          if (normBytes > maxMergeBytes) {
            throw new Error("归一化后总体积超过大小上限（" + Math.round(maxMergeBytes / MB) + " MB），未合并（已保留每集文件）");
          }
          if (task._runToken === runToken) {
            task.merged.bytes = normBytes;
            task.updatedAt = Date.now();
            scheduleSave();
          }
        }
        guard.check();
        listInputs = normFiles;
      }
      const lines = listInputs.map((item) => {
        const abs = compat ? item : path.join(task.dir, item.file);
        return "file '" + abs.replace(/'/g, "'\\''") + "'";
      });
      await fsp.writeFile(listFile, lines.join("\n") + "\n");
      guard.check();
      await fsp.rm(tmp, { force: true }).catch(() => {});
      guard.check();
      await runFfmpeg(task, runToken, ["-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", "-movflags", "+faststart", tmp], (values) => {
        const size = Number(values.total_size) || 0;
        if (size > 0 && task._runToken === runToken) {
          task.merged.bytes = size;
          task.updatedAt = Date.now();
          scheduleSave();
        }
      }, { label: "合并", timeoutMs: mergeTimeoutMs, maxBytes: maxMergeBytes, watchFile: tmp });
      guard.check();
      const stat = await fsp.stat(tmp).catch(() => null);
      guard.check();
      if (!stat || !stat.size) throw new Error("合并结果为空");
      if (stat.size > maxMergeBytes) throw new Error("合并结果超过大小上限（" + Math.round(maxMergeBytes / MB) + " MB），已丢弃");
      guard.check();
      await assertOwnedTaskDir(task.dir);
      await fsp.rm(out, { force: true }).catch(() => {});
      guard.check();
      await fsp.rename(tmp, out);
      renamedOut = true;
      guard.check();
      // 合并后校验：probe 失败、零时长或明显短于分集合计（ffmpeg 退出码 0 的静默截断）都标失败，绝不 done。
      const mergedMeta = await whileRunning(task, runToken, runProbe(out, task, runToken));
      guard.check();
      if (!mergedMeta || !mergedMeta.codec || !(Number(mergedMeta.duration) > 0)) {
        throw new Error("合并校验未通过：合并后探测失败或时长为 0（已保留每集文件）");
      }
      const expected = done.reduce((sum, ep) => sum + (Number(ep.duration) || 0), 0);
      if (!(expected > 0)) throw new Error("合并校验未通过：分集总时长无效（已保留每集文件）");
      const tolerance = Math.max(2, expected * 0.02);
      if (mergedMeta.duration < expected - tolerance) {
        throw new Error(
          "合并校验未通过：合并后 " + mergedMeta.duration.toFixed(1) + "s，分集合计约 " + expected.toFixed(1) + "s（已保留每集文件）"
        );
      }
      task.merged = {
        status: "done",
        file: path.basename(out),
        bytes: stat.size,
        error: "",
        codec: mergedMeta.codec,
        duration: Math.round(mergedMeta.duration * 1000) / 1000,
        mode: compat ? "compat" : "copy",
      };
      task.updatedAt = Date.now();
    } catch (error) {
      const canceled = !!(error && error.canceled) || guard.canceled || task.canceled || task._runToken !== runToken;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (renamedOut && task._runToken === runToken) await fsp.rm(out, { force: true }).catch(() => {});
      if (task._runToken === runToken) {
        if (canceled) {
          task.merged = { status: "canceled", file: "", bytes: 0, error: "已取消", mode: "" };
          task.updatedAt = Date.now();
          throw (error && error.canceled) ? error : canceledError();
        }
        task.merged = { status: "failed", file: "", bytes: 0, error: String((error && error.message) || error).slice(0, 300), mode: "" };
        task.updatedAt = Date.now();
      } else if (error && error.canceled) {
        throw error;
      }
    } finally {
      for (const normFile of normFiles) await fsp.rm(normFile, { force: true }).catch(() => {});
      await fsp.rm(listFile, { force: true }).catch(() => {});
    }
  }

  function runTask(task) {
    // 只有仍排队且未取消的任务才真正开始；pump 的微任务与同步 cancel 之间有竞态。
    if (task.status !== "queued") return Promise.resolve();
    const runToken = crypto.randomBytes(6).toString("hex");
    const guard = makeGuard(task, runToken);
    let resolveRunDone;
    const runDone = new Promise((resolve) => { resolveRunDone = resolve; });
    task._runToken = runToken;
    task._guard = guard;
    task._runDone = runDone;
    task.canceled = false;
    task.status = "running";
    task.updatedAt = Date.now();
    return (async () => {
      try {
        await persistBackground("run_start");
        // 用「取下一个 pending」而不是 for..of：追加分集时数组会变长并重排，迭代器会漏项。
        for (;;) {
          guard.check();
          const episode = task.episodes.find((item) => item.status === "pending");
          if (!episode) break;
          episode.status = "running";
          episode.error = "";
          task.updatedAt = Date.now();
          scheduleSave();
          try {
            if (task.builtin) await downloadBuiltin(task, episode, runToken);
            else await downloadJs(task, episode, runToken);
            guard.check();
            episode.status = "done";
            episode.error = "";
          } catch (error) {
            const canceled = !!(error && error.canceled) || task._runToken !== runToken || guard.canceled || task.canceled;
            if (canceled) {
              if (task._runToken === runToken) {
                episode.status = "pending";
                episode.bytes = 0;
                episode.error = "";
              }
              throw (error && error.canceled) ? error : canceledError();
            }
            guard.check();
            episode.status = "failed";
            episode.bytes = 0;
            episode.error = String((error && error.message) || error).slice(0, 300);
            log(JSON.stringify({ event: "download_episode_failed", taskId: task.id, index: episode.index, message: episode.error }));
          }
          guard.check();
          task.updatedAt = Date.now();
          await persistBackground("episode");
        }
        guard.check();
        const doneCount = task.episodes.filter((ep) => ep.status === "done").length;
        if (task.merge && doneCount >= 2) await merge(task, runToken);
        guard.check();
        const stat = statusOfTask(task);
        task.status = stat.done > 0 ? "done" : "failed";
        if (stat.done === 0) task.error = "全部分集下载失败";
        else if (stat.failed > 0) task.error = stat.failed + " 集下载失败（可重试）";
        else task.error = "";
        if (task.merged && task.merged.status === "failed") {
          task.error = (task.error ? task.error + "；" : "") + "合并失败：" + task.merged.error;
        }
        task.updatedAt = Date.now();
      } catch (error) {
        const canceled = !!(error && error.canceled) || guard.canceled || task.canceled;
        if (canceled) {
          guard.cancel();
          // 无论是否已收到 close，都先终止并等待子进程真正退出，避免旧进程留在后台写文件。
          // 只有当前 run 才能动 task._proc，旧 run 的 catch 绝不能误杀新 run 的子进程。
          if (task._runToken === runToken) await stopChild(task);
          if (task._runToken === runToken) {
            task.status = "canceled";
            task.error = "已取消";
            for (const ep of task.episodes) {
              if (ep.status === "running") {
                ep.status = "pending";
                ep.bytes = 0;
                ep.error = "";
              }
            }
            task.updatedAt = Date.now();
          }
        } else if (task._runToken === runToken) {
          task.status = "failed";
          task.error = String((error && error.message) || error).slice(0, 300);
          task.updatedAt = Date.now();
        }
      } finally {
        if (task._runToken === runToken) {
          // 只清理本次 run 的句柄；取消后立即 retry 的新 token/guard/runDone 绝不会被旧 finally 误清。
          task._proc = null;
          task._procExit = null;
          task.canceled = false;
          task._runToken = null;
          task._guard = null;
          // 所有分集/合并处理已落定：按开关生成或刷新媒体库 NFO。生成失败只标记 library failed，不回滚下载结果。
          try { await generateLibrary(task); } catch (error) { log(JSON.stringify({ event: "download_library_error", taskId: task.id, message: String((error && error.message) || error).slice(0, 200) })); }
          task.updatedAt = Date.now();
          await persistBackground("run_finish");
        }
        if (task._runDone === runDone) task._runDone = null;
        resolveRunDone();
      }
    })();
  }

  function pump() {
    while (running < concurrency) {
      const task = queue.shift();
      if (!task) return;
      if (task.status !== "queued") continue;
      running += 1;
      Promise.resolve()
        .then(() => runTask(task))
        .catch((error) => {
          log(JSON.stringify({ event: "download_task_error", taskId: task.id, message: String((error && error.message) || error).slice(0, 300) }));
        })
        .finally(() => {
          running -= 1;
          pump();
        });
    }
  }

  async function create(body) {
    const source = String((body && body.source) || "").trim();
    const seriesId = String((body && (body.id || body.seriesId)) || "").trim();
    // 在第一个 await 之前同步占下 series key 的锁：并发 create 只能串行进入。
    const key = seriesKeyOf(source, seriesId);
    return withSeriesLock(key, () => createLocked(body, source, seriesId, key));
  }

  async function createLocked(body, source, seriesId, key) {
    await load();
    if (!seriesId) throw fail("BAD_INPUT", "缺少剧 id");
    const detail = await catalog.detail(source, seriesId);
    if (!detail.episodes || !detail.episodes.length) throw fail("NOT_FOUND", "这部剧没有可下载的分集");
    const builtin = !!detail.builtin;
    const quality = builtin ? String((body && body.quality) || "auto") : "auto";
    if (builtin && !["auto", "1080p", "720p", "540p", "480p", "360p", "compat"].includes(quality)) {
      throw fail("BAD_INPUT", "清晰度参数无效");
    }
    let indexes;
    if (body && body.mode === "episodes" && Array.isArray(body.episodes)) {
      const set = new Set();
      for (const value of body.episodes) {
        const index = Math.floor(Number(value));
        if (!Number.isInteger(index) || index < 0 || index >= detail.episodes.length) {
          throw fail("BAD_INPUT", "分集序号超出范围");
        }
        set.add(index);
      }
      indexes = Array.from(set).sort((a, b) => a - b);
      if (!indexes.length) throw fail("BAD_INPUT", "请选择要下载的分集");
    } else {
      indexes = detail.episodes.map((_, index) => index);
    }
    // 上限只约束本次实际要下载的分集；不能拿整部剧的集数挡住「只下一集」（issue #41）。
    if (indexes.length > MAX_EPISODES) {
      throw fail("BAD_INPUT", "所选分集超过上限（" + MAX_EPISODES + " 集），可调大 DOWNLOAD_MAX_EPISODES");
    }
    let active = null;
    for (const task of tasks.values()) {
      if (seriesKeyOf(task.source, task.seriesId || task.id) !== key) continue;
      if (task.status === "queued" || task.status === "running") {
        active = task;
        break;
      }
      if (task.status === "merging") throw fail("BUSY", "这部剧正在合并长视频，等合并完成后再说");
    }
    // 同一部剧已经在下载时不再拒绝，把新选的分集追加进正在跑的任务（issue #20 第 2 点）。
    if (active) {
      const have = new Set(active.episodes.map((ep) => ep.index));
      const added = indexes.filter((index) => !have.has(index));
      if (!added.length) return publicTask(active);
      if (active.episodes.length + added.length > MAX_EPISODES) {
        throw fail("BAD_INPUT", "任务累计分集超过上限（" + MAX_EPISODES + " 集），可调大 DOWNLOAD_MAX_EPISODES");
      }
      const snapshot = { episodes: active.episodes.slice(), mode: active.mode, updatedAt: active.updatedAt };
      for (const index of added) active.episodes.push(episodeEntry(detail, index));
      active.episodes.sort((a, b) => a.index - b.index);
      active.mode = active.episodes.length >= detail.episodes.length ? "all" : "episodes";
      active.updatedAt = Date.now();
      try {
        await persistApi("append");
      } catch (error) {
        active.episodes = snapshot.episodes;
        active.mode = snapshot.mode;
        active.updatedAt = snapshot.updatedAt;
        throw error;
      }
      log(JSON.stringify({ event: "download_append", taskId: active.id, episodes: added.length, title: active.title }));
      return publicTask(active);
    }
    const merged = body && body.merge !== undefined ? !!body.merge : indexes.length >= 2;
    const now = Date.now();
    const id = "dl-" + now.toString(36) + "-" + crypto.randomBytes(3).toString("hex");
    const allocation = await allocateTaskDir(detail.source || source, seriesId, detail.title, id);
    const dir = allocation.dir;
    const createdDir = allocation.created === true;
    reservedDirs.add(dir);
    try {
      const line = (detail.lines || [])[0] || {};
      const task = {
        id,
        source: detail.source || source,
        seriesId,
        title: String(detail.title || seriesId),
        cover: detail.cover || "",
        finished: !!detail.finished,
        // NFO 元数据来自详情页真实字段；不抓取、不编造演员/评分/年份。
        description: normalizeNfoText(detail.desc),
        tags: normalizeNfoTags(detail.tags),
        builtin,
        quality,
        merge: merged && indexes.length >= 2,
        lineFlag: line.flag || "flag",
        mode: indexes.length === detail.episodes.length ? "all" : "episodes",
        status: "queued",
        error: "",
        dir,
        episodes: indexes.map((index) => episodeEntry(detail, index)),
        merged: { status: "none", file: "", bytes: 0, error: "", mode: "" },
        library: { status: nfoEnabled ? "pending" : "disabled", dir: "", episodes: 0, error: "", mode: "", at: 0 },
        createdAt: now,
        updatedAt: now,
        canceled: false,
        _proc: null,
      };
      tasks.set(task.id, task);
      try {
        await persistApi("create");
      } catch (error) {
        tasks.delete(task.id);
        if (createdDir) {
          await fsp.unlink(path.join(dir, DOWNLOAD_OWNER_MARKER)).catch(() => {});
          await fsp.rmdir(dir).catch(() => {});
        }
        throw error;
      }
      queue.push(task);
      pump();
      log(JSON.stringify({ event: "download_created", taskId: task.id, title: task.title, episodes: task.episodes.length, merge: task.merge, quality }));
      return publicTask(task);
    } finally {
      reservedDirs.delete(dir);
    }
  }

  async function cancel(id) {
    const initial = get(id);
    if (initial.status === "done" || initial.status === "failed" || initial.status === "canceled" || initial.status === "interrupted") {
      return publicTask(initial);
    }
    const key = seriesKeyOf(initial.source, initial.seriesId || initial.id);
    return withSeriesLock(key, async () => {
      const task = get(id);
      if (task.status === "done" || task.status === "failed" || task.status === "canceled" || task.status === "interrupted") {
        return publicTask(task);
      }
      task.canceled = true;
      task.updatedAt = Date.now();
      const token = task._runToken;
      const guard = task._guard;
      const runDone = task._runDone;
      if (guard) guard.cancel();
      if (token) {
        await stopChild(task);
        if (runDone) await runDone;
        task.updatedAt = Date.now();
        await persistApi("cancel");
      } else if (task.status === "queued") {
        const snapshot = { status: task.status, error: task.error, canceled: task.canceled, updatedAt: task.updatedAt };
        task.status = "canceled";
        task.error = "已取消";
        task.canceled = false;
        task.updatedAt = Date.now();
        try {
          await persistApi("cancel_queued");
        } catch (error) {
          task.status = snapshot.status;
          task.error = snapshot.error;
          task.canceled = snapshot.canceled;
          task.updatedAt = snapshot.updatedAt;
          throw error;
        }
      } else {
        await persistApi("cancel");
      }
      return publicTask(task);
    });
  }

  async function retry(id) {
    await load();
    const initial = get(id);
    const key = seriesKeyOf(initial.source, initial.seriesId || initial.id);
    return withSeriesLock(key, async () => {
      const task = get(id);
      if (task.status === "running" || task.status === "merging" || task.status === "queued") {
        throw fail("BUSY", "任务正在进行中的应用中");
      }
      if (task.status !== "failed" && task.status !== "canceled" && task.status !== "interrupted") {
        throw fail("BAD_INPUT", "只有失败、已取消或已中断的任务可以重试");
      }
      if ((await taskDirAccess(task.dir)) === "legacy") {
        throw fail("BAD_INPUT", "旧版任务目录仅只读接管，不能重试写入；请保留旧文件并新建下载任务");
      }
      // 同剧已有别的活跃任务时不能并行重试，否则会争用同一目录/输出。
      for (const other of tasks.values()) {
        if (other === task) continue;
        if (seriesKeyOf(other.source, other.seriesId || other.id) !== key) continue;
        if (other.status === "queued" || other.status === "running" || other.status === "merging") {
          throw fail("BUSY", "这部剧已有任务正在进行中");
        }
      }
      const snapshot = {
        status: task.status,
        error: task.error,
        merged: task.merged,
        library: task.library ? Object.assign({}, task.library) : null,
        episodes: task.episodes.map((ep) => Object.assign({}, ep)),
        updatedAt: task.updatedAt,
        canceled: task.canceled,
      };
      task.canceled = false;
      task.error = "";
      task.status = "queued";
      task.merged = { status: "none", file: "", bytes: 0, error: "", mode: "" };
      task.library = { status: nfoEnabled ? "pending" : "disabled", dir: (task.library && task.library.dir) || "", episodes: 0, error: "", mode: "", at: 0 };
      for (const ep of task.episodes) {
        if (ep.status !== "done") {
          ep.status = "pending";
          ep.bytes = 0;
          ep.error = "";
        }
      }
      task.updatedAt = Date.now();
      try {
        await persistApi("retry");
      } catch (error) {
        task.status = snapshot.status;
        task.error = snapshot.error;
        task.merged = snapshot.merged;
        task.library = snapshot.library;
        task.episodes = snapshot.episodes;
        task.updatedAt = snapshot.updatedAt;
        task.canceled = snapshot.canceled;
        throw error;
      }
      queue.push(task);
      pump();
      return publicTask(task);
    });
  }

  async function remove(id) {
    const initial = get(id);
    const key = seriesKeyOf(initial.source, initial.seriesId || initial.id);
    return withSeriesLock(key, async () => {
      const task = get(id);
      if (task.status === "running" || task.status === "merging" || task.status === "queued") {
        throw fail("BUSY", "请先取消任务再删除");
      }
      tasks.delete(task.id);
      try {
        await persistApi("remove");
      } catch (error) {
        tasks.set(task.id, task);
        throw error;
      }
      // 一剧一目录后，还有别的任务指向同一目录时不能删，否则会把它们已下载的文件一起删掉。
      const shared = Array.from(tasks.values()).some((item) => samePath(item.dir, task.dir));
      const removeAccess = shared ? "shared" : await taskDirAccess(task.dir);
      if (removeAccess === "legacy") {
        // 旧版状态没有可信的本服务归属证明，即使命名/文件证据匹配也只读接管；删除的是任务记录，旧文件原样保留。
        log(JSON.stringify({ event: "download_remove_legacy_preserved", taskId: task.id, message: "旧版任务目录仅只读接管，删除任务不改动其文件" }));
      } else if (!shared) {
        // 纵深防御：删除前重新确认是受信根的真实直接子普通目录、realpath 未逃逸，且带本服务为该任务目录写入的归属标记。
        // 不能仅凭 tasks.json 的 dir 就递归删除；同级用户目录没有归属标记，即使被伪造进状态也不会被删。
        try {
          if (!isSafeTaskDir(task.dir)) throw new Error("任务目录不在受信下载根内");
          if (!(await taskDirIsOwned(task.dir))) throw new Error("任务目录不受本服务管理或不是普通目录");
          await fsp.rm(task.dir, { recursive: true, force: true });
        } catch (error) {
          const safeMessage = String((error && error.message) || error).slice(0, 200);
          const rejected = error && error.code === "DOWNLOAD_DIR_UNSAFE" || /不在受信|越界|不是普通|未受信|不受本服务管理/.test(safeMessage);
          log(JSON.stringify({ event: rejected ? "download_remove_dir_rejected" : "download_remove_dir_failed", taskId: task.id, message: safeMessage }));
        }
      }
      // 任务已删除：同步媒体库。仅由该任务提供的分集从媒体库移除；同剧还有任务时保留并刷新映射。
      try {
        const remaining = Array.from(tasks.values()).some((item) => seriesKeyOf(item.source, item.seriesId || item.id) === key);
        if (!remaining || nfoEnabled || librarySeries.has(key)) {
          await reconcileSeriesLibrary(key);
          await persistBackground("library_remove");
        }
      } catch (error) {
        log(JSON.stringify({ event: "download_library_remove_failed", taskId: task.id, message: String((error && error.message) || error).slice(0, 300) }));
      }
      return { ok: true, id: task.id };
    });
  }

  // 解析任务目录下的成品文件：必须是纯文件名、位于任务目录内；运行期再校验一次，不信任内存/磁盘里的旧状态。
  function resolveTaskFile(task, name) {
    if (!isSafeTaskDir(task.dir) || !isPlainFileName(name)) throw fail("NOT_FOUND", "文件路径不合法");
    const file = path.resolve(task.dir, name);
    if (!isPathInside(task.dir, file)) throw fail("NOT_FOUND", "文件路径不合法");
    return file;
  }

  // realpath 版本：防止任务目录或成品文件是指向 DATA_DIR 之外的符号链接。
  async function realSafeTaskDir(task) {
    if (!isSafeTaskDir(task.dir)) return null;
    try {
      // 旧版只读接管目录可以继续读取/播放和生成 NFO，但写入路径一律使用 assertOwnedTaskDir 的完整归属校验。
      if (!(await taskDirAccess(task.dir))) return null;
      const realRoot = await fsp.realpath(dataRoot);
      const realState = await fsp.realpath(stateDir);
      const realDir = await fsp.realpath(task.dir);
      if (!isPathInside(realRoot, realDir)) return null;
      if (realDir === realState || isPathInside(realDir, realState)) return null;
      return realDir;
    } catch {
      return null;
    }
  }

  function fileOf(task, index) {
    if (index === "merged") {
      if (!task.merged || task.merged.status !== "done" || !task.merged.file) throw fail("NOT_FOUND", "合并文件尚未生成");
      return resolveTaskFile(task, task.merged.file);
    }
    const wanted = Number(index);
    if (!Number.isInteger(wanted) || wanted < 0) throw fail("NOT_FOUND", "分集文件尚未生成");
    // 优先按稳定原始集号（ep.index）寻址；仅当旧数据缺 index 时才回退数组下标。
    let ep = task.episodes.find((item) => item.index === wanted);
    if (!ep) {
      const legacy = task.episodes[wanted];
      if (legacy && !Number.isInteger(legacy.index)) ep = legacy;
    }
    if (!ep || ep.status !== "done" || !ep.file) throw fail("NOT_FOUND", "分集文件尚未生成");
    return resolveTaskFile(task, ep.file);
  }

  // 只读文件服务：支持 Range 与 HEAD，播放器/浏览器可直接拖动进度。
  async function serveFile(req, res, id, index) {
    const task = get(id);
    if (index === "merged" && task.merged.status !== "done") throw fail("NOT_FOUND", task.merged.status === "skipped" ? "分集编码不一致，未合并长视频" : "合并文件不存在");
    const realDir = await realSafeTaskDir(task);
    if (!realDir) throw fail("NOT_FOUND", "文件不存在");
    const file = fileOf(task, index);
    let realFile = "";
    try {
      realFile = await fsp.realpath(file);
    } catch {
      throw fail("NOT_FOUND", "文件不存在");
    }
    if (!isPathInside(realDir, realFile)) throw fail("NOT_FOUND", "文件不存在");
    let stat;
    try {
      stat = await fsp.stat(realFile);
    } catch {
      throw fail("NOT_FOUND", "文件不存在");
    }
    if (!stat.isFile()) throw fail("NOT_FOUND", "文件不存在");
    const total = stat.size;
    const range = byteRange(req.headers.range, total);
    const headers = {
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=0, no-transform",
      "x-content-type-options": "nosniff",
    };
    const name = path.basename(file);
    headers["content-disposition"] = "inline; filename*=UTF-8''" + encodeURIComponent(name);
    if (!range) {
      res.writeHead(416, Object.assign({}, headers, { "content-range": "bytes */" + total }));
      res.end();
      return;
    }
    const [start, end] = range;
    headers["content-range"] = "bytes " + start + "-" + end + "/" + total;
    headers["content-length"] = String(end - start + 1);
    res.writeHead(req.headers.range ? 206 : 200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(realFile, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  // 启动时把上次未完成的队列标成中断；下载目录本身可能挂的是 NAS，失败只记录不阻塞启动。
  const ready = load().catch((error) => {
    log(JSON.stringify({ event: "downloads_load_failed", message: String((error && error.message) || error).slice(0, 200) }));
  });

  return {
    ready,
    list,
    get: (id) => publicTask(get(id)),
    create,
    cancel,
    retry,
    remove,
    generateNfo,
    serveFile,
    active: runningCount,
    getSettings,
    setSettings,
    get rootDir() { return rootDir; },
  };
}
