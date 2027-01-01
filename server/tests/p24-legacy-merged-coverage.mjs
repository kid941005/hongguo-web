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
  if (!dir) dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p24-"));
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
// F6：模拟旧版本数据——合集 merged 已 done 且落盘，但没有 coveredIndexes 字段；旧合集真实覆盖为 [0,1]，
// 第 3 集已是未折叠、未覆盖的 live raw，第 4 集失败；library 里 episodes 故意陈旧为 3，随后由 reconcile 纠正。
async function seedLegacyMixed(env, manager) {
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
  // 删除新版本才有的 coveredIndexes 字段，回到旧版状态；真实合集仍是 [0,1]。
  delete rec.merged.coveredIndexes;
  rec.merged.error = "";
  const raw2 = "003-丙.mp4";
  const raw3 = "004-丁.mp4";
  const raw2Data = Buffer.concat([mp4Data("RAWLEG2"), Buffer.alloc(24, 0x37)]);
  fs.writeFileSync(path.join(rec.dir, raw2), raw2Data);
  rec.episodes.push({ index: 2, name: "丙", epId: "e2", status: "done", file: raw2, bytes: raw2Data.length, total: raw2Data.length, purged: false, error: "" });
  rec.episodes.push({ index: 3, name: "丁", epId: "e3", status: "failed", file: raw3, bytes: 0, total: 0, purged: false, error: "ep-legacy-seed" });
  rec.merge = true;
  rec.status = "done";
  rec.error = "1 集下载失败（可重试）";
  rec.library = { status: "done", mode: "movie", dir: rec.dir, file: oldFile, episodes: 3, error: "", at: Date.now() };
  rec.updatedAt = Date.now();
  fs.writeFileSync(stateFile, JSON.stringify(onDisk, null, 2));
  await sleep(40);
  const m2 = env.restart();
  await m2.ready;
  env.manager = m2;
  env.m = { manager: m2, dir: env.dir, logs: [] };
  return { aId: a.id, oldFile, raw2, raw3, raw2Data, stateFile, manager: m2 };
}

