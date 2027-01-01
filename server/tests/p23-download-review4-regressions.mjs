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
  if (!dir) dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p23-"));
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

// R2 第二轮 review 回归环境：真实 createDownloads + 假 catalog/provider/ffmpeg。
function makeReviewEnv(id, names, moreIds = []) {
  const defs = {
    [id]: { desc: "review2剧", tags: ["测试"], year: "2024", episodes: names.map((name, i) => ({ id: "e" + i, name })) },
  };
  for (const extra of moreIds) defs[extra] = { desc: extra, tags: ["测试"], year: "2024", episodes: [{ id: extra + "-e0", name: "一" }] };
  let ffmpegPlan = [];
  let hung = null;
  const kit = makeSpawnKit({
    probeFor: ({ base }) => ({ codec: "h264", width: 640, height: 360, duration: /^\d{3}-/.test(String(base)) ? 2 : 60 }),
    ffmpegFor: ({ outPath }) => {
      const plan = ffmpegPlan.shift() || { mode: "success", write: Buffer.alloc(24, 0x41), delayMs: 1 };
      if (plan.mode === "hang") plan.onSpawn = (child) => { hung = { child, outPath }; };
      return plan;
    },
  });
  const failEpIds = new Set();
  const gates = new Map();
  const epCounts = {};
  const provider = {
    async stream(epId) {
      epCounts[epId] = (epCounts[epId] || 0) + 1;
      const data = mp4Data("EP" + epId);
      return {
        codec: "h264", channel: "test", total: data.length,
        async chunk(offset, end) {
          const gate = gates.get(epId);
          if (gate) { gate.signalStart(); await gate.released; }
          if (failEpIds.has(epId)) throw new Error("ep-review2-fail");
          return data.subarray(offset, Math.min(data.length, end + 1));
        },
      };
    },
  };
  const catalog = catalogOf(defs);
  const m = makeManager({ catalog, provider, kit });
  return {
    m, manager: m.manager, dir: m.dir, kit, counts: epCounts, epCounts, failEpIds, id, catalog, provider,
    oldBytes: Buffer.alloc(24, 0x41), newBytes: Buffer.alloc(24, 0x42),
    setPlan(plan) { ffmpegPlan = plan.slice(); },
    peekHung() { return hung; }, resetHung() { hung = null; },
    hold(epId) {
      let signalStart; let release;
      const started = new Promise((resolve) => { signalStart = resolve; });
      const released = new Promise((resolve) => { release = resolve; });
      gates.set(epId, { signalStart, released });
      return { started, release() { release(); gates.delete(epId); } };
    },
    restart() { return makeManager({ catalog, provider, dataDir: m.dir, kit }).manager; },
  };
}
async function seedInherited(env, aId, bId, oldFile) {
  const stateFile = path.join(env.dir, "downloads", "tasks.json");
  await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
    j.tasks.some((t) => t.id === aId && t.merged && t.merged.status === "done") &&
    j.tasks.some((t) => t.id === bId));
  await sleep(150);
  const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const aRec = onDisk.tasks.find((t) => t.id === aId);
  const bRec = onDisk.tasks.find((t) => t.id === bId);
  check(!!aRec && !!bRec, "种子状态应含 A/B 任务记录");
  const merged = Object.assign({}, aRec.merged);
  delete merged.previous;
  bRec.merged = merged;
  bRec.library = Object.assign({}, aRec.library, { status: "done", mode: "movie", dir: bRec.dir, file: oldFile });
  bRec.updatedAt = Date.now();
  onDisk.tasks = onDisk.tasks.filter((t) => t.id !== aId);
  fs.writeFileSync(stateFile, JSON.stringify(onDisk, null, 2));
  await sleep(40);
  const m2 = env.restart();
  await m2.ready;
  env.manager = m2;
  env.m = { manager: m2, dir: env.dir, logs: [] };
  return m2;
}
function tempLeftovers(dirPath) { return fs.readdirSync(dirPath).filter((name) => /\.part|\.concat-|\.tmp$/.test(name)); }
async function makeMergedA(env, manager, indices = [0, 1]) {
  env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
  const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: indices, merge: true, threads: 1 });
  await waitTask(manager, a.id);
  const aTask = await waitLibrary(manager, a.id);
  const oldFile = aTask.library.file;
  check(aTask.status === "done" && aTask.library.mode === "movie" && !!oldFile, "A 应合并出规范长视频：" + JSON.stringify(aTask.library));
  assert.deepEqual(visible(aTask.dir), [oldFile, "movie.nfo"].sort());
  assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
  return { a, aTask, oldFile };
}


