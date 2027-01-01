// P19 第二轮 review 回归：d1 嵌套保存根与旧状态恢复；d2 重试/重合并保留旧合集直至新合集校验成功；d3 设置线程持久化与非法拒绝；d4 Range 失败立即中止其它在途分块；d5 前端线程偏好/默认设置语义。
// 运行：node server/tests/p19-download-review-regressions.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "../..");
const CHUNK = 4 * 1024 * 1024;
const ENV_KEYS = ["DOWNLOAD_THREADS", "DOWNLOAD_NFO", "DOWNLOAD_DIR"];
const ENV_BACKUP = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of ENV_KEYS) delete process.env[key];

const { createDownloads } = await import(pathToFileURL(path.resolve(HERE, "../downloads.mjs")).href);
const APP = fs.readFileSync(path.join(APP_ROOT, "web", "app.js"), "utf8");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
async function scenario(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name + " (" + (Date.now() - started) + "ms)");
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log("FAIL " + name + ": " + String((error && error.stack) || error));
  }
}
function check(cond, msg) { if (!cond) throw new Error(msg); }
async function expectReject(promise, code, pattern) {
  let error = null;
  try { await promise; } catch (caught) { error = caught; }
  check(!!error, "期望拒绝，实际成功");
  if (code) check(error.code === code, "错误码应为 " + code + "，实际 " + error.code + "：" + String(error.message || error));
  if (pattern) check(pattern.test(String(error.message || error)), "错误信息不匹配 " + pattern + "：" + String(error.message || error));
  return error;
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
function thirdPartyCatalog(map) {
  return {
    async detail(source, seriesId) {
      const def = map[seriesId];
      if (!def) throw new Error("未知第三方测试剧 " + seriesId);
      return { source, seriesId, title: def.title || seriesId, cover: "", finished: true, builtin: false, episodes: [{ id: "ep-" + seriesId, name: "E1" }] };
    },
    async play(source, opts) {
      const key = String(opts.id).replace(/^ep-/, "");
      if (!map[key]) throw new Error("未知第三方分集 " + opts.id);
      return map[key].play;
    },
  };
}
function successProvider() {
  return {
    async stream(epId) {
      const data = mp4Data("EP" + epId);
      return { codec: "h264", channel: "test", total: data.length, async chunk(offset, end) { return data.subarray(offset, Math.min(data.length, end + 1)); } };
    },
  };
}
class FakeChild extends EventEmitter {
  constructor(spec) {
    super();
    this.spec = spec || {};
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
    this.closed = false;
    this.timers = new Set();
    queueMicrotask(() => this._begin());
  }
  _timer(fn, ms) { const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, Math.max(0, ms)); this.timers.add(timer); return timer; }
  _close(code, signal) {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.emit("close", code, signal);
  }
  _begin() {
    if (this.closed) return;
    const spec = this.spec;
    if (spec.onSpawn) spec.onSpawn(this);
    if (spec.mode === "hang") return;
    if (spec.mode === "fail") {
      this._timer(() => { if (!this.closed) { if (spec.stderr) this.stderr.emit("data", Buffer.from(spec.stderr)); this._close(spec.code ?? 1, null); } }, spec.delayMs ?? 1);
      return;
    }
    this._timer(() => {
      if (this.closed) return;
      if (spec.write) {
        try { fs.writeFileSync(spec.outPath, spec.write); } catch (error) { this.emit("error", error); this._close(-1, null); return; }
      }
      if (spec.stdout) this.stdout.emit("data", Buffer.from(spec.stdout));
      this._close(0, null);
    }, spec.delayMs ?? 1);
  }
  kill(signal = "SIGTERM") {
    if (this.closed || this.killed) return true;
    this.killed = true;
    this._timer(() => { if (!this.closed) this._close(null, signal || "SIGTERM"); }, this.spec.killDelayMs ?? 1);
    return true;
  }
}
function makeSpawnKit(opts = {}) {
  const ffmpegCalls = [];
  const probeCalls = [];
  function spawn(cmd, args) {
    const base = path.basename(String(args[args.length - 1] || ""));
    const isProbe = args.some((arg) => String(arg).includes("-show_entries")) || /ffprobe(\.exe)?$/i.test(path.basename(String(cmd)));
    if (isProbe) {
      const entry = { cmd: String(cmd), args: [...args], base };
      probeCalls.push(entry);
      const meta = (opts.probeFor && opts.probeFor({ base, args })) || { codec: "h264", width: 640, height: 360, duration: 2 };
      const payload = JSON.stringify({ streams: [{ codec_type: "video", codec_name: meta.codec || "h264", width: meta.width ?? 640, height: meta.height ?? 360 }], format: { duration: String(meta.duration ?? 2), size: String(meta.size ?? 16) } });
      return new FakeChild({ mode: "success", stdout: payload, delayMs: 1 });
    }
    const n = ffmpegCalls.length + 1;
    const outPath = args[args.length - 1];
    const entry = { cmd: String(cmd), args: [...args], n, outPath };
    ffmpegCalls.push(entry);
    const spec = (opts.ffmpegFor && opts.ffmpegFor({ cmd: String(cmd), args, n, outPath })) || { mode: "success", write: Buffer.alloc(32), delayMs: 1 };
    return new FakeChild({ ...spec, outPath });
  }
  return { spawn, ffmpegCalls, probeCalls };
}
function makeManager({ catalog, provider, dataDir, kit }) {
  let dir = dataDir;
  if (!dir) dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p19-"));
  const logs = [];
  const manager = createDownloads({
    catalog, provider, dataDir: dir, ffmpeg: "ffmpeg", selfBase: "http://127.0.0.1:9", token: "", concurrency: 1,
    log: (...args) => logs.push(args.map(String).join(" ")),
    spawn: kit ? kit.spawn : undefined,
  });
  return { manager, dir, logs };
}
async function waitTask(manager, id, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = manager.get(id);
    if (!["queued", "running", "merging"].includes(task.status)) return task;
    if (Date.now() >= deadline) throw new Error("等待任务结束超时 " + id + " status=" + task.status + " error=" + task.error);
    await sleep(10);
  }
}
async function waitLibrary(manager, id, statuses = ["done"], timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = manager.get(id);
    if (task.library && statuses.includes(task.library.status)) return task;
    if (Date.now() >= deadline) throw new Error("等待目录整理超时 " + id + " library=" + JSON.stringify(task.library) + " status=" + task.status);
    await sleep(10);
  }
}
async function waitFor(fn, msg, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("等待条件超时：" + msg);
    await sleep(10);
  }
}
async function cleanup(dir, manager) {
  try { await manager.ready; } catch {}
  for (let i = 0; i < 200 && manager && manager.active() > 0; i += 1) await sleep(25);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }).catch(() => {});
}
function visible(dir) {
  return fs.readdirSync(dir).filter((name) => !name.startsWith(".")).sort();
}
function allFiles(dir) {
  return fs.readdirSync(dir).sort();
}
async function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
async function waitState(stateFile, pred, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const parsed = await readJson(stateFile);
    if (parsed && pred(parsed)) return parsed;
    if (Date.now() >= deadline) throw new Error("等待状态落盘超时：" + stateFile);
    await sleep(25);
  }
}
class CaptureWritable extends Writable {
  constructor() { super(); this.chunks = []; this.statusCode = 0; this.headers = {}; }
  _write(chunk, _enc, cb) { this.chunks.push(Buffer.from(chunk)); cb(); }
  writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; }
}
async function captureServe(manager, id, index) {
  const res = new CaptureWritable();
  const ended = new Promise((resolve, reject) => { res.on("finish", resolve); res.on("error", reject); });
  await manager.serveFile({ method: "GET", headers: {} }, res, id, index);
  await ended;
  return { status: res.statusCode, body: Buffer.concat(res.chunks) };
}

