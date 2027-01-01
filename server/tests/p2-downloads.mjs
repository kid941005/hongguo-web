import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = process.env.DOWNLOADS_MODULE
  ? path.resolve(process.env.DOWNLOADS_MODULE)
  : path.resolve(HERE, '../downloads.mjs');
const { createDownloads } = await import(pathToFileURL(TARGET).href);
const CHUNK = 4 * 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const escapeRegExp = (text) => String(text).replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitUntil(fn, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() >= deadline) throw new Error('等待超时：' + label);
    await sleep(5);
  }
}
async function expectReject(promise, pattern, code) {
  let error = null;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  check(!!error, '期望 promise 拒绝，实际成功');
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
        codec: 'h264',
        channel: 'test',
        total: data.length,
        async chunk(offset, end) {
          return data.subarray(offset, Math.min(data.length, end + 1));
        },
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
        source,
        seriesId,
        title: def.title || seriesId,
        cover: '',
        finished: true,
        builtin: def.builtin !== false,
        episodes: (def.episodes || []).map((item, index) =>
          typeof item === 'string' ? { id: item, name: 'E' + (index + 1) } : { id: item.id, name: item.name || 'E' + (index + 1) }
        ),
      };
    },
    async play() {
      throw new Error('意外调用 play');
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
    this.spawnedAt = Date.now();
    this.closedAt = 0;
    queueMicrotask(() => this._begin());
  }
  _timer(fn, ms) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, Math.max(0, ms));
    this.timers.add(timer);
    return timer;
  }
  _stdout(text) {
    if (!this.closed) this.stdout.emit('data', Buffer.from(text));
  }
  _close(code, signal) {
    if (this.closed) return;
    this.closed = true;
    this.closedAt = Date.now();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.emit('close', code, signal);
  }
  _begin() {
    if (this.closed) return;
    const spec = this.spec;
    if (spec.onSpawn) spec.onSpawn(this);
    if (spec.mode === 'hang') return;
    if (spec.mode === 'error') {
      this._timer(() => {
        if (this.closed) return;
        const error = new Error(spec.errorMessage || 'spawn ENOENT');
        error.code = spec.errorCode || 'ENOENT';
        this.emit('error', error);
        this._close(-2, null);
      }, spec.delayMs ?? 1);
      return;
    }
    if (spec.mode === 'fail') {
      this._timer(() => {
        if (this.closed) return;
        if (spec.stderr) this.stderr.emit('data', Buffer.from(spec.stderr));
        this._close(spec.code ?? 1, null);
      }, spec.delayMs ?? 1);
      return;
    }
    this._timer(() => {
      if (this.closed) return;
      if (spec.write) {
        try {
          fs.writeFileSync(spec.outPath, spec.write);
        } catch (error) {
          this.emit('error', error);
          this._close(-1, null);
          return;
        }
      }
      if (spec.stdout) this._stdout(spec.stdout);
      if (spec.onBeforeClose) spec.onBeforeClose(this);
      this._close(0, null);
    }, spec.delayMs ?? 1);
  }
  kill(signal = 'SIGTERM') {
    this.killSignals.push(signal);
    if (this.closed || this.killed) return true;
    this.killed = true;
    if (this.spec.killFails) return true;
    this._timer(() => {
      if (!this.closed) this._close(null, signal || 'SIGTERM');
    }, this.spec.killDelayMs ?? 1);
    return true;
  }
}

function makeSpawnKit(opts = {}) {
  const ffmpegCalls = [];
  const probeCalls = [];
  const probeCounts = new Map();
  function spawn(cmd, args, options = {}) {
    const base = path.basename(String(args[args.length - 1] || ''));
    const isProbe = args.some((arg) => String(arg).includes('-show_entries')) || /ffprobe(\.exe)?$/i.test(path.basename(String(cmd)));
    if (isProbe) {
      const n = (probeCounts.get(base) || 0) + 1;
      probeCounts.set(base, n);
      const entry = { cmd: String(cmd), args: [...args], base, n };
      probeCalls.push(entry);
      const res = opts.probeFor
        ? opts.probeFor({ cmd: String(cmd), args, base, n, index: probeCalls.length })
        : { codec: 'h264', width: 640, height: 360, duration: 2 };
      if (res && res.fail) {
        const spec = res.hang
          ? { mode: 'hang', killDelayMs: 5 }
          : { mode: 'error', errorCode: res.errorCode || 'ENOENT', errorMessage: res.errorMessage || 'fake ffprobe unavailable', delayMs: res.delayMs ?? 1 };
        return new FakeChild({ ...spec, onSpawn: (child) => { entry.child = child; } });
      }
      const meta = res || {};
      const payload = meta.raw !== undefined
        ? meta.raw
        : JSON.stringify({
            streams: [{ codec_type: 'video', codec_name: meta.codec || 'h264', width: meta.width ?? 640, height: meta.height ?? 360 }],
            format: { duration: String(meta.duration ?? 2), size: String(meta.size ?? 16) },
          });
      return new FakeChild({
        mode: 'success',
        stdout: payload,
        delayMs: meta.delayMs ?? opts.probeDelayMs ?? 1,
        onSpawn: (child) => { entry.child = child; },
      });
    }
    const n = ffmpegCalls.length + 1;
    const outPath = args[args.length - 1];
    const entry = { cmd: String(cmd), args: [...args], n, outPath };
    ffmpegCalls.push(entry);
    const spec = opts.ffmpegFor
      ? opts.ffmpegFor({ cmd: String(cmd), args, n, outPath, index: ffmpegCalls.length })
      : { mode: 'success', write: Buffer.alloc(32), delayMs: 1 };
    const child = new FakeChild({
      ...spec,
      outPath,
      onSpawn: (instance) => {
        entry.child = instance;
        if (spec.onSpawn) spec.onSpawn(instance);
      },
    });
    entry.child = child;
    return child;
  }
  return { spawn, ffmpegCalls, probeCalls };
}

function makeManager({ catalog, provider, episodeCache, dataDir, kit, log }) {
  let dir = dataDir;
  const ownDir = !dir;
  if (ownDir) dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p2-dl-'));
  const logs = [];
  const manager = createDownloads({
    catalog,
    provider,
    episodeCache,
    dataDir: dir,
    ffmpeg: 'ffmpeg',
    selfBase: 'http://127.0.0.1:9',
    token: '',
    concurrency: 1,
    log: log || ((...args) => logs.push(args.map(String).join(' '))),
    spawn: kit ? kit.spawn : undefined,
  });
  return { manager, dir, ownDir, logs };
}

