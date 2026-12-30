// P7 下载加固回归：第三方源下载限制、ffmpeg 超时/大小/磁盘余量、合并成品独立命名、tasks.json 路径篡改防护。
// 运行：node server/tests/p7-downloads-limits.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.resolve(HERE, '../downloads.mjs');
const { createDownloads } = await import(pathToFileURL(TARGET).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ENV_KEYS = [
  'DOWNLOAD_FFMPEG_TIMEOUT_MS', 'DOWNLOAD_MERGE_TIMEOUT_MS', 'DOWNLOAD_MAX_EPISODE_MB',
  'DOWNLOAD_MAX_MERGE_MB', 'DOWNLOAD_MIN_FREE_MB', 'DOWNLOAD_FFMPEG_POLL_MS',
];
const ENV_BACKUP = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
function setEnv(values) {
  for (const key of ENV_KEYS) {
    if (values && Object.prototype.hasOwnProperty.call(values, key)) process.env[key] = String(values[key]);
    else if (ENV_BACKUP[key] === undefined) delete process.env[key];
    else process.env[key] = ENV_BACKUP[key];
  }
}

const results = [];
async function scenario(name, fn) {
  const started = Date.now();
  setEnv(null);
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS ' + name + ' (' + (Date.now() - started) + 'ms)');
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log('FAIL ' + name + ': ' + String((error && error.stack) || error));
  } finally {
    setEnv(null);
  }
}
function check(cond, msg) { if (!cond) throw new Error(msg); }
async function expectReject(promise, pattern, code) {
  let error = null;
  try { await promise; } catch (caught) { error = caught; }
  check(!!error, '期望拒绝，实际成功');
  if (pattern) check(pattern.test(String(error.message || error)), '错误信息不匹配 ' + pattern + '：' + String(error.message || error));
  if (code) check(error.code === code, '错误码应为 ' + code + '，实际 ' + error.code);
  return error;
}
function mp4Data(tag) {
  const data = Buffer.alloc(16, 0x78);
  data.writeUInt32BE(16, 0);
  data.write('ftyp', 4, 'ascii');
  data.write(String(tag).slice(0, 8), 8, 'ascii');
  return data;
}
function successProvider(map = {}) {
  return {
    async stream(epId) {
      const data = map[epId] || mp4Data('EP' + epId);
      return {
        codec: 'h264', channel: 'test', total: data.length,
        async chunk(offset, end) { return data.subarray(offset, Math.min(data.length, end + 1)); },
      };
    },
  };
}
function catalogOf(defs) {
  return {
    async detail(source, seriesId) {
      const def = defs[seriesId];
      if (!def) throw new Error('未知测试剧集 ' + seriesId);
      return {
        source, seriesId, title: def.title || seriesId, cover: '', finished: true, builtin: def.builtin !== false,
        episodes: (def.episodes || []).map((item, index) =>
          typeof item === 'string' ? { id: item, name: 'E' + (index + 1) } : { id: item.id, name: item.name || 'E' + (index + 1) }
        ),
      };
    },
    async play() { throw new Error('意外调用 play'); },
  };
}
function thirdPartyCatalog(map) {
  return {
    async detail(source, seriesId) {
      if (!map[seriesId]) throw new Error('未知第三方测试剧 ' + seriesId);
      return { source, seriesId, title: map[seriesId].title || seriesId, cover: '', finished: true, builtin: false, episodes: [{ id: 'ep-' + seriesId, name: 'E1' }] };
    },
    async play(source, opts) {
      const key = String(opts.id).replace(/^ep-/, '');
      if (!map[key]) throw new Error('未知第三方分集 ' + opts.id);
      return map[key].play;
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
    this.killSignals = [];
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
    this.emit('close', code, signal);
  }
  _begin() {
    if (this.closed) return;
    const spec = this.spec;
    if (spec.onSpawn) spec.onSpawn(this);
    if (spec.mode === 'hang') return;
    if (spec.mode === 'fail') {
      this._timer(() => { if (!this.closed) { if (spec.stderr) this.stderr.emit('data', Buffer.from(spec.stderr)); this._close(spec.code ?? 1, null); } }, spec.delayMs ?? 1);
      return;
    }
    this._timer(() => {
      if (this.closed) return;
      if (spec.write) {
        try { fs.writeFileSync(spec.outPath, spec.write); } catch (error) { this.emit('error', error); this._close(-1, null); return; }
      }
      if (spec.stdout) this.stdout.emit('data', Buffer.from(spec.stdout));
      this._close(0, null);
    }, spec.delayMs ?? 1);
  }
  kill(signal = 'SIGTERM') {
    this.killSignals.push(signal);
    if (this.closed || this.killed) return true;
    this.killed = true;
    this._timer(() => { if (!this.closed) this._close(null, signal || 'SIGTERM'); }, this.spec.killDelayMs ?? 1);
    return true;
  }
}

function makeSpawnKit(opts = {}) {
  const ffmpegCalls = [];
  const probeCalls = [];
  function spawn(cmd, args) {
    const base = path.basename(String(args[args.length - 1] || ''));
    const isProbe = args.some((arg) => String(arg).includes('-show_entries')) || /ffprobe(\.exe)?$/i.test(path.basename(String(cmd)));
    if (isProbe) {
      const entry = { cmd: String(cmd), args: [...args], base };
      probeCalls.push(entry);
      const meta = (opts.probeFor && opts.probeFor({ base, args })) || { codec: 'h264', width: 640, height: 360, duration: 2 };
      const payload = JSON.stringify({ streams: [{ codec_type: 'video', codec_name: meta.codec || 'h264', width: meta.width ?? 640, height: meta.height ?? 360 }], format: { duration: String(meta.duration ?? 2), size: String(meta.size ?? 16) } });
      return new FakeChild({ mode: 'success', stdout: payload, delayMs: 1 });
    }
    const n = ffmpegCalls.length + 1;
    const outPath = args[args.length - 1];
    const entry = { cmd: String(cmd), args: [...args], n, outPath, child: null };
    ffmpegCalls.push(entry);
    const spec = (opts.ffmpegFor && opts.ffmpegFor({ cmd: String(cmd), args, n, outPath })) || { mode: 'success', write: Buffer.alloc(32), delayMs: 1 };
    const child = new FakeChild({ ...spec, outPath, onSpawn: (instance) => { entry.child = instance; if (spec.onSpawn) spec.onSpawn(instance); } });
    entry.child = child;
    return child;
  }
  return { spawn, ffmpegCalls, probeCalls };
}

function makeManager({ catalog, provider, dataDir, kit, token = '', selfBase = 'http://127.0.0.1:9' }) {
  let dir = dataDir;
  const ownDir = !dir;
  if (ownDir) dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p7-dl-'));
  const logs = [];
  const manager = createDownloads({
    catalog, provider, dataDir: dir, ffmpeg: 'ffmpeg', selfBase, token, concurrency: 1,
    log: (...args) => logs.push(args.map(String).join(' ')),
    spawn: kit ? kit.spawn : undefined,
  });
  return { manager, dir, logs };
}
async function waitFinal(manager, id, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = manager.get(id);
    if (!['queued', 'running', 'merging'].includes(task.status)) return task;
    if (Date.now() >= deadline) throw new Error('等待任务结束超时 ' + id + ' status=' + task.status);
    await sleep(10);
  }
}
async function cleanup(dir, manager) {
  try { await manager.ready; } catch {}
  for (let i = 0; i < 40 && manager && manager.active() > 0; i += 1) await sleep(25);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }).catch(() => {});
}
class CaptureWritable extends Writable {
  constructor() { super(); this.chunks = []; this.statusCode = 0; this.headers = {}; }
  _write(chunk, _enc, cb) { this.chunks.push(Buffer.from(chunk)); cb(); }
  writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; }
}
async function captureServe(manager, id, index) {
  const res = new CaptureWritable();
  const ended = new Promise((resolve, reject) => { res.on('finish', resolve); res.on('error', reject); });
  await manager.serveFile({ method: 'GET', headers: {} }, res, id, index);
  await ended;
  return { status: res.statusCode, body: Buffer.concat(res.chunks) };
}