// P24-1（F6）：旧数据无 coveredIndexes，重试前先 reconcile 验证 legacy 推断 (purged 集合) 仍只覆盖 [0,1]；
// 重试时 e0/e1 需重下、e3 仍失败，e2 的 live raw 必须保留且可播；冻结的 coveredIndexes=[0,1] 落盘并在重启后继续生效；
// 最终全部成功后重新合并 4 集，替换旧合集并清理所有 raw。
await scenario("P24-1 F6 旧合集无 coveredIndexes：重试冻结覆盖 [0,1] 并落盘；e2 的 live raw 保留可播、library.episodes=2；重启后仍有效；最终合并 4 集替换旧合集", async () => {
  const env = makeReviewEnv("LegacyCoverage", ["甲", "乙", "丙", "丁"]);
  const dir = env.dir;
  try {
    const setup = await seedLegacyMixed(env, env.manager);
    let manager = setup.manager;
    const { aId, oldFile, raw2, raw3, raw2Data, stateFile } = setup;
    const endpoint = "/api/downloads/" + aId + "/file";
    const mixedVisible = [oldFile, "movie.nfo", raw2, "003-丙.nfo", "tvshow.nfo"].sort();
    let task = manager.get(aId);
    check(task.status === "done" && task.retryable === true, "旧数据 done 部分失败应 retryable：" + JSON.stringify({ status: task.status, retryable: task.retryable, error: task.error }));
    check(task.merged.status === "done" && task.merged.coveredIndexes === undefined, "种入的旧版 merged 不应含 coveredIndexes：" + JSON.stringify(task.merged));
    check(task.episodes[2].status === "done" && task.episodes[2].purged === false && task.episodes[3].status === "failed", "种子状态应为 e2 done 未折叠 / e3 failed");
    // 重试前触发 reconcile：旧版推断只看已归档(purged)的 0/1，不能把 live raw 的 e2 误算进覆盖。
    await manager.generateNfo(aId);
    task = await waitLibrary(manager, aId);
    assert.deepEqual(visible(task.dir), mixedVisible, "旧版推断 reconcile 应保留 e2 raw/逐集 nfo/tvshow + 旧合集+movie.nfo：" + JSON.stringify(visible(task.dir)));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "旧数据 library.episodes 应纠正为真实覆盖 2：" + JSON.stringify(task.library));
    check(task.episodes[0].purged === true && task.episodes[1].purged === true && task.episodes[2].status === "done" && task.episodes[2].purged === false && task.episodes[2].bytes === raw2Data.length, "reconcile 后 e0/e1 折叠、e2 未折叠且字节真实：" + JSON.stringify(task.episodes));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "reconcile 不得改写 e2 raw");
    assert.deepEqual((await captureServe(manager, aId, 2)).body, raw2Data, "e2 live raw 可经单集 file 入口播放真实字节");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.oldBytes, "旧合集可播");
    const beforeRetry = await waitState(stateFile, (j) => { const t = (j.tasks || []).find((x) => x.id === aId); return t && t.merged && t.merged.status === "done" && t.library && t.library.episodes === 2 && !Array.isArray(t.merged.coveredIndexes); });
    check(!Array.isArray(beforeRetry.tasks.find((x) => x.id === aId).merged.coveredIndexes), "重试前磁盘状态仍应是旧版无 coveredIndexes（由 retry 冻结）");
    // 第一次重试：e0/e1 重下成功，e3 仍失败；旧合集与新 raw e2 都必须保留。
    env.failEpIds.add("e3");
    await manager.retry(aId);
    task = await waitTask(manager, aId);
    task = await waitLibrary(manager, aId);
    check(task.status === "done" && /1 集下载失败（可重试）/.test(task.error || ""), "重试后仍 1 集失败应 done 且带可重试提示：" + task.status + " / " + task.error);
    check(task.retryable === true, "部分失败后应 retryable=true：" + JSON.stringify({ status: task.status, retryable: task.retryable }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length && (task.merged.error || "") === "", "部分失败应保留旧合集 done/端点/字节且无假错误：" + JSON.stringify(task.merged));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "重试后 library 必须是旧合集且 episodes=2（不得因 e0/e1 重新 done 而误算为 3）：" + JSON.stringify(task.library));
    assert.deepEqual(visible(task.dir), mixedVisible, "重试后旧合集+movie.nfo+e2 raw/逐集 nfo+tvshow.nfo 必须完整保留：" + JSON.stringify(visible(task.dir)));
    check(task.episodes[0].purged === true && task.episodes[1].purged === true, "旧覆盖内重下的 e0/e1 应重新折叠清理");
    check(task.episodes[2].status === "done" && task.episodes[2].purged === false && task.episodes[2].bytes === raw2Data.length, "e2 live raw 不得被旧合集清理逻辑误删：" + JSON.stringify(task.episodes[2]));
    check(!fs.existsSync(path.join(task.dir, raw3)), "失败 e3 不应留下 raw 文件");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, oldFile)), env.oldBytes, "旧合集字节不变");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "e2 raw 字节不变");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.oldBytes, "重试部分失败后旧合集仍可播");
    assert.deepEqual((await captureServe(manager, aId, 2)).body, raw2Data, "重试部分失败后 e2 live raw 仍可播真实字节");
    assert.equal(env.epCounts.e0, 2, "e0 首次+重试=2"); assert.equal(env.epCounts.e1, 2, "e1 首次+重试=2");
    assert.equal(env.epCounts.e2 || 0, 0, "已存在且未覆盖的 e2 raw 不得重下（种子 raw 未经过 provider）");
    assert.equal(env.epCounts.e3, 1, "e3 第一次重试失败计数 1");
    assert.equal(env.kit.ffmpegCalls.length, 1, "部分失败不得启动新合并（旧合集与 raw 保护）");
    assert.deepEqual(tempLeftovers(task.dir), [], "重试部分失败不得残留临时文件");
    // 冻结后的 coveredIndexes 必须已落盘，且等于旧合集真实覆盖 [0,1]。
    const saved = await waitState(stateFile, (j) => { const t = (j.tasks || []).find((x) => x.id === aId); return t && t.merged && t.merged.status === "done" && Array.isArray(t.merged.coveredIndexes) && JSON.stringify(t.merged.coveredIndexes) === "[0,1]" && t.episodes && t.episodes.some((ep) => ep.index === 2 && ep.status === "done" && ep.purged === false && ep.bytes === raw2Data.length) && t.library && t.library.episodes === 2; });
    const rec = saved.tasks.find((x) => x.id === aId);
    assert.deepEqual(rec.merged.coveredIndexes, [0, 1], "retry 必须先冻结并持久化 coveredIndexes=[0,1]（按 sort 升序）");
    assert.equal(rec.merged.file, oldFile, "持久化的合集文件仍为旧合集");
    assert.equal(rec.library.mode, "movie"); assert.equal(rec.library.episodes, 2);
    assert.equal(rec.episodes.find((ep) => ep.index === 2).purged, false, "磁盘状态 e2 仍未折叠");
    // 重启：冻结的覆盖与 e2 raw 必须从磁盘恢复并继续有效。
    const m3 = env.restart();
    await m3.ready;
    env.manager = m3; env.m = { manager: m3, dir: env.dir, logs: [] };
    manager = m3;
    task = manager.get(aId);
    check(task.status === "done" && task.retryable === true && task.merged.status === "done", "重启后任务仍应为 done/retryable/旧合集 done：" + JSON.stringify({ status: task.status, retryable: task.retryable, merged: task.merged }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length && (task.merged.error || "") === "", "重启后公开 merged 应仍指向旧合集端点/真实字节且无错误：" + JSON.stringify(task.merged));
    const onDiskAfterRestart = await readJson(stateFile);
    assert.deepEqual(onDiskAfterRestart.tasks.find((x) => x.id === aId).merged.coveredIndexes, [0, 1], "重启后磁盘 merged.coveredIndexes 应保持冻结的 [0,1]");
    assert.deepEqual(visible(task.dir), mixedVisible, "重启后目录仍应保留 e2 raw/逐集 nfo/tvshow");
    await manager.generateNfo(aId);
    task = await waitLibrary(manager, aId);
    assert.deepEqual(visible(task.dir), mixedVisible, "重启后 reconcile 仍不得误删 e2 raw/nfo：" + JSON.stringify(visible(task.dir)));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "重启 reconcile 后 library.episodes 仍为 2：" + JSON.stringify(task.library));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "重启 reconcile 后 e2 raw 字节不变");
    // 最终重试全部成功：合并 4 集替换旧合集，e2 raw 与旧合集一起清理。
    env.failEpIds.delete("e3");
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    await manager.retry(aId);
    task = await waitTask(manager, aId);
    task = await waitLibrary(manager, aId);
    check(task.status === "done" && (task.error || "") === "", "最终重试全部成功应 done 且无错误：" + task.status + " / " + task.error);
    check(task.retryable === false, "最终全部成功后不应再 retryable");
    const newFile = task.library.file;
    check(!!newFile && newFile !== oldFile, "最终成功应换用新合集文件：" + JSON.stringify({ oldFile, newFile }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.newBytes.length, "最终公开合集应指向新字节：" + JSON.stringify(task.merged));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === newFile && task.library.episodes === 4, "最终 library 应指向新合集且 episodes=4 真实覆盖：" + JSON.stringify(task.library));
    assert.deepEqual(visible(task.dir), [newFile, "movie.nfo"].sort(), "最终只应留下新合集+movie.nfo（旧合集与 e2 raw 全清）：" + JSON.stringify(visible(task.dir)));
    check(!fs.existsSync(path.join(task.dir, oldFile)) && !fs.existsSync(path.join(task.dir, raw2)), "旧合集与 e2 raw 都必须被清理");
    assert.deepEqual(fs.readFileSync(path.join(task.dir, newFile)), env.newBytes, "新合集字节应来自新一次 ffmpeg 输出");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.newBytes, "最终 file 入口返回新合集字节");
    check(task.episodes.every((ep) => ep.status === "done" && ep.purged === true && ep.bytes === 0), "最终 4 集应全部折叠清除");
    const finalState = await waitState(stateFile, (j) => { const t = (j.tasks || []).find((x) => x.id === aId); return t && t.merged && t.merged.status === "done" && Array.isArray(t.merged.coveredIndexes) && t.merged.coveredIndexes.length === 4 && t.library && t.library.file === newFile; });
    const finalRec = finalState.tasks.find((x) => x.id === aId);
    assert.deepEqual([...finalRec.merged.coveredIndexes].sort((x, y) => x - y), [0, 1, 2, 3], "最终 coveredIndexes 应为四集真实覆盖");
    assert.equal(env.epCounts.e0, 3, "e0 首次+部分重试+最终重试=3"); assert.equal(env.epCounts.e1, 3, "e1 同 e0=3");
    assert.equal(env.epCounts.e2 || 0, 0, "e2 raw 始终未重下（计数保持 0）");
    assert.equal(env.epCounts.e3, 2, "e3 失败一次+最终成功一次=2");
    assert.equal(env.kit.ffmpegCalls.length, 2, "首次合并+最终合并=2");
    assert.deepEqual(tempLeftovers(task.dir), [], "最终不得残留临时文件");
  } finally { await cleanup(dir, env.manager); }
});