// Minimal VVC MP4 with one length-prefixed NAL; the real staging parser must accept it.
function vvcMp4Data() {
  const sample = Buffer.from([0, 0, 0, 3, 0x40, 0x01, 0x0c]);
  const box = (type, payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + payload.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, payload]);
  };
  const moov = (offset) => {
    const flags = Buffer.alloc(4);
    const entry = Buffer.alloc(24);
    entry.writeUInt32BE(24, 0);
    entry.write('vvc1', 4, 'latin1');
    const stsd = box('stsd', Buffer.concat([flags, Buffer.from([0, 0, 0, 1]), entry]));
    const stszBody = Buffer.alloc(16);
    stszBody.writeUInt32BE(sample.length, 0);
    stszBody.writeUInt32BE(1, 4);
    const stsz = box('stsz', Buffer.concat([flags, stszBody]));
    const stcoBody = Buffer.alloc(8);
    stcoBody.writeUInt32BE(1, 0);
    stcoBody.writeUInt32BE(offset, 4);
    const stco = box('stco', Buffer.concat([flags, stcoBody]));
    const stscBody = Buffer.alloc(16);
    stscBody.writeUInt32BE(1, 0);
    stscBody.writeUInt32BE(1, 4);
    stscBody.writeUInt32BE(1, 8);
    stscBody.writeUInt32BE(1, 12);
    const stsc = box('stsc', Buffer.concat([flags, stscBody]));
    return box('moov', box('trak', box('mdia', box('minf', box('stbl', Buffer.concat([stsd, stsz, stco, stsc]))))));
  };
  const offset = moov(0).length + 8;
  return Buffer.concat([moov(offset), box('mdat', sample)]);
}

async function waitIdle(manager, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (manager.active() > 0) {
    if (Date.now() >= deadline) throw new Error('等待 active=0 超时');
    await sleep(5);
  }
}

async function cleanupManager(manager, dir) {
  try {
    const active = manager.list().filter((task) => ['queued', 'running', 'merging'].includes(task.status));
    for (const task of active) {
      await Promise.race([manager.cancel(task.id).catch(() => {}), sleep(500)]);
    }
  } catch {}
  try {
    await waitIdle(manager, 1800);
  } catch {}
  await sleep(30);
  try {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  } catch {}
}

async function withManager(opts, fn) {
  const ctx = makeManager(opts);
  await ctx.manager.ready;
  try {
    await fn(ctx);
  } finally {
    await cleanupManager(ctx.manager, ctx.dir);
  }
}

const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });

scenario('P2-11 并发 create 只建一个任务且追加不重复', async () => {
  const kit = makeSpawnKit({ probeDelayMs: 60 });
  const catalog = catalogOf({ s1: { title: '并发的剧', episodes: [{ id: 'ep101', name: '第一集' }, { id: 'ep102', name: '第二集' }] } });
  const provider = successProvider({ ep101: mp4Data('ONE'), ep102: mp4Data('TWO') });
  await withManager({ catalog, provider, kit }, async ({ manager, dir }) => {
    const base = { source: 'hongguo', id: 's1', quality: 'auto' };
    const [a, b] = await Promise.all([
      manager.create({ ...base, mode: 'episodes', episodes: [0] }),
      manager.create({ ...base, mode: 'episodes', episodes: [1] }),
    ]);
    check(a.id === b.id, '并发 create 返回了不同任务 id：' + a.id + ' / ' + b.id);
    const c = await manager.create({ ...base, mode: 'episodes', episodes: [1] });
    check(c.id === a.id, '再次追加返回了新任务：' + c.id);
    await waitUntil(() => manager.get(a.id).status === 'done', '并发任务完成');
    const finalTask = manager.get(a.id);
    check(finalTask.episodes.length === 2, '并发/重复追加应恰好 2 集，实际 ' + finalTask.episodes.length + ' 集：' + JSON.stringify(finalTask.episodes.map((e) => e.index)));
    check(finalTask.episodes.map((e) => e.index).sort((x, y) => x - y).join(',') === '0,1', '分集序号应排序为 0,1');
    check(finalTask.episodes.every((e) => e.status === 'done'), '两集都应下载完成');
    const state = JSON.parse(await fsp.readFile(path.join(dir, 'downloads', 'tasks.json'), 'utf8'));
    check(state.tasks.length === 1, 'tasks.json 应只有 1 个任务，实际 ' + state.tasks.length + ' 个：' + state.tasks.map((t) => t.id).join(','));
    check(state.tasks[0].episodes.length === 2, 'tasks.json 中分集应不重复：' + state.tasks[0].episodes.length);
  });
});

async function patchTasksTmpWriter(delayMs, action) {
  const original = fsp.writeFile;
  let active = 0;
  let maxActive = 0;
  fsp.writeFile = async function patchedWriteFile(file, ...rest) {
    const name = path.basename(String(file));
    const target = name.startsWith('tasks.json.') && name.endsWith('.tmp');
    if (target) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (delayMs) await sleep(delayMs);
        if (action) return await action(this, file, ...rest);
        return await original.call(this, file, ...rest);
      } finally {
        active -= 1;
      }
    }
    return original.call(this, file, ...rest);
  };
  return {
    restore() { fsp.writeFile = original; },
    stats() { return { active, maxActive }; },
  };
}

scenario('P2-11 并发 save 单飞且 dirty 合并', async () => {
  const kit = makeSpawnKit();
  const catalog = catalogOf({ s2: { title: '并发保存剧', episodes: [{ id: 'e1', name: '第一集' }, { id: 'e2', name: '第二集' }] } });
  const provider = successProvider({ e1: mp4Data('ONE'), e2: mp4Data('TWO') });
  await withManager({ catalog, provider, kit }, async ({ manager, dir }) => {
    const patcher = await patchTasksTmpWriter(80);
    try {
      const base = { source: 'hongguo', id: 's2', quality: 'auto' };
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => manager.create({ ...base, mode: 'episodes', episodes: [i % 2] }))
      );
      const ids = new Set(results.map((r) => r.id));
      check(ids.size === 1, '并发 create/save 后应只有一个 id，实际 ' + [...ids].join(','));
      const stats = patcher.stats();
      check(stats.maxActive === 1, 'tasks.json 临时文件写入出现并发重叠，最大并发=' + stats.maxActive);
      await waitUntil(() => manager.get(results[0].id).status === 'done', '并发保存任务完成');
      const finalTask = manager.get(results[0].id);
      check(finalTask.episodes.length === 2, '最终应恰好 2 集，实际 ' + finalTask.episodes.length);
      const state = JSON.parse(await fsp.readFile(path.join(dir, 'downloads', 'tasks.json'), 'utf8'));
      check(state.tasks.length === 1 && state.tasks[0].id === results[0].id, 'tasks.json 应为唯一任务');
      check(state.tasks[0].episodes.length === 2, 'tasks.json 应包含最终两集');
      const names = await fsp.readdir(path.join(dir, 'downloads'));
      check(!names.some((name) => name.endsWith('.tmp')), '保存完成后不应残留 .tmp：' + names.join(','));
    } finally {
      patcher.restore();
    }
  });
});

