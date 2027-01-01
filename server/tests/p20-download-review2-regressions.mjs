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
  if (!dir) dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p20-"));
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
const DL_DETAIL_20 = {
  source: "src", id: "d1", title: "剧A", builtin: true, finished: true,
  lines: [{ episodes: [{ name: "A1" }, { name: "A2" }] }],
};
function dlRuntime20(opts = {}) {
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
  const openModal = () => { ctx.state.detail = plain(DL_DETAIL_20); ctx.openDownloadModal(); return flush(); };
  const quick = async (idx = 0) => {
    const node = { classList: makeClassList("") };
    ctx.state.detail = plain(DL_DETAIL_20);
    ctx.quickDownloadEp(idx, node);
    await flush();
    const last = calls.post[calls.post.length - 1];
    check(last && last[0] === "/api/downloads", "quickDownloadEp 应提交 /api/downloads");
    return last[1];
  };
  return { ctx, els, calls, store, server, state, openModal, quick };
}


// ===========================================================================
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

// R2-1a：A 的规范合集存在时，同剧同目录 B 正在下载/合并 → 删 A 必须 BUSY，状态/文件不变；B 完成后删 A 才转移合集所有权，删最后一个任务清目录。
await scenario("P20-R2-1a 删除活动合集归属者 BUSY 且状态/文件不变；B 完成后删 A 转移规范合集所有权；删最后一个任务清目录", async () => {
  const env = makeReviewEnv("BusyOwner", ["甲", "乙", "丙"]);
  let manager = env.manager;
  try {
    await manager.ready;
    // A 必须完整覆盖三集，才能在完成后清理只下第 3 集的 B 并让 B 共享规范合集。
    const { a, oldFile } = await makeMergedA(env, manager, [0, 1, 2]);
    const gate = env.hold("e2");
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2], merge: false, threads: 1 });
    check(b.dir === a.dir, "B 应与 A 同目录");
    await gate.started;
    await waitFor(() => manager.get(b.id).status === "running", "B 进入下载中");
    const aBefore = JSON.stringify(manager.get(a.id));
    const bBefore = JSON.stringify(manager.get(b.id));
    const filesBefore = allFiles(a.dir);
    await expectReject(manager.remove(a.id), "BUSY", /同目录还有下载或合并任务|等待完成/);
    check(JSON.stringify(manager.get(a.id)) === aBefore, "BUSY 后 A 公开状态必须完全不变");
    check(JSON.stringify(manager.get(b.id)) === bBefore, "BUSY 后 B 公开状态必须完全不变");
    assert.deepEqual(allFiles(a.dir), filesBefore, "BUSY 后目录文件不得变化");
    assert.ok(manager.get(a.id) && manager.get(b.id), "拒绝删除时 A/B 都必须保留");
    assert.deepEqual(fs.readFileSync(path.join(a.dir, oldFile)), env.oldBytes, "旧合集字节不变");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "A 的合集仍可播放");
    gate.release();
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(bTask.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "B 完成后 library 指向 A 的规范合集：" + JSON.stringify(bTask.library));
    assert.deepEqual(visible(a.dir), [oldFile, "movie.nfo"].sort(), "B 的原始分集被合并布局清理，只保留规范合集 + movie.nfo");
    // B 现在 done 且全部集 done，可作为合格继承者；删除 A 才允许并转移所有权。
    await manager.remove(a.id);
    check(!manager.list().tasks.some((t) => t.id === a.id), "A 删除后应从任务列表消失");
    bTask = manager.get(b.id);
    const bEndpoint = "/api/downloads/" + b.id + "/file";
    check(bTask.merged.status === "done" && bTask.merged.file === bEndpoint && bTask.merged.bytes === env.oldBytes.length && (bTask.merged.error || "") === "", "B 应继承 A 的规范合集（端点/字节/无错误）：" + JSON.stringify(bTask.merged));
    check(bTask.library.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile, "继承后 B 的 library 指向规范合集：" + JSON.stringify(bTask.library));
    assert.deepEqual(visible(a.dir), [oldFile, "movie.nfo"].sort(), "转移后目录仍只保留同一个规范合集 + movie.nfo");
    assert.deepEqual(fs.readFileSync(path.join(a.dir, oldFile)), env.oldBytes);
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "B 继承后播放入口可播放旧合集");
    // 删除最后一个任务：清理目录。
    await manager.remove(b.id);
    check(!manager.list().tasks.some((t) => t.id === b.id), "B 删除后应无任务");
    check(!fs.existsSync(a.dir), "删除最后一个任务后应清理其自有目录");
  } finally { await cleanup(env.dir, env.manager); }
});

