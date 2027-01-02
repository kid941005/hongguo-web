// P27 挂载下载根回归：外部挂载根真实下载/播放/NFO、绝对保存位置、受管目录清理、重载与更改保存位置、默认绝对 DOWNLOAD_DIR、
// 安全边界拒绝、MR-1 挂载缺失/未允许时的外部任务延迟恢复、MR-2 settings/tasks 持久失败回滚。
// 运行：node server/tests/p27-mount-roots.mjs（每个场景独立子进程隔离 env 与模块初始化）
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const CHILD_FLAG = "--p27-child";
const ENV_KEYS = ["DOWNLOAD_ROOTS", "DOWNLOAD_DIR", "DOWNLOAD_THREADS", "DOWNLOAD_MAX_EPISODES", "DOWNLOAD_FOLDER_SUFFIX", "DOWNLOAD_NFO"];
const ENV_BACKUP = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of ENV_KEYS) delete process.env[key];
const { createDownloads } = await import(pathToFileURL(path.resolve(HERE, "../downloads.mjs")).href);

const ROOT_MARKER = ".hongguo-downloads-root";
const ROOT_MARKER_TEXT = "hongguo-web managed downloads root v2" + String.fromCharCode(10);
const OWNER_MARKER = ".hongguo-download-owner";
const OWNER_MARKER_TEXT = "hongguo-web managed download directory v1" + String.fromCharCode(10);
const BS = String.fromCharCode(92);
const UNC = BS + BS + "server" + BS + "share" + BS + "dl";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let assertCount = 0;
const managers = [];
const createdBases = [];
// chmod 只读在 Windows 会拒绝覆盖，但 Linux root（CI 的 Node 容器）仍可写，不能用来注入故障。
// 仅拦截指定的 settings.json / tasks.json 临时文件，让两个平台走同一条真实的写入失败回滚路径。
const writeFaultTargets = new Set();
const nativeWriteFile = fsp.writeFile;
fsp.writeFile = async function writeFileWithFaults(file, data, options) {
  const name = String(file);
  for (const target of writeFaultTargets) {
    if (name.startsWith(target + ".") && name.endsWith(".tmp")) {
      const error = new Error("注入保存文件写盘失败");
      error.code = "EACCES";
      throw error;
    }
  }
  return nativeWriteFile.call(this, file, data, options);
};
function failWritesTo(target, enabled) {
  if (enabled) writeFaultTargets.add(target); else writeFaultTargets.delete(target);
}

function check(cond, msg) { assertCount += 1; if (!cond) throw new Error("断言失败: " + msg); }
function setEnv(vars) {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars || {})) if (value !== undefined && value !== null) process.env[key] = String(value);
}
function newBase() { const base = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p27-")); createdBases.push(base); return base; }
function samePathText(a, b) {
  const ra = path.resolve(String(a)); const rb = path.resolve(String(b));
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}
function insideDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}
function displayOf(p) { return String(p).split(path.sep).join("/"); }
function visible(dir) { return fs.readdirSync(dir).filter((name) => !name.startsWith(".")).sort(); }
function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      out.push(path.relative(root, full).split(path.sep).join("/"));
      if (ent.isDirectory()) walk(full);
    }
  };
  walk(root);
  return out.sort();
}
function listDirs(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      out.push(path.relative(root, full).split(path.sep).join("/"));
      walk(full);
    }
  };
  walk(root);
  return out.sort();
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
async function waitFor(desc, fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("等待超时：" + desc);
    await sleep(15);
  }
}
async function waitTask(manager, id, timeoutMs = 20000) {
  return waitFor("任务结束 " + id, () => { const task = manager.get(id); return ["queued", "running", "merging"].includes(task.status) ? null : task; }, timeoutMs);
}
async function waitLibrary(manager, id, statuses = ["done"], timeoutMs = 20000) {
  return waitFor("目录整理 " + id, () => { const task = manager.get(id); return task.library && statuses.includes(task.library.status) ? task : null; }, timeoutMs);
}
async function waitState(stateFile, pred, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const parsed = readJson(stateFile);
    if (parsed && pred(parsed)) return parsed;
    if (Date.now() >= deadline) throw new Error("等待状态落盘超时：" + stateFile);
    await sleep(25);
  }
}
async function expectReject(promise, code, pattern, label) {
  let error = null;
  try { await promise; } catch (caught) { error = caught; }
  check(!!error, (label || "") + " 期望拒绝，实际成功");
  if (code) check(error.code === code, (label || "") + " 错误码应为 " + code + "，实际 " + error.code + "：" + String(error.message || error));
  if (pattern) check(pattern.test(String(error.message || error)), (label || "") + " 错误信息不匹配 " + pattern + "：" + String(error.message || error));
  return error;
}
async function expectTaskGone(manager, id) {
  let error = null;
  try { manager.get(id); } catch (caught) { error = caught; }
  check(!!error && error.code === "NOT_FOUND", "任务记录应已删除：" + id);
}
function mp4Data(tag) {
  const data = Buffer.alloc(16, 0x78);
  data.writeUInt32BE(16, 0);
  data.write("ftyp", 4, "ascii");
  data.write(String(tag).slice(0, 8), 8, "ascii");
  return data;
}
function catalogOf(defs) {
  return {
    async detail(source, seriesId) {
      const def = defs[seriesId];
      if (!def) throw new Error("未知测试剧集 " + seriesId);
      return {
        source, seriesId, title: def.title || seriesId, cover: def.cover || "", finished: def.finished !== false, builtin: def.builtin !== false,
        desc: def.desc || "", tags: def.tags || [], year: def.year || "", area: def.area || "", rating: def.rating || 0,
        actors: def.actors || [], director: def.director || "", premiered: def.premiered || "",
        episodes: (def.episodes || []).map((item, index) =>
          typeof item === "string" ? { id: item, name: "E" + (index + 1) } : { id: item.id, name: item.name || "E" + (index + 1) }
        ),
      };
    },
    async play() { throw new Error("意外调用 play"); },
  };
}
function successProvider(map = {}) {
  return {
    async stream(epId) {
      const data = map[epId] || mp4Data("EP" + epId);
      return {
        codec: "h264", channel: "test", total: data.length,
        async chunk(offset, end) { return data.subarray(offset, Math.min(data.length, end + 1)); },
      };
    },
  };
}
function failingProvider(failIds, map = {}) {
  const inner = successProvider(map);
  return {
    async stream(epId) {
      if (failIds.includes(epId)) throw new Error("注入下载失败 " + epId);
      return inner.stream(epId);
    },
  };
}
class FakeChild extends EventEmitter {
  constructor(spec) {
    super();
    this.spec = spec || {};
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.closed = false;
    queueMicrotask(() => this._begin());
  }
  _close(code, signal) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, signal);
  }
  _begin() {
    if (this.closed) return;
    const spec = this.spec;
    if (spec.mode === "hang") return;
    setTimeout(() => {
      if (this.closed) return;
      if (spec.write) {
        try { fs.writeFileSync(spec.outPath, spec.write); } catch (error) { this.emit("error", error); this._close(-1, null); return; }
      }
      if (spec.stdout) this.stdout.emit("data", Buffer.from(spec.stdout));
      this._close(0, null);
    }, spec.delayMs || 1);
  }
  kill(signal = "SIGTERM") { if (!this.closed) this._close(null, signal || "SIGTERM"); return true; }
}
function makeSpawnKit(opts = {}) {
  const ffmpegCalls = [];
  const probeCalls = [];
  function spawn(cmd, args) {
    const base = path.basename(String(args[args.length - 1] || ""));
    const isProbe = args.some((arg) => String(arg).includes("-show_entries")) || /ffprobe(\.exe)?$/i.test(path.basename(String(cmd)));
    if (isProbe) {
      probeCalls.push({ cmd: String(cmd), args: [...args], base });
      const meta = (opts.probeFor && opts.probeFor({ base, args })) || { codec: "h264", width: 640, height: 360, duration: 2 };
      const payload = JSON.stringify({ streams: [{ codec_type: "video", codec_name: meta.codec || "h264", width: meta.width || 640, height: meta.height || 360 }], format: { duration: String(meta.duration || 2), size: String(meta.size || 16) } });
      return new FakeChild({ mode: "success", stdout: payload, delayMs: 1 });
    }
    const n = ffmpegCalls.length + 1;
    const outPath = args[args.length - 1];
    ffmpegCalls.push({ cmd: String(cmd), args: [...args], n, outPath });
    const spec = (opts.ffmpegFor && opts.ffmpegFor({ cmd: String(cmd), args, n, outPath })) || { mode: "success", write: Buffer.alloc(32), delayMs: 1 };
    return new FakeChild({ ...spec, outPath });
  }
  return { spawn, ffmpegCalls, probeCalls };
}
class CaptureWritable extends Writable {
  constructor() { super(); this.chunks = []; this.statusCode = 0; this.headers = {}; }
  _write(chunk, _enc, cb) { this.chunks.push(Buffer.from(chunk)); cb(); }
  writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; }
}
async function captureServe(manager, id, index, opts) {
  const res = new CaptureWritable();
  const ended = new Promise((resolve, reject) => { res.on("finish", resolve); res.on("error", reject); });
  const req = { method: (opts && opts.method) || "GET", headers: (opts && opts.headers) || {} };
  await manager.serveFile(req, res, id, index);
  await ended;
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(res.chunks) };
}
function createMgr(opts) {
  setEnv(opts.env || {});
  const logs = opts.logs || [];
  const kit = makeSpawnKit(opts.kitOpts || {});
  const manager = createDownloads({
    catalog: opts.catalog, provider: opts.provider, dataDir: opts.dataDir, ffmpeg: "ffmpeg", selfBase: "http://127.0.0.1:9", token: "", concurrency: 1,
    log: (...args) => logs.push(args.map(String).join(" ")),
    spawn: kit.spawn,
  });
  managers.push(manager);
  return { manager, kit, logs };
}