// ---------------------------------------------------------------------------
await scenario("P19-1 d1：嵌套保存根被拒；删除任务不影响其它目录；伪造嵌套下载根在旧状态加载时被拒", async () => {
  const defs = {
    NestA: { desc: "甲", episodes: [{ id: "a1", name: "一" }] },
    NestB: { desc: "乙", episodes: [{ id: "b1", name: "一" }] },
    NestC: { desc: "丙", episodes: [{ id: "c1", name: "一" }] },
    NestD: { desc: "丁", episodes: [{ id: "d1", name: "一" }] },
    NestE: { desc: "戊", episodes: [{ id: "e1", name: "一" }] },
  };
  const catalog = catalogOf(defs);
  const provider = successProvider();
  const m1 = makeManager({ catalog, provider, kit: makeSpawnKit() });
  try {
    await m1.manager.ready;
    const a = await m1.manager.create({ source: "builtin", id: "NestA", mode: "all", merge: false, threads: 1 });
    await waitTask(m1.manager, a.id);
    await waitLibrary(m1.manager, a.id);
    const aDir = m1.manager.get(a.id).dir;
    const aVisible = visible(aDir);
    check(aVisible.includes("001-一.mp4") && aVisible.includes("001-一.nfo") && aVisible.includes("tvshow.nfo") && !aVisible.includes("movie.nfo"), "A 应保留分集目录布局（原片+分集NFO+tvshow.nfo，无 movie.nfo）：" + JSON.stringify(aVisible));
    const aRel = path.relative(m1.dir, aDir).split(path.sep).join("/");
    // 1) 新保存位置指向已有任务目录或其子目录：必须拒绝且不能动已有任务任何文件。
    await expectReject(m1.manager.create({ source: "builtin", id: "NestB", mode: "all", merge: false, threads: 1, subdir: aRel }), "BAD_INPUT", /保存位置/);
    await expectReject(m1.manager.create({ source: "builtin", id: "NestB", mode: "all", merge: false, threads: 1, subdir: aRel + "/nested" }), "BAD_INPUT", /保存位置/);
    check(m1.manager.list().tasks.length === 1, "拒绝后只能有 A 一个任务");
    assert.deepEqual(visible(aDir), aVisible, "拒绝不能修改已有任务目录");
    // 2) 另一个正常目录的任务不受 A 删除影响。
    const c = await m1.manager.create({ source: "builtin", id: "NestC", mode: "all", merge: false, threads: 1, subdir: "shows" });
    await waitTask(m1.manager, c.id);
    await waitLibrary(m1.manager, c.id);
    const cDir = m1.manager.get(c.id).dir;
    const cVisible = visible(cDir);
    check(cVisible.includes("001-一.mp4") && cVisible.includes("tvshow.nfo") && !cVisible.includes("movie.nfo"), "C 应保留自己的分集目录布局：" + JSON.stringify(cVisible));
    await m1.manager.remove(a.id);
    check(!fs.existsSync(aDir), "删除 A 后 A 自己的目录应清理");
    check(fs.existsSync(cDir), "C 的目录必须保留");
    assert.deepEqual(visible(cDir), cVisible, "C 的文件必须原样保留");
    check(m1.manager.get(c.id).library.status === "done" && m1.manager.get(c.id).library.dir === cDir, "C 的整理结果不受影响");
  } finally { await cleanup(m1.dir, m1.manager); }

  // 3) 伪造旧状态：把带合法根标记的嵌套目录放进已有任务目录内，并加入 downloadRoots + 伪造任务记录。
  const m2 = makeManager({ catalog: catalogOf(defs), provider: successProvider(), kit: makeSpawnKit() });
  let dir2 = m2.dir;
  try {
    await m2.manager.ready;
    const d = await m2.manager.create({ source: "builtin", id: "NestD", mode: "all", merge: false, threads: 1 });
    await waitTask(m2.manager, d.id);
    await waitLibrary(m2.manager, d.id);
    const dDir = m2.manager.get(d.id).dir;
    const dVisible = visible(dDir);
    const stateFile = path.join(dir2, "downloads", "tasks.json");
    const state = await waitState(stateFile, (j) => j.tasks && j.tasks.length === 1 && Array.isArray(j.downloadRoots) && j.tasks[0].library.status === "done");
    const nestedRoot = path.join(dDir, "nested-root");
    const nestedTaskDir = path.join(nestedRoot, "FakeTask");
    fs.mkdirSync(nestedTaskDir, { recursive: true });
    fs.writeFileSync(path.join(nestedRoot, ".hongguo-downloads-root"), "hongguo-web managed downloads root v2\n");
    const ownerText = fs.readFileSync(path.join(dDir, ".hongguo-download-owner"));
    fs.writeFileSync(path.join(nestedTaskDir, ".hongguo-download-owner"), ownerText);
    fs.writeFileSync(path.join(nestedTaskDir, "001-伪造.mp4"), "fake");
    const fakeId = "dl-fake-nested";
    const fakeTask = JSON.parse(JSON.stringify(state.tasks[0]));
    fakeTask.id = fakeId; fakeTask.seriesId = fakeId; fakeTask.title = "FakeTask"; fakeTask.source = "builtin";
    fakeTask.dir = nestedTaskDir; fakeTask.status = "done"; fakeTask.merged = { status: "none", file: "", bytes: 0, error: "", mode: "" };
    fakeTask.episodes = [{ id: "fake-e1", epId: "fake-e1", name: "伪造", index: 0, status: "done", file: "001-伪造.mp4", bytes: 4, total: 4, error: "", purged: false }];
    state.tasks.push(fakeTask);
    state.downloadRoots.push(path.relative(dir2, nestedRoot).split(path.sep).join("/"));
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    const m3 = makeManager({ catalog: catalogOf(defs), provider: successProvider(), dataDir: dir2, kit: makeSpawnKit() });
    try {
      await m3.manager.ready;
      check(m3.logs.some((line) => line.includes("downloads_root_restore_skipped")), "嵌套下载根必须记录恢复跳过日志：" + m3.logs.join(" | "));
      const ids = m3.manager.list().tasks.map((t) => t.id);
      assert.deepEqual(ids, [d.id], "嵌套根下的伪造任务不得载入");
      check((() => { try { m3.manager.get(fakeId); return false; } catch { return true; } })(), "伪造任务不应可访问");
      await m3.manager.remove(d.id);
      check(!fs.existsSync(dDir), "删除所属任务后，其自有目录（含嵌套内容）应整体清理");
      check(!fs.existsSync(nestedRoot), "被拒的嵌套根随所属任务目录一起清理");
    } finally { await cleanup(dir2, m3.manager); }
  } finally { if (fs.existsSync(dir2)) await fsp.rm(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }).catch(() => {}); }
});

// ---------------------------------------------------------------------------
function makeRetryEnv(id, names) {
  const defs = { [id]: { desc: "重试剧", tags: ["测试"], year: "2024", episodes: names.map((name, i) => ({ id: "e" + i, name })) } };
  let ffmpegPlan = [];
  let hung = null;
  const kit = makeSpawnKit({
    probeFor: ({ base }) => ({ codec: "h264", width: 640, height: 360, duration: /^\d{3}-/.test(String(base)) ? 2 : 60 }),
    ffmpegFor: ({ outPath }) => {
      const plan = ffmpegPlan.shift() || { mode: "success", write: Buffer.alloc(24, 0x41), delayMs: 1 };
      if (plan.mode === "hang") { plan.onSpawn = (child) => { hung = { child, outPath }; }; }
      return plan;
    },
  });
  const failEpIds = new Set();
  const counts = { streams: 0 };
  const provider = {
    async stream(epId) {
      counts.streams += 1;
      const data = mp4Data("EP" + epId);
      return {
        codec: "h264", channel: "test", total: data.length,
        async chunk(offset, end) {
          if (failEpIds.has(epId)) throw new Error("ep-retry-fail");
          return data.subarray(offset, Math.min(data.length, end + 1));
        },
      };
    },
  };
  const catalog = catalogOf(defs);
  const m = makeManager({ catalog, provider, kit });
  return {
    m, manager: m.manager, dir: m.dir, kit, counts, failEpIds, id, catalog, provider,
    oldBytes: Buffer.alloc(24, 0x41), newBytes: Buffer.alloc(24, 0x42),
    setPlan(plan) { ffmpegPlan = plan.slice(); }, peekHung() { return hung; }, resetHung() { hung = null; },
    restart() { return makeManager({ catalog, provider, dataDir: m.dir, kit }).manager; },
  };
}
const tempLeftovers = (dirPath) => fs.readdirSync(dirPath).filter((name) => /\.part|\.concat-|\.tmp$/.test(name));