// R2-1b：A 的规范合集存在、无活动任务，但同目录幸存者 B 仍留有未合并的原始分集文件（旧状态/未整理完成的混合布局）。
// 删除 A 必须 BUSY：不得把旧合集塞给 B，也不得清理 B 的原始分集/用户文件；状态与字节不变。
await scenario("P20-R2-1b 仅有带未合并原始分集的非合格幸存者时删合集归属者 BUSY；不授予旧合集、不清 B 的原始/用户文件、状态与字节不变", async () => {
  const env = makeReviewEnv("NonHeir", ["甲", "乙", "丙", "丁"]);
  let manager = env.manager;
  try {
    await manager.ready;
    const { a, oldFile } = await makeMergedA(env, manager);
    env.failEpIds.add("e3");
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2, 3], merge: true, threads: 1 });
    let bTask = await waitTask(manager, b.id);
    check(bTask.status === "done" && /1 集下载失败（可重试）/.test(bTask.error || "") && bTask.retryable === true, "B 应部分失败且 retryable：" + JSON.stringify({ status: bTask.status, error: bTask.error, retryable: bTask.retryable }));
    bTask = await waitLibrary(manager, b.id);
    // 新语义：A 的合集只覆盖 [0,1]，覆盖不到 B 的 [2]；B 必须保留自己的分集 raw，收敛到 episodes/done 而不是 pending 或共享 movie。
    check(bTask.library.mode === "episodes" && bTask.library.status === "done" && bTask.library.file === "", "未覆盖的 B 应收敛为 episodes/done 且不共享旧合集：" + JSON.stringify(bTask.library));
    check(bTask.merged.status !== "done", "未覆盖的 B 不得被授予 A 的旧合集：" + JSON.stringify(bTask.merged));
    const naturalRaw = bTask.episodes.find((ep) => ep && ep.status === "done" && ep.file);
    check(!!naturalRaw, "未覆盖的 B 应保留自己的已完成分集：" + JSON.stringify(bTask.episodes));
    check(visible(bTask.dir).some((n) => /\.mp4$/i.test(n)), "B 的原始分集 mp4 应仍在盘上：" + JSON.stringify(visible(bTask.dir)));
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
      j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "done") &&
      j.tasks.some((t) => t.id === b.id && t.status === "done"));
    await sleep(150);
    // 把 B 的持久化状态还原为“仍保留自己未合并原始分集”的混合布局（真实文件 + 真实 episode 记录），重新加载。
    const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const bRec = onDisk.tasks.find((t) => t.id === b.id);
    const epRaw = bRec.episodes.find((ep) => ep && ep.status === "done" && ep.file);
    check(!!epRaw, "B 应有已完成分集记录：" + JSON.stringify(bRec.episodes));
    const rawBytes = Buffer.from("B-RAW-KEEP-EP2-" + epRaw.file, "utf8");
    fs.writeFileSync(path.join(bRec.dir, epRaw.file), rawBytes);
    epRaw.purged = false;
    epRaw.bytes = rawBytes.length;
    bRec.library = Object.assign({}, bRec.library, { status: "done", mode: "episodes", file: "", dir: bRec.dir, episodes: 1 });
    if (bRec.merged && bRec.merged.status === "done") bRec.merged = { status: "none", file: "", bytes: 0, error: "", mode: "" };
    bRec.updatedAt = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify(onDisk, null, 2));
    await sleep(60);
    const m2 = env.restart();
    await m2.ready;
    manager = m2;
    env.manager = m2;
    env.m = { manager: m2, dir: env.dir, logs: [] };
    // 用户文件 + B 的原始分集都必须保留。
    const noteBytes = Buffer.from("USER-KEEP", "utf8");
    fs.writeFileSync(path.join(bRec.dir, "b-note-keep.txt"), noteBytes);
    bTask = manager.get(b.id);
    check(bTask.merged.status !== "done" && bTask.library.mode === "episodes" && bTask.library.file === "", "B 载入后仍是无旧合集的非合格任务：" + JSON.stringify({ merged: bTask.merged, library: bTask.library }));
    const aBefore = JSON.stringify(manager.get(a.id));
    const bBefore = JSON.stringify(manager.get(b.id));
    const filesBefore = allFiles(bRec.dir);
    await expectReject(manager.remove(a.id), "BUSY", /未完成的任务依赖当前合集|等待它完成|先删除/);
    check(JSON.stringify(manager.get(a.id)) === aBefore, "BUSY 后 A 公开状态完全不变");
    check(JSON.stringify(manager.get(b.id)) === bBefore, "BUSY 后 B 公开状态完全不变（不得授予旧合集）");
    const bAfter = manager.get(b.id);
    check(bAfter.status === "done" && bAfter.library.mode === "episodes" && bAfter.library.file === "" && bAfter.merged.status !== "done", "非合格 B 不得被授予旧合集：" + JSON.stringify({ status: bAfter.status, library: bAfter.library, merged: bAfter.merged }));
    check(bAfter.merged.file !== "/api/downloads/" + b.id + "/file", "B 不得出现继承的播放端点");
    assert.deepEqual(allFiles(bRec.dir), filesBefore, "BUSY 后目录文件集合不变");
    assert.deepEqual(fs.readFileSync(path.join(bRec.dir, epRaw.file)), rawBytes, "B 的原始分集文件必须保留且字节不变");
    assert.deepEqual(fs.readFileSync(path.join(bRec.dir, "b-note-keep.txt")), noteBytes, "B 的用户文件必须保留且字节不变");
    assert.deepEqual(fs.readFileSync(path.join(bRec.dir, oldFile)), env.oldBytes, "A 的规范合集字节不变");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "A 合集仍可播放");
    const still = onDisk.tasks.find((t) => t.id === b.id);
    check(still.episodes.find((ep) => ep.index === epRaw.index).purged === false, "状态中 B 的原始分集不得被标记清除");
  } finally { await cleanup(env.dir, env.manager); }
});