// ---------------------------------------------------------------------------
// 第四轮 F4/F5 回归环境：在真实 [0,1] 合集完成后，把持久化状态扩展为“旧合集保留真实覆盖 [0,1] + 追加 raw/失败分集”的现实状态。
// mode=partial：e2 已下完且未覆盖（raw），e3 失败，library 里旧 episodes 数被故意写成陈旧的 3，待 reconcile 纠正为真实覆盖 2。
// mode=merge-fail：e2/e3 都已下完为未覆盖 raw，merged.error 记录上一次重新合并失败，供重试触发合并失败路径。
async function seedMixedState(env, manager, mode) {
  await manager.ready;
  env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
  const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
  await waitTask(manager, a.id);
  let aTask = await waitLibrary(manager, a.id);
  const oldFile = aTask.library.file;
  check(aTask.status === "done" && aTask.library.mode === "movie" && !!oldFile, "A 应合并出规范长视频：" + JSON.stringify(aTask.library));
  assert.deepEqual(visible(aTask.dir), [oldFile, "movie.nfo"].sort());
  assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
  const stateFile = path.join(env.dir, "downloads", "tasks.json");
  await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "done" && t.library && t.library.status === "done"));
  await sleep(150);
  const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const rec = onDisk.tasks.find((t) => t.id === a.id);
  check(!!rec && JSON.stringify(rec.merged.coveredIndexes) === JSON.stringify([0, 1]), "新版本 merge 成功应持久化 coveredIndexes=[0,1]：" + JSON.stringify(rec && rec.merged));
  check(rec.episodes.length === 2 && rec.episodes.every((ep) => ep.status === "done" && ep.purged === true), "初始合集后 [0,1] 应 done 且已折叠");
  const rawFiles = {};
  const rawData = {};
  const extras = mode === "partial"
    ? [{ index: 2, name: "丙", status: "done" }, { index: 3, name: "丁", status: "failed" }]
    : [{ index: 2, name: "丙", status: "done" }, { index: 3, name: "丁", status: "done" }];
  for (const extra of extras) {
    const file = String(extra.index + 1).padStart(3, "0") + "-" + extra.name + ".mp4";
    if (extra.status === "done") {
      const data = Buffer.concat([mp4Data("RAW" + extra.index), Buffer.alloc(24, 0x30 + extra.index)]);
      rawFiles[extra.index] = file;
      rawData[extra.index] = data;
      fs.writeFileSync(path.join(rec.dir, file), data);
      rec.episodes.push({ index: extra.index, name: extra.name, epId: "e" + extra.index, status: "done", file, bytes: data.length, total: data.length, purged: false, error: "" });
    } else {
      rec.episodes.push({ index: extra.index, name: extra.name, epId: "e" + extra.index, status: "failed", file, bytes: 0, total: 0, purged: false, error: "ep-review4-seed" });
    }
  }
  rec.merge = true;
  rec.status = "done";
  if (mode === "partial") {
    rec.error = "1 集下载失败（可重试）";
    rec.merged.error = "";
    rec.library = { status: "done", mode: "movie", dir: rec.dir, file: oldFile, episodes: 3, error: "", at: Date.now() };
  } else {
    rec.error = "";
    rec.merged.error = "本次重新合并失败，已保留原合集：旧合集种子";
    rec.library = { status: "done", mode: "movie", dir: rec.dir, file: oldFile, episodes: 4, error: "", at: Date.now() };
  }
  rec.updatedAt = Date.now();
  fs.writeFileSync(stateFile, JSON.stringify(onDisk, null, 2));
  await sleep(40);
  const m2 = env.restart();
  await m2.ready;
  env.manager = m2;
  env.m = { manager: m2, dir: env.dir, logs: [] };
  return { aId: a.id, oldFile, rawFiles, rawData, stateFile, manager: m2 };
}