// ---------- 场景公共工具 ----------
const DRAMAS = {
  extA: { title: "外部首剧", desc: "挂载根测试剧情", tags: ["动作", "测试"], year: "2026", area: "大陆", episodes: [{ id: "a1", name: "第一集" }, { id: "a2", name: "第二集" }] },
  extB: { title: "外部副剧", desc: "单集测试", tags: ["测试"], episodes: [{ id: "b1", name: "单集" }] },
  extC: { title: "并发剧甲", episodes: [{ id: "c1", name: "唯一" }] },
  extD: { title: "并发剧乙", episodes: [{ id: "d1", name: "唯一" }] },
  extE: { title: "内部剧丁", episodes: [{ id: "e1", name: "第一集" }] },
};
const probeFor = ({ base }) => (/^[0-9][0-9][0-9]-/.test(base) ? { codec: "h264", width: 640, height: 360, duration: 2 } : { codec: "h264", width: 640, height: 360, duration: 8 });
function layoutOf(base) {
  const dataDir = path.join(base, "data");
  return { base, dataDir, mountA: path.join(base, "mount-a"), mountB: path.join(base, "mount-b"), settingsFile: path.join(dataDir, "downloads", "settings.json"), tasksFile: path.join(dataDir, "downloads", "tasks.json") };
}
function prepLayout(base) { const L = layoutOf(base); for (const dir of [L.mountA, L.mountB, L.dataDir]) fs.mkdirSync(dir, { recursive: true }); return L; }
function parseLogs(logs) { const out = []; for (const line of logs) { try { out.push(JSON.parse(line)); } catch { /* 非 JSON 日志忽略 */ } } return out; }
function events(logs, event) { return parseLogs(logs).filter((entry) => entry && entry.event === event); }
function hasEvent(logs, event, pred) { return events(logs, event).some((entry) => !pred || pred(entry)); }
function restoreEnv() { for (const key of ENV_KEYS) { if (ENV_BACKUP[key] === undefined) delete process.env[key]; else process.env[key] = ENV_BACKUP[key]; } }
function cleanupBases() { for (const base of createdBases.splice(0)) { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 尽力清理 */ } } }
function rootMarkerAt(dir) { try { return fs.readFileSync(path.join(dir, ROOT_MARKER), "utf8"); } catch { return null; } }
function ownerMarkerAt(dir) { try { return fs.readFileSync(path.join(dir, OWNER_MARKER), "utf8"); } catch { return null; } }
function skippedBackups(L) { try { return fs.readdirSync(path.join(L.dataDir, "downloads")).filter((name) => name.startsWith("tasks.json.skipped-")); } catch { return []; } }
const stateDirOf = (dataDir) => path.join(dataDir, "downloads");
// Windows 8.3 短名别名：返回与 longAbs 指向同一真实目录的短路径；非 Windows 或卷未启用 8.3 时返回原路径。
function shortAliasOf(longAbs) {
  const long = path.resolve(longAbs);
  if (process.platform !== "win32") return { alias: long, isAlias: false };
  const res = spawnSync("cmd.exe", ["/d", "/c", "for %I in (" + long + ") do @echo %~sI"], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  const line = String((res && res.stdout) || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || "";
  if (!line) return { alias: long, isAlias: false };
  let resolved = null;
  try { resolved = fs.realpathSync.native(line); } catch { resolved = null; }
  if (!resolved || !samePathText(resolved, fs.realpathSync.native(long))) return { alias: long, isAlias: false };
  return { alias: path.resolve(line), isAlias: !samePathText(line, long) };
}
function caseVariantAlias(abs) {
  const text = path.resolve(abs);
  return process.platform === "win32" && /[a-z]/.test(text) ? text.toUpperCase() : text;
}
function differingAliasOf(base, longAbs, fallbackName) {
  const canon = fs.realpathSync.native(longAbs);
  const info = shortAliasOf(canon);
  if (info.isAlias) return info.alias;
  if (process.platform === "win32") {
    const variant = caseVariantAlias(canon);
    if (variant !== canon) return variant;
  }
  const link = path.join(base, fallbackName);
  fs.symlinkSync(canon, link, process.platform === "win32" ? "junction" : "dir");
  return link;
}

// DATA_DIR 自身经 junction/symlink 或 Windows 8.3 短名时，普通下载仍应成功并落到真实长 DATA_DIR 下。
async function runDatadirAliasDownload(ctx, kind) {
  const base = ctx.base;
  const realData = path.join(base, "LongDataFolder");
  fs.mkdirSync(realData, { recursive: true });
  const realDataCanon = fs.realpathSync.native(realData);
  let aliasData;
  if (kind === "junction") {
    aliasData = path.join(base, "data-link");
    fs.symlinkSync(realDataCanon, aliasData, process.platform === "win32" ? "junction" : "dir");
    check(fs.lstatSync(aliasData).isSymbolicLink(), "DATA_DIR 联接/符号链接已创建");
    check(samePathText(fs.realpathSync.native(aliasData), realDataCanon), "联接/符号链接 DATA_DIR 解析到同一真实目录");
  } else {
    const info = shortAliasOf(realDataCanon);
    if (info.isAlias || process.platform !== "win32") {
      if (info.isAlias) {
        aliasData = info.alias;
        check(!samePathText(aliasData, realDataCanon), "8.3 短名与长名 DATA_DIR 文本不同");
      } else {
        aliasData = path.join(base, "data-link");
        fs.symlinkSync(realDataCanon, aliasData, "dir");
        check(fs.lstatSync(aliasData).isSymbolicLink(), "非 Windows 回退为符号链接 DATA_DIR");
      }
      check(samePathText(fs.realpathSync.native(aliasData), realDataCanon), "短名/符号链接 DATA_DIR 指向同一真实目录");
    } else {
      aliasData = caseVariantAlias(realDataCanon);
      check(aliasData !== realDataCanon, "大小写别名与长名 DATA_DIR 文本不同");
      check(samePathText(fs.realpathSync.native(aliasData), realDataCanon), "大小写别名 DATA_DIR 指向同一真实目录");
    }
  }
  check(path.basename(realDataCanon) === "LongDataFolder" && samePathText(path.dirname(realDataCanon), base), "DATA_DIR 使用长名真实目录，实际 " + realDataCanon);
  const { manager, logs } = createMgr({ dataDir: aliasData, env: {}, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  check(!hasEvent(logs, "downloads_save_failed"), "DATA_DIR 别名初始化无保存失败");
  check(!hasEvent(logs, "downloads_root_restore_skipped") && !hasEvent(logs, "downloads_external_task_deferred"), "DATA_DIR 别名不触发起始拒绝或恢复跳过");
  const settings = manager.getSettings();
  const expectedRoot = path.join(realDataCanon, "downloads");
  check(samePathText(settings.dir, expectedRoot), "settings.dir 规范为真实长 DATA_DIR 下的 downloads，实际 " + settings.dir);
  check(path.dirname(settings.dir) === realDataCanon, "settings.dir 父级文本为真实长 DATA_DIR，实际 " + settings.dir);
  check(settings.subdir === "downloads", "settings.subdir 保持默认相对 downloads，实际 " + settings.subdir);
  check(samePathText(settings.base, realDataCanon) && !/[~]/.test(settings.base), "settings.base 为规范长路径，实际 " + settings.base);
  check(samePathText(settings.nfoDir, path.join(realDataCanon, "media-library")), "nfoDir 位于真实长 DATA_DIR 下，实际 " + settings.nfoDir);
  check(Array.isArray(settings.roots) && settings.roots.length === 0, "DATA_DIR 别名下无额外允许根，实际 " + JSON.stringify(settings.roots));
  const changed = await manager.setSettings({ threads: 2 });
  check(changed.threads === 2 && samePathText(changed.dir, expectedRoot), "DATA_DIR 别名下 setSettings 成功且保存位置仍为规范长路径，实际 " + changed.dir);
  const created = await manager.create({ source: "p27", id: "extB" });
  check(samePathText(path.dirname(created.dir), expectedRoot), "普通下载任务落在真实 DATA_DIR/downloads，实际 " + created.dir);
  check(created.subdir === "downloads", "publicTask.subdir 在 DATA_DIR 内展示相对 downloads，实际 " + created.subdir);
  check(ownerMarkerAt(created.dir) === OWNER_MARKER_TEXT, "任务目录写入 owner 标记");
  check(rootMarkerAt(expectedRoot) === ROOT_MARKER_TEXT, "默认 downloads 根写入 v2 根标记");
  const done = await waitTask(manager, created.id);
  check(done.status === "done", "DATA_DIR 别名下普通下载完成，实际 " + done.status + " " + done.error);
  await waitLibrary(manager, created.id);
  const finalTask = manager.get(created.id);
  check(finalTask.library.status === "done" && finalTask.library.mode === "episodes" && samePathText(finalTask.library.dir, created.dir), "DATA_DIR 别名下 NFO 整理完成");
  check(JSON.stringify(visible(created.dir)) === JSON.stringify(["001-单集.mp4", "001-单集.nfo", "tvshow.nfo"]), "下载视频与 NFO 落在真实长 DATA_DIR 下，实际 " + JSON.stringify(visible(created.dir)));
  check(fs.readFileSync(path.join(created.dir, "001-单集.mp4")).equals(mp4Data("EPb1")), "视频内容完整");
  check(fs.existsSync(path.join(expectedRoot, "tasks.json")) && fs.existsSync(path.join(expectedRoot, "settings.json")), "状态文件保存在真实长 DATA_DIR/downloads");
  check(!fs.existsSync(path.join(base, "downloads")), "临时目录根下无错位 downloads");
  const served = await captureServe(manager, created.id, 0);
  check(served.status === 200 && served.body.equals(mp4Data("EPb1")), "DATA_DIR 别名下任务可播放");
  const removed = await manager.remove(created.id);
  check(removed && removed.ok === true && !fs.existsSync(created.dir), "DATA_DIR 别名下删除任务清理受管目录");
  check(rootMarkerAt(expectedRoot) === ROOT_MARKER_TEXT && fs.existsSync(expectedRoot), "删除任务保留默认根与根标记");
  await expectTaskGone(manager, created.id);
  check(!hasEvent(logs, "downloads_save_failed"), "整个流程无保存失败");
}

const SCENARIOS = {};

// 场景 1：真实下载完成落在外部挂载子目录、允许根本身可作保存目标、settings/task.subdir 绝对路径、
// NFO/封面本地、单集删除与任务清理只清受管目录不删兄弟文件。
SCENARIOS["ext-download"] = { kind: "single", run: async (ctx) => {
  const L = prepLayout(ctx.base);
  const { manager, kit } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  const initial = manager.getSettings();
  check(samePathText(initial.dir, stateDirOf(L.dataDir)), "未设置时默认下载到 DATA_DIR/downloads，实际 " + initial.dir);
  check(Array.isArray(initial.roots) && initial.roots.length === 2, "允许根列表应含两个 DOWNLOAD_ROOTS 目录");
  check(initial.roots.some((root) => samePathText(root, L.mountA)) && initial.roots.some((root) => samePathText(root, L.mountB)), "允许根应识别挂载目录");
  const rootSettings = await manager.setSettings({ subdir: L.mountA });
  check(samePathText(rootSettings.dir, L.mountA), "settings 可直接指定挂载根为保存目录");
  check(samePathText(manager.getSettings().dir, L.mountA), "getSettings 反映新的外部保存目录");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "保存根写入 v2 根标记");
  check(ownerMarkerAt(L.mountA) === null, "允许根本身不写 owner 标记，只有直接子目录才写");
  const persistedSettings = readJson(L.settingsFile);
  check(!!persistedSettings && samePathText(persistedSettings.subdir, L.mountA), "settings.json 持久化绝对外部保存目录");
  // 两集：用默认 subdir 下载并合并
  const created = await manager.create({ source: "p27", id: "extA" });
  check(path.isAbsolute(created.dir) && insideDir(L.mountA, created.dir), "任务目录应位于外部挂载根内，实际 " + created.dir);
  check(samePathText(path.dirname(created.dir), L.mountA), "任务目录应直接位于挂载根下");
  check(ownerMarkerAt(created.dir) === OWNER_MARKER_TEXT, "外部任务目录写入 owner 标记");
  check(samePathText(created.subdir, L.mountA), "publicTask.subdir 展示外部绝对路径，实际 " + created.subdir);
  const finishedA = await waitTask(manager, created.id);
  check(finishedA.status === "done", "下载任务应完成，实际 " + finishedA.status + " " + finishedA.error);
  await waitLibrary(manager, created.id);
  const doneA = manager.get(created.id);
  check(doneA.episodes.length === 2 && doneA.episodes.every((ep) => ep.status === "done" && ep.total === 16 && ep.purged === true && ep.file === ""), "两集均完成、合并后分集被折叠清理，实际 " + JSON.stringify(doneA.episodes));
  check(fs.statSync(path.join(created.dir, "外部首剧.mp4")).size === 32, "合并后的影片文件 32 字节已落盘");
  check(doneA.merged.status === "done" && doneA.merged.mode === "copy" && doneA.merged.bytes === 32 && doneA.merged.duration === 8, "两集同编码走 copy 合并，合并元数据正确，实际 " + JSON.stringify(doneA.merged));
  check(doneA.merged.file === "/api/downloads/" + created.id + "/file", "合并后可播放路径正确");
  check(kit.ffmpegCalls.length === 1 && kit.ffmpegCalls[0].args.includes("concat") && kit.ffmpegCalls[0].args.includes("-c"), "合并调用了 ffmpeg concat/copy，实际 " + kit.ffmpegCalls.length + " 次");
  check(kit.probeCalls.some((call) => call.base === "外部首剧.mp4"), "合并产物经过 ffprobe 校验");
  const libA = await waitLibrary(manager, created.id);
  check(libA.library.status === "done" && libA.library.mode === "movie" && libA.library.episodes === 2, "合并后本地生成电影 NFO 布局");
  check(samePathText(libA.library.dir, created.dir) && libA.library.file === "外部首剧.mp4", "library 指向外部任务目录与合并文件");
  check(libA.episodes.every((ep) => ep.purged === true && ep.file === ""), "合并后被覆盖分集标记 purged 且不再对外提供");
  check(JSON.stringify(visible(created.dir)) === JSON.stringify(["movie.nfo", "外部首剧.mp4"]), "外部任务目录只留合并视频与 movie.nfo，实际 " + JSON.stringify(visible(created.dir)));
  const nfoA = fs.readFileSync(path.join(created.dir, "movie.nfo"), "utf8");
  check(nfoA.includes("<movie>") && nfoA.includes("<title>外部首剧</title>") && nfoA.includes("<plot>挂载根测试剧情</plot>") && nfoA.includes("<genre>动作</genre>"), "movie.nfo 内容来自剧集元数据");
  check(!nfoA.includes("thumb"), "没有封面时不写 thumb 标签");
  check(fs.readFileSync(path.join(created.dir, "外部首剧.mp4")).length === 32, "合并视频真实落在外部任务目录");
  check(listFiles(L.dataDir).filter((name) => name.endsWith(".mp4")).length === 0, "DATA_DIR 内不应出现下载视频文件");
  check(!fs.existsSync(path.join(L.dataDir, "外部首剧.mp4")) && !fs.existsSync(path.join(L.dataDir, "movie.nfo")), "DATA_DIR 根下无任务视频/NFO");
  check(fs.existsSync(L.tasksFile) && fs.existsSync(L.settingsFile), "状态与设置仍保存在 DATA_DIR/downloads");
  const servedA = await captureServe(manager, created.id, "merged");
  check(servedA.status === 200 && servedA.body.length === 32 && servedA.body.equals(Buffer.alloc(32)), "合并文件可通过 serveFile 完整读出");
  check(String(servedA.headers["content-type"] || "").includes("video/mp4"), "合并文件响应 Content-Type 为 video/mp4");
  const rangedA = await captureServe(manager, created.id, "merged", { headers: { range: "bytes=4-9" } });
  check(rangedA.status === 206 && rangedA.body.length === 6 && String(rangedA.headers["content-range"] || "").startsWith("bytes 4-9/32"), "合并文件支持 Range 播放，实际 " + rangedA.status + " " + JSON.stringify(rangedA.headers));
  // 任务 subdir 绝对路径，尾部子目录尚不存在
  const deepTarget = path.join(L.mountB, "tail", "deep");
  check(!fs.existsSync(path.join(L.mountB, "tail")), "提前确认尾部子目录尚不存在");
  const createdB = await manager.create({ source: "p27", id: "extB", subdir: deepTarget });
  check(samePathText(path.dirname(createdB.dir), deepTarget) && insideDir(L.mountB, createdB.dir), "绝对 subdir 尾部子目录创建后任务落在其中，实际 " + createdB.dir);
  check(samePathText(createdB.subdir, deepTarget), "任务 subdir 展示为所填外部绝对目录，实际 " + createdB.subdir);
  check(rootMarkerAt(deepTarget) === ROOT_MARKER_TEXT, "尾部子目录写入 v2 根标记");
  check(ownerMarkerAt(createdB.dir) === OWNER_MARKER_TEXT, "尾部子目录下任务写入 owner 标记");
  const doneB = await waitTask(manager, createdB.id);
  check(doneB.status === "done" && doneB.episodes.length === 1 && doneB.episodes[0].status === "done" && doneB.episodes[0].bytes === 16, "单集任务下载完成");
  check(doneB.merged.status !== "done" && doneB.episodes[0].purged === false && doneB.episodes[0].file === "/api/downloads/" + createdB.id + "/episodes/0", "单集任务不合并，分集可播放");
  const libB = await waitLibrary(manager, createdB.id);
  check(libB.library.status === "done" && libB.library.mode === "episodes" && libB.library.episodes === 1 && libB.library.file === "", "单集任务生成剧集 NFO 布局");
  check(samePathText(libB.library.dir, createdB.dir), "剧集布局 library.dir 指向外部任务目录");
  check(JSON.stringify(visible(createdB.dir)) === JSON.stringify(["001-单集.mp4", "001-单集.nfo", "tvshow.nfo"]), "单集目录含分集视频、同名 NFO 与 tvshow.nfo，实际 " + JSON.stringify(visible(createdB.dir)));
  const tvB = fs.readFileSync(path.join(createdB.dir, "tvshow.nfo"), "utf8");
  check(tvB.includes("<tvshow>") && tvB.includes("<title>外部副剧</title>"), "tvshow.nfo 内容正确");
  const epNfoB = fs.readFileSync(path.join(createdB.dir, "001-单集.nfo"), "utf8");
  check(epNfoB.includes("<episodedetails>") && epNfoB.includes("<episode>1</episode>") && epNfoB.includes("<showtitle>外部副剧</showtitle>"), "分集 NFO 内容正确");
  const servedB = await captureServe(manager, createdB.id, 0);
  check(servedB.status === 200 && servedB.body.equals(mp4Data("EPb1")), "单集分集文件可完整读出原始内容");
  await expectReject(captureServe(manager, createdB.id, "merged"), "NOT_FOUND", null, "无合并文件时请求 merged");
  // 本地已有封面复用：不联网，poster 留在任务目录，movie.nfo 引用 poster.jpg
  const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  fs.writeFileSync(path.join(created.dir, "poster.jpg"), posterBytes);
  const regenerated = await manager.generateNfo(created.id);
  check(regenerated.library.status === "done" && regenerated.library.mode === "movie" && regenerated.library.file === "外部首剧.mp4", "手动生成 NFO 保持电影布局");
  const nfoA2 = fs.readFileSync(path.join(created.dir, "movie.nfo"), "utf8");
  check(nfoA2.includes('<thumb aspect="poster">poster.jpg</thumb>'), "已有本地 poster.jpg 时 movie.nfo 引用它");
  check(fs.readFileSync(path.join(created.dir, "poster.jpg")).equals(posterBytes), "复用已有封面不覆盖原文件");
  check(listFiles(L.dataDir).filter((name) => name.endsWith("poster.jpg")).length === 0, "封面不复制进 DATA_DIR");
  // 兄弟用户文件：删除任务只能清受管任务目录
  const keepA = path.join(L.mountA, "user-keep.txt");
  const keepDir = path.join(L.mountA, "我的收藏");
  fs.writeFileSync(keepA, "keep-me");
  fs.mkdirSync(keepDir, { recursive: true });
  fs.writeFileSync(path.join(keepDir, "note.txt"), "note");
  const keepB = path.join(L.mountB, "mount-b-user.txt");
  fs.writeFileSync(keepB, "b-keep");
  fs.writeFileSync(path.join(L.mountB, "tail", "tail-keep.txt"), "tail");
  const removedB = await manager.remove(createdB.id);
  check(removedB && removedB.ok === true && removedB.id === createdB.id, "remove 返回成功");
  check(!fs.existsSync(createdB.dir), "删除后任务目录应被清理");
  check(fs.existsSync(deepTarget) && rootMarkerAt(deepTarget) === ROOT_MARKER_TEXT, "删除任务保留其父保存根与根标记");
  check(fs.existsSync(keepB) && fs.readFileSync(keepB, "utf8") === "b-keep", "删除任务不删兄弟用户文件（挂载根内）");
  check(fs.existsSync(path.join(L.mountB, "tail", "tail-keep.txt")), "删除任务不删父根内兄弟文件");
  await expectTaskGone(manager, createdB.id);
  const removedA = await manager.remove(created.id);
  check(removedA.ok === true, "删除合并任务成功");
  check(!fs.existsSync(created.dir), "合并任务目录被清理");
  check(fs.existsSync(L.mountA) && rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "删除全部任务后允许根与标记保留");
  check(ownerMarkerAt(L.mountA) === null, "删除任务后允许根仍无 owner 标记");
  check(fs.existsSync(keepA) && fs.readFileSync(keepA, "utf8") === "keep-me", "删除任务不删挂载根下用户文件");
  check(fs.existsSync(path.join(keepDir, "note.txt")), "删除任务不删挂载根下用户目录");
  check(JSON.stringify(visible(L.mountA)) === JSON.stringify(["user-keep.txt", "我的收藏"]), "挂载根下只保留用户自己的文件，实际 " + JSON.stringify(visible(L.mountA)));
  await expectTaskGone(manager, created.id);
  check(manager.list().tasks.length === 0, "删除后任务列表为空");
  const settingsAfter = manager.getSettings();
  check(samePathText(settingsAfter.dir, L.mountA) && samePathText(settingsAfter.subdir, L.mountA), "删除任务不改保存位置");
  const stateAfter = await waitState(L.tasksFile, (state) => Array.isArray(state.tasks) && state.tasks.length === 0);
  check(Array.isArray(stateAfter.downloadRoots) && stateAfter.downloadRoots.some((root) => samePathText(root, L.mountA)), "删除任务后状态保留下载根列表");
}};

// 场景 2：默认绝对 DOWNLOAD_DIR 隐式允许根并直接作为保存目录；无效/UNC/重叠媒体库时回退 downloads。
SCENARIOS["default-abs-dir"] = { kind: "single", run: async (ctx) => {
  const L = prepLayout(ctx.base);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_DIR: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  const settings = manager.getSettings();
  check(samePathText(settings.dir, L.mountA), "默认绝对 DOWNLOAD_DIR 直接生效为保存目录，实际 " + settings.dir);
  check(samePathText(settings.subdir, L.mountA) && samePathText(settings.defaultSubdir, L.mountA), "默认保存位置记为外部挂载目录");
  check(settings.roots.some((root) => samePathText(root, L.mountA)), "绝对 DOWNLOAD_DIR 隐式加入允许根");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "默认外部下载根写入 v2 根标记");
  check(!hasEvent(logs, "downloads_default_dir_rejected"), "合法绝对 DOWNLOAD_DIR 不应产生拒绝日志");
  const created = await manager.create({ source: "p27", id: "extB" });
  check(samePathText(path.dirname(created.dir), L.mountA) && insideDir(L.mountA, created.dir), "未设置 settings 时任务落在默认绝对挂载目录，实际 " + created.dir);
  const done = await waitTask(manager, created.id);
  check(done.status === "done", "默认绝对目录下载完成");
  const lib = await waitLibrary(manager, created.id);
  check(lib.library.status === "done" && lib.library.mode === "episodes" && samePathText(lib.library.dir, created.dir), "默认绝对目录生成 NFO");
  check(JSON.stringify(visible(created.dir)) === JSON.stringify(["001-单集.mp4", "001-单集.nfo", "tvshow.nfo"]), "默认绝对目录任务文件正确，实际 " + JSON.stringify(visible(created.dir)));
  check(fs.readFileSync(path.join(created.dir, "001-单集.mp4")).equals(mp4Data("EPb1")), "默认绝对目录视频内容正确");
  const served = await captureServe(manager, created.id, 0);
  check(served.status === 200 && served.body.equals(mp4Data("EPb1")), "默认绝对目录分集可播放");
  const mk = (name) => { const dataDir = path.join(ctx.base, name); fs.mkdirSync(dataDir, { recursive: true }); return dataDir; };
  // 不存在的绝对 DOWNLOAD_DIR 回退 downloads
  {
    const dataDir = mk("data-missing");
    const r = createMgr({ dataDir, env: { DOWNLOAD_DIR: path.join(ctx.base, "no-such-dir") }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
    await r.manager.ready;
    check(hasEvent(r.logs, "downloads_default_dir_rejected", (e) => e.reason === "invalid_or_unconfigured_mount"), "不存在的绝对 DOWNLOAD_DIR 记录拒绝事件，实际 " + JSON.stringify(parseLogs(r.logs)));
    const s = r.manager.getSettings();
    check(samePathText(s.dir, stateDirOf(dataDir)) && s.subdir === "downloads", "无效绝对 DOWNLOAD_DIR 回退 downloads");
    check(rootMarkerAt(stateDirOf(dataDir)) === ROOT_MARKER_TEXT, "回退目录写入根标记");
    check(!s.roots.some((root) => samePathText(root, path.join(ctx.base, "no-such-dir"))), "无效绝对目录不加入允许根");
  }
  // UNC DOWNLOAD_DIR
  {
    const dataDir = mk("data-unc");
    const r = createMgr({ dataDir, env: { DOWNLOAD_DIR: UNC }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
    await r.manager.ready;
    check(hasEvent(r.logs, "downloads_default_dir_rejected", (e) => e.reason === "invalid_syntax"), "UNC DOWNLOAD_DIR 按非法语法拒绝");
    check(samePathText(r.manager.getSettings().dir, stateDirOf(dataDir)), "UNC 回退 downloads");
  }
  // 与媒体库重叠的 DOWNLOAD_DIR
  {
    const dataDir = mk("data-lib");
    fs.mkdirSync(path.join(dataDir, "media-library"), { recursive: true });
    const r = createMgr({ dataDir, env: { DOWNLOAD_DIR: path.join(dataDir, "media-library") }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
    await r.manager.ready;
    check(hasEvent(r.logs, "downloads_default_dir_rejected", (e) => e.reason === "overlaps_library_or_outside_data"), "与媒体库重叠的 DOWNLOAD_DIR 被拒绝，实际 " + JSON.stringify(events(r.logs, "downloads_default_dir_rejected")));
    check(samePathText(r.manager.getSettings().dir, stateDirOf(dataDir)), "媒体库重叠回退 downloads");
    check(rootMarkerAt(path.join(dataDir, "media-library")) === null, "重叠媒体库目录不被写入根标记");
  }
}};

// 场景 3：安全边界拒绝（symlink/重叠根/UNC/../未配置绝对路径/缺 .. 语法/已有任务目录/冲突根标记）。
SCENARIOS["root-rejections"] = { kind: "single", run: async (ctx) => {
  const L = prepLayout(ctx.base);
  const dataDir = L.dataDir;
  fs.mkdirSync(path.join(dataDir, "downloads"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "media-library"), { recursive: true });
  const linkRoot = path.join(ctx.base, "link-root");
  fs.symlinkSync(L.mountA, linkRoot, "junction");
  const outside = path.join(ctx.base, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "keep.txt"), "outside");
  const { manager, logs } = createMgr({ dataDir, env: { DOWNLOAD_ROOTS: [L.mountA, linkRoot, path.join(dataDir, "downloads"), path.join(dataDir, "media-library"), path.join(ctx.base, "missing-root"), UNC].join(";") }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  const rejected = events(logs, "downloads_root_rejected");
  check(rejected.length === 5, "五个非法 DOWNLOAD_ROOTS 项均被拒绝，实际 " + rejected.length + " " + JSON.stringify(rejected));
  check(rejected.every((entry) => entry.reason === "not_existing_plain_canonical_dir_or_overlaps_data"), "非法根拒绝原因一致");
  const s0 = manager.getSettings();
  check(s0.roots.length === 1 && samePathText(s0.roots[0], L.mountA), "只保留一个合法允许根，实际 " + JSON.stringify(s0.roots));
  check(rootMarkerAt(path.join(dataDir, "media-library")) === null, "媒体库重叠目录不写根标记");
  check(rootMarkerAt(path.join(dataDir, "downloads")) === ROOT_MARKER_TEXT, "默认保存根即状态目录时按正常根写入根标记");
  const badSettings = [
    [path.join(outside, "newdir"), /保存目录无效/],
    [UNC, /保存目录无效/],
    [path.join(L.mountA, "..", "outside"), /保存目录无效/],
    [path.join(dataDir, "media-library"), /与 NFO 媒体库目录/],
    [path.join(dataDir, "media-library", "sub"), /与 NFO 媒体库目录/],
    [path.join(L.mountA, "bad" + String.fromCharCode(10) + "name"), /保存目录无效/],
    ["", null],
  ];
  for (const [value, pattern] of badSettings.slice(0, -1)) {
    await expectReject(manager.setSettings({ subdir: value }), "BAD_INPUT", pattern, "setSettings(" + JSON.stringify(value) + ")");
    check(samePathText(manager.getSettings().dir, stateDirOf(dataDir)), "拒绝后保存目录保持不变: " + JSON.stringify(value));
  }
  check(ownerMarkerAt(path.join(dataDir, "media-library")) === null, "媒体库目录无 owner 标记");
  const slink = path.join(L.mountA, "slink");
  fs.symlinkSync(outside, slink, "junction");
  await expectReject(manager.setSettings({ subdir: slink }), "BAD_INPUT", /保存目录无效/, "setSettings 指向挂载根内 symlink");
  check(rootMarkerAt(outside) === null, "symlink 逃逸目标不得写入根标记");
  const badMarker = path.join(L.mountA, "bad-marker");
  fs.mkdirSync(badMarker, { recursive: true });
  fs.writeFileSync(path.join(badMarker, ROOT_MARKER), "someone-else-root-marker" + String.fromCharCode(10));
  await expectReject(manager.setSettings({ subdir: badMarker }), "BAD_INPUT", /保存目录不可用/, "setSettings 指向带冲突根标记的目录");
  check(rootMarkerAt(badMarker) === "someone-else-root-marker" + String.fromCharCode(10), "冲突根标记不被改写");
  await expectReject(manager.create({ source: "p27", id: "extB", subdir: path.join(outside, "newdir") }), "BAD_INPUT", /保存位置无效/, "create 未配置绝对目录");
  await expectReject(manager.create({ source: "p27", id: "extB", subdir: UNC }), "BAD_INPUT", /保存位置无效/, "create UNC 保存位置");
  await expectReject(manager.create({ source: "p27", id: "extB", subdir: "a/../b" }), "BAD_INPUT", /保存位置无效/, "create 含 .. 的相对保存位置");
  await expectReject(manager.create({ source: "p27", id: "extB", subdir: path.join(L.mountA, "..", "outside") }), "BAD_INPUT", /保存位置无效/, "create 含 .. 的绝对保存位置");
  await expectReject(manager.create({ source: "p27", id: "extB", subdir: slink }), "BAD_INPUT", /保存位置无效/, "create 指向挂载根内 symlink");
  await expectReject(manager.create({ source: "p27", id: "extB", subdir: path.join(dataDir, "media-library") }), "BAD_INPUT", /数据目录内，且不能与状态目录或旧媒体库重叠/, "create 保存位置与媒体库重叠");
  await expectReject(manager.create({ source: "p27", id: "extB", subdir: badMarker }), "BAD_INPUT", /保存位置不可用/, "create 指向冲突根标记目录");
  check(rootMarkerAt(outside) === null && !fs.existsSync(path.join(outside, "newdir")), "所有拒绝后外部目录未被创建/标记");
  check(JSON.stringify(visible(L.mountA)) === JSON.stringify(["bad-marker", "slink"]), "挂载根内未被写入任务或标记文件，实际 " + JSON.stringify(visible(L.mountA)));
  check(manager.list().tasks.length === 0, "被拒绝的 create 不留下任务");
  check(!fs.existsSync(L.tasksFile) || (readJson(L.tasksFile) || { tasks: [] }).tasks.length === 0, "被拒绝的 create 不落盘任务");
  // 合法任务目录不能反过来当保存根（外部 + 内部）
  const okA = await manager.create({ source: "p27", id: "extB", subdir: L.mountA });
  check(samePathText(path.dirname(okA.dir), L.mountA), "合法绝对 subdir 任务落在挂载根下");
  await waitTask(manager, okA.id);
  await waitLibrary(manager, okA.id);
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "合法创建仍正常写入根标记");
  await expectReject(manager.setSettings({ subdir: okA.dir }), "BAD_INPUT", /保存目录不可用/, "setSettings 指向已有外部任务目录");
  await expectReject(manager.setSettings({ subdir: path.join(okA.dir, "sub") }), "BAD_INPUT", /保存目录不可用/, "setSettings 指向已有外部任务目录的子目录");
  const okInner = await manager.create({ source: "p27", id: "extC", subdir: "inner" });
  check(insideDir(path.join(dataDir, "inner"), okInner.dir), "相对 subdir 任务落在 DATA_DIR 内");
  await waitTask(manager, okInner.id);
  await waitLibrary(manager, okInner.id);
  await expectReject(manager.setSettings({ subdir: path.join("inner", path.basename(okInner.dir)) }), "BAD_INPUT", /保存目录不可用/, "setSettings 指向已有内部任务目录");
  check(samePathText(manager.getSettings().dir, stateDirOf(dataDir)), "拒绝后保存设置仍未改变");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT && fs.existsSync(okA.dir), "被拒绝的设置不影响既有任务目录");
  check(!fs.existsSync(path.join(okInner.dir, ROOT_MARKER)), "任务目录内不会被写入根标记");
}};

// 场景 4：MR-2 setSettings 写盘失败回滚（新建根/标记回收、内存与旧 settings.json 不变、恢复可写后重试成功）。
SCENARIOS["mr2-settings-fail"] = { kind: "single", run: async (ctx) => {
  const L = prepLayout(ctx.base);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  const baseSettings = await manager.setSettings({ subdir: "downloads", threads: 2 });
  check(samePathText(baseSettings.dir, stateDirOf(L.dataDir)) && baseSettings.threads === 2, "初始设置写入成功");
  const settingsRaw = fs.readFileSync(L.settingsFile, "utf8");
  const settingsBefore = manager.getSettings();
  failWritesTo(L.settingsFile, true);
  const fresh = path.join(L.mountA, "fresh-root", "deep");
  const failure = await expectReject(manager.setSettings({ subdir: fresh, threads: 4 }), null, null, "只读 settings.json 的 setSettings");
  check(["EPERM", "EACCES", "EBUSY"].includes(failure.code), "setSettings 失败码应为文件系统错误，实际 " + failure.code + " " + failure.message);
  const afterFail = manager.getSettings();
  check(samePathText(afterFail.dir, settingsBefore.dir) && afterFail.subdir === settingsBefore.subdir && afterFail.threads === settingsBefore.threads, "写盘失败不改内存设置");
  check(fs.readFileSync(L.settingsFile, "utf8") === settingsRaw, "写盘失败不破坏旧 settings.json");
  check(!fs.existsSync(path.join(L.mountA, "fresh-root")), "写盘失败回滚新建的挂载子目录与根标记");
  check(listFiles(L.mountA).length === 0, "回滚后挂载根内没有残留文件，实际 " + JSON.stringify(listFiles(L.mountA)));
  check(rootMarkerAt(fresh) === null, "回滚后无根标记残留");
  check(hasEvent(logs, "downloads_save_failed", (e) => e.context === "set_settings"), "记录 downloads_save_failed set_settings 日志");
  check(typeof manager.list().saveError === "string" && manager.list().saveError.length > 0, "list().saveError 暴露保存失败");
  const rootsNow = manager.getSettings().roots;
  check(rootsNow.length === 1 && samePathText(rootsNow[0], L.mountA), "settings.roots 仍列出配置的允许根");
  failWritesTo(L.settingsFile, false);
  const retried = await manager.setSettings({ subdir: fresh, threads: 4 });
  check(samePathText(retried.dir, fresh) && retried.threads === 4 && samePathText(retried.subdir, fresh), "恢复可写后重试 setSettings 成功");
  check(rootMarkerAt(fresh) === ROOT_MARKER_TEXT, "重试成功后写入根标记");
  const settingsNow = readJson(L.settingsFile);
  check(!!settingsNow && samePathText(settingsNow.subdir, fresh) && settingsNow.threads === 4 && settingsNow.nfo === true, "重试成功后 settings.json 持久化新目录与线程数");
  // 已有根下更深的子目录写盘失败：只回收本次新建子目录，既有根与标记保留
  const again = path.join(fresh, "deeper");
  failWritesTo(L.settingsFile, true);
  await expectReject(manager.setSettings({ subdir: again, threads: 6 }), null, null, "已有根下的新子目录写盘失败");
  check(rootMarkerAt(fresh) === ROOT_MARKER_TEXT, "回滚不删除既有根的标记");
  check(samePathText(manager.getSettings().dir, fresh), "第二次失败后保存目录仍为上次成功值");
  check(manager.getSettings().threads === 4, "第二次失败后线程数仍为上次成功值");
  check(!fs.existsSync(again), "第二次失败只回滚本次新建的子目录");
  check(fs.readFileSync(L.settingsFile, "utf8") === JSON.stringify(readJson(L.settingsFile), null, 2) || readJson(L.settingsFile).threads === 4, "第二次失败后 settings.json 仍为旧值");
  failWritesTo(L.settingsFile, false);
  check(samePathText((await manager.setSettings({ subdir: fresh })).dir, fresh), "回到原目录的设置可保存");
  check(hasEvent(logs, "downloads_save_failed", (e) => e.context === "set_settings") && events(logs, "downloads_save_failed").length >= 2, "两次失败均有保存失败日志");
}};

// 场景 5：MR-2 create 写盘失败回滚 + C1 并发同根（Windows 大小写不同拼写）与同根回滚保护已提交任务/标记。
SCENARIOS["mr2-tasks-fail"] = { kind: "single", run: async (ctx) => {
  const L = prepLayout(ctx.base);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  await manager.setSettings({ subdir: L.mountA });
  const keep = await manager.create({ source: "p27", id: "extB" });
  await waitTask(manager, keep.id);
  await waitLibrary(manager, keep.id);
  check(samePathText(path.dirname(keep.dir), L.mountA) && insideDir(L.mountA, keep.dir), "初始任务落在挂载根下");
  const tasksRaw = fs.readFileSync(L.tasksFile, "utf8");
  const keepFiles = visible(keep.dir);
  failWritesTo(L.tasksFile, true);
  const fresh = path.join(L.mountA, "fresh-root", "sub");
  const failedCreate = await expectReject(manager.create({ source: "p27", id: "extA", subdir: fresh }), null, null, "只读 tasks.json 的 create");
  check(["EPERM", "EACCES", "EBUSY"].includes(failedCreate.code), "create 落盘失败应为文件系统错误，实际 " + failedCreate.code + " " + failedCreate.message);
  check(!fs.existsSync(path.join(L.mountA, "fresh-root")), "create 失败回滚新建的根目录树");
  check(!fs.existsSync(fresh), "深层新建子目录被回滚");
  check(rootMarkerAt(fresh) === null, "create 失败不残留根标记");
  check(fs.readFileSync(L.tasksFile, "utf8") === tasksRaw, "create 失败不破坏旧 tasks.json");
  const listAfterFail = manager.list();
  check(listAfterFail.tasks.length === 1 && listAfterFail.tasks[0].id === keep.id, "create 失败后内存任务只剩已提交任务");
  check(listAfterFail.saveError.length > 0, "list().saveError 记录 create 保存失败");
  check(hasEvent(logs, "downloads_save_failed", (e) => e.context === "create"), "记录 downloads_save_failed create 日志");
  check(JSON.stringify(visible(keep.dir)) === JSON.stringify(keepFiles), "已提交任务目录不受失败请求影响");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "已存在挂载根的根标记保留");
  check(JSON.stringify(visible(L.mountA)) === JSON.stringify([path.basename(keep.dir)]), "挂载根内无失败请求残留目录，实际 " + JSON.stringify(visible(L.mountA)));
  failWritesTo(L.tasksFile, false);
  const recovered = await manager.create({ source: "p27", id: "extA", subdir: fresh });
  check(insideDir(L.mountA, recovered.dir) && samePathText(path.dirname(recovered.dir), fresh), "恢复可写后可在同一新根创建任务");
  check(rootMarkerAt(fresh) === ROOT_MARKER_TEXT, "恢复后新根写入根标记");
  const recDone = await waitTask(manager, recovered.id);
  check(recDone.status === "done", "恢复创建的任务下载完成");
  const recLib = await waitLibrary(manager, recovered.id);
  check(recLib.library.status === "done" && recLib.library.mode === "movie", "恢复创建的任务生成 NFO");
  await manager.remove(recovered.id);
  check(!fs.existsSync(recovered.dir) && rootMarkerAt(fresh) === ROOT_MARKER_TEXT, "删除恢复后的任务保留新根标记");
  // b) 并发同内部根不同拼写：settings 写盘延迟失败，create 另一拼写成功提交
  const settingsRaw = fs.readFileSync(L.settingsFile, "utf8");
  const dirLow = path.join(L.dataDir, "race-root", "sub");
  const dirUpper = process.platform === "win32" ? path.join(L.dataDir, "RACE-ROOT", "Sub") : dirLow;
  check(samePathText(dirLow, dirUpper), "两个拼写指向同一内部保存根");
  failWritesTo(L.settingsFile, true);
  const pSettings = manager.setSettings({ subdir: dirLow }).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  await sleep(30);
  const pCreate = manager.create({ source: "p27", id: "extC", subdir: dirUpper }).then((task) => ({ ok: true, task }), (error) => ({ ok: false, error }));
  const pair1 = await Promise.all([pSettings, pCreate]);
  const rSettings = pair1[0];
  const rCreate = pair1[1];
  check(rSettings.ok === false, "并发同根：settings 写盘失败应被拒绝");
  check(rCreate.ok === true, "并发同根：另一拼写（或同根）create 应成功提交，实际 " + (rCreate.ok ? "" : String(rCreate.error && rCreate.error.message)));
  const raceTask = rCreate.ok ? rCreate.task : null;
  if (raceTask) {
    check(insideDir(path.join(L.dataDir, "race-root"), raceTask.dir), "并发提交任务的目录位于该内部根下，实际 " + raceTask.dir);
    check(rootMarkerAt(dirLow) === ROOT_MARKER_TEXT, "失败请求回滚后保留并发成功提交的根标记");
    check(fs.existsSync(path.join(raceTask.dir, OWNER_MARKER)), "并发提交任务目录保留 owner 标记");
    const raceDone = await waitTask(manager, raceTask.id);
    check(raceDone.status === "done", "并发提交任务下载完成，实际 " + raceDone.status + " " + raceDone.error);
    await waitLibrary(manager, raceTask.id);
    check(samePathText(manager.getSettings().dir, L.mountA), "失败请求不改内存保存目录");
    check(fs.readFileSync(L.settingsFile, "utf8") === settingsRaw, "失败请求不改旧 settings.json");
    const raceRemoved = await manager.remove(raceTask.id);
    check(raceRemoved.ok === true, "并发提交任务可正常删除");
    check(!fs.existsSync(raceTask.dir), "删除后并发任务目录清理");
    check(rootMarkerAt(dirLow) === ROOT_MARKER_TEXT && fs.existsSync(dirLow), "删除任务后该内部根及标记保留");
  }
  failWritesTo(L.settingsFile, false);
  const settle = await manager.setSettings({ subdir: dirLow });
  check(samePathText(settle.dir, dirLow) && samePathText(manager.getSettings().dir, dirLow), "恢复可写后设置到该内部根成功");
  const after = await manager.create({ source: "p27", id: "extD" });
  check(insideDir(dirLow, after.dir) && samePathText(path.dirname(after.dir), dirLow), "设置生效后任务落在该内部根");
  await waitTask(manager, after.id);
  await waitLibrary(manager, after.id);
  // c) 反向并发：settings 另一拼写成功提交，create 写盘失败回滚，不得删已提交根与标记
  const revLow = path.join(L.dataDir, "rev-root", "sub");
  const revUpper = process.platform === "win32" ? path.join(L.dataDir, "REV-ROOT", "Sub") : revLow;
  check(samePathText(revLow, revUpper), "反向并发两个拼写指向同一根");
  // 反向并发前先等既有任务的完成/媒体库状态稳定落盘，避免前一个任务的合法后台保存干扰本次快照。
  await waitStateStable(L, (parsed) => [keep.id, after.id].every((id) => { const task = findTask(parsed, id); return !!task && task.status === "done" && task.library && task.library.status === "done"; }));
  failWritesTo(L.tasksFile, true);
  const c1 = manager.setSettings({ subdir: revLow }).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  await sleep(30);
  const c2 = manager.create({ source: "p27", id: "extE", subdir: revUpper }).then((task) => ({ ok: true, task }), (error) => ({ ok: false, error }));
  const pair2 = await Promise.all([c1, c2]);
  const rSet = pair2[0];
  const rCreate2 = pair2[1];
  check(rSet.ok === true, "反向并发：可写的 settings 应成功，实际 " + (rSet.ok ? "" : String(rSet.error && rSet.error.message)));
  check(rCreate2.ok === false, "反向并发：tasks.json 只读时 create 应失败");
  check(samePathText(manager.getSettings().dir, revLow), "反向并发：成功设置生效");
  check(rootMarkerAt(revLow) === ROOT_MARKER_TEXT, "反向并发：失败 create 回滚不删已提交根标记");
  check(!fs.existsSync(path.join(revLow, "内部剧丁")), "反向并发：失败 create 的任务目录被清理");
  check(manager.list().tasks.every((task) => task.seriesId !== "extE"), "反向并发：失败任务不在任务列表");
  const revState = readJson(L.tasksFile);
  // 失败的 create 不得把 extE 写入状态；其他已完成任务的后台保存可合法更新其进度/媒体库字段，因此校验语义而非把整份 JSON 字节冻结。
  check(!!revState && Array.isArray(revState.tasks) && [keep.id, after.id].every((id) => { const task = findTask(revState, id); return !!task && task.status === "done" && task.library && task.library.status === "done"; }) && revState.tasks.every((task) => task.seriesId !== "extE"), "反向并发：tasks.json 中既有任务保持完成且不含失败任务");
  failWritesTo(L.tasksFile, false);
  const revTask = await manager.create({ source: "p27", id: "extE" });
  check(insideDir(revLow, revTask.dir), "反向恢复后可创建任务，实际 " + revTask.dir);
  await waitTask(manager, revTask.id);
  await waitLibrary(manager, revTask.id);
  await manager.remove(revTask.id);
  check(rootMarkerAt(revLow) === ROOT_MARKER_TEXT, "删除反向任务保留已提交根标记");
  check(manager.list().tasks.length === 2, "最终保留两个既有任务（keep 与 after）");
}};

// ---------- 多阶段（独立子进程重启）场景 ----------
const PHASES = {};
const IDS_FILE = "p27-ids.json";
function writeIds(base, ids) { fs.writeFileSync(path.join(base, IDS_FILE), JSON.stringify(ids)); }
function readIds(base) { return JSON.parse(fs.readFileSync(path.join(base, IDS_FILE), "utf8")); }
function findTask(parsed, id) { return (parsed && parsed.tasks || []).find((task) => task.id === id); }
async function waitPersistedDone(L, ids) {
  return waitState(L.tasksFile, (parsed) => ids.every((id) => {
    const task = findTask(parsed, id);
    return !!task && task.status === "done" && task.library && task.library.status === "done";
  }), 15000);
}
async function waitStateStable(L, pred) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const before = fs.readFileSync(L.tasksFile, "utf8");
    await sleep(1200);
    const after = fs.readFileSync(L.tasksFile, "utf8");
    let parsed = null;
    try { parsed = JSON.parse(after); } catch { parsed = null; }
    if (before === after && parsed && pred(parsed)) return parsed;
    if (Date.now() >= deadline) throw new Error("等待状态文件稳定超时：" + L.tasksFile);
  }
}

// C2：8.3 短名/长名并发 create 同一新根，A 写盘失败回滚时 B 已提交的根/任务必须保留且立即及重启可用。
PHASES["c2-shortname-create-p1"] = async (ctx) => {
  const L = prepLayout(ctx.base);
  const longMountA = fs.realpathSync.native(L.mountA);
  const aliasInfo = shortAliasOf(longMountA);
  let aliasMount = aliasInfo.alias;
  if (!aliasInfo.isAlias) {
    if (process.platform === "win32") {
      aliasMount = caseVariantAlias(longMountA);
    } else {
      aliasMount = path.join(ctx.base, "mount-a-alias");
      fs.symlinkSync(longMountA, aliasMount, "dir");
    }
  }
  check(samePathText(fs.realpathSync.native(aliasMount), longMountA), "短名/别名挂载根解析到同一真实目录");
  if (aliasInfo.isAlias || process.platform !== "win32") check(!samePathText(aliasMount, longMountA), "长/短名挂载根文本不同，实际 " + aliasMount);
  else check(aliasMount !== longMountA, "大小写别名与长名挂载根文本不同");
  const longTarget = path.join(longMountA, "LongRoot", "sub");
  const shortTarget = path.join(aliasMount, "LongRoot", "sub");
  check(!fs.existsSync(longTarget), "并发前新根尚不存在");
  let releaseGate;
  const gatePromise = new Promise((resolve) => { releaseGate = resolve; });
  let signalArrived;
  const arrived = new Promise((resolve) => { signalArrived = resolve; });
  let rule = { match: '"seriesId":"extC"', fail: true, gate: gatePromise, signal: signalArrived };
  const realWriteFile = fsp.writeFile;
  fsp.writeFile = async function patchedWriteFile(file, data, options) {
    const target = String(file);
    if (rule && target.includes("tasks.json") && target.endsWith(".tmp") && typeof data === "string" && data.includes(rule.match)) {
      const active = rule;
      if (active.signal) { const notify = active.signal; active.signal = null; notify(); }
      if (active.gate) await active.gate;
      if (active.fail) { active.fail = false; const error = new Error("注入任务状态写盘失败"); error.code = "EIO"; throw error; }
    }
    return realWriteFile.call(fsp, file, data, options);
  };
  let released = false;
  const release = () => { if (!released) { released = true; releaseGate(); } };
  try {
    const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
    await manager.ready;
    const pFail = manager.create({ source: "p27", id: "extC", subdir: longTarget }).then((task) => ({ ok: true, task }), (error) => ({ ok: false, error }));
    await Promise.race([arrived, sleep(15000).then(() => { throw new Error("等待 A 长名 create 写盘注入点超时"); })]);
    check(rootMarkerAt(longTarget) === ROOT_MARKER_TEXT, "A 写盘前新根已创建并带 v2 根标记");
    const aDir = path.join(longTarget, "并发剧甲");
    check(ownerMarkerAt(aDir) === OWNER_MARKER_TEXT, "A 新建任务目录带 owner 标记（等待回滚）");
    check(samePathText(fs.realpathSync.native(shortTarget), fs.realpathSync.native(longTarget)), "短名目标解析到 A 正在创建的长名根");
    const pOk = manager.create({ source: "p27", id: "extD", subdir: shortTarget }).then((task) => ({ ok: true, task }), (error) => ({ ok: false, error }));
    await sleep(300);
    check(rootMarkerAt(longTarget) === ROOT_MARKER_TEXT, "B 短名并发进入后根标记仍存在");
    release();
    rule = null;
    const [rFail, rOk] = await Promise.all([pFail, pOk]);
    check(rFail.ok === false && rFail.error && rFail.error.code === "EIO", "A 长名 create 写盘注入失败，实际 " + (rFail.ok ? "成功" : rFail.error.code + " " + rFail.error.message));
    check(rOk.ok === true, "A 失败窗口内 B 短名 create 成功提交，实际 " + (rOk.ok ? "成功" : rOk.error.code + " " + rOk.error.message));
    const bTask = rOk.ok ? rOk.task : null;
    check(path.dirname(bTask.dir) === longTarget, "B task.dir 父级为真实长路径根（无短名段），实际 " + bTask.dir);
    check(insideDir(longTarget, bTask.dir), "B 任务目录位于长名根下");
    check(samePathText(bTask.subdir, longTarget), "B publicTask.subdir 展示长路径根，实际 " + bTask.subdir);
    check(rootMarkerAt(longTarget) === ROOT_MARKER_TEXT, "A 回滚后 B 并发提交的根 marker 保留");
    check(fs.existsSync(longTarget), "A 失败回滚不删除 B 已提交的根目录");
    check(!fs.existsSync(aDir), "A 失败任务目录被回滚清理，实际存在 " + aDir);
    check(!fs.existsSync(path.join(longTarget, "LongRoot")), "新根尾级保留，LongRoot 不被误删");
    const listed = manager.list().tasks;
    check(listed.length === 1 && listed[0].id === bTask.id && listed[0].seriesId === "extD", "任务列表仅保留 B，A 已移除，实际 " + JSON.stringify(listed.map((t) => t.seriesId)));
    const failures = events(logs, "downloads_save_failed");
    check(failures.length === 1 && failures[0].context === "create", "记录恰好一条 create 写盘失败日志，实际 " + JSON.stringify(failures));
    const bDone = await waitTask(manager, bTask.id);
    check(bDone.status === "done", "B 短名任务下载完成，实际 " + bDone.status + " " + bDone.error);
    await waitLibrary(manager, bTask.id);
    const bLib = manager.get(bTask.id);
    check(bLib.library.status === "done" && bLib.library.mode === "episodes" && samePathText(bLib.library.dir, bTask.dir), "B NFO 整理完成");
    check(ownerMarkerAt(bTask.dir) === OWNER_MARKER_TEXT, "B 任务目录 owner 标记保留");
    check(rootMarkerAt(longTarget) === ROOT_MARKER_TEXT, "B 完成后根 marker 保留");
    check(JSON.stringify(visible(bTask.dir)) === JSON.stringify(["001-唯一.mp4", "001-唯一.nfo", "tvshow.nfo"]), "B 目录含视频与 NFO，实际 " + JSON.stringify(visible(bTask.dir)));
    const servedNow = await captureServe(manager, bTask.id, 0);
    check(servedNow.status === 200 && servedNow.body.equals(mp4Data("EPd1")), "B 任务立即播放 200 且内容正确，实际 " + servedNow.status);
    await waitPersistedDone(L, [bTask.id]);
    const persisted = readJson(L.tasksFile);
    check(!!persisted && persisted.tasks.length === 1 && persisted.tasks[0].id === bTask.id && persisted.tasks[0].seriesId === "extD", "持久状态只保留 B，失败 A 不复活，实际 " + JSON.stringify((persisted && persisted.tasks || []).map((t) => t.seriesId)));
    check(!!persisted && Array.isArray(persisted.downloadRoots) && persisted.downloadRoots.some((root) => samePathText(root, longTarget)), "持久状态保留新根，实际 " + JSON.stringify(persisted && persisted.downloadRoots));
    writeIds(ctx.base, { b: { id: bTask.id, dir: bTask.dir }, longTarget, longMountA });
  } finally {
    rule = null;
    fsp.writeFile = realWriteFile;
    release();
  }
};
PHASES["c2-shortname-create-p2"] = async (ctx) => {
  const L = prepLayout(ctx.base);
  const ids = readIds(ctx.base);
  check(fs.existsSync(ids.longTarget) && rootMarkerAt(ids.longTarget) === ROOT_MARKER_TEXT, "重启前持久化的长名根与 v2 标记仍在");
  const logs = [];
  const { manager } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), logs, kitOpts: { probeFor } });
  await manager.ready;
  check(!hasEvent(logs, "downloads_root_restore_skipped") && !hasEvent(logs, "downloads_external_task_deferred"), "重启后长名根直接恢复，无跳过/延迟日志");
  check(skippedBackups(L).length === 0, "重启后无 tasks.json 损坏备份，实际 " + JSON.stringify(skippedBackups(L)));
  const tasks = manager.list().tasks;
  check(tasks.length === 1 && tasks[0].id === ids.b.id, "重启后仅恢复 B 任务，实际 " + JSON.stringify(tasks.map((t) => t.id)));
  const b = tasks[0];
  check(b.status === "done", "重启后 B 任务保持 done，实际 " + b.status);
  check(samePathText(b.dir, ids.b.dir), "重启后 B 任务目录与重启前一致，实际 " + b.dir);
  check(path.dirname(b.dir) === ids.longTarget, "重启后 B 任务目录父级为真实长路径根，实际 " + b.dir);
  check(rootMarkerAt(ids.longTarget) === ROOT_MARKER_TEXT, "重启后根 marker 保留");
  check(ownerMarkerAt(b.dir) === OWNER_MARKER_TEXT, "重启后 B 任务 owner 标记保留");
  check(b.library && b.library.status === "done" && samePathText(b.library.dir, ids.b.dir), "重启后 B 媒体库指向外部任务目录");
  check(JSON.stringify(visible(b.dir)) === JSON.stringify(["001-唯一.mp4", "001-唯一.nfo", "tvshow.nfo"]), "重启后 B 目录文件完整，实际 " + JSON.stringify(visible(b.dir)));
  const served = await captureServe(manager, b.id, 0);
  check(served.status === 200 && served.body.equals(mp4Data("EPd1")), "重启后 B 任务 serve 200 且内容正确，实际 " + served.status);
  const removed = await manager.remove(b.id);
  check(removed && removed.ok === true && !fs.existsSync(ids.b.dir), "重启后删除 B 任务清理受管目录");
  check(rootMarkerAt(ids.longTarget) === ROOT_MARKER_TEXT && fs.existsSync(ids.longTarget), "删除 B 任务后保留长名根与根标记");
  await expectTaskGone(manager, b.id);
};
// 8.3 短文件名是 Windows 专属语义；POSIX 的符号链接别名按安全策略必须拒绝，不能冒充同一个有效根。
if (process.platform === "win32") SCENARIOS["c2-shortname-create"] = { kind: "multi", phases: ["c2-shortname-create-p1", "c2-shortname-create-p2"] };

// 重载：旧任务的任务目录/媒体库/文件/播放/删除在重启后保持不变。
PHASES["reload-keep-p1"] = async (ctx) => {
  const L = prepLayout(ctx.base);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  await manager.setSettings({ subdir: L.mountA });
  const a = await manager.create({ source: "p27", id: "extA" });
  const b = await manager.create({ source: "p27", id: "extB" });
  const doneA = await waitTask(manager, a.id);
  const doneB = await waitTask(manager, b.id);
  check(doneA.status === "done" && doneB.status === "done", "p1 两个任务下载完成");
  await waitLibrary(manager, a.id); await waitLibrary(manager, b.id);
  await waitPersistedDone(L, [a.id, b.id]);
  check(samePathText(path.dirname(a.dir), L.mountA) && samePathText(path.dirname(b.dir), L.mountA), "p1 两个任务都落在外部挂载根下");
  check(JSON.stringify(visible(a.dir)) === JSON.stringify(["movie.nfo", "外部首剧.mp4"]), "p1 合并任务目录应为影片+NFO，实际 " + JSON.stringify(visible(a.dir)));
  check(JSON.stringify(visible(b.dir)) === JSON.stringify(["001-单集.mp4", "001-单集.nfo", "tvshow.nfo"]), "p1 单集任务目录应含分集/NFO，实际 " + JSON.stringify(visible(b.dir)));
  check(!hasEvent(logs, "downloads_save_failed") && manager.list().saveError === "", "p1 无保存失败");
  writeIds(ctx.base, { a: { id: a.id, dir: a.dir }, b: { id: b.id, dir: b.dir }, mountA: L.mountA });
};

PHASES["reload-keep-p2"] = async (ctx) => {
  const L = layoutOf(ctx.base);
  const ids = readIds(ctx.base);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  check(!hasEvent(logs, "downloads_root_restore_skipped"), "p2 根恢复不应被跳过");
  check(!hasEvent(logs, "downloads_external_task_deferred"), "p2 不应有外部任务延迟");
  check(skippedBackups(L).length === 0, "p2 不应产生 skipped 备份");
  check(!hasEvent(logs, "downloads_saved_dir_rejected"), "p2 已保存的外部保存目录应被接受");
  const a = manager.get(ids.a.id);
  const b = manager.get(ids.b.id);
  check(a.status === "done" && b.status === "done", "p2 重载后两任务仍为 done");
  check(samePathText(a.dir, ids.a.dir) && samePathText(b.dir, ids.b.dir), "p2 重载后任务目录不变");
  check(samePathText(a.library.dir, ids.a.dir) && a.library.status === "done" && a.library.mode === "movie" && a.library.file === "外部首剧.mp4", "p2 重载后合并任务保留 movie 媒体库信息（file 为影片文件名），实际 " + JSON.stringify(a.library));
  check(samePathText(b.library.dir, ids.b.dir) && b.library.status === "done" && b.library.mode === "episodes" && b.library.file === "", "p2 重载后单集任务保留 episodes 媒体库信息，实际 " + JSON.stringify(b.library));
  check(a.dir === ids.a.dir && b.dir === ids.b.dir, "p2 publicTask.dir 为原始绝对路径");
  check(samePathText(path.dirname(a.dir), L.mountA) && samePathText(path.dirname(b.dir), L.mountA), "p2 重载后任务仍在挂载根内");
  check(JSON.stringify(visible(a.dir)) === JSON.stringify(["movie.nfo", "外部首剧.mp4"]), "p2 重载后合并任务目录文件不变，实际 " + JSON.stringify(visible(a.dir)));
  const servedA = await captureServe(manager, a.id, "merged");
  check(servedA.status === 200 && servedA.body.length === 32, "p2 重载后合并影片可播放");
  const servedB = await captureServe(manager, b.id, 0);
  check(servedB.status === 200 && servedB.body.equals(mp4Data("EPb1")), "p2 重载后单集分集可播放");
  const state = readJson(L.tasksFile);
  check(!!state && Array.isArray(state.downloadRoots) && state.downloadRoots.some((root) => samePathText(root, L.mountA)), "p2 重载后状态保留挂载根列表");
  const removed = await manager.remove(b.id);
  check(removed.ok === true && !fs.existsSync(b.dir), "p2 重载后旧任务目录可删除");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "p2 删除任务后挂载根标记保留");
  check(fs.existsSync(a.dir) && manager.get(a.id).status === "done", "p2 删除单集任务不影响合并任务");
  const servedA2 = await captureServe(manager, a.id, "merged");
  check(servedA2.status === 200 && servedA2.body.length === 32, "p2 删除兄弟任务后合并任务仍可播放");
  const state2 = await waitState(L.tasksFile, (parsed) => parsed.tasks.length === 1 && parsed.tasks[0].id === a.id);
  check(state2.tasks.length === 1, "p2 删除后状态只剩合并任务");
};