// R2-2a：部分分集失败 → status=done、error 可重试、publicTask.retryable=true；retry 只重下失败分集，第二次成功 ready。
await scenario("P20-R2-2a 部分分集失败 done+可重试：只重下失败集，其余集不重复下载；重试成功后 error 清空、retryable=false、分集布局保留", async () => {
  const env = makeReviewEnv("PartialShow", ["甲", "乙", "丙"]);
  const manager = env.manager;
  try {
    await manager.ready;
    env.failEpIds.add("e1");
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const t = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1, 2], merge: false, threads: 1 });
    let task = await waitTask(manager, t.id);
    task = await waitLibrary(manager, t.id);
    check(task.status === "done" && /1 集下载失败（可重试）/.test(task.error || ""), "部分失败应为 done + 可重试提示：" + task.status + " / " + task.error);
    check(task.retryable === true, "部分失败后 publicTask.retryable 必须为 true：" + task.retryable);
    check(task.episodes[0].status === "done" && task.episodes[1].status === "failed" && task.episodes[2].status === "done", "分集状态应为 done/failed/done：" + JSON.stringify(task.episodes.map((e) => e.status)));
    check(env.epCounts.e0 === 1 && env.epCounts.e1 === 1 && env.epCounts.e2 === 1, "首次每集只下载一次：" + JSON.stringify(env.epCounts));
    assert.equal(env.kit.ffmpegCalls.length, 0, "merge:false 不应调用 ffmpeg");
    check(task.library.mode === "episodes" && task.library.status === "done", "无合集保留分集布局：" + JSON.stringify(task.library));
    env.failEpIds.delete("e1");
    await manager.retry(t.id);
    task = await waitTask(manager, t.id);
    task = await waitLibrary(manager, t.id);
    check(task.status === "done" && (task.error || "") === "", "重试全部成功后应 done 且无错误：" + task.status + " / " + task.error);
    check(task.retryable === false, "全部成功后 retryable 应为 false：" + task.retryable);
    check(task.episodes.every((ep) => ep.status === "done" && !ep.purged && ep.bytes > 0), "重试后三集都应 done 且有实际字节：" + JSON.stringify(task.episodes.map((e) => ({ status: e.status, purged: e.purged, bytes: e.bytes }))));
    check(env.epCounts.e0 === 1 && env.epCounts.e1 === 2 && env.epCounts.e2 === 1, "重试只应重下失败的 e1，e0/e2 次数不变：" + JSON.stringify(env.epCounts));
    check(task.library.mode === "episodes" && task.library.status === "done" && task.library.file === "", "成功后应保留 episodes 布局且无 movie 合集：" + JSON.stringify(task.library));
    const files = visible(task.dir);
    check(files.some((n) => n === "tvshow.nfo") && !files.some((n) => n === "movie.nfo"), "应有 tvshow.nfo 且无 movie.nfo：" + JSON.stringify(files));
    check(files.filter((n) => n.endsWith(".mp4")).length === 3 && files.filter((n) => n.endsWith(".nfo")).length === 4, "应有 3 个分集 mp4 + tvshow/3 集 nfo：" + JSON.stringify(files));
  } finally { await cleanup(env.dir, manager); }
});

