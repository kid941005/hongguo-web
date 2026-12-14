import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { withTimeout } from "./util.mjs";
import { probeMp4Head } from "./mp4.mjs";
import { byteRange } from "./stream.mjs";
import { fail } from "./errors.mjs";

// 下载任务：把剧集落盘到数据卷（NAS 挂载点就是 DATA_DIR），支持「全集」与「合并为一个长视频」。
// 内置红果：走 provider.stream 服务端解密，逐块写 MP4；
// 第三方 JS 源：让 ffmpeg 读本站代理地址（/api/media 或 /api/hls），复用 SSRF 防护/防盗链/HLS 重写。
const CHUNK = 4 * 1024 * 1024;
const MAX_EPISODES = Number(process.env.DOWNLOAD_MAX_EPISODES || 500) || 500;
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

function canceledError() {
  const error = new Error("已取消下载");
  error.canceled = true;
  return error;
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
  dataDir,
  ffmpeg = process.env.FFMPEG_PATH || "ffmpeg",
  selfBase = "http://127.0.0.1:" + (process.env.PORT || "8787"),
  token = "",
  concurrency = Number(process.env.DOWNLOAD_CONCURRENCY || 1) || 1,
  log = (line) => console.log(line),
}) {
  const dataRoot = path.resolve(dataDir);
  // 任务状态固定放 DATA_DIR/downloads，避免改保存目录后历史任务丢失；实际文件放可配置子目录。
  const stateDir = path.join(dataRoot, "downloads");
  const stateFile = path.join(stateDir, "tasks.json");
  const settingsFile = path.join(stateDir, "settings.json");
  const defaultSubdir = normalizeSubdir(process.env.DOWNLOAD_DIR || "downloads") || "downloads";
  let subdir = defaultSubdir;
  let rootDir = path.join(dataRoot, subdir);
  const tasks = new Map();
  const queue = [];
  let running = 0;
  let loaded = false;
  let saveTimer = null;
  let lastSaveAt = 0;

  function seriesKeyOf(source, seriesId) {
    return String(source) + "|" + String(seriesId);
  }

  function dirIsTakenByOther(dir, key) {
    for (const task of tasks.values()) {
      if (task.dir === dir && seriesKeyOf(task.source, task.seriesId || task.id) !== key) return true;
    }
    // 任务状态丢了但文件还在（重装/换容器）时也要避开，别把另一部剧的目录混进来。
    try {
      return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
    } catch {
      return false;
    }
  }

  // 一部剧固定一个目录：后续单集/全集任务都写回同一目录，不再出现「剧名-abc123」和「剧名-def456」两份。
  function dirForSeries(source, seriesId, title, id) {
    const key = seriesKeyOf(source, seriesId);
    for (const task of tasks.values()) {
      if (task.dir && seriesKeyOf(task.source, task.seriesId || task.id) === key) return task.dir;
    }
    const base = safeName(title, "download");
    if (FOLDER_SUFFIX) return path.join(rootDir, base + "-" + String(id).slice(-6));
    let dir = path.join(rootDir, base);
    let n = 2;
    while (dirIsTakenByOther(dir, key)) dir = path.join(rootDir, base + "-" + n++);
    return dir;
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
    await fsp.mkdir(rootDir, { recursive: true });
  }

  function readSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      const saved = normalizeSubdir(parsed && parsed.subdir);
      if (saved) subdir = saved;
    } catch { /* 没有设置文件就用默认目录 */ }
    rootDir = path.join(dataRoot, subdir);
  }

  function getSettings() {
    return { subdir, dir: rootDir, base: dataRoot, defaultSubdir };
  }

  async function setSettings(body) {
    await load();
    const next = normalizeSubdir(body && (body.subdir !== undefined ? body.subdir : body.dir));
    if (!next) throw fail("BAD_INPUT", "目录名无效：只能是 DATA_DIR 下的相对路径，不能包含 ..");
    const target = path.join(dataRoot, next);
    if (target !== dataRoot && !target.startsWith(dataRoot + path.sep)) {
      throw fail("BAD_INPUT", "目录必须位于数据目录内");
    }
    await fsp.mkdir(target, { recursive: true });
    await fsp.writeFile(settingsFile, JSON.stringify({ subdir: next }, null, 2));
    subdir = next;
    rootDir = target;
    // 新目录立即生效；已有任务仍指向各自的原目录，避免历史文件“消失”。
    return getSettings();
  }

  async function save() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    lastSaveAt = Date.now();
    const list = Array.from(tasks.values()).map((task) => {
      const copy = {};
      for (const key of Object.keys(task)) if (key !== "_proc") copy[key] = task[key];
      return copy;
    });
    const tmp = stateFile + "." + process.pid + ".tmp";
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, tasks: list }));
    await fsp.rename(tmp, stateFile);
  }

  function scheduleSave() {
    if (Date.now() - lastSaveAt > 1000) {
      save().catch(() => {});
      return;
    }
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      save().catch(() => {});
    }, 1000);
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
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      episodes: task.episodes.map((ep, index) => ({
        index,
        name: ep.name,
        epId: ep.epId,
        status: ep.status,
        bytes: Number(ep.bytes) || 0,
        total: Number(ep.total) || 0,
        error: ep.error || "",
        codec: ep.codec || "",
        quality: ep.quality || "",
        fallback: ep.fallback || "",
        file: ep.status === "done" ? "/api/downloads/" + task.id + "/episodes/" + index : "",
      })),
      merged: {
        status: task.merged.status,
        bytes: Number(task.merged.bytes) || 0,
        error: task.merged.error || "",
        codec: task.merged.codec || "",
        duration: Number(task.merged.duration) || 0,
        file: task.merged.status === "done" ? "/api/downloads/" + task.id + "/file" : "",
      },
      progress: stat,
    };
  }

  function list() {
    return {
      dir: rootDir,
      concurrency,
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

  async function load() {
    if (loaded) return;
    loaded = true;
    readSettings();
    await ensureRoot();
    let raw = "";
    try {
      raw = await fsp.readFile(stateFile, "utf8");
    } catch {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    for (const task of (parsed && parsed.tasks) || []) {
      if (!task || !task.id || !Array.isArray(task.episodes)) continue;
      if (!/^dl-[a-z0-9]+-[0-9a-f]{6}$/.test(String(task.id))) continue;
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
    await save().catch(() => {});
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

  function runFfmpeg(task, args, onProgress) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", ...args], {
          windowsHide: true,
        });
      } catch (error) {
        reject(new Error("无法启动 ffmpeg：" + String((error && error.message) || error)));
        return;
      }
      task._proc = child;
      let stderr = "";
      let stdout = "";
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
        task._proc = null;
        if (error && error.code === "ENOENT") reject(new Error("未找到 ffmpeg：第三方源下载与合并需要 ffmpeg（部署镜像已内置）"));
        else reject(new Error("ffmpeg 启动失败：" + String((error && error.message) || error)));
      });
      child.on("close", (code, signal) => {
        task._proc = null;
        if (task.canceled) {
          reject(canceledError());
          return;
        }
        if (code === 0) {
          resolve({ stderr });
          return;
        }
        const tail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ").slice(0, 300);
        reject(new Error("ffmpeg 处理失败（" + (signal || "退出码 " + code) + "）" + (tail ? "：" + tail : "")));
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

  function runProbe(file) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(ffprobe, ["-v", "error", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height", "-of", "json", file], { windowsHide: true });
      } catch {
        resolve(null);
        return;
      }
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
          const video = (parsed.streams || []).find((item) => item.codec_type === "video") || {};
          const duration = Number(parsed.format && parsed.format.duration) || 0;
          const size = Number(parsed.format && parsed.format.size) || 0;
          finish({ codec: String(video.codec_name || "").toLowerCase(), width: Number(video.width) || 0, height: Number(video.height) || 0, duration, size });
        } catch {
          finish(null);
        }
      });
    });
  }

  async function probeEpisode(task, episode) {
    const meta = await runProbe(path.join(task.dir, episode.file));
    if (!meta) return;
    episode.meta = meta;
    episode.codec = meta.codec;
    episode.width = meta.width;
    episode.height = meta.height;
    episode.duration = Math.round(meta.duration * 1000) / 1000;
  }

  async function downloadBuiltin(task, episode) {
    const file = episode.file ? path.join(task.dir, episode.file) : "";
    if (!file) throw new Error("分集文件名缺失");
    const tmp = file + ".part";
    let stream = null;
    let wanted = task.quality || "auto";
    const open = (quality, fresh) =>
      withTimeout(
        provider.stream(episode.epId, fresh ? { quality, track: false, fresh: true } : { quality, track: false }),
        30000,
        "取流超时"
      );
    try {
      stream = await open(wanted, false);
    } catch (error) {
      if (task.canceled) throw canceledError();
      if (wanted !== "compat") {
        // 指定档位拿不到（该集没这档 / 上游风控）：退到官网明文 360P，至少能下下来。
        stream = await open("compat", false);
        episode.fallback = "该集没有「" + wanted + "」档，已下载 360P 兼容版（H.264）";
        wanted = "compat";
      } else {
        // 上游取址偶发空响应：换新签名重试一次（与播放链路的容错一致）。
        stream = await open("compat", true);
      }
    }
    // H.266/VVC 直接换兼容档：VVC 下载下来几乎没播放器能放，也没法和 HEVC/H.264 合并。
    if (String(stream.codec || "").toLowerCase() === "vvc" && wanted !== "compat") {
      stream = await open("compat", false);
      episode.fallback = "「" + wanted + "」档是 H.266/VVC 编码，已改下 360P 兼容版（H.264）";
      wanted = "compat";
    }
    episode.quality = wanted;
    episode.codec = String(stream.codec || "").toLowerCase();
    episode.channel = stream.channel || "";
    const total = Number(stream.total) || 0;
    if (!total) throw new Error("上游没有返回分集长度");
    episode.total = total;
    const handle = await fsp.open(tmp, "w");
    try {
      let offset = 0;
      while (offset < total) {
        if (task.canceled) throw canceledError();
        const end = Math.min(offset + CHUNK - 1, total - 1);
        const chunk = Buffer.from(await withTimeout(stream.chunk(offset, end), 30000, "分块读取超时"));
        const want = end - offset + 1;
        if (chunk.length !== want) throw new Error("分块长度不一致（" + chunk.length + "/" + want + "）");
        if (offset === 0) {
          const probe = probeMp4Head(chunk);
          if (!probe.ok) throw new Error("首块不是 MP4（" + (probe.reason || probe.box || "unknown") + "）");
        }
        await handle.write(chunk, 0, chunk.length, offset);
        offset += chunk.length;
        episode.bytes = offset;
        task.updatedAt = Date.now();
        scheduleSave();
      }
      await handle.sync();
      await handle.close();
      await fsp.rm(file, { force: true }).catch(() => {});
      await fsp.rename(tmp, file);
      episode.bytes = total;
      episode.total = total;
      await probeEpisode(task, episode);
    } catch (error) {
      await handle.close().catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function downloadJs(task, episode) {
    const play = await withTimeout(proxyUrlFor(task, episode), 60000, "解析播放地址超时");
    const type = String((play && play.type) || "");
    let url = String((play && play.url) || "");
    if (!url) throw new Error("源没有返回播放地址");
    if (type !== "mp4" && type !== "hls") throw new Error("该源返回的地址格式不支持下载（" + (type || "unknown") + "）");
    if (url.startsWith("/")) url = selfBase + url;
    url = withAuth(url);
    const file = path.join(task.dir, episode.file);
    const tmp = file + ".part.mp4";
    await fsp.rm(tmp, { force: true }).catch(() => {});
    await runFfmpeg(task, ["-i", url, "-c", "copy", "-movflags", "+faststart", tmp], (values) => {
      const size = Number(values.total_size) || 0;
      if (size > 0) episode.bytes = size;
      task.updatedAt = Date.now();
      scheduleSave();
    });
    const stat = await fsp.stat(tmp).catch(() => null);
    if (!stat || !stat.size) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw new Error("下载结果为空（源地址可能已失效）");
    }
    await fsp.rm(file, { force: true }).catch(() => {});
    await fsp.rename(tmp, file);
    episode.bytes = stat.size;
    episode.total = stat.size;
    await probeEpisode(task, episode);
  }

  async function merge(task) {
    // 合并顺序必须按分集序号，不能按追加顺序（issue #20 引入追加后可能乱序）。
    const done = task.episodes
      .filter((ep) => ep.status === "done" && ep.file)
      .sort((a, b) => a.index - b.index);
    if (done.length < 2) return;
    // 编码/分辨率不一致绝对不能 concat：ffmpeg 可能返回 0，产出一个只有第一集能播的坏文件。
    if (done.every((ep) => ep.meta && ep.meta.codec)) {
      const sigs = new Set(done.map((ep) => ep.meta.codec + "|" + ep.meta.width + "x" + ep.meta.height));
      if (sigs.size > 1) {
        task.merged = {
          status: "skipped",
          file: "",
          bytes: 0,
          error: "分集编码/分辨率不一致（" + Array.from(sigs).join("、") + "），已保留每集文件、未合并",
        };
        task.updatedAt = Date.now();
        await save().catch(() => {});
        return;
      }
    }
    task.status = "merging";
    task.merged = { status: "running", file: "", bytes: 0, error: "" };
    task.updatedAt = Date.now();
    await save().catch(() => {});
    const listFile = path.join(task.dir, ".concat.txt");
    const out = path.join(task.dir, safeName(task.title, "merged") + ".mp4");
    const tmp = out + ".part.mp4";
    try {
      const lines = done.map((ep) => {
        const abs = path.join(task.dir, ep.file).replace(/'/g, "'\\''");
        return "file '" + abs + "'";
      });
      await fsp.writeFile(listFile, lines.join("\n") + "\n");
      await fsp.rm(tmp, { force: true }).catch(() => {});
      await runFfmpeg(task, ["-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", "-movflags", "+faststart", tmp], (values) => {
        const size = Number(values.total_size) || 0;
        if (size > 0) {
          task.merged.bytes = size;
          task.updatedAt = Date.now();
          scheduleSave();
        }
      });
      const stat = await fsp.stat(tmp).catch(() => null);
      if (!stat || !stat.size) throw new Error("合并结果为空");
      await fsp.rm(out, { force: true }).catch(() => {});
      await fsp.rename(tmp, out);
      // 合并后校验时长：出现过 ffmpeg 退出码 0 但只写进第一集的静默失败，必须以时长兜底。
      const mergedMeta = await runProbe(out);
      const expected = done.reduce((sum, ep) => sum + (Number(ep.duration) || 0), 0);
      if (mergedMeta && expected > 0) {
        const tolerance = Math.max(2, expected * 0.02);
        if (mergedMeta.duration < expected - tolerance) {
          await fsp.rm(out, { force: true }).catch(() => {});
          throw new Error(
            "合并校验未通过：合并后 " + mergedMeta.duration.toFixed(1) + "s，分集合计约 " + expected.toFixed(1) + "s（已保留每集文件）"
          );
        }
      }
      task.merged = {
        status: "done",
        file: path.basename(out),
        bytes: stat.size,
        error: "",
        codec: mergedMeta ? mergedMeta.codec : "",
        duration: mergedMeta ? Math.round(mergedMeta.duration * 1000) / 1000 : 0,
      };
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (error && error.canceled) {
        task.merged = { status: "canceled", file: "", bytes: 0, error: "已取消" };
        throw error;
      }
      task.merged = { status: "failed", file: "", bytes: 0, error: String((error && error.message) || error).slice(0, 300) };
    } finally {
      await fsp.rm(listFile, { force: true }).catch(() => {});
    }
  }

  async function runTask(task) {
    task.status = "running";
    task.updatedAt = Date.now();
    await save().catch(() => {});
    try {
      // 用「取下一个 pending」而不是 for..of：追加分集时数组会变长并重排，迭代器会漏项。
      for (;;) {
        if (task.canceled) throw canceledError();
        const episode = task.episodes.find((item) => item.status === "pending");
        if (!episode) break;
        episode.status = "running";
        episode.error = "";
        task.updatedAt = Date.now();
        scheduleSave();
        try {
          if (task.builtin) await downloadBuiltin(task, episode);
          else await downloadJs(task, episode);
          episode.status = "done";
          episode.error = "";
        } catch (error) {
          if (error && error.canceled) {
            episode.status = "pending";
            episode.error = "";
            throw error;
          }
          episode.status = "failed";
          episode.bytes = 0;
          episode.error = String((error && error.message) || error).slice(0, 300);
          log(JSON.stringify({ event: "download_episode_failed", taskId: task.id, index: episode.index, message: episode.error }));
        }
        task.updatedAt = Date.now();
        await save().catch(() => {});
      }
      const doneCount = task.episodes.filter((ep) => ep.status === "done").length;
      if (task.canceled) throw canceledError();
      if (task.merge && doneCount >= 2) await merge(task);
      const stat = statusOfTask(task);
      task.status = stat.done > 0 ? "done" : "failed";
      if (stat.done === 0) task.error = "全部分集下载失败";
      else if (stat.failed > 0) task.error = stat.failed + " 集下载失败（可重试）";
      if (task.merged && task.merged.status === "failed") {
        task.error = (task.error ? task.error + "；" : "") + "合并失败：" + task.merged.error;
      }
    } catch (error) {
      if (error && error.canceled) {
        task.status = "canceled";
        task.error = "已取消";
        for (const ep of task.episodes) if (ep.status === "running") ep.status = "pending";
      } else {
        task.status = "failed";
        task.error = String((error && error.message) || error).slice(0, 300);
      }
    } finally {
      task._proc = null;
      task.canceled = false;
      task.updatedAt = Date.now();
      await save().catch(() => {});
    }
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
    await load();
    const source = String((body && body.source) || "").trim();
    const seriesId = String((body && (body.id || body.seriesId)) || "").trim();
    if (!seriesId) throw fail("BAD_INPUT", "缺少剧 id");
    const detail = await catalog.detail(source, seriesId);
    if (!detail.episodes || !detail.episodes.length) throw fail("NOT_FOUND", "这部剧没有可下载的分集");
    if (detail.episodes.length > MAX_EPISODES) throw fail("BAD_INPUT", "分集超过上限（" + MAX_EPISODES + " 集）");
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
    const key = seriesKeyOf(source, seriesId);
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
      for (const index of added) active.episodes.push(episodeEntry(detail, index));
      active.episodes.sort((a, b) => a.index - b.index);
      active.mode = active.episodes.length >= detail.episodes.length ? "all" : "episodes";
      active.updatedAt = Date.now();
      await save().catch(() => {});
      log(JSON.stringify({ event: "download_append", taskId: active.id, episodes: added.length, title: active.title }));
      return publicTask(active);
    }
    const merged = body && body.merge !== undefined ? !!body.merge : indexes.length >= 2;
    const now = Date.now();
    const id = "dl-" + now.toString(36) + "-" + crypto.randomBytes(3).toString("hex");
    const dir = dirForSeries(detail.source || source, seriesId, detail.title, id);
    await fsp.mkdir(dir, { recursive: true });
    const line = (detail.lines || [])[0] || {};
    const task = {
      id,
      source: detail.source || source,
      seriesId,
      title: String(detail.title || seriesId),
      cover: detail.cover || "",
      finished: !!detail.finished,
      builtin,
      quality,
      merge: merged && indexes.length >= 2,
      lineFlag: line.flag || "flag",
      mode: indexes.length === detail.episodes.length ? "all" : "episodes",
      status: "queued",
      error: "",
      dir,
      episodes: indexes.map((index) => episodeEntry(detail, index)),
      merged: { status: "none", file: "", bytes: 0, error: "" },
      createdAt: now,
      updatedAt: now,
      canceled: false,
      _proc: null,
    };
    tasks.set(task.id, task);
    await save().catch(() => {});
    queue.push(task);
    pump();
    log(JSON.stringify({ event: "download_created", taskId: task.id, title: task.title, episodes: task.episodes.length, merge: task.merge, quality }));
    return publicTask(task);
  }

  async function cancel(id) {
    const task = get(id);
    if (task.status === "done" || task.status === "failed" || task.status === "canceled" || task.status === "interrupted") {
      return publicTask(task);
    }
    task.canceled = true;
    if (task._proc) {
      try { task._proc.kill("SIGTERM"); } catch { /* already gone */ }
    }
    if (task.status === "queued") {
      task.status = "canceled";
      task.error = "已取消";
      task.canceled = false;
      await save().catch(() => {});
    } else {
      task.updatedAt = Date.now();
      await save().catch(() => {});
    }
    return publicTask(task);
  }

  async function retry(id) {
    const task = get(id);
    if (task.status === "running" || task.status === "merging" || task.status === "queued") {
      throw fail("BUSY", "任务正在进行中的应用中");
    }
    task.canceled = false;
    task.error = "";
    task.status = "queued";
    task.merged = { status: "none", file: "", bytes: 0, error: "" };
    for (const ep of task.episodes) {
      if (ep.status !== "done") {
        ep.status = "pending";
        ep.bytes = 0;
        ep.error = "";
      }
    }
    task.updatedAt = Date.now();
    await save().catch(() => {});
    queue.push(task);
    pump();
    return publicTask(task);
  }

  async function remove(id) {
    const task = get(id);
    if (task.status === "running" || task.status === "merging" || task.status === "queued") {
      throw fail("BUSY", "请先取消任务再删除");
    }
    tasks.delete(task.id);
    // 一剧一目录后，还有别的任务指向同一目录时不能删，否则会把它们已下载的文件一起删掉。
    const shared = Array.from(tasks.values()).some((item) => item.dir === task.dir);
    if (!shared) await fsp.rm(task.dir, { recursive: true, force: true }).catch(() => {});
    await save().catch(() => {});
    return { ok: true, id: task.id };
  }

  function fileOf(task, index) {
    if (index === "merged") {
      if (!task.merged || task.merged.status !== "done" || !task.merged.file) throw fail("NOT_FOUND", "合并文件尚未生成");
      return path.join(task.dir, task.merged.file);
    }
    const ep = task.episodes[Number(index)];
    if (!ep || ep.status !== "done" || !ep.file) throw fail("NOT_FOUND", "分集文件尚未生成");
    return path.join(task.dir, ep.file);
  }

  // 只读文件服务：支持 Range 与 HEAD，播放器/浏览器可直接拖动进度。
  async function serveFile(req, res, id, index) {
    const task = get(id);
    if (index === "merged" && task.merged.status !== "done") throw fail("NOT_FOUND", task.merged.status === "skipped" ? "分集编码不一致，未合并长视频" : "合并文件不存在");
    const file = fileOf(task, index);
    let stat;
    try {
      stat = await fsp.stat(file);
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
    const stream = fs.createReadStream(file, { start, end });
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
    serveFile,
    active: runningCount,
    getSettings,
    setSettings,
    get rootDir() { return rootDir; },
  };
}