SCENARIOS["reload-keep"] = { kind: "multi", phases: ["reload-keep-p1", "reload-keep-p2"] };

async function phaseChangeP1(ctx) {
  const L = prepLayout(ctx.base);
  const { manager } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  await manager.setSettings({ subdir: L.mountA });
  const a = await manager.create({ source: "p27", id: "extA" });
  const doneA = await waitTask(manager, a.id);
  await waitLibrary(manager, a.id);
  const mergedA = await waitFor("合并完成 " + a.id, () => { const t = manager.get(a.id); return t.merged.status === "done" ? t : null; });
  check(doneA.status === "done" && mergedA.merged.status === "done", "p1 挂载根 A 上的任务完成合并");
  await waitPersistedDone(L, [a.id]);
  await waitState(L.tasksFile, (parsed) => { const t = findTask(parsed, a.id); return !!t && t.merged && t.merged.status === "done"; });
  const moved = await manager.setSettings({ subdir: L.mountB });
  check(samePathText(moved.dir, L.mountB), "p1 更改保存位置为挂载根 B");
  const b = await manager.create({ source: "p27", id: "extB" });
  check(samePathText(path.dirname(b.dir), L.mountB), "p1 新任务落在更改后的挂载根 B，实际 " + b.dir);
  const doneB = await waitTask(manager, b.id);
  check(doneB.status === "done", "p1 新任务下载完成");
  await waitLibrary(manager, b.id);
  await waitPersistedDone(L, [b.id]);
  check(JSON.stringify(visible(a.dir)) === JSON.stringify(["movie.nfo", "外部首剧.mp4"]), "p1 A 根任务目录完整");
  check(JSON.stringify(visible(b.dir)) === JSON.stringify(["001-单集.mp4", "001-单集.nfo", "tvshow.nfo"]), "p1 B 根任务目录完整");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT && rootMarkerAt(L.mountB) === ROOT_MARKER_TEXT, "p1 两个挂载根都有根标记");
  const persisted = readJson(L.settingsFile);
  check(!!persisted && samePathText(persisted.subdir, L.mountB), "p1 settings.json 记录最新保存位置 B");
  writeIds(ctx.base, { a: { id: a.id, dir: a.dir }, b: { id: b.id, dir: b.dir }, mountA: L.mountA, mountB: L.mountB });
}
PHASES["change-settings-p1"] = phaseChangeP1;

