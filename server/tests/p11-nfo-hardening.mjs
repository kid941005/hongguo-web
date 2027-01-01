// P11：下载 NFO 审查整改回归。覆盖可信下载根、链接越界、受管文件清单、设置并发与启动恢复。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createDownloads } from '../downloads.mjs';
import { writeSeriesNfo, removeSeriesFiles, episodeBaseName, mediaLibraryRoot, libraryFolderBase } from '../nfo.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (cond, msg) => assert.ok(cond, msg);
async function rejects(promise, pattern, code) {
  let error = null; try { await promise; } catch (e) { error = e; }
  check(error, '期望被拒绝'); if (pattern) assert.match(String(error.message || error), pattern);
  if (code) assert.equal(error.code, code); return error;
}
async function waitUntil(fn, label, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) { if (fn()) return; if (Date.now() >= end) throw new Error('等待超时：' + label); await sleep(5); }
}
async function withEnv(name, value, fn) {
  const old = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return await fn(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; }
}
function mp4Data(tag) {
  const data = Buffer.alloc(16, 0x78); data.writeUInt32BE(16, 0); data.write('ftyp', 4, 'ascii'); data.write(String(tag).slice(0, 8), 8, 'ascii'); return data;
}
class FakeChild extends EventEmitter {
  constructor(spec) {
    super(); this.spec = spec; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); this.closed = false; this.timers = new Set();
    queueMicrotask(() => { const timer = setTimeout(() => { this.timers.delete(timer); if (this.closed) return; try { if (spec.write) fs.writeFileSync(spec.outPath, spec.write); if (spec.stdout) this.stdout.emit('data', Buffer.from(spec.stdout)); this.closed = true; this.emit('close', 0, null); } catch (e) { this.emit('error', e); this.closed = true; this.emit('close', -1, null); } }, spec.delayMs ?? 1); this.timers.add(timer); });
  }
  kill() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); if (!this.closed) { this.closed = true; this.emit('close', null, 'SIGTERM'); } return true; }
}
function spawnFake(cmd, args) {
  const isProbe = args.some((arg) => String(arg).includes('-show_entries')) || /ffprobe(?:\.exe)?$/i.test(path.basename(String(cmd)));
  if (isProbe) return new FakeChild({ stdout: JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', width: 640, height: 360 }], format: { duration: '2', size: '16' } }) });
  return new FakeChild({ write: Buffer.alloc(16), outPath: args[args.length - 1] });
}
function catalogOf(titles) { return { async detail(source, id) { return { source, seriesId: id, title: titles[id] || id, cover: '', finished: true, builtin: true, desc: '', tags: [], episodes: [{ id: id + 'e1', name: '第一集' }] }; } }; }
const provider = { async stream(id) { const data = mp4Data(id); return { codec: 'h264', channel: 'test', total: data.length, async chunk(start, end) { return data.subarray(start, Math.min(data.length, end + 1)); } }; } };
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
async function open(data, titles = {}, env = {}) {
  const logs = [];
  const manager = createDownloads({ catalog: catalogOf(titles), provider, dataDir: data, ffmpeg: 'ffmpeg', selfBase: 'http://127.0.0.1:9', token: '', concurrency: 1, log: (line) => logs.push(String(line)), spawn: spawnFake });
  await manager.ready; return { manager, logs };
}
async function stop(manager) {
  for (const task of manager.list().tasks) if (['queued', 'running', 'merging'].includes(task.status)) await Promise.race([manager.cancel(task.id).catch(() => {}), sleep(500)]);
  await waitUntil(() => manager.active() === 0, '下载队列空闲').catch(() => {}); await sleep(15);
}
async function tempDir(label) { return fsp.mkdtemp(path.join(os.tmpdir(), 'hg-p11-' + label + '-')); }
async function cleanup(dir) { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }); }

let passed = 0, failed = 0;
async function test(name, fn) { const at = Date.now(); try { await fn(); passed += 1; console.log('PASS ' + name + ' (' + (Date.now() - at) + 'ms)'); } catch (e) { failed += 1; console.log('FAIL ' + name + ' (' + (Date.now() - at) + 'ms): ' + String((e && e.stack) || e)); } }

await test('P11-01 媒体库剧集或季目录为 junction/symlink 时拒绝写入，外部目录没有文件', async () => {
  const dir = await tempDir('link');
  try {
    const root = path.join(dir, 'library'); const outside = path.join(dir, 'outside'); const raw = path.join(dir, 'raw.mp4');
    await fsp.mkdir(root); await fsp.mkdir(outside); await fsp.writeFile(raw, mp4Data('RAW'));
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    const evil = path.join(root, 'Evil'); await fsp.symlink(outside, evil, kind);
    const base = { libraryRoot: root, meta: { title: 'Evil' }, episodes: [{ index: 0, name: '第一集', rawFile: raw }] };
    await rejects(writeSeriesNfo({ ...base, folder: 'Evil' }), /符号链接|普通文件/, 'NFO_UNSAFE_PATH');
    assert.deepEqual(await fsp.readdir(outside), [], '外部目录不得出现 tvshow.nfo/Season 01');
    const good = path.join(root, 'Good'); await fsp.mkdir(good); const seasonLink = path.join(good, 'Season 01'); await fsp.symlink(outside, seasonLink, kind);
    await rejects(writeSeriesNfo({ ...base, folder: 'Good' }), /符号链接|普通文件|不是本功能创建/, 'NFO_UNSAFE_PATH');
    assert.deepEqual(await fsp.readdir(outside), [], '季目录链接也不得写入外部');
    assert.deepEqual((await fsp.readdir(good)), ['Season 01'], '关闭写入的文件句柄后不得残留 NFO/临时文件');
    const rootLink = path.join(dir, 'root-link'); await fsp.symlink(outside, rootLink, kind);
    await rejects(writeSeriesNfo({ ...base, libraryRoot: rootLink, folder: 'Any' }), /符号链接/, 'NFO_UNSAFE_PATH');
    assert.deepEqual(await fsp.readdir(outside), [], '媒体库根为链接时同样拒绝');
  } finally { await cleanup(dir); }
});

await test('P11-02 刷新与删除只清理登记清单；用户自建 mp4/nfo 海报字幕永久保留，目录不递归删除', async () => {
  const dir = await tempDir('manifest');
  try {
    const root = path.join(dir, 'library'); await fsp.mkdir(root); const raw = path.join(dir, 'raw.mp4'); await fsp.writeFile(raw, mp4Data('RAW'));
    const meta = { title: '整理测试' };
    const first = await writeSeriesNfo({ libraryRoot: root, folder: '整理测试', meta, episodes: [{ index: 0, name: '第一集', rawFile: raw }, { index: 1, name: '第二集', rawFile: raw }] });
    const series = first.dir; const season = path.join(series, 'Season 01');
    const userMp4 = path.join(season, '用户自建 - 特别篇.mp4'); const userNfo = path.join(season, '用户自建 - 特别篇.nfo'); const srt = path.join(season, 'my.srt'); const poster = path.join(series, 'poster.jpg'); const fanart = path.join(series, 'fanart.jpg');
    for (const [file, text] of [[userMp4, 'user-video'], [userNfo, 'user-nfo'], [srt, 'sub'], [poster, 'poster'], [fanart, 'fan']]) await fsp.writeFile(file, text);
    const second = await writeSeriesNfo({ libraryRoot: root, folder: '整理测试', meta, episodes: [{ index: 0, name: '第一集', rawFile: raw }], managedFiles: first.managed });
    const oldBase1 = episodeBaseName('整理测试', '第二集', 1);
    check(!fs.existsSync(path.join(season, oldBase1 + '.mp4')) && !fs.existsSync(path.join(season, oldBase1 + '.nfo')), '上次登记且本次不再需要的分集应清理');
    for (const file of [userMp4, userNfo, srt, poster, fanart]) check(fs.existsSync(file), '用户文件不得被刷新删除：' + path.basename(file));
    const removed = await removeSeriesFiles({ libraryRoot: root, folder: '整理测试', entry: { files: second.managed, tvshow: true } });
    check(removed.removed >= 3, '登记的分集与 tvshow.nfo 应被清理');
    check(!fs.existsSync(path.join(series, 'tvshow.nfo')), '受管 tvshow.nfo 可清理');
    for (const file of [userMp4, userNfo, srt, poster, fanart]) check(fs.existsSync(file), '删除最后任务后用户文件仍须保留：' + path.basename(file));
    check(fs.existsSync(season), '仍有用户文件时季目录不得被删除');
  } finally { await cleanup(dir); }
});

