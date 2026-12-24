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
  // 测试可注入假子进程；缺省走真实 spawn，生产行为不变。
  spawn: spawnProcess = spawn,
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

  function dirIsTakenByOther(dir, key) {
    if (reservedDirs.has(dir)) return true;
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
    const tmp = settingsFile + "." + process.pid + "." + (++saveSeq) + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    try {
      await fsp.writeFile(tmp, JSON.stringify({ subdir: next }, null, 2));
      const handle = await fsp.open(tmp, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsp.rename(tmp, settingsFile);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      reportSaveError("set_settings", error);
      throw error;
    }
    subdir = next;
    rootDir = target;
    // 新目录立即生效；已有任务仍指向各自的原目录，避免历史文件“消失”。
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
    const data = JSON.stringify({ version: 1, tasks: snapshotTasks() });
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
      await fsp.rename(tmp, stateFile);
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
        file: task.merged.status === "done" ? "/api/downloads/" + task.id + "/file" : "",
      },
      progress: stat,
    };
  }

  function list() {
    return {
      dir: rootDir,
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
    for (const task of parsed.tasks) {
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

  function runFfmpeg(task, runToken, args, onProgress) {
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
        tracker.release();
        if (error && error.code === "ENOENT") reject(new Error("未找到 ffmpeg：第三方源下载与合并需要 ffmpeg（部署镜像已内置）"));
        else reject(new Error("ffmpeg 启动失败：" + String((error && error.message) || error)));
      });
      child.on("close", (code, signal) => {
        tracker.release();
        if (task._runToken !== runToken) {
          reject(canceledError());
          return;
        }
        if (task.canceled || (guard && guard.canceled)) {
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

  function runProbe(file, task = null, runToken = null) {
    return new Promise((resolve) => {
      const guard = task && task._guard;
      if (task && (task._runToken !== runToken || task.canceled || (guard && guard.canceled))) {
        resolve(null);
        return;
      }
      let child;
      try {
        child = spawnProcess(ffprobe, ["-v", "error", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height", "-of", "json", file], { windowsHide: true });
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
    const file = episode.file ? path.join(task.dir, episode.file) : "";
    if (!file) throw new Error("分集文件名缺失");
    // 临时分片按 task id + 本次 runToken 隔离，旧进程/并发任务绝不共用同一个 .part。
    const tmp = file + "." + task.id + "." + runToken + ".part";
    let stream = null;
    let wanted = task.quality || "auto";
    const open = (quality, fresh) =>
      withTimeout(
        provider.stream(episode.epId, fresh ? { quality, track: false, fresh: true } : { quality, track: false }),
        30000,
        "取流超时"
      );
    try {
      stream = await whileRunning(task, runToken, open(wanted, false));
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
    // H.266/VVC 直接换兼容档：VVC 下载下来几乎没播放器能放，也没法和 HEVC/H.264 合并。
    if (String(stream.codec || "").toLowerCase() === "vvc" && wanted !== "compat") {
      stream = await whileRunning(task, runToken, open("compat", false));
      guard.check();
      episode.fallback = "「" + wanted + "」档是 H.266/VVC 编码，已改下 360P 兼容版（H.264）";
      wanted = "compat";
    }
    guard.check();
    episode.quality = wanted;
    episode.codec = String(stream.codec || "").toLowerCase();
    episode.channel = stream.channel || "";
    const total = Number(stream.total) || 0;
    if (!total) throw new Error("上游没有返回分集长度");
    episode.total = total;
    let handle = await fsp.open(tmp, "w");
    try {
      guard.check();
      let offset = 0;
      while (offset < total) {
        guard.check();
        const end = Math.min(offset + CHUNK - 1, total - 1);
        const chunk = Buffer.from(await whileRunning(task, runToken, withTimeout(stream.chunk(offset, end), 30000, "分块读取超时")));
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
    const play = await whileRunning(task, runToken, withTimeout(proxyUrlFor(task, episode), 60000, "解析播放地址超时"));
    guard.check();
    const type = String((play && play.type) || "");
    let url = String((play && play.url) || "");
    if (!url) throw new Error("源没有返回播放地址");
    if (type !== "mp4" && type !== "hls") throw new Error("该源返回的地址格式不支持下载（" + (type || "unknown") + "）");
    if (url.startsWith("/")) url = selfBase + url;
    url = withAuth(url);
    const file = path.join(task.dir, episode.file);
    const tmp = file + "." + task.id + "." + runToken + ".part.mp4";
    try {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      guard.check();
      await runFfmpeg(task, runToken, ["-i", url, "-c", "copy", "-movflags", "+faststart", tmp], (values) => {
        const size = Number(values.total_size) || 0;
        if (size > 0) episode.bytes = size;
        task.updatedAt = Date.now();
        scheduleSave();
      });
      guard.check();
      const stat = await fsp.stat(tmp).catch(() => null);
      guard.check();
      if (!stat || !stat.size) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw new Error("下载结果为空（源地址可能已失效）");
      }
      guard.check();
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

  async function merge(task, runToken) {
    const guard = task._guard;
    guard.check();
    // 合并顺序必须按分集序号，不能按追加顺序（issue #20 引入追加后可能乱序）。
    const done = task.episodes
      .filter((ep) => ep.status === "done" && ep.file)
      .sort((a, b) => a.index - b.index);
    if (done.length < 2) return;
    // 临时清单与输出分片按 task id + runToken 隔离，取消/重试不会与旧进程共用文件。
    const listFile = path.join(task.dir, ".concat-" + task.id + "-" + runToken + ".txt");
    const out = path.join(task.dir, safeName(task.title, "merged") + ".mp4");
    const tmp = out + "." + task.id + "." + runToken + ".part.mp4";
    let renamedOut = false;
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
      // 编码/分辨率不一致绝对不能 concat：ffmpeg 可能返回 0，产出一个只有第一集能播的坏文件。
      const sigs = new Set(done.map((ep) => ep.meta.codec + "|" + ep.meta.width + "x" + ep.meta.height));
      if (sigs.size > 1) {
        task.merged = {
          status: "skipped",
          file: "",
          bytes: 0,
          error: "分集编码/分辨率不一致（" + Array.from(sigs).join("、") + "），已保留每集文件、未合并",
        };
        task.updatedAt = Date.now();
        await persistBackground("merge_skipped");
        return;
      }
      guard.check();
      task.status = "merging";
      task.merged = { status: "running", file: "", bytes: 0, error: "" };
      task.updatedAt = Date.now();
      await persistBackground("merge_start");
      guard.check();
      const lines = done.map((ep) => {
        const abs = path.join(task.dir, ep.file).replace(/'/g, "'\\''");
        return "file '" + abs + "'";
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
      });
      guard.check();
      const stat = await fsp.stat(tmp).catch(() => null);
      guard.check();
      if (!stat || !stat.size) throw new Error("合并结果为空");
      guard.check();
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
      };
      task.updatedAt = Date.now();
    } catch (error) {
      const canceled = !!(error && error.canceled) || guard.canceled || task.canceled || task._runToken !== runToken;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (renamedOut && task._runToken === runToken) await fsp.rm(out, { force: true }).catch(() => {});
      if (task._runToken === runToken) {
        if (canceled) {
          task.merged = { status: "canceled", file: "", bytes: 0, error: "已取消" };
          task.updatedAt = Date.now();
          throw (error && error.canceled) ? error : canceledError();
        }
        task.merged = { status: "failed", file: "", bytes: 0, error: String((error && error.message) || error).slice(0, 300) };
        task.updatedAt = Date.now();
      } else if (error && error.canceled) {
        throw error;
      }
    } finally {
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
    const dir = dirForSeries(detail.source || source, seriesId, detail.title, id);
    reservedDirs.add(dir);
    try {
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
      try {
        await persistApi("create");
      } catch (error) {
        tasks.delete(task.id);
        await fsp.rmdir(dir).catch(() => {});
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
        episodes: task.episodes.map((ep) => Object.assign({}, ep)),
        updatedAt: task.updatedAt,
        canceled: task.canceled,
      };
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
      try {
        await persistApi("retry");
      } catch (error) {
        task.status = snapshot.status;
        task.error = snapshot.error;
        task.merged = snapshot.merged;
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
      const shared = Array.from(tasks.values()).some((item) => item.dir === task.dir);
      if (!shared) {
        try {
          await fsp.rm(task.dir, { recursive: true, force: true });
        } catch (error) {
          log(JSON.stringify({ event: "download_remove_dir_failed", taskId: task.id, message: String((error && error.message) || error).slice(0, 200) }));
        }
      }
      return { ok: true, id: task.id };
    });
  }

  function fileOf(task, index) {
    if (index === "merged") {
      if (!task.merged || task.merged.status !== "done" || !task.merged.file) throw fail("NOT_FOUND", "合并文件尚未生成");
      return path.join(task.dir, task.merged.file);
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