scenario('P2-11 保存磁盘失败可感知且不破坏旧状态', async () => {
  const kit = makeSpawnKit();
  const catalog = catalogOf({
    s3: { title: '磁盘故障旧剧', episodes: [{ id: 'e1', name: '第一集' }] },
    s3b: { title: '磁盘故障新剧', episodes: [{ id: 'e2', name: '第一集' }] },
  });
  const provider = successProvider({ e1: mp4Data('ONE'), e2: mp4Data('TWO') });
  const logs = [];
  await withManager({ catalog, provider, kit, log: (line) => logs.push(line) }, async ({ manager, dir }) => {
    const downloadsDir = path.join(dir, 'downloads');
    const stateFile = path.join(downloadsDir, 'tasks.json');
    const oldTask = await manager.create({ source: 'hongguo', id: 's3', mode: 'episodes', episodes: [0], quality: 'auto' });
    await waitUntil(() => manager.get(oldTask.id).status === 'done', '旧任务完成');
    await waitIdle(manager, 1500);
    // active() 按任务 status 统计，done 会先于 runTask finally 的 run_finish 落盘；必须等磁盘快照反映 done 再拍基准。
    await waitUntil(async () => {
      try {
        const snapshot = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        const onDisk = snapshot.tasks.find((task) => task.id === oldTask.id);
        return !!onDisk && onDisk.status === 'done';
      } catch {
        return false;
      }
    }, '旧任务 done 最终状态写入 tasks.json');
    const before = await fsp.readFile(stateFile, 'utf8');
    const patcher = await patchTasksTmpWriter(0, async () => {
      const error = new Error('模拟磁盘故障 EACCES');
      error.code = 'EACCES';
      throw error;
    });
    let createError = null;
    let created = null;
    try {
      try {
        created = await manager.create({ source: 'hongguo', id: 's3b', mode: 'episodes', episodes: [0], quality: 'auto' });
      } catch (error) {
        createError = error;
      }
      check(!!createError, '磁盘写入失败时 create 不应成功返回任务：' + JSON.stringify(created));
      check(/保存下载状态失败|模拟磁盘故障|EACCES/.test(String(createError && createError.message)), '保存失败错误信息不明确：' + String(createError && createError.message));
      const idsAfter = manager.list().tasks.map((t) => t.id);
      check(idsAfter.length === 1 && idsAfter[0] === oldTask.id, '保存失败后只应保留旧任务，实际 ' + JSON.stringify(idsAfter));
      const saveError = manager.list().saveError;
      check(typeof saveError === 'string' && /保存下载状态失败|EACCES/.test(saveError), 'list().saveError 应暴露保存告警，实际 ' + JSON.stringify(saveError));
      check(logs.some((line) => line.includes('downloads_save_failed')), '日志应包含 downloads_save_failed 事件，实际 ' + logs.join(' | '));
      const after = await fsp.readFile(stateFile, 'utf8');
      check(after === before, '保存失败不应覆盖已有 tasks.json 旧内容');
      check(manager.active() === 0, '未持久化的任务不应启动下载');
    } finally {
      patcher.restore();
    }
  });
});

scenario('P2-11 状态文件替换遇短暂 EPERM 自动重试并落盘', async () => {
  const kit = makeSpawnKit();
  const catalog = catalogOf({ s4: { title: '重试落盘剧', episodes: [{ id: 'e1', name: '第一集' }] } });
  const provider = successProvider({ e1: mp4Data('ONE') });
  await withManager({ catalog, provider, kit }, async ({ manager, dir }) => {
    const downloadsDir = path.join(dir, 'downloads');
    const stateFile = path.join(downloadsDir, 'tasks.json');
    const original = fsp.rename;
    let transientLeft = 3;
    let transientSeen = 0;
    fsp.rename = async function patchedRename(from, to) {
      if (String(to) === stateFile && transientLeft > 0) {
        transientLeft -= 1;
        transientSeen += 1;
        const error = new Error('模拟 Windows 并发读取占用 EPERM');
        error.code = 'EPERM';
        throw error;
      }
      return original.call(this, from, to);
    };
    try {
      const task = await manager.create({ source: 'hongguo', id: 's4', mode: 'episodes', episodes: [0], quality: 'auto' });
      await waitUntil(() => manager.get(task.id).status === 'done', '重试后任务完成');
      await waitUntil(async () => {
        try {
          const snapshot = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
          const onDisk = snapshot.tasks.find((item) => item.id === task.id);
          return !!onDisk && onDisk.status === 'done';
        } catch {
          return false;
        }
      }, 'EPERM 重试后 done 最终状态写入 tasks.json');
      check(transientSeen === 3, '应经历 3 次 EPERM 重试，实际 ' + transientSeen);
      const saveError = manager.list().saveError;
      check(!saveError, '重试成功后不应暴露保存告警，实际 ' + JSON.stringify(saveError));
      const names = await fsp.readdir(downloadsDir);
      check(!names.some((name) => name.endsWith('.tmp')), '重试成功后不应残留 .tmp：' + names.join(','));
    } finally {
      fsp.rename = original;
    }
  });
});

scenario('P2-11 完成态 retry 拒绝且同 series 活跃时 failed retry 返回 BUSY', async () => {
  const kit = makeSpawnKit();
  const catalog = catalogOf({
    retrydone: { title: '已完成剧', episodes: [{ id: 'ok1', name: '第一集' }] },
    retrybusy: { title: '重试占用剧', episodes: [{ id: 'bad1', name: '第一集' }, { id: 'hold2', name: '第二集' }] },
  });
  let releasePending = null;
  let pendingReject = null;
  const provider = {
    async stream(epId) {
      if (epId === 'ok1') {
        const data = mp4Data('OK');
        return { codec: 'h264', channel: 'test', total: data.length, async chunk(o, e) { return data.subarray(o, e + 1); } };
      }
      if (epId === 'bad1') throw new Error('故意让源失败');
      return new Promise((resolve, reject) => {
        pendingReject = reject;
        releasePending = (data) => resolve({ codec: 'h264', channel: 'test', total: data.length, async chunk(o, e) { return data.subarray(o, e + 1); } });
      });
    },
  };
  await withManager({ catalog, provider, kit }, async ({ manager }) => {
    const errors = [];
    const record = (condition, message) => { if (!condition) errors.push(message); };
    try {
      const doneTask = await manager.create({ source: 'hongguo', id: 'retrydone', mode: 'episodes', episodes: [0], quality: 'auto' });
      await waitUntil(() => manager.get(doneTask.id).status === 'done', '完成态任务 done');
      try {
        await manager.retry(doneTask.id);
        record(false, 'done 任务 retry 应被拒绝，实际成功');
      } catch (error) {
        record(/只有失败|仅失败|只能重试|可以重试/.test(String(error.message)), 'done 任务 retry 错误信息不符：' + String(error.message));
      }
      check(manager.get(doneTask.id).status === 'done', 'retry 被拒后 done 任务状态不应变化');

      const failTask = await manager.create({ source: 'hongguo', id: 'retrybusy', mode: 'episodes', episodes: [0], quality: 'auto' });
      await waitUntil(() => manager.get(failTask.id).status === 'failed', '首集失败任务 failed');
      const busyTask = await manager.create({ source: 'hongguo', id: 'retrybusy', mode: 'episodes', episodes: [1], quality: 'auto' });
      await waitUntil(() => ['running', 'queued'].includes(manager.get(busyTask.id).status), '第二任务进入活跃态');
      let busyCode = '';
      try {
        await manager.retry(failTask.id);
        record(false, '同 series 有活跃任务时 failed retry 应返回 BUSY，实际成功');
      } catch (error) {
        busyCode = String(error.code || '');
        record(error.code === 'BUSY', '活跃冲突错误码应为 BUSY，实际 ' + busyCode + '：' + String(error.message));
      }
      record(manager.get(failTask.id).status === 'failed', 'BUSY 拒绝后 failed 任务不应被改成 ' + manager.get(failTask.id).status);
      if (errors.length) throw new Error(errors.join('；'));
    } finally {
      if (releasePending) releasePending(mp4Data('LATE'));
      if (pendingReject) pendingReject(new Error('测试清理'));
    }
  });
});