// R2-2b：旧完整合集 + 部分分集失败 → 重试失败集时保留旧合集；全部补齐后成功合并才替换旧合集。
await scenario("P20-R2-2b 旧合集+部分失败重试成功：旧合集在新合集校验成功前保留，成功后替换并清理旧文件/分集/临时文件", async () => {
  const env = makeReviewEnv("OldPartial", ["甲", "乙", "丙", "丁"]);
  const manager1 = env.manager;
  let manager = manager1;
  try {
    await manager1.ready;
    // A 的旧合集必须覆盖 B 下载的 [2,3] 两集，重试成功后才允许替换旧合集。
    const { a, oldFile } = await makeMergedA(env, manager1, [0, 1, 2, 3]);
    env.failEpIds.add("e3");
    const b = await manager1.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2, 3], merge: true, threads: 1 });
    let bTask = await waitTask(manager1, b.id);
    bTask = await waitLibrary(manager1, b.id);
    check(bTask.status === "done" && /1 集下载失败（可重试）/.test(bTask.error || "") && bTask.retryable === true, "B 应部分失败并可重试：" + JSON.stringify({ status: bTask.status, error: bTask.error, retryable: bTask.retryable }));
    check(bTask.library.mode === "movie" && bTask.library.file === oldFile, "A 规范合集存在时 B 的 library 应共享 movie 布局：" + JSON.stringify(bTask.library));
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
      j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "done") &&
      j.tasks.some((t) => t.id === b.id && t.library && t.library.mode === "movie"));
    // 种子迁移：删除已不存在的 A 记录，将规范合集归属 B（保留 B 部分失败 error 与失败/已清除分集状态），重新加载。
    const m2 = await seedInherited(env, a.id, b.id, oldFile);
    manager = m2;
    bTask = manager.get(b.id);
    check(bTask.status === "done" && bTask.retryable === true, "迁移后 B 仍部分失败可重试：" + JSON.stringify({ status: bTask.status, retryable: bTask.retryable, error: bTask.error }));
    check(bTask.merged.status === "done" && bTask.merged.bytes === env.oldBytes.length && (bTask.merged.error || "") === "", "迁移后 B 拥有旧完整合集：" + JSON.stringify(bTask.merged));
    check(bTask.library.mode === "movie" && bTask.library.file === oldFile, "迁移后 B 的 library 指向旧规范合集");
    assert.deepEqual(fs.readFileSync(path.join(env.dir, "downloads", bTask.dir ? path.basename(bTask.dir) : "", oldFile)), env.oldBytes, "旧合集文件字节应保持");
    const countBefore = { e2: env.epCounts.e2, e3: env.epCounts.e3 };
    env.failEpIds.delete("e3");
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    await manager.retry(b.id);
    bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(bTask.status === "done" && (bTask.error || "") === "" && bTask.retryable === false, "补齐全部集并成功合并后应 done、无错误、retryable=false：" + JSON.stringify({ status: bTask.status, error: bTask.error, retryable: bTask.retryable }));
    const newFile = bTask.library.file;
    const endpoint = "/api/downloads/" + b.id + "/file";
    check(!!newFile && newFile !== oldFile, "成功重合并应生成并采用新合集文件：" + JSON.stringify({ oldFile, newFile }));
    check(bTask.merged.status === "done" && bTask.merged.file === endpoint && bTask.merged.bytes === env.newBytes.length && (bTask.merged.error || "") === "", "公开合集应指向新文件且字节数为新输出：" + JSON.stringify(bTask.merged));
    check(bTask.library.mode === "movie" && bTask.library.file === newFile, "library 应指向新合集：" + JSON.stringify(bTask.library));
    assert.deepEqual(visible(bTask.dir), [newFile, "movie.nfo"].sort(), "成功后只留新合集 + movie.nfo：" + JSON.stringify(visible(bTask.dir)));
    check(!fs.existsSync(path.join(bTask.dir, oldFile)), "新合集成功后旧合集文件必须清理");
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, newFile)), env.newBytes, "新合集字节应来自新 ffmpeg 输出");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.newBytes, "播放入口应返回新合集");
    check(bTask.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "成功后分集 raw 清除且 bytes=0：" + JSON.stringify(bTask.episodes.map((e) => ({ purged: e.purged, bytes: e.bytes }))));
    const e2Delta = env.epCounts.e2 - countBefore.e2;
    const e3Delta = env.epCounts.e3 - countBefore.e3;
    check(e2Delta === 1 && e3Delta === 1, "重试应重下被清除的 e2 与失败的 e3 各一次：" + JSON.stringify({ e2Delta, e3Delta, counts: env.epCounts }));
    assert.deepEqual(tempLeftovers(bTask.dir), [], "成功路径不得残留临时/分片文件");
    assert.equal(env.kit.ffmpegCalls.length, 2, "ffmpeg 应仅调用两次（A 首次 + B 重试成功）");
  } finally { await cleanup(env.dir, env.manager); }
});

