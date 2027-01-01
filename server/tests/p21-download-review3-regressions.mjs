// P21 第三轮 review 回归：R3-A 规范合集覆盖优先级与不可比较子集保护；R3-E 重新合并落盘屏障失败回滚与旧合集持久化恢复。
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
async function makeMergedA(env, manager) {
  env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
  const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
  await waitTask(manager, a.id);
  const aTask = await waitLibrary(manager, a.id);
  const oldFile = aTask.library.file;
  check(aTask.status === "done" && aTask.library.mode === "movie" && !!oldFile, "A 应合并出规范长视频：" + JSON.stringify(aTask.library));
  assert.deepEqual(visible(aTask.dir), [oldFile, "movie.nfo"].sort());
  assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
  return { a, aTask, oldFile };
}

// ---------------------------------------------------------------------------
// P21 R3-A：规范合集优先覆盖更多已下载分集；清理/归属只在规范合集完整覆盖任务分集时执行。
await scenario("P21-R3A 完整合集 A 不被后完成的子集合集 B 覆盖：A 原合集/映射保留，B 映射完整合集且部分产物与分集清除，播放 OLD", async () => {
  const env = makeReviewEnv("ShowX", ["第一集", "第二集", "第三集", "第四集"]);
  const manager = env.manager;
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1, 2, 3], merge: true, threads: 1 });
    let aTask = await waitTask(manager, a.id);
    aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    check(aTask.status === "done" && aTask.library.mode === "movie" && /^ShowX.*\.mp4$/.test(oldFile || ""), "A 应合并出规范长视频：" + JSON.stringify(aTask.library));
    assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
    assert.deepEqual(visible(aTask.dir), [oldFile, "movie.nfo"].sort());

    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2, 3], merge: true, threads: 1 });
    check(b.dir === a.dir, "B 应与 A 同目录");
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(env.kit.ffmpegCalls.length === 2, "A/B 各自应执行一次合并（B 部分产物在整理时移除）：" + env.kit.ffmpegCalls.length);
    const bPartialFile = path.basename(env.kit.ffmpegCalls[1].outPath);
    check(bPartialFile !== oldFile && /^ShowX-merged-/.test(bPartialFile), "B 部分合集应使用独立新文件：" + JSON.stringify({ oldFile, bPartialFile }));
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
      j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "done" && t.merged.file === oldFile) &&
      j.tasks.some((t) => t.id === b.id && t.merged && t.merged.status === "skipped" && t.library && t.library.mode === "movie" && t.library.file === oldFile));
    const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const aRec = onDisk.tasks.find((t) => t.id === a.id);
    const bRec = onDisk.tasks.find((t) => t.id === b.id);
    check(aRec.merged.status === "done" && aRec.merged.file === oldFile, "持久化 A 仍拥有原完整合集：" + JSON.stringify(aRec.merged));
    check(bRec.merged.status === "skipped" && bRec.merged.file === "" && bRec.merged.bytes === 0 && /本剧同目录已有覆盖更完整分集的全集长视频，本次部分合集已移除/.test(bRec.merged.error || ""), "持久化 B 合集应为 skipped 并说明部分合集被覆盖移除：" + JSON.stringify(bRec.merged));
    check(bRec.library.mode === "movie" && bRec.library.file === oldFile && bRec.library.dir === bRec.dir, "B.library 应指向保留的完整合集：" + JSON.stringify(bRec.library));
    check(bRec.episodes.every((ep) => ep.status === "done" && ep.purged === true && ep.bytes === 0), "B 原始分集应被清除并标记 purged/bytes=0");
    check(aRec.library.mode === "movie" && aRec.library.file === oldFile, "A.library 应保持指向原完整合集：" + JSON.stringify(aRec.library));

    aTask = manager.get(a.id);
    bTask = manager.get(b.id);
    check(aTask.status === "done" && aTask.library.mode === "movie" && aTask.library.file === oldFile && aTask.merged.status === "done" && aTask.merged.bytes === env.oldBytes.length && (aTask.merged.error || "") === "", "A 公开状态应仍指向完整旧合集：" + JSON.stringify({ merged: aTask.merged, library: aTask.library }));
    check(bTask.status === "done" && bTask.library.mode === "movie" && bTask.library.file === oldFile && bTask.library.status === "done", "B 公开映射应指向完整旧合集：" + JSON.stringify(bTask.library));
    check(bTask.merged.status === "done" && bTask.merged.file === "/api/downloads/" + b.id + "/file" && bTask.merged.bytes === 0 && (bTask.merged.error || "") === "", "B 共享合集应走 library 入口（不重复保存/不报自身文件）：" + JSON.stringify(bTask.merged));
    check(bTask.episodes.every((ep) => ep.purged === true && ep.bytes === 0 && ep.file === ""), "B 公开分集不应再 advertise 已清除的 raw：" + JSON.stringify(bTask.episodes.map((e) => ({ purged: e.purged, bytes: e.bytes, file: e.file }))));
    assert.deepEqual(visible(a.dir), [oldFile, "movie.nfo"].sort(), "最终只应保留完整合集 + movie.nfo，无 B 部分合集或原始分集");
    const mergedFiles = visible(a.dir).filter((n) => /^ShowX.*\.mp4$/.test(n));
    assert.deepEqual(mergedFiles, [oldFile], "不得存在 B 的子集 merged 文件");
    check(!fs.existsSync(path.join(a.dir, bPartialFile)), "B 部分合并产物应已清理");
    assert.deepEqual(fs.readFileSync(path.join(a.dir, oldFile)), env.oldBytes, "A 完整合集字节必须保持 OLD");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "A 的播放入口必须返回旧完整字节");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "B 共享播放入口也应返回旧完整字节，而不是已被移除的 NEWB");
  } finally { await cleanup(env.dir, manager); }
});