scenario('P2-11 半截 tasks.json 保留 .corrupt 备份并重建可恢复', async () => {
  const kit = makeSpawnKit();
  const catalog = catalogOf({ corrupt: { title: '损坏恢复剧', episodes: [{ id: 'e1', name: '第一集' }] } });
  const provider = successProvider({ e1: mp4Data('REC') });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p2-dl-'));
  const downloadsDir = path.join(dir, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  const corruptText = '{"version":1,"tasks":[{"id":"dl-old-aaaaaa","title":"历史剧","episodes":[{"index":0';
  fs.writeFileSync(path.join(downloadsDir, 'tasks.json'), corruptText, 'utf8');
  let first = null;
  let second = null;
  try {
    const logs = [];
    first = makeManager({ catalog, provider, dataDir: dir, kit, log: (line) => logs.push(line) });
    await first.manager.ready;
    const files = await fsp.readdir(downloadsDir);
    const backups = files.filter((name) => name.startsWith('tasks.json.corrupt-'));
    check(backups.length === 1, '损坏 tasks.json 应保留恰好 1 个 .corrupt 备份，实际 ' + JSON.stringify(files));
    const backupText = await fsp.readFile(path.join(downloadsDir, backups[0]), 'utf8');
    check(backupText === corruptText, '.corrupt 备份必须原样保留损坏内容');
    check(files.includes('tasks.json'), '重建后应存在新的 tasks.json');
    const rebuilt = JSON.parse(await fsp.readFile(path.join(downloadsDir, 'tasks.json'), 'utf8'));
    check(Array.isArray(rebuilt.tasks) && rebuilt.tasks.length === 0, '损坏状态重建后应为空任务表，实际 ' + JSON.stringify(rebuilt.tasks && rebuilt.tasks.length));
    check(logs.some((line) => line.includes('downloads_state_corrupt')), '应记录 downloads_state_corrupt 告警：' + logs.join(' | '));
    const created = await first.manager.create({ source: 'hongguo', id: 'corrupt', mode: 'episodes', episodes: [0], quality: 'auto' });
    await waitUntil(() => first.manager.get(created.id).status === 'done', '恢复后新建任务完成');
    check(first.manager.get(created.id).episodes[0].status === 'done', '恢复后下载应成功');
    await waitIdle(first.manager, 2000);
    await sleep(30);
    second = makeManager({ catalog, provider, dataDir: dir, kit });
    await second.manager.ready;
    const reloaded = second.manager.get(created.id);
    check(reloaded && reloaded.status === 'done', '重新加载后应恢复已完成历史任务，实际 ' + JSON.stringify(reloaded && reloaded.status));
    check(reloaded.episodes.length === 1 && reloaded.episodes[0].status === 'done', '重新加载后分集状态应为 done');
  } finally {
    if (first) await cleanupManager(first.manager, dir);
    if (second) await cleanupManager(second.manager, dir);
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }).catch(() => {});
  }
});

scenario('P3-5 合并前 probe 失败不得合并', async () => {
  const kit = makeSpawnKit({
    probeFor: ({ base }) => (base.startsWith('002-') ? { fail: true } : { codec: 'h264', width: 640, height: 360, duration: 2 }),
    ffmpegFor: () => ({ mode: 'success', write: Buffer.alloc(32), delayMs: 1 }),
  });
  const catalog = catalogOf({ prefail: { title: 'PreFail', episodes: [{ id: 'p1', name: 'E1' }, { id: 'p2', name: 'E2' }] } });
  const provider = successProvider({ p1: mp4Data('P1'), p2: mp4Data('P2') });
  await withManager({ catalog, provider, kit }, async ({ manager }) => {
    const created = await manager.create({ source: 'hongguo', id: 'prefail', quality: 'auto' });
    await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), '合并前探测失败任务结束', 5000);
    const task = manager.get(created.id);
    check(task.merged.status === 'failed', '第2集 probe 缺失时合并应为 failed，实际 ' + task.merged.status + '，error=' + task.merged.error);
    check(/合并前探测/.test(task.merged.error), '应明确报告合并前探测未通过，实际：' + task.merged.error);
    check(/合并前探测/.test(task.error), '任务 error 应附带合并前探测失败原因，实际：' + task.error);
    check(kit.ffmpegCalls.length === 0, '合并前探测失败时不得启动 ffmpeg 合并，实际启动 ' + kit.ffmpegCalls.length + ' 次');
    check(task.episodes.every((ep) => ep.status === 'done'), '单集文件已下载完成应保留 done 状态');
  });
});

scenario('P3-5 缺 meta 时仍强制 probe；关闭 compat 时跳过转码不一致合并', async () => {
  const prevCompat = process.env.DOWNLOAD_MERGE_COMPAT;
  process.env.DOWNLOAD_MERGE_COMPAT = '0';
  const kit = makeSpawnKit({
    probeFor: ({ base, n }) => {
      if (base.startsWith('002-')) {
        if (n <= 1) return { fail: true };
        return { codec: 'hevc', width: 640, height: 360, duration: 2 };
      }
      return { codec: 'h264', width: 640, height: 360, duration: 2 };
    },
    ffmpegFor: () => ({ mode: 'success', write: Buffer.alloc(32), delayMs: 1 }),
  });
  const catalog = catalogOf({ precodec: { title: 'PreCodec', episodes: [{ id: 'c1', name: 'E1' }, { id: 'c2', name: 'E2' }] } });
  const provider = successProvider({ c1: mp4Data('C1'), c2: mp4Data('C2') });
  await withManager({ catalog, provider, kit }, async ({ manager }) => {
    const created = await manager.create({ source: 'hongguo', id: 'precodec', quality: 'auto' });
    await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), '转码一致性任务结束', 5000);
    const task = manager.get(created.id);
    check(task.merged.status === 'skipped', '第2集下载时缺 meta，合并前 probe 发现 h264/hevc 不一致应 skipped，实际 ' + task.merged.status + '，error=' + task.merged.error);
    check(/不一致/.test(task.merged.error) && /hevc/.test(task.merged.error) && /h264/.test(task.merged.error), '一致性错误应列出两种编码：' + task.merged.error);
    check(kit.ffmpegCalls.length === 0, '编码不一致时不得启动 ffmpeg 合并，实际 ' + kit.ffmpegCalls.length + ' 次');
    check(kit.probeCalls.length >= 4, '合并前应对两集重新强制 probe（下载探测+合并探测至少 4 次），实际 ' + kit.probeCalls.length + ' 次');
  });
  if (prevCompat === undefined) delete process.env.DOWNLOAD_MERGE_COMPAT;
  else process.env.DOWNLOAD_MERGE_COMPAT = prevCompat;
});