// ---------------------------------------------------------------------------
await scenario('P7-DL-1 第三方源只允许本站媒体代理地址，拒绝外部/本地协议且不泄露 at 令牌', async () => {
  const kit = makeSpawnKit();
  const map = {
    abs: { play: { type: 'mp4', url: 'https://evil.example/video.mp4' } },
    trick: { play: { type: 'mp4', url: 'http://127.0.0.1:9.evil.example/x.mp4' } },
    local: { play: { type: 'mp4', url: 'file:///C:/Windows/win.ini' } },
    proto: { play: { type: 'hls', url: 'concat:/etc/passwd' } },
    ok: { play: { type: 'mp4', url: '/api/media?u=https%3A%2F%2Fcdn.example%2Fv.mp4' } },
  };
  const ctx = makeManager({ catalog: thirdPartyCatalog(map), provider: successProvider(), kit, token: 'SECRET-TOKEN', selfBase: 'http://127.0.0.1:9' });
  try {
    await ctx.manager.ready;
    for (const id of ['abs', 'trick', 'local', 'proto']) {
      const created = await ctx.manager.create({ source: 'third', id });
      const task = await waitFinal(ctx.manager, created.id);
      check(task.status === 'failed', id + ' 应失败，实际 ' + task.status);
      check(/本站媒体代理/.test(task.episodes[0].error), id + ' 错误信息应提示仅允许本站代理：' + task.episodes[0].error);
      check(!String(task.error).includes('SECRET-TOKEN') && !String(task.episodes[0].error).includes('SECRET-TOKEN'), id + ' 错误信息不得包含令牌');
    }
    check(kit.ffmpegCalls.length === 0, '被拒绝的地址不得启动 ffmpeg，实际调用 ' + kit.ffmpegCalls.length + ' 次');
    const created = await ctx.manager.create({ source: 'third', id: 'ok' });
    const task = await waitFinal(ctx.manager, created.id);
    check(task.status === 'done' && task.episodes[0].status === 'done', '合法代理地址应下载成功：' + JSON.stringify(task));
    check(kit.ffmpegCalls.length === 1, '应只有一次 ffmpeg 调用，实际 ' + kit.ffmpegCalls.length);
    const args = kit.ffmpegCalls[0].args;
    const i = args.indexOf('-protocol_whitelist');
    check(i >= 0 && args[i + 1] === 'http,https,tls,tcp,crypto' && args[i + 2] === '-i', 'ffmpeg 应带协议白名单再 -i：' + JSON.stringify(args));
    const url = args[i + 3];
    check(url.startsWith('http://127.0.0.1:9/api/media?u=') && url.includes('at=SECRET-TOKEN'), '合法代理地址应拼 selfBase 并带本站令牌：' + url);
    check(!args.includes('https://evil.example/video.mp4'), '不得把外部地址交给 ffmpeg');
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario('P7-DL-2 ffmpeg 挂死时按超时 SIGKILL 并清理临时文件', async () => {
  setEnv({ DOWNLOAD_FFMPEG_TIMEOUT_MS: 150, DOWNLOAD_FFMPEG_POLL_MS: 50 });
  const kit = makeSpawnKit({
    ffmpegFor: ({ outPath }) => ({ mode: 'hang', onSpawn: () => fs.writeFileSync(outPath, Buffer.alloc(16)) }),
  });
  const map = { hang: { play: { type: 'mp4', url: '/api/media?u=x' } } };
  const ctx = makeManager({ catalog: thirdPartyCatalog(map), provider: successProvider(), kit });
  try {
    await ctx.manager.ready;
    const created = await ctx.manager.create({ source: 'third', id: 'hang' });
    const started = Date.now();
    const task = await waitFinal(ctx.manager, created.id, 6000);
    check(task.status === 'failed', '应失败，实际 ' + task.status);
    check(/第三方源下载超时/.test(task.episodes[0].error), '错误应包含超时：' + task.episodes[0].error);
    check(kit.ffmpegCalls.length === 1, '应启动一次 ffmpeg');
    const call = kit.ffmpegCalls[0];
    check(call.child.killSignals.includes('SIGKILL'), '超时应 SIGKILL：' + JSON.stringify(call.child.killSignals));
    check(!fs.existsSync(call.outPath), '超时后临时分片必须清理：' + call.outPath);
    check(Date.now() - started < 4000, '超时应在配置时限附近生效，不应等默认 30 分钟');
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario('P7-DL-3 单集输出超过大小上限时中止并清理临时文件', async () => {
  setEnv({ DOWNLOAD_MAX_EPISODE_MB: 0.004, DOWNLOAD_FFMPEG_POLL_MS: 50 });
  const kit = makeSpawnKit({
    ffmpegFor: ({ outPath }) => ({ mode: 'hang', onSpawn: () => fs.writeFileSync(outPath, Buffer.alloc(8192)) }),
  });
  const map = { big: { play: { type: 'mp4', url: '/api/media?u=x' } } };
  const ctx = makeManager({ catalog: thirdPartyCatalog(map), provider: successProvider(), kit });
  try {
    await ctx.manager.ready;
    const created = await ctx.manager.create({ source: 'third', id: 'big' });
    const task = await waitFinal(ctx.manager, created.id, 6000);
    check(task.status === 'failed', '应失败，实际 ' + task.status);
    check(/超过大小上限/.test(task.episodes[0].error), '错误应包含大小上限：' + task.episodes[0].error);
    const call = kit.ffmpegCalls[0];
    check(call && call.child.killSignals.includes('SIGKILL'), '超限应 SIGKILL');
    check(!fs.existsSync(call.outPath), '超限后临时分片必须清理');
    check(!fs.readdirSync(ctx.dir, { recursive: true }).some((name) => String(name).endsWith('.part.mp4')), '不得残留 .part.mp4');
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario('P7-DL-4 磁盘余量不足：下载不启动 ffmpeg，合并不执行且保留每集文件', async () => {
  setEnv({ DOWNLOAD_MIN_FREE_MB: 1000000000 });
  const kit = makeSpawnKit();
  const provider = successProvider({ e1: mp4Data('EONE'), e2: mp4Data('ETWO') });
  const catalog = catalogOf({ jsone: { title: '第三方余量', builtin: false, episodes: ['e1'] }, space: { title: '空间不足剧', episodes: ['e1', 'e2'] } });
  // 第三方剧的 play 由 wrapper 提供。
  const playCatalog = thirdPartyCatalog({ jsone: { title: '第三方余量', play: { type: 'mp4', url: '/api/media?u=x' } } });
  const combined = {
    detail: async (source, seriesId) => (seriesId === 'jsone' ? playCatalog.detail(source, seriesId) : catalog.detail(source, seriesId)),
    play: (source, opts) => playCatalog.play(source, opts),
  };
  const ctx = makeManager({ catalog: combined, provider, kit });
  try {
    await ctx.manager.ready;
    const js = await ctx.manager.create({ source: 'third', id: 'jsone' });
    const jsTask = await waitFinal(ctx.manager, js.id);
    check(jsTask.status === 'failed', '第三方下载应失败，实际 ' + jsTask.status);
    check(/剩余空间不足/.test(jsTask.episodes[0].error), '应提示剩余空间不足：' + jsTask.episodes[0].error);
    check(kit.ffmpegCalls.length === 0, '余量不足不得启动 ffmpeg，实际 ' + kit.ffmpegCalls.length);
    const created = await ctx.manager.create({ source: 'builtin', id: 'space', merge: true });
    const task = await waitFinal(ctx.manager, created.id);
    check(task.status === 'done', '分集应已完成，实际 ' + task.status + ' ' + task.error);
    check(task.episodes.every((ep) => ep.status === 'done'), '每集都应保留 done：' + JSON.stringify(task.episodes.map((ep) => ep.status)));
    check(task.merged.status === 'failed', '合并应失败，实际 ' + task.merged.status);
    check(/磁盘剩余空间不足，无法合并/.test(task.merged.error), '合并错误应提示磁盘不足：' + task.merged.error);
    check(/磁盘剩余空间不足，无法合并/.test(task.error), '任务 error 应汇总合并失败：' + task.error);
    check(kit.ffmpegCalls.length === 0, '合并不应启动 ffmpeg，实际 ' + kit.ffmpegCalls.length);
    const taskDir = path.join(ctx.dir, 'downloads', '空间不足剧');
    check(fs.existsSync(path.join(taskDir, '001-E1.mp4')) && fs.existsSync(path.join(taskDir, '002-E2.mp4')), '每集文件应保留');
    check(!fs.readdirSync(taskDir).some((name) => name.endsWith('.part.mp4') || name.endsWith('.txt')), '不应残留合并临时文件：' + JSON.stringify(fs.readdirSync(taskDir)));
  } finally { await cleanup(ctx.dir, ctx.manager); }
});

await scenario('P7-DL-5 合并成品不覆盖同名分集或同剧其它任务已有成品', async () => {
  // A：剧名恰好等于第一集文件名（去掉 .mp4），旧逻辑会写出 001-E1.mp4 覆盖分集。
  const kitA = makeSpawnKit({ probeFor: ({ base }) => ({ codec: 'h264', width: 640, height: 360, duration: base.includes('-merged-') ? 4 : 2 }) });
  const providerA = successProvider({ e1: mp4Data('EONE'), e2: mp4Data('ETWO') });
  const ctxA = makeManager({ catalog: catalogOf({ coll: { title: '001-E1', episodes: ['e1', 'e2'] } }), provider: providerA, kit: kitA });
  try {
    await ctxA.manager.ready;
    const created = await ctxA.manager.create({ source: 'builtin', id: 'coll', merge: true });
    const task = await waitFinal(ctxA.manager, created.id);
    check(task.status === 'done' && task.merged.status === 'done', '合并应成功：' + JSON.stringify({ status: task.status, merged: task.merged, error: task.error }));
    const taskDir = path.join(ctxA.dir, 'downloads', '001-E1');
    const mergedName = path.basename(fs.readdirSync(taskDir).find((name) => name.includes('-merged-')) || '');
    check(!!mergedName && mergedName.includes(task.id), '冲突时合并成品应使用带 task id 的独立文件名：' + JSON.stringify(fs.readdirSync(taskDir)));
    check(fs.readFileSync(path.join(taskDir, '001-E1.mp4')).equals(mp4Data('EONE')), '第一集文件不得被合并成品覆盖');
    check(fs.readFileSync(path.join(taskDir, mergedName)).length === 32, '合并成品应存在且为 ffmpeg 输出');
    const served = await captureServe(ctxA.manager, task.id, 'merged');
    check(served.status === 200 && served.body.length === 32, '合并成品应可通过 /file 提供');
  } finally { await cleanup(ctxA.dir, ctxA.manager); }

  // B：同一部剧先后两个任务共用目录，第二个任务的合并成品不得覆盖第一个任务的长视频。
  const kitB = makeSpawnKit({
    ffmpegFor: ({ n }) => ({ mode: 'success', write: Buffer.alloc(32, n === 1 ? 0x41 : 0x42), delayMs: 1 }),
    probeFor: ({ base }) => ({ codec: 'h264', width: 640, height: 360, duration: base.includes('-merged-') || base === 'SameTitle.mp4' ? 4 : 2 }),
  });
  const providerB = successProvider({ e1: mp4Data('EONE'), e2: mp4Data('ETWO') });
  const ctxB = makeManager({ catalog: catalogOf({ same: { title: 'SameTitle', episodes: ['e1', 'e2'] } }), provider: providerB, kit: kitB });
  try {
    await ctxB.manager.ready;
    const first = await ctxB.manager.create({ source: 'builtin', id: 'same', merge: true });
    const firstTask = await waitFinal(ctxB.manager, first.id);
    check(firstTask.merged.status === 'done', '第一个任务合并应成功：' + JSON.stringify(firstTask.merged) + ' ' + firstTask.error);
    const taskDir = path.join(ctxB.dir, 'downloads', 'SameTitle');
    check(fs.existsSync(path.join(taskDir, 'SameTitle.mp4')), '无冲突时沿用 剧名.mp4：' + JSON.stringify(fs.readdirSync(taskDir)));
    const firstBytes = fs.readFileSync(path.join(taskDir, 'SameTitle.mp4'));
    check(firstBytes[0] === 0x41, '第一个成品应为 A 内容');
    const second = await ctxB.manager.create({ source: 'builtin', id: 'same', merge: true });
    check(second.id !== firstTask.id, '已完成后再 create 应生成新任务');
    const secondTask = await waitFinal(ctxB.manager, second.id);
    check(secondTask.merged.status === 'done', '第二个任务合并应成功：' + JSON.stringify(secondTask.merged) + ' ' + secondTask.error);
    const names = fs.readdirSync(taskDir);
    const secondMerged = names.find((name) => name.includes('-merged-') && name.includes(second.id));
    check(!!secondMerged, '第二个任务的成品应带独立文件名：' + JSON.stringify(names));
    check(fs.readFileSync(path.join(taskDir, 'SameTitle.mp4')).equals(firstBytes), '第一个任务的成品不得被第二个任务覆盖');
    check(fs.readFileSync(path.join(taskDir, secondMerged))[0] === 0x42, '第二个成品内容应为 B');
    const servedFirst = await captureServe(ctxB.manager, firstTask.id, 'merged');
    check(servedFirst.status === 200 && servedFirst.body[0] === 0x41, '第一个任务仍应读到自己的成品');
    const servedSecond = await captureServe(ctxB.manager, secondTask.id, 'merged');
    check(servedSecond.status === 200 && servedSecond.body[0] === 0x42, '第二个任务应读到自己的成品');
  } finally { await cleanup(ctxB.dir, ctxB.manager); }
});

await scenario('P7-DL-6 tasks.json 篡改的目录/文件名被跳过或拒绝，不读不删 DATA_DIR 之外文件', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p7-tamper-'));
  const dataDir = path.join(base, 'data');
  const outsideDir = path.join(base, 'outside');
  const stateDir = path.join(dataDir, 'downloads');
  const legitDir = path.join(stateDir, 'legit');
  fs.mkdirSync(legitDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'secret.mp4'), 'SECRET-OUTSIDE');
  const okBytes = Buffer.from('OK-CONTENT-12345');
  fs.writeFileSync(path.join(legitDir, '001-ok.mp4'), okBytes);
  // 当前版状态自带受信根与任务目录归属标记；本用例验证的是合法任务内的文件名/合并路径篡改，不是旧版迁移。
  fs.writeFileSync(path.join(stateDir, '.hongguo-downloads-root'), 'hongguo-web managed downloads root v2\n');
  fs.writeFileSync(path.join(legitDir, '.hongguo-download-owner'), 'hongguo-web managed download directory v1\n');
  const baseTask = (id, dir, extra = {}) => ({
    id, source: 'builtin', seriesId: 's-' + id, title: 'Tampered', dir, status: 'done', builtin: true, quality: 'auto',
    merge: false, error: '', cover: '', finished: true, createdAt: 1, updatedAt: 1,
    episodes: [{ index: 0, epId: 'e0', name: 'E1', file: '001-ok.mp4', status: 'done', bytes: okBytes.length, total: okBytes.length, error: '' }],
    merged: { status: 'none', file: '', bytes: 0, error: '' }, ...extra,
  });
  const tampered = {
    version: 2,
    downloadRoots: [stateDir],
    tasks: [
      baseTask('dl-tamper-aaaaaa', outsideDir),
      baseTask('dl-tamper-bbbbbb', dataDir),
      baseTask('dl-tamper-cccccc', stateDir),
      baseTask('dl-tamper-dddddd', path.join(legitDir, '..')),
      baseTask('dl-tamper-eeeeee', path.join(dataDir, '..', 'outside')),
      baseTask('dl-tamper-ffffff', path.join(legitDir, '..', '..', '..', 'outside')),
      baseTask('dl-tamper-111111', legitDir, {
        merge: true,
        episodes: [
          { index: 0, epId: 'e0', name: 'E1', file: '../../../outside/secret.mp4', status: 'done', bytes: 14, total: 14, error: '' },
          { index: 1, epId: 'e1', name: 'E2', file: '001-ok.mp4', status: 'done', bytes: okBytes.length, total: okBytes.length, error: '' },
          { index: 2, epId: 'e2', name: 'E3', file: '..\\evil.mp4', status: 'pending', bytes: 0, total: 0, error: '' },
          { index: 3, epId: 'e3', name: 'E4', file: 'sub/dir.mp4', status: 'done', bytes: 5, total: 5, error: '' },
          { index: 4, epId: 'e4', name: 'E5', file: '..', status: 'done', bytes: 5, total: 5, error: '' },
        ],
        merged: { status: 'done', file: '../../../outside/secret.mp4', bytes: 14, error: '' },
      }),
    ],
  };
  fs.writeFileSync(path.join(stateDir, 'tasks.json'), JSON.stringify(tampered));
  const kit = makeSpawnKit();
  const ctx = makeManager({ catalog: catalogOf({}), provider: successProvider(), kit, dataDir });
  try {
    await ctx.manager.ready;
    const listed = ctx.manager.list().tasks;
    check(listed.length === 1 && listed[0].id === 'dl-tamper-111111', '只应保留目录合法的任务：' + JSON.stringify(listed.map((t) => t.id)));
    check(ctx.logs.some((line) => line.includes('downloads_state_task_skipped') && line.includes('dl-tamper-aaaaaa')), '越界任务目录应记录 skipped 日志');
    const task = ctx.manager.get('dl-tamper-111111');
    check(task.episodes[0].status === 'failed' && /路径不合法/.test(task.episodes[0].error), '越界分集文件应被忽略：' + JSON.stringify(task.episodes[0]));
    check(task.episodes[1].status === 'done', '合法分集应保留');
    check(task.episodes[2].status === 'pending' && task.episodes[2].file === '', 'pending 条目对外不暴露文件：' + JSON.stringify(task.episodes[2]));
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'tasks.json'), 'utf8')).tasks.find((t) => t.id === 'dl-tamper-111111');
    check(persisted && persisted.episodes[2].file === '003-E3.mp4', 'pending 非法文件名应重建为纯文件名：' + JSON.stringify(persisted && persisted.episodes[2]));
    check(persisted.episodes[0].file === '' && persisted.episodes[3].file === '' && persisted.merged.file === '', '非法文件名不应原样回写到 tasks.json');
    check(task.episodes[3].status === 'failed' && task.episodes[3].file === '', '含子目录的已完成条目应标失败并清空文件：' + JSON.stringify(task.episodes[3]));
    check(task.episodes[4].status === 'failed' && task.episodes[4].file === '', '.. 文件名应标失败：' + JSON.stringify(task.episodes[4]));
    check(task.merged.status === 'failed' && task.merged.file === '' && /路径不合法/.test(task.merged.error), '越界合并文件应被忽略：' + JSON.stringify(task.merged));
    const served = await captureServe(ctx.manager, task.id, 1);
    check(served.status === 200 && served.body.equals(okBytes), '合法分集仍可读取');
    for (const index of [0, 3, 4, 'merged']) {
      await expectReject(ctx.manager.serveFile({ method: 'GET', headers: {} }, new CaptureWritable(), task.id, index), null, 'NOT_FOUND');
    }
    // 非法目录的任务不进入列表，也无法被 remove/serveFile 命中。
    await expectReject(ctx.manager.serveFile({ method: 'GET', headers: {} }, new CaptureWritable(), 'dl-tamper-aaaaaa', 0), null, 'NOT_FOUND');
    await expectReject(ctx.manager.remove('dl-tamper-aaaaaa'), null, 'NOT_FOUND');
    const removed = await ctx.manager.remove(task.id);
    check(removed.ok === true, '合法任务应可删除');
    check(!fs.existsSync(legitDir), '合法任务目录应被删除');
    check(fs.existsSync(path.join(outsideDir, 'secret.mp4')) && fs.readFileSync(path.join(outsideDir, 'secret.mp4'), 'utf8') === 'SECRET-OUTSIDE', 'DATA_DIR 之外的文件不得被删除或改动');
    const stateAfter = JSON.parse(fs.readFileSync(path.join(stateDir, 'tasks.json'), 'utf8'));
    check(Array.isArray(stateAfter.tasks) && stateAfter.tasks.length === 0, 'tasks.json 应仍然存在且已持久化空列表');
  } finally { await cleanup(ctx.dir, ctx.manager); await fsp.rm(base, { recursive: true, force: true }).catch(() => {}); }
});

const failed = results.filter((r) => !r.ok);
console.log(results.length - failed.length + '/' + results.length + ' scenarios');
if (failed.length) process.exitCode = 1;