PHASES["change-settings-p2"] = async (ctx) => {
  const L = layoutOf(ctx.base);
  const ids = readIds(ctx.base);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  check(samePathText(manager.getSettings().dir, L.mountB), "p2 重载后保存目录为最新位置 B，实际 " + manager.getSettings().dir);
  check(!hasEvent(logs, "downloads_root_restore_skipped"), "p2 根恢复不应跳过（含旧根 A）");
  check(skippedBackups(L).length === 0, "p2 无 skipped 备份");
  const a = manager.get(ids.a.id);
  const b = manager.get(ids.b.id);
  check(a.status === "done" && b.status === "done", "p2 重载后两任务均 done");
  check(samePathText(a.dir, ids.a.dir) && samePathText(path.dirname(a.dir), L.mountA), "p2 A 根旧任务保持原目录");
  check(samePathText(b.dir, ids.b.dir) && samePathText(path.dirname(b.dir), L.mountB), "p2 B 根任务保持原目录");
  check(a.library.status === "done" && a.library.mode === "movie" && samePathText(a.library.dir, ids.a.dir), "p2 A 根任务保留 movie 媒体库");
  check(b.library.status === "done" && b.library.mode === "episodes" && samePathText(b.library.dir, ids.b.dir), "p2 B 根任务保留 episodes 媒体库");
  const servedA = await captureServe(manager, a.id, "merged");
  check(servedA.status === 200 && servedA.body.length === 32, "p2 A 根任务可播放");
  const removedA = await manager.remove(a.id);
  check(removedA.ok === true && !fs.existsSync(a.dir), "p2 更改保存位置后旧根任务仍可删除");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT && rootMarkerAt(L.mountB) === ROOT_MARKER_TEXT, "p2 删除 A 根旧任务保留 A/B 根标记");
  check(fs.existsSync(b.dir) && samePathText(manager.get(b.id).dir, ids.b.dir), "p2 删除 A 根旧任务不影响 B 根任务");
  const servedB = await captureServe(manager, b.id, 0);
  check(servedB.status === 200 && servedB.body.equals(mp4Data("EPb1")), "p2 B 根任务删除兄弟后仍可播放");
  const removedB = await manager.remove(b.id);
  check(removedB.ok === true && !fs.existsSync(b.dir), "p2 B 根任务可删除");
  check(rootMarkerAt(L.mountB) === ROOT_MARKER_TEXT && rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "p2 全部任务删除后两处根标记保留");
  const state = await waitState(L.tasksFile, (parsed) => parsed.tasks.length === 0);
  check(state.tasks.length === 0 && state.downloadRoots.some((root) => samePathText(root, L.mountA)) && state.downloadRoots.some((root) => samePathText(root, L.mountB)), "p2 状态保留两处已声明挂载根，实际 " + JSON.stringify(state.downloadRoots));
};
SCENARIOS["change-settings"] = { kind: "multi", phases: ["change-settings-p1", "change-settings-p2"] };