scenario('P3-5 #47 编码/分辨率不一致默认走 compat 归一化后合并', async () => {
  let listContent = '';
  const kit = makeSpawnKit({
    probeFor: ({ base }) => {
      if (base === 'CompatMix.mp4') return { codec: 'h264', width: 1280, height: 720, duration: 4 };
      if (base.startsWith('001-')) return { codec: 'h264', width: 640, height: 360, duration: 2 };
      if (base.startsWith('002-')) return { codec: 'hevc', width: 1280, height: 720, duration: 2 };
      return { codec: 'h264', width: 640, height: 360, duration: 2 };
    },
    ffmpegFor: ({ n, args }) => {
      if (n === 3) listContent = fs.readFileSync(args[args.indexOf('-i') + 1], 'utf8');
      return { mode: 'success', write: Buffer.alloc(32), delayMs: 1 };
    },
  });
  const catalog = catalogOf({ compatmix: { title: 'CompatMix', episodes: [{ id: 'm1', name: 'E1' }, { id: 'm2', name: 'E2' }] } });
  const provider = successProvider({ m1: mp4Data('M1'), m2: mp4Data('M2') });
  await withManager({ catalog, provider, kit }, async ({ manager }) => {
    const created = await manager.create({ source: 'hongguo', id: 'compatmix', quality: 'auto' });
    await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), 'compat 合并任务结束', 8000);
    const task = manager.get(created.id);
    check(task.merged.status === 'done', '混合编码/分辨率应归一化后合并为 done，实际 ' + task.merged.status + ' error=' + task.merged.error);
    check(task.merged.mode === 'compat', '合并模式应标为 compat，实际 ' + task.merged.mode);
    check(task.merged.duration === 4, '合并成品应校验为 4 秒，实际 ' + task.merged.duration);
    check(kit.ffmpegCalls.length === 3, '两集应各归一化一次再 concat 一次，共 3 次 ffmpeg，实际 ' + kit.ffmpegCalls.length);
    for (let i = 0; i < 2; i++) {
      const call = kit.ffmpegCalls[i];
      check(call.args.includes('libx264') && call.args.includes('aac') && call.args.includes('yuv420p'), '归一化应统一为 libx264/yuv420p/AAC：' + call.args.join(' '));
      check(call.args.some((a) => String(a).startsWith('scale=1280:720:')), '目标分辨率应取最大分集的 1280x720：' + call.args.join(' '));
      check(call.args.some((a) => String(a).includes('setsar=1') && String(a).includes('format=yuv420p')), '归一化滤镜应统一 SAR/像素格式');
      check(call.args.some((a) => String(a).includes('anullsrc=r=48000:cl=stereo')), '无音轨分集应补 48k 双声道静音');
    }
    const concat = kit.ffmpegCalls[2];
    check(concat.args.includes('concat') && concat.args.includes('copy'), '最后一步应对归一化文件 concat -c copy：' + concat.args.join(' '));
    const listArg = concat.args[concat.args.indexOf('-i') + 1];
    check(path.dirname(listArg) === task.dir && path.basename(listArg).startsWith('.concat-' + task.id + '-'), 'concat 清单应位于任务目录：' + listArg);
    const normLines = listContent.trim().split(/\r?\n/);
    check(normLines.length === 2 && normLines.every((line) => line.includes('.norm-')), 'concat 清单应只引用两个归一化临时文件：' + listContent);
    const names = fs.readdirSync(task.dir);
    check(!names.some((name) => name.startsWith('.norm-') || name.includes('.part.mp4') || name.endsWith('.txt')), '合并完成后不得残留归一化/分片/清单临时文件：' + JSON.stringify(names));
    check(names.includes('CompatMix.mp4') && names.includes('001-E1.mp4') && names.includes('002-E2.mp4'), '应保留每集原文件并生成合并成品：' + JSON.stringify(names));
  });
});

scenario('P3-5 合并后 probe 失败或零时长标失败不 done', async () => {
  for (const item of [
    { seriesId: 'postfail', title: 'PostFail', mergedProbe: { fail: true } },
    { seriesId: 'postzero', title: 'PostZero', mergedProbe: { codec: 'h264', width: 640, height: 360, duration: 0 } },
  ]) {
    const kit = makeSpawnKit({
      probeFor: ({ base }) => (base === item.title + '.mp4' ? item.mergedProbe : { codec: 'h264', width: 640, height: 360, duration: 2 }),
      ffmpegFor: () => ({ mode: 'success', write: Buffer.alloc(32), delayMs: 1 }),
    });
    const catalog = catalogOf({ [item.seriesId]: { title: item.title, episodes: [{ id: 'a1', name: 'E1' }, { id: 'a2', name: 'E2' }] } });
    const provider = successProvider({ a1: mp4Data('A1'), a2: mp4Data('A2') });
    await withManager({ catalog, provider, kit }, async ({ manager }) => {
      const created = await manager.create({ source: 'hongguo', id: item.seriesId, quality: 'auto' });
      await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), item.title + ' 任务结束', 5000);
      const task = manager.get(created.id);
      check(kit.ffmpegCalls.length === 1, item.title + ' 应实际执行 1 次合并 ffmpeg，实际 ' + kit.ffmpegCalls.length + '，merged=' + JSON.stringify(task.merged) + '，status=' + task.status + '，error=' + task.error);
      check(task.merged.status === 'failed', item.title + ' 合并后校验失败应 merged.status=failed，实际 ' + task.merged.status);
      check(/合并校验未通过/.test(task.merged.error), item.title + ' 应报告合并校验未通过，实际：' + task.merged.error);
      check(/合并失败：合并校验未通过/.test(task.error), item.title + ' 任务 error 应包含合并校验失败：' + task.error);
      check(!fs.existsSync(path.join(task.dir, item.title + '.mp4')), item.title + ' 校验失败的合并输出必须删除，不得留作可播放成品');
      check(task.episodes.every((ep) => ep.status === 'done'), item.title + ' 各集原文件应保留 done');
    });
  }
});

scenario('内置 1080p VVC 下载复用播放缓存并转码，不回落限流兼容源', async () => {
  const video = vvcMp4Data();
  const calls = [];
  const episodeCache = {
    async open(id, quality, options) {
      calls.push({ id, quality, options });
      return {
        codec: 'vvc', channel: 'official', quality: '1080p', total: video.length,
        async chunk(start, end) { return video.subarray(start, end + 1); },
      };
    },
  };
  const provider = { async stream() { throw new Error('不应请求已被限流的兼容源'); } };
  const kit = makeSpawnKit({ ffmpegFor: () => ({ mode: 'success', write: mp4Data('H264'), delayMs: 1 }) });
  const catalog = catalogOf({ cachedvvc: { title: 'CachedVVC', episodes: [{ id: 'vvc1', name: 'E1' }] } });
  await withManager({ catalog, provider, episodeCache, kit }, async ({ manager }) => {
    const created = await manager.create({ source: 'hongguo', id: 'cachedvvc', quality: '1080p', merge: false });
    await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), 'VVC 下载结束', 5000);
    const task = manager.get(created.id);
    check(task.status === 'done', 'VVC 缓存下载应完成：' + JSON.stringify(task.episodes));
    check(calls.length === 1 && calls[0].quality === '1080p' && calls[0].options.allowVvc, '应允许读取 VVC 播放缓存');
    check(kit.ffmpegCalls.length === 1 && kit.ffmpegCalls[0].args.includes('libx264'), '应使用 ffmpeg 转成 H.264');
    check(task.episodes[0].codec === 'h264' && task.episodes[0].quality === '1080p', '成品应保持所选画质并标为 H.264');
    check(fs.existsSync(path.join(task.dir, '001-E1.mp4')), '应落盘 MP4 成品');
  });
});