// P23-1（F5）：A 是规范合集归属者，同目录 B 失败且未被合集覆盖；删 A 必须 BUSY，A/B 状态文件与文件保持不变，旧合集仍可播。
await scenario("P23-1 F5 非法继承被拒：删合集归属者 A 时同目录 B 未完成且未覆盖 → BUSY；A/B 状态与文件不变、旧合集仍可播；删 B 后删 A 清目录", async () => {
  const env = makeReviewEnv("BusyLegacy", ["甲", "乙", "丙"]);
  const { manager, dir } = env;
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
    await waitTask(manager, a.id);
    const aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    check(aTask.status === "done" && aTask.library.mode === "movie" && aTask.library.file === oldFile, "A 应合并出规范长视频");
    assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
    env.failEpIds.add("e2");
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2], merge: false, threads: 1 });
    check(b.dir === a.dir, "同剧同目录任务应复用同一目录");
    let bTask = await waitTask(manager, b.id);
    check(bTask.status === "failed" && bTask.merged.status !== "done", "B 单集失败应为 failed 且无合集：" + JSON.stringify({ status: bTask.status, merged: bTask.merged }));
    const stateFile = path.join(aTask.dir, "..", "..", "downloads", "tasks.json");
    const stateBefore = await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.length === 2);
    const filesBefore = visible(aTask.dir);
    const aBefore = JSON.stringify(manager.get(a.id));
    const bBefore = JSON.stringify(manager.get(b.id));
    const exc = await expectReject(manager.remove(a.id), "BUSY", /未完成的任务依赖当前合集|等待它完成|先删除/);
    check(/先删除那些任务|等待它完成|未完成的任务依赖当前合集/.test(String(exc.message || "")), "BUSY 提示应说明同目录有依赖旧合集的未完成任务：" + exc.message);
    check(manager.list().tasks.some((t) => t.id === a.id), "被拒后 A 记录必须仍存在");
    assert.equal(JSON.stringify(manager.get(a.id)), aBefore, "被拒后 A 公开状态必须完全不变");
    assert.equal(JSON.stringify(manager.get(b.id)), bBefore, "被拒后 B 公开状态必须完全不变");
    assert.deepEqual(visible(aTask.dir), filesBefore, "被拒后目录文件（旧合集/movie.nfo）必须不变");
    assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes, "被拒后旧合集字节不变");
    const stateAfter = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(stateAfter.tasks.map((t) => ({ id: t.id, status: t.status, merged: t.merged, library: t.library })), stateBefore.tasks.map((t) => ({ id: t.id, status: t.status, merged: t.merged, library: t.library })), "被拒后 tasks.json 中 A/B 状态不得被改写");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "被拒后旧合集仍可经 A 的 file 入口播放");
    // 删掉未完成的 B 后，A 才是唯一任务，可正常删除并清空自有目录。
    await manager.remove(b.id);
    check((() => { try { manager.get(b.id); return false; } catch { return true; } })(), "B 应被删除");
    check((() => { try { manager.get(a.id); return true; } catch { return false; } })(), "A 应仍在");
    await manager.remove(a.id);
    check(!fs.existsSync(aTask.dir), "删最后一个任务应清空目录");
  } finally { await cleanup(dir, env.manager); }
});

// P23-2（F5 合法继承）：B 全 done、无 live raw、已下载索引全被 A 的旧合集 [0,1] 覆盖 → 删 A 可转移合集；B 播旧合集字节不变，删 B 清目录。
await scenario("P23-2 F5 合法继承：B 全 done 且覆盖 {0,1}⊆旧合集 coverage → 删 A 成功转移合集；B 播放旧字节、状态/文件一致；删 B 清目录", async () => {
  const env = makeReviewEnv("LegalHeir", ["甲", "乙"]);
  const { manager, dir } = env;
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
    await waitTask(manager, a.id);
    const aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: false, threads: 1 });
    check(b.dir === a.dir, "同目录复用");
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(bTask.status === "done" && bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "B 下载同覆盖分集后应被 A 的规范合集覆盖：" + JSON.stringify(bTask.library));
    check(bTask.episodes.every((ep) => ep.status === "done" && ep.purged === true && ep.bytes === 0), "B 全 done 且 raw 已被折叠（无 live raw）");
    assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort());
    await manager.remove(a.id);
    check((() => { try { manager.get(a.id); return false; } catch { return true; } })(), "A 记录应被删除");
    bTask = manager.get(b.id);
    const bEndpoint = "/api/downloads/" + b.id + "/file";
    check(bTask.status === "done" && bTask.merged.status === "done" && bTask.merged.file === bEndpoint && bTask.merged.bytes === env.oldBytes.length, "B 应继承旧完整合集（公开端点+真实字节数）：" + JSON.stringify(bTask.merged));
    check((bTask.merged.error || "") === "", "合法继承的合集不得带错误文案：" + bTask.merged.error);
    check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile && bTask.library.episodes === 2, "B 的 library 应指向旧合集且 episodes=2 真实覆盖：" + JSON.stringify(bTask.library));
    assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort(), "合法继承后目录只保留旧合集+movie.nfo");
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, oldFile)), env.oldBytes, "旧合集字节不变");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "B 继承的 file 端点可取旧合集");
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    const saved = await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.length === 1 && j.tasks[0].id === b.id && j.tasks[0].merged && j.tasks[0].merged.file === oldFile);
    const rec = saved.tasks[0];
    assert.deepEqual(rec.merged.coveredIndexes, [0, 1], "转移时旧合集真实覆盖 [0,1] 必须原样保留");
    await manager.remove(b.id);
    check(!fs.existsSync(bTask.dir), "删最后一个任务应清空目录");
  } finally { await cleanup(dir, env.manager); }
});