// R2-3：取消任务时已完成分集文件被外部删除；reconcile 标记 purged/bytes=0；重试只重下缺失分集并成功合并。
await scenario("P20-R2-3 取消后分集文件被外部删除：reconcile 标记 purged/bytes=0；重试只重下缺失集并合出新合集，分集与旧 NFO 清理", async () => {
  const env = makeReviewEnv("CancelGap", ["甲", "乙"]);
  const manager = env.manager;
  try {
    await manager.ready;
    env.setPlan([{ mode: "hang" }]);
    env.resetHung();
    const t = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
    await waitFor(() => manager.get(t.id).status === "merging" && env.peekHung(), "进入合并中");
    await manager.cancel(t.id);
    let task = await waitTask(manager, t.id);
    task = await waitLibrary(manager, t.id);
    check(task.status === "canceled", "取消后状态应为 canceled：" + task.status);
    check(task.merged.status !== "done" && task.library.mode === "episodes" && task.library.file === "", "取消后无合集，应为分集布局：" + JSON.stringify({ merged: task.merged, library: task.library }));
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    const savedState = await waitState(stateFile, (j) => {
      const rec = j && Array.isArray(j.tasks) ? j.tasks.find((x) => x.id === t.id) : null;
      return rec && rec.status === "canceled" && rec.library && rec.library.status === "done";
    });
    const rec = savedState.tasks.find((x) => x.id === t.id);
    const rec0 = rec.episodes.find((ep) => ep.index === 0);
    const rec1 = rec.episodes.find((ep) => ep.index === 1);
    const raw0 = rec0 && rec0.file;
    const raw1 = rec1 && rec1.file;
    check(typeof raw0 === "string" && typeof raw1 === "string" && /\.mp4$/i.test(raw0) && /\.mp4$/i.test(raw1), "持久化分集应记录磁盘 raw 文件名：" + JSON.stringify({ raw0, raw1 }));
    const ep0 = task.episodes.find((ep) => ep.index === 0);
    const ep1 = task.episodes.find((ep) => ep.index === 1);
    check(!!ep0 && !!ep1 && ep0.status === "done" && ep1.status === "done" && !ep0.purged && !ep1.purged && ep0.bytes > 0 && ep1.bytes > 0, "取消后两集 raw 应保留：" + JSON.stringify(task.episodes));
    check(fs.existsSync(path.join(task.dir, raw0)) && fs.existsSync(path.join(task.dir, raw1)), "两集 raw 文件应实际存在：" + JSON.stringify({ dir: task.dir, visible: visible(task.dir), raw0, raw1 }));
    assert(visible(task.dir).includes("tvshow.nfo"), "取消后的分集布局应生成 tvshow.nfo：" + JSON.stringify(visible(task.dir)));
    assert(fs.existsSync(path.join(task.dir, raw0.replace(/\.mp4$/i, ".nfo"))), "应有 ep0 的逐集 NFO");
    // 外部删除 ep0 的成品文件，触发 reconcile（生成 NFO/整理目录）应识别缺失并标记清除。
    fs.unlinkSync(path.join(task.dir, raw0));
    const reconciled = await manager.generateNfo(t.id);
    const r0 = reconciled.episodes.find((ep) => ep.index === 0);
    const r1 = reconciled.episodes.find((ep) => ep.index === 1);
    check(r0.status === "done" && r0.purged === true && r0.bytes === 0, "缺失的已完成分集应标记 purged=true 且 bytes=0：" + JSON.stringify(r0));
    check(r1.status === "done" && r1.purged === false && r1.bytes > 0 && fs.existsSync(path.join(task.dir, raw1)), "仍在盘上的分集应保持可用：" + JSON.stringify(r1));
    check(!visible(task.dir).includes(raw0), "缺失分集不应重新出现在目录");
    check(reconciled.library && reconciled.library.mode === "episodes" && reconciled.library.status === "done", "reconcile 后仍是无合集分集布局：" + JSON.stringify(reconciled.library));
    check(reconciled.retryable === true, "存在被清除分集应可重试：" + reconciled.retryable);
    check(fs.existsSync(path.join(task.dir, raw1)) && !fs.existsSync(path.join(task.dir, raw0)), "盘面：ep1 raw 保留、缺失的 ep0 raw 不再出现");
    check(env.epCounts.e0 === 1 && env.epCounts.e1 === 1, "reconcile 不应触发下载：" + JSON.stringify(env.epCounts));
    // 重试：只重下缺失的 ep0，ep1 成品不重复下载；合并成功后切换电影布局并清理 raw/逐集 NFO。
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    await manager.retry(t.id);
    task = await waitTask(manager, t.id);
    task = await waitLibrary(manager, t.id);
    check(task.status === "done" && (task.error || "") === "" && task.retryable === false, "重试补齐并合并后应 done、无错误、retryable=false：" + JSON.stringify({ status: task.status, error: task.error, retryable: task.retryable }));
    check(env.epCounts.e0 === 2 && env.epCounts.e1 === 1, "重试只应重下缺失的 ep0，ep1 不重复下载：" + JSON.stringify(env.epCounts));
    const newFile = task.library.file;
    const endpoint = "/api/downloads/" + t.id + "/file";
    check(task.library.mode === "movie" && task.library.status === "done" && !!newFile, "成功后应进入 movie 布局：" + JSON.stringify(task.library));
    check(task.merged.status === "done" && task.merged.file === endpoint && task.merged.bytes === env.newBytes.length && (task.merged.error || "") === "", "公开合集应为新合并输出：" + JSON.stringify(task.merged));
    assert.deepEqual(visible(task.dir), [newFile, "movie.nfo"].sort(), "成功后只留规范合集+movie.nfo：" + JSON.stringify(visible(task.dir)));
    assert.deepEqual(fs.readFileSync(path.join(task.dir, newFile)), env.newBytes, "合集字节应来自新 ffmpeg 输出");
    assert.deepEqual((await captureServe(manager, t.id, "merged")).body, env.newBytes, "file 播放入口应返回新合集");
    check(task.episodes.every((ep) => ep.purged === true && ep.bytes === 0), "合并成功后分集应清除且 bytes=0：" + JSON.stringify(task.episodes.map((e) => ({ purged: e.purged, bytes: e.bytes }))));
    check(!visible(task.dir).some((name) => /\.nfo$/.test(name) && name !== "movie.nfo"), "旧 tvshow/逐集 NFO 应清理：" + JSON.stringify(visible(task.dir)));
    assert.deepEqual(tempLeftovers(task.dir), [], "不得残留临时/分片文件");
  } finally { await cleanup(env.dir, manager); }
});