scenario('内置 VVC 缓存未命中时仍下载所选档位并转码', async () => {
  const video = vvcMp4Data();
  const qualities = [];
  const episodeCache = { async open() { return null; } };
  const provider = {
    async stream(_id, options) {
      qualities.push(options.quality);
      if (options.quality !== '1080p') throw new Error('不应回落到兼容源');
      return {
        codec: 'vvc', channel: 'official', quality: '1080p', total: video.length,
        async chunk(start, end) { return video.subarray(start, end + 1); },
      };
    },
  };
  const kit = makeSpawnKit({ ffmpegFor: () => ({ mode: 'success', write: mp4Data('H264'), delayMs: 1 }) });
  const catalog = catalogOf({ freshvvc: { title: 'FreshVVC', episodes: [{ id: 'vvc2', name: 'E1' }] } });
  await withManager({ catalog, provider, episodeCache, kit }, async ({ manager }) => {
    const created = await manager.create({ source: 'hongguo', id: 'freshvvc', quality: '1080p', merge: false });
    await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), 'VVC 下载结束', 5000);
    const task = manager.get(created.id);
    check(task.status === 'done', 'VVC 新取流下载应完成：' + JSON.stringify(task.episodes));
    check(qualities.length === 1 && qualities[0] === '1080p', '只应请求所选档位，不回落到兼容源');
    check(kit.ffmpegCalls.length === 1 && kit.ffmpegCalls[0].args.includes('libx264'), '应将 VVC 转成 H.264');
    check(task.episodes[0].codec === 'h264' && task.episodes[0].quality === '1080p', '成品应保留画质并标记 H.264');
  });
});

scenario('内置 VVC 下载遇瞬时 Range 错误时重试分块并刷新地址', async () => {
  const video = vvcMp4Data();
  let reads = 0;
  let invalidations = 0;
  const qualities = [];
  const provider = {
    invalidate() { invalidations += 1; },
    async stream(_id, options) {
      qualities.push(options.quality);
      if (options.quality !== '1080p') throw new Error('不应切换到兼容源');
      return {
        codec: 'vvc', channel: 'official', quality: '1080p', total: video.length,
        async chunk(start, end) {
          reads += 1;
          if (reads < 3) throw new Error('媒体 Range 请求失败');
          return video.subarray(start, end + 1);
        },
      };
    },
  };
  const episodeCache = { async open() { return null; } };
  const kit = makeSpawnKit({ ffmpegFor: () => ({ mode: 'success', write: mp4Data('H264'), delayMs: 1 }) });
  const catalog = catalogOf({ retryvvc: { title: 'RetryVVC', episodes: [{ id: 'vvc3', name: 'E1' }] } });
  await withManager({ catalog, provider, episodeCache, kit }, async ({ manager }) => {
    const created = await manager.create({ source: 'hongguo', id: 'retryvvc', quality: '1080p', merge: false });
    await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), 'VVC 分块重试结束', 5000);
    const task = manager.get(created.id);
    check(task.status === 'done', '瞬时 Range 失败应恢复：' + JSON.stringify(task.episodes));
    check(reads === 3 && invalidations === 1, '应重试原分块并刷新取址一次');
    check(qualities.length === 2 && qualities.every((quality) => quality === '1080p'), '重取地址应保持所选档位');
  });
});

scenario('P2-11 内置下载分片临时文件名含 task id 与 runToken', async () => {
  const kit = makeSpawnKit();
  const catalog = catalogOf({ tmpname: { title: '临时分片剧', builtin: true, episodes: [{ id: 'big1', name: 'E1' }] } });
  const first = Buffer.alloc(CHUNK, 0);
  mp4Data('BIG').copy(first, 0);
  const secondChunk = Buffer.alloc(16, 0x42);
  let markSecondStarted;
  const secondStarted = new Promise((resolve) => { markSecondStarted = resolve; });
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  const provider = {
    async stream() {
      return {
        codec: 'h264',
        channel: 'test',
        total: CHUNK + 16,
        async chunk(offset, end) {
          if (offset === 0) return first.subarray(offset, end + 1 - offset);
          markSecondStarted();
          await secondGate;
          return secondChunk.subarray(0, end + 1 - offset);
        },
      };
    },
  };
  await withManager({ catalog, provider, kit }, async ({ manager }) => {
    let created = null;
    try {
      created = await manager.create({ source: 'hongguo', id: 'tmpname', quality: 'auto', merge: false });
      await Promise.race([secondStarted, sleep(2000).then(() => { throw new Error('等待第二块分片超时'); })]);
      const task = manager.get(created.id);
      const files = await fsp.readdir(task.dir);
      const parts = files.filter((name) => name.endsWith('.part'));
      check(parts.length === 1, '下载中应恰好存在 1 个 .part 临时文件，实际：' + JSON.stringify(files));
      check(parts[0].includes(task.id), '分片临时文件名必须包含 task id，实际：' + parts[0]);
      const pattern = new RegExp('\\.' + escapeRegExp(task.id) + '\\.[0-9a-f]{12}\\.part$');
      check(pattern.test(parts[0]), '分片临时文件名必须包含 task id + 12位 runToken，实际：' + parts[0]);
      check(!files.some((name) => name === '001-E1.mp4.part'), '不得再使用共享的固定 .part 文件名');
    } finally {
      releaseSecond();
      if (created) {
        try {
          await waitUntil(() => manager.get(created.id).status === 'done', '释放第二块后下载完成', 3000);
        } catch {}
        await manager.cancel(created.id).catch(() => {});
      }
    }
  });
});

class CaptureWritable extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.statusCode = 0;
    this.headers = {};
  }
  _write(chunk, encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
  writeHead(status, headers) {
    this.statusCode = status;
    this.headers = headers || {};
    return this;
  }
  setHeader(key, value) {
    this.headers[key] = value;
  }
}

async function captureServe(manager, id, index) {
  const res = new CaptureWritable();
  const ended = new Promise((resolve, reject) => {
    res.on('finish', resolve);
    res.on('error', reject);
  });
  await manager.serveFile({ method: 'GET', headers: {} }, res, id, index);
  await ended;
  return { status: res.statusCode, body: Buffer.concat(res.chunks), headers: res.headers };
}