// P23-3（F4 显式 coveredIndexes 优先）：旧合集显式覆盖 [0,1]，但盘上有 0/1/2 三个未折叠 raw；若按 legacy purged/done 推断会误判覆盖 3 集并删掉第 3 集。
await scenario("P23-3 F4 显式 coveredIndexes 优先：merged.coveredIndexes=[0,1] 胜过 legacy 推断，reconcile 只折叠 0/1、保留未覆盖 raw 第3集，library.episodes=2 真实覆盖", async () => {
  const env = makeReviewEnv("ExplicitCoverage", ["甲", "乙", "丙"]);
  const { manager, dir } = env;
  try {
    await manager.ready;
    const made = await makeMergedA(env, manager, [0, 1]);
    const { a, oldFile } = made;
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "done"));
    await sleep(150);
    const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const rec = onDisk.tasks.find((t) => t.id === a.id);
    check(!!rec && JSON.stringify(rec.merged.coveredIndexes) === JSON.stringify([0, 1]), "初始 merged.coveredIndexes 应为 [0,1]");
    // 构造“合集已落成但清理尚未完成/旧数据 raw 仍在”的状态：0/1/2 三个 raw 均 done 未折叠，显式 coverage 只含 0/1。
    const rawData = {};
    const rawFiles = {};
    for (const index of [0, 1, 2]) {
      const name = ["甲", "乙", "丙"][index];
      const file = String(index + 1).padStart(3, "0") + "-" + name + ".mp4";
      const data = Buffer.concat([mp4Data("RAWX" + index), Buffer.alloc(24, 0x40 + index)]);
      rawData[index] = data; rawFiles[index] = file;
      fs.writeFileSync(path.join(rec.dir, file), data);
      if (index < 2) {
        const ep = rec.episodes.find((item) => item.index === index);
        check(!!ep && ep.status === "done", "初始任务应有 done 分集 " + index);
        ep.file = file; ep.purged = false; ep.bytes = data.length; ep.total = data.length;
      } else {
        rec.episodes.push({ index, name, epId: "e" + index, status: "done", file, bytes: data.length, total: data.length, purged: false, error: "" });
      }
    }
    rec.merged.coveredIndexes = [0, 1];
    rec.status = "done"; rec.error = ""; rec.merge = true;
    rec.library = { status: "done", mode: "movie", dir: rec.dir, file: oldFile, episodes: 3, error: "", at: Date.now() };
    rec.updatedAt = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify(onDisk, null, 2));
    await sleep(40);
    const m2 = env.restart();
    await m2.ready;
    env.manager = m2; env.m = { manager: m2, dir: env.dir, logs: [] };
    const t = m2.get(a.id);
    check(t.episodes.length === 3 && t.episodes.every((ep) => ep.status === "done" && ep.purged === false), "种子后 3 集 raw 均应 done 未折叠");
    await m2.generateNfo(a.id);
    let task = await waitLibrary(m2, a.id);
    const mixed = [oldFile, "movie.nfo", rawFiles[2], "003-丙.nfo", "tvshow.nfo"].sort();
    assert.deepEqual(visible(task.dir), mixed, "只折叠显式覆盖的 0/1；未覆盖的第3集 raw/逐集 nfo 与 tvshow 保留：" + JSON.stringify(visible(task.dir)));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "library.episodes 必须是显式 coverage 的真实大小 2，而非 legacy 推断/全部 done 的 3：" + JSON.stringify(task.library));
    check(task.episodes[0].purged === true && task.episodes[0].bytes === 0 && task.episodes[1].purged === true && task.episodes[1].bytes === 0, "显式覆盖的 0/1 raw 应折叠清理");
    check(task.episodes[2].status === "done" && task.episodes[2].purged === false && task.episodes[2].bytes === rawData[2].length, "未覆盖的第3集 raw 不得被误折叠/误删：" + JSON.stringify(task.episodes[2]));
    check(!fs.existsSync(path.join(task.dir, rawFiles[0])) && !fs.existsSync(path.join(task.dir, rawFiles[1])), "0/1 raw 文件应删除");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, rawFiles[2])), rawData[2], "第3集 raw 文件内容不变");
    assert.deepEqual((await captureServe(m2, a.id, "merged")).body, env.oldBytes, "规范合集仍可播旧字节");
    const saved1 = await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.some((x) => x.id === a.id && x.library && x.library.episodes === 2));
    assert.deepEqual(saved1.tasks.find((x) => x.id === a.id).merged.coveredIndexes, [0, 1], "reconcile 后显式 coveredIndexes 仍为 [0,1]");
    // 幂等：再次 reconcile 仍不得折叠未覆盖的第3集。
    await m2.generateNfo(a.id);
    task = await waitLibrary(m2, a.id);
    assert.deepEqual(visible(task.dir), mixed, "重复 reconcile 不得误删第3集 raw/nfo");
    check(task.library.episodes === 2 && task.episodes[2].purged === false, "重复 reconcile 后 library.episodes 仍为 2 且第3集未折叠");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, rawFiles[2])), rawData[2], "第3集 raw 字节仍不变");
  } finally { await cleanup(dir, env.manager); }
});