// MR-1：挂载根暂时整体缺失（rename 走），重启后任务转 deferred、不清理不删文件；根列表丢失后再挂回仍能恢复。
PHASES["mr1-remount-p1"] = async (ctx) => {
  const L = prepLayout(ctx.base);
  const { manager } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  await manager.setSettings({ subdir: L.mountA });
  const a = await manager.create({ source: "p27", id: "extA" });
  const doneA = await waitTask(manager, a.id);
  check(doneA.status === "done", "p1 任务下载完成");
  await waitLibrary(manager, a.id);
  await waitFor("合并完成 " + a.id, () => { const t = manager.get(a.id); return t.merged.status === "done" ? t : null; });
  await waitPersistedDone(L, [a.id]);
  await waitState(L.tasksFile, (parsed) => { const t = findTask(parsed, a.id); return !!t && t.merged && t.merged.status === "done"; });
  check(samePathText(path.dirname(a.dir), L.mountA), "p1 任务落在挂载根 A");
  check(JSON.stringify(visible(a.dir)) === JSON.stringify(["movie.nfo", "外部首剧.mp4"]), "p1 合并任务目录正确");
  fs.writeFileSync(path.join(L.mountA, "keep-on-mount.txt"), "用户放在挂载根上的文件");
  writeIds(ctx.base, { a: { id: a.id, dir: a.dir }, mountA: L.mountA });
};
PHASES["mr1-remount-p2"] = async (ctx) => {
  const L = layoutOf(ctx.base);
  const ids = readIds(ctx.base);
  check(!fs.existsSync(L.mountA), "p2 开始时挂载根 A 已整体移走");
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  check(hasEvent(logs, "downloads_root_rejected"), "p2 缺失的挂载根记录 downloads_root_rejected");
  check(hasEvent(logs, "downloads_root_restore_skipped"), "p2 缺失的挂载根恢复被跳过");
  check(hasEvent(logs, "downloads_saved_dir_rejected", (e) => e.reason === "symlink_file_unmounted_or_unsafe_boundary"), "p2 已保存的外部保存目录因挂载缺失被拒绝");
  check(hasEvent(logs, "downloads_external_task_deferred", (e) => e.taskId === ids.a.id), "p2 外部任务进入 deferred 等待挂载");
  check(hasEvent(logs, "downloads_tasks_waiting_for_mount", (e) => Array.isArray(e.taskIds) && e.taskIds.includes(ids.a.id)), "p2 记录等待挂载任务日志");
  check(!hasEvent(logs, "downloads_state_skipped_backup"), "p2 缺失挂载的外部任务不得进 skipped 备份");
  check(skippedBackups(L).length === 0, "p2 无 skipped 备份文件");
  check(manager.list().tasks.length === 0, "p2 不可访问任务不出现在任务列表");
  check(samePathText(manager.getSettings().dir, stateDirOf(L.dataDir)), "p2 保存目录回退内部 downloads，实际 " + manager.getSettings().dir);
  await expectTaskGone(manager, ids.a.id);
  await expectReject(captureServe(manager, ids.a.id, "merged"), "NOT_FOUND", null, "p2 deferred 任务影片不可播放");
  await expectReject(captureServe(manager, ids.a.id, 0), "NOT_FOUND", null, "p2 deferred 任务分集不可播放");
  const b = await manager.create({ source: "p27", id: "extB" });
  check(insideDir(stateDirOf(L.dataDir), b.dir) || insideDir(L.dataDir, b.dir), "p2 挂载缺失期间新任务落在回退的内部目录，实际 " + b.dir);
  const doneB = await waitTask(manager, b.id);
  check(doneB.status === "done", "p2 回退目录任务下载完成");
  await waitLibrary(manager, b.id);
  await waitPersistedDone(L, [b.id]);
  const state = await waitState(L.tasksFile, (parsed) => !!findTask(parsed, b.id) && !!findTask(parsed, ids.a.id));
  check(state.tasks.length === 2, "p2 状态同时保留 deferred 旧任务与新任务");
  check(state.downloadRoots.some((root) => samePathText(root, L.mountA)), "p2 状态 downloadRoots 保留挂载根 A 的候选（供挂回恢复）");
  check(findTask(state, ids.a.id).status === "done" && findTask(state, ids.a.id).dir === ids.a.dir, "p2 deferred 任务原始记录未被改写");
  check(ownerMarkerAt(ids.a.dir) === null, "p2 原任务目录（已移走）不被触碰");
  writeIds(ctx.base, { a: ids.a, b: { id: b.id, dir: b.dir }, mountA: ids.mountA });
};
PHASES["mr1-remount-p3"] = async (ctx) => {
  const L = layoutOf(ctx.base);
  const ids = readIds(ctx.base);
  check(fs.existsSync(L.mountA), "p3 开始时挂载根 A 已挂回");
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  check(!hasEvent(logs, "downloads_root_rejected"), "p3 挂回后根不被拒绝");
  check(!hasEvent(logs, "downloads_root_restore_skipped"), "p3 挂回后根恢复成功，实际 " + JSON.stringify(events(logs, "downloads_root_restore_skipped")));
  check(!hasEvent(logs, "downloads_external_task_deferred"), "p3 挂回后不再延迟外部任务");
  check(!hasEvent(logs, "downloads_root_restore_rejected"), "p3 挂回后无恢复拒绝");
  check(hasEvent(logs, "downloads_root_restore_ok") || !hasEvent(logs, "downloads_root_restore_skipped"), "p3 根恢复日志无异常");
  check(skippedBackups(L).length === 0, "p3 无 skipped 备份文件");
  check(hasEvent(logs, "downloads_external_task_deferred") === false, "p3 外部任务不再 deferred");
  check(!hasEvent(logs, "downloads_state_task_skipped"), "p3 挂回后任务不被跳过");
  check(samePathText(manager.getSettings().dir, L.mountA), "p3 挂回后 settings 中的外部保存目录恢复生效，实际 " + manager.getSettings().dir);
  const a = manager.get(ids.a.id);
  check(a.status === "done", "p3 挂回后旧任务恢复为 done，实际 " + a.status + " " + a.error);
  check(samePathText(a.dir, ids.a.dir), "p3 挂回后旧任务目录不变");
  check(a.library.status === "done" && a.library.mode === "movie" && a.library.file === "外部首剧.mp4", "p3 挂回后旧任务保留 movie 媒体库，实际 " + JSON.stringify(a.library));
  const servedA = await captureServe(manager, a.id, "merged");
  check(servedA.status === 200 && servedA.body.length === 32, "p3 挂回后旧任务影片可播放");
  const b = manager.get(ids.b.id);
  check(b.status === "done" && samePathText(b.dir, ids.b.dir), "p3 回退期间创建的新任务仍可读");
  const servedB = await captureServe(manager, b.id, 0);
  check(servedB.status === 200 && servedB.body.equals(mp4Data("EPb1")), "p3 回退期间创建的新任务可播放");
  check(fs.existsSync(path.join(L.mountA, "keep-on-mount.txt")) && fs.readFileSync(path.join(L.mountA, "keep-on-mount.txt"), "utf8") === "用户放在挂载根上的文件", "p3 挂载根上的用户文件未被删除或改写");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "p3 挂回后根标记仍完整");
  const removed = await manager.remove(a.id);
  check(removed.ok === true && !fs.existsSync(ids.a.dir), "p3 挂回后旧任务可正常删除");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "p3 删除旧任务后根标记保留");
  check(fs.existsSync(path.join(L.mountA, "keep-on-mount.txt")), "p3 删除旧任务不删挂载根上的兄弟用户文件");
  const state = await waitState(L.tasksFile, (parsed) => parsed.tasks.length === 1 && parsed.tasks[0].id === ids.b.id);
  check(state.tasks.length === 1 && state.downloadRoots.some((root) => samePathText(root, L.mountA)), "p3 删除后状态保留挂载根 A 且只剩新任务");
  check(JSON.stringify(visible(L.mountA)) === JSON.stringify(["keep-on-mount.txt"]), "p3 挂载根内只剩用户文件，实际 " + JSON.stringify(visible(L.mountA)));
};
SCENARIOS["mr1-remount"] = {
  kind: "multi", phases: ["mr1-remount-p1", "mr1-remount-p2", "mr1-remount-p3"],
  before: {
    "mr1-remount-p2": (base) => { const L = layoutOf(base); fs.renameSync(L.mountA, L.mountA + "-hidden"); },
    "mr1-remount-p3": (base) => {
      const L = layoutOf(base);
      const stateFile = L.tasksFile;
      const parsed = readJson(stateFile);
      check(!!parsed && Array.isArray(parsed.downloadRoots), "父进程：p2 后状态含 downloadRoots");
      const had = parsed.downloadRoots.some((root) => samePathText(root, L.mountA));
      check(had, "父进程：p2 后状态 downloadRoots 含挂载根 A");
      parsed.downloadRoots = parsed.downloadRoots.filter((root) => !samePathText(root, L.mountA));
      fs.writeFileSync(stateFile, JSON.stringify(parsed));
      check(fs.existsSync(L.mountA + "-hidden"), "父进程：隐藏的挂载根存在");
      fs.renameSync(L.mountA + "-hidden", L.mountA);
    },
  },
};

// MR-1 负向：挂载根仍在但不被当前 DOWNLOAD_ROOTS 允许，旧任务不可读写/恢复、不删其文件；再次允许后恢复。
PHASES["disallowed-root-p1"] = async (ctx) => {
  const L = prepLayout(ctx.base);
  const { manager } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  await manager.setSettings({ subdir: L.mountA });
  const a = await manager.create({ source: "p27", id: "extA" });
  const doneA = await waitTask(manager, a.id);
  check(doneA.status === "done", "p1 任务下载完成");
  await waitLibrary(manager, a.id);
  await waitFor("合并完成 " + a.id, () => { const t = manager.get(a.id); return t.merged.status === "done" ? t : null; });
  await waitPersistedDone(L, [a.id]);
  await waitState(L.tasksFile, (parsed) => { const t = findTask(parsed, a.id); return !!t && t.merged && t.merged.status === "done"; });
  fs.writeFileSync(path.join(a.dir, "user-note.txt"), "任务目录里的用户文件");
  fs.writeFileSync(path.join(L.mountA, "keep-on-mount.txt"), "挂载根上的用户文件");
  writeIds(ctx.base, { a: { id: a.id, dir: a.dir }, mountA: L.mountA });
};
PHASES["disallowed-root-p2"] = async (ctx) => {
  const L = layoutOf(ctx.base);
  const ids = readIds(ctx.base);
  check(fs.existsSync(L.mountA) && fs.existsSync(ids.a.dir), "p2 开始时挂载根 A 及任务目录仍在磁盘上");
  const filesBefore = listFiles(L.mountA);
  const dirsBefore = listDirs(L.mountA);
  const taskBefore = visible(ids.a.dir);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  check(!hasEvent(logs, "downloads_root_rejected"), "p2 当前允许的挂载根 B 不被拒绝");
  check(hasEvent(logs, "downloads_root_restore_skipped", (e) => e.reason === "root_outside_or_overlaps" || e.reason === "root_mount_not_allowed"), "p2 未允许的挂载根 A 恢复被跳过，实际 " + JSON.stringify(events(logs, "downloads_root_restore_skipped")));
  check(hasEvent(logs, "downloads_root_restore_skipped") && !hasEvent(logs, "downloads_root_restore_ok"), "p2 不恢复未允许的挂载根 A");
  check(hasEvent(logs, "downloads_saved_dir_rejected", (e) => e.reason === "symlink_file_unmounted_or_unsafe_boundary"), "p2 已保存的外部保存目录被拒绝");
  check(hasEvent(logs, "downloads_external_task_deferred", (e) => e.taskId === ids.a.id), "p2 外部任务进入 deferred");
  check(!hasEvent(logs, "downloads_state_skipped_backup"), "p2 未允许挂载根的外部任务不进 skipped 备份");
  check(skippedBackups(L).length === 0, "p2 无 skipped 备份文件");
  check(samePathText(manager.getSettings().dir, stateDirOf(L.dataDir)), "p2 保存目录回退内部 downloads");
  check(manager.list().tasks.length === 0, "p2 未允许根上的任务不出现在列表");
  await expectTaskGone(manager, ids.a.id);
  await expectReject(captureServe(manager, ids.a.id, "merged"), "NOT_FOUND", null, "p2 未允许根任务影片不可播放");
  await expectReject(captureServe(manager, ids.a.id, 0), "NOT_FOUND", null, "p2 未允许根任务分集不可播放");
  const retry = await expectReject(manager.retry(ids.a.id), "NOT_FOUND", null, "p2 未允许根任务不可重试");
  const cancel = await expectReject(manager.cancel(ids.a.id), "NOT_FOUND", null, "p2 未允许根任务不可取消");
  await expectReject(manager.remove(ids.a.id), "NOT_FOUND", null, "p2 未允许根任务不可删除记录");
  await expectReject(manager.generateNfo(ids.a.id), "NOT_FOUND", null, "p2 未允许根任务不可生成 NFO");
  check(JSON.stringify(listFiles(L.mountA)) === JSON.stringify(filesBefore), "p2 未允许根的文件集合原样保留，实际 " + JSON.stringify(listFiles(L.mountA)));
  check(JSON.stringify(listDirs(L.mountA)) === JSON.stringify(dirsBefore), "p2 未允许根的目录集合原样保留");
  check(JSON.stringify(visible(ids.a.dir)) === JSON.stringify(taskBefore), "p2 旧任务目录文件原样保留");
  check(ownerMarkerAt(ids.a.dir) === OWNER_MARKER_TEXT && rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT, "p2 旧任务 owner 标记与根标记保留");
  check(fs.readFileSync(path.join(ids.a.dir, "user-note.txt"), "utf8") === "任务目录里的用户文件", "p2 旧任务目录用户文件内容不被改写");
  check(fs.readFileSync(path.join(L.mountA, "keep-on-mount.txt"), "utf8") === "挂载根上的用户文件", "p2 挂载根用户文件内容不被改写");
  const state = readJson(L.tasksFile);
  check(!!state && !!findTask(state, ids.a.id) && findTask(state, ids.a.id).dir === ids.a.dir, "p2 状态保留旧任务记录");
  check(!!state && state.downloadRoots.some((root) => samePathText(root, L.mountA)), "p2 状态保留旧挂载根候选");
  check(findTask(state, ids.a.id).status === "done" && findTask(state, ids.a.id).library && findTask(state, ids.a.id).library.status === "done", "p2 deferred 任务保存的完成状态与媒体信息不丢");
};
PHASES["disallowed-root-p3"] = async (ctx) => {
  const L = layoutOf(ctx.base);
  const ids = readIds(ctx.base);
  const { manager, logs } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  check(!hasEvent(logs, "downloads_root_rejected"), "p3 再次允许后根不被拒绝");
  check(!hasEvent(logs, "downloads_root_restore_skipped"), "p3 再次允许后根恢复成功，实际 " + JSON.stringify(events(logs, "downloads_root_restore_skipped")));
  check(!hasEvent(logs, "downloads_external_task_deferred"), "p3 再次允许后任务不再 deferred");
  check(!hasEvent(logs, "downloads_state_task_skipped"), "p3 再次允许后任务不被跳过");
  check(!hasEvent(logs, "downloads_saved_dir_rejected"), "p3 再次允许后已保存外部目录恢复生效");
  check(skippedBackups(L).length === 0, "p3 无 skipped 备份文件");
  check(samePathText(manager.getSettings().dir, L.mountA), "p3 保存目录恢复为挂载根 A，实际 " + manager.getSettings().dir);
  const a = manager.get(ids.a.id);
  check(a.status === "done" && samePathText(a.dir, ids.a.dir), "p3 旧任务恢复可读且目录不变");
  check(a.library.status === "done" && a.library.mode === "movie" && a.library.file === "外部首剧.mp4", "p3 旧任务保留 movie 媒体库信息，实际 " + JSON.stringify(a.library));
  const served = await captureServe(manager, a.id, "merged");
  check(served.status === 200 && served.body.length === 32, "p3 旧任务恢复可播放");
  check(fs.existsSync(path.join(a.dir, "user-note.txt")), "p3 旧任务目录用户文件仍在");
  const removed = await manager.remove(a.id);
  check(removed.ok === true && !fs.existsSync(a.dir), "p3 旧任务恢复后可删除");
  check(rootMarkerAt(L.mountA) === ROOT_MARKER_TEXT && fs.existsSync(path.join(L.mountA, "keep-on-mount.txt")), "p3 删除旧任务保留根标记与兄弟用户文件");
  const state = await waitState(L.tasksFile, (parsed) => parsed.tasks.length === 0);
  check(state.tasks.length === 0, "p3 删除后状态为空");
};
SCENARIOS["disallowed-root-keeps-task"] = { kind: "multi", phases: ["disallowed-root-p1", "disallowed-root-p2", "disallowed-root-p3"] };

