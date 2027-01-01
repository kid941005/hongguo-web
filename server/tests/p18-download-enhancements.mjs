// P18 下载增强回归：内置源多线程 Range 并行、每任务保存目录、合集/分集目录整理与 NFO/海报、任务删除归属、重启与旧状态迁移、前端静态契约。
// 运行：node server/tests/p18-download-enhancements.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
const { fetchPoster, existingPoster } = await import(pathToFileURL(path.resolve(HERE, "../download-artwork.mjs")).href);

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
  _timer(fn, ms) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, Math.max(0, ms));
    this.timers.add(timer);
    return timer;
  }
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
  if (!dir) dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p18-"));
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
async function cleanup(dir, manager) {
  try { await manager.ready; } catch {}
  for (let i = 0; i < 100 && manager && manager.active() > 0; i += 1) await sleep(25);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }).catch(() => {});
}
function visible(dir) {
  return fs.readdirSync(dir).filter((name) => !name.startsWith(".")).sort();
}
function listDirs(root) {
  const out = [];
  const walk = (current) => {
    for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = path.join(current, ent.name);
      out.push(path.relative(root, full).split(path.sep).join("/"));
      walk(full);
    }
  };
  walk(root);
  return out.sort();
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
await scenario("P18-1 内置源多线程：Range 分块并行写同一文件，最终字节与单线程一致", async () => {
  const TOTAL = 9 * CHUNK + 123;
  const expectedParts = Math.ceil(TOTAL / CHUNK);
  function bigData(tag) {
    const buf = Buffer.alloc(TOTAL, 0x5a);
    mp4Data(tag).copy(buf, 0);
    for (let i = 16; i < buf.length; i += 1) buf[i] = (i * 31 + 7) & 0xff;
    return buf;
  }
  function recordingProvider(data) {
    const state = { maxInFlight: 0, inFlight: 0, ranges: [], streamCalls: 0 };
    return {
      state,
      provider: {
        async stream() {
          state.streamCalls += 1;
          return {
            codec: "h264", channel: "test", total: data.length,
            async chunk(offset, end) {
              state.inFlight += 1;
              state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
              state.ranges.push([offset, end]);
              await sleep(25);
              try { return Buffer.from(data.subarray(offset, Math.min(data.length, end + 1))); }
              finally { state.inFlight -= 1; }
            },
          };
        },
      },
    };
  }
  const dataMulti = bigData("BIG1");
  const recMulti = recordingProvider(dataMulti);
  const ctxMulti = makeManager({ catalog: catalogOf({ big: { title: "BigTitle", episodes: ["e1"] } }), provider: recMulti.provider, kit: makeSpawnKit() });
  let multiBytes = null;
  try {
    await ctxMulti.manager.ready;
    const created = await ctxMulti.manager.create({ source: "builtin", id: "big", threads: 4 });
    check(created.threads === 4, "创建返回应公开 threads=4：" + created.threads);
    check(created.subdir === "downloads", "创建返回应公开默认 subdir=downloads：" + created.subdir);
    const task = await waitTask(ctxMulti.manager, created.id);
    check(task.status === "done", "多线程下载应成功：" + JSON.stringify({ status: task.status, error: task.error, episodes: task.episodes }));
    const withLib = await waitLibrary(ctxMulti.manager, created.id);
    check(withLib.threads === 4, "任务公开 threads 应保持 4：" + withLib.threads);
    const taskDir = path.join(ctxMulti.dir, "downloads", "BigTitle");
    check(task.dir === taskDir, "任务目录应为 downloads/BigTitle：" + task.dir);
    const rawPath = path.join(taskDir, "001-E1.mp4");
    multiBytes = fs.readFileSync(rawPath);
    check(multiBytes.equals(dataMulti), "9MiB+ 多线程最终文件字节必须与源数据完全一致");
    check(withLib.library.status === "done" && withLib.library.mode === "episodes" && withLib.library.dir === taskDir, "单集不合并应为 episodes 分集布局：" + JSON.stringify(withLib.library));
    const st = recMulti.state;
    check(st.streamCalls === 1, "只应取流一次，实际 " + st.streamCalls);
    check(expectedParts === 10 && st.ranges.length === expectedParts, "9MiB+ 应按 4MiB 切成 10 个 Range，实际 " + st.ranges.length + "：" + JSON.stringify(st.ranges));
    check(st.maxInFlight >= 2, "4 线程应至少有 2 个分块同时在途，实际最大并发 " + st.maxInFlight);
    check(st.maxInFlight <= 4, "并发不应超过线程数 4，实际 " + st.maxInFlight);
    const sorted = st.ranges.slice().sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let expectStart = 0;
    for (const [offset, end] of sorted) {
      check(offset % CHUNK === 0, "Range 起点应按 4MiB 固定对齐：" + offset);
      check(offset === expectStart, "各 Range 必须连续且互不重叠：期望起点 " + expectStart + "，实际 " + offset);
      check(end === Math.min(offset + CHUNK - 1, TOTAL - 1), "Range 终点应为该分块末尾：" + offset + "-" + end);
      check(end - offset + 1 <= CHUNK, "Range 长度不得超过 4MiB：" + (end - offset + 1));
      covered += end - offset + 1;
      expectStart = end + 1;
    }
    check(covered === TOTAL && expectStart === TOTAL, "Range 必须无重复无遗漏覆盖整个文件：" + covered + "/" + TOTAL);
    check(!fs.existsSync(path.join(taskDir, "movie.nfo")) && !fs.existsSync(path.join(ctxMulti.dir, "media-library")), "单集不合并不应生成 movie.nfo 或 media-library");
  } finally { await cleanup(ctxMulti.dir, ctxMulti.manager); }

  const dataSingle = bigData("BIG1");
  const recSingle = recordingProvider(dataSingle);
  const ctxSingle = makeManager({ catalog: catalogOf({ big: { title: "BigTitle", episodes: ["e1"] } }), provider: recSingle.provider, kit: makeSpawnKit() });
  try {
    await ctxSingle.manager.ready;
    const created = await ctxSingle.manager.create({ source: "builtin", id: "big", threads: 1 });
    check(created.threads === 1, "单线程任务 threads 应为 1");
    const task = await waitTask(ctxSingle.manager, created.id);
    check(task.status === "done", "单线程下载应成功：" + task.error);
    await waitLibrary(ctxSingle.manager, created.id);
    const singleBytes = fs.readFileSync(path.join(ctxSingle.dir, "downloads", "BigTitle", "001-E1.mp4"));
    check(singleBytes.equals(dataSingle), "单线程最终文件字节应与源数据一致");
    check(recSingle.state.streamCalls === 1 && recSingle.state.ranges.length === expectedParts, "单线程仍需走同样 " + expectedParts + " 个固定 Range 分块：" + JSON.stringify(recSingle.state.ranges));
    check(recSingle.state.maxInFlight === 1, "单线程同时只应有 1 个分块在途，实际 " + recSingle.state.maxInFlight);
    check(multiBytes && multiBytes.equals(singleBytes), "多线程与单线程最终字节必须一模一样");
  } finally { await cleanup(ctxSingle.dir, ctxSingle.manager); }
});