// P23-4（F4 部分重试 + 取消）：旧合集 [0,1] + 追加 raw 丙 + 失败 丁。部分重试失败、以及重新合并中取消时，旧合集与未覆盖 raw 都保留，library.episodes 为真实覆盖 2；最终全成才合并替换并清理。
await scenario("P23-4 F4 部分重试/合并取消保护旧合集+新 raw：只折叠 coverage 内分集，library.episodes=2；旧合集与新 raw 可播，最终成功合并覆盖4集后清理", async () => {
  const env = makeReviewEnv("PartialMixed", ["甲", "乙", "丙", "丁"]);
  const dir = env.dir;
  try {
    const setup = await seedMixedState(env, env.manager, "partial");
    let manager = setup.manager;
    const { aId, oldFile } = setup;
    const raw2 = setup.rawFiles[2], raw2Data = setup.rawData[2];
    const raw3 = "004-丁.mp4";
    const endpoint = "/api/downloads/" + aId + "/file";
    let task = manager.get(aId);
    check(task.status === "done" && task.retryable === true, "混合状态任务应 done 且 retryable：" + JSON.stringify({ status: task.status, retryable: task.retryable, error: task.error }));
    // 生成 NFO 触发 reconcile：旧合集 coverage [0,1] 是真实覆盖，library 从陈旧 3 纠正为 2，raw 丙保留。
    await manager.generateNfo(aId);
    task = await waitLibrary(manager, aId);
    let expectedVisible = [oldFile, "movie.nfo", raw2, "003-丙.nfo", "tvshow.nfo"].sort();
    assert.deepEqual(visible(task.dir), expectedVisible, "reconcile 后应为旧合集+movie.nfo+未覆盖丙 raw/逐集 nfo+tvshow.nfo：" + JSON.stringify(visible(task.dir)));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "library.episodes 必须由陈旧 3 纠正为旧合集真实覆盖 2：" + JSON.stringify(task.library));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "生成 NFO 后丙 raw 字节不变");
    assert.deepEqual((await captureServe(manager, aId, 2)).body, raw2Data, "丙(raw) 经单集播放端点可取真实字节");
    // 第一次重试：丁仍失败；旧合集 coverage 内的 0/1 重下后折叠，未覆盖的丙 raw 保留；不调用合并。
    env.failEpIds.add("e3");
    await manager.retry(aId);
    task = await waitTask(manager, aId);
    task = await waitLibrary(manager, aId);
    check(task.status === "done" && /1 集下载失败（可重试）/.test(task.error || ""), "部分重试应部分成功（1 集失败提示）：" + task.status + " / " + task.error);
    check(task.retryable === true, "部分分集失败后 task 应 retryable=true：" + JSON.stringify({ status: task.status, retryable: task.retryable }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length && (task.merged.error || "") === "", "部分失败不得更换/打坏旧合集且不得带假错误：" + JSON.stringify(task.merged));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "部分失败后 library 仍为 movie、episodes=2 真实覆盖：" + JSON.stringify(task.library));
    assert.deepEqual(visible(task.dir), expectedVisible, "部分失败后旧合集+movie.nfo+丙 raw/nfo+tvshow.nfo 必须完整保留：" + JSON.stringify(visible(task.dir)));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "部分重试不得误删/改写未覆盖的丙 raw");
    check(task.episodes[2].status === "done" && task.episodes[2].purged === false && task.episodes[2].bytes === raw2Data.length, "未覆盖的丙 public 状态应 done/未折叠/字节真实：" + JSON.stringify(task.episodes[2]));
    check(task.episodes[0].purged === true && task.episodes[1].purged === true && task.episodes[3].status === "failed", "旧 coverage 内 0/1 重下后应折叠，丁仍 failed");
    assert.equal(env.epCounts.e0, 2, "e0 首次+部分重试=2"); assert.equal(env.epCounts.e1, 2, "e1 首次+部分重试=2");
    assert.equal(env.epCounts.e2 || 0, 0, "已存在且未覆盖的丙 raw 不得重下（种子 raw 未经过 provider，计数保持 0）"); assert.equal(env.epCounts.e3, 1, "丁第一次重试失败计数 1");
    assert.equal(env.kit.ffmpegCalls.length, 1, "部分失败不得启动合并（旧合集保护）");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.oldBytes, "部分失败后旧合集仍可播");
    assert.deepEqual(tempLeftovers(task.dir), [], "部分失败不得残留临时文件");
    // 第二次重试：丁恢复成功，全部 4 集齐备后进入合并；合并挂起时取消，必须保留旧合集与未覆盖的新 raw（丙、丁）。
    env.failEpIds.delete("e3");
    env.resetHung();
    env.setPlan([{ mode: "hang" }]);
    await manager.retry(aId);
    await waitFor(() => { const cur = manager.get(aId); return cur.status === "merging" && cur.merged.status === "running" && env.peekHung() ? cur : null; }, "带未覆盖 raw 重新合并进入挂起");
    check(fs.existsSync(path.join(task.dir, oldFile)), "合并进行中旧合集必须仍在盘上");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, oldFile)), env.oldBytes, "合并进行中旧合集字节不变");
    await manager.cancel(aId);
    task = await waitTask(manager, aId);
    task = await waitLibrary(manager, aId);
    check(task.status === "canceled", "取消后任务状态应为 canceled：" + task.status + " / " + task.error);
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length, "取消重新合并应恢复旧合集 done/端点/字节：" + JSON.stringify(task.merged));
    check(/已取消，已保留原合集/.test(task.merged.error || ""), "应注明重新合并取消并保留旧合集：" + task.merged.error);
    check(task.retryable === true, "取消但保留旧合集的任务应 retryable=true");
    const afterCancelVisible = [oldFile, "movie.nfo", raw2, "003-丙.nfo", raw3, "004-丁.nfo", "tvshow.nfo"].sort();
    assert.deepEqual(visible(task.dir), afterCancelVisible, "取消后旧合集+两集未覆盖 raw/逐集 nfo+tvshow.mov 均应保留：" + JSON.stringify(visible(task.dir)));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "取消后 library.episodes 仍为旧合集真实覆盖 2：" + JSON.stringify(task.library));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "取消后丙 raw 字节不变");
    check(fs.existsSync(path.join(task.dir, raw3)) && task.episodes[3].status === "done" && task.episodes[3].purged === false, "取消合并后新下好的未覆盖丁 raw 必须保留（不得被旧合集误删）");
    check(task.episodes[0].purged === true && task.episodes[1].purged === true, "取消后旧 coverage 内 0/1 仍折叠");
    assert.equal(env.kit.ffmpegCalls.length, 2, "带旧合集重新合并一次（被取消）应计入 ffmpeg 调用");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.oldBytes, "取消后旧合集仍可播旧字节");
    assert.deepEqual(tempLeftovers(task.dir), [], "取消后不得残留临时/分片文件");
    // 最终重试：全部成功，合并成新合集；成功后旧合集与两集未覆盖 raw 全部清理，library 指向新合集且 episodes=4。
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    await manager.retry(aId);
    task = await waitTask(manager, aId);
    task = await waitLibrary(manager, aId);
    check(task.status === "done" && (task.error || "") === "", "最终重试全部成功应 done 且无错误：" + task.status + " / " + task.error);
    check(task.retryable === false, "全部成功后不应再 retryable");
    const newFile = task.library.file;
    check(!!newFile && newFile !== oldFile, "最终成功应换用新合集文件：" + JSON.stringify({ oldFile, newFile }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.newBytes.length, "成功后公开合集应指向新文件字节：" + JSON.stringify(task.merged));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === newFile && task.library.episodes === 4, "最终 library 应指向新合集且 episodes=4 全量覆盖：" + JSON.stringify(task.library));
    assert.deepEqual(visible(task.dir), [newFile, "movie.nfo"].sort(), "最终只应留下新合集+movie.nfo（旧合集与 raw 全清）：" + JSON.stringify(visible(task.dir)));
    check(!fs.existsSync(path.join(task.dir, oldFile)) && !fs.existsSync(path.join(task.dir, raw2)) && !fs.existsSync(path.join(task.dir, raw3)), "旧合集与丙/丁 raw 都必须被清理");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, newFile)), env.newBytes, "新合集字节应来自新一次 ffmpeg 输出");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.newBytes, "最终 file 入口返回新合集字节");
    check(task.episodes.every((ep) => ep.status === "done" && ep.purged === true && ep.bytes === 0), "最终 4 集应全部折叠清除");
    const saved = await waitState(setup.stateFile, (j) => { const t = (j.tasks || []).find((x) => x.id === aId); return t && t.merged && t.merged.status === "done" && Array.isArray(t.merged.coveredIndexes) && t.merged.coveredIndexes.length === 4 && t.library && t.library.file === newFile; });
    const rec = saved.tasks.find((x) => x.id === aId);
    assert.deepEqual([...rec.merged.coveredIndexes].sort((x, y) => x - y), [0, 1, 2, 3], "最终 coveredIndexes 应为四集真实覆盖");
    assert.equal(env.epCounts.e0, 4, "e0 首次+部分重试+取消重试+最终重试=4"); assert.equal(env.epCounts.e1, 4, "e1 同 e0=4");
    assert.equal(env.epCounts.e2 || 0, 0, "丙 raw 始终未重下（计数保持 0）"); assert.equal(env.epCounts.e3, 2, "丁失败一次+最终成功一次=2");
    assert.equal(env.kit.ffmpegCalls.length, 3, "首次合并+取消的重新合并+最终合并=3");
    assert.deepEqual(tempLeftovers(task.dir), [], "最终不得残留临时文件");
  } finally { await cleanup(dir, env.manager); }
});