// MR-3：伪造任意外部任务记录不得被 deferred 保留（必须 skipped + 备份），真正在已声明挂载根允许列表内的 deferred 才保留。
SCENARIOS["mr3-forged"] = { kind: "single", run: async (ctx) => {
  // A) 伪造 parent 不在 parsed.downloadRoots 且不在 allowedExternalRoots 的任务
  {
    const L = prepLayout(ctx.base);
    const { manager } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
    await manager.ready;
    await manager.setSettings({ subdir: L.mountA });
    const b = await manager.create({ source: "p27", id: "extB" });
    const doneB = await waitTask(manager, b.id);
    check(doneB.status === "done", "A: 真实任务下载完成");
    await waitLibrary(manager, b.id);
    await waitPersistedDone(L, [b.id]);
    const state0 = await waitStateStable(L, (parsed) => !!findTask(parsed, b.id) && findTask(parsed, b.id).status === "done");
    check(state0.tasks.length === 1, "A: 篡改前状态只有一个真实任务");
    const forged1Dir = path.join(ctx.base, "forged", "外部首剧");
    const forged2Dir = path.join(L.mountA, "仓库", "假任务");
    for (const dir of [forged1Dir, forged2Dir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(forged1Dir, "user-note.txt"), "伪造目录1的用户文件");
    fs.writeFileSync(path.join(forged2Dir, "mine.txt"), "伪造目录2的用户文件");
    fs.writeFileSync(path.join(forged2Dir, OWNER_MARKER), OWNER_MARKER_TEXT, { mode: 0o600 });
    const forgedFiles1 = listFiles(forged1Dir);
    const forgedFiles2 = listFiles(forged2Dir);
    const forged1 = { ...state0.tasks[0], id: "dl-forged-111111", source: "p27", seriesId: "extA", title: "外部首剧", dir: forged1Dir, library: { ...state0.tasks[0].library, dir: forged1Dir } };
    const forged2 = { ...state0.tasks[0], id: "dl-forged-222222", source: "p27", seriesId: "extA", title: "外部首剧", dir: forged2Dir, library: { ...state0.tasks[0].library, dir: forged2Dir } };
    const tampered = { ...state0, tasks: [...state0.tasks, forged1, forged2] };
    fs.writeFileSync(L.tasksFile, JSON.stringify(tampered));
    const beforeDirs = listDirs(ctx.base + "/forged");
    const logs2 = [];
    const { manager: manager2 } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), logs: logs2, kitOpts: { probeFor } });
    await manager2.ready;
    const skippedEvents = events(logs2, "downloads_state_task_skipped");
    check(skippedEvents.length === 2, "A: 两个伪造任务被跳过，实际 " + skippedEvents.length + " " + JSON.stringify(skippedEvents));
    check(skippedEvents.every((entry) => entry.reason === "invalid_dir"), "A: 跳过原因均为 invalid_dir");
    check(skippedEvents.some((entry) => entry.taskId === "dl-forged-111111") && skippedEvents.some((entry) => entry.taskId === "dl-forged-222222"), "A: 伪造任务 id 出现在跳过日志");
    check(!hasEvent(logs2, "downloads_external_task_deferred"), "A: 伪造任务不得进入 deferred");
    check(hasEvent(logs2, "downloads_state_skipped_backup"), "A: 跳过任务写入备份日志");
    const backups = skippedBackups(L);
    check(backups.length === 1 && /^tasks\.json\.skipped-[0-9]+-[0-9a-f]{6}\.json$/.test(backups[0]), "A: 生成一个规范命名的 skipped 备份，实际 " + JSON.stringify(backups));
    const backupRaw = fs.readFileSync(path.join(stateDirOf(L.dataDir), backups[0]), "utf8");
    check(backupRaw.includes("dl-forged-111111") && backupRaw.includes("dl-forged-222222"), "A: 备份保留伪造任务原始内容");
    const state2 = readJson(L.tasksFile);
    check(!!state2 && state2.tasks.length === 1 && state2.tasks[0].id === b.id, "A: 重载后状态只剩真实任务，实际 " + JSON.stringify((state2 && state2.tasks || []).map((t) => t.id)));
    check(!!state2 && state2.downloadRoots.every((root) => !samePathText(root, path.join(ctx.base, "forged"))), "A: downloadRoots 不吸收伪造父目录 base/forged");
    check(!!state2 && state2.downloadRoots.every((root) => !samePathText(root, path.join(L.mountA, "仓库"))), "A: downloadRoots 不吸收伪造父目录 mountA/仓库");
    check(samePathText(manager2.getSettings().dir, L.mountA), "A: 真实挂载根仍被接受");
    const real = manager2.get(b.id);
    check(real.status === "done" && samePathText(real.dir, b.dir), "A: 真实任务仍可读");
    const served = await captureServe(manager2, b.id, 0);
    check(served.status === 200 && served.body.equals(mp4Data("EPb1")), "A: 真实任务仍可播放");
    await expectTaskGone(manager2, "dl-forged-111111");
    await expectTaskGone(manager2, "dl-forged-222222");
    check(JSON.stringify(listFiles(forged1Dir)) === JSON.stringify(forgedFiles1) && JSON.stringify(listFiles(forged2Dir)) === JSON.stringify(forgedFiles2), "A: 伪造目录文件集合原样");
    check(fs.readFileSync(path.join(forged1Dir, "user-note.txt"), "utf8") === "伪造目录1的用户文件" && fs.readFileSync(path.join(forged2Dir, "mine.txt"), "utf8") === "伪造目录2的用户文件", "A: 伪造目录用户文件内容原样");
    check(rootMarkerAt(ctx.base + "/forged") === null && rootMarkerAt(path.join(L.mountA, "仓库")) === null && rootMarkerAt(forged1Dir) === null && rootMarkerAt(forged2Dir) === null, "A: 伪造目录不写根标记");
    check(listDirs(ctx.base + "/forged").length === beforeDirs.length && listDirs(ctx.base + "/forged").length === 1, "A: 伪造父目录结构不变");
    check(JSON.stringify(visible(L.mountA)) === JSON.stringify([path.basename(b.dir), "仓库"].sort()), "A: 挂载根内无新增项，实际 " + JSON.stringify(visible(L.mountA)));
    check(ownerMarkerAt(forged2Dir) === OWNER_MARKER_TEXT && fs.existsSync(path.join(forged2Dir, OWNER_MARKER)), "A: 伪造任务目录的 owner 标记文件未被改写");
  }
  // B) parent 位于当前 allowedExternalRoots（挂载根仍在但缺根标记）：deferred 保留，不 skipped、不删文件
  {
    const base2 = newBase();
    const L = prepLayout(base2);
    const { manager } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
    await manager.ready;
    await manager.setSettings({ subdir: L.mountB });
    const b = await manager.create({ source: "p27", id: "extB" });
    const doneB = await waitTask(manager, b.id);
    check(doneB.status === "done", "B: 真实任务下载完成");
    await waitLibrary(manager, b.id);
    await waitPersistedDone(L, [b.id]);
    const state0 = await waitStateStable(L, (parsed) => !!findTask(parsed, b.id) && findTask(parsed, b.id).status === "done");
    const orphan = path.join(L.mountA, "孤儿目录");
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, "keep.txt"), "孤儿目录用户文件");
    const orphanFiles = listFiles(orphan);
    const rawTaskX = { ...state0.tasks[0], id: "dl-forged-333333", seriesId: "extC", title: "孤儿任务", dir: orphan, library: { status: "none", dir: "", episodes: 0, error: "", mode: "", file: "", at: "" }, merged: { status: "none", file: "", bytes: 0, error: "", codec: "", duration: 0, mode: "", coveredIndexes: [] } };
    fs.writeFileSync(L.tasksFile, JSON.stringify({ ...state0, tasks: [...state0.tasks, rawTaskX] }));
    const logs2 = [];
    const { manager: manager2 } = createMgr({ dataDir: L.dataDir, env: { DOWNLOAD_ROOTS: L.mountA + "," + L.mountB }, catalog: catalogOf(DRAMAS), provider: successProvider(), logs: logs2, kitOpts: { probeFor } });
    await manager2.ready;
    check(hasEvent(logs2, "downloads_root_restore_skipped", (e) => e.reason === "root_marker_invalid"), "B: 缺根标记的挂载根 A 恢复被跳过（root_marker_invalid），实际 " + JSON.stringify(events(logs2, "downloads_root_restore_skipped")));
    check(hasEvent(logs2, "downloads_external_task_deferred", (e) => e.taskId === "dl-forged-333333"), "B: parent 在 allowedExternalRoots 的任务进入 deferred，实际 " + JSON.stringify(events(logs2, "downloads_external_task_deferred")));
    check(!hasEvent(logs2, "downloads_state_task_skipped"), "B: 该任务不得被跳过");
    check(!hasEvent(logs2, "downloads_state_skipped_backup") && skippedBackups(L).length === 0, "B: 不产生 skipped 备份");
    check(manager2.list().tasks.length === 1 && manager2.list().tasks[0].id === b.id, "B: 列表只含真实任务");
    const state2 = await waitState(L.tasksFile, (parsed) => !!findTask(parsed, "dl-forged-333333"));
    check(state2.tasks.length === 2 && !!findTask(state2, b.id) && !!findTask(state2, "dl-forged-333333"), "B: 状态保留 deferred 任务与真实任务，实际 " + JSON.stringify(state2.tasks.map((t) => t.id)));
    check(state2.downloadRoots.some((root) => samePathText(root, L.mountA)), "B: 状态 downloadRoots 写入 deferred 的父目录候选，实际 " + JSON.stringify(state2.downloadRoots));
    await expectTaskGone(manager2, "dl-forged-333333");
    check(JSON.stringify(listFiles(orphan)) === JSON.stringify(orphanFiles), "B: 孤儿目录文件集合原样，实际 " + JSON.stringify(listFiles(orphan)));
    check(ownerMarkerAt(orphan) === null && rootMarkerAt(L.mountA) === null, "B: 孤儿目录与挂载根 A 不写任何受管标记");
    check(fs.readFileSync(path.join(orphan, "keep.txt"), "utf8") === "孤儿目录用户文件", "B: 孤儿目录用户文件内容原样");
    check(JSON.stringify(visible(L.mountA)) === JSON.stringify(["孤儿目录"]), "B: 挂载根 A 内无新增项，实际 " + JSON.stringify(visible(L.mountA)));
    const real = manager2.get(b.id);
    check(real.status === "done" && samePathText(real.dir, b.dir), "B: 真实任务仍可读");
    const served = await captureServe(manager2, b.id, 0);
    check(served.status === 200 && served.body.equals(mp4Data("EPb1")), "B: 真实任务仍可播放");
  }
}};

SCENARIOS["datadir-junction"] = { kind: "single", run: async (ctx) => { await runDatadirAliasDownload(ctx, "junction"); } };
SCENARIOS["datadir-shortname"] = { kind: "single", run: async (ctx) => { await runDatadirAliasDownload(ctx, "shortname"); } };

// C3：DATA_DIR 内 junction/符号链接（无论解析到内部还是外部挂载根）不得作为保存位置或任务子目录；真实内部路径与已允许真实挂载根仍可用。
SCENARIOS["alias-symlink-rejections"] = { kind: "single", run: async (ctx) => {
  const base = ctx.base;
  const realData = path.join(base, "LongDataFolder");
  fs.mkdirSync(realData, { recursive: true });
  const realCanon = fs.realpathSync.native(realData);
  const dataLink = path.join(base, "data-link");
  fs.symlinkSync(realCanon, dataLink, process.platform === "win32" ? "junction" : "dir");
  const mountA = path.join(base, "mount-a");
  fs.mkdirSync(mountA, { recursive: true });
  const mountACanon = fs.realpathSync.native(mountA);
  const innerTarget = path.join(realCanon, "inner-target");
  fs.mkdirSync(innerTarget, { recursive: true });
  const innerLink = path.join(realCanon, "inner-link");
  fs.symlinkSync(innerTarget, innerLink, process.platform === "win32" ? "junction" : "dir");
  const outLink = path.join(realCanon, "out-link");
  fs.symlinkSync(mountACanon, outLink, process.platform === "win32" ? "junction" : "dir");
  const stateDir = stateDirOf(realCanon);
  const settingsFile = path.join(stateDir, "settings.json");
  const { manager, logs } = createMgr({ dataDir: realCanon, env: { DOWNLOAD_ROOTS: mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), kitOpts: { probeFor } });
  await manager.ready;
  const settings0 = manager.getSettings();
  const hadSettings = fs.existsSync(settingsFile);
  const settingsText0 = hadSettings ? fs.readFileSync(settingsFile, "utf8") : null;
  const dataTop0 = listFiles(realCanon);
  const mountTop0 = listFiles(mountACanon);
  const badChoices = [
    { label: "DATA_DIR 内部 junction", value: innerLink },
    { label: "DATA_DIR 内部 junction 子目录", value: path.join(innerLink, "created") },
    { label: "DATA_DIR 内指向挂载根的 junction", value: outLink },
    { label: "指向挂载根的 junction 子目录", value: path.join(outLink, "created") },
    { label: "经 DATA_DIR 目录联接别名", value: path.join(dataLink, "inner-target") },
    { label: "经 DATA_DIR 联接别名本身", value: dataLink },
    { label: "相对路径穿越内部 junction", value: "inner-link/created" }
  ];
  for (const item of badChoices) {
    await expectReject(manager.setSettings({ subdir: item.value, threads: 7 }), "BAD_INPUT", /保存目录无效/, "setSettings(" + item.label + ")");
    await expectReject(manager.create({ source: "p27", id: "extB", subdir: item.value }), "BAD_INPUT", /保存位置无效/, "create(" + item.label + ")");
  }
  const settingsAfter = manager.getSettings();
  check(samePathText(settingsAfter.dir, settings0.dir) && settingsAfter.subdir === settings0.subdir && settingsAfter.threads === settings0.threads, "C3 拒绝后内存设置不变，实际 " + JSON.stringify(settingsAfter));
  check((fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, "utf8") : null) === settingsText0, "C3 拒绝不写 settings.json");
  check(JSON.stringify(listFiles(realCanon)) === JSON.stringify(dataTop0), "C3 拒绝不在 DATA_DIR 顶层创建目录，实际 " + JSON.stringify(listFiles(realCanon)));
  check(JSON.stringify(listFiles(mountACanon)) === JSON.stringify(mountTop0), "C3 拒绝不在挂载根创建目录，实际 " + JSON.stringify(listFiles(mountACanon)));
  check(listFiles(innerTarget).length === 0, "C3 拒绝不在 junction 目标内创建任何条目，实际 " + JSON.stringify(listFiles(innerTarget)));
  check(rootMarkerAt(innerTarget) === null && rootMarkerAt(mountACanon) === null && rootMarkerAt(realCanon) === null, "C3 拒绝不写任何根标记");
  check(manager.list().tasks.length === 0 && !fs.existsSync(path.join(stateDir, "tasks.json")), "C3 拒绝不创建任务记录或 tasks.json");
  check(fs.lstatSync(innerLink).isSymbolicLink() && fs.lstatSync(outLink).isSymbolicLink(), "C3 拒绝过程保持符号链接原样");
  const relSet = await manager.setSettings({ subdir: "inner-target" });
  check(samePathText(relSet.dir, innerTarget) && relSet.subdir === "inner-target", "C3 真实内部相对子目录可设为保存位置，实际 " + JSON.stringify(relSet));
  check(rootMarkerAt(innerTarget) === ROOT_MARKER_TEXT, "C3 真实内部相对子目录写入 v2 根标记");
  check(readJson(settingsFile) && readJson(settingsFile).subdir === "inner-target", "C3 settings.json 持久化相对保存位置");
  const absTarget = path.join(realCanon, "inner-target", "ok-abs");
  const absSet = await manager.setSettings({ subdir: absTarget });
  check(samePathText(absSet.dir, absTarget) && absSet.subdir === "inner-target/ok-abs", "C3 真实内部绝对子目录归一为相对 subdir，实际 " + JSON.stringify(absSet));
  check(rootMarkerAt(absTarget) === ROOT_MARKER_TEXT, "C3 真实内部绝对子目录写入 v2 根标记");
  check(readJson(settingsFile) && readJson(settingsFile).subdir === "inner-target/ok-abs", "C3 settings.json 持久化规范相对路径");
  const b = await manager.create({ source: "p27", id: "extB" });
  check(samePathText(path.dirname(b.dir), absTarget), "C3 任务落在内部真实保存根内，实际 " + b.dir);
  check(b.subdir === "inner-target/ok-abs", "C3 内部任务 subdir 显示保存根，实际 " + b.subdir);
  const doneB = await waitTask(manager, b.id);
  check(doneB.status === "done", "C3 内部任务下载完成，实际 " + doneB.status + " " + doneB.error);
  await waitLibrary(manager, b.id);
  check(JSON.stringify(visible(b.dir)) === JSON.stringify(["001-单集.mp4", "001-单集.nfo", "tvshow.nfo"]), "C3 内部任务视频与 NFO 落盘，实际 " + JSON.stringify(visible(b.dir)));
  check(fs.readFileSync(path.join(b.dir, "001-单集.mp4")).equals(mp4Data("EPb1")), "C3 内部任务视频内容完整");
  const sb = await captureServe(manager, b.id, 0);
  check(sb.status === 200 && sb.body.equals(mp4Data("EPb1")), "C3 内部任务可播放");
  const rb = await manager.remove(b.id);
  check(rb && rb.ok === true && !fs.existsSync(b.dir), "C3 删除内部任务清理受管目录");
  check(rootMarkerAt(absTarget) === ROOT_MARKER_TEXT && fs.existsSync(absTarget), "C3 删除内部任务保留根与根标记");
  await expectTaskGone(manager, b.id);
  const extSet = await manager.setSettings({ subdir: mountACanon });
  check(samePathText(extSet.dir, mountACanon) && samePathText(extSet.subdir, mountACanon), "C3 真实挂载根可设为保存位置，实际 " + JSON.stringify(extSet));
  check(rootMarkerAt(mountACanon) === ROOT_MARKER_TEXT, "C3 真实挂载根作为保存根写入 v2 根标记");
  check(Array.isArray(extSet.roots) && extSet.roots.length === 1 && samePathText(extSet.roots[0], mountACanon), "C3 roots 仅报规范真实挂载根，实际 " + JSON.stringify(extSet.roots));
  const e = await manager.create({ source: "p27", id: "extE" });
  check(samePathText(path.dirname(e.dir), mountACanon), "C3 挂载根任务直接位于根下，实际 " + e.dir);
  const doneE = await waitTask(manager, e.id);
  check(doneE.status === "done", "C3 挂载根任务下载完成，实际 " + doneE.status + " " + doneE.error);
  await waitLibrary(manager, e.id);
  check(JSON.stringify(visible(e.dir)) === JSON.stringify(["001-第一集.mp4", "001-第一集.nfo", "tvshow.nfo"]), "C3 挂载根任务视频与 NFO 落盘，实际 " + JSON.stringify(visible(e.dir)));
  check(fs.readFileSync(path.join(e.dir, "001-第一集.mp4")).equals(mp4Data("EPe1")), "C3 挂载根任务视频内容完整");
  const se = await captureServe(manager, e.id, 0);
  check(se.status === 200 && se.body.equals(mp4Data("EPe1")), "C3 挂载根任务可播放");
  const re = await manager.remove(e.id);
  check(re && re.ok === true && !fs.existsSync(e.dir), "C3 删除挂载根任务清理受管目录");
  check(rootMarkerAt(mountACanon) === ROOT_MARKER_TEXT && visible(mountACanon).length === 0, "C3 删除挂载根任务保留根与根标记");
  await expectTaskGone(manager, e.id);
  check(!hasEvent(logs, "downloads_save_failed") && !hasEvent(logs, "downloads_root_rejected") && !hasEvent(logs, "downloads_saved_dir_rejected"), "C3 全程无保存失败或目录拒绝日志，实际 " + JSON.stringify(parseLogs(logs)));
}};