// F5 之后 remove 仅允许“全 done、无 live raw、已下载索引全部被当前合集覆盖”的幸存者继承合集。
// 这里先真实下载 A([0,1] 合集) 与 B(同剧同 [0,1] 不合并)，再由合法继承把合集交给 B，
// 然后在持久化状态里给 B.merged 标记一次“重新合并失败已保留旧合集”（旧合集与真实覆盖 [0,1] 均保留），
// 重新加载后验证带旧合集的重试/重合并恢复路径。绝不把不同分集强行塞进旧合集 coverage。
async function prepareInherited(env) {
  const { manager } = env;
  await manager.ready;
  env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
  const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
  await waitTask(manager, a.id);
  const aTask = await waitLibrary(manager, a.id);
  const oldFile = aTask.library.file;
  check(aTask.status === "done" && aTask.library.mode === "movie" && aTask.library.file === oldFile, "A 应合并出规范长视频：" + JSON.stringify(aTask.library));
  assert.deepEqual(visible(aTask.dir), [oldFile, "movie.nfo"].sort());
  assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
  // B 下载与 A 完全相同的 [0,1]（不合并）；被 A 的规范合集覆盖，raw 被折叠，library 指向旧合集。
  const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: false, threads: 1 });
  check(b.dir === aTask.dir, "同剧同目录任务应复用同一目录");
  let bTask = await waitTask(manager, b.id);
  bTask = await waitLibrary(manager, b.id);
  check(bTask.status === "done" && bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "B 下载同覆盖分集后应被 A 的规范合集覆盖：" + JSON.stringify({ status: bTask.status, library: bTask.library }));
  check(bTask.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "B 的 raw 应已被规范合集折叠清理");
  assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort());
  // F5 合法继承：B 全部 done、无 live raw、索引 {0,1} 全在 A 合集 coverage {0,1} 内。
  await manager.remove(a.id);
  bTask = manager.get(b.id);
  const endpoint = "/api/downloads/" + b.id + "/file";
  check(bTask.status === "done", "合法继承后 B 保持 done：" + bTask.status);
  check(bTask.merged.status === "done" && bTask.merged.file === endpoint && bTask.merged.bytes === env.oldBytes.length, "B 应合法继承同覆盖旧完整合集（公开端点+字节数）：" + JSON.stringify(bTask.merged));
  check((bTask.merged.error || "") === "", "继承的合集不得带假错误文案：" + bTask.merged.error);
  check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "B 的整理结果应指向继承的规范合集：" + JSON.stringify(bTask.library));
  assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort(), "删除 A 后 B 继承目录只保留规范合集+movie.nfo");
  assert.deepEqual(fs.readFileSync(path.join(bTask.dir, oldFile)), env.oldBytes);
  assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "B 继承的 file 端点可取旧合集");
  // 现实状态：B 之前一次重新合并失败，旧合集 done 且带错误文案，真实 coverage 仍为 [0,1]；重载后应 retryable。
  const stateFile = path.join(env.dir, "downloads", "tasks.json");
  await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
    j.tasks.some((t) => t.id === b.id && t.merged && t.merged.status === "done") &&
    !j.tasks.some((t) => t.id === a.id));
  await sleep(120);
  const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const bRec = onDisk.tasks.find((t) => t.id === b.id);
  check(!!bRec, "种子状态应含 B 任务记录");
  check(Array.isArray(bRec.merged.coveredIndexes) && bRec.merged.coveredIndexes.includes(0) && bRec.merged.coveredIndexes.includes(1), "继承后旧合集应保留真实覆盖 [0,1]：" + JSON.stringify(bRec.merged));
  bRec.merged = { ...bRec.merged, error: "本次重新合并失败，已保留原合集：保留旧合集种子" };
  // 现实状态：用户发起过重新合并（merge=true）但失败，旧合集与真实覆盖 [0,1] 保留，任务可重试。
  bRec.merge = true;
  bRec.updatedAt = Date.now();
  fs.writeFileSync(stateFile, JSON.stringify(onDisk, null, 2));
  await sleep(40);
  const manager2 = env.restart();
  await manager2.ready;
  env.manager = manager2;
  env.m = { manager: manager2, dir: env.dir, logs: [] };
  bTask = manager2.get(b.id);
  check(bTask.status === "done" && bTask.retryable === true, "保留旧合集+合并失败标记的 B 应 done 且 retryable：" + JSON.stringify({ status: bTask.status, retryable: bTask.retryable }));
  check(bTask.merged.status === "done" && bTask.merged.file === endpoint && bTask.merged.bytes === env.oldBytes.length, "重载后旧合集仍可播：" + JSON.stringify(bTask.merged));
  check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "重载后 library 仍指向旧合集：" + JSON.stringify(bTask.library));
  assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort());
  assert.deepEqual((await captureServe(manager2, b.id, "merged")).body, env.oldBytes, "重载后旧合集端点字节不变");
  return { aId: a.id, bId: b.id, oldFile, endpoint, bTask, manager: manager2 };
}

// P19-2b：带旧合集的任务重试进入合并 → 取消保留旧合集；再重试成功才替换旧文件并清理孤儿引用。
await scenario("P19-2b d2（取消→成功）：带旧合集任务合并中取消恢复旧合集并保持可播放；再次重试成功才替换旧合集、清理旧文件且状态无孤儿引用", async () => {
  const env = makeRetryEnv("RetryCancel", ["甲", "乙", "丙", "丁"]);
  const { dir } = env;
  let manager = env.manager;
  try {
    const prep = await prepareInherited(env);
    manager = prep.manager;
    const { bId, oldFile, endpoint } = prep;
    const stateFile = path.join(dir, "downloads", "tasks.json");
    // 合并进行中取消：旧合集仍在盘上；取消后恢复旧合集状态与可播放，不残留临时分片。
    env.setPlan([{ mode: "hang" }]);
    env.resetHung();
    await manager.retry(bId);
    await waitFor(() => {
      const cur = manager.get(bId);
      return cur.status === "merging" && cur.merged.status === "running" && env.peekHung() ? cur : null;
    }, "进入合并中");
    check(fs.existsSync(path.join(prep.bTask.dir, oldFile)), "合并进行中旧合集文件必须仍在盘上");
    assert.deepEqual(fs.readFileSync(path.join(prep.bTask.dir, oldFile)), env.oldBytes, "合并进行中旧合集字节不变");
    await manager.cancel(bId);
    let task = await waitTask(manager, bId);
    task = await waitLibrary(manager, bId);
    check(task.status === "canceled", "取消后状态应为 canceled：" + task.status);
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length, "取消后应恢复旧合集（公开播放端点+字节数）：" + JSON.stringify(task.merged));
    check(/已取消，已保留原合集/.test(task.merged.error || ""), "应注明重新合并已取消并保留旧合集：" + task.merged.error);
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile, "取消后整理结果仍指向旧合集：" + JSON.stringify(task.library));
    assert.deepEqual(visible(task.dir), [oldFile, "movie.nfo"].sort());
    assert.deepEqual(fs.readFileSync(path.join(task.dir, oldFile)), env.oldBytes);
    assert.deepEqual((await captureServe(manager, bId, "merged")).body, env.oldBytes);
    assert.deepEqual(tempLeftovers(task.dir), [], "取消不能残留临时/分片文件");
    // 重试成功：新合集校验通过后才替换旧合集，旧文件被清理，状态/呈现/播放都指向新合集，无孤儿引用。
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    await manager.retry(bId);
    task = await waitTask(manager, bId);
    task = await waitLibrary(manager, bId);
    check(task.status === "done" && task.library.status === "done", "成功重试后应 done：" + task.status + " / " + JSON.stringify(task.library));
    const newFile = task.library.file;
    check(!!newFile && newFile !== oldFile && task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.newBytes.length, "成功后应换用新合集文件（library.file 换名，merged.file 仍为该任务播放端点）：" + JSON.stringify({ merged: task.merged, library: task.library }));
    check((task.merged.error || "") === "", "成功后不应残留“保留原合集”错误：" + task.merged.error);
    check(task.library.mode === "movie" && task.library.file === newFile, "整理结果应指向新合集：" + JSON.stringify(task.library));
    assert.deepEqual(visible(task.dir), [newFile, "movie.nfo"].sort(), "只应留下新合集+movie.nfo：" + JSON.stringify(visible(task.dir)));
    check(!fs.existsSync(path.join(task.dir, oldFile)), "新合集校验成功后旧合集文件必须清理");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, newFile)), env.newBytes, "新合集字节应来自新一次 ffmpeg 输出");
    assert.deepEqual((await captureServe(manager, bId, "merged")).body, env.newBytes, "file 播放入口应返回新合集");
    check(task.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "成功后分集仍应清除");
    const saved = await waitState(stateFile, (j) => {
      const t = (j.tasks || []).find((item) => item.id === bId);
      return t && t.merged && t.merged.file === newFile && t.merged.status === "done" && t.library && t.library.status === "done" && t.library.file === newFile;
    });
    const savedTask = saved.tasks.find((item) => item.id === bId);
    check(!JSON.stringify(saved).includes(oldFile), "状态文件不得残留旧合集文件引用（孤儿引用）");
    check(savedTask.merged.file === newFile && savedTask.library.file === newFile, "落盘状态指向新合集");
    assert.deepEqual(tempLeftovers(task.dir), [], "成功路径也不能残留临时文件");
    assert.equal(env.counts.streams, 8, "A 首次 2 集 + B 首次 2 集 + 取消重试 2 集 + 成功重试 2 集");
  } finally { await cleanup(dir, env.manager); }
});