// P23-5（F4/F5 混合）：A 合集 [0,1]，B 只有未覆盖的 raw [2]。B 的 raw 保留可播且 library=episodes/1；删 A 必须 BUSY（B 有 live raw 不可继承）；删 B 只清 B raw+其 nfo 并重算 tvshow，A 旧合集仍可播；删 A 清目录。
await scenario("P23-5 F4/F5 未覆盖 raw 任务：B raw 保留可播且 library episodes/1；删 A BUSY 旧合集仍可播；删 B 只清 raw/nfo 重算 tvshow；删 A 清目录", async () => {
  const env = makeReviewEnv("RawTail", ["甲", "乙", "丙"]);
  const { manager, dir } = env;
  try {
    await manager.ready;
    const made = await makeMergedA(env, manager, [0, 1]);
    const { a, oldFile } = made;
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2], merge: false, threads: 1 });
    check(b.dir === a.dir, "同剧同目录任务应复用同一目录");
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    const rawFile = "003-丙.mp4";
    check(bTask.status === "done" && bTask.library.status === "done" && bTask.library.mode === "episodes" && bTask.library.file === "" && bTask.library.episodes === 1, "B 只有未覆盖 raw 丙：library 应 episodes/done/file=''/episodes=1：" + JSON.stringify(bTask.library));
    check(bTask.merged.status !== "done" && bTask.merged.file === "", "B 不应被授予/声称拥有旧合集：" + JSON.stringify(bTask.merged));
    check(bTask.episodes[0].status === "done" && bTask.episodes[0].purged === false && bTask.episodes[0].bytes === 16, "B 的丙 raw 应保留未折叠且字节真实：" + JSON.stringify(bTask.episodes[0]));
    let expectedVisible = [oldFile, "movie.nfo", rawFile, "003-丙.nfo", "tvshow.nfo"].sort();
    const aTask = await waitLibrary(manager, a.id);
    assert.deepEqual(visible(aTask.dir), expectedVisible, "规范合集+未覆盖 raw 混合目录应保留 movie.nfo、tvshow.nfo 与逐集 nfo：" + JSON.stringify(visible(aTask.dir)));
    check(aTask.library.status === "done" && aTask.library.mode === "movie" && aTask.library.file === oldFile && aTask.library.episodes === 2, "A 的 library 仍指规范合集且 episodes=2 真实覆盖：" + JSON.stringify(aTask.library));
    const rawData = fs.readFileSync(path.join(aTask.dir, rawFile));
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "旧合集可播");
    assert.deepEqual((await captureServe(manager, b.id, 2)).body, rawData, "B 的 raw 丙 可播真实字节");
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    const beforeState = JSON.stringify(await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.length === 2));
    await expectReject(manager.remove(a.id), "BUSY", /未完成的任务依赖当前合集|等待它完成|先删除/);
    check(manager.list().tasks.some((t) => t.id === a.id), "BUSY 后 A 记录必须保留");
    assert.deepEqual(visible(aTask.dir), expectedVisible, "BUSY 后目录文件不变");
    assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes, "BUSY 后旧合集字节不变");
    assert.deepEqual(fs.readFileSync(path.join(aTask.dir, rawFile)), rawData, "BUSY 后 B 的未覆盖 raw 字节不变");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "BUSY 后旧合集仍可播");
    assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(stateFile, "utf8"))), beforeState, "被拒删除不得改写 tasks.json");
    // 删除 B（非归属者、仅有自己的 raw）：只清 B raw/其 nfo 并重算 tvshow，A 合集仍可播。
    await manager.remove(b.id);
    check((() => { try { manager.get(b.id); return false; } catch { return true; } })(), "B 应已删除");
    let after = await waitLibrary(manager, a.id);
    assert.deepEqual(visible(after.dir), [oldFile, "movie.nfo"].sort(), "删 B 后只应留下 A 的规范合集+movie.nfo（B raw/逐集 nfo/tvshow 清除）：" + JSON.stringify(visible(after.dir)));
    check(after.library.status === "done" && after.library.mode === "movie" && after.library.file === oldFile && after.library.episodes === 2, "删 B 后 A library 仍指规范合集 episodes=2：" + JSON.stringify(after.library));
    assert.deepEqual(fs.readFileSync(path.join(after.dir, oldFile)), env.oldBytes, "删 B 后旧合集字节不变");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "删 B 后 A 旧合集仍可播");
    const finalState = await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.length === 1 && j.tasks[0].id === a.id);
    assert.equal(finalState.tasks[0].library.mode, "movie"); assert.equal(finalState.tasks[0].library.episodes, 2);
    // 删最后一个任务清目录。
    await manager.remove(a.id);
    check(!fs.existsSync(after.dir), "删最后一个任务应清空目录");
  } finally { await cleanup(dir, env.manager); }
});