// P21 R3-A-2：A 先合出子集，B 后合出覆盖 A 全部 index 的更完整合集 → 规范合集升级为 B，A 的旧子集产物被替换且 A 映射到新合集。
await scenario("P21-R3A-2 A 子集后被更完整合集的 B 升级：旧子集产物被替换、A/B 映射到新完整合集并可播", async () => {
  const env = makeReviewEnv("ShowX", ["第一集", "第二集", "第三集", "第四集"]);
  const manager = env.manager;
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
    let aTask = await waitTask(manager, a.id);
    aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    check(aTask.library.mode === "movie" && !!oldFile, "A 子集应合出旧合集");
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1, 2, 3], merge: true, threads: 1 });
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    const newFile = bTask.library.file;
    check(newFile && newFile !== oldFile, "B 更完整合集应生成新规范文件：" + JSON.stringify({ oldFile, newFile }));
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
      j.tasks.some((t) => t.id === b.id && t.merged && t.merged.status === "done" && t.merged.file === newFile && t.library && t.library.mode === "movie" && t.library.file === newFile) &&
      j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "skipped" && t.library && t.library.mode === "movie" && t.library.file === newFile));
    const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const aRec = onDisk.tasks.find((t) => t.id === a.id);
    const bRec = onDisk.tasks.find((t) => t.id === b.id);
    check(aRec.merged.status === "skipped" && aRec.merged.file === "" && /覆盖更完整分集的全集长视频，本次部分合集已移除/.test(aRec.merged.error || ""), "A 子集合集应被标记 skipped 并说明被更完整合集移除：" + JSON.stringify(aRec.merged));
    check(aRec.library.mode === "movie" && aRec.library.file === newFile && aRec.library.status === "done", "A.library 应升级指向新完整合集：" + JSON.stringify(aRec.library));
    check(bRec.merged.status === "done" && bRec.merged.file === newFile && bRec.library.file === newFile, "B 应保持新完整合集所有者");
    aTask = manager.get(a.id);
    bTask = manager.get(b.id);
    check(aTask.merged.status === "done" && aTask.merged.file === "/api/downloads/" + a.id + "/file" && aTask.merged.bytes === 0 && (aTask.merged.error || "") === "", "A 共享播放入口应映射新合集且不报错：" + JSON.stringify(aTask.merged));
    check(bTask.merged.status === "done" && bTask.merged.bytes === env.newBytes.length && (bTask.merged.error || "") === "", "B 公开合集应为新完整字节：" + JSON.stringify(bTask.merged));
    assert.deepEqual(visible(bTask.dir), [newFile, "movie.nfo"].sort(), "升级后只应保留新完整合集 + movie.nfo");
    check(!fs.existsSync(path.join(bTask.dir, oldFile)), "被升级替换的 A 旧子集文件应清理");
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, newFile)), env.newBytes, "新完整合集字节应为 NEW");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.newBytes, "A 的 /merged 应可播放新完整合集");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.newBytes, "B 的 /merged 应可播放新完整合集");
    check(bTask.episodes.every((ep) => ep.purged === true && ep.bytes === 0 && ep.file === ""), "B 原始分集应清除");
    check(aTask.episodes.every((ep) => ep.purged === true && ep.bytes === 0 && ep.file === ""), "A 原始分集应清除");
    assert.equal(env.kit.ffmpegCalls.length, 2, "只应有 A/B 两次 ffmpeg 合并调用");
  } finally { await cleanup(env.dir, manager); }
});