// P19-2c：带旧合集任务重新合并失败——旧合集保持 done/端点/字节；任务落 done 但可重试，再重试成功才替换。
await scenario("P19-2c d2（重新合并失败）：新合集 ffmpeg 失败时恢复旧合集 done/播放端点/字节不变、无临时文件，任务 done 且 retryable=true；再重试成功替换旧合集", async () => {
  const env = makeRetryEnv("RetryMergeFail", ["甲", "乙", "丙", "丁"]);
  const { dir } = env;
  let manager = env.manager;
  try {
    const prep = await prepareInherited(env);
    manager = prep.manager;
    const { bId, oldFile, endpoint } = prep;
    env.setPlan([{ mode: "fail", stderr: "merge-fail-test", delayMs: 5 }]);
    await manager.retry(bId);
    let task = await waitTask(manager, bId);
    task = await waitLibrary(manager, bId);
    check(task.status === "done", "重新合并失败但旧合集仍有效，任务应为 done：" + task.status + " / " + task.error);
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length, "重新合并失败后仍应保留旧合集：" + JSON.stringify(task.merged));
    check(/本次重新合并失败，已保留原合集/.test(task.merged.error || ""), "应注明重新合并失败并保留旧合集：" + task.merged.error);
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile, "失败后整理仍指向旧合集：" + JSON.stringify(task.library));
    check(task.retryable === true, "合并失败但有旧合集时任务应 retryable=true：" + JSON.stringify({ status: task.status, retryable: task.retryable, error: task.error }));
    check(task.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "失败后重新下载的分集再次归档清理");
    assert.equal(env.kit.ffmpegCalls.length, 2, "A 合并 1 次 + B 失败那次合并 1 次");
    assert.deepEqual(visible(task.dir), [oldFile, "movie.nfo"].sort());
    assert.deepEqual(fs.readFileSync(path.join(task.dir, oldFile)), env.oldBytes, "旧合集字节不能被破坏");
    assert.deepEqual((await captureServe(manager, bId, "merged")).body, env.oldBytes, "旧合集仍可经 file 入口播放");
    assert.deepEqual(tempLeftovers(task.dir), [], "失败不能残留临时/分片文件");
    // 失败后 API 必须接受重试；再次重试成功才替换旧合集并清理旧文件。
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    await manager.retry(bId);
    task = await waitTask(manager, bId);
    task = await waitLibrary(manager, bId);
    check(task.status === "done" && task.library.status === "done", "再次重试成功后应 done：" + task.status + " / " + JSON.stringify(task.library));
    const newFile = task.library.file;
    check(!!newFile && newFile !== oldFile, "再次重试成功后应换用新合集文件：" + JSON.stringify({ oldFile, newFile }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.newBytes.length, "再次重试成功后公开合集应指向新文件：" + JSON.stringify(task.merged));
    check((task.merged.error || "") === "", "再次重试成功后不应残留“保留原合集”错误：" + task.merged.error);
    check(task.retryable === false, "成功完成后不应再 retryable：" + task.retryable);
    assert.deepEqual(visible(task.dir), [newFile, "movie.nfo"].sort(), "只应留下新合集+movie.nfo：" + JSON.stringify(visible(task.dir)));
    check(!fs.existsSync(path.join(task.dir, oldFile)), "新合集成功后旧合集文件必须清理");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, newFile)), env.newBytes, "新合集字节应来自新一次 ffmpeg 输出");
    assert.deepEqual((await captureServe(manager, bId, "merged")).body, env.newBytes, "file 播放入口应返回新合集");
    check(task.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "成功后分集仍应清除");
    assert.deepEqual(tempLeftovers(task.dir), [], "成功路径不能残留临时文件");
    assert.equal(env.kit.ffmpegCalls.length, 3, "A 合并 1 次 + B 失败 1 次 + B 成功重试 1 次");
  } finally { await cleanup(dir, env.manager); }
});