// P23-6（F4 重新合并失败）：旧合集 [0,1] + 两集未覆盖 raw（丙/丁）；重试合并失败时旧合集 done/端点/字节保留，未覆盖 raw 与 NFO 保留，library.episodes=2 真实覆盖。
await scenario("P23-6 F4 重新合并失败保留旧合集+新 raw：合并失败后旧合集仍可播、丙/丁 raw 及 NFO 不误删、library.episodes=2、retryable=true；无临时文件", async () => {
  const env = makeReviewEnv("MergeFailMixed", ["甲", "乙", "丙", "丁"]);
  const dir = env.dir;
  try {
    const setup = await seedMixedState(env, env.manager, "merge-fail");
    let manager = setup.manager;
    const { aId, oldFile } = setup;
    const raw2 = setup.rawFiles[2], raw2Data = setup.rawData[2];
    const raw3 = setup.rawFiles[3], raw3Data = setup.rawData[3];
    const endpoint = "/api/downloads/" + aId + "/file";
    let task = manager.get(aId);
    check(task.status === "done" && task.retryable === true, "合并失败种子任务应 done 且 retryable：" + JSON.stringify({ status: task.status, retryable: task.retryable }));
    env.setPlan([{ mode: "fail", stderr: "merge-fail-p23", delayMs: 5 }]);
    await manager.retry(aId);
    task = await waitTask(manager, aId);
    task = await waitLibrary(manager, aId);
    check(task.status === "done", "重新合并失败但旧合集仍有效，任务应为 done：" + task.status + " / " + task.error);
    check(task.retryable === true, "合并失败但保留旧合集时应 retryable=true：" + JSON.stringify({ status: task.status, retryable: task.retryable }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length, "重新合并失败后旧合集仍 done/端点/字节不变：" + JSON.stringify(task.merged));
    check(/本次重新合并失败，已保留原合集/.test(task.merged.error || ""), "merged.error 应注明重新合并失败并保留原合集：" + task.merged.error);
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "失败后 library 应指向旧合集且 episodes=2 真实覆盖（非全部 done 的 4）：" + JSON.stringify(task.library));
    const expectedVisible = [oldFile, "movie.nfo", raw2, "003-丙.nfo", raw3, "004-丁.nfo", "tvshow.nfo"].sort();
    assert.deepEqual(visible(task.dir), expectedVisible, "合并失败后旧合集+movie.nfo+两集未覆盖 raw/逐集 nfo+tvshow.nfo 都保留：" + JSON.stringify(visible(task.dir)));
    check(task.episodes[0].purged === true && task.episodes[1].purged === true, "旧 coverage 内的 0/1 重下后应折叠清理");
    check(task.episodes[2].status === "done" && task.episodes[2].purged === false && task.episodes[2].bytes === raw2Data.length, "未覆盖的丙 raw 不得误删：" + JSON.stringify(task.episodes[2]));
    check(task.episodes[3].status === "done" && task.episodes[3].purged === false && task.episodes[3].bytes === raw3Data.length, "未覆盖的丁 raw 不得误删：" + JSON.stringify(task.episodes[3]));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, oldFile)), env.oldBytes, "旧合集字节不变");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "丙 raw 字节不变");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw3)), raw3Data, "丁 raw 字节不变");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.oldBytes, "合并失败后旧合集仍可经 file 入口播");
    assert.deepEqual((await captureServe(manager, aId, 2)).body, raw2Data, "合并失败后未覆盖丙 raw 仍可播");
    assert.deepEqual((await captureServe(manager, aId, 3)).body, raw3Data, "合并失败后未覆盖丁 raw 仍可播");
    assert.equal(env.kit.ffmpegCalls.length, 2, "首次合并+失败重合并=2");
    assert.deepEqual(tempLeftovers(task.dir), [], "合并失败不得残留临时/分片文件");
    const saved = await waitState(setup.stateFile, (j) => { const t = (j.tasks || []).find((x) => x.id === aId); return t && t.merged && t.merged.status === "done" && t.library && t.library.episodes === 2; });
    const rec = saved.tasks.find((x) => x.id === aId);
    assert.deepEqual(rec.merged.coveredIndexes, [0, 1], "合并失败后旧合集真实覆盖 [0,1] 必须保留，不得被重置/扩大");
    assert.equal(rec.library.mode, "movie"); assert.equal(rec.library.episodes, 2);
  } finally { await cleanup(dir, env.manager); }
});

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
console.log("SUMMARY total=" + results.length + " pass=" + (results.length - failed.length) + " fail=" + failed.length);
for (const f of failed) console.log("FAILED: " + f.name);
process.exitCode = failed.length ? 1 : 0;