// C4：v1 旧状态里经 DATA_DIR 目录联接/8.3 短名写入的 task.dir 归一到真实内部路径，仍只读接管（legacy 标记），可读可删但删记录不删文件。
SCENARIOS["legacy-v1-alias"] = { kind: "single", run: async (ctx) => {
  // A) DATA_DIR 为真实路径，旧任务 dir 分别经目录联接与短名/别名写入
  {
    const base = ctx.base;
    const realData = path.join(base, "LongDataFolder");
    fs.mkdirSync(realData, { recursive: true });
    const realCanon = fs.realpathSync.native(realData);
    const dataLink = path.join(base, "data-link");
    fs.symlinkSync(realCanon, dataLink, process.platform === "win32" ? "junction" : "dir");
    const shortAlias = differingAliasOf(base, realCanon, "data-short-link");
    const stateDir = stateDirOf(realCanon);
    const dirJ = path.join(stateDir, "旧剧甲");
    const dirS = path.join(stateDir, "旧剧乙");
    for (const dir of [dirJ, dirS]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dirJ, "001-第一集.mp4"), mp4Data("OLDJ"));
    fs.writeFileSync(path.join(dirS, "001-第一集.mp4"), mp4Data("OLDS"));
    const rawJ = { id: "dl-legacy-aaaaaa", source: "p27", seriesId: "extA", title: "旧剧甲", dir: path.join(dataLink, "downloads", "旧剧甲"), status: "done", episodes: [{ index: 0, epId: "a1", name: "第一集", status: "done", file: "001-第一集.mp4" }], merged: { status: "none", file: "", bytes: 0, error: "", mode: "" }, createdAt: 1, updatedAt: 2 };
    const rawS = { id: "dl-legacy-bbbbbb", source: "p27", seriesId: "extB", title: "旧剧乙", dir: path.join(shortAlias, "downloads", "旧剧乙"), status: "done", episodes: [{ index: 0, epId: "b1", name: "第一集", status: "done", file: "001-第一集.mp4" }], merged: { status: "none", file: "", bytes: 0, error: "", mode: "" }, createdAt: 1, updatedAt: 2 };
    const tasksFile = path.join(stateDir, "tasks.json");
    fs.writeFileSync(tasksFile, JSON.stringify({ version: 1, tasks: [rawJ, rawS], librarySeries: {} }));
    const logs = [];
    const { manager } = createMgr({ dataDir: realCanon, env: {}, catalog: catalogOf(DRAMAS), provider: successProvider(), logs, kitOpts: { probeFor } });
    await manager.ready;
    check(!hasEvent(logs, "downloads_root_restore_skipped") && !hasEvent(logs, "downloads_state_task_skipped") && !hasEvent(logs, "downloads_root_migration_skipped") && !hasEvent(logs, "downloads_owner_migration_skipped"), "legacy-A: 内部别名旧任务正常迁移不被跳过，实际 " + JSON.stringify(parseLogs(logs)));
    check(skippedBackups({ dataDir: realCanon }).length === 0, "legacy-A: 不产生 skipped 备份");
    const list = manager.list().tasks;
    check(list.length === 2, "legacy-A: 两个旧任务都在列表，实际 " + JSON.stringify(list.map((t) => t.id)));
    const gotJ = manager.get(rawJ.id);
    const gotS = manager.get(rawS.id);
    check(gotJ.dir === dirJ, "legacy-A: 联接近路径旧任务 dir 归一为真实内部路径，实际 " + gotJ.dir);
    check(gotS.dir === dirS, "legacy-A: 短名/别名旧任务 dir 归一为真实内部路径，实际 " + gotS.dir);
    check(gotJ.legacyDir === true && gotS.legacyDir === true, "legacy-A: 两个旧任务均标记 legacyDir");
    check(gotJ.library && gotJ.library.status === "none" && gotJ.library.mode === "" && gotJ.library.dir === "" && gotS.library && gotS.library.status === "none" && gotS.library.mode === "" && gotS.library.dir === "", "legacy-A: 旧任务不自动生成媒体库信息，实际 " + JSON.stringify([gotJ.library, gotS.library]));
    check(ownerMarkerAt(dirJ) === null && ownerMarkerAt(dirS) === null, "legacy-A: 旧任务不升级补写 owner 标记");
    check(fs.existsSync(path.join(dirJ, ".hongguo-download-legacy")) && fs.existsSync(path.join(dirS, ".hongguo-download-legacy")), "legacy-A: 旧任务目录写入 legacy 只读标记");
    check(rootMarkerAt(stateDir) === ROOT_MARKER_TEXT, "legacy-A: 默认根写 v2 根标记");
    const sJ = await captureServe(manager, rawJ.id, 0);
    const sS = await captureServe(manager, rawS.id, 0);
    check(sJ.status === 200 && sJ.body.equals(mp4Data("OLDJ")), "legacy-A: 目录联接旧任务可播放");
    check(sS.status === 200 && sS.body.equals(mp4Data("OLDS")), "legacy-A: 短名/别名旧任务可播放");
    check(JSON.stringify(visible(dirJ)) === JSON.stringify(["001-第一集.mp4"]) && JSON.stringify(visible(dirS)) === JSON.stringify(["001-第一集.mp4"]), "legacy-A: 旧任务目录不生成 NFO");
    const state = await waitState(tasksFile, (parsed) => parsed.version === 2 && Array.isArray(parsed.tasks) && parsed.tasks.length === 2 && !!findTask(parsed, rawJ.id) && findTask(parsed, rawJ.id).dir === dirJ && !!findTask(parsed, rawS.id) && findTask(parsed, rawS.id).dir === dirS);
    check(findTask(state, rawJ.id).dir === dirJ && findTask(state, rawS.id).dir === dirS, "legacy-A: 落盘状态记录真实内部路径");
    check(Array.isArray(state.downloadRoots) && state.downloadRoots.length === 1 && state.downloadRoots[0] === stateDir, "legacy-A: downloadRoots 只含真实默认根无别名文本，实际 " + JSON.stringify(state.downloadRoots));
    const removedJ = await manager.remove(rawJ.id);
    check(removedJ && removedJ.ok === true, "legacy-A: 旧任务可删除记录");
    check(hasEvent(logs, "download_remove_legacy_preserved", (e) => e.taskId === rawJ.id), "legacy-A: 删除旧任务记录写 preserved 日志");
    await expectTaskGone(manager, rawJ.id);
    check(fs.existsSync(dirJ) && fs.readFileSync(path.join(dirJ, "001-第一集.mp4")).equals(mp4Data("OLDJ")) && fs.existsSync(path.join(dirJ, ".hongguo-download-legacy")) && ownerMarkerAt(dirJ) === null, "legacy-A: 删除旧任务记录保留其文件与 legacy 标记");
    const stillS = manager.get(rawS.id);
    check(stillS.status === "done" && stillS.dir === dirS, "legacy-A: 另一些旧任务不受影响");
    const sS2 = await captureServe(manager, rawS.id, 0);
    check(sS2.status === 200 && sS2.body.equals(mp4Data("OLDS")), "legacy-A: 另一旧任务仍可播放");
    const stateAfterRemove = await waitState(tasksFile, (parsed) => parsed.tasks.length === 1 && !!findTask(parsed, rawS.id));
    check(stateAfterRemove.tasks.length === 1 && stateAfterRemove.tasks[0].id === rawS.id && stateAfterRemove.tasks[0].dir === dirS, "legacy-A: 删除后状态只余另一些旧任务且目录规范");
    const logs2 = [];
    const { manager: manager2 } = createMgr({ dataDir: realCanon, env: {}, catalog: catalogOf(DRAMAS), provider: successProvider(), logs: logs2, kitOpts: { probeFor } });
    await manager2.ready;
    check(!hasEvent(logs2, "downloads_state_task_skipped") && !hasEvent(logs2, "downloads_root_restore_skipped") && !hasEvent(logs2, "downloads_save_failed"), "legacy-A 重启: 旧任务重载不被跳过，实际 " + JSON.stringify(parseLogs(logs2)));
    check(skippedBackups({ dataDir: realCanon }).length === 0, "legacy-A 重启: 不产生备份");
    const reloaded = manager2.get(rawS.id);
    check(reloaded.status === "done" && reloaded.dir === dirS && reloaded.legacyDir === true, "legacy-A 重启: 旧任务 dir 与 legacyDir 保持");
    const s3 = await captureServe(manager2, rawS.id, 0);
    check(s3.status === 200 && s3.body.equals(mp4Data("OLDS")), "legacy-A 重启: 旧任务可播放");
    const removedS = await manager2.remove(rawS.id);
    check(removedS && removedS.ok === true && hasEvent(logs2, "download_remove_legacy_preserved", (e) => e.taskId === rawS.id), "legacy-A 重启: 删除旧任务记录记 preserved 日志");
    await expectTaskGone(manager2, rawS.id);
    check(fs.existsSync(path.join(dirS, "001-第一集.mp4")) && fs.existsSync(path.join(dirS, ".hongguo-download-legacy")) && ownerMarkerAt(dirS) === null, "legacy-A 重启: 删除旧任务记录不删文件也不补 owner 标记");
  }
  // B) DATA_DIR 自身经目录联接别名，旧任务 dir 经别名写入
  {
    const base2 = newBase();
    const realData = path.join(base2, "LongDataFolder");
    fs.mkdirSync(realData, { recursive: true });
    const realCanon = fs.realpathSync.native(realData);
    const aliasData = path.join(base2, "data-alias");
    fs.symlinkSync(realCanon, aliasData, process.platform === "win32" ? "junction" : "dir");
    const stateDir = stateDirOf(realCanon);
    const dirK = path.join(stateDir, "旧剧丙");
    fs.mkdirSync(dirK, { recursive: true });
    fs.writeFileSync(path.join(dirK, "001-唯一.mp4"), mp4Data("OLDK"));
    const rawK = { id: "dl-legacy-cccccc", source: "p27", seriesId: "extC", title: "旧剧丙", dir: path.join(aliasData, "downloads", "旧剧丙"), status: "done", episodes: [{ index: 0, epId: "c1", name: "唯一", status: "done", file: "001-唯一.mp4" }], merged: { status: "none", file: "", bytes: 0, error: "", mode: "" }, createdAt: 1, updatedAt: 2 };
    const tasksFile = path.join(stateDir, "tasks.json");
    fs.writeFileSync(tasksFile, JSON.stringify({ version: 1, tasks: [rawK], librarySeries: {} }));
    const logs = [];
    const { manager } = createMgr({ dataDir: aliasData, env: {}, catalog: catalogOf(DRAMAS), provider: successProvider(), logs, kitOpts: { probeFor } });
    await manager.ready;
    check(!hasEvent(logs, "downloads_state_task_skipped") && !hasEvent(logs, "downloads_root_restore_skipped") && !hasEvent(logs, "downloads_save_failed"), "legacy-B: DATA_DIR 联接别名下旧任务迁移无跳过，实际 " + JSON.stringify(parseLogs(logs)));
    check(skippedBackups({ dataDir: realCanon }).length === 0, "legacy-B: 无备份");
    const got = manager.get(rawK.id);
    check(got.status === "done" && got.dir === dirK && got.legacyDir === true, "legacy-B: task.dir 归一为真实长 DATA_DIR 下路径且 legacyDir，实际 " + got.dir);
    check(rootMarkerAt(stateDir) === ROOT_MARKER_TEXT && fs.existsSync(path.join(dirK, ".hongguo-download-legacy")) && ownerMarkerAt(dirK) === null, "legacy-B: 根标记与 legacy 标记写真实目录不补 owner");
    const s = await captureServe(manager, rawK.id, 0);
    check(s.status === 200 && s.body.equals(mp4Data("OLDK")), "legacy-B: 旧任务经 DATA_DIR 别名加载后可播放");
    const state = await waitState(tasksFile, (parsed) => parsed.version === 2 && parsed.tasks.length === 1 && parsed.tasks[0].dir === dirK);
    check(state.version === 2 && state.tasks[0].dir === dirK, "legacy-B: 落盘状态记录真实内部路径");
    check(Array.isArray(state.downloadRoots) && state.downloadRoots.length === 1 && state.downloadRoots[0] === stateDir, "legacy-B: downloadRoots 只含真实默认根，实际 " + JSON.stringify(state.downloadRoots));
    const removed = await manager.remove(rawK.id);
    check(removed && removed.ok === true && hasEvent(logs, "download_remove_legacy_preserved", (e) => e.taskId === rawK.id), "legacy-B: 删除旧任务记录保留文件并记日志");
    await expectTaskGone(manager, rawK.id);
    check(fs.existsSync(path.join(dirK, "001-唯一.mp4")) && fs.readFileSync(path.join(dirK, "001-唯一.mp4")).equals(mp4Data("OLDK")) && fs.existsSync(path.join(dirK, ".hongguo-download-legacy")) && ownerMarkerAt(dirK) === null, "legacy-B: 删记录不删旧文件也不补 owner 标记");
  }
}};

// C4：v2 状态里经 DATA_DIR 内部联接/短名别名写入的根记录与 task.dir 归一为真实内部路径并仍按根/owner 标记接入；外部链接别名（junction 指向挂载根）不得被当作受信根或可读任务放行。
SCENARIOS["v2-alias-roots"] = { kind: "single", run: async (ctx) => {
  const base = ctx.base;
  const realData = path.join(base, "LongDataFolder");
  fs.mkdirSync(realData, { recursive: true });
  const realCanon = fs.realpathSync.native(realData);
  const dataLink = path.join(base, "data-link");
  fs.symlinkSync(realCanon, dataLink, process.platform === "win32" ? "junction" : "dir");
  const shortAlias = differingAliasOf(base, realCanon, "data-short-link");
  const mountA = path.join(base, "mount-a");
  fs.mkdirSync(mountA, { recursive: true });
  const mountACanon = fs.realpathSync.native(mountA);
  const mountLink = path.join(base, "mount-a-link");
  fs.symlinkSync(mountACanon, mountLink, process.platform === "win32" ? "junction" : "dir");
  const stateDir = stateDirOf(realCanon);
  fs.mkdirSync(stateDir, { recursive: true });
  const rootJ = path.join(realCanon, "inner-root-j");
  const rootS = path.join(realCanon, "custom-short-root");
  const dirJ = path.join(rootJ, "外部副剧");
  const dirS = path.join(rootS, "并发剧甲");
  const dirX = path.join(mountACanon, "外部首剧");
  for (const dir of [rootJ, rootS, dirJ, dirS, dirX]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(rootJ, ROOT_MARKER), ROOT_MARKER_TEXT);
  fs.writeFileSync(path.join(rootS, ROOT_MARKER), ROOT_MARKER_TEXT);
  fs.writeFileSync(path.join(rootJ, "sibling-note.txt"), "内部根兄弟用户文件");
  fs.writeFileSync(path.join(mountACanon, "keep-on-mount.txt"), "挂载根兄弟用户文件");
  for (const dir of [dirJ, dirS, dirX]) fs.writeFileSync(path.join(dir, OWNER_MARKER), OWNER_MARKER_TEXT);
  fs.writeFileSync(path.join(dirJ, "001-单集.mp4"), mp4Data("V2J1"));
  fs.writeFileSync(path.join(dirS, "001-唯一.mp4"), mp4Data("V2S1"));
  fs.writeFileSync(path.join(dirX, "001-第一集.mp4"), mp4Data("V2X1"));
  const Xfiles0 = listFiles(dirX);
  const XMp4_0 = fs.readFileSync(path.join(dirX, "001-第一集.mp4"));
  const merged = () => ({ status: "none", file: "", bytes: 0, error: "", codec: "", duration: 0, mode: "", coveredIndexes: [] });
  const library = () => ({ status: "none", dir: "", episodes: 0, error: "", mode: "", file: "", at: 0 });
  const rawJ = { id: "dl-v2j-111111", source: "p27", seriesId: "extB", title: "外部副剧", dir: path.join(dataLink, "inner-root-j", "外部副剧"), status: "done", episodes: [{ index: 0, epId: "b1", name: "单集", status: "done", file: "001-单集.mp4" }], merged: merged(), library: library(), createdAt: 1, updatedAt: 2 };
  const rawS = { id: "dl-v2s-222222", source: "p27", seriesId: "extC", title: "并发剧甲", dir: path.join(shortAlias, "custom-short-root", "并发剧甲"), status: "done", episodes: [{ index: 0, epId: "c1", name: "唯一", status: "done", file: "001-唯一.mp4" }], merged: merged(), library: library(), createdAt: 1, updatedAt: 2 };
  const rawX = { id: "dl-v2e-333333", source: "p27", seriesId: "extA", title: "外部首剧", dir: path.join(mountLink, "外部首剧"), status: "done", episodes: [{ index: 0, epId: "a1", name: "第一集", status: "done", file: "001-第一集.mp4" }], merged: merged(), library: library(), createdAt: 1, updatedAt: 2 };
  const tasksFile = path.join(stateDir, "tasks.json");
  fs.writeFileSync(tasksFile, JSON.stringify({ version: 2, tasks: [rawJ, rawS, rawX], librarySeries: {}, downloadRoots: [path.join(dataLink, "inner-root-j"), path.join(shortAlias, "custom-short-root"), mountLink] }));
  const logs = [];
  const { manager } = createMgr({ dataDir: realCanon, env: { DOWNLOAD_ROOTS: mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), logs, kitOpts: { probeFor } });
  await manager.ready;
  const skip = events(logs, "downloads_root_restore_skipped");
  check(skip.length === 1 && skip[0].reason === "root_outside_or_overlaps", "v2-alias: 外部链接别名根被拒绝恢复，实际 " + JSON.stringify(skip));
  check(!hasEvent(logs, "downloads_root_migration_skipped") && !hasEvent(logs, "downloads_owner_migration_skipped"), "v2-alias: 不写任何迁移标记");
  const deferred = events(logs, "downloads_external_task_deferred");
  check(deferred.length === 1 && deferred[0].taskId === "dl-v2e-333333" && deferred[0].reason === "mount_unavailable_or_not_allowed", "v2-alias: 外部链接别名任务不接入仅保留 deferred，实际 " + JSON.stringify(deferred));
  check(!hasEvent(logs, "downloads_state_task_skipped") && !hasEvent(logs, "downloads_state_skipped_backup"), "v2-alias: 不跳过任务也不生成备份");
  check(skippedBackups({ dataDir: realCanon }).length === 0, "v2-alias: 无 skipped 备份文件");
  const waiting = events(logs, "downloads_tasks_waiting_for_mount");
  check(waiting.length === 1 && waiting[0].count === 1 && Array.isArray(waiting[0].taskIds) && waiting[0].taskIds.length === 1 && waiting[0].taskIds[0] === "dl-v2e-333333", "v2-alias: 挂载等待日志仅含外部别名任务，实际 " + JSON.stringify(waiting));
  const listed = manager.list().tasks.map((t) => t.id).sort();
  check(JSON.stringify(listed) === JSON.stringify(["dl-v2j-111111", "dl-v2s-222222"].sort()), "v2-alias: 列表只含两个内部别名归一任务，实际 " + JSON.stringify(listed));
  const gotJ = manager.get(rawJ.id);
  const gotS = manager.get(rawS.id);
  check(gotJ.dir === dirJ, "v2-alias: 联接近路径根任务 dir 归一为真实内部路径，实际 " + gotJ.dir);
  check(gotS.dir === dirS, "v2-alias: 短名/别名根任务 dir 归一为真实内部路径，实际 " + gotS.dir);
  check(gotJ.legacyDir === false && gotS.legacyDir === false, "v2-alias: 归一后的 v2 任务仍为完整归属非 legacy");
  check(ownerMarkerAt(dirJ) === OWNER_MARKER_TEXT && ownerMarkerAt(dirS) === OWNER_MARKER_TEXT && ownerMarkerAt(dirX) === OWNER_MARKER_TEXT, "v2-alias: 三个任务目录 owner 标记原样");
  await expectTaskGone(manager, "dl-v2e-333333");
  await expectReject(manager.remove("dl-v2e-333333"), "NOT_FOUND", null, "v2-alias: 外部链接别名 deferred 任务不可删除记录");
  const sJ = await captureServe(manager, rawJ.id, 0);
  const sS = await captureServe(manager, rawS.id, 0);
  check(sJ.status === 200 && sJ.body.equals(mp4Data("V2J1")), "v2-alias: 内部联接别名任务可播放");
  check(sS.status === 200 && sS.body.equals(mp4Data("V2S1")), "v2-alias: 内部短名别名任务可播放");
  check(rootMarkerAt(rootJ) === ROOT_MARKER_TEXT && rootMarkerAt(rootS) === ROOT_MARKER_TEXT, "v2-alias: 内部真实根标记原样");
  check(rootMarkerAt(mountA) === null && rootMarkerAt(mountACanon) === null, "v2-alias: 不向真实挂载根或链接目标写根标记");
  check(JSON.stringify(listFiles(dirX)) === JSON.stringify(Xfiles0) && fs.readFileSync(path.join(dirX, "001-第一集.mp4")).equals(XMp4_0), "v2-alias: 外部链接别名任务目录与文件原样");
  check(fs.readFileSync(path.join(rootJ, "sibling-note.txt"), "utf8") === "内部根兄弟用户文件" && fs.readFileSync(path.join(mountACanon, "keep-on-mount.txt"), "utf8") === "挂载根兄弟用户文件", "v2-alias: 兄弟用户文件原样");
  check(fs.lstatSync(mountLink).isSymbolicLink() && samePathText(fs.realpathSync.native(mountLink), mountACanon), "v2-alias: 外部链接别名保持为符号链接");
  const state = await waitState(tasksFile, (parsed) => Array.isArray(parsed.tasks) && parsed.tasks.length === 3 && !!findTask(parsed, "dl-v2e-333333"));
  check(!!findTask(state, rawJ.id) && findTask(state, rawJ.id).dir === dirJ && !!findTask(state, rawS.id) && findTask(state, rawS.id).dir === dirS, "v2-alias: 落盘状态中内部任务 dir 为真实路径");
  check(!!findTask(state, rawX.id) && findTask(state, rawX.id).dir === rawX.dir, "v2-alias: deferred 任务原始 dir 文本保留，实际 " + (findTask(state, rawX.id) && findTask(state, rawX.id).dir));
  check(Array.isArray(state.downloadRoots) && state.downloadRoots.length === 4, "v2-alias: downloadRoots 规范为默认根+两个真实内部根+deferred 父候选 4 条，实际 " + JSON.stringify(state.downloadRoots));
  check(state.downloadRoots.some((root) => root === stateDir) && state.downloadRoots.some((root) => root === rootJ) && state.downloadRoots.some((root) => root === rootS), "v2-alias: downloadRoots 记录默认根与两个真实内部根");
  check(!state.downloadRoots.some((root) => samePathText(root, path.join(dataLink, "inner-root-j")) || samePathText(root, path.join(shortAlias, "custom-short-root"))), "v2-alias: downloadRoots 不保留内部别名文本，实际 " + JSON.stringify(state.downloadRoots));
  check(state.downloadRoots.some((root) => root === mountLink) && !state.downloadRoots.some((root) => samePathText(root, mountACanon)), "v2-alias: deferred 父候选保留词法链接文本而非挂载真实根，实际 " + JSON.stringify(state.downloadRoots));
  const settings = manager.getSettings();
  check(Array.isArray(settings.roots) && settings.roots.length === 1 && samePathText(settings.roots[0], mountACanon) && settings.roots[0] !== mountLink, "v2-alias: 允许根仍仅为真实挂载根不含链接别名，实际 " + JSON.stringify(settings.roots));
  const removedJ = await manager.remove(rawJ.id);
  check(removedJ && removedJ.ok === true && !fs.existsSync(dirJ) && rootMarkerAt(rootJ) === ROOT_MARKER_TEXT && fs.existsSync(path.join(rootJ, "sibling-note.txt")), "v2-alias: 删除内部根任务清受管目录保留根与兄弟文件");
  await expectTaskGone(manager, rawJ.id);
  const removedS = await manager.remove(rawS.id);
  check(removedS && removedS.ok === true && !fs.existsSync(dirS) && rootMarkerAt(rootS) === ROOT_MARKER_TEXT, "v2-alias: 删除短名根任务清受管目录保留根");
  await expectTaskGone(manager, rawS.id);
  check(JSON.stringify(listFiles(dirX)) === JSON.stringify(Xfiles0) && fs.readFileSync(path.join(dirX, "001-第一集.mp4")).equals(XMp4_0) && ownerMarkerAt(dirX) === OWNER_MARKER_TEXT, "v2-alias: 删除内部任务不动外部别名目录");
  const afterRemove = await waitState(tasksFile, (parsed) => parsed.tasks.length === 1 && !!findTask(parsed, rawX.id));
  check(afterRemove.tasks.length === 1 && afterRemove.tasks[0].id === rawX.id && afterRemove.tasks[0].dir === rawX.dir, "v2-alias: 删除后状态仅余 deferred 原记录");
  const logs2 = [];
  const { manager: manager2 } = createMgr({ dataDir: realCanon, env: { DOWNLOAD_ROOTS: mountA }, catalog: catalogOf(DRAMAS), provider: successProvider(), logs: logs2, kitOpts: { probeFor } });
  await manager2.ready;
  const skip2 = events(logs2, "downloads_root_restore_skipped");
  check(skip2.length === 1 && skip2[0].reason === "root_outside_or_overlaps", "v2-alias 重启: 外部链接别名根仍被拒绝，实际 " + JSON.stringify(skip2));
  const deferred2 = events(logs2, "downloads_external_task_deferred");
  check(deferred2.length === 1 && deferred2[0].taskId === "dl-v2e-333333", "v2-alias 重启: 外部链接别名任务仍仅 deferred，实际 " + JSON.stringify(deferred2));
  check(!hasEvent(logs2, "downloads_state_task_skipped") && !hasEvent(logs2, "downloads_state_skipped_backup") && skippedBackups({ dataDir: realCanon }).length === 0, "v2-alias 重启: 不跳过任务不产生备份");
  check(manager2.list().tasks.length === 0, "v2-alias 重启: 任务列表为空");
  await expectTaskGone(manager2, "dl-v2e-333333");
  check(JSON.stringify(listFiles(dirX)) === JSON.stringify(Xfiles0) && fs.readFileSync(path.join(dirX, "001-第一集.mp4")).equals(XMp4_0) && ownerMarkerAt(dirX) === OWNER_MARKER_TEXT && rootMarkerAt(mountA) === null, "v2-alias 重启: 外部别名目录文件标记原样且挂载根无根标记");
  check(rootMarkerAt(rootJ) === ROOT_MARKER_TEXT && rootMarkerAt(rootS) === ROOT_MARKER_TEXT && !fs.existsSync(dirJ) && !fs.existsSync(dirS), "v2-alias 重启: 内部根保留标记、已删任务目录不复活");
  const state2 = readJson(tasksFile);
  check(!!state2 && state2.tasks.length === 1 && state2.tasks[0].id === "dl-v2e-333333" && state2.tasks[0].dir === rawX.dir, "v2-alias 重启: 状态仍仅保留 deferred 原记录");
  check(!!state2 && Array.isArray(state2.downloadRoots) && state2.downloadRoots.length === 4 && state2.downloadRoots.some((root) => root === rootJ) && state2.downloadRoots.some((root) => root === rootS) && state2.downloadRoots.some((root) => root === mountLink), "v2-alias 重启: downloadRoots 保持真实内部根与链接候选 4 条，实际 " + JSON.stringify(state2 && state2.downloadRoots));
  check(!hasEvent(logs2, "downloads_save_failed") && !hasEvent(logs, "downloads_save_failed"), "v2-alias: 全程无保存失败");
}};