// P19-6（lead m01380 F4/F5 更新）：合法继承的同覆盖旧合集 + 后续追加 raw 分集；
// 部分重试失败时旧合集与已重下的新 raw 都不得误删；library.episodes 反映真实 live raw；最终全成后才合并替换。
await scenario("P19-6 d2/F4 混合旧合集：合法继承 [0,1] 旧合集后追加 done raw 丙与 failed 丁；重试一集失败保留旧合集+新 raw（library movie episodes=2 真实覆盖），全成后合并替换旧合集", async () => {
  const env = makeRetryEnv("InheritShow", ["甲", "乙", "丙", "丁"]);
  const dir = env.dir;
  let manager = env.manager;
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: "InheritShow", mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
    await waitTask(manager, a.id);
    const aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    check(aTask.status === "done" && aTask.library.mode === "movie" && aTask.library.file === oldFile, "A 应合并出规范长视频：" + JSON.stringify(aTask.library));
    assert.deepEqual(visible(aTask.dir), [oldFile, "movie.nfo"].sort());
    assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
    // B 真实下载与 A 完全相同的 [0,1]（不合并），被规范合集覆盖。
    const b = await manager.create({ source: "builtin", id: "InheritShow", mode: "episodes", episodes: [0, 1], merge: false, threads: 1 });
    check(b.dir === a.dir, "同剧同目录任务应复用同一目录");
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(bTask.status === "done" && bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "B 应被 A 的规范合集覆盖：" + JSON.stringify({ status: bTask.status, library: bTask.library }));
    check(bTask.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "B 的 raw 应已被规范合集折叠清理");
    assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort());
    // F5 合法继承：全 done、无 live raw、索引全在合集 coverage 内。
    await manager.remove(a.id);
    bTask = manager.get(b.id);
    const bEndpoint = "/api/downloads/" + b.id + "/file";
    check(bTask.status === "done" && bTask.merged.status === "done" && bTask.merged.file === bEndpoint && bTask.merged.bytes === env.oldBytes.length, "B 应合法继承同覆盖旧完整合集（公开端点+字节数）：" + JSON.stringify(bTask.merged));
    check((bTask.merged.error || "") === "", "合法继承的合集不得带假错误文案：" + bTask.merged.error);
    check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "B 的整理结果应指向继承的规范合集：" + JSON.stringify(bTask.library));
    assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort());
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "B 继承的 file 端点可取旧合集");
    // 在合法继承后的状态上追加：丙(e2) 已下载为真实 raw（未覆盖），丁(e3) 失败；旧合集保留真实覆盖 [0,1]。
    const stateFile = path.join(dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
      j.tasks.some((t) => t.id === b.id && t.merged && t.merged.status === "done" && Array.isArray(t.merged.coveredIndexes)) &&
      !j.tasks.some((t) => t.id === a.id));
    await sleep(120);
    const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const bRec = onDisk.tasks.find((t) => t.id === b.id);
    check(!!bRec, "种子状态应含 B 记录");
    check(JSON.stringify(bRec.merged.coveredIndexes) === JSON.stringify([0, 1]), "继承的旧合集应保留真实覆盖 [0,1]：" + JSON.stringify(bRec.merged));
    check(bRec.episodes.length === 2 && bRec.episodes.every((ep) => ep.status === "done" && ep.purged === true), "种子前 B 的 [0,1] 应全 done 且已折叠");
    const rawFile = "003-丙.mp4";
    const rawBytes = Buffer.concat([mp4Data("RAW2"), Buffer.alloc(24, 0x33)]);
    fs.writeFileSync(path.join(bRec.dir, rawFile), rawBytes);
    bRec.episodes.push(
      { index: 2, name: "丙", epId: "e2", status: "done", file: rawFile, bytes: rawBytes.length, total: rawBytes.length, purged: false, error: "" },
      { index: 3, name: "丁", epId: "e3", status: "failed", file: "004-丁.mp4", bytes: 0, total: 0, purged: false, error: "ep-retry-fail" }
    );
    bRec.merge = true;
    bRec.status = "done";
    bRec.error = "1 集下载失败（可重试）";
    bRec.library = { status: "done", mode: "episodes", dir: bRec.dir, file: "", episodes: 1, error: "", at: Date.now() };
    bRec.updatedAt = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify(onDisk, null, 2));
    await sleep(40);
    manager = env.restart();
    await manager.ready;
    env.manager = manager;
    bTask = manager.get(b.id);
    check(bTask.status === "done" && bTask.retryable === true, "混合状态 B 应 done 且 retryable：" + JSON.stringify({ status: bTask.status, retryable: bTask.retryable }));
    check(bTask.episodes.length === 4 && bTask.episodes[2].status === "done" && bTask.episodes[2].purged === false && bTask.episodes[3].status === "failed", "重载后应保留丙 raw 与丁 failed：" + JSON.stringify(bTask.episodes.map((ep) => ({ i: ep.index, s: ep.status, p: ep.purged }))));
    // 手动生成 NFO 触发 reconcile：旧合集 coverage [0,1] 不覆盖全部 done {0,1,2} => episodes/done，仅 raw 丙存活。
    await manager.generateNfo(b.id);
    bTask = await waitLibrary(manager, b.id);
    const mixedVisible = [oldFile, "movie.nfo", rawFile, "003-丙.nfo", "tvshow.nfo"].sort();
    assert.deepEqual(visible(bTask.dir), mixedVisible, "混合布局应有旧合集+movie.nfo+raw 丙/逐集 nfo+tvshow.nfo：" + JSON.stringify(visible(bTask.dir)));
    // 任务自身持有规范合集（ownCandidate=canonical）：library 为 movie 但 episodes 必须是合集真实覆盖 2，而非全部 done 数 3。
    check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile && bTask.library.episodes === 2, "library 应指向规范合集且 episodes=真实覆盖 2（不是 done 数 3）：" + JSON.stringify(bTask.library));
    check(bTask.merged.status === "done" && bTask.merged.file === bEndpoint && bTask.merged.bytes === env.oldBytes.length && (bTask.merged.error || "") === "", "生成 NFO 不应打坏旧合集：" + JSON.stringify(bTask.merged));
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, oldFile)), env.oldBytes, "旧合集字节不变");
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, rawFile)), rawBytes, "已重下的 raw 丙字节不变");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "旧合集 file 端点仍可播");
    // 第一次重试：丁(e3) 仍失败，甲/乙因旧合集已折叠会重下补全，丙 raw 已 done 不重下；不调用合并。
    env.failEpIds.add("e3");
    const ffmpegBefore = env.kit.ffmpegCalls.length;
    await manager.retry(b.id);
    bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(bTask.status === "done" && /1 集下载失败（可重试）/.test(bTask.error || ""), "部分重试应部分成功（1 集失败提示）：" + bTask.status + " / " + bTask.error);
    check(bTask.retryable === true, "部分分集失败后任务应 retryable=true：" + JSON.stringify({ status: bTask.status, retryable: bTask.retryable, error: bTask.error }));
    check(!/合并失败|已保留原合集/.test(bTask.error || ""), "任务错误不得出现合并失败假文案：" + bTask.error);
    check(bTask.merged.status === "done" && bTask.merged.file === bEndpoint && bTask.merged.bytes === env.oldBytes.length && (bTask.merged.error || "") === "", "部分失败不得更换/打坏旧合集且无假错误：" + JSON.stringify(bTask.merged));
    check(bTask.episodes[2].status === "done" && bTask.episodes[2].purged === false && bTask.episodes[2].bytes === rawBytes.length, "未覆盖的丙 raw 不应被重下或误删：" + JSON.stringify(bTask.episodes[2]));
    check(bTask.episodes[0].status === "done" && bTask.episodes[0].purged === true && bTask.episodes[1].status === "done" && bTask.episodes[1].purged === true, "旧 coverage [0,1] 重下的分集应再次折叠：" + JSON.stringify(bTask.episodes.slice(0, 2)));
    check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile && bTask.library.episodes === 2, "部分失败后 library 仍指向规范合集且 episodes=真实覆盖 2：" + JSON.stringify(bTask.library));
    assert.equal(env.kit.ffmpegCalls.length, ffmpegBefore, "部分失败不得启动合并（existingMergedMeta 保护）");
    assert.deepEqual(visible(bTask.dir), mixedVisible, "部分失败后目录仍保留旧合集+movie.nfo+丙 raw/nfo+tvshow.nfo：" + JSON.stringify(visible(bTask.dir)));
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, oldFile)), env.oldBytes, "旧合集字节不变");
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, rawFile)), rawBytes, "丙 raw 字节不变且未被误删");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "旧合集 file 端点仍可取");
    assert.deepEqual(tempLeftovers(bTask.dir), [], "不得残留临时/分片文件");
    // 再重试：清失败标记，补下丁；全部 4 集成片后合并替换旧合集并清理 raw。
    env.failEpIds.delete("e3");
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    await manager.retry(b.id);
    bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(bTask.status === "done" && (bTask.error || "") === "", "再次重试全部成功后应 done 且无错误：" + bTask.status + " / " + bTask.error);
    check(bTask.retryable === false, "全部成功后不应再 retryable：" + bTask.retryable);
    const newFile = bTask.library.file;
    check(!!newFile && newFile !== oldFile, "再次重试成功后应换用新合集文件：" + JSON.stringify({ oldFile, newFile }));
    check(bTask.merged.status === "done" && bTask.merged.file === bEndpoint && bTask.merged.bytes === env.newBytes.length, "再次重试成功后公开合集应指向新文件：" + JSON.stringify(bTask.merged));
    check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === newFile && bTask.library.episodes === 4, "整理结果应指向新合集且 episodes=4 全量覆盖：" + JSON.stringify(bTask.library));
    assert.equal(env.kit.ffmpegCalls.length, ffmpegBefore + 1, "全部成功后应调用一次合并");
    assert.deepEqual(visible(bTask.dir), [newFile, "movie.nfo"].sort(), "只应留下新合集+movie.nfo：" + JSON.stringify(visible(bTask.dir)));
    check(!fs.existsSync(path.join(bTask.dir, oldFile)), "新合集成功后旧合集文件必须清理");
    check(!fs.existsSync(path.join(bTask.dir, rawFile)), "合并覆盖全部 4 集后丙 raw 必须清理");
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, newFile)), env.newBytes, "新合集字节应来自新一次 ffmpeg 输出");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.newBytes, "file 播放入口应返回新合集");
    check(bTask.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "成功后分集仍应清除");
    const finalState = await waitState(stateFile, (j) => {
      const t = (j.tasks || []).find((item) => item.id === b.id);
      return t && t.merged && t.merged.status === "done" && Array.isArray(t.merged.coveredIndexes) && t.merged.coveredIndexes.length === 4 && t.library && t.library.status === "done" && t.library.file === newFile;
    });
    const finalRec = finalState.tasks.find((item) => item.id === b.id);
    assert.deepEqual([...finalRec.merged.coveredIndexes].sort((x, y) => x - y), [0, 1, 2, 3], "合并成功后 coveredIndexes 应为四集真实覆盖");
    assert.deepEqual(tempLeftovers(bTask.dir), [], "成功路径不能残留临时文件");
  } finally { await cleanup(dir, env.manager); }
});