// P21 R3-A-3：互不包含的分集子集（A=[0,1]、B=[2,3]）各自合集均被保留，不能因清理另一合集而丢失独有分集。
await scenario("P21-R3A-3 不可比较分集子集：A/B 各自合集与映射均保留、均可播放，不误删独有分集", async () => {
  const env = makeReviewEnv("ShowX", ["第一集", "第二集", "第三集", "第四集"]);
  const manager = env.manager;
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
    let aTask = await waitTask(manager, a.id);
    aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    env.setPlan([{ mode: "success", write: env.newBytes, delayMs: 5 }]);
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2, 3], merge: true, threads: 1 });
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    const newFile = bTask.library.file;
    check(oldFile && newFile && oldFile !== newFile, "A/B 应各有独立合集文件：" + JSON.stringify({ oldFile, newFile }));
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
      j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "done" && t.merged.file === oldFile) &&
      j.tasks.some((t) => t.id === b.id && t.merged && t.merged.status === "done" && t.merged.file === newFile));
    const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const aRec = onDisk.tasks.find((t) => t.id === a.id);
    const bRec = onDisk.tasks.find((t) => t.id === b.id);
    check(aRec.merged.status === "done" && aRec.merged.file === oldFile && aRec.library.mode === "movie" && aRec.library.file === oldFile, "A 的独立子集合集必须保留且映射自身：" + JSON.stringify({ merged: aRec.merged, library: aRec.library }));
    check(bRec.merged.status === "done" && bRec.merged.file === newFile && bRec.library.mode === "movie" && bRec.library.file === newFile, "B 的独立子集合集必须保留且映射自身：" + JSON.stringify({ merged: bRec.merged, library: bRec.library }));
    aTask = manager.get(a.id);
    bTask = manager.get(b.id);
    check(aTask.merged.status === "done" && aTask.merged.bytes === env.oldBytes.length && (aTask.merged.error || "") === "", "A 公开合集应仍为完整 OLD：" + JSON.stringify(aTask.merged));
    check(bTask.merged.status === "done" && bTask.merged.bytes === env.newBytes.length && (bTask.merged.error || "") === "", "B 公开合集应仍为完整 NEW：" + JSON.stringify(bTask.merged));
    assert.deepEqual(visible(a.dir), [oldFile, newFile, "movie.nfo"].sort(), "两个不可比较子集合集都应保留（另有 movie.nfo）");
    assert.deepEqual(fs.readFileSync(path.join(a.dir, oldFile)), env.oldBytes, "A 合集文件字节应为 OLD");
    assert.deepEqual(fs.readFileSync(path.join(a.dir, newFile)), env.newBytes, "B 合集文件字节应为 NEW");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "A /merged 应返回 OLD");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.newBytes, "B /merged 应返回 NEW");
    check(aTask.episodes.every((ep) => ep.purged === true && ep.file === ""), "A 原始分集应清理");
    check(bTask.episodes.every((ep) => ep.purged === true && ep.file === ""), "B 原始分集应清理");
    assert.equal(env.kit.ffmpegCalls.length, 2, "只应有 A/B 两次 ffmpeg 合并调用");
  } finally { await cleanup(env.dir, manager); }
});