await test('P11-03 并发部分更新串行合并，无设置丢失，最后磁盘与内存一致', async () => {
  const dir = await tempDir('settings');
  try {
    await withEnv('DOWNLOAD_DIR', undefined, async () => {
      const { manager } = await open(dir);
      try {
        let wantNfo = manager.getSettings().nfo;
        const wantThreads = manager.getSettings().threads;
        for (let i = 0; i < 6; i += 1) {
          const subdir = 'batch-' + i; wantNfo = !wantNfo;
          const results = await Promise.all([manager.setSettings({ subdir }), manager.setSettings({ nfo: wantNfo })]);
          // 每个返回值是各自操作完成时的快照；先完成者看到自己的目录修改，后完成者必须同时看到两项合并结果。
          check(results[0].subdir === subdir && results[1].subdir === subdir && results[1].nfo === wantNfo, '后一个 partial 更新必须保留前一个目录修改');
          const now = manager.getSettings(); check(now.subdir === subdir && now.nfo === wantNfo, '内存为合并后的最新值');
          const disk = JSON.parse(await fsp.readFile(path.join(dir, 'downloads', 'settings.json'), 'utf8'));
          assert.deepEqual(disk, { subdir, nfo: wantNfo, threads: wantThreads }, 'settings.json 不得只保留后到的更新（含默认线程数）');
        }
      } finally { await stop(manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-04 DOWNLOAD_DIR 与媒体库重叠时拒绝该默认值并回退安全目录；Windows 大写别名不可绕过', async () => {
  const dir = await tempDir('overlap');
  try {
    await withEnv('DOWNLOAD_DIR', 'media-library/Show', async () => {
      await withEnv('DOWNLOAD_NFO', '1', async () => {
        const { manager, logs } = await open(dir);
        try {
          const st = manager.getSettings(); assert.equal(st.subdir, 'downloads'); assert.equal(st.dir, path.join(dir, 'downloads'));
          check(logs.some((line) => line.includes('downloads_default_dir_rejected')), '应记录拒绝事件');
          check(!fs.existsSync(path.join(dir, 'media-library', 'Show')), '不得按重叠环境值创建目录');
          if (process.platform === 'win32') await rejects(manager.setSettings({ subdir: 'MEDIA-LIBRARY' }), /重叠/, 'BAD_INPUT');
        } finally { await stop(manager); }
      });
    });
  } finally { await cleanup(dir); }
});

await test('P11-05 篡改 tasks.json 指向媒体库或任意 DATA_DIR 目录时任务被忽略，remove 无法递归删除该目录', async () => {
  const dir = await tempDir('tamper');
  try {
    const stateDir = path.join(dir, 'downloads'); await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(path.join(stateDir, '.hongguo-downloads-root'), 'hongguo-web managed downloads root v2\n');
    const victim = path.join(dir, 'media-library', 'Victim'); await fsp.mkdir(path.join(victim, 'Season 01'), { recursive: true });
    await fsp.writeFile(path.join(victim, 'poster.jpg'), 'poster'); await fsp.writeFile(path.join(victim, 'Season 01', 'video.mp4'), 'video');
    const arbitrary = path.join(dir, 'Arbitrary'); await fsp.mkdir(arbitrary); await fsp.writeFile(path.join(arbitrary, 'keep.txt'), 'keep');
    const base = { source: 'hongguo', title: '伪任务', status: 'failed', episodes: [{ index: 0, epId: 'x', name: '1', file: 'x.mp4', status: 'done' }], createdAt: 1, updatedAt: 2 };
    const state = { version: 1, tasks: [ { ...base, id: 'dl-a-abcdef', dir: victim }, { ...base, id: 'dl-b-abcdef', dir: arbitrary } ], librarySeries: {}, downloadRoots: [arbitrary, victim] };
    await fsp.writeFile(path.join(stateDir, 'tasks.json'), JSON.stringify(state));
    const { manager } = await open(dir);
    try {
      assert.equal(manager.list().tasks.length, 0, '不在受信下载根的直接子目录均不得载入');
      await rejects(manager.remove('dl-a-abcdef'), /不存在/, 'NOT_FOUND'); await rejects(manager.remove('dl-b-abcdef'), /不存在/, 'NOT_FOUND');
      check(fs.existsSync(path.join(victim, 'Season 01', 'video.mp4')) && fs.existsSync(path.join(victim, 'poster.jpg')), '媒体库受害目录内容完整');
      check(fs.existsSync(path.join(arbitrary, 'keep.txt')), '任意 DATA_DIR 目录内容完整');
    } finally { await stop(manager); }
  } finally { await cleanup(dir); }
});

await test('P11-06 伪造重名 librarySeries 映射不会误删另一部剧；最后任务删除只清理本剧自有目录', async () => {
  const dir = await tempDir('alias');
  try {
    await withEnv('DOWNLOAD_NFO', '1', async () => {
      const titles = { a: '甲剧', b: '乙剧' }; const first = await open(dir, titles);
      let idA = '', idB = '', aDir = '', bDir = '';
      try {
        const ta = await first.manager.create({ source: 'hongguo', id: 'a', mode: 'all', merge: false, quality: 'auto' }); idA = ta.id;
        await waitUntil(() => first.manager.get(idA).status === 'done' && first.manager.get(idA).library.status === 'done', '甲剧生成');
        const tb = await first.manager.create({ source: 'hongguo', id: 'b', mode: 'all', merge: false, quality: 'auto' }); idB = tb.id;
        await waitUntil(() => first.manager.get(idB).status === 'done' && first.manager.get(idB).library.status === 'done', '乙剧生成');
        const a = first.manager.get(idA), b = first.manager.get(idB); aDir = a.dir; bDir = b.dir;
        assert.equal(a.library.dir, aDir, 'NFO 直接写任务目录'); assert.equal(b.library.dir, bDir);
        check(aDir !== bDir, '正常情况两剧目录不同');
        check(!fs.existsSync(path.join(dir, 'media-library')), '不再创建 media-library 镜像');
        await stop(first.manager);
        // 篡改 tasks.json：给乙剧伪造一份指向甲剧目录的旧版 librarySeries 映射（旧硬链镜像已废弃，不再授予任何删除/修改权）
        const stateFile = path.join(dir, 'downloads', 'tasks.json'); const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        state.librarySeries = state.librarySeries || {};
        state.librarySeries['hongguo|b'] = { folder: path.basename(aDir), files: ['tvshow.nfo', 'poster.jpg', '001-第一集.mp4', '001-第一集.nfo'], tvshow: true };
        await fsp.writeFile(stateFile, JSON.stringify(state));
        await fsp.writeFile(path.join(aDir, 'poster.jpg'), 'user-poster');
        const second = await open(dir, titles);
        try {
          assert.equal(second.manager.list().tasks.length, 2);
          await second.manager.remove(idB);
          check(fs.existsSync(aDir), '删除乙剧不得清理甲剧目录');
          assert.equal(await fsp.readFile(path.join(aDir, 'poster.jpg'), 'utf8'), 'user-poster', '甲剧目录内用户海报仍存在');
          check(fs.existsSync(path.join(aDir, 'tvshow.nfo')), '甲剧 tvshow.nfo 仍存在');
          check(fs.existsSync(path.join(aDir, '001-第一集.mp4')) && fs.existsSync(path.join(aDir, '001-第一集.nfo')), '甲剧分集与同名 NFO 仍存在');
          check(!fs.existsSync(bDir), '乙剧自有任务目录随最后任务删除');
          check(second.manager.get(idA).library.status === 'done' && second.manager.get(idA).library.episodes === 1, '甲剧 library 状态不受影响');
          await second.manager.remove(idA);
          check(!fs.existsSync(aDir), '删除本剧最后任务时整个自有任务目录被清理（不再保留海报）');
          const after = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
          assert.equal(after.tasks.length, 0); assert.deepEqual(after.librarySeries, {}, '旧映射已清理');
          check(!fs.existsSync(path.join(dir, 'media-library')), '全程不创建 media-library');
        } finally { await stop(second.manager); await stop(first.manager); }
      } finally { await stop(first.manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-07 重启恢复：开启 NFO 时幂等补做 pending 写入任务目录；关闭时标记 disabled 且不写文件', async () => {
  const dir = await tempDir('recover');
  try {
    await withEnv('DOWNLOAD_NFO', '1', async () => {
      const titles = { a: '恢复测试剧' }; const first = await open(dir, titles);
      let id = ''; let taskDir = '';
      try {
        const created = await first.manager.create({ source: 'hongguo', id: 'a', mode: 'all', merge: false, quality: 'auto' }); id = created.id;
        await waitUntil(() => first.manager.get(id).status === 'done' && first.manager.get(id).library.status === 'done', '首次生成');
        taskDir = first.manager.get(id).library.dir; assert.equal(taskDir, first.manager.get(id).dir, 'NFO 写入任务目录');
        assert.equal(first.manager.get(id).library.mode, 'episodes');
        await stop(first.manager);
        await sleep(1100); // 等旧实例的延迟进度落盘结束，再改写磁盘状态模拟重启
        const stateFile = path.join(dir, 'downloads', 'tasks.json'); const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        state.tasks[0].library = { status: 'pending', dir: '', episodes: 0, error: '', mode: '', at: 0 };
        await fsp.writeFile(stateFile, JSON.stringify(state));
        // 模拟上次关闭/崩溃留下未写入的 NFO：删掉任务目录里的 tvshow 与分集 NFO，保留已下载视频
        const rawBefore = fs.readdirSync(taskDir).filter((n) => n.endsWith('.mp4')); assert.equal(rawBefore.length, 1, '任务目录应有原始分集');
        for (const name of fs.readdirSync(taskDir)) if (name.endsWith('.nfo')) await fsp.rm(path.join(taskDir, name));
        const second = await open(dir, titles);
        try {
          const repaired = second.manager.get(id); assert.equal(repaired.library.status, 'done'); assert.equal(repaired.library.episodes, 1);
          assert.equal(repaired.library.mode, 'episodes'); assert.equal(repaired.library.dir, taskDir, '启动补做仍写入任务目录');
          check(fs.existsSync(path.join(taskDir, 'tvshow.nfo')), '启动补做在任务目录生成 tvshow.nfo');
          check(fs.existsSync(path.join(taskDir, '001-第一集.nfo')), '启动补做在任务目录生成分集同名 NFO');
          for (const name of rawBefore) check(fs.existsSync(path.join(taskDir, name)), '启动补做保留已下载分集：' + name);
          check(!fs.existsSync(path.join(taskDir, 'Season 01')), '不创建 Season 目录');
          check(!fs.existsSync(path.join(dir, 'media-library')), '恢复不创建旧媒体库');
        } finally { await stop(second.manager); }
        await sleep(50);
        const thirdState = JSON.parse(await fsp.readFile(stateFile, 'utf8')); thirdState.tasks[0].library = { status: 'pending', dir: '', episodes: 0, error: '', mode: '', at: 0 };
        await fsp.writeFile(stateFile, JSON.stringify(thirdState));
        for (const name of fs.readdirSync(taskDir)) if (name.endsWith('.nfo')) await fsp.rm(path.join(taskDir, name));
        await fsp.writeFile(path.join(dir, 'downloads', 'settings.json'), JSON.stringify({ subdir: 'downloads', nfo: false }));
        await withEnv('DOWNLOAD_NFO', '0', async () => {
          const third = await open(dir, titles);
          try {
            const task = third.manager.get(id); assert.equal(task.library.status, 'disabled');
            check(!fs.existsSync(path.join(taskDir, 'tvshow.nfo')), '关闭自动 NFO 时恢复不得重新写入 tvshow.nfo');
            check(!fs.existsSync(path.join(dir, 'media-library')), '关闭自动 NFO 时恢复不得偷偷写入旧媒体库');
            assert.deepEqual(fs.readdirSync(taskDir).filter((n) => n.endsWith('.mp4')), rawBefore, '关闭自动 NFO 不影响已下载分集');
          } finally { await stop(third.manager); }
        });
      } finally { await stop(first.manager); }
    });
  } finally { await cleanup(dir); }
});


await test('P11-08 旧版状态迁移：证据匹配的任务只读接管并保留播放/NFO所需文件；删除任务不删除旧目录', async () => {
  const dir = await tempDir('legacy');
  try {
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const stateDir = path.join(dir, 'downloads'); await fsp.mkdir(stateDir, { recursive: true });
      await fsp.writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({ subdir: 'media', nfo: false }));
      const current = path.join(dir, 'media', '旧剧一'); const older = path.join(dir, 'old-downloads', '旧剧二');
      await fsp.mkdir(current, { recursive: true }); await fsp.mkdir(older, { recursive: true });
      await fsp.writeFile(path.join(current, '001-第一集.mp4'), mp4Data('OLDONE'));
      await fsp.writeFile(path.join(older, '002-第二集.mp4'), mp4Data('OLDTWO'));
      const legacyTask = (id, title, taskDir, index, name, file) => ({ id, source: 'hongguo', seriesId: id, title, dir: taskDir, status: 'done', episodes: [{ index, epId: 'x', name, status: 'done', file }], merged: { status: 'none', file: '', bytes: 0, error: '', mode: '' }, createdAt: 1, updatedAt: 2 });
      const ta = legacyTask('dl-legacy-aaaaaa', '旧剧一', current, 0, '第一集', '001-第一集.mp4');
      const tb = legacyTask('dl-legacy-bbbbbb', '旧剧二', older, 1, '第二集', '002-第二集.mp4');
      await fsp.writeFile(path.join(stateDir, 'tasks.json'), JSON.stringify({ version: 1, tasks: [ta, tb], librarySeries: {} }));
      const { manager, logs } = await open(dir);
      try {
        const tasks = manager.list().tasks; assert.equal(tasks.length, 2, '旧任务不得因缺少 downloadRoots 被静默丢弃 ' + JSON.stringify(logs));
        assert.deepEqual(new Set(tasks.map((task) => task.id)), new Set([ta.id, tb.id]));
        const saved = JSON.parse(await fsp.readFile(path.join(stateDir, 'tasks.json'), 'utf8'));
        assert.equal(saved.version, 2, '迁移后状态版本为 2');
        assert.equal(saved.tasks.length, 2); assert.equal(saved.downloadRoots.length, 2, '当前保存目录与旧自定义目录都成为受信根');
        for (const dirPath of [current, older]) {
          assert.equal(fs.readFileSync(path.join(dirPath, '.hongguo-download-legacy'), 'utf8').trim(), 'hongguo-web legacy download directory v1 (read-only)', '旧任务只补只读接管标记');
          check(!fs.existsSync(path.join(dirPath, '.hongguo-download-owner')), '迁移不得把旧目录升级为可写/可删除的完整归属');
        }
        check(tasks.every((task) => task.legacyDir === true), '旧任务标记为只读接管');
        assert.equal(fs.readFileSync(path.join(dir, 'old-downloads', '.hongguo-downloads-root'), 'utf8').trim(), 'hongguo-web managed downloads root v2', '旧根标记规范为 v2');
        await manager.remove(ta.id); await manager.remove(tb.id);
        assert.equal(manager.list().tasks.length, 0, '删除任务记录成功');
        assert.equal(await fsp.readFile(path.join(current, '001-第一集.mp4'), 'utf8'), mp4Data('OLDONE').toString(), '旧目录与文件必须原样保留');
        assert.equal(await fsp.readFile(path.join(older, '002-第二集.mp4'), 'utf8'), mp4Data('OLDTWO').toString(), '旧自定义目录文件必须原样保留');
        check(logs.some((line) => line.includes('download_remove_legacy_preserved')), '记录只读旧目录保留事件');
      } finally { await stop(manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-09 旧版状态也不能把当前根下的既有用户目录伪造成任务；无证据目录不加标记不删除', async () => {
  const dir = await tempDir('legacyforged');
  try {
    const stateDir = path.join(dir, 'downloads'); await fsp.mkdir(stateDir, { recursive: true });
    const victim = path.join(stateDir, 'UserStuff'); await fsp.mkdir(victim); await fsp.writeFile(path.join(victim, 'important.txt'), 'keep');
    const fake = { id: 'dl-legacy-cccccc', source: 'hongguo', seriesId: 'dl-legacy-cccccc', title: 'UserStuff', dir: victim, status: 'done', episodes: [{ index: 0, epId: 'x', name: '第一集', status: 'done', file: '001-第一集.mp4' }], createdAt: 1, updatedAt: 2 };
    await fsp.writeFile(path.join(stateDir, 'tasks.json'), JSON.stringify({ version: 1, tasks: [fake], librarySeries: {} }));
    const { manager } = await open(dir);
    try {
      assert.equal(manager.list().tasks.length, 0, '缺失证据的旧用户目录不得被迁移接受');
      await rejects(manager.remove(fake.id), /不存在/, 'NOT_FOUND');
      assert.equal(await fsp.readFile(path.join(victim, 'important.txt'), 'utf8'), 'keep');
      check(!fs.existsSync(path.join(victim, '.hongguo-download-owner')), '无证据目录不得写入归属标记');
      check(!fs.existsSync(path.join(victim, '.hongguo-download-legacy')), '无证据目录也不得写入只读标记');
    } finally { await stop(manager); }
  } finally { await cleanup(dir); }
});

await test('P11-10 受信根下同名 junction 不可被复用写入或借任务删除；新下载避开链接新建真实目录', async () => {
  const dir = await tempDir('tasklink');
  try {
    const root = path.join(dir, 'downloads'); const outside = path.join(dir, 'outside'); await fsp.mkdir(root, { recursive: true }); await fsp.mkdir(outside);
    await fsp.writeFile(path.join(root, '.hongguo-downloads-root'), 'hongguo-web managed downloads root v2\n');
    await fsp.writeFile(path.join(outside, '.hongguo-download-owner'), 'hongguo-web managed download directory v1\n');
    await fsp.writeFile(path.join(outside, 'payload.txt'), 'keep-outside');
    const kind = process.platform === 'win32' ? 'junction' : 'dir'; const evil = path.join(root, 'EvilLink'); await fsp.symlink(outside, evil, kind);
    const fake = { id: 'dl-evil01-abcdef', source: 'hongguo', seriesId: 'evil', title: 'EvilLink', dir: evil, status: 'done', episodes: [{ index: 0, epId: 'x', name: '第一集', status: 'done', file: '001-第一集.mp4' }], createdAt: 1, updatedAt: 2 };
    await fsp.writeFile(path.join(root, 'tasks.json'), JSON.stringify({ version: 2, downloadRoots: [root], tasks: [fake], librarySeries: {} }));
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const { manager } = await open(dir, { evil: 'EvilLink' });
      try {
        assert.equal(manager.list().tasks.length, 0, '指向链接目录的伪造任务不得载入');
        await rejects(manager.remove(fake.id), /不存在/, 'NOT_FOUND');
        const task = await manager.create({ source: 'hongguo', id: 'evil', mode: 'all', merge: false, quality: 'auto' });
        await waitUntil(() => manager.get(task.id).status === 'done', '新任务避开链接后完成');
        const done = manager.get(task.id); assert.equal(path.basename(done.dir), 'EvilLink-2', '不得复用同名链接目录，应使用新目录');
        check(!(fs.lstatSync(done.dir).isSymbolicLink()), '新任务目录必须是真实目录');
        assert.equal(fs.readFileSync(path.join(outside, 'payload.txt'), 'utf8'), 'keep-outside', '链接指向的外部目录不得被写入');
        assert.deepEqual(fs.readdirSync(outside).sort(), ['.hongguo-download-owner', 'payload.txt']);
        await manager.remove(task.id);
        check(!fs.existsSync(done.dir), '删除只清理本模块真实任务目录');
        check(fs.existsSync(evil) && fs.existsSync(path.join(outside, 'payload.txt')), '受信根下用户的链接及其外部内容不受影响');
      } finally { await stop(manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-11 伪造 librarySeries 清单不授予删除权：只清理本服务自有任务目录，不触碰旧媒体库用户文件与链接外部目标', async () => {
  const dir = await tempDir('stmanifest');
  const external = await tempDir('stmanifest-ext');
  try {
    await withEnv('DOWNLOAD_NFO', '1', async () => {
      const titles = { a: '清单测试剧' }; const first = await open(dir, titles); let id = ''; let taskDir = ''; let linked = false;
      try {
        const task = await first.manager.create({ source: 'hongguo', id: 'a', mode: 'all', merge: false, quality: 'auto' }); id = task.id;
        await waitUntil(() => first.manager.get(id).status === 'done' && first.manager.get(id).library.status === 'done', '首次生成清单测试');
        taskDir = first.manager.get(id).library.dir; assert.equal(taskDir, first.manager.get(id).dir, 'NFO 写入任务目录');
        // 自有任务目录内的用户文件 + 指向外部目录的链接（递归清理只能删除链接本身，不得跟随）
        await fsp.writeFile(path.join(taskDir, '用户视频.mp4'), 'user-video'); await fsp.writeFile(path.join(taskDir, '用户元数据.nfo'), 'user-nfo');
        await fsp.mkdir(path.join(external, 'payload')); await fsp.writeFile(path.join(external, 'payload', 'outside.txt'), 'outside-keep');
        await fsp.symlink(external, path.join(taskDir, '外部链接'), process.platform === 'win32' ? 'junction' : 'dir'); linked = true;
        // 旧版 media-library 里用户自己的目录/文件（无本服务归属标记与磁盘清单）
        const victim = path.join(dir, 'media-library', '清单测试剧'); const victimSeason = path.join(victim, 'Season 01');
        await fsp.mkdir(victimSeason, { recursive: true });
        await fsp.writeFile(path.join(victimSeason, '用户视频.mp4'), 'legacy-user-video'); await fsp.writeFile(path.join(victimSeason, '用户元数据.nfo'), 'legacy-user-nfo');
      } finally { await stop(first.manager); }
      await sleep(50);
      // 伪造 tasks.json 中的旧 librarySeries 清单：声明旧媒体库目录里的用户文件与本服务分集都属于该映射
      const stateFile = path.join(dir, 'downloads', 'tasks.json'); const saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
      saved.librarySeries = saved.librarySeries || {};
      saved.librarySeries['hongguo|a'] = { folder: '清单测试剧', files: ['用户视频.mp4', '用户元数据.nfo', '001-第一集.mp4', '001-第一集.nfo'], tvshow: true };
      await fsp.writeFile(stateFile, JSON.stringify(saved));
      await withEnv('DOWNLOAD_NFO', '0', async () => {
        const second = await open(dir, titles);
        try {
          assert.equal(second.manager.list().tasks.length, 1, '任务仍应正常加载');
          await second.manager.remove(id);
          const victim = path.join(dir, 'media-library', '清单测试剧'); const victimSeason = path.join(victim, 'Season 01');
          assert.equal(await fsp.readFile(path.join(victimSeason, '用户视频.mp4'), 'utf8'), 'legacy-user-video', '伪造的 mp4 清单不得导致旧媒体库用户视频被删');
          assert.equal(await fsp.readFile(path.join(victimSeason, '用户元数据.nfo'), 'utf8'), 'legacy-user-nfo', '伪造的 nfo 清单不得导致旧媒体库用户元数据被删');
          check(fs.existsSync(victim) && fs.statSync(victim).isDirectory(), '不属于本服务的旧媒体库目录不得被改写或删除');
          check(fs.existsSync(path.join(external, 'payload', 'outside.txt')), '链接外部目标内容不得被清理');
          assert.equal(await fsp.readFile(path.join(external, 'payload', 'outside.txt'), 'utf8'), 'outside-keep');
          check(!fs.existsSync(taskDir), '本服务自有任务目录（含用户文件与链接本身）随最后任务整体清理');
          const after = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
          assert.equal(after.tasks.length, 0, '任务记录已删除');
          check(!after.librarySeries || !Object.prototype.hasOwnProperty.call(after.librarySeries, 'hongguo|a') || typeof after.librarySeries['hongguo|a'] === 'object', '伪造映射不得产生删除副作用');
          check(linked, '测试需构造任务目录内指向外部的链接');
        } finally { await stop(second.manager); }
      });
    });
  } finally { await cleanup(dir); await cleanup(external); }
});

await test('P11-12 写入中途失败前先登记并集，生成文件无孤儿；排除故障后删除能按清单完全收敛', async () => {
  const dir = await tempDir('partial');
  try {
    const root = path.join(dir, 'library'); await fsp.mkdir(root); const raw = path.join(dir, 'raw.mp4'); await fsp.writeFile(raw, mp4Data('RAW'));
    const meta = { title: '失败收敛测试' };
    const first = await writeSeriesNfo({ libraryRoot: root, folder: '失败收敛测试', meta, episodes: [{ index: 0, name: '第一集', rawFile: raw }] });
    const season = path.join(first.dir, 'Season 01'); const secondBase = episodeBaseName('失败收敛测试', '第二集', 1); const obstacle = path.join(season, secondBase + '.mp4'); await fsp.mkdir(obstacle);
    await rejects(writeSeriesNfo({ libraryRoot: root, folder: '失败收敛测试', meta, episodes: [{ index: 0, name: '第一集', rawFile: raw }, { index: 1, name: '第二集', rawFile: raw }], managedFiles: [] }), /非普通文件|占用/, null);
    const generated = fs.readdirSync(season).filter((name) => name !== path.basename(obstacle));
    check(generated.includes(episodeBaseName('失败收敛测试', '第一集', 0) + '.mp4'), '失败前已写入的第一集视频由清单登记');
    check(!generated.some((name) => name.startsWith('.hg-nfo-')), '失败不遗留本模块临时文件');
    const manifest = JSON.parse(await fsp.readFile(path.join(first.dir, '.hongguo-nfo-manifest.json'), 'utf8'));
    const generatedNoHidden = generated.filter((name) => !name.startsWith('.'));
    check(generatedNoHidden.every((name) => manifest.files.includes(name)), '失败后所有生成文件都在磁盘受管清单内');
    check(manifest.files.includes(episodeBaseName('失败收敛测试', '第二集', 1) + '.nfo'), '已写出的第二集 NFO 已被登记');
    await fsp.rmdir(obstacle);
    await removeSeriesFiles({ libraryRoot: root, folder: '失败收敛测试' });
    check(!fs.existsSync(first.dir), '故障排除后删除最后任务仅按清单成功清理，无孤儿文件或目录残留');
  } finally { await cleanup(dir); }
});

await test('P11-13 已保存的符号链接下载根回退安全默认并记录原因，设置接口给出可读 BAD_INPUT，外部目录无写入', async () => {
  const dir = await tempDir('savedlink');
  try {
    const outside = path.join(dir, 'outside'); await fsp.mkdir(outside);
    const stateDir = path.join(dir, 'downloads'); await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(path.join(stateDir, 'settings.json'), JSON.stringify({ subdir: 'linkroot', nfo: false }));
    const kind = process.platform === 'win32' ? 'junction' : 'dir'; await fsp.symlink(outside, path.join(dir, 'linkroot'), kind);
    const { manager, logs } = await open(dir);
    try {
      assert.equal(manager.getSettings().subdir, 'downloads', '非法保存根回退到安全默认目录');
      check(logs.some((line) => line.includes('downloads_saved_dir_rejected')), '记录保存根被拒绝的事件');
      assert.deepEqual(await fsp.readdir(outside), [], '回退过程不得访问或写入链接目标');
      const error = await rejects(manager.setSettings({ subdir: 'linkroot' }), /符号链接|保存目录/, 'BAD_INPUT');
      check(error && error.message, '设置接口错误可读且结构化');
      assert.deepEqual(await fsp.readdir(outside), [], '拒绝设置后外部目录仍为空');
      assert.equal(manager.getSettings().subdir, 'downloads', '拒绝设置不改变当前有效目录');
    } finally { await stop(manager); }
  } finally { await cleanup(dir); }
});

await test('P11-14 下载目录分配永不复用用户同名目录；多部同名剧自动追加后缀且用户文件不动', async () => {
  const dir = await tempDir('allocate');
  try {
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const { manager } = await open(dir, { a: '同名剧', b: '同名剧' });
      try {
        const root = path.join(dir, 'downloads'); const userDir = path.join(root, '同名剧'); await fsp.mkdir(userDir); await fsp.writeFile(path.join(userDir, '用户文件.txt'), 'keep');
        const ta = await manager.create({ source: 'hongguo', id: 'a', mode: 'all', merge: false, quality: 'auto' });
        await waitUntil(() => manager.get(ta.id).status === 'done', '第一部完成');
        const tb = await manager.create({ source: 'hongguo', id: 'b', mode: 'all', merge: false, quality: 'auto' });
        await waitUntil(() => manager.get(tb.id).status === 'done', '第二部完成');
        assert.equal(path.basename(manager.get(ta.id).dir), '同名剧-2'); assert.equal(path.basename(manager.get(tb.id).dir), '同名剧-3');
        await manager.remove(ta.id); await manager.remove(tb.id);
        assert.equal(await fsp.readFile(path.join(userDir, '用户文件.txt'), 'utf8'), 'keep', '删除任务不得触碰用户同名目录');
      } finally { await stop(manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-15 伪造可匹配的旧状态不能获得写入/删除权：只读保留预置文件，重试拒绝，新下载另建目录', async () => {
  const dir = await tempDir('legacyforgeowned');
  try {
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const stateDir = path.join(dir, 'downloads'); const victim = path.join(stateDir, 'UserStuff');
      await fsp.mkdir(victim, { recursive: true });
      const oldVideo = mp4Data('FORGEDVICTIM');
      await fsp.writeFile(path.join(victim, '001-第一集.mp4'), oldVideo);
      await fsp.writeFile(path.join(victim, 'important.txt'), 'keep-user-data');
      const fake = { id: 'dl-legacy-dddddd', source: 'hongguo', seriesId: 'dl-legacy-dddddd', title: 'UserStuff', dir: victim, status: 'failed', episodes: [{ index: 0, epId: 'x', name: '第一集', status: 'done', file: '001-第一集.mp4' }], merged: { status: 'none', file: '', bytes: 0, error: '', mode: '' }, createdAt: 1, updatedAt: 2 };
      await fsp.writeFile(path.join(stateDir, 'tasks.json'), JSON.stringify({ version: 1, tasks: [fake], librarySeries: {} }));
      const { manager, logs } = await open(dir, { dllegacy: 'UserStuff', next: 'UserStuff' });
      try {
        const loaded = manager.list().tasks;
        assert.equal(loaded.length, 1, '可匹配的旧任务仍可读取');
        assert.equal(loaded[0].legacyDir, true, '匹配证据仅授予只读接管身份');
        check(fs.existsSync(path.join(victim, '.hongguo-download-legacy')), '只写旧版只读标记');
        check(!fs.existsSync(path.join(victim, '.hongguo-download-owner')), '不得写完整归属标记');
        await rejects(manager.retry(fake.id), /旧版任务目录仅只读接管/, 'BAD_INPUT');
        await manager.remove(fake.id);
        assert.equal(manager.list().tasks.length, 0, '伪造任务记录可移除');
        assert.equal(await fsp.readFile(path.join(victim, '001-第一集.mp4'), 'utf8'), oldVideo.toString(), '伪造旧状态关联的预置视频不得被删除');
        assert.equal(await fsp.readFile(path.join(victim, 'important.txt'), 'utf8'), 'keep-user-data', '同目录其他用户文件不得被删除');
        check(logs.some((line) => line.includes('download_remove_legacy_preserved')), '删除记录明确为保留旧文件');
        check(!fs.existsSync(path.join(victim, '.hongguo-download-owner')), '只读目录始终不会升级为可删除归属');
        const fresh = await manager.create({ source: 'hongguo', id: 'next', mode: 'all', merge: false, quality: 'auto' });
        await waitUntil(() => manager.get(fresh.id).status === 'done', '新下载在独立受管目录完成');
        const done = manager.get(fresh.id);
        assert.equal(path.basename(done.dir), 'UserStuff-2', '旧目录占用的同名目录不得复用为可写任务目录');
        assert.equal(done.legacyDir, false, '新下载为完整受管目录');
        assert.equal(fs.readFileSync(path.join(done.dir, '.hongguo-download-owner'), 'utf8').trim(), 'hongguo-web managed download directory v1');
        check(!fs.existsSync(path.join(done.dir, '.hongguo-download-legacy')), '新目录不写旧版只读标记');
        await manager.remove(fresh.id);
        check(!fs.existsSync(done.dir), '只有本服务新建的完整归属目录才递归删除');
        assert.equal(await fsp.readFile(path.join(victim, '001-第一集.mp4'), 'utf8'), oldVideo.toString(), '删除新任务不影响保留的旧目录');
      } finally { await stop(manager); }
    });
  } finally { await cleanup(dir); }
});
await test('P11-16 切换下载子目录后重启仍恢复旧受信根及旧任务，不丢历史也不覆盖状态', async () => {
  const dir = await tempDir('root-restore');
  try {
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const titles = { a: '旧根短剧', b: '新根短剧' }; let oldDir = ''; let oldId = ''; let newId = '';
      const first = await open(dir, titles);
      try {
        const ta = await first.manager.create({ source: 'hongguo', id: 'a', mode: 'all', merge: false, quality: 'auto' }); oldId = ta.id; oldDir = ta.dir;
        await waitUntil(() => first.manager.get(oldId).status === 'done', '旧根任务完成');
        await first.manager.setSettings({ subdir: 'new-root' });
        const tb = await first.manager.create({ source: 'hongguo', id: 'b', mode: 'all', merge: false, quality: 'auto' }); newId = tb.id;
        await waitUntil(() => first.manager.get(newId).status === 'done', '新根任务完成');
        assert.equal(path.basename(path.dirname(first.manager.get(oldId).dir)), 'downloads');
        assert.equal(path.basename(path.dirname(first.manager.get(newId).dir)), 'new-root');
      } finally { await stop(first.manager); }
      const second = await open(dir, titles);
      try {
        const ids = second.manager.list().tasks.map((task) => task.id);
        check(ids.includes(oldId), '切换目录并重启后旧根下已完成任务仍可读取且不得被覆盖丢失');
        check(ids.includes(newId), '新根下任务同样可读取');
        assert.equal(second.manager.get(oldId).status, 'done'); assert.equal(second.manager.get(oldId).legacyDir, false);
        const stateFile = path.join(dir, 'downloads', 'tasks.json'); const saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        assert.equal(saved.tasks.length, 2, '重启后的持久化状态必须保留两个任务');
        check(saved.downloadRoots.some((root) => root.toLowerCase().endsWith(path.sep + 'new-root')), '历史根列表保留新根');
        check(!second.logs.some((line) => line.includes('downloads_root_restore_skipped')), '仍存在且带标记的旧根应直接恢复，不产生跳过日志');
        await second.manager.remove(oldId);
        check(!fs.existsSync(oldDir), '恢复归属后旧任务可正常删除');
      } finally { await stop(second.manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-17 v1 自定义旧根迁移首次重启后仍可读取；再次重启不丢历史任务', async () => {
  const dir = await tempDir('legacy-second-root');
  try {
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const oldRoot = path.join(dir, 'legacy-root'); const taskId = 'dl-legacy-abcdef'; const taskDir = path.join(oldRoot, '旧格式短剧'); const video = mp4Data('LEGACYOK');
      await fsp.mkdir(taskDir, { recursive: true }); await fsp.writeFile(path.join(taskDir, '001-第一集.mp4'), video);
      const stateDir = path.join(dir, 'downloads'); await fsp.mkdir(stateDir, { recursive: true });
      const oldTask = { id: taskId, source: 'hongguo', seriesId: taskId, title: '旧格式短剧', dir: taskDir, status: 'failed', episodes: [{ index: 0, epId: 'x', name: '第一集', status: 'done', file: '001-第一集.mp4' }], merged: { status: 'none', file: '', bytes: 0, error: '', mode: '' }, createdAt: 1, updatedAt: 2 };
      await fsp.writeFile(path.join(stateDir, 'tasks.json'), JSON.stringify({ version: 1, tasks: [oldTask], librarySeries: {} }));
      const first = await open(dir, { legacy: '旧格式短剧' });
      try {
        assert.equal(first.manager.list().tasks.length, 1); assert.equal(first.manager.get(taskId).legacyDir, true);
      } finally { await stop(first.manager); }
      const migrated = JSON.parse(await fsp.readFile(path.join(stateDir, 'tasks.json'), 'utf8'));
      check(Array.isArray(migrated.downloadRoots) && migrated.downloadRoots.some((root) => root.toLowerCase() === oldRoot.toLowerCase()), '迁移后状态包含旧根');
      const second = await open(dir, { legacy: '旧格式短剧' });
      try {
        assert.equal(second.manager.list().tasks.length, 1, '第二次启动仍须保留已迁移的旧任务');
        assert.equal(second.manager.get(taskId).legacyDir, true, '第二次启动仍为只读旧任务');
        const again = JSON.parse(await fsp.readFile(path.join(stateDir, 'tasks.json'), 'utf8'));
        assert.equal(again.tasks.length, 1, '再次持久化不能覆盖丢掉旧任务');
        check(!second.logs.some((line) => line.includes('downloads_state_task_skipped')), '合法迁移根下的任务不应在第二次启动被跳过');
        assert.equal(await fsp.readFile(path.join(taskDir, '001-第一集.mp4'), 'utf8'), video.toString());
      } finally { await stop(second.manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-18 无完成证据且带临时分集的旧任务不清掉记录：原 tasks.json 原样隔离备份，临时文件原地保留', async () => {
  const dir = await tempDir('skipped-backup');
  try {
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const taskId = 'dl-legacy-bbbbbb'; const taskDir = path.join(dir, 'downloads', '半成品短剧'); const partial = path.join(taskDir, '001-第一集.mp4.dl-old-abc.part');
      await fsp.mkdir(taskDir, { recursive: true }); await fsp.writeFile(partial, 'partial-bytes');
      const stateDir = path.join(dir, 'downloads');
      const oldTask = { id: taskId, source: 'hongguo', seriesId: taskId, title: '半成品短剧', dir: taskDir, status: 'failed', episodes: [{ index: 0, epId: 'x', name: '第一集', status: 'pending', file: '001-第一集.mp4' }], merged: { status: 'none', file: '', bytes: 0, error: '', mode: '' }, createdAt: 1, updatedAt: 2 };
      const raw = JSON.stringify({ version: 1, tasks: [oldTask], librarySeries: {} });
      const stateFile = path.join(stateDir, 'tasks.json'); await fsp.writeFile(stateFile, raw);
      const { manager, logs } = await open(dir, { partial: '半成品短剧' });
      try {
        assert.equal(manager.list().tasks.length, 0, '无证据旧任务不冒充受管任务加载');
        const files = await fsp.readdir(stateDir); const backups = files.filter((name) => name.startsWith('tasks.json.skipped-') && name.endsWith('.json'));
        assert.equal(backups.length, 1, '过滤前必须在状态目录保存原始快照备份');
        assert.equal(await fsp.readFile(path.join(stateDir, backups[0]), 'utf8'), raw, '备份必须与覆盖前原始 JSON 字节一致');
        check(!files.some((name) => name.startsWith('tasks.json.corrupt-')), '合法 JSON 不应误记为损坏状态');
        check(logs.some((line) => line.includes('downloads_state_skipped_backup')), '记录隔离备份事件');
        assert.equal(await fsp.readFile(partial, 'utf8'), 'partial-bytes', '无法认领的临时文件原地保留，不删除用户文件');
        await sleep(20);
        const second = await open(dir, { partial: '半成品短剧' });
        try { assert.equal(second.manager.list().tasks.length, 0); assert.equal((await fsp.readdir(stateDir)).filter((name) => name.startsWith('tasks.json.skipped-')).length, 1, '已清洗状态再次加载不重复制造备份'); }
        finally { await stop(second.manager); }
      } finally { await stop(manager); }
    });
  } finally { await cleanup(dir); }
});

await test('P11-19 篡改磁盘清单 files 或追加伪造签名条目都不授予删除权；用户分集文件在刷新与删除时均保留', async () => {
  const dir = await tempDir('signed-manifest');
  try {
    const root = path.join(dir, 'library'); await fsp.mkdir(root); const raw = path.join(dir, 'raw.mp4'); await fsp.writeFile(raw, mp4Data('SIGNED'));
    const title = '签名清单测试'; const meta = { title }; const episodes = [{ index: 0, name: '第一集', rawFile: raw }, { index: 1, name: '第二集', rawFile: raw }];
    const first = await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes }); const season = path.join(first.dir, 'Season 01'); const manifestFile = path.join(first.dir, '.hongguo-nfo-manifest.json'); const ownerFile = path.join(first.dir, '.hongguo-library-owner');
    const userMp4Name = '用户自建 - 未登记.mp4'; const userNfoName = '用户自建 - 未登记.nfo';
    await fsp.writeFile(path.join(season, userMp4Name), 'user-video-keep'); await fsp.writeFile(path.join(season, userNfoName), 'user-nfo-keep');
    const tamper = async () => {
      const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8')); assert.equal(manifest.version, 2); check(Array.isArray(manifest.entries) && manifest.entries.length >= 3, '磁盘清单应有签名条目');
      manifest.files = Array.from(new Set([...manifest.files, userMp4Name, userNfoName]));
      const valid = manifest.entries.find((entry) => entry.kind === 'season' && entry.name.endsWith('.mp4'));
      check(valid && typeof valid.signature === 'string' && valid.identity, '应有带签名和文件身份的已生成视频条目');
      for (const name of [userMp4Name, userNfoName]) manifest.entries.push({ ...valid, name, signature: valid.signature });
      await fsp.writeFile(manifestFile, JSON.stringify(manifest));
    };
    await tamper();
    await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes: [{ index: 0, name: '第一集', rawFile: raw }], managedFiles: [...first.managed, userMp4Name, userNfoName] });
    assert.equal(await fsp.readFile(path.join(season, userMp4Name), 'utf8'), 'user-video-keep', '刷新时伪造签名条目的用户 mp4 不得删除');
    assert.equal(await fsp.readFile(path.join(season, userNfoName), 'utf8'), 'user-nfo-keep', '刷新时 files 追加/伪造条目的用户 nfo 不得删除');
    check(!fs.existsSync(path.join(season, episodeBaseName(title, '第二集', 1) + '.mp4')), '真实受管且身份吻合的旧分集仍可正常清理');
    await tamper();
    await rejects(removeSeriesFiles({ libraryRoot: root, folder: title }), /无法验证条目.*保留归属标记/);
    assert.equal(await fsp.readFile(path.join(season, userMp4Name), 'utf8'), 'user-video-keep', '清单异常时用户 mp4 不得删除');
    check(fs.existsSync(ownerFile) && fs.existsSync(manifestFile), '存在无法验证条目时删除必须保留归属标记和清单');
    check(fs.existsSync(path.join(season, episodeBaseName(title, '第一集', 0) + '.mp4')), '无法验证整份清单的使用权时不能用部分信任集合删除任何文件');
    // 刷新可修复清单：重写两集，随后仅在人类可读 files 索引中追加用户文件名；签名条目全部有效，删除应只清理受管文件。
    await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes });
    const repaired = JSON.parse(await fsp.readFile(manifestFile, 'utf8')); repaired.files = Array.from(new Set([...repaired.files, userMp4Name, userNfoName])); await fsp.writeFile(manifestFile, JSON.stringify(repaired));
    await removeSeriesFiles({ libraryRoot: root, folder: title });
    assert.equal(await fsp.readFile(path.join(season, userMp4Name), 'utf8'), 'user-video-keep', '删除时清单 files 索引中的用户 mp4 不得删除');
    assert.equal(await fsp.readFile(path.join(season, userNfoName), 'utf8'), 'user-nfo-keep', '删除时清单 files 索引中的用户 nfo 不得删除');
    check(!fs.existsSync(path.join(season, episodeBaseName(title, '第一集', 0) + '.mp4')), '删除能清理签名与身份均吻合的受管视频');
    check(!fs.existsSync(path.join(season, episodeBaseName(title, '第二集', 1) + '.mp4')), '删除能清理全部已登记受管视频');
    check(!fs.existsSync(path.join(first.dir, 'tvshow.nfo')), '删除能清理签名的 tvshow.nfo');
    check(!fs.existsSync(manifestFile) && !fs.existsSync(ownerFile), '完整可验证清单删除后移除清单与归属标记，保留仍有用户内容的目录');
  } finally { await cleanup(dir); }
});

await test('P11-20 清单损坏、密钥或清单缺失时删除保留归属与文件，刷新可重新认领修复', async () => {
  const dir = await tempDir('manifest-repair');
  try {
    const root = path.join(dir, 'library'); await fsp.mkdir(root); const raw = path.join(dir, 'raw.mp4'); await fsp.writeFile(raw, mp4Data('REPAIR'));
    const title = '清单修复测试'; const meta = { title }; const episodes = [{ index: 0, name: '第一集', rawFile: raw }, { index: 1, name: '第二集', rawFile: raw }];
    const first = await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes }); const season = path.join(first.dir, 'Season 01'); const manifestFile = path.join(first.dir, '.hongguo-nfo-manifest.json'); const ownerFile = path.join(first.dir, '.hongguo-library-owner'); const keyFile = path.join(dir, '.hongguo-nfo-library.key');
    const video0 = path.join(season, episodeBaseName(title, '第一集', 0) + '.mp4'); const video1 = path.join(season, episodeBaseName(title, '第二集', 1) + '.mp4');
    await fsp.writeFile(manifestFile, '{broken');
    await rejects(removeSeriesFiles({ libraryRoot: root, folder: title }), /清单损坏.*保留归属标记/);
    check(fs.existsSync(manifestFile) && fs.existsSync(ownerFile) && fs.existsSync(video0) && fs.existsSync(video1) && fs.existsSync(path.join(first.dir, 'tvshow.nfo')), '损坏 JSON 时不得清理任何受管文件或归属证据');
    await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes });
    check(JSON.parse(await fsp.readFile(manifestFile, 'utf8')).version === 2, '刷新可重建损坏清单并保留归属');
    await fsp.unlink(keyFile);
    await rejects(removeSeriesFiles({ libraryRoot: root, folder: title }), /密钥缺失.*保留归属标记/);
    check(fs.existsSync(manifestFile) && fs.existsSync(ownerFile) && fs.existsSync(video0) && fs.existsSync(video1), '密钥丢失时不得清理受管文件或归属证据');
    await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes });
    check(fs.existsSync(keyFile), '刷新可在缺失时重新生成本机清单密钥');
    await fsp.unlink(manifestFile);
    await rejects(removeSeriesFiles({ libraryRoot: root, folder: title }), /清单缺失.*保留归属标记/);
    check(fs.existsSync(ownerFile) && fs.existsSync(video0) && fs.existsSync(video1), '清单缺失时不得凭空集合删除文件或丢弃归属');
    await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes });
    await removeSeriesFiles({ libraryRoot: root, folder: title });
    check(!fs.existsSync(video0) && !fs.existsSync(video1) && !fs.existsSync(first.dir), '修复后的受管剧集可正常清理');
  } finally { await cleanup(dir); }
});

await test('P11-21 v1 迁移资格逐任务核验：合法同父目录任务不能替伪造兄弟任务背书或泄露用户文件', async () => {
  const dir = await tempDir('legacy-sibling-forge');
  try {
    await withEnv('DOWNLOAD_NFO', '0', async () => {
      const stateDir = path.join(dir, 'downloads');
      const goodDir = path.join(stateDir, 'ShowA'); await fsp.mkdir(goodDir, { recursive: true });
      const goodVideo = mp4Data('LEGITVIDEO'); await fsp.writeFile(path.join(goodDir, '001-第一集.mp4'), goodVideo);
      const victimDir = path.join(stateDir, 'UserDir'); await fsp.mkdir(victimDir, { recursive: true });
      await fsp.writeFile(path.join(victimDir, 'private.txt'), 'TOPSECRET-USER-DATA');
      const good = { id: 'dl-legacy-aaaaaa', source: 'hongguo', seriesId: 'dl-legacy-aaaaaa', title: 'ShowA', dir: goodDir, status: 'failed', episodes: [{ index: 0, epId: 'x', name: '第一集', status: 'done', file: '001-第一集.mp4' }], merged: { status: 'none', file: '', bytes: 0, error: '', mode: '' }, createdAt: 1, updatedAt: 2 };
      const forged = { ...good, id: 'dl-legacy-bbbbbb', title: 'UserDir', dir: victimDir, episodes: [{ index: 0, epId: 'x', name: '第一集', status: 'done', file: 'private.txt' }] };
      const raw = JSON.stringify({ version: 1, tasks: [good, forged], librarySeries: {} });
      await fsp.writeFile(path.join(stateDir, 'tasks.json'), raw);
      let saved = null; let logs = []; let firstLogs = [];
      for (let round = 0; round < 2; round++) {
        const opened = await open(dir); const manager = opened.manager; logs = opened.logs; if (round === 0) firstLogs = logs.slice();
        try {
          assert.deepEqual(manager.list().tasks.map((task) => task.id), [good.id], '仅证据通过的任务进入列表，伪造任务不能借同父目录合法任务被认领');
          assert.equal(manager.get(good.id).legacyDir, true);
          await rejects(manager.serveFile({ method: 'GET', headers: {} }, { writeHead() { throw new Error('不应写出响应'); }, end() {}, on() {} }, forged.id, 0), /不存在/, 'NOT_FOUND');
          check(!fs.existsSync(path.join(victimDir, '.hongguo-download-legacy')), '伪造任务目录不写只读归属标记');
          check(!fs.existsSync(path.join(victimDir, '.hongguo-download-owner')), '伪造任务目录不写完整归属标记');
          assert.equal(await fsp.readFile(path.join(victimDir, 'private.txt'), 'utf8'), 'TOPSECRET-USER-DATA');
          const files = await fsp.readdir(stateDir); const backups = files.filter((name) => name.startsWith('tasks.json.skipped-') && name.endsWith('.json'));
          check(backups.length >= 1, '被拒的原始任务必须进入原文备份');
          let hasOriginal = false; for (const b of backups) if (await fsp.readFile(path.join(stateDir, b), 'utf8') === raw) hasOriginal = true;
          check(hasOriginal, '备份保存含伪造任务的原始状态全文，不静默丢弃');
          saved = JSON.parse(await fsp.readFile(path.join(stateDir, 'tasks.json'), 'utf8'));
          assert.deepEqual(saved.tasks.map((task) => task.id), [good.id], '清洗后的状态只保留证据通过的旧任务');
        } finally { await stop(manager); }
      }
      assert.deepEqual(saved.tasks.map((task) => task.id), [good.id]);
      check(firstLogs.some((line) => line.includes('downloads_root_migration_skipped') && line.includes(forged.id)), '首次迁移按伪造任务自身证据拒绝并记录 taskId');
      check(firstLogs.some((line) => line.includes('downloads_state_task_skipped') && line.includes(forged.id)), '首次加载对被拒伪造任务记录跳过原因');
    });
  } finally { await cleanup(dir); }
});

await test('P11-22 1100 集（2201 条清单）越过旧 512KiB 限制仍可刷新、删除并完整收敛', async () => {
  const dir = await tempDir('large-manifest');
  try {
    const root = path.join(dir, 'library'); await fsp.mkdir(root); const rawDir = path.join(dir, 'raws'); await fsp.mkdir(rawDir);
    const total = 1100; const title = '大剧集清单'; const episodes = [];
    for (let i = 0; i < total; i++) { const rawFile = path.join(rawDir, String(i).padStart(4, '0') + '.mp4'); await fsp.writeFile(rawFile, mp4Data('L' + i)); episodes.push({ index: i, name: '第' + (i + 1) + '集', rawFile }); }
    const first = await writeSeriesNfo({ libraryRoot: root, folder: title, meta: { title }, episodes });
    assert.equal(first.episodes, total);
    const manifestFile = path.join(first.dir, '.hongguo-nfo-manifest.json'); const manifestStat = await fsp.stat(manifestFile); const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
    assert.equal(manifest.entries.length, 2201, '应为 1100 个分集文件（2200 条）加 tvshow 的签名清单'); check(manifestStat.size > 512 * 1024 && manifestStat.size <= 8 * 1024 * 1024, '真实大剧集清单应越过旧 512KiB 但小于当前统一上限，大小=' + manifestStat.size);
    const refreshed = await writeSeriesNfo({ libraryRoot: root, folder: title, meta: { title }, episodes: [episodes[0]] });
    assert.equal(refreshed.episodes, 1);
    const season = path.join(first.dir, 'Season 01'); const names = await fsp.readdir(season);
    check(names.includes(episodeBaseName(title, '第1集', 0) + '.mp4') && names.includes(episodeBaseName(title, '第1集', 0) + '.nfo'), '保留当前第一集');
    check(!names.includes(episodeBaseName(title, '第2集', 1) + '.mp4') && !names.includes(episodeBaseName(title, '第1100集', 1099) + '.mp4'), '刷新能读取大清单并清理旧的 1099 集受管文件');
    const small = JSON.parse(await fsp.readFile(manifestFile, 'utf8')); assert.equal(small.entries.length, 3, '刷新后清单压实为当前 1 集加 tvshow');
    await removeSeriesFiles({ libraryRoot: root, folder: title });
    check(!fs.existsSync(first.dir), '删除大剧集媒体库目录并完整收敛，无不可读清单遗留');
  } finally { await cleanup(dir); }
});

await test('P11-23 既有剧集刷新在首个文件写入前失败不丢旧身份；删除领取不完整时保留归属，排除障碍后刷新与删除收敛', async () => {
  const dir = await tempDir('refresh-preserve');
  try {
    const root = path.join(dir, 'library'); await fsp.mkdir(root); const raw = path.join(dir, 'raw.mp4'); await fsp.writeFile(raw, mp4Data('PRESERVE'));
    const title = '刷新身份保留测试'; const meta = { title }; const episodes = [{ index: 0, name: '第一集', rawFile: raw }, { index: 1, name: '第二集', rawFile: raw }];
    const first = await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes }); const season = path.join(first.dir, 'Season 01'); const manifestFile = path.join(first.dir, '.hongguo-nfo-manifest.json'); const ownerFile = path.join(first.dir, '.hongguo-library-owner'); const tvshow = path.join(first.dir, 'tvshow.nfo');
    const seasonFiles = await fsp.readdir(season); assert.equal(seasonFiles.length, 4);
    await fsp.unlink(tvshow); await fsp.mkdir(tvshow);
    await rejects(writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes }), /非普通文件|占用|目标/);
    const afterFail = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
    check(afterFail.version === 2 && afterFail.entries.length === 5 && afterFail.entries.every((entry) => entry.identity && typeof entry.identity.ino === 'string'), '写前登记不得把已有有效身份覆盖为待写 identity=null');
    await rejects(removeSeriesFiles({ libraryRoot: root, folder: title }), /待登记、被替换或无法确认归属.*保留归属标记/);
    check(fs.existsSync(ownerFile) && fs.existsSync(manifestFile), '存在无法确认归属的待清理目标时保留归属证据');
    check((await fsp.readdir(season)).length === 4, '预检发现问题时不得先行删除任何已验证的受管分集文件');
    await fsp.rmdir(tvshow);
    await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes });
    const repaired = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
    check(repaired.entries.length === 5 && repaired.entries.every((entry) => entry.identity && typeof entry.identity.ino === 'string'), '排除障碍后可重新登记全部真实身份');
    await removeSeriesFiles({ libraryRoot: root, folder: title });
    check(!fs.existsSync(first.dir), '修复后删除任务能完整清理，不遗留孤儿媒体目录');
  } finally { await cleanup(dir); }
});