// ---------------------------------------------------------------------------
await scenario("P19-3 d3：设置线程保存/重开/非法拒绝；新任务使用已保存默认线程；JS 源始终 1 线程", async () => {
  const defs = Object.fromEntries(["Alpha", "Beta", "Gamma"].map((name) => [name, { desc: name + " 剧", episodes: [{ id: name + "-e1", name: "唯一" }] }]));
  const catalog = catalogOf(defs);
  const provider = successProvider();
  const m1 = makeManager({ catalog, provider, kit: makeSpawnKit() });
  const dir = m1.dir;
  let m2 = null;
  try {
    await m1.manager.ready;
    const initial = m1.manager.getSettings();
    check(initial.threads === 4 && initial.subdir === "downloads", "初始设置应为默认 4 线程/downloads：" + JSON.stringify(initial));
    const saved = await m1.manager.setSettings({ threads: 8 });
    check(saved.threads === 8 && saved.subdir === "downloads", "保存应是部分更新（仅线程）：" + JSON.stringify(saved));
    const settingsFile = path.join(dir, "downloads", "settings.json");
    const onDisk = await waitState(settingsFile, (j) => j && j.threads === 8);
    assert.deepEqual(onDisk, { subdir: "downloads", nfo: true, threads: 8 }, "settings.json 应落盘 {subdir,nfo,threads}");
    // 重开同一数据目录：默认线程持久化生效。
    m2 = makeManager({ catalog, provider, dataDir: dir, kit: makeSpawnKit() });
    await m2.manager.ready;
    const reopened = m2.manager.getSettings();
    check(reopened.threads === 8, "重开后默认线程应保持 8：" + JSON.stringify(reopened));
    check(path.resolve(reopened.dir) === path.resolve(path.join(dir, "downloads")), "重开后目录应为 DATA_DIR/downloads：" + reopened.dir);
    // 内置任务不传 threads → 使用已保存默认 8；显式 2 覆盖为 2。
    const a = await m2.manager.create({ source: "builtin", id: "Alpha", mode: "all", merge: false });
    check(a.threads === 8, "未传 threads 的内置任务应使用已保存默认 8：" + a.threads);
    await waitTask(m2.manager, a.id);
    await waitLibrary(m2.manager, a.id);
    const b = await m2.manager.create({ source: "builtin", id: "Beta", mode: "all", merge: false, threads: 2 });
    check(b.threads === 2, "显式 threads=2 应覆盖默认：" + b.threads);
    await waitTask(m2.manager, b.id);
    await waitLibrary(m2.manager, b.id);
    // 非法设置线程：全部 BAD_INPUT，且不改变已保存的 8。
    for (const bad of [0, 9, "abc", 1.5, -1, null, true, "", "0x10", {}]) {
      await expectReject(m2.manager.setSettings({ threads: bad }), "BAD_INPUT", /下载线程数必须是 1–8 的整数/);
      check(m2.manager.getSettings().threads === 8, "非法值 " + JSON.stringify(bad) + " 不能改变已保存线程");
    }
    const diskAfterBad = await readJson(settingsFile);
    check(diskAfterBad && diskAfterBad.threads === 8, "非法设置不能改写 settings.json：" + JSON.stringify(diskAfterBad));
    // 数字字符串 '2' 与数字 2 等价；再恢复 8。
    check((await m2.manager.setSettings({ threads: "2" })).threads === 2, "数字字符串 '2' 应可保存为 2");
    check((await m2.manager.setSettings({ threads: 8 })).threads === 8, "恢复 8 应成功");
    // 创建任务时线程非法：拒绝且不产生任务。
    await expectReject(m2.manager.create({ source: "builtin", id: "Gamma", mode: "all", merge: false, threads: 9 }), "BAD_INPUT", /线程数/);
    await expectReject(m2.manager.create({ source: "builtin", id: "Gamma", mode: "all", merge: false, threads: 0 }), "BAD_INPUT", /线程数/);
    check(!m2.manager.list().tasks.some((t) => t.seriesId === "Gamma"), "非法线程不得创建任务");
    // JS 第三方源：即使传 threads=8 也强制 1，且不改变默认设置。
    const jsKit = makeSpawnKit();
    const m3 = makeManager({ catalog: thirdPartyCatalog({ js: { title: "JS 剧", play: { type: "mp4", url: "/api/media?u=x" } } }), provider, dataDir: dir, kit: jsKit });
    try {
      await m3.manager.ready;
      const js = await m3.manager.create({ source: "third", id: "js", mode: "all", merge: false, threads: 8 });
      check(js.threads === 1, "JS 源任务线程必须强制为 1：" + js.threads);
      await waitTask(m3.manager, js.id);
      await waitLibrary(m3.manager, js.id);
      check(jsKit.ffmpegCalls.length === 1, "JS 源应走 ffmpeg 下载一次");
      check(m3.manager.getSettings().threads === 8, "JS 源下载不能改变已保存的默认线程");
    } finally { await cleanup(dir, m3.manager); }
  } finally {
    if (m2) await cleanup(dir, m2.manager);
    else if (fs.existsSync(dir)) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
await scenario("P19-4 d4：任一 Range 分块失败立即通过 AbortSignal 中止其它在途分块，不等待慢连接，不残留 .part/最终文件", async () => {
  const TOTAL = 4 * CHUNK + 37;
  const parts = Math.ceil(TOTAL / CHUNK);
  const record = [];
  const flags = { aborted: 0 };
  const provider = {
    async stream() {
      return {
        codec: "h264", channel: "test", total: TOTAL,
        async chunk(offset, end, opts) {
          const want = end - offset + 1;
          const part = Math.floor(offset / CHUNK);
          const signal = opts && opts.signal;
          const entry = { part, offset, end, want, signal, aborted: false, abortLatency: null };
          record.push(entry);
          check(!!signal && typeof signal.addEventListener === "function", "下载分块必须收到 AbortSignal 参数");
          const onAbort = () => { entry.aborted = true; flags.aborted += 1; };
          signal.addEventListener("abort", onAbort, { once: true });
          if (part === 0) {
            const data = Buffer.alloc(want, 0x5a);
            mp4Data("ABRT").copy(data, 0);
            return data;
          }
          if (part === 1) {
            await sleep(Math.min(30, entry.want % 40 + 10));
            throw new Error("range-fail-test");
          }
          // 其余分块故意挂起 5 秒；只有收到中止信号才立即结束，忽略信号将导致测试等待 5 秒以上。
          const started = Date.now();
          return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(Buffer.alloc(entry.want, 0x33)), 5000);
            const abort = () => {
              clearTimeout(timer);
              entry.abortLatency = Date.now() - started;
              reject(Object.assign(new Error("range-aborted"), { name: "AbortError" }));
            };
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
        },
      };
    },
  };
  const m = makeManager({ catalog: catalogOf({ AbortShow: { desc: "中止", episodes: [{ id: "ab1", name: "唯一" }] } }), provider, kit: makeSpawnKit() });
  try {
    await m.manager.ready;
    const created = await m.manager.create({ source: "builtin", id: "AbortShow", mode: "all", merge: false, threads: 4 });
    check(created.threads === 4, "任务应使用 4 线程");
    const started = Date.now();
    const task = await waitTask(m.manager, created.id, 8000);
    const elapsed = Date.now() - started;
    check(task.status === "failed", "Range 失败后任务应为 failed：" + task.status + " error=" + task.error);
    check(/range-fail-test/.test(task.episodes[0].error || ""), "分集错误应保留分块失败原因：" + task.episodes[0].error);
    check(elapsed < 1500, "失败应迅速结束而不是等待慢连接（实际 " + elapsed + "ms）");
    const slow = record.filter((e) => e.part >= 2);
    check(slow.length >= 2, "应至少有 2 个其它在途分块被真正发起：" + JSON.stringify(record.map((e) => e.part)));
    check(slow.every((e) => e.aborted === true), "所有其它在途分块都应收到 abort：" + JSON.stringify(slow));
    check(slow.every((e) => e.signal.aborted === true), "其它在途分块的 AbortSignal.aborted 应为 true");
    check(slow.every((e) => typeof e.abortLatency === "number" && e.abortLatency < 400), "其它在途分块应在中止后立即结束（<400ms）：" + JSON.stringify(slow.map((e) => e.abortLatency)));
    check(flags.aborted >= 2, "至少两个在途分块被中止：" + flags.aborted);
    // 分块范围本身仍应是互不重叠、4MiB 对齐的完整覆盖（4 路在途只申请各自 Range）。
    const byPart = new Map(record.map((e) => [e.part, e]));
    for (let i = 0; i < Math.min(parts, 4); i += 1) {
      const e = byPart.get(i);
      check(!!e, "应请求第 " + i + " 块");
      check(e.offset === i * CHUNK && e.end === Math.min(i * CHUNK + CHUNK - 1, TOTAL - 1), "Range 边界不符：" + JSON.stringify(e));
    }
    const ep = task.episodes[0];
    check(ep.status === "failed" && ep.bytes === 0, "分集应 failed 且未累计错误字节：" + JSON.stringify(ep));
    const names = allFiles(task.dir);
    check(!names.some((name) => /\.part|\.tmp|\.concat-/.test(name)), "失败不得残留 .part/临时文件：" + JSON.stringify(names));
    assert.deepEqual(visible(task.dir), [], "任务目录应无可见成品");
  } finally { await cleanup(m.dir, m.manager); }
});


// ---------------------------------------------------------------------------
// 前端 vm 测试：直接抽取 web/app.js 的真实下载弹窗/单集下载/设置函数执行。
const tick = () => new Promise((resolve) => setImmediate(resolve));
const plain = (x) => JSON.parse(JSON.stringify(x));
const flush = async () => { await tick(); await tick(); await tick(); await tick(); };
function slice(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a !== -1, "缺少起始锚点：" + startMarker);
  const b = src.indexOf(endMarker, a + startMarker.length);
  assert.ok(b !== -1, "缺少结束锚点：" + endMarker);
  return src.slice(a, b);
}
function makeCtx(extra) {
  const ctx = Object.assign({
    console, URLSearchParams, JSON, Math, Number, String, Object, Array, Promise, Date,
    encodeURIComponent, decodeURIComponent,
  }, extra || {});
  vm.createContext(ctx);
  return ctx;
}
function run(ctx, code, name) { vm.runInContext(code, ctx, { filename: name || "app-extract.js" }); }
function makeClassList(initial) {
  const set = new Set(String(initial || "").split(/\s+/).filter(Boolean));
  return {
    add(...c) { c.forEach((x) => set.add(x)); },
    remove(...c) { c.forEach((x) => set.delete(x)); },
    contains(c) { return set.has(c); },
    toggle(c, force) { const on = force === undefined ? !set.has(c) : !!force; if (on) set.add(c); else set.delete(c); return on; },
    toString() { return [...set].join(" "); },
  };
}
function matchesSimple(el, s) {
  s = s.trim();
  if (!s) return false;
  const re = /([a-zA-Z][a-zA-Z0-9-]*)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m; let consumed = 0;
  while ((m = re.exec(s))) {
    consumed += m[0].length;
    if (m[1]) { if (el.tagName !== m[1].toUpperCase()) return false; }
    else if (m[2]) { if (!el.classList.contains(m[2])) return false; }
    else if (m[3]) {
      const v = el.getAttribute(m[3]);
      if (m[4] !== undefined) { if (v !== m[4]) return false; }
      else if (v === null) return false;
    }
  }
  return consumed === s.length;
}
function matchesSel(el, sel) { return String(sel).split(",").some((s) => matchesSimple(el, s)); }
function makeNode(tag, doc) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tag).toUpperCase(), nodeType: 1, ownerDocument: doc, parentNode: null, children: [],
    classList: makeClassList(""), style: {}, dataset: {}, _text: "",
    get textContent() { return el._text; },
    set textContent(v) { el._text = String(v); for (const c of el.children.slice()) el.removeChild(c); },
    get className() { return el.classList.toString(); },
    set className(v) { el.classList = makeClassList(String(v)); },
    setAttribute(k, v) { attrs.set(k, String(v)); if (k === "class") el.className = v; },
    getAttribute(k) { if (attrs.has(k)) return attrs.get(k); return k === "class" ? el.className : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const a = listeners.get(type) || []; const i = a.indexOf(fn); if (i !== -1) a.splice(i, 1); },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i !== -1) { el.children.splice(i, 1); c.parentNode = null; } return c; },
    contains(n) { let p = n; while (p) { if (p === el) return true; p = p.parentNode; } return false; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    focus() { if (doc) doc.activeElement = el; },
  };
  return el;
}
function makeDoc() {
  const doc = { activeElement: null, createElement(tag) { return makeNode(tag, doc); } };
  doc.body = makeNode("body", doc);
  doc.activeElement = doc.body;
  return doc;
}
const DL_DETAIL_19 = {
  source: "src", id: "d1", title: "剧A", builtin: true, finished: true,
  lines: [{ episodes: [{ name: "A1" }, { name: "A2" }] }],
};
function dlRuntime19(opts = {}) {
  const doc = makeDoc();
  const ids = ["dDownload", "dlTitle", "dlHint", "dlQualityWrap", "dlQuality", "dlMerge", "dlScopeAll", "dlScopeOne", "dlMsg", "btnDlOk", "downloadModal", "dlSaveWrap", "dlSaveSubdir", "dlThreadsWrap", "dlThreads", "dlDefaultThreads", "dlSubdir", "dlNfo", "dlNfoDir", "dlDirResolved", "dlDirHint", "dlNfoDirWrap"];
  const els = {};
  for (const id of ids) {
    const e = doc.createElement("div"); e.id = id;
    if (id === "downloadModal") e.className = "modal hidden";
    if (id === "dlMerge") { e.checked = false; e.disabled = false; }
    if (id === "dlQuality") e.value = "auto";
    if (id === "dlThreads") e.value = "4";
    if (id === "dlDefaultThreads") e.value = "4";
    if (id === "dlSaveSubdir") { e.value = ""; e.dataset = {}; }
    if (id === "dlNfo") e.checked = true;
    if (id === "dlSubdir") e.value = "downloads";
    els[id] = e;
  }
  const calls = { toast: [], post: [], gets: 0, refresh: 0, closeMenus: 0, closeMobile: 0, openDownloads: 0 };
  const store = new Map(Object.entries(opts.store || {}));
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => store.delete(k) };
  const state = { line: 0, detail: null, viewSource: "src", source: "src" };
  const server = { settings: plain(opts.serverSettings || { dir: "/data", subdir: "downloads", nfo: true, threads: 4 }) };
  const ctx = makeCtx({
    document: doc, localStorage, $: (id) => els[id] || null,
    state, dlScope: "all", dlSettings: null,
    toast: (m) => calls.toast.push(m),
    closeMenus: () => { calls.closeMenus += 1; }, closeMobileMenu: () => { calls.closeMobile += 1; },
    api: () => { calls.gets += 1; return Promise.resolve(plain(server.settings)); },
    currentEpIndex: (total) => (total ? 0 : 0),
    postJson: (p, b) => {
      const sent = plain(b);
      calls.post.push([p, sent]);
      if (p === "/api/downloads/settings") {
        server.settings = Object.assign({}, server.settings, sent, { dir: "/data" });
        return Promise.resolve(plain(server.settings));
      }
      return Promise.resolve({ ok: true });
    },
    openDownloads: () => { calls.openDownloads += 1; },
    refreshDownloads: () => { calls.refresh += 1; },
  });
  run(ctx, slice(APP, "  // 当前线路：下载按钮/下载弹窗/提交/单集下载必须看同一条线路（state.line），", "  function loadDlSettings() {"), "downloads-modal");
  run(ctx, slice(APP, "  function loadDlSettings() {", "  // 选集角标直接下这一集"), "dlSettings-load-save");
  run(ctx, slice(APP, "  function quickDownloadEp(epIdx, node) {", "  function openDownloads() {"), "quickDownloadEp");
  const openModal = () => { ctx.state.detail = plain(DL_DETAIL_19); ctx.openDownloadModal(); return flush(); };
  const quick = async (idx = 0) => {
    const node = { classList: makeClassList("") };
    ctx.state.detail = plain(DL_DETAIL_19);
    ctx.quickDownloadEp(idx, node);
    await flush();
    const last = calls.post[calls.post.length - 1];
    check(last && last[0] === "/api/downloads", "quickDownloadEp 应提交 /api/downloads");
    return last[1];
  };
  return { ctx, els, calls, store, server, state, openModal, quick };
}