scenario('P3-4 外部 URL 使用稳定原始集号，先下第3集追加第1集旧链接不变', async () => {
  const kit = makeSpawnKit();
  const datas = { ep1: mp4Data('FIRST'), ep2: mp4Data('MIDDLE'), ep3: mp4Data('THIRD'), ep4: mp4Data('FOURTH') };
  const catalog = catalogOf({
    stable: {
      title: '稳定链接剧',
      episodes: [{ id: 'ep1', name: 'E1' }, { id: 'ep2', name: 'E2' }, { id: 'ep3', name: 'E3' }, { id: 'ep4', name: 'E4' }],
    },
  });
  const baseProvider = successProvider(datas);
  let ep4StartedResolve;
  const ep4Started = new Promise((resolve) => { ep4StartedResolve = resolve; });
  let releaseEp4;
  const ep4Gate = new Promise((resolve) => { releaseEp4 = resolve; });
  const provider = {
    async stream(epId) {
      if (epId === 'ep4') {
        ep4StartedResolve();
        await ep4Gate;
      }
      return baseProvider.stream(epId);
    },
  };
  await withManager({ catalog, provider, kit }, async ({ manager }) => {
    const errors = [];
    const expect = (condition, message) => { if (!condition) errors.push(message); };
    let first = null;
    try {
      // 先下第3集；第4集作为受控挂起的后续集，使「第3集已完成」时任务仍在运行中可追加（兼容基线与修复版的调度差异）。
      first = await manager.create({ source: 'hongguo', id: 'stable', mode: 'episodes', episodes: [2, 3], quality: 'auto' });
      await Promise.race([ep4Started, sleep(2500).then(() => { throw new Error('等待第4集受控挂起超时'); })]);
      await waitUntil(() => {
        const task = manager.get(first.id);
        const third = task.episodes.find((ep) => ep.index === 2);
        return !!third && third.status === 'done' && !!third.file;
      }, '第3集完成并生成对外 URL');
      const beforeAppend = manager.get(first.id);
      const firstThird = beforeAppend.episodes.find((ep) => ep.index === 2);
      const oldUrl = firstThird.file;
      expect(beforeAppend.status === 'running', '生成第3集旧链接时任务应处于运行中，实际 ' + beforeAppend.status);
      expect(oldUrl === '/api/downloads/' + first.id + '/episodes/2', '第3集对外 URL 应使用原始集号 2，实际 ' + oldUrl);
      const appended = await manager.create({ source: 'hongguo', id: 'stable', mode: 'episodes', episodes: [0], quality: 'auto' });
      expect(appended.id === first.id, '运行中追加应复用同一任务，实际 ' + first.id + ' -> ' + appended.id);
      releaseEp4();
      await waitUntil(() => manager.get(first.id).status === 'done', '第3集、第4集与追加的第1集完成', 4000);
      const finalTask = manager.get(first.id);
      expect(finalTask.episodes.map((ep) => ep.index).join(',') === '0,2,3', '分集应按原始集号排序为 0,2,3，实际 ' + finalTask.episodes.map((ep) => ep.index).join(','));
      const finalThird = finalTask.episodes.find((ep) => ep.index === 2);
      expect(!!finalThird && finalThird.file === oldUrl, '追加排序后第3集 file URL 不应变化：' + oldUrl + ' -> ' + (finalThird && finalThird.file));
      const match = /\/episodes\/(\d+)$/.exec(String(oldUrl || ''));
      expect(!!match, '第3集旧 URL 应可解析集号：' + oldUrl);
      if (match) {
        try {
          const served = await captureServe(manager, first.id, match[1]);
          expect(served.status === 200 || served.status === 206, '旧 URL 响应状态应为 200/206，实际 ' + served.status);
          expect(served.body.equals(datas.ep3), '追加第1集后旧 URL 必须仍指向第3集数据（标记 THIRD），实际内容标记=' + served.body.subarray(8, 16).toString('ascii').replace(/\0/g, ''));
        } catch (error) {
          errors.push('读取旧链接失败：' + String(error && error.message || error));
        }
      }
    } finally {
      releaseEp4();
      if (first) await manager.cancel(first.id).catch(() => {});
    }
    if (errors.length) throw new Error(errors.join('；'));
  });
});

scenario('P2-11 取消下载后立即 retry 不被旧 finally 误清，临时名隔离', async () => {
  const kit = makeSpawnKit({
    ffmpegFor: ({ n }) => (n === 1 ? { mode: 'hang', killDelayMs: 65 } : { mode: 'success', write: mp4Data('JSDONE'), delayMs: 4 }),
    probeFor: () => ({ codec: 'h264', width: 640, height: 360, duration: 2 }),
  });
  const catalog = catalogOf({ jsseries: { title: 'CancelJs', builtin: false, episodes: [{ id: 'j1', name: 'E1' }] } });
  catalog.play = async () => ({ type: 'mp4', url: 'http://127.0.0.1:9/test.mp4' });
  await withManager({ catalog, provider: successProvider({}), kit }, async ({ manager }) => {
    const errors = [];
    const expect = (condition, message) => { if (!condition) errors.push(message); };
    const created = await manager.create({ source: 'thirdparty', id: 'jsseries', quality: 'auto', merge: false });
    try {
      await waitUntil(() => kit.ffmpegCalls.length >= 1 && manager.get(created.id).status === 'running', '首次 ffmpeg 启动', 2000);
      const firstCall = kit.ffmpegCalls[0];
      const firstChild = firstCall.child;
      const tmp1 = firstCall.outPath;
      const started = Date.now();
      const canceled = await manager.cancel(created.id);
      const elapsed = Date.now() - started;
      const closedAtCancelReturn = firstChild.closed;
      expect(canceled.status === 'canceled', 'cancel 返回时任务应为 canceled，实际 ' + canceled.status);
      expect(closedAtCancelReturn === true, 'cancel 返回前必须已等到子进程退出，实际 closed=' + closedAtCancelReturn);
      expect(firstChild.killSignals.includes('SIGTERM'), 'cancel 应向前台进程发送 SIGTERM，实际 ' + JSON.stringify(firstChild.killSignals));
      expect(elapsed >= 40, 'cancel 应等待子进程延迟退出（>=40ms），实际 ' + elapsed + 'ms');
      expect(tmp1.includes(created.id), 'JS 下载临时文件名必须包含 task id：' + tmp1);
      expect(new RegExp('\\.' + escapeRegExp(created.id) + '\\.[0-9a-f]{12}\\.part\\.mp4$').test(tmp1), 'JS 下载临时文件名必须包含 task id + runToken：' + tmp1);
      let retryResult = null;
      let retryError = null;
      try {
        retryResult = await manager.retry(created.id);
      } catch (error) {
        retryError = error;
      }
      expect(!retryError, '取消后立即 retry 不应失败：' + String(retryError && retryError.message));
      if (retryResult) {
        expect(retryResult.id === created.id, 'retry 应复用同任务 id');
        await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status) && kit.ffmpegCalls.length >= 2, '重试后的新 run 完成', 3000);
        const finalTask = manager.get(created.id);
        expect(finalTask.status === 'done', '重试后的任务应完成 done，实际 ' + finalTask.status + '，error=' + finalTask.error);
        expect(finalTask.episodes[0] && finalTask.episodes[0].status === 'done', '重试后的分集应 done');
        expect(kit.ffmpegCalls.length === 2, '首次取消 + 重试应总共启动 2 次 ffmpeg，实际 ' + kit.ffmpegCalls.length);
        if (kit.ffmpegCalls.length >= 2) {
          const secondCall = kit.ffmpegCalls[1];
          const tmp2 = secondCall.outPath;
          expect(tmp1 !== tmp2, '取消后新 run 不得复用旧 run 的临时文件：' + tmp1);
          expect(new RegExp('\\.' + escapeRegExp(created.id) + '\\.[0-9a-f]{12}\\.part\\.mp4$').test(tmp2), '新 run 临时文件名应包含 task id + 新 runToken：' + tmp2);
          expect(!fs.existsSync(tmp1), '旧 run 的临时文件应在取消后清理：' + tmp1);
        }
      }
    } finally {
      if (errors.length) {
        await manager.cancel(created.id).catch(() => {});
        throw new Error(errors.join('；'));
      }
    }
  });
});