// P21 R3-A-4：混合布局——A 完整合集覆盖 [0,1]，B 仅下载 raw [2]（merge:false）。
// 规范合集不覆盖 B 的分集：B 保留 raw + 自己的逐集 NFO，library=episodes/done；A 仍为 movie；删除顺序各自清理。
await scenario("P21-R3A-4 混合布局：A 合集 [0,1] + B raw[2] 共存（movie+tvshow+逐集 NFO，双路播放）；删 B 仅剩 A 合集+movie，删 A 清目录", async () => {
  const env = makeReviewEnv("ShowX", ["第一集", "第二集", "第三集", "第四集"]);
  const manager = env.manager;
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1], merge: true, threads: 1 });
    let aTask = await waitTask(manager, a.id);
    aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    check(aTask.status === "done" && aTask.merged.status === "done" && aTask.library.mode === "movie" && !!oldFile, "A 应先生成规范合集：" + JSON.stringify({ merged: aTask.merged, library: aTask.library }));
    env.setPlan([]);
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [2], merge: false, threads: 1 });
    check(b.dir === a.dir, "B 应与 A 同目录");
    let bTask = await waitTask(manager, b.id);
    bTask = await waitLibrary(manager, b.id);
    check(bTask.status === "done" && bTask.library.mode === "episodes" && bTask.library.status === "done" && bTask.library.file === "", "B 应保留分集布局 episodes/done 且不共享旧合集：" + JSON.stringify(bTask.library));
    check(bTask.merged.status !== "done", "B 不应被授予 A 的旧合集：" + JSON.stringify(bTask.merged));
    check(bTask.episodes.length === 1 && bTask.episodes[0].index === 2 && bTask.episodes[0].status === "done" && bTask.episodes[0].purged === false && bTask.episodes[0].bytes === 16 && bTask.episodes[0].file === "/api/downloads/" + b.id + "/episodes/2", "B 的分集记录应保留且可寻址 /episodes/2：" + JSON.stringify(bTask.episodes));
    aTask = manager.get(a.id);
    check(aTask.merged.status === "done" && aTask.merged.file === "/api/downloads/" + a.id + "/file" && aTask.merged.bytes === env.oldBytes.length && (aTask.merged.error || "") === "", "A 的合集映射和字节应保持不变：" + JSON.stringify(aTask.merged));
    check(aTask.library.mode === "movie" && aTask.library.file === oldFile && aTask.library.status === "done", "A 的 library 应仍指向自己的规范合集：" + JSON.stringify(aTask.library));
    check(aTask.episodes.every((ep) => ep.purged === true && ep.file === "" && ep.bytes === 0), "A 自己的原始分集应被合并布局清除：" + JSON.stringify(aTask.episodes.map((e) => ({ purged: e.purged, file: e.file, bytes: e.bytes }))));
    const stateFile = path.join(env.dir, "downloads", "tasks.json");
    const saved = await waitState(stateFile, (j) => j && Array.isArray(j.tasks) &&
      j.tasks.some((t) => t.id === a.id && t.merged && t.merged.status === "done" && t.merged.file === oldFile) &&
      j.tasks.some((t) => t.id === b.id && t.library && t.library.mode === "episodes" && t.library.status === "done"));
    const bRec = saved.tasks.find((t) => t.id === b.id);
    const rawRec = bRec && bRec.episodes.find((ep) => ep && ep.index === 2);
    const rawName = rawRec && rawRec.file;
    check(typeof rawName === "string" && /\.mp4$/i.test(rawName), "B 持久化分集应记录磁盘 raw 文件名：" + JSON.stringify(rawRec));
    const rawNfo = rawName.replace(/\.mp4$/i, ".nfo");
    assert.deepEqual(visible(a.dir).slice().sort(), [oldFile, rawName, "movie.nfo", "tvshow.nfo", rawNfo].sort(), "混合布局目录应同时有 A 合集+movie、B raw+tvshow+逐集 NFO，且无 A 旧 raw/NFO：" + JSON.stringify(visible(a.dir)));
    assert.deepEqual(fs.readFileSync(path.join(a.dir, oldFile)), env.oldBytes, "A 合集文件字节应为 OLD");
    assert.deepEqual(fs.readFileSync(path.join(a.dir, rawName)), mp4Data("EPe2"), "B 的 raw mp4 字节应与下载源一致");
    const movieNfo = fs.readFileSync(path.join(a.dir, "movie.nfo"), "utf8");
    const tvshowNfo = fs.readFileSync(path.join(a.dir, "tvshow.nfo"), "utf8");
    const epNfo = fs.readFileSync(path.join(a.dir, rawNfo), "utf8");
    check(/<movie[ >]/.test(movieNfo) && /ShowX/.test(movieNfo), "movie.nfo 应为电影根并包含剧名：" + movieNfo.slice(0, 120));
    check(/<tvshow[ >]/.test(tvshowNfo) && /ShowX/.test(tvshowNfo), "tvshow.nfo 应为剧集根并包含剧名：" + tvshowNfo.slice(0, 120));
    check(epNfo.length > 0 && /第三集|3/.test(epNfo), "B 的逐集 NFO 应包含该集标题/序号：" + epNfo.slice(0, 160));
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "A /merged 应返回 OLD 字节");
    const servedRaw = await captureServe(manager, b.id, 2);
    assert.deepEqual(servedRaw.body, mp4Data("EPe2"), "B /episodes/2 应返回原始分集字节");
    // 删除仅有 raw 的 B：A 仍是规范合集，目录应只保留 A 合集 + movie.nfo。
    await manager.remove(b.id);
    check(!manager.list().tasks.some((t) => t.id === b.id), "B 删除后应从任务列表消失");
    aTask = manager.get(a.id);
    check(aTask.status === "done" && aTask.merged.status === "done" && aTask.merged.file === "/api/downloads/" + a.id + "/file" && aTask.library.mode === "movie" && aTask.library.file === oldFile, "删除 B 后 A 的合集/映射应保持不变：" + JSON.stringify({ merged: aTask.merged, library: aTask.library }));
    assert.deepEqual(visible(a.dir).slice().sort(), [oldFile, "movie.nfo"].sort(), "删 B 后目录应仅剩 A 合集 + movie.nfo（不得遗留 B raw/tvshow/逐集 NFO）：" + JSON.stringify(visible(a.dir)));
    assert.deepEqual(fs.readFileSync(path.join(a.dir, oldFile)), env.oldBytes, "删 B 后 A 合集字节应保持 OLD");
    assert.deepEqual((await captureServe(manager, a.id, "merged")).body, env.oldBytes, "删 B 后 A /merged 仍应返回 OLD");
    // 删除最后一个任务：整个任务目录被清理。
    await manager.remove(a.id);
    check(!manager.list().tasks.some((t) => t.id === a.id), "A 删除后应从任务列表消失");
    check(!fs.existsSync(a.dir), "删 A 后应清理整个任务目录：" + a.dir);
  } finally { await cleanup(env.dir, manager); }
});