// R2-4：拒绝非法保存位置时不留下任何目录；嵌套目录、junction 指向任务目录/外部目录、已有同剧别目录均 BAD_INPUT。
await scenario("P20-R2-4 嵌套保存根/junction/同剧别目录创建或保存被拒：无新目录、无越界写入、目标目录/设置/任务状态不变", async () => {
  const env = makeReviewEnv("RootGuard", ["甲", "乙"], ["OtherShow"]);
  const manager = env.manager;
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p20-ext-"));
  const junctions = [];
  let gate = null;
  try {
    await manager.ready;
    fs.writeFileSync(path.join(external, "keep.txt"), "EXTERNAL-KEEP");
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: false, threads: 1, subdir: "season-pack" });
    let aTask = await waitTask(manager, a.id);
    aTask = await waitLibrary(manager, a.id);
    check(aTask.status === "done" && path.resolve(aTask.dir) === path.resolve(path.join(env.dir, "season-pack", env.id)), "A 应位于自定义保存根：" + aTask.dir);
    const aDir = aTask.dir;
    const beforeFiles = allFiles(aDir);
    const settingsBefore = JSON.stringify(manager.getSettings());
    // (a) 嵌套在已有任务保存根里的新目录（含多级新父目录）：创建与保存设置都拒绝，不产生任何新目录/文件。
    const nested = "season-pack/" + env.id + "/inner/deeper";
    await expectReject(manager.create({ source: "builtin", id: "OtherShow", mode: "episodes", episodes: [0], merge: false, threads: 1, subdir: nested }), "BAD_INPUT", null);
    check(!fs.existsSync(path.join(aDir, "inner")), "被拒的嵌套创建不得在任务目录内留下 inner/deeper 目录");
    assert.deepEqual(allFiles(aDir), beforeFiles, "被拒的嵌套创建不得改变 A 的目录内容");
    await expectReject(manager.setSettings({ subdir: "season-pack/" + env.id + "/inner2" }), "BAD_INPUT", null);
    check(!fs.existsSync(path.join(aDir, "inner2")), "被拒的嵌套保存设置不得在任务目录内留下 inner2 目录");
    assert.deepEqual(allFiles(aDir), beforeFiles, "被拒的嵌套保存设置不得改变 A 的目录内容");
    check(JSON.stringify(manager.getSettings()) === settingsBefore, "被拒的保存设置不得改变 getSettings");
    check(!manager.list().tasks.some((x) => x.seriesId === "OtherShow"), "被拒的嵌套创建不得产生任务");
    // (b) junction 指向任务目录 / 外部目录：创建与保存设置都必须拒绝，不得向目标写任何东西。
    const taskLink = path.join(env.dir, "task-link");
    const extLink = path.join(env.dir, "ext-link");
    fs.symlinkSync(aDir, taskLink, "junction"); junctions.push(taskLink);
    fs.symlinkSync(external, extLink, "junction"); junctions.push(extLink);
    const externalBefore = allFiles(external);
    await expectReject(manager.create({ source: "builtin", id: "OtherShow", mode: "episodes", episodes: [0], merge: false, threads: 1, subdir: "task-link" }), "BAD_INPUT", null);
    check(!manager.list().tasks.some((x) => x.seriesId === "OtherShow"), "经任务目录 junction 创建必须被拒且无任务");
    assert.deepEqual(allFiles(aDir), beforeFiles, "经任务目录 junction 创建不得写入任务目录");
    await expectReject(manager.create({ source: "builtin", id: "OtherShow", mode: "episodes", episodes: [0], merge: false, threads: 1, subdir: "ext-link" }), "BAD_INPUT", null);
    assert.deepEqual(allFiles(external), externalBefore, "经外部 junction 创建不得写入外部目录");
    assert.equal(fs.readFileSync(path.join(external, "keep.txt"), "utf8"), "EXTERNAL-KEEP", "外部哨兵文件必须完好");
    await expectReject(manager.setSettings({ subdir: "task-link" }), "BAD_INPUT", null);
    await expectReject(manager.setSettings({ subdir: "ext-link" }), "BAD_INPUT", null);
    assert.deepEqual(allFiles(aDir), beforeFiles, "经 junction 保存设置不得写入任务目录");
    assert.deepEqual(allFiles(external), externalBefore, "经 junction 保存设置不得写入外部目录");
    check(JSON.stringify(manager.getSettings()) === settingsBefore, "junction 被拒后设置不变");
    // (c) 同剧已有保存目录，再以另一个 subdir 创建 → BAD_INPUT，不留下新目录/任务。
    await expectReject(manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [1], merge: false, threads: 1, subdir: "other-position" }), "BAD_INPUT", null);
    check(!fs.existsSync(path.join(env.dir, "other-position")), "同剧别目录被拒后不得留下 other-position 目录");
    check(JSON.stringify(manager.getSettings()) === settingsBefore, "同剧别目录被拒后设置不变");
    // (d) 同剧任务活动期间换另一个 subdir 创建 → BAD_INPUT（活动任务在其他目录也不得另开目录）。
    gate = env.hold("OtherShow-e0");
    const active = await manager.create({ source: "builtin", id: "OtherShow", mode: "episodes", episodes: [0], merge: false, threads: 1 });
    await gate.started;
    const countBefore = manager.list().tasks.length;
    await expectReject(manager.create({ source: "builtin", id: "OtherShow", mode: "episodes", episodes: [0], merge: false, threads: 1, subdir: "other-position" }), "BAD_INPUT", null);
    check(!fs.existsSync(path.join(env.dir, "other-position")), "活动同剧别目录被拒后不得留下 other-position 目录");
    assert.equal(manager.list().tasks.length, countBefore, "被拒创建不得新增任务");
    gate.release(); gate = null;
    await waitTask(manager, active.id);
    await waitLibrary(manager, active.id);
  } finally {
    if (gate) { try { gate.release(); } catch {} }
    for (const link of junctions) { try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch {} } }
    await cleanup(env.dir, manager);
    await fsp.rm(external, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }).catch(() => {});
  }
});