// P24-2（F6 写盘失败回滚）：同样旧版数据无 coveredIndexes；在 retry 持久化时把 tasks.json 临时做成目录让 rename 失败。
// retry 必须拒绝并完整回滚内存状态（分集状态/coveredIndexes/library/merged 不被半途改写）、不启动下载/合并、不改目录文件、清理写盘临时文件；
// 恢复旧状态文件后仍可重试，第一次部分重试会正确冻结 [0,1] 并保留 e2 raw。
await scenario("P24-2 F6 retry 写盘失败回滚：冻结/分集状态不半提交、不启动下载或合并、不残留 .tmp；恢复后仍保留旧合集与 e2 raw 并可重试冻结 coverage", async () => {
  const env = makeReviewEnv("LegacyPersist", ["甲", "乙", "丙", "丁"]);
  const dir = env.dir;
  try {
    const setup = await seedLegacyMixed(env, env.manager);
    let manager = setup.manager;
    const { aId, oldFile, raw2, raw2Data, stateFile } = setup;
    const endpoint = "/api/downloads/" + aId + "/file";
    const mixedVisible = [oldFile, "movie.nfo", raw2, "003-丙.nfo", "tvshow.nfo"].sort();
    await manager.generateNfo(aId);
    let task = await waitLibrary(manager, aId);
    assert.deepEqual(visible(task.dir), mixedVisible, "初始 reconcile 后目录应为旧合集+movie.nfo+e2 raw/nfo+tvshow");
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "初始 library 应为旧合集 episodes=2：" + JSON.stringify(task.library));
    await waitState(stateFile, (j) => { const t = (j.tasks || []).find((x) => x.id === aId); return t && t.merged && t.merged.status === "done" && t.library && t.library.episodes === 2 && !Array.isArray(t.merged.coveredIndexes); });
    await sleep(150);
    const dirPath = task.dir;
    const snapshotPublic = JSON.stringify(manager.get(aId));
    const snapshotFiles = visible(dirPath);
    const snapshotCounts = Object.assign({}, env.epCounts);
    const snapshotFfmpeg = env.kit.ffmpegCalls.length;
    const snapshotDisk = fs.readFileSync(stateFile);
    const backup = stateFile + ".p24-backup";
    let injected = false;
    let caught = null;
    try {
      fs.renameSync(stateFile, backup);
      fs.mkdirSync(stateFile);
      injected = true;
      try { await manager.retry(aId); } catch (error) { caught = error; }
      check(!!caught, "retry 写盘失败必须拒绝，不能假装成功入队：" + String(caught));
      // 此时 tasks.json 仍是目录，ensure 失败期间没有把快照临时文件留在状态目录。
      check(fs.statSync(stateFile).isDirectory(), "故障注入期间 tasks.json 应保持为目录（rename 确实失败）");
      assert.deepEqual(fs.readdirSync(path.dirname(stateFile)).filter((name) => name.endsWith(".tmp")), [], "写盘失败必须清理自己的临时快照文件");
      // 内存状态必须完整回滚到 retry 前：不得提前写入 coveredIndexes，不得把 e0/e1 改回 pending，不得清空/改动 library/merged。
      assert.equal(JSON.stringify(manager.get(aId)), snapshotPublic, "写盘失败回滚后公开状态必须与 retry 前完全一致");
      const after = manager.get(aId);
      check(after.merged.status === "done" && after.merged.coveredIndexes === undefined && after.merged.file === endpoint && after.merged.bytes === env.oldBytes.length, "回滚后 merged 必须恢复原快照（无 coveredIndexes、旧合集端点/字节）：" + JSON.stringify(after.merged));
      check(after.status === "done" && after.retryable === true && /1 集下载失败（可重试）/.test(after.error || ""), "回滚后任务仍为 done/retryable/原部分失败提示：" + JSON.stringify({ status: after.status, retryable: after.retryable, error: after.error }));
      check(after.library.status === "done" && after.library.mode === "movie" && after.library.file === oldFile && after.library.episodes === 2, "回滚后 library 必须恢复旧合集 episodes=2：" + JSON.stringify(after.library));
      check(after.episodes[0].purged === true && after.episodes[0].status === "done" && after.episodes[0].bytes === 0, "回滚后 e0 应恢复 done/purged/bytes0（不得半提交为 pending）");
      check(after.episodes[1].purged === true && after.episodes[1].status === "done" && after.episodes[1].bytes === 0, "回滚后 e1 应恢复 done/purged/bytes0");
      check(after.episodes[2].status === "done" && after.episodes[2].purged === false && after.episodes[2].bytes === raw2Data.length, "回滚后 e2 应恢复 done/未折叠/真实字节");
      check(after.episodes[3].status === "failed" && after.episodes[3].error === "ep-legacy-seed", "回滚后 e3 应恢复 failed 与原错误");
      assert.deepEqual(env.epCounts, snapshotCounts, "写盘失败不得启动任何分集下载（provider 计数不变）");
      assert.equal(env.kit.ffmpegCalls.length, snapshotFfmpeg, "写盘失败不得触发合并（ffmpeg 调用数不变）");
      assert.deepEqual(visible(dirPath), snapshotFiles, "写盘失败不得改动目录文件");
      assert.deepEqual(fs.readFileSync(path.join(dirPath, oldFile)), env.oldBytes, "写盘失败后旧合集字节不变");
      assert.deepEqual(fs.readFileSync(path.join(dirPath, raw2)), raw2Data, "写盘失败后 e2 raw 字节不变");
      assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.oldBytes, "写盘失败后旧合集仍可播");
      assert.deepEqual((await captureServe(manager, aId, 2)).body, raw2Data, "写盘失败后 e2 live raw 仍可播");
      assert.deepEqual(tempLeftovers(dirPath), [], "写盘失败不得留下分片/临时文件");
    } finally {
      if (injected) {
        try { if (fs.existsSync(stateFile) && fs.statSync(stateFile).isDirectory()) fs.rmdirSync(stateFile); } catch {}
        if (fs.existsSync(backup)) {
          try { if (fs.existsSync(stateFile)) fs.rmSync(stateFile, { recursive: true, force: true }); } catch {}
          fs.renameSync(backup, stateFile);
        }
      }
    }
    await sleep(120);
    // 恢复的是 retry 前原状态文件：不得包含回滚不提交的 coveredIndexes。
    assert.deepEqual(fs.readFileSync(stateFile), snapshotDisk, "故障恢复后磁盘状态文件应与 retry 前逐字节一致");
    const restored = await readJson(stateFile);
    const restoredRec = restored.tasks.find((x) => x.id === aId);
    check(!Array.isArray(restoredRec.merged.coveredIndexes), "恢复后旧状态不应凭空带 coveredIndexes");
    check(restoredRec.merged.status === "done" && restoredRec.library && restoredRec.library.episodes === 2 && restoredRec.library.file === oldFile, "恢复后旧合集/库状态应完好");
    check(manager.get(aId).retryable === true, "恢复后任务仍应 retryable=true");
    // 恢复后正常重试（e3 仍失败）：这一次应成功冻结 [0,1] 并保留 e2 raw。
    env.failEpIds.add("e3");
    await manager.retry(aId);
    task = await waitTask(manager, aId);
    task = await waitLibrary(manager, aId);
    check(task.status === "done" && /1 集下载失败（可重试）/.test(task.error || "") && task.retryable === true, "恢复后重试部分失败应为 done/retryable/部分失败提示：" + JSON.stringify({ status: task.status, retryable: task.retryable, error: task.error }));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.oldBytes.length && (task.merged.error || "") === "", "恢复后部分重试应保留旧合集且无假错误：" + JSON.stringify(task.merged));
    check(task.library.status === "done" && task.library.mode === "movie" && task.library.file === oldFile && task.library.episodes === 2, "恢复后重试 library 应为旧合集 episodes=2：" + JSON.stringify(task.library));
    assert.deepEqual(visible(task.dir), mixedVisible, "恢复后重试不得误删 e2 raw/nfo 或旧合集：" + JSON.stringify(visible(task.dir)));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, raw2)), raw2Data, "恢复后重试 e2 raw 字节不变");
    assert.deepEqual((await captureServe(manager, aId, "merged")).body, env.oldBytes, "恢复后重试旧合集仍可播");
    assert.deepEqual((await captureServe(manager, aId, 2)).body, raw2Data, "恢复后重试 e2 raw 仍可播");
    const saved = await waitState(stateFile, (j) => { const t = (j.tasks || []).find((x) => x.id === aId); return t && t.merged && t.merged.status === "done" && Array.isArray(t.merged.coveredIndexes) && JSON.stringify(t.merged.coveredIndexes) === "[0,1]" && t.library && t.library.episodes === 2 && t.episodes && t.episodes.some((ep) => ep.index === 2 && ep.status === "done" && ep.purged === false && ep.bytes === raw2Data.length); });
    assert.deepEqual(saved.tasks.find((x) => x.id === aId).merged.coveredIndexes, [0, 1], "恢复后成功重试应冻结并持久化 [0,1]");
    assert.equal(env.epCounts.e0, 2, "e0 首次+恢复后重试=2（故障注入那次不得下载）"); assert.equal(env.epCounts.e1, 2, "e1 同 e0=2");
    assert.equal(env.epCounts.e2 || 0, 0, "e2 raw 始终未重下");
    assert.equal(env.epCounts.e3, 1, "e3 仅恢复后重试失败一次=1（故障注入那次的 e3 不应被尝试）");
    assert.equal(env.kit.ffmpegCalls.length, 1, "只有首次合集合并，重试部分失败不合并");
    assert.deepEqual(tempLeftovers(task.dir), [], "恢复后重试不得残留临时文件");
  } finally { await cleanup(dir, env.manager); }
});

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
console.log("SUMMARY total=" + results.length + " pass=" + (results.length - failed.length) + " fail=" + failed.length);
for (const f of failed) console.log("FAILED: " + f.name);
process.exitCode = failed.length ? 1 : 0;