scenario('P2-11 取消合并等待进程退出、旧临时清理、立即 retry 正常完成', async () => {
  const kit = makeSpawnKit({
    probeFor: ({ base }) => {
      if (base === 'MergeCancel.mp4') return { codec: 'h264', width: 640, height: 360, duration: 4 };
      return { codec: 'h264', width: 640, height: 360, duration: 2 };
    },
    ffmpegFor: ({ n }) => (n === 1 ? { mode: 'hang', killDelayMs: 70 } : { mode: 'success', write: Buffer.alloc(64, 0x33), delayMs: 5 }),
  });
  const catalog = catalogOf({ mergecancel: { title: 'MergeCancel', episodes: [{ id: 'm1', name: 'E1' }, { id: 'm2', name: 'E2' }] } });
  const provider = successProvider({ m1: mp4Data('M1'), m2: mp4Data('M2') });
  await withManager({ catalog, provider, kit }, async ({ manager }) => {
    const errors = [];
    const expect = (condition, message) => { if (!condition) errors.push(message); };
    let created = null;
    try {
      created = await manager.create({ source: 'hongguo', id: 'mergecancel', quality: 'auto' });
      await waitUntil(() => kit.ffmpegCalls.length >= 1 && manager.get(created.id).status === 'merging', '合并 ffmpeg 启动且进入 merging', 3000);
      if (kit.ffmpegCalls.length >= 1) {
        const firstCall = kit.ffmpegCalls[0];
        const firstChild = firstCall.child;
        const tmp1 = firstCall.outPath;
        const listIndex = firstCall.args.indexOf('-i');
        const listFile1 = listIndex >= 0 ? firstCall.args[listIndex + 1] : '';
        const started = Date.now();
        const canceled = await manager.cancel(created.id);
        const elapsed = Date.now() - started;
        const closedAtCancelReturn = firstChild.closed;
        expect(canceled.status === 'canceled', '取消合并后任务状态应为 canceled，实际 ' + canceled.status);
        expect(canceled.merged && canceled.merged.status === 'canceled', '取消合并后 merged.status 应为 canceled，实际 ' + JSON.stringify(canceled.merged));
        expect(closedAtCancelReturn === true, '取消合并返回前必须等到 ffmpeg 真正退出，实际 closed=' + closedAtCancelReturn);
        expect(firstChild.killSignals.includes('SIGTERM'), '取消合并应发送 SIGTERM，实际 ' + JSON.stringify(firstChild.killSignals));
        expect(elapsed >= 45, '取消合并应等待子进程延迟退出（>=45ms），实际 ' + elapsed + 'ms');
        expect(tmp1.includes(created.id), '合并临时文件名必须包含 task id：' + tmp1);
        const tmpMatch = new RegExp('\\.(' + escapeRegExp(created.id) + ')\\.([0-9a-f]{12})\\.part\\.mp4$').exec(tmp1);
        expect(!!tmpMatch, '合并临时文件名必须包含 task id + runToken：' + tmp1);
        expect(listFile1.includes(created.id), 'concat 清单临时文件名必须包含 task id：' + listFile1);
        if (tmpMatch) expect(listFile1.endsWith('-' + tmpMatch[2] + '.txt'), 'concat 清单应与本次 run 的 runToken 对应：' + listFile1);
        expect(!fs.existsSync(tmp1), '取消合并后旧 run 的临时输出必须删除：' + tmp1);
        expect(listFile1 && !fs.existsSync(listFile1), '取消合并后旧的 concat 清单应删除：' + listFile1);
        let retryResult = null;
        let retryError = null;
        try {
          retryResult = await manager.retry(created.id);
        } catch (error) {
          retryError = error;
        }
        expect(!retryError, '取消合并后立即 retry 不应失败：' + String(retryError && retryError.message));
        if (retryResult) {
          expect(retryResult.id === created.id, '取消合并后 retry 应复用同任务');
          expect(retryResult.merged && retryResult.merged.status === 'none', 'retry 后 merged 应重置为 none，实际 ' + JSON.stringify(retryResult.merged));
          await waitUntil(() => ['done', 'failed'].includes(manager.get(created.id).status), '重试合并任务结束', 4000);
          const finalTask = manager.get(created.id);
          expect(finalTask.status === 'done', '重试合并最终应为 done，实际 ' + finalTask.status + '，error=' + finalTask.error);
          expect(finalTask.merged && finalTask.merged.status === 'done', '重试合并 merged 应为 done，实际 ' + JSON.stringify(finalTask.merged));
          expect(finalTask.merged && finalTask.merged.duration === 4, '重试合并后 probe 时长应为 4s，实际 ' + (finalTask.merged && finalTask.merged.duration));
          expect(kit.ffmpegCalls.length === 2, '取消 + 重试应总计启动 2 次合并 ffmpeg，实际 ' + kit.ffmpegCalls.length);
          if (kit.ffmpegCalls.length >= 2) {
            const tmp2 = kit.ffmpegCalls[1].outPath;
            expect(tmp2 !== tmp1, '重试合并必须使用新 runToken 的独立临时文件：' + tmp1);
            expect(new RegExp('\\.' + escapeRegExp(created.id) + '\\.[0-9a-f]{12}\\.part\\.mp4$').test(tmp2), '重试合并临时文件名应包含 task id + runToken：' + tmp2);
          }
          expect(finalTask.merged && finalTask.merged.file === '/api/downloads/' + created.id + '/file', '合并成品对外地址应为固定下载 URL，实际 ' + JSON.stringify(finalTask.merged && finalTask.merged.file));
          expect(fs.existsSync(path.join(finalTask.dir, 'MergeCancel.mp4')), '重试成功后磁盘上应存在合并成品 MergeCancel.mp4，实际目录 ' + (fs.existsSync(finalTask.dir) ? JSON.stringify(fs.readdirSync(finalTask.dir)) : '缺失'));
        }
      }
      if (errors.length) throw new Error(errors.join('；'));
    } finally {
      if (errors.length && created) await manager.cancel(created.id).catch(() => {});
    }
  });
});

let failed = 0;
console.log('target=' + TARGET);
for (const item of scenarios) {
  const started = Date.now();
  try {
    await item.fn();
    console.log('PASS ' + item.name + ' (' + (Date.now() - started) + 'ms)');
  } catch (error) {
    failed += 1;
    console.log('FAIL ' + item.name + ' (' + (Date.now() - started) + 'ms): ' + String((error && error.message) || error));
    if (process.env.P2_STACK) console.log(String(error && error.stack || error));
  }
}
console.log((failed ? 'FAILED ' : 'PASS ') + (scenarios.length - failed) + '/' + scenarios.length + ' scenarios');
process.exitCode = failed ? 1 : 0;