await scenario("P18-2 线程参数校验：0/9/字符串拒绝 BAD_INPUT，数字字符串与默认/8 接受", async () => {
  const ctx = makeManager({
    catalog: catalogOf({ t: { title: "Threads", episodes: ["e1"] }, t2: { title: "Threads2", episodes: ["e1"] }, t3: { title: "Threads3", episodes: ["e1"] } }),
    provider: successProvider(), kit: makeSpawnKit(),
  });
  try {
    await ctx.manager.ready;
    for (const bad of [0, 9, "abc", 4.5, -1, 1.2, "0x10", {}]) {
      await expectReject(ctx.manager.create({ source: "builtin", id: "t", threads: bad }), "BAD_INPUT", /线程数/);
    }
    check(ctx.manager.list().tasks.length === 0, "非法线程参数不得创建任何任务：" + JSON.stringify(ctx.manager.list().tasks.map((x) => x.id)));
    const rootFiles = fs.readdirSync(path.join(ctx.dir, "downloads")).filter((name) => !name.startsWith("."));
    check(rootFiles.length === 0, "非法线程参数不得创建任务目录：" + JSON.stringify(rootFiles));
    const byString = await ctx.manager.create({ source: "builtin", id: "t", threads: "4" });
    check(byString.threads === 4, "数字字符串 4 应被接受为 4 线程：" + byString.threads);
    await waitTask(ctx.manager, byString.id);
    await waitLibrary(ctx.manager, byString.id);
    const byDefault = await ctx.manager.create({ source: "builtin", id: "t2" });
    check(byDefault.threads === 4 && ctx.manager.getSettings().threads === 4, "未传 threads 时应使用默认 4：" + byDefault.threads);
    await waitTask(ctx.manager, byDefault.id);
    await waitLibrary(ctx.manager, byDefault.id);
    const byEight = await ctx.manager.create({ source: "builtin", id: "t3", threads: 8 });
    check(byEight.threads === 8, "8 线程应被接受：" + byEight.threads);
    const done = await waitTask(ctx.manager, byEight.id);
    check(done.status === "done" && done.threads === 8, "8 线程任务应正常完成并保持 threads=8：" + JSON.stringify({ status: done.status, threads: done.threads, error: done.error }));
    await waitLibrary(ctx.manager, byEight.id);
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-3 第三方 JS 源线程强制为 1", async () => {
  const map = { js: { play: { type: "mp4", url: "/api/media?u=x" } }, js2: { play: { type: "mp4", url: "/api/media?u=y" } } };
  const kit = makeSpawnKit();
  const ctx = makeManager({ catalog: thirdPartyCatalog(map), provider: successProvider(), kit });
  try {
    await ctx.manager.ready;
    const first = await ctx.manager.create({ source: "third", id: "js", threads: 8 });
    check(first.threads === 1, "第三方 JS 源即使请求 8 线程也应公开 threads=1：" + first.threads);
    const t1 = await waitTask(ctx.manager, first.id);
    check(t1.status === "done" && t1.threads === 1, "第三方下载应完成且 threads=1：" + JSON.stringify({ status: t1.status, threads: t1.threads, error: t1.error }));
    await waitLibrary(ctx.manager, first.id);
    check(t1.episodes[0].status === "done", "第三方分集应完成：" + JSON.stringify(t1.episodes[0]));
    const second = await ctx.manager.create({ source: "third", id: "js2", threads: 9 });
    check(second.threads === 1, "第三方源不校验/不应用线程数，强制 1：" + second.threads);
    const t2 = await waitTask(ctx.manager, second.id);
    check(t2.status === "done" && t2.threads === 1, "第三方下载应完成：" + t2.error);
    await waitLibrary(ctx.manager, second.id);
    check(kit.ffmpegCalls.length === 2, "每集第三方下载应各走一次 ffmpeg，实际 " + kit.ffmpegCalls.length);
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-4 每任务 subdir：自定义新目录、默认设置不变、越界/旧目录冲突拒绝", async () => {
  const ctx = makeManager({
    catalog: catalogOf({
      a: { title: "Alpha", episodes: ["e1"] },
      b: { title: "Beta", episodes: ["e1"] },
      same: { title: "SameShow", episodes: ["e1", "e2"] },
    }),
    provider: successProvider(), kit: makeSpawnKit(),
  });
  try {
    await ctx.manager.ready;
    const before = ctx.manager.getSettings();
    check(before.subdir === "downloads" && before.dir === path.join(ctx.dir, "downloads") && before.nfo === true, "初始默认设置应为 downloads 且 NFO 开启：" + JSON.stringify(before));
    const custom = await ctx.manager.create({ source: "builtin", id: "a", subdir: "my-shows" });
    check(custom.subdir === "my-shows", "任务应公开 subdir=my-shows：" + custom.subdir);
    const customDir = path.join(ctx.dir, "my-shows", "Alpha");
    check(custom.dir === customDir, "自定义保存位置应落在 DATA_DIR/my-shows/Alpha：" + custom.dir);
    const doneA = await waitTask(ctx.manager, custom.id);
    check(doneA.status === "done", "自定义目录任务应成功：" + doneA.error);
    const libA = await waitLibrary(ctx.manager, custom.id);
    check(libA.library.status === "done" && libA.library.mode === "episodes" && libA.library.dir === customDir, "自定义目录任务 library 应在自己的目录：" + JSON.stringify(libA.library));
    check(JSON.stringify(visible(customDir)) === JSON.stringify(["001-E1.mp4", "001-E1.nfo", "tvshow.nfo"]), "自定义目录应只有分集视频/NFO/tvshow：" + JSON.stringify(visible(customDir)));
    check(!fs.existsSync(path.join(ctx.dir, "downloads", "Alpha")), "自定义保存的任务不应在默认 downloads 下创建目录");
    const after = ctx.manager.getSettings();
    check(after.subdir === "downloads" && after.dir === before.dir && after.nfo === before.nfo && after.threads === before.threads, "每任务 subdir 不应改变全局默认设置：" + JSON.stringify(after));
    const defTask = await ctx.manager.create({ source: "builtin", id: "b" });
    check(defTask.dir === path.join(ctx.dir, "downloads", "Beta") && defTask.subdir === "downloads", "未传 subdir 的任务应落在默认 downloads：" + defTask.subdir + " / " + defTask.dir);
    await waitTask(ctx.manager, defTask.id);
    await waitLibrary(ctx.manager, defTask.id);
    const badValues = ["..", "../escape", "a/../../b", "/abs/path", "C:/abs/path", "\\\\server\\share", "media-library", "downloads/../..", "my-shows/../../x"];
    for (const bad of badValues) {
      await expectReject(ctx.manager.create({ source: "builtin", id: "a", title: "Bad", subdir: bad, mode: "episodes", episodes: [0] }), "BAD_INPUT", /保存位置/);
    }
    check(ctx.manager.list().tasks.length === 2, "非法 subdir 不得创建任务：" + JSON.stringify(ctx.manager.list().tasks.map((x) => x.id + ":" + x.subdir)));
    check(!fs.existsSync(path.resolve(ctx.dir, "..", "escape")) && !fs.existsSync(path.join(ctx.dir, "..", "escape")), "不得在 DATA_DIR 外创建逃逸目录");
    check(!fs.existsSync(path.join(ctx.dir, "media-library")), "不得在 media-library 下创建内容");
    const same = await ctx.manager.create({ source: "builtin", id: "same", mode: "episodes", episodes: [0], merge: false });
    await waitTask(ctx.manager, same.id);
    await waitLibrary(ctx.manager, same.id);
    const sameDir = path.join(ctx.dir, "downloads", "SameShow");
    check(same.dir === sameDir, "同剧首个任务应在 downloads/SameShow：" + same.dir);
    const countBefore = ctx.manager.list().tasks.length;
    await expectReject(ctx.manager.create({ source: "builtin", id: "same", subdir: "other-root", mode: "episodes", episodes: [1], merge: false }), "BAD_INPUT", /已有文件保存在|一剧一目录/);
    check(ctx.manager.list().tasks.length === countBefore, "已有同剧保存到别处时应拒绝，不创建新任务");
    check(!fs.existsSync(path.join(ctx.dir, "other-root", "SameShow")), "不得在 other-root 下为已有别处目录的剧再建目录");
    // 第二轮 review R2-4：被拒的 create 不得留下任何目录（连根目录/标记都不应创建）。
    check(!fs.existsSync(path.join(ctx.dir, "other-root")), "被拒绝的 other-root 不应留下目录或标记");
    const stillThere = fs.readdirSync(sameDir).filter((name) => !name.startsWith("."));
    check(stillThere.includes("001-E1.mp4") && stillThere.includes("tvshow.nfo"), "拒绝后原任务目录文件保持完整：" + JSON.stringify(stillThere));
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-5 合集 movie 布局：只留规范长视频+movie.nfo，NFO 元数据真实、本地海报 thumb、API merged 可播", async () => {
  const mergedPayload = Buffer.alloc(40, 0x66);
  const kit = makeSpawnKit({
    ffmpegFor: ({ n }) => ({ mode: "success", write: n === 1 ? mergedPayload : Buffer.alloc(20, 0x55), delayMs: 1 }),
    probeFor: ({ base }) => ({ codec: "h264", width: 1280, height: 720, duration: base.indexOf("P18Movie") === 0 ? 5 : 2 }),
  });
  const ctx = makeManager({
    catalog: catalogOf({
      film: {
        title: "P18Movie", desc: "乱世之中，她逆流而上 & <守护> 家国", tags: ["古装", "悬疑", "古装"], cover: "", finished: true,
        year: "2024", area: "中国大陆", rating: 8.5, actors: ["演员甲", "演员乙"], director: "导演丙", premiered: "2024-05-01",
        episodes: [{ id: "e1", name: "第一集" }, { id: "e2", name: "第二集" }],
      },
    }),
    provider: successProvider({ e1: mp4Data("EONE1"), e2: mp4Data("EONE2") }), kit,
  });
  try {
    await ctx.manager.ready;
    const created = await ctx.manager.create({ source: "builtin", id: "film", merge: true, threads: 2 });
    const task = await waitTask(ctx.manager, created.id);
    check(task.status === "done" && task.merged.status === "done", "合集任务应合并成功：" + JSON.stringify({ status: task.status, merged: task.merged, error: task.error }));
    const lib = await waitLibrary(ctx.manager, created.id);
    const taskDir = path.join(ctx.dir, "downloads", "P18Movie");
    check(lib.library.status === "done" && lib.library.mode === "movie" && lib.library.dir === taskDir && lib.library.file === "P18Movie.mp4", "library 应为 movie 布局指向任务目录里的规范长视频：" + JSON.stringify(lib.library));
    check(lib.merged.status === "done" && lib.merged.file === "/api/downloads/" + task.id + "/file", "publicTask.merged 应可播放：" + JSON.stringify(lib.merged));
    check(lib.episodes.length === 2 && lib.episodes.every((ep) => ep.status === "done" && ep.purged === true && ep.bytes === 0 && ep.file === ""), "合集后原始分集应 purged=true/bytes=0/无分集播放入口：" + JSON.stringify(lib.episodes));
    check(JSON.stringify(visible(taskDir)) === JSON.stringify(["P18Movie.mp4", "movie.nfo"]), "合集任务目录只留规范长视频+movie.nfo：" + JSON.stringify(visible(taskDir)));
    for (const gone of ["001-第一集.mp4", "002-第二集.mp4", "001-第一集.nfo", "002-第二集.nfo", "tvshow.nfo"]) {
      check(!fs.existsSync(path.join(taskDir, gone)), "合集后应清理旧分集文件/NFO：" + gone);
    }
    const dirs = listDirs(ctx.dir);
    check(JSON.stringify(dirs) === JSON.stringify(["downloads", "downloads/P18Movie"]), "DATA_DIR 下不应有 media-library/Season 等镜像目录：" + JSON.stringify(dirs));
    check(!fs.existsSync(path.join(ctx.dir, "media-library")), "不再创建 media-library");
    const movieBytes = fs.readFileSync(path.join(taskDir, "P18Movie.mp4"));
    check(movieBytes.equals(mergedPayload), "规范长视频应为合并输出字节");
    for (const name of ["P18Movie.mp4", "movie.nfo"]) {
      const st = fs.statSync(path.join(taskDir, name));
      check(st.isFile() && st.nlink === 1, name + " 应为普通文件且没有硬链接镜像（nlink=" + st.nlink + "）");
    }
    const served = await captureServe(ctx.manager, task.id, "merged");
    check(served.status === 200 && served.body.equals(mergedPayload), "GET /api/downloads/:id/file/merged 应返回规范长视频（" + served.status + "，" + served.body.length + " 字节）");
    const nfoBefore = fs.readFileSync(path.join(taskDir, "movie.nfo"), "utf8");
    for (const piece of [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', "<movie>", "<title>P18Movie</title>",
      "<plot>乱世之中，她逆流而上 &amp; &lt;守护&gt; 家国</plot>", "<genre>古装</genre>", "<genre>悬疑</genre>", "<year>2024</year>",
      "<premiered>2024-05-01</premiered>", "<rating>8.5</rating>", "<country>中国大陆</country>",
      "<actor><name>演员甲</name></actor>", "<actor><name>演员乙</name></actor>", "<director>导演丙</director>", "<lockdata>true</lockdata>", "</movie>",
    ]) {
      check(nfoBefore.includes(piece), "movie.nfo 应包含真实元数据 " + piece + "，实际：\n" + nfoBefore);
    }
    check(!nfoBefore.includes("<tvshow>") && !nfoBefore.includes("第一集") && !nfoBefore.includes("<thumb"), "movie.nfo 应是电影 NFO、plot 为短剧介绍而非集名、无海报时无 thumb：" + nfoBefore);
    check((nfoBefore.match(/<genre>古装<\/genre>/g) || []).length === 1, "重复标签应去重：\n" + nfoBefore);
    // 本地海报：放置受管文件名 poster.jpg 后手动重生成 NFO，应写出本地 thumb 且不覆盖海报
    const localPoster = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    fs.writeFileSync(path.join(taskDir, "poster.jpg"), localPoster);
    check((await existingPoster(taskDir)) === "poster.jpg", "existingPoster 应识别本地 poster.jpg");
    const regenerated = await ctx.manager.generateNfo(task.id);
    check(regenerated.library.status === "done" && regenerated.library.mode === "movie" && regenerated.library.file === "P18Movie.mp4", "手动重生成后 library 仍为 movie 布局：" + JSON.stringify(regenerated.library));
    const nfoAfter = fs.readFileSync(path.join(taskDir, "movie.nfo"), "utf8");
    check(nfoAfter.includes('<thumb aspect="poster">poster.jpg</thumb>'), "存在本地 poster.jpg 时 movie.nfo 应写本地 thumb：" + nfoAfter);
    check(nfoAfter.includes("<plot>乱世之中，她逆流而上 &amp; &lt;守护&gt; 家国</plot>"), "重生成后仍保留真实剧情");
    check(fs.readFileSync(path.join(taskDir, "poster.jpg")).equals(localPoster), "本地海报不应被改写");
    check(JSON.stringify(visible(taskDir)) === JSON.stringify(["P18Movie.mp4", "movie.nfo", "poster.jpg"]), "重生成后目录仍只有规范长视频/NFO/海报：" + JSON.stringify(visible(taskDir)));
    check(JSON.stringify(listDirs(ctx.dir)) === JSON.stringify(["downloads", "downloads/P18Movie"]), "重生成后仍无 media-library/Season 目录");
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-6 海报：获取失败/非法地址不报错不落盘，已有海报永不覆盖（外网不可依赖，magic 仅走代码路径）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p18-art-"));
  try {
    check((await fetchPoster({ dir, cover: "http://127.0.0.1:9/cover.jpg" })) === "", "回环地址被 safeFetch 的 SSRF 策略拒绝时应静默返回空串，不绕过安全策略");
    check(fs.readdirSync(dir).length === 0, "获取失败不得在目录留下 poster 或临时文件：" + JSON.stringify(fs.readdirSync(dir)));
    check((await fetchPoster({ dir, cover: "" })) === "", "空 cover 应返回空串");
    check((await fetchPoster({ dir, cover: "not-a-url" })) === "", "非 http/https 的 cover 应返回空串");
    check(fs.readdirSync(dir).length === 0, "非法 cover 不得落盘：" + JSON.stringify(fs.readdirSync(dir)));
    const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    fs.writeFileSync(path.join(dir, "poster.jpg"), posterBytes);
    check((await fetchPoster({ dir, cover: "http://127.0.0.1:9/cover.jpg" })) === "poster.jpg", "已有 poster.jpg 时应直接返回本地文件名，不再请求远端");
    check(fs.readFileSync(path.join(dir, "poster.jpg")).equals(posterBytes), "已有海报字节不得被覆盖");
    check(fs.readdirSync(dir).length === 1, "不应产生额外海报/临时文件：" + JSON.stringify(fs.readdirSync(dir)));
  } finally { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }).catch(() => {}); }
});

await scenario("P18-7 无合集 episodes 布局：保留全部原始分集 + tvshow.nfo + 每集同名 .nfo，无 movie.nfo", async () => {
  const e1 = mp4Data("SHOW1"), e2 = mp4Data("SHOW2"), e3 = mp4Data("SHOW3");
  const ctx = makeManager({
    catalog: catalogOf({
      show: {
        title: "P18Show", desc: "简介文字", tags: ["都市"], year: "2023", area: "中国大陆", rating: 9, actors: ["张三"], director: "李四", premiered: "2023-01-02", cover: "",
        episodes: [{ id: "e1", name: "开端" }, { id: "e2", name: "转折" }, { id: "e3", name: "终局" }],
      },
    }),
    provider: successProvider({ e1, e2, e3 }), kit: makeSpawnKit(),
  });
  try {
    await ctx.manager.ready;
    const created = await ctx.manager.create({ source: "builtin", id: "show", mode: "episodes", episodes: [0, 1], merge: false });
    const task = await waitTask(ctx.manager, created.id);
    check(task.status === "done", "分集任务应成功：" + JSON.stringify({ status: task.status, error: task.error, episodes: task.episodes }));
    const lib = await waitLibrary(ctx.manager, created.id);
    const taskDir = path.join(ctx.dir, "downloads", "P18Show");
    check(lib.dir === taskDir, "任务目录应为 downloads/P18Show：" + lib.dir);
    check(lib.merged.status !== "done" && lib.merged.file === "", "未合并任务不应有可播放合集：" + JSON.stringify(lib.merged));
    check(lib.library.status === "done" && lib.library.mode === "episodes" && lib.library.dir === taskDir && lib.library.file === "" && lib.library.episodes === 2, "library 应为 episodes 布局且无 movie file：" + JSON.stringify(lib.library));
    check(JSON.stringify(visible(taskDir)) === JSON.stringify(["001-开端.mp4", "001-开端.nfo", "002-转折.mp4", "002-转折.nfo", "tvshow.nfo"]), "目录应含 2 集原始 mp4 + 2 个同名 nfo + tvshow.nfo：" + JSON.stringify(visible(taskDir)));
    check(fs.readFileSync(path.join(taskDir, "001-开端.mp4")).equals(e1), "第 1 集原始视频字节应保留");
    check(fs.readFileSync(path.join(taskDir, "002-转折.mp4")).equals(e2), "第 2 集原始视频字节应保留");
    check(lib.episodes.every((ep) => ep.status === "done" && !ep.purged && ep.bytes === 16), "分集应 done 且未 purged：" + JSON.stringify(lib.episodes));
    const s0 = await captureServe(ctx.manager, lib.id, 0);
    const s1 = await captureServe(ctx.manager, lib.id, 1);
    check(s0.status === 200 && s0.body.equals(e1), "分集 0 应可播放（" + s0.status + "）");
    check(s1.status === 200 && s1.body.equals(e2), "分集 1 应可播放（" + s1.status + "）");
    const tv = fs.readFileSync(path.join(taskDir, "tvshow.nfo"), "utf8");
    for (const piece of [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', "<tvshow>", "<title>P18Show</title>", "<plot>简介文字</plot>", "<genre>都市</genre>",
      "<status>Ended</status>", "<year>2023</year>", "<premiered>2023-01-02</premiered>", "<rating>9</rating>", "<country>中国大陆</country>",
      "<actor><name>张三</name></actor>", "<director>李四</director>", "<lockdata>true</lockdata>", "</tvshow>",
    ]) check(tv.includes(piece), "tvshow.nfo 应包含 " + piece + "，实际：\n" + tv);
    check(!tv.includes("<thumb") && !tv.includes("<movie>"), "cover 为空时不应写 thumb，且 tvshow.nfo 不能是 movie：" + tv);
    const nfo1 = fs.readFileSync(path.join(taskDir, "001-开端.nfo"), "utf8");
    const nfo2 = fs.readFileSync(path.join(taskDir, "002-转折.nfo"), "utf8");
    for (const piece of ["<episodedetails>", "<title>开端</title>", "<showtitle>P18Show</showtitle>", "<season>1</season>", "<episode>1</episode>", "<lockdata>true</lockdata>", "</episodedetails>"]) check(nfo1.includes(piece), "001-开端.nfo 应包含 " + piece + "，实际：\n" + nfo1);
    for (const piece of ["<episodedetails>", "<title>转折</title>", "<showtitle>P18Show</showtitle>", "<season>1</season>", "<episode>2</episode>", "</episodedetails>"]) check(nfo2.includes(piece), "002-转折.nfo 应包含 " + piece + "，实际：\n" + nfo2);
    check(!fs.existsSync(path.join(taskDir, "movie.nfo")) && !fs.existsSync(path.join(ctx.dir, "media-library")), "无合集不应写 movie.nfo，也不应创建 media-library");
    check(!listDirs(ctx.dir).some((d) => /(^|\/)Season( |$)/i.test(d) || d.includes("media-library")), "不应出现 Season/media-library 镜像目录：" + JSON.stringify(listDirs(ctx.dir)));
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-8 同目录两任务无合集：各存自己分集；删一个只清自己的文件并重算 tvshow，删最后一个清目录", async () => {
  const e1 = mp4Data("DUO1"), e2 = mp4Data("DUO2");
  const ctx = makeManager({
    catalog: catalogOf({ duo: { title: "DuoShow", desc: "双集剧", tags: ["A"], year: "2022", episodes: [{ id: "e1", name: "甲" }, { id: "e2", name: "乙" }] } }),
    provider: successProvider({ e1, e2 }), kit: makeSpawnKit(),
  });
  try {
    await ctx.manager.ready;
    const t1 = await ctx.manager.create({ source: "builtin", id: "duo", mode: "episodes", episodes: [0], merge: false });
    const done1 = await waitTask(ctx.manager, t1.id);
    check(done1.status === "done", "任务 1 应完成：" + done1.error);
    const lib1 = await waitLibrary(ctx.manager, t1.id);
    const taskDir = path.join(ctx.dir, "downloads", "DuoShow");
    check(t1.dir === taskDir && lib1.library.mode === "episodes" && lib1.library.episodes === 1 && lib1.library.dir === taskDir, "任务 1 应为 episodes 1 集布局：" + JSON.stringify(lib1.library));
    const t2 = await ctx.manager.create({ source: "builtin", id: "duo", mode: "episodes", episodes: [1], merge: false });
    check(t2.id !== t1.id, "同剧追加分集任务应创建独立任务记录");
    check(t2.dir === taskDir, "同剧无合集任务应复用同一目录：" + t2.dir);
    const done2 = await waitTask(ctx.manager, t2.id);
    check(done2.status === "done", "任务 2 应完成：" + done2.error);
    const lib2 = await waitLibrary(ctx.manager, t2.id);
    check(lib2.library.mode === "episodes" && lib2.library.episodes === 2 && lib2.library.dir === taskDir, "同目录两任务应共见 2 集 episodes 布局：" + JSON.stringify(lib2.library));
    const both = ["001-甲.mp4", "001-甲.nfo", "002-乙.mp4", "002-乙.nfo", "tvshow.nfo"];
    check(JSON.stringify(visible(taskDir)) === JSON.stringify(both), "两任务各存自己分集与 NFO：" + JSON.stringify(visible(taskDir)));
    const tvBefore = fs.readFileSync(path.join(taskDir, "tvshow.nfo"), "utf8");
    check(tvBefore.includes("<title>DuoShow</title>") && tvBefore.includes("<year>2022</year>"), "tvshow.nfo 应含剧集元数据：\n" + tvBefore);
    const removed1 = await ctx.manager.remove(t1.id);
    check(removed1 && removed1.ok === true, "删除任务 1 应成功");
    check(!ctx.manager.list().tasks.some((item) => item.id === t1.id), "任务 1 记录应删除");
    const remainTask = await waitLibrary(ctx.manager, t2.id);
    check(remainTask.status === "done" && remainTask.library.status === "done" && remainTask.library.mode === "episodes" && remainTask.library.dir === taskDir && remainTask.library.episodes === 1, "删任务 1 后幸存任务应重算为 episodes 1 集：" + JSON.stringify(remainTask.library));
    check(JSON.stringify(visible(taskDir)) === JSON.stringify(["002-乙.mp4", "002-乙.nfo", "tvshow.nfo"]), "删任务 1 只清它自己的 001 文件，tvshow 重算保留：" + JSON.stringify(visible(taskDir)));
    check(!fs.existsSync(path.join(taskDir, "movie.nfo")), "无合集不应出现 movie.nfo");
    const served = await captureServe(ctx.manager, t2.id, 1);
    check(served.status === 200 && served.body.equals(e2), "幸存任务第 2 集仍应可播放（" + served.status + "，" + served.body.length + " 字节）");
    const removed2 = await ctx.manager.remove(t2.id);
    check(removed2 && removed2.ok === true, "删除最后一个任务应成功");
    check(ctx.manager.list().tasks.length === 0, "任务列表应为空");
    check(!fs.existsSync(taskDir), "删除最后一个任务应清掉任务目录：" + taskDir);
    check(!fs.existsSync(path.join(ctx.dir, "media-library")) && !listDirs(ctx.dir).some((d) => d.includes("media-library")), "不应残留 media-library");
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-9 有合集的同目录：后加任务共享 movie 布局；删合集所属任务转移所有权给幸存者并可播；删最后一个清目录", async () => {
  const mergedPayload = Buffer.alloc(24, 0x4d);
  const kit = makeSpawnKit({
    ffmpegFor: ({ n }) => ({ mode: "success", write: n === 1 ? mergedPayload : Buffer.alloc(16, 0x22), delayMs: 1 }),
    probeFor: ({ base }) => ({ codec: "h264", width: 1280, height: 720, duration: base.indexOf("MixShow") === 0 ? 4 : 2 }),
  });
  const ctx = makeManager({
    catalog: catalogOf({ mix: { title: "MixShow", desc: "合并剧", tags: ["剧情"], episodes: [{ id: "e1", name: "一" }, { id: "e2", name: "二" }] } }),
    provider: successProvider({ e1: mp4Data("MIX1"), e2: mp4Data("MIX2") }), kit,
  });
  try {
    await ctx.manager.ready;
    const t1 = await ctx.manager.create({ source: "builtin", id: "mix", merge: true });
    const done1 = await waitTask(ctx.manager, t1.id);
    check(done1.status === "done" && done1.merged.status === "done", "首个合集任务应合并成功：" + JSON.stringify({ status: done1.status, merged: done1.merged, error: done1.error }));
    const lib1 = await waitLibrary(ctx.manager, t1.id);
    const taskDir = path.join(ctx.dir, "downloads", "MixShow");
    const canonical = "MixShow.mp4";
    check(lib1.library.mode === "movie" && lib1.library.dir === taskDir && lib1.library.file === canonical, "首个任务 library 应为 movie/MixShow.mp4：" + JSON.stringify(lib1.library));
    check(JSON.stringify(visible(taskDir)) === JSON.stringify([canonical, "movie.nfo"]), "合集目录只留规范长视频+movie.nfo：" + JSON.stringify(visible(taskDir)));
    const t2 = await ctx.manager.create({ source: "builtin", id: "mix", mode: "episodes", episodes: [0], merge: false });
    check(t2.id !== t1.id && t2.dir === taskDir, "同剧追加任务应复用同一目录：" + t2.dir);
    const done2 = await waitTask(ctx.manager, t2.id);
    check(done2.status === "done", "追加任务应完成：" + JSON.stringify({ status: done2.status, error: done2.error, episodes: done2.episodes }));
    const lib2 = await waitLibrary(ctx.manager, t2.id);
    check(lib2.library.status === "done" && lib2.library.mode === "movie" && lib2.library.dir === taskDir && lib2.library.file === canonical, "同目录有合集时追加任务的 library 也应指向规范合集：" + JSON.stringify(lib2.library));
    check(lib2.episodes.length === 1 && lib2.episodes[0].purged === true && lib2.episodes[0].bytes === 0 && lib2.episodes[0].file === "", "有合集时追加任务的原始分集应被清理（purged/bytes=0/file=''）：" + JSON.stringify(lib2.episodes));
    check(JSON.stringify(visible(taskDir)) === JSON.stringify([canonical, "movie.nfo"]), "追加后目录仍只有一个规范长视频+movie.nfo，无分集 raw/nfo/tvshow：" + JSON.stringify(visible(taskDir)));
    const removed1 = await ctx.manager.remove(t1.id);
    check(removed1 && removed1.ok === true, "删除合集所属任务应成功");
    check(!ctx.manager.list().tasks.some((item) => item.id === t1.id), "原任务记录应删除");
    const after = await waitLibrary(ctx.manager, t2.id);
    check(after.status === "done" && after.library.status === "done" && after.library.mode === "movie" && after.library.dir === taskDir && after.library.file === canonical, "删归属任务后幸存者 library 仍为 movie 规范合集：" + JSON.stringify(after.library));
    check(after.merged.status === "done" && after.merged.bytes === mergedPayload.length && after.merged.file === "/api/downloads/" + t2.id + "/file", "规范合集所有权应转移给幸存任务并可播放：" + JSON.stringify(after.merged));
    check(JSON.stringify(visible(taskDir)) === JSON.stringify([canonical, "movie.nfo"]), "删归属任务后目录保留规范长视频+movie.nfo：" + JSON.stringify(visible(taskDir)));
    const bytesAfter = fs.readFileSync(path.join(taskDir, canonical));
    check(bytesAfter.equals(mergedPayload), "转移后规范长视频字节不变");
    check(fs.readFileSync(path.join(taskDir, "movie.nfo"), "utf8").includes("<title>MixShow</title>"), "movie.nfo 仍指向该剧");
    const served = await captureServe(ctx.manager, t2.id, "merged");
    check(served.status === 200 && served.body.equals(mergedPayload), "幸存任务 GET /file/merged 应可播放规范合集（" + served.status + "，" + served.body.length + " 字节）");
    const removed2 = await ctx.manager.remove(t2.id);
    check(removed2 && removed2.ok === true, "删除最后一个任务应成功");
    check(ctx.manager.list().tasks.length === 0, "任务列表应为空");
    check(!fs.existsSync(taskDir), "删除最后一个任务应清掉任务目录：" + taskDir);
    check(!fs.existsSync(path.join(ctx.dir, "media-library")) && !listDirs(ctx.dir).some((d) => d.includes("media-library")), "不应残留 media-library");
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-10 关闭重开：movie 唯一视频/NFO/library.file/共享播放保持；旧状态迁移", async () => {
  const mergedPayload = Buffer.alloc(36, 0x4b);
  const kit = makeSpawnKit({
    ffmpegFor: () => ({ mode: "success", write: mergedPayload, delayMs: 1 }),
    probeFor: ({ base }) => ({ codec: "h264", width: 1280, height: 720, duration: base.indexOf("KeepMovie") === 0 ? 4 : 2 }),
  });
  const defs = { keep: { title: "KeepMovie", desc: "持久化", tags: ["A"], year: "2021", episodes: [{ id: "e1", name: "一" }, { id: "e2", name: "二" }] } };
  const ctx1 = makeManager({ catalog: catalogOf(defs), provider: successProvider({ e1: mp4Data("KEEP1"), e2: mp4Data("KEEP2") }), kit });
  let dir = ctx1.dir;
  let id = "";
  let taskDir = "";
  let nfoText = "";
  try {
    await ctx1.manager.ready;
    const created = await ctx1.manager.create({ source: "builtin", id: "keep", merge: true, threads: 2 });
    id = created.id;
    taskDir = path.join(dir, "downloads", "KeepMovie");
    const done = await waitTask(ctx1.manager, created.id);
    check(done.status === "done" && done.merged.status === "done", "合集任务应完成：" + JSON.stringify({ status: done.status, merged: done.merged, error: done.error }));
    const lib = await waitLibrary(ctx1.manager, created.id);
    check(lib.library.status === "done" && lib.library.mode === "movie" && lib.library.dir === taskDir && lib.library.file === "KeepMovie.mp4", "首次运行应为 movie 布局：" + JSON.stringify(lib.library));
    check(JSON.stringify(visible(taskDir)) === JSON.stringify(["KeepMovie.mp4", "movie.nfo"]), "关闭前目录应为唯一长视频+movie.nfo：" + JSON.stringify(visible(taskDir)));
    nfoText = fs.readFileSync(path.join(taskDir, "movie.nfo"), "utf8");
    const stateFile = path.join(dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => {
      const t = (j.tasks || []).find((item) => item.id === id);
      return !!(t && t.status === "done" && t.library && t.library.status === "done" && t.library.mode === "movie" && t.library.dir === taskDir && t.library.file === "KeepMovie.mp4" && t.merged && t.merged.status === "done");
    });
    const ctx2 = makeManager({ catalog: catalogOf(defs), provider: successProvider({}), dataDir: dir, kit: makeSpawnKit() });
    try {
      await ctx2.manager.ready;
      const reopened = ctx2.manager.get(id);
      check(!!reopened, "重开后任务仍应存在");
      check(reopened.status === "done" && reopened.merged.status === "done" && reopened.merged.bytes === mergedPayload.length && reopened.merged.file === "/api/downloads/" + id + "/file", "重开后任务/合集状态应保持：" + JSON.stringify({ status: reopened.status, merged: reopened.merged }));
      check(reopened.library.status === "done" && reopened.library.mode === "movie" && reopened.library.dir === taskDir && reopened.library.file === "KeepMovie.mp4" && reopened.library.episodes === 2, "重开后 movie library 与 file 应保留：" + JSON.stringify(reopened.library));
      check(JSON.stringify(visible(taskDir)) === JSON.stringify(["KeepMovie.mp4", "movie.nfo"]), "重开后目录仍只有唯一长视频+movie.nfo：" + JSON.stringify(visible(taskDir)));
      check(fs.readFileSync(path.join(taskDir, "movie.nfo"), "utf8") === nfoText, "重开不应改写/丢失 movie.nfo");
      check(fs.readFileSync(path.join(taskDir, "KeepMovie.mp4")).equals(mergedPayload), "重开后规范长视频字节不变");
      const served = await captureServe(ctx2.manager, id, "merged");
      check(served.status === 200 && served.body.equals(mergedPayload), "重开后共享播放入口 /file/merged 仍可播放（" + served.status + "，" + served.body.length + " 字节）");
      check(ctx2.manager.list().tasks.length === 1, "重开后任务数应为 1");
      check(JSON.stringify(listDirs(dir)) === JSON.stringify(["downloads", "downloads/KeepMovie"]), "重开后不应产生 media-library/Season 等目录：" + JSON.stringify(listDirs(dir)));
    } finally { await cleanup(dir, ctx2.manager); }
  } catch (error) {
    await cleanup(dir, ctx1.manager);
    throw error;
  }
});

await scenario("P18-11 旧版状态迁移：mode=copy/旧镜像 dir 被整理为 task.dir movie 布局，旧 librarySeries 映射清除且不误删用户文件", async () => {
  const mergedPayload = Buffer.alloc(30, 0x4c);
  const kit = makeSpawnKit({
    ffmpegFor: () => ({ mode: "success", write: mergedPayload, delayMs: 1 }),
    probeFor: ({ base }) => ({ codec: "h264", width: 1280, height: 720, duration: base.indexOf("LegacyMovie") === 0 ? 4 : 2 }),
  });
  const defs = { legacy: { title: "LegacyMovie", desc: "旧任务", tags: ["旧"], year: "2020", episodes: [{ id: "e1", name: "一" }, { id: "e2", name: "二" }] } };
  const ctx1 = makeManager({ catalog: catalogOf(defs), provider: successProvider({ e1: mp4Data("LEG1"), e2: mp4Data("LEG2") }), kit });
  const dir = ctx1.dir;
  try {
    await ctx1.manager.ready;
    const created = await ctx1.manager.create({ source: "builtin", id: "legacy", merge: true });
    const done = await waitTask(ctx1.manager, created.id);
    check(done.status === "done" && done.merged.status === "done", "初始合集任务应完成：" + done.error);
    await waitLibrary(ctx1.manager, created.id);
    const taskDir = path.join(dir, "downloads", "LegacyMovie");
    const stateFile = path.join(dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => {
      const t = (j.tasks || []).find((item) => item.id === created.id);
      return !!(t && t.library && t.library.mode === "movie" && t.library.file === "LegacyMovie.mp4" && t.library.dir === taskDir);
    });
    await sleep(200);
    // 伪造旧版状态：library 指向 media-library 镜像、mode=copy（旧硬链/复制布局），并把旧分集与旧 NFO 放回任务目录
    const snapshot = await readJson(stateFile);
    const rawTask = (snapshot.tasks || []).find((item) => item.id === created.id);
    check(!!rawTask, "状态文件应含任务记录");
    rawTask.library = { status: "done", dir: path.join(dir, "media-library", "LegacyMovie"), episodes: 2, mode: "copy", file: "LegacyMovie.mp4", at: Date.now() - 1000 };
    rawTask.episodes[0].purged = false; rawTask.episodes[0].bytes = 9;
    rawTask.episodes[1].purged = false; rawTask.episodes[1].bytes = 9;
    rawTask.merged = { status: "done", file: "LegacyMovie.mp4", bytes: mergedPayload.length, error: "", mode: "copy" };
    snapshot.librarySeries = {
      "builtin|legacy": { folder: "OldMirrorGone", files: ["LegacyMovie.mp4"], tvshow: true },
      "other|forged": { folder: "SomeFolder", files: ["user-video.mp4"], tvshow: true },
    };
    fs.writeFileSync(path.join(taskDir, "001-一.mp4"), Buffer.from("old-raw-1"));
    fs.writeFileSync(path.join(taskDir, "002-二.mp4"), Buffer.from("old-raw-2"));
    fs.writeFileSync(path.join(taskDir, "001-一.nfo"), "old ep nfo");
    fs.writeFileSync(path.join(taskDir, "tvshow.nfo"), "old tvshow");
    // 用户自建旧媒体库内容（无本服务签名清单/归属标记）：即使被伪造映射指向也不能被删
    const someFolder = path.join(dir, "media-library", "SomeFolder");
    fs.mkdirSync(someFolder, { recursive: true });
    fs.writeFileSync(path.join(someFolder, "user-video.mp4"), Buffer.from("user-video-keep"));
    fs.writeFileSync(path.join(someFolder, "user.nfo"), "user-nfo-keep");
    const unsignedMirror = path.join(dir, "media-library", "LegacyMovie", "Season 01");
    fs.mkdirSync(unsignedMirror, { recursive: true });
    fs.writeFileSync(path.join(unsignedMirror, "001-一.mp4"), Buffer.from("unsigned-old-mirror"));
    fs.writeFileSync(stateFile, JSON.stringify(snapshot, null, 2));

    const ctx2 = makeManager({ catalog: catalogOf(defs), provider: successProvider({}), dataDir: dir, kit: makeSpawnKit() });
    try {
      await ctx2.manager.ready;
      const migrated = ctx2.manager.get(created.id);
      check(!!migrated, "旧任务重开后应保留");
      check(migrated.status === "done" && migrated.merged.status === "done" && migrated.merged.file === "/api/downloads/" + created.id + "/file", "旧任务合集状态应保留：" + JSON.stringify({ status: migrated.status, merged: migrated.merged }));
      check(migrated.library.status === "done" && migrated.library.mode === "movie" && migrated.library.dir === taskDir && migrated.library.file === "LegacyMovie.mp4" && migrated.library.episodes === 2, "旧 mode=copy/旧镜像 dir 应迁移为 task.dir 下 movie 布局：" + JSON.stringify(migrated.library));
      check(migrated.episodes.every((ep) => ep.status === "done" && ep.purged === true && ep.bytes === 0 && ep.file === ""), "旧分集 raw 应被清理并标记 purged：" + JSON.stringify(migrated.episodes));
      check(JSON.stringify(visible(taskDir)) === JSON.stringify(["LegacyMovie.mp4", "movie.nfo"]), "迁移后任务目录只留规范长视频+movie.nfo：" + JSON.stringify(visible(taskDir)));
      for (const gone of ["001-一.mp4", "002-二.mp4", "001-一.nfo", "tvshow.nfo"]) check(!fs.existsSync(path.join(taskDir, gone)), "旧布局残留应清理：" + gone);
      check(fs.readFileSync(path.join(taskDir, "LegacyMovie.mp4")).equals(mergedPayload), "迁移后规范长视频字节不变");
      const nfo = fs.readFileSync(path.join(taskDir, "movie.nfo"), "utf8");
      for (const piece of ["<movie>", "<title>LegacyMovie</title>", "<plot>旧任务</plot>", "<genre>旧</genre>", "<year>2020</year>", "<lockdata>true</lockdata>", "</movie>"]) check(nfo.includes(piece), "迁移后 movie.nfo 应含 " + piece + "，实际：\n" + nfo);
      check(!nfo.includes("<tvshow>"), "迁移后不应保留 tvshow 结构");
      check(fs.readFileSync(path.join(someFolder, "user-video.mp4"), "utf8") === "user-video-keep", "伪造 librarySeries 映射不得删除用户目录（无归属标记）里的文件");
      check(fs.readFileSync(path.join(someFolder, "user.nfo"), "utf8") === "user-nfo-keep", "伪造映射不得删除用户 NFO");
      check(fs.existsSync(path.join(unsignedMirror, "001-一.mp4")) && fs.readFileSync(path.join(unsignedMirror, "001-一.mp4"), "utf8") === "unsigned-old-mirror", "无签名清单的旧镜像内容不应当作受管文件删除");
      const served = await captureServe(ctx2.manager, created.id, "merged");
      check(served.status === 200 && served.body.equals(mergedPayload), "迁移后 /file/merged 仍可播放（" + served.status + "，" + served.body.length + " 字节）");
      await waitState(stateFile, (j) => {
        const t = (j.tasks || []).find((item) => item.id === created.id);
        const mappingGone = !j.librarySeries || !Object.prototype.hasOwnProperty.call(j.librarySeries, "builtin|legacy");
        return !!(mappingGone && t && t.library && t.library.mode === "movie" && t.library.dir === taskDir && t.library.file === "LegacyMovie.mp4");
      });
      const saved = await readJson(stateFile);
      check(!saved.librarySeries || !Object.prototype.hasOwnProperty.call(saved.librarySeries, "builtin|legacy"), "指向已不存在旧镜像的 librarySeries 映射应在迁移后从状态中清除：" + JSON.stringify(saved.librarySeries));
      check(ctx2.logs.some((line) => line.includes("downloads_library_recover_failed")), "伪造/无法核验归属的映射应被记日志拒绝清理，而不是静默删除：" + JSON.stringify(ctx2.logs));
    } finally { await cleanup(dir, ctx2.manager); }
  } catch (error) {
    await cleanup(dir, ctx1.manager);
    throw error;
  }
});

await scenario("P18-12 NFO 写失败不影响下载：library failed 且可手动重试恢复；完成后清空地图后 generateNfo 恢复", async () => {
  let signalEntered, releaseGate;
  const entered = new Promise((resolve) => { signalEntered = resolve; });
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let used = false;
  const data = mp4Data("BLK1");
  const provider = {
    async stream() {
      return {
        codec: "h264", channel: "test", total: data.length,
        async chunk(offset, end) {
          if (!used) { used = true; signalEntered(); await gate; }
          return data.subarray(offset, Math.min(data.length, end + 1));
        },
      };
    },
  };
  const ctx = makeManager({ catalog: catalogOf({ block: { title: "BlockNFO", desc: "阻塞", tags: ["测试"], episodes: [{ id: "e1", name: "唯一" }] } }), provider, kit: makeSpawnKit() });
  let released = false;
  const release = () => { if (!released) { released = true; releaseGate(); } };
  try {
    await ctx.manager.ready;
    const created = await ctx.manager.create({ source: "builtin", id: "block", merge: false });
    const taskDir = path.join(ctx.dir, "downloads", "BlockNFO");
    check(created.dir === taskDir, "任务目录应为 downloads/BlockNFO：" + created.dir);
    await Promise.race([entered, sleep(8000).then(() => { throw new Error("等待下载分块开始超时"); })]);
    // 真实 NFO 写入障碍：任务运行中在目标目录创建同名目录 tvshow.nfo（不是普通文件，writeTextAtomic 会拒绝且不破坏下载）
    await fsp.mkdir(path.join(taskDir, "tvshow.nfo"));
    release();
    const task = await waitTask(ctx.manager, created.id);
    check(task.status === "done", "NFO 写入障碍不应让下载失败：" + JSON.stringify({ status: task.status, error: task.error, episodes: task.episodes }));
    check(task.episodes[0].status === "done" && task.episodes[0].bytes === data.length, "分集应下载完成：" + JSON.stringify(task.episodes[0]));
    const rawPath = path.join(taskDir, "001-唯一.mp4");
    check(fs.readFileSync(rawPath).equals(data), "原始分集视频应完整保留");
    const failed = await waitLibrary(ctx.manager, created.id, ["failed"]);
    check(failed.library.status === "failed" && failed.library.dir === "" && failed.library.mode === "", "NFO 失败时 library 应标 failed 而非伪 done：" + JSON.stringify(failed.library));
    check(/生成下载目录 NFO\/封面或整理文件失败|NFO/.test(String(failed.library.error)), "library 失败原因应可读：" + failed.library.error);
    const blockerStat = fs.lstatSync(path.join(taskDir, "tvshow.nfo"));
    check(blockerStat.isDirectory(), "障碍目录应仍存在（写入失败不得破坏它）");
    check(!fs.existsSync(path.join(taskDir, "001-唯一.nfo")), "写入失败时不应有半成品分集 NFO");
    check(fs.readdirSync(taskDir).every((name) => !name.startsWith(".hg-nfo-")), "失败后不应留下临时 NFO 文件：" + JSON.stringify(fs.readdirSync(taskDir)));
    const firstError = await expectReject(ctx.manager.generateNfo(created.id), "DOWNLOAD_NFO_FAILED", /NFO|生成/);
    check(/生成 NFO|整理下载目录/.test(String(firstError.message)), "手动重试错误码/信息应明确：" + firstError.message);
    const afterManualFail = ctx.manager.get(created.id);
    check(afterManualFail.status === "done" && afterManualFail.library.status === "failed", "手动重试失败后下载仍 done，library 仍 failed：" + JSON.stringify({ status: afterManualFail.status, library: afterManualFail.library }));
    const stateFile = path.join(ctx.dir, "downloads", "tasks.json");
    await waitState(stateFile, (j) => {
      const t = (j.tasks || []).find((item) => item.id === created.id);
      return !!(t && t.status === "done" && t.library && t.library.status === "failed" && t.library.mode === "");
    });
    // 移除障碍后手动重试应恢复
    fs.rmdirSync(path.join(taskDir, "tvshow.nfo"));
    const retried = await ctx.manager.generateNfo(created.id);
    check(retried.library.status === "done" && retried.library.mode === "episodes" && retried.library.dir === taskDir && retried.library.episodes === 1, "移除障碍后手动重试应恢复 episodes 布局：" + JSON.stringify(retried.library));
    const tvStat = fs.lstatSync(path.join(taskDir, "tvshow.nfo"));
    check(tvStat.isFile(), "恢复后 tvshow.nfo 应为普通文件");
    const tv = fs.readFileSync(path.join(taskDir, "tvshow.nfo"), "utf8");
    for (const piece of ["<tvshow>", "<title>BlockNFO</title>", "<plot>阻塞</plot>", "<genre>测试</genre>", "</tvshow>"]) check(tv.includes(piece), "恢复后 tvshow.nfo 应包含 " + piece + "，实际：\n" + tv);
    const epNfo = fs.readFileSync(path.join(taskDir, "001-唯一.nfo"), "utf8");
    for (const piece of ["<episodedetails>", "<title>唯一</title>", "<showtitle>BlockNFO</showtitle>", "<episode>1</episode>", "</episodedetails>"]) check(epNfo.includes(piece), "恢复后分集 NFO 应包含 " + piece + "，实际：\n" + epNfo);
    check(fs.readFileSync(rawPath).equals(data), "恢复后原始分集视频仍完整不变");
    check(!fs.existsSync(path.join(taskDir, "movie.nfo")) && !fs.existsSync(path.join(ctx.dir, "media-library")), "恢复后不应出现 movie.nfo 或 media-library");
    await waitState(stateFile, (j) => {
      const t = (j.tasks || []).find((item) => item.id === created.id);
      return !!(t && t.library && t.library.status === "done" && t.library.mode === "episodes" && t.library.dir === taskDir);
    });
  } finally { release(); await cleanup(ctx.dir, ctx.manager); }
});

await scenario("P18-13 前端静态契约：弹窗 DOM、线程/保存位置提交、快捷下载线程、单目录与 mode 文案", async () => {
  const html = fs.readFileSync(path.join(APP_ROOT, "web", "index.html"), "utf8");
  const app = fs.readFileSync(path.join(APP_ROOT, "web", "app.js"), "utf8");
  for (const id of ["dlSaveWrap", "dlSaveSubdir", "dlThreadsWrap", "dlThreads", "dlNfoDir", "dlDirResolved", "dlDirHint"]) {
    check(html.includes('id="' + id + '"'), "index.html 应包含新增弹窗元素 id=" + id);
  }
  const selStart = html.indexOf('id="dlThreads"');
  const selEnd = html.indexOf("</select>", selStart);
  check(selStart >= 0 && selEnd > selStart, "index.html 应有 dlThreads 下拉框");
  const selectHtml = html.slice(selStart, selEnd);
  // 线程档位为完整整数 1–8（静态初始仍可默认选中 4）。
  for (let n = 1; n <= 8; n += 1) check(selectHtml.includes('<option value="' + n + '"'), "dlThreads 下拉框应含 value=\"" + n + "\" 档位，实际：\n" + selectHtml);
  check(/<option value="4" selected>/.test(selectHtml), "dlThreads 静态默认应选中 4");
  const defStart = html.indexOf('id="dlDefaultThreads"');
  const defEnd = html.indexOf("</select>", defStart);
  check(defStart >= 0 && defEnd > defStart, "index.html 应有 dlDefaultThreads 下拉框");
  const defHtml = html.slice(defStart, defEnd);
  for (let n = 1; n <= 8; n += 1) check(defHtml.includes('<option value="' + n + '"'), "dlDefaultThreads 下拉框应含 value=\"" + n + "\" 档位，实际：\n" + defHtml);
  check(/<option value="4" selected>/.test(defHtml), "dlDefaultThreads 静态默认应选中 4");
  for (const piece of [
    "body.threads = dlThreadsChoice();",
    "localStorage.setItem('hg_dl_threads'",
    "if (chosenSubdir) body.subdir = chosenSubdir;",
    "movie: '全集长视频', episodes: '分集保留'",
    "dlNfoModeText(lib.mode)",
    "if (t.dir && (!(lib.status === 'done' && lib.dir) || lib.dir !== t.dir))",
    "parts.push(t.threads + ' 线程')",
  ]) check(app.includes(piece), "app.js 应包含 " + piece);
  const qStart = app.indexOf("function quickDownloadEp(epIdx, node)");
  check(qStart >= 0, "app.js 应定义 quickDownloadEp");
  const qEnd = app.indexOf("\n  function ", qStart + 10);
  const quick = app.slice(qStart, qEnd > qStart ? qEnd : qStart + 2500);
  check(quick.includes("if (d.builtin !== false) { body.quality = dlQualityChoice(); body.threads = dlThreadsChoice(); }"), "快捷下载应仅对内置源带 threads=dlThreadsChoice()：\n" + quick.slice(0, 900));
  check(!/quickDownloadEp[\s\S]{0,900}body\.subdir/.test(quick), "快捷下载不应擅自带 subdir");
});

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
console.log("SUMMARY total=" + results.length + " pass=" + pass + " fail=" + fail);
for (const key of ENV_KEYS) {
  if (ENV_BACKUP[key] === undefined) delete process.env[key];
  else process.env[key] = ENV_BACKUP[key];
}
process.exitCode = fail ? 1 : 0;