// R2-5：后端保存 threads=6 → GET/重启后仍为 6，新建任务默认 6 且显式值可覆盖；前端弹窗双选择回显 6、保存/单集下载保持 6。
await scenario("P20-R2-5 threads=6 全链路：settings 落盘/重启保持、默认任务与显式覆盖；UI dlThreads/dlDefaultThreads 回显 6、保存与 quick 仍发 6", async () => {
  const env = makeReviewEnv("ThreadSix", ["甲", "乙"]);
  let manager = env.manager;
  try {
    await manager.ready;
    const saved = await manager.setSettings({ threads: 6 });
    check(saved.threads === 6 && saved.subdir === "downloads", "保存 threads=6 应成功：" + JSON.stringify(saved));
    check(manager.getSettings().threads === 6, "GET 设置应立即为 6");
    const settingsFile = path.join(env.dir, "downloads", "settings.json");
    const disk = await waitState(settingsFile, (j) => j && j.threads === 6);
    assert.deepEqual(disk, { subdir: "downloads", nfo: true, threads: 6 }, "settings.json 应落盘 threads=6");
    const m2 = env.restart();
    await m2.ready;
    manager = m2;
    env.manager = m2;
    env.m = { manager: m2, dir: env.dir, logs: [] };
    check(manager.getSettings().threads === 6, "重启后默认线程应保持 6：" + JSON.stringify(manager.getSettings()));
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0], merge: false });
    check(a.threads === 6, "未传 threads 的内置任务应默认 6：" + a.threads);
    await waitTask(manager, a.id);
    await waitLibrary(manager, a.id);
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [1], merge: false, threads: 2 });
    check(b.threads === 2, "显式 threads=2 应覆盖默认 6：" + b.threads);
    await waitTask(manager, b.id);
    await waitLibrary(manager, b.id);
    // 前端：服务端 threads=6 时 loadDlSettings → 弹窗两个选择器都回显 6；单集下载发 6；保存默认 6 后仍保持 6。
    const rt = dlRuntime20({ serverSettings: { dir: "/data", subdir: "downloads", nfo: true, threads: 6 } });
    await rt.ctx.loadDlSettings();
    await flush();
    check(rt.ctx.dlSettings && rt.ctx.dlSettings.threads === 6, "前端应记录服务端默认 6");
    const q1 = await rt.quick(0);
    check(q1.threads === 6, "quickDownloadEp 应发送服务端默认 6：" + JSON.stringify(q1));
    await rt.openModal();
    check(rt.els.dlThreads.value === "6", "弹窗单次线程选择应回显 6：" + rt.els.dlThreads.value);
    check(rt.els.dlDefaultThreads.value === "6", "弹窗默认线程选择应回显 6：" + rt.els.dlDefaultThreads.value);
    rt.els.dlDefaultThreads.value = "6";
    rt.ctx.saveDlSettings();
    await flush();
    const saves = rt.calls.post.filter(([p]) => p === "/api/downloads/settings");
    check(saves.length === 1 && saves[0][1].threads === 6, "保存设置应提交 threads=6：" + JSON.stringify(saves));
    check(rt.els.dlThreads.value === "6" && rt.els.dlDefaultThreads.value === "6", "保存响应后两个选择器仍应为 6：" + JSON.stringify([rt.els.dlThreads.value, rt.els.dlDefaultThreads.value]));
    const q2 = await rt.quick(0);
    check(q2.threads === 6, "保存默认后 quickDownloadEp 仍应发 6：" + JSON.stringify(q2));
  } finally { await cleanup(env.dir, env.manager); }
});

// ---------------------------------------------------------------------------
const failed = results.filter((item) => !item.ok);
console.log("SUMMARY total=" + results.length + " pass=" + (results.length - failed.length) + " fail=" + failed.length);
for (const item of failed) console.log("  FAILED: " + item.name + " :: " + String((item.error && item.error.message) || item.error));
process.exitCode = failed.length ? 1 : 0;