await test('P11-24 已签名的待登记 identity=null 条目对应真实文件时，删除保留归属与全部文件；刷新登记身份后方可清理', async () => {
  const dir = await tempDir('pending-existing');
  try {
    const root = path.join(dir, 'library'); await fsp.mkdir(root); const raw = path.join(dir, 'raw.mp4'); await fsp.writeFile(raw, mp4Data('PENDING'));
    const title = '待登记占位测试'; const meta = { title }; const episodes = [{ index: 0, name: '第一集', rawFile: raw }];
    const first = await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes }); const season = path.join(first.dir, 'Season 01'); const manifestFile = path.join(first.dir, '.hongguo-nfo-manifest.json'); const ownerFile = path.join(first.dir, '.hongguo-library-owner');
    const keyText = (await fsp.readFile(path.join(dir, '.hongguo-nfo-library.key'), 'utf8')).trim(); const key = Buffer.from(keyText, 'base64url');
    const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8')); const pendingName = episodeBaseName(title, '第一集', 0) + '.mp4'; const slot = manifest.entries.findIndex((entry) => entry.kind === 'season' && entry.name === pendingName); check(slot >= 0, '应存在视频签名条目');
    const sig = crypto.createHmac('sha256', key).update(JSON.stringify(['hongguo-nfo-manifest-v2', 'season', pendingName, null])).digest('base64url');
    manifest.entries[slot] = { kind: 'season', name: pendingName, identity: null, signature: sig }; await fsp.writeFile(manifestFile, JSON.stringify(manifest));
    await rejects(removeSeriesFiles({ libraryRoot: root, folder: title }), /待登记、被替换或无法确认归属.*保留归属标记/);
    check(fs.existsSync(ownerFile) && fs.existsSync(manifestFile) && (await fsp.readdir(season)).length === 2, 'identity=null 的目标实际存在时不能当作空条目并丢弃归属');
    await writeSeriesNfo({ libraryRoot: root, folder: title, meta, episodes });
    const fixed = JSON.parse(await fsp.readFile(manifestFile, 'utf8')); check(fixed.entries.every((entry) => entry.identity && typeof entry.identity.ino === 'string'), '刷新将待登记占位替换为真实签名身份');
    await removeSeriesFiles({ libraryRoot: root, folder: title }); check(!fs.existsSync(first.dir), '登记身份后可正常清理');
  } finally { await cleanup(dir); }
});

console.log('SUMMARY P11 passed=' + passed + ' failed=' + failed);
process.exitCode = failed ? 1 : 0;