// P21 R3-E：重新合并替换 previousMerged 前必须 await 持久化成功；写盘失败时回滚新 out、恢复旧合集且不删旧文件。
// P21 R3-E：重新合并替换 previousMerged 前必须 await 持久化成功；写盘失败时回滚新 out、恢复旧合集且不删旧文件。
// 故障注入：retry 进入合并时把 tasks.json 临时替换为同名目录，使 merge_done_before_cleanup 的 rename 失败；保留故障前旧 canonical 快照用于重启验证。
await scenario("P21-R3E 重新合并落盘屏障失败：回滚新合集并保留旧合集，saveError/无孤儿；还原旧 backup 重启后仍服务 OLD 且不 advertise 已删文件", async () => {
  const env = makeReviewEnv("ShowX", ["第一集", "第二集", "第三集", "第四集"]);
  let manager = env.manager;
  let backupFile = "";
  let stateFile = "";
  try {
    await manager.ready;
    env.setPlan([{ mode: "success", write: env.oldBytes, delayMs: 1 }]);
    const a = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1, 2, 3], merge: true, threads: 1 });
    let aTask = await waitTask(manager, a.id);
    aTask = await waitLibrary(manager, a.id);
    const oldFile = aTask.library.file;
    check(aTask.status === "done" && aTask.library.mode === "movie" && !!oldFile, "A 应生成完整规范合集");
    assert.deepEqual(fs.readFileSync(path.join(aTask.dir, oldFile)), env.oldBytes);
    // B 同剧同目录重跑；合并挂起时取消。
    env.setPlan([{ mode: "hang" }]);
    const b = await manager.create({ source: "builtin", id: env.id, mode: "episodes", episodes: [0, 1, 2, 3], merge: true, threads: 1 });
    check(b.dir === a.dir, "B 应与 A 同目录");
    await waitFor(() => env.peekHung(), "B 合并 ffmpeg 挂起");
    await manager.cancel(b.id);
    let bTask = await waitTask(manager, b.id);
    check(bTask.status === "canceled", "B 应已取消：" + bTask.status);
    await waitFor(() => manager.active() === 0, "B 取消收尾完成");
    bTask = await waitLibrary(manager, b.id);
    check(bTask.library.mode === "movie" && bTask.library.file === oldFile, "取消后 B 的媒体布局应映射 A 的完整合集：" + JSON.stringify(bTask.library));
    check(bTask.episodes.every((ep) => ep.status === "done" && ep.purged === true && ep.file === ""), "取消的 B 原始分集应已被规范合集清理");
    // 删除 A，让 B 继承旧合集。
    await manager.remove(a.id);
    bTask = manager.get(b.id);
    check(!manager.list().tasks.some((t) => t.id === a.id), "A 应已删除");
    check(bTask.status === "canceled" && bTask.merged.status === "done" && bTask.merged.file === "/api/downloads/" + b.id + "/file" && bTask.merged.bytes === env.oldBytes.length && (bTask.merged.error || "") === "", "B 应继承 A 的规范合集：" + JSON.stringify(bTask.merged));
    check(bTask.library.mode === "movie" && bTask.library.file === oldFile && bTask.library.status === "done", "B 继承后 library 应指向旧合集：" + JSON.stringify(bTask.library));
    check(bTask.episodes.every((ep) => ep.purged === true && ep.file === ""), "继承时 B 不应有 live raw 分集");
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "继承后播放入口应返回旧字节");

    // 保存故障前的旧 canonical 持久化快照（备份）。
    stateFile = path.join(env.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => j && Array.isArray(j.tasks) && j.tasks.length === 1 && j.tasks[0].id === b.id && j.tasks[0].merged && j.tasks[0].merged.status === "done" && j.tasks[0].merged.file === oldFile);
    await sleep(120);
    const oldBackupRaw = fs.readFileSync(stateFile);
    backupFile = stateFile + ".r3e-old-canonical.bak";
    fs.writeFileSync(backupFile, oldBackupRaw);
    const oldBackupJson = JSON.parse(oldBackupRaw.toString("utf8"));
    const oldBRec = oldBackupJson.tasks.find((t) => t.id === b.id);
    check(oldBRec && oldBRec.merged.status === "done" && oldBRec.merged.file === oldFile && oldBRec.library.mode === "movie" && oldBRec.library.file === oldFile, "backup 初始快照应为旧 canonical");

    // 故障注入：retry 进入合并时把 tasks.json 换成同名目录，使 merge_done_before_cleanup 的 rename 写盘失败。
    let sabotage = null;
    env.setPlan([{
      mode: "success", write: env.newBytes, delayMs: 12,
      onSpawn: () => {
        if (sabotage) return;
        const outPath = env.kit.ffmpegCalls[env.kit.ffmpegCalls.length - 1].outPath;
        const before = fs.readFileSync(stateFile);
        fs.unlinkSync(stateFile);
        fs.mkdirSync(stateFile);
        sabotage = { outFile: path.basename(outPath), beforeRaw: before, at: Date.now() };
      },
    }]);
    await manager.retry(b.id);
    await waitFor(() => sabotage, "retry 合并阶段故障注入应生效");
    check(sabotage.outFile !== oldFile, "新合集输出应是独立新文件：" + JSON.stringify({ oldFile, newOut: sabotage.outFile }));
    bTask = await waitTask(manager, b.id);
    await waitFor(() => manager.active() === 0 && manager.list().saveError, "retry 失败回滚与 saveError 完成");
    await waitFor(() => env.m.logs.some((line) => /downloads_save_failed/.test(line) && /"context":"run_finish"/.test(line)), "run_finish 后台保存失败已记录");
    check(fs.statSync(stateFile).isDirectory(), "故障注入后 tasks.json 路径应为同名目录（写盘失败生效）");
    bTask = await waitLibrary(manager, b.id);
    bTask = manager.get(b.id);
    const saveError = manager.list().saveError;
    check(typeof saveError === "string" && saveError.length > 0, "list().saveError 应记录保存失败：" + JSON.stringify(saveError));
    check(/EPERM|EACCES|EBUSY|EISDIR|operation not permitted/i.test(saveError), "saveError 应反映写盘/rename 失败：" + saveError);
    check(fs.existsSync(path.join(bTask.dir, oldFile)), "回滚后旧合集文件必须仍存在");
    assert.deepEqual(fs.readFileSync(path.join(bTask.dir, oldFile)), env.oldBytes, "回滚后旧合集字节应仍为 OLD");
    check(!fs.existsSync(path.join(bTask.dir, sabotage.outFile)), "新合集 out 必须被回滚清理，无孤儿：" + sabotage.outFile);
    assert.deepEqual(visible(bTask.dir), [oldFile, "movie.nfo"].sort(), "回滚后目录只应保留旧合集 + movie.nfo");
    assert.deepEqual(tempLeftovers(bTask.dir), [], "回滚后不得残留临时/分片文件");
    check(bTask.status === "done" && bTask.retryable === true, "内存任务应为可重试状态（done + retryable）：" + JSON.stringify({ status: bTask.status, retryable: bTask.retryable }));
    check(bTask.merged.status === "done" && bTask.merged.file === "/api/downloads/" + b.id + "/file" && bTask.merged.bytes === env.oldBytes.length && /本次重新合并失败，已保留原合集/.test(bTask.merged.error || ""), "内存 B.merged 应恢复 done 指向旧合集并带失败回退说明：" + JSON.stringify(bTask.merged));
    check(bTask.library.mode === "movie" && bTask.library.file === oldFile && bTask.library.status === "done", "内存 B.library 应仍指向旧合集：" + JSON.stringify(bTask.library));
    assert.deepEqual((await captureServe(manager, b.id, "merged")).body, env.oldBytes, "回滚后 /merged 应可服务旧字节 OLD");
    check(env.m.logs.some((line) => /downloads_save_failed/.test(line) && /merge_done_before_cleanup/.test(line)), "日志应记录 merge_done_before_cleanup 保存失败");
    const backupAfter = fs.readFileSync(backupFile);
    check(backupAfter.equals(oldBackupRaw), "持久化 backup 快照内容应保持不变（旧 canonical）");
    const backupJson = JSON.parse(backupAfter.toString("utf8"));
    const backupB = backupJson.tasks.find((t) => t.id === b.id);
    check(backupB && backupB.merged.status === "done" && backupB.merged.file === oldFile && backupB.library.mode === "movie" && backupB.library.file === oldFile, "backup 快照仍应是旧 canonical：" + JSON.stringify({ merged: backupB && backupB.merged, library: backupB && backupB.library }));
    check(!backupAfter.toString("utf8").includes(sabotage.outFile), "backup 快照不得记录已回滚的新文件");

    // reviewer 式恢复旧快照并新建 manager 模拟重启。
    // 等待旧 manager 可能挂起的 1s progress 保存定时器全部落定，避免恢复快照后被旧内存的迟到保存覆盖。
    await sleep(1200);
    fs.rmSync(stateFile, { recursive: true, force: true });
    fs.copyFileSync(backupFile, stateFile);
    await sleep(60);
    const m2 = env.restart();
    await m2.ready;
    manager = m2;
    env.manager = m2;
    env.m = { manager: m2, dir: env.dir, logs: [] };
    const restarted = m2.get(b.id);
    check(!["running", "merging", "queued", "pending"].includes(restarted.status), "重启后任务不得为活动/中间状态：" + restarted.status);
    check(restarted.retryable === true, "重启后旧 canonical 任务应仍可重试：" + restarted.retryable);
    check(restarted.merged.status === "done" && restarted.merged.file === "/api/downloads/" + b.id + "/file" && restarted.merged.bytes === env.oldBytes.length && restarted.merged.error === "", "重启后 B.merged 应指向旧 canonical 且无错误：" + JSON.stringify(restarted.merged));
    check(restarted.library.status === "done" && restarted.library.mode === "movie" && restarted.library.file === oldFile, "重启后 B.library 应指向旧 canonical：" + JSON.stringify(restarted.library));
    check(fs.existsSync(path.join(restarted.dir, oldFile)), "重启后旧合集文件应存在");
    assert.deepEqual(fs.readFileSync(path.join(restarted.dir, oldFile)), env.oldBytes, "重启后旧合集字节应仍为 OLD");
    check(!fs.existsSync(path.join(restarted.dir, sabotage.outFile)), "重启后不得出现已回滚的新文件：" + sabotage.outFile);
    check(restarted.episodes.every((ep) => ep.purged === true && ep.file === "" && ep.bytes === 0), "重启后不得 advertise 已删除的原始分集文件：" + JSON.stringify(restarted.episodes.map((e) => ({ purged: e.purged, file: e.file, bytes: e.bytes }))));
    check(!JSON.stringify(restarted).includes(sabotage.outFile), "重启后的公开状态不得 advertise 已删除的新合集：" + sabotage.outFile);
    assert.deepEqual((await captureServe(m2, b.id, "merged")).body, env.oldBytes, "重启/还原 backup 后 /merged 必须返回旧字节 OLD");
    assert.deepEqual(visible(restarted.dir), [oldFile, "movie.nfo"].sort(), "重启后目录只应保留旧合集 + movie.nfo");
    assert.deepEqual(tempLeftovers(restarted.dir), [], "重启后不得存在临时文件");
  } finally {
    try {
      if (stateFile && fs.existsSync(stateFile) && fs.statSync(stateFile).isDirectory()) fs.rmSync(stateFile, { recursive: true, force: true });
      if (backupFile && fs.existsSync(backupFile) && stateFile && !fs.existsSync(stateFile)) fs.copyFileSync(backupFile, stateFile);
    } catch {}
    await cleanup(env.dir, env.manager);
  }
});

// ===========================================================================
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log("SUMMARY total=" + results.length + " pass=" + passed + " fail=" + failed);
for (const r of results) if (!r.ok) console.log("REMAINING FAIL " + r.name + ": " + String((r.error && r.error.message) || r.error));
process.exitCode = failed ? 1 : 0;