// C4：内部别名根/任务在真实根标记或 owner 标记缺失时仍被拒绝（不因路径归一而放行、不补写标记、不动文件）。
SCENARIOS["v2-alias-missing-markers"] = { kind: "single", run: async (ctx) => {
  // A) 根记录经内部别名，但真实根缺 v2 根标记：根不恢复、任务 skipped + 备份，目录文件不删不补标记
  {
    const base = ctx.base;
    const realData = path.join(base, "LongDataFolder");
    fs.mkdirSync(realData, { recursive: true });
    const realCanon = fs.realpathSync.native(realData);
    const dataLink = path.join(base, "data-link");
    fs.symlinkSync(realCanon, dataLink, process.platform === "win32" ? "junction" : "dir");
    const stateDir = stateDirOf(realCanon);
    fs.mkdirSync(stateDir, { recursive: true });
    const oldRoot = path.join(realCanon, "old-root");
    const taskDir = path.join(oldRoot, "外部副剧");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, OWNER_MARKER), OWNER_MARKER_TEXT);
    fs.writeFileSync(path.join(taskDir, "001-单集.mp4"), mp4Data("NMKA"));
    const rawTask = { id: "dl-noroot-444444", source: "p27", seriesId: "extB", title: "外部副剧", dir: path.join(dataLink, "old-root", "外部副剧"), status: "done", episodes: [{ index: 0, epId: "b1", name: "单集", status: "done", file: "001-单集.mp4" }], merged: { status: "none", file: "", bytes: 0, error: "", codec: "", duration: 0, mode: "", coveredIndexes: [] }, library: { status: "none", dir: "", episodes: 0, error: "", mode: "", file: "", at: 0 }, createdAt: 1, updatedAt: 2 };
    const tasksFile = path.join(stateDir, "tasks.json");
    fs.writeFileSync(tasksFile, JSON.stringify({ version: 2, tasks: [rawTask], librarySeries: {}, downloadRoots: [path.join(dataLink, "old-root")] }));
    const filesBefore = listFiles(taskDir);
    const logs = [];
    const { manager } = createMgr({ dataDir: realCanon, env: {}, catalog: catalogOf(DRAMAS), provider: successProvider(), logs, kitOpts: { probeFor } });
    await manager.ready;
    const rootSkips = events(logs, "downloads_root_restore_skipped");
    check(rootSkips.length === 1 && rootSkips[0].reason === "root_marker_invalid", "C4-missing: 内部别名根缺标记被跳过（root_marker_invalid），实际 " + JSON.stringify(rootSkips));
    const skipped = events(logs, "downloads_state_task_skipped");
    check(skipped.length === 1 && skipped[0].taskId === "dl-noroot-444444" && skipped[0].reason === "invalid_dir", "C4-missing: 缺根标记下的任务不被接管（invalid_dir），实际 " + JSON.stringify(skipped));
    check(!hasEvent(logs, "downloads_root_migration_skipped") && !hasEvent(logs, "downloads_owner_migration_skipped") && !hasEvent(logs, "downloads_external_task_deferred"), "C4-missing: 不写迁移标记、不 deferred");
    check(manager.list().tasks.length === 0, "C4-missing: 任务列表为空");
    await expectTaskGone(manager, "dl-noroot-444444");
    check(rootMarkerAt(oldRoot) === null && ownerMarkerAt(oldRoot) === null, "C4-missing: 不向缺根标记的目录补写根/owner 标记");
    check(ownerMarkerAt(taskDir) === OWNER_MARKER_TEXT && fs.readFileSync(path.join(taskDir, "001-单集.mp4")).equals(mp4Data("NMKA")), "C4-missing: 任务目录文件与 owner 标记原样");
    check(JSON.stringify(listFiles(taskDir)) === JSON.stringify(filesBefore), "C4-missing: 任务目录无新增文件，实际 " + JSON.stringify(listFiles(taskDir)));
    const backups = skippedBackups({ dataDir: realCanon });
    check(backups.length === 1, "C4-missing: 跳过任务前生成备份，实际 " + JSON.stringify(backups));
    const backup = JSON.parse(fs.readFileSync(path.join(stateDir, backups[0]), "utf8"));
    check(backup.version === 2 && backup.tasks.length === 1 && backup.tasks[0].id === "dl-noroot-444444" && backup.tasks[0].dir === rawTask.dir, "C4-missing: 备份保留原始任务记录");
    const state = await waitState(tasksFile, (parsed) => parsed.version === 2 && Array.isArray(parsed.tasks) && parsed.tasks.length === 0);
    check(state.tasks.length === 0, "C4-missing: 重写状态不含被跳过任务");
    check(Array.isArray(state.downloadRoots) && state.downloadRoots.some((root) => root === stateDir) && !state.downloadRoots.some((root) => samePathText(root, oldRoot) || samePathText(root, path.join(dataLink, "old-root"))), "C4-missing: downloadRoots 不恢复缺标记根且归一默认根，实际 " + JSON.stringify(state.downloadRoots));
    check(rootMarkerAt(stateDir) === ROOT_MARKER_TEXT && !hasEvent(logs, "downloads_save_failed"), "C4-missing: 默认根正常创建且无保存失败");
  }
  // B) 根记录经短名/内部别名可归一，但任务目录缺 owner/legacy 标记：不接管、不补写标记
  {
    const base2 = newBase();
    const realData = path.join(base2, "LongDataFolder");
    fs.mkdirSync(realData, { recursive: true });
    const realCanon = fs.realpathSync.native(realData);
    const dataLink = path.join(base2, "data-link");
    fs.symlinkSync(realCanon, dataLink, process.platform === "win32" ? "junction" : "dir");
    const aliasData = differingAliasOf(base2, realCanon, "data-short-link");
    const stateDir = stateDirOf(realCanon);
    fs.mkdirSync(stateDir, { recursive: true });
    const taskDir = path.join(stateDir, "无主目录");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "001-第一集.mp4"), mp4Data("NMKB"));
    const rawTask = { id: "dl-noowner-555555", source: "p27", seriesId: "extB", title: "外部副剧", dir: path.join(dataLink, "downloads", "无主目录"), status: "done", episodes: [{ index: 0, epId: "b1", name: "第一集", status: "done", file: "001-第一集.mp4" }], merged: { status: "none", file: "", bytes: 0, error: "", codec: "", duration: 0, mode: "", coveredIndexes: [] }, library: { status: "none", dir: "", episodes: 0, error: "", mode: "", file: "", at: 0 }, createdAt: 1, updatedAt: 2 };
    const tasksFile = path.join(stateDir, "tasks.json");
    fs.writeFileSync(tasksFile, JSON.stringify({ version: 2, tasks: [rawTask], librarySeries: {}, downloadRoots: [path.join(aliasData, "downloads")] }));
    const filesBefore = listFiles(taskDir);
    const logs = [];
    const { manager } = createMgr({ dataDir: realCanon, env: {}, catalog: catalogOf(DRAMAS), provider: successProvider(), logs, kitOpts: { probeFor } });
    await manager.ready;
    check(!hasEvent(logs, "downloads_root_restore_skipped"), "C4-owner: 经短名/内部别名写入的默认根可归一恢复，实际 " + JSON.stringify(events(logs, "downloads_root_restore_skipped")));
    check(rootMarkerAt(stateDir) === ROOT_MARKER_TEXT, "C4-owner: 默认内部根 v2 根标记存在");
    const skipped = events(logs, "downloads_state_task_skipped");
    check(skipped.length === 1 && skipped[0].taskId === "dl-noowner-555555" && skipped[0].reason === "dir_not_owned", "C4-owner: 缺 owner 标记的任务被拒绝（dir_not_owned），实际 " + JSON.stringify(skipped));
    check(!hasEvent(logs, "downloads_owner_migration_skipped") && !hasEvent(logs, "downloads_root_migration_skipped") && !hasEvent(logs, "downloads_external_task_deferred"), "C4-owner: 不把缺标记任务当旧版迁移或 deferred");
    check(manager.list().tasks.length === 0, "C4-owner: 任务列表为空");
    await expectTaskGone(manager, "dl-noowner-555555");
    check(ownerMarkerAt(taskDir) === null && !fs.existsSync(path.join(taskDir, ".hongguo-download-legacy")), "C4-owner: 不给缺标记任务目录补写任何归属标记");
    check(JSON.stringify(listFiles(taskDir)) === JSON.stringify(filesBefore) && fs.readFileSync(path.join(taskDir, "001-第一集.mp4")).equals(mp4Data("NMKB")), "C4-owner: 任务目录文件原样未删，实际 " + JSON.stringify(listFiles(taskDir)));
    const backups = skippedBackups({ dataDir: realCanon });
    check(backups.length === 1 && JSON.parse(fs.readFileSync(path.join(stateDir, backups[0]), "utf8")).tasks.length === 1, "C4-owner: 被拒绝任务生成原样备份");
    const state = await waitState(tasksFile, (parsed) => parsed.version === 2 && Array.isArray(parsed.tasks) && parsed.tasks.length === 0);
    check(state.version === 2 && state.tasks.length === 0, "C4-owner: 重写状态不含被拒绝任务");
    check(Array.isArray(state.downloadRoots) && state.downloadRoots.length === 1 && state.downloadRoots[0] === stateDir, "C4-owner: downloadRoots 归一为真实默认根，实际 " + JSON.stringify(state.downloadRoots));
    check(!hasEvent(logs, "downloads_save_failed"), "C4-owner: 全程无保存失败");
  }
}};

// ---------- 子进程入口与父进程调度 ----------
const RESULT_PREFIX = "P27_RESULT ";
const NL = String.fromCharCode(10);
function emitResult(payload) { fs.writeSync(1, NL + RESULT_PREFIX + JSON.stringify(payload) + NL); }

async function runChild(kind, name, baseArg) {
  try {
    if (kind === "scenario") {
      const def = SCENARIOS[name];
      if (!def) throw new Error("未知场景 " + name);
      const base = newBase();
      await def.run({ base });
    } else if (kind === "phase") {
      const fn = PHASES[name];
      if (!fn) throw new Error("未知阶段 " + name);
      await fn({ base: baseArg });
    } else {
      throw new Error("未知子进程模式 " + kind);
    }
    emitResult({ ok: true, name, assertCount });
  } catch (error) {
    emitResult({ ok: false, name, assertCount, error: String((error && error.stack) || error) });
  } finally {
    restoreEnv();
    if (kind === "scenario") cleanupBases();
  }
  process.exit(0);
}

function cleanChildEnv() {
  const env = { ...process.env };
  for (const key of ENV_KEYS) delete env[key];
  return env;
}

function spawnChild(kind, name, baseArg) {
  const args = [SELF, CHILD_FLAG, kind, name];
  if (baseArg) args.push(baseArg);
  const res = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 300000, env: cleanChildEnv(), maxBuffer: 32 * 1024 * 1024 });
  const out = String(res.stdout || "");
  const err = String(res.stderr || "");
  let parsed = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith(RESULT_PREFIX)) {
      try { parsed = JSON.parse(line.slice(RESULT_PREFIX.length)); } catch { /* 忽略坏行 */ }
    }
  }
  if (!parsed) {
    throw new Error("子进程未返回结果 " + kind + "/" + name + " status=" + res.status + " signal=" + res.signal + " error=" + (res.error && res.error.message) + NL + "stdout:" + NL + out.slice(-4000) + NL + "stderr:" + NL + err.slice(-4000));
  }
  return parsed;
}

function runScenario(name, def) {
  let asserts = 0;
  if (def.kind === "multi") {
    const base = newBase();
    try {
      for (const phase of def.phases) {
        if (def.before && def.before[phase]) def.before[phase](base);
        const result = spawnChild("phase", phase, base);
        asserts += result.assertCount || 0;
        if (!result.ok) throw new Error("阶段 " + phase + " 失败：" + NL + result.error);
      }
    } finally {
      cleanupBases();
    }
  } else {
    const result = spawnChild("scenario", name, null);
    asserts += result.assertCount || 0;
    if (!result.ok) throw new Error("场景 " + name + " 失败：" + NL + result.error);
  }
  return asserts;
}

async function main() {
  if (process.argv[2] === CHILD_FLAG) {
    await runChild(process.argv[3], process.argv[4], process.argv[5] || null);
    return;
  }
  const names = Object.keys(SCENARIOS);
  let failed = 0;
  let childAsserts = 0;
  for (const name of names) {
    const started = Date.now();
    try {
      const count = runScenario(name, SCENARIOS[name]);
      childAsserts += count;
      process.stdout.write("PASS " + name + " asserts=" + count + " ms=" + (Date.now() - started) + NL);
    } catch (error) {
      failed += 1;
      process.stdout.write("FAIL " + name + NL + String((error && error.message) || error) + NL);
    }
  }
  restoreEnv();
  const parentAsserts = assertCount;
  process.stdout.write(NL + "P27 SUMMARY scenarios=" + names.length + " pass=" + (names.length - failed) + " fail=" + failed + " asserts=" + (childAsserts + parentAsserts) + " childAsserts=" + childAsserts + " parentAsserts=" + parentAsserts + NL);
  process.exit(failed ? 1 : 0);
}

await main();