await scenario("P19-5 d5：前端线程偏好与默认设置——刷新后本地=8 的单集下载仍发 8；无本地时服务端 default=8 生效；两者都无则不带 threads；保存默认后无需打开弹窗立即生效", async () => {
  // (i) 本地单次覆盖 hg_dl_threads=8，刷新拉回服务端默认 4（迟到/新 GET）后：弹窗回显 8、不打开弹窗的 quickDownloadEp 也发 8。
  {
    const rt = dlRuntime19({ store: { hg_dl_threads: "8" }, serverSettings: { dir: "/data", subdir: "downloads", nfo: true, threads: 4 } });
    await rt.ctx.loadDlSettings();
    await flush();
    check(rt.ctx.dlSettings && rt.ctx.dlSettings.threads === 4, "设置刷新应拿到服务端默认 4");
    const q1 = await rt.quick(0);
    check(q1.threads === 8, "刷新后 quickDownloadEp 应发送本地 8：" + JSON.stringify(q1));
    check(q1.quality === "auto" && q1.mode === "episodes" && q1.episodes[0] === 0 && q1.merge === false, "单集下载其余字段保持：" + JSON.stringify(q1));
    await rt.openModal();
    check(rt.els.dlThreads.value === "8", "打开弹窗应回显本地 8：" + rt.els.dlThreads.value);
  }
  // (ii) 无本地覆盖、服务端 default=8：刷新后 quickDownloadEp（不打开弹窗）发 8，弹窗也回显 8。
  {
    const rt = dlRuntime19({ serverSettings: { dir: "/data", subdir: "downloads", nfo: true, threads: 8 } });
    await rt.ctx.loadDlSettings();
    await flush();
    check(rt.ctx.dlSettings && rt.ctx.dlSettings.threads === 8, "应记录服务端默认 8");
    const q2 = await rt.quick(0);
    check(q2.threads === 8, "无本地覆盖时 quickDownloadEp 应使用服务端默认 8：" + JSON.stringify(q2));
    await rt.openModal();
    check(rt.els.dlThreads.value === "8", "无本地覆盖时弹窗应回显服务端默认 8：" + rt.els.dlThreads.value);
  }
  // (iii) 两者都不知道：不发送 threads 属性（让后端按持久化默认决定），弹窗回退静态 4。
  {
    const rt = dlRuntime19({ serverSettings: { dir: "/data", subdir: "downloads", nfo: true } });
    await rt.ctx.loadDlSettings();
    await flush();
    const q3 = await rt.quick(0);
    check(!Object.prototype.hasOwnProperty.call(q3, "threads"), "两者都无值时请求体不应带 threads：" + JSON.stringify(q3));
    await rt.openModal();
    check(rt.els.dlThreads.value === "4", "两者都无值时弹窗回退静态 4");
    check(rt.els.dlDefaultThreads.value === "4", "服务端未给线程时默认选择回退 4");
  }
  // 保存默认线程后立即清除浏览器单次覆盖，新默认无需打开弹窗即用于单集下载。
  {
    const rt = dlRuntime19({ store: { hg_dl_threads: "8" }, serverSettings: { dir: "/data", subdir: "downloads", nfo: true, threads: 4 } });
    await rt.ctx.loadDlSettings();
    await flush();
    rt.els.dlSubdir.value = "saving"; rt.els.dlNfo.checked = true; rt.els.dlDefaultThreads.value = "4";
    rt.ctx.saveDlSettings();
    await flush();
    const save1 = rt.calls.post.find(([p]) => p === "/api/downloads/settings");
    check(!!save1 && save1[1].threads === 4 && save1[1].subdir === "saving" && save1[1].nfo === true, "保存设置应带当前默认线程 4：" + JSON.stringify(save1 && save1[1]));
    check(!rt.store.has("hg_dl_threads"), "保存默认线程后应清除浏览器单次覆盖");
    check(rt.els.dlDefaultThreads.value === "4" && rt.els.dlThreads.value === "4", "保存响应后默认与弹窗线程应回显 4");
    const q4 = await rt.quick(0);
    check(q4.threads === 4, "保存默认 4 后 quickDownloadEp 应发 4：" + JSON.stringify(q4));
    // 再次把默认保存为 8：不打开弹窗，quickDownloadEp 立刻发 8。
    rt.els.dlDefaultThreads.value = "8";
    rt.ctx.saveDlSettings();
    await flush();
    const saves = rt.calls.post.filter(([p]) => p === "/api/downloads/settings");
    check(saves.length === 2 && saves[1][1].threads === 8, "第二次保存应提交新默认线程 8：" + JSON.stringify(saves.map((x) => x[1])));
    check(!rt.store.has("hg_dl_threads"), "保存新默认后本地覆盖仍不存在");
    check(rt.els.dlDefaultThreads.value === "8", "响应后默认线程选择应为 8");
    check(rt.els.dlThreads.value === "8", "未打开弹窗时弹窗选择值也应跟随服务端默认 8");
    const q5 = await rt.quick(0);
    check(q5.threads === 8, "保存默认 8 后无需打开弹窗，quickDownloadEp 应立即发 8：" + JSON.stringify(q5));
  }
  // (iv) 第三方源（builtin:false）：即使本地 8，quickDownloadEp 也不带 threads；弹窗隐藏线程选择。
  {
    const rt = dlRuntime19({ store: { hg_dl_threads: "8" } });
    const node = { classList: makeClassList("") };
    rt.ctx.state.detail = Object.assign(plain(DL_DETAIL_19), { builtin: false });
    rt.ctx.quickDownloadEp(0, node);
    await flush();
    const last = rt.calls.post[rt.calls.post.length - 1][1];
    check(!Object.prototype.hasOwnProperty.call(last, "threads"), "第三方源单集下载不应带 threads：" + JSON.stringify(last));
    check(!Object.prototype.hasOwnProperty.call(last, "quality"), "第三方源单集下载不应带 quality");
    rt.ctx.state.detail = Object.assign(plain(DL_DETAIL_19), { builtin: false });
    rt.ctx.openDownloadModal();
    await flush();
    check(rt.els.dlThreadsWrap.style.display === "none", "第三方源弹窗应隐藏线程选择");
  }
});

console.log("SUMMARY total=" + results.length + " pass=" + results.filter((r) => r.ok).length + " fail=" + results.filter((r) => !r.ok).length);
for (const key of ENV_KEYS) {
  if (ENV_BACKUP[key] === undefined) delete process.env[key];
  else process.env[key] = ENV_BACKUP[key];
}
process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
