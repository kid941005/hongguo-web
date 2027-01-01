// P10：下载 NFO / 媒体库导出。离线测试，不需要真实 ffmpeg、网络或媒体服务器。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createDownloads } from '../downloads.mjs';
import {
  NFO_XML_HEADER, buildTvshowNfo, buildEpisodeNfo, normalizeNfoTags, normalizeNfoText,
  libraryFolderBase, isLibraryFolderName, episodeBaseName, writeSeriesNfo, mediaLibraryRoot,
} from '../nfo.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function check(cond, msg) { assert.ok(cond, msg); }
async function waitUntil(fn, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() >= deadline) throw new Error('等待超时：' + label);
    await sleep(5);
  }
}
async function rejects(promise, pattern, code, msg) {
  let error = null;
  try { await promise; } catch (caught) { error = caught; }
  check(!!error, msg || '期望被拒绝');
  if (pattern) assert.match(String(error.message || error), pattern, msg || '错误文案');
  if (code) assert.equal(error.code, code, msg || '错误码');
  return error;
}
async function withEnv(name, value, fn) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return await fn(); } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
  }
}
function mp4Data(tag) {
  const data = Buffer.alloc(16, 0x78);
  data.writeUInt32BE(16, 0); data.write('ftyp', 4, 'ascii'); data.write(String(tag).slice(0, 8), 8, 'ascii');
  return data;
}
function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out); else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

class FakeChild extends EventEmitter {
  constructor(spec = {}) {
    super(); this.spec = spec; this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); this.closed = false; this.timers = new Set();
    queueMicrotask(() => {
      if (spec.onSpawn) spec.onSpawn(this);
      const timer = setTimeout(() => {
        this.timers.delete(timer); if (this.closed) return;
        try {
          if (spec.write) fs.writeFileSync(spec.outPath, spec.write);
          if (spec.stdout) this.stdout.emit('data', Buffer.from(spec.stdout));
          this.closed = true; this.emit('close', 0, null);
        } catch (error) { this.emit('error', error); this.closed = true; this.emit('close', -1, null); }
      }, spec.delayMs ?? 1);
      this.timers.add(timer);
    });
  }
  kill() { for (const timer of this.timers) clearTimeout(timer); this.timers.clear(); if (!this.closed) { this.closed = true; this.emit('close', null, 'SIGTERM'); } return true; }
}
// 仅模拟 ffprobe（分集后校验）；所有下载测试关闭合并，不触发转码。
function makeKit() {
  return { spawn(cmd, args) {
    const isProbe = args.some((arg) => String(arg).includes('-show_entries')) || /ffprobe(?:\.exe)?$/i.test(path.basename(String(cmd)));
    if (isProbe) {
      return new FakeChild({ stdout: JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', width: 640, height: 360 }], format: { duration: '2', size: '16' } }) });
    }
    return new FakeChild({ write: Buffer.alloc(16), outPath: args[args.length - 1] });
  } };
}
function catalogOf(defs) {
  return {
    async detail(source, seriesId) {
      const def = defs[seriesId]; if (!def) throw new Error('未知测试剧集 ' + seriesId);
      return {
        source, seriesId, title: def.title || seriesId, cover: def.cover || '', finished: def.finished !== false, builtin: true,
        desc: def.desc || '', tags: def.tags || [],
        year: def.year, area: def.area, rating: def.rating, actors: def.actors, director: def.director, premiered: def.premiered,
        episodes: def.episodes.map((item, index) => typeof item === 'string' ? { id: item, name: '第' + (index + 1) + '集' } : { id: item.id, name: item.name || ('第' + (index + 1) + '集') }),
      };
    },
    async play() { throw new Error('意外调用 play'); },
  };
}
function streamOf(data, delayMs = 0) {
  return { codec: 'h264', channel: 'test', total: data.length, async chunk(offset, end) {
    if (delayMs) await sleep(delayMs);
    return data.subarray(offset, Math.min(data.length, end + 1));
  } };
}
function providerOf(handlers = {}) {
  return { async stream(epId) {
    const handler = handlers[epId];
    if (handler instanceof Error) throw handler;
    if (typeof handler === 'function') return await handler(epId);
    return streamOf(handlers[epId] || mp4Data('EP' + epId));
  } };
}
async function openManager({ catalog, provider, dataDir, logs = [], spawn }) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p10-nfo-'));
  const manager = createDownloads({ catalog, provider, dataDir: dir, ffmpeg: 'ffmpeg', selfBase: 'http://127.0.0.1:9', token: '', concurrency: 1,
    log: (...args) => logs.push(args.map(String).join(' ')), spawn: spawn || makeKit().spawn });
  await manager.ready;
  return { manager, dir, logs };
}
async function closeManager({ manager, dir }) {
  try {
    for (const task of manager.list()) if (['queued', 'running', 'merging'].includes(task.status)) await Promise.race([manager.cancel(task.id).catch(() => {}), sleep(800)]);
  } catch {}
  try { await waitUntil(() => manager.active() === 0, '下载队列空闲', 3000); } catch {}
  await sleep(20);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
}
async function withManager(opts, fn) {
  const ctx = await openManager(opts);
  try { return await fn(ctx); } finally { await closeManager(ctx); }
}
function libRootOf(dir) { return path.join(dir, 'media-library'); }
function assertNoNfoTemps(dir) {
  if (!fs.existsSync(dir)) return;
  for (const rel of walk(dir)) check(!path.basename(rel).startsWith('.hg-nfo-'), '不得残留 NFO 临时文件：' + rel);
}

let passed = 0; let failed = 0;
async function test(name, fn) {
  const started = Date.now();
  try { await fn(); passed += 1; console.log('PASS ' + name + ' (' + (Date.now() - started) + 'ms)'); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ' (' + (Date.now() - started) + 'ms): ' + String((error && error.stack) || error)); }
}

await test('P10-01 NFO XML 只写真实元数据并安全转义', async () => {
  const nl = String.fromCharCode(13, 10);
  const badChars = String.fromCharCode(0, 7);
  const lone = String.fromCharCode(0xD800);
  const replacement = String.fromCharCode(0xFFFD);
  const xml = buildTvshowNfo({
    title: 'A & <B> "引" \'单\'',
    description: '第一行' + nl + '第二行' + badChars + '结束' + lone,
    tags: ['悬疑', '悬疑', ' 爱情 ', '', '<tag>&'],
    finished: false, cover: 'https://cdn.example/poster.jpg?a=1&b=2',
  });
  check(xml.startsWith(NFO_XML_HEADER + '\n<tvshow>\n'), '应以标准 XML 声明与 tvshow 根开始');
  check(xml.includes('<title>A &amp; &lt;B&gt; &quot;引&quot; &apos;单&apos;</title>'), '标题必须实体转义');
  check(xml.includes('<plot>第一行\n第二行结束' + replacement + '</plot>'), '剧情应清理控制字符、保留换行并替换孤立代理项：' + xml);
  check(xml.includes('  <genre>悬疑</genre>\n  <genre>爱情</genre>\n  <genre>&lt;tag&gt;&amp;</genre>\n'), '标签去重、修剪并转义');
  check(xml.includes('<status>Continuing</status>'), '未完结状态来自真实 finished=false');
  check(xml.includes('<thumb aspect="poster">https://cdn.example/poster.jpg?a=1&amp;b=2</thumb>'), '封面 URL 转义');
  check(xml.includes('<lockdata>true</lockdata>'), '锁住元数据防止媒体服务器改写 NFO');
  for (const tag of ['year', 'rating', 'actor', 'director']) check(!xml.includes('<' + tag + '>'), '未知字段不得编造：' + tag);
  const minimal = buildTvshowNfo({ title: '仅标题', cover: 'javascript:alert(1)' });
  check(!minimal.includes('<thumb'), '非 http(s) 封面不得写入');
  check(!minimal.includes('<plot>') && !minimal.includes('<genre>') && !minimal.includes('<status>'), '缺失字段不写空标签');
  check(buildTvshowNfo({ title: 'T', finished: true }).includes('<status>Ended</status>'), '完结剧 status=Ended');
  const ep = buildEpisodeNfo({ name: '开端 & <危险>', seriesTitle: 'A & B', index: 0 });
  check(ep.includes('<title>开端 &amp; &lt;危险&gt;</title>') && ep.includes('<showtitle>A &amp; B</showtitle>'), '分集标题/剧名转义');
  check(ep.includes('<season>1</season>') && ep.includes('<episode>1</episode>'), '第一集对应 S01E01');
  const ep5 = buildEpisodeNfo({ index: 4 });
  check(ep5.includes('<title>第 5 集</title>') && ep5.includes('<episode>5</episode>'), '无分集名时回退第 N 集');
  assert.deepEqual(normalizeNfoTags(['x', 'X', ' y ', 'y', 'z']), ['x', 'y', 'z'], '标签大小写不敏感去重');
  check(normalizeNfoText(' a' + String.fromCharCode(0) + 'b ').includes('ab'), 'normalizeNfoText 清理 NUL');
});

await test('P10-02 文件名安全、可解析且不超 UTF-8 字节上限', async () => {
  assert.equal(libraryFolderBase('CON'), '_CON', 'Windows 设备名加前缀');
  assert.equal(libraryFolderBase('...'), '短剧', '空/纯点标题使用回退名');
  assert.equal(isLibraryFolderName('普通 剧名'), true);
  for (const bad of ['', '.', '..', '../逃逸', 'a/b', 'a' + String.fromCharCode(92) + 'b', 'CON', 'con', '尾点.', ' 前空格', '名'.repeat(100)]) {
    assert.equal(isLibraryFolderName(bad), false, '非法媒体库目录名：' + JSON.stringify(bad));
  }
  const longSeries = '超长剧名'.repeat(40);
  const longEp = '很长的分集标题'.repeat(30);
  const base = episodeBaseName(longSeries, longEp, 0);
  check(Buffer.byteLength(base, 'utf8') <= 180, '媒体文件名 UTF-8 上限 180 字节，实际 ' + Buffer.byteLength(base, 'utf8'));
  check(/- S01E01(?: - .*)?$/.test(base), '保留 Emby 可识别的 S01E01 主体（标题过长时可舍弃分集名尾巴）');
  check(episodeBaseName('短剧', '开端', 0).endsWith(' - S01E01 - 开端'), '长度允许时应保留分集名');
  const base2 = episodeBaseName(longSeries, longEp, 1); check(base !== base2 && base2.endsWith('- S01E02'), '不同集号文件名不同且仍可解析：' + base2);
  const dirty = episodeBaseName('A<B>:C?D*E|F', 'x/y' + String.fromCharCode(92) + 'z', 0);
  for (const ch of '<>:"|?*') check(!dirty.includes(ch), 'Windows 非法字符已替换：' + dirty);
  check(dirty.includes('S01E01'), '清洗后仍能解析集号：' + dirty);
  check(episodeBaseName('剧', '第1集', 98).includes(' - S01E99 - '), '第 99 集为 S01E99');
  check(episodeBaseName('剧', '第1集', 99).includes(' - S01E100 - '), '第 100 集为 S01E100');
});

await test('P10-03 媒体库硬链接零额外空间、刷新清理受管旧文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p10-write-'));
  try {
    const rawDir = path.join(dir, 'downloads', 'raw'); await fsp.mkdir(rawDir, { recursive: true });
    const raw1 = path.join(rawDir, '001.mp4'); const raw2 = path.join(rawDir, '002.mp4');
    const bytes1 = Buffer.concat([mp4Data('ONE'), Buffer.from('first-file-body')]);
    const bytes2 = Buffer.concat([mp4Data('TWO'), Buffer.from('second-file-body-longer')]);
    await fsp.writeFile(raw1, bytes1); await fsp.writeFile(raw2, bytes2);
    const root = libRootOf(dir); const title = '测试剧 & <特>'; const folder = libraryFolderBase(title);
    const meta = { title, description: '简介 & <剧情>', tags: ['悬疑', '都市'], cover: 'https://cdn.example/a.jpg', finished: true };
    const episodes = [{ index: 0, name: '第一集 & <开端>', rawFile: raw1 }, { index: 1, name: '第二集', rawFile: raw2 }];
    const result = await writeSeriesNfo({ libraryRoot: root, folder, meta, episodes });
    assert.equal(result.mode, 'hardlink', '同一数据卷应优先硬链接'); assert.equal(result.episodes, 2);
    const seriesDir = path.join(root, folder); const season = path.join(seriesDir, 'Season 01');
    assert.equal(result.dir, seriesDir);
    const tv = await fsp.readFile(path.join(seriesDir, 'tvshow.nfo'), 'utf8');
    check(tv.includes('<title>测试剧 &amp; &lt;特&gt;</title>') && tv.includes('<plot>简介 &amp; &lt;剧情&gt;</plot>') && tv.includes('<genre>悬疑</genre>') && tv.includes('<status>Ended</status>'), 'tvshow.nfo 应写入详情真实元数据并转义');
    const base0 = episodeBaseName(title, '第一集 & <开端>', 0); const base1 = episodeBaseName(title, '第二集', 1);
    for (const [base, raw, bytes, epName] of [[base0, raw1, bytes1, '第一集 & <开端>'], [base1, raw2, bytes2, '第二集']]) {
      const media = path.join(season, base + '.mp4'); const nfo = path.join(season, base + '.nfo');
      check(fs.existsSync(media) && fs.existsSync(nfo), '应生成分集视频与同名 NFO：' + base);
      assert.deepEqual(await fsp.readFile(media), bytes, '硬链接内容与原文件一致');
      const rs = await fsp.stat(raw), ms = await fsp.stat(media); assert.equal(ms.ino, rs.ino, '硬链接共享同一 inode'); assert.equal(ms.dev, rs.dev);
      const epsXml = await fsp.readFile(nfo, 'utf8'); check(epsXml.includes('<title>' + epName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</title>'), '分集 NFO 标题与文件名对应');
    }
    // 受管旧文件与临时残留应清理，用户自己的海报/字幕等非受管文件保留。
    const oldMp4 = path.join(season, '旧剧 - S01E99.mp4'); const oldNfo = path.join(season, '旧剧 - S01E99.nfo');
    const tmp = path.join(season, '.hg-nfo-old.tmp'); const poster = path.join(seriesDir, 'poster.jpg'); const keep = path.join(season, 'keep.srt');
    await fsp.writeFile(oldMp4, 'old'); await fsp.writeFile(oldNfo, 'old'); await fsp.writeFile(tmp, 'old'); await fsp.writeFile(poster, 'poster'); await fsp.writeFile(keep, 'sub');
    const refreshed = await writeSeriesNfo({ libraryRoot: root, folder, meta: { ...meta, description: '更新后的简介' }, episodes: [episodes[0]], managedFiles: result.managed });
    assert.equal(refreshed.episodes, 1, '只传已完成的第 1 集时应刷新为 1 集');
    check(fs.existsSync(path.join(season, base0 + '.mp4')) && fs.existsSync(path.join(season, base0 + '.nfo')), '保留仍存在的第 1 集');
    check(!fs.existsSync(path.join(season, base1 + '.mp4')) && !fs.existsSync(path.join(season, base1 + '.nfo')), '被移除分集的受管 mp4/nfo 应删除');
    check(!fs.existsSync(tmp), '本模块命名临时残留应清理：' + tmp);
    check(fs.existsSync(oldMp4) && fs.existsSync(oldNfo), '用户自建的 mp4/nfo 不在受管清单内，刷新时必须保留');
    check(fs.existsSync(poster) && fs.existsSync(keep), '非受管用户文件 poster.jpg/keep.srt 必须保留');
    check((await fsp.readFile(path.join(seriesDir, 'tvshow.nfo'), 'utf8')).includes('更新后的简介'), '刷新时更新 tvshow.nfo');
    assertNoNfoTemps(seriesDir);
  } finally { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }); }
});

await test('P10-04 硬链接不受支持时复制兜底并保留内容与时间戳', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p10-copy-'));
  try {
    const rawDir = path.join(dir, 'downloads', 'raw'); await fsp.mkdir(rawDir, { recursive: true }); const raw = path.join(rawDir, '001.mp4');
    const bytes = Buffer.concat([mp4Data('COPY'), Buffer.from('copy-fallback-body')]); await fsp.writeFile(raw, bytes);
    const mtime = new Date('2025-01-02T03:04:05.000Z'); await fsp.utimes(raw, mtime, mtime);
    const originalLink = fsp.link;
    for (const code of ['EXDEV', 'EINVAL']) {
      fsp.link = async () => { const error = new Error('模拟文件系统不支持硬链接'); error.code = code; throw error; };
      let result = null;
      try { result = await writeSeriesNfo({ libraryRoot: libRootOf(dir), folder: 'copy-' + code.toLowerCase(), meta: { title: '复制兜底', finished: true }, episodes: [{ index: 0, name: '第一集', rawFile: raw }] }); }
      finally { fsp.link = originalLink; }
      assert.equal(result.mode, 'copy', code + ' 应回退复制而不是失败');
      const media = path.join(result.dir, 'Season 01', episodeBaseName('复制兜底', '第一集', 0) + '.mp4');
      assert.deepEqual(await fsp.readFile(media), bytes, '复制内容一致');
      const ms = await fsp.stat(media); check(Math.abs(ms.mtimeMs - mtime.getTime()) <= 2, '复制件保留源 mtime（±2ms），实际 ' + ms.mtimeMs);
      assertNoNfoTemps(result.dir);
    }
  } finally { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }); }
});

await test('P10-05 写入前校验目录名、空分集与缺失原文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p10-invalid-'));
  try {
    const root = libRootOf(dir); const raw = path.join(dir, 'ok.mp4'); await fsp.writeFile(raw, mp4Data('OK'));
    for (const folder of ['', '.', '..', '../逃逸', 'a/b', 'a' + String.fromCharCode(92) + 'b', 'CON', 'con', '尾点.', ' 前空格']) {
      await rejects(writeSeriesNfo({ libraryRoot: root, folder, meta: { title: 'x' }, episodes: [{ index: 0, name: 'e', rawFile: raw }] }), /目录名不合法/, undefined, '拒绝非法目录：' + JSON.stringify(folder));
    }
    await rejects(writeSeriesNfo({ libraryRoot: root, folder: '合法目录', meta: { title: 'x' }, episodes: [] }), /没有可写入/, undefined, '空分集拒绝');
    await rejects(writeSeriesNfo({ libraryRoot: root, folder: '合法目录', meta: { title: 'x' }, episodes: [{ index: 0, name: 'e', rawFile: path.join(dir, 'missing.mp4') }] }), undefined, 'ENOENT', '缺失原文件时失败而不是写入悬空链接');
  } finally { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }); }
});

await test('P10-06 下载完成自动生成 NFO：分集、NFO 与元数据直接写入任务目录（不再创建硬链接镜像）', async () => {
  await withEnv('DOWNLOAD_NFO', undefined, async () => {
    const catalog = catalogOf({ s1: { title: '自动生成测试剧', desc: '这是真实剧情简介 & <标签>', tags: ['短剧', '逆袭'], finished: false, cover: 'https://cdn.example/s1.jpg', year: '2025', area: '中国大陆', rating: '8.6', actors: ['演员甲', '演员乙'], director: '导演丙', premiered: '2025-03-08', episodes: [{ id: 'ep1', name: '第一集 & <开端>' }, { id: 'ep2', name: '第二集' }] } });
    const provider = providerOf({ ep1: mp4Data('ONE'), ep2: mp4Data('TWO') });
    await withManager({ catalog, provider }, async ({ manager, dir }) => {
      const settings = manager.getSettings();
      check(settings.nfo === true, '默认开启 NFO');
      const created = await manager.create({ source: 'hongguo', id: 's1', mode: 'all', merge: false, quality: 'auto' });
      check(created.library && created.library.status === 'pending', '新任务 library 初始为 pending');
      assert.equal(created.threads, 4, '内置源默认 4 线程');
      assert.equal(created.subdir, 'downloads', '默认保存子目录为 downloads');
      await waitUntil(() => { const t = manager.get(created.id); return t.status === 'done' && t.library && t.library.status === 'done'; }, '下载并自动生成 NFO');
      const done = manager.get(created.id);
      check(done.status === 'done' && !done.error, '下载应完成且无错误：' + done.error);
      assert.equal(done.library.episodes, 2); assert.equal(done.library.mode, 'episodes'); assert.equal(done.library.error, ''); check(done.library.at > 0);
      assert.equal(done.library.dir, done.dir, '分集与 NFO 直接写在任务下载目录');
      check(!fs.existsSync(libRootOf(dir)), '不再创建 DATA_DIR/media-library');
      const files = walk(done.dir).filter((n) => !path.basename(n).startsWith('.hongguo-'));
      const mp4s = files.filter((n) => n.endsWith('.mp4')); const nfos = files.filter((n) => n.endsWith('.nfo'));
      assert.equal(mp4s.length, 2, '无合集时两集原始 mp4 保留');
      check(mp4s.some((n) => n.startsWith('001-')) && mp4s.includes('002-第二集.mp4'), '分集按三位集号前缀命名：' + mp4s.join(','));
      assert.equal(files.length, 5, '任务目录只有 tvshow.nfo + 2 个 mp4 + 2 个同名 nfo：' + files.join(','));
      check(!files.some((n) => /Season 01|movie\.nfo$/.test(n)), '不创建 Season 目录或 movie.nfo');
      for (const name of mp4s) {
        check(/^(001|002)-/.test(name) && path.dirname(name) === '.', '分集 mp4 必须直接位于任务目录：' + name);
        check(nfos.includes(name.replace(/\.mp4$/i, '.nfo')), '每集应有同名 NFO：' + name);
        assert.equal(fs.statSync(path.join(done.dir, name)).nlink, 1, '不存在硬链接镜像：' + name);
      }
      const tv = await fsp.readFile(path.join(done.dir, 'tvshow.nfo'), 'utf8');
      check(tv.includes('<plot>这是真实剧情简介 &amp; &lt;标签&gt;</plot>'), '剧情来自 detail.desc 并转义');
      check(tv.includes('<genre>短剧</genre>') && tv.includes('<genre>逆袭</genre>'), '标签来自 detail.tags');
      check(tv.includes('<status>Continuing</status>'), 'finished=false 映射 Continuing');
      check(tv.includes('<year>2025</year>') && tv.includes('<premiered>2025-03-08</premiered>'), '年份/首播来自 detail');
      check(tv.includes('<rating>8.6</rating>') && tv.includes('<country>中国大陆</country>'), '评分/地区来自 detail');
      check(tv.includes('<actor><name>演员甲</name></actor>') && tv.includes('<actor><name>演员乙</name></actor>') && tv.includes('<director>导演丙</director>'), '演员/导演来自 detail');
      check(tv.includes('<thumb aspect="poster">https://cdn.example/s1.jpg</thumb>'), '无本地海报时 thumb 指向 cover');
      const nfo1 = await fsp.readFile(path.join(done.dir, mp4s.find((n) => n.startsWith('001-')).replace(/\.mp4$/i, '.nfo')), 'utf8');
      check(nfo1.includes('<title>第一集 &amp; &lt;开端&gt;</title>') && nfo1.includes('<showtitle>自动生成测试剧</showtitle>') && nfo1.includes('<episode>1</episode>'), '第一集 NFO 来自真实分集名');
      const nfo2 = await fsp.readFile(path.join(done.dir, '002-第二集.nfo'), 'utf8');
      check(nfo2.includes('<title>第二集</title>') && nfo2.includes('<episode>2</episode>'), '第二集 NFO 来自真实分集名');
      for (const ep of done.episodes.filter((e) => e.status === 'done')) {
        check(!ep.purged && typeof ep.file === 'string' && ep.file.includes('/api/downloads/'), '分集保留且可播放');
      }
      // 本地 poster.jpg 已存在时：thumb 指向本地海报，且既有海报不被覆盖
      const posterPath = path.join(done.dir, 'poster.jpg');
      const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04]);
      await fsp.writeFile(posterPath, posterBytes);
      const regen = await manager.generateNfo(created.id);
      assert.equal(regen.library.status, 'done'); assert.equal(regen.library.mode, 'episodes'); assert.equal(regen.library.dir, done.dir);
      const tv2 = await fsp.readFile(path.join(done.dir, 'tvshow.nfo'), 'utf8');
      check(tv2.includes('<thumb aspect="poster">poster.jpg</thumb>'), '已有本地 poster.jpg 时 tvshow thumb 指向本地海报');
      check(tv2.includes('<year>2025</year>') && tv2.includes('<actor><name>演员甲</name></actor>'), '手动重生成保留详情元数据');
      assert.deepEqual(await fsp.readFile(posterPath), posterBytes, '已有本地海报不被覆盖');
      const listed = manager.list(); assert.equal(listed.nfo, true); assert.equal(listed.nfoDir, mediaLibraryRoot(dir)); assert.equal(listed.tasks.find((t) => t.id === created.id).library.status, 'done');
      assertNoNfoTemps(done.dir);
    });
  });
});

await test('P10-07 关闭自动生成不写媒体库，可手动生成；设置与删除联动清理', async () => {
  await withEnv('DOWNLOAD_NFO', '0', async () => {
    const catalog = catalogOf({ s1: { title: '手动生成测试剧', desc: '手动简介', episodes: [{ id: 'ep1', name: '第一集' }] } });
    await withManager({ catalog, provider: providerOf() }, async ({ manager, dir }) => {
      const created = await manager.create({ source: 'hongguo', id: 's1', mode: 'all', merge: false, quality: 'auto' });
      await waitUntil(() => manager.get(created.id).status === 'done', '自动开关关闭时下载完成');
      const idle = manager.get(created.id); assert.equal(idle.library.status, 'disabled', 'DOWNLOAD_NFO=0 时 library=disabled');
      check(!fs.existsSync(libRootOf(dir)), '自动关闭时不创建媒体库目录');
      const generated = await manager.generateNfo(created.id);
      assert.equal(generated.library.status, 'done'); assert.equal(generated.library.episodes, 1); check(fs.existsSync(path.join(generated.library.dir, 'tvshow.nfo')), '关闭自动后仍可手动生成 NFO');
      const seriesDir = generated.library.dir;
      await rejects(manager.setSettings({}), /缺少要保存的设置/, 'BAD_INPUT');
      await rejects(manager.setSettings({ nfo: 'yes' }), /NFO 开关必须是布尔值/, 'BAD_INPUT');
      await rejects(manager.setSettings({ subdir: 'media-library' }), /重叠/, 'BAD_INPUT', '禁止保存目录等于媒体库');
      await rejects(manager.setSettings({ subdir: 'media-library/nested' }), /重叠/, 'BAD_INPUT', '禁止保存目录位于媒体库内');
      const partial1 = await manager.setSettings({ subdir: 'short-dramas' }); assert.equal(partial1.subdir, 'short-dramas'); assert.equal(partial1.nfo, false, '只改目录时保留 NFO 开关');
      const partial2 = await manager.setSettings({ nfo: true }); assert.equal(partial2.nfo, true); assert.equal(partial2.subdir, 'short-dramas', '只改开关时保留保存目录');
      const savedSettings = JSON.parse(await fsp.readFile(path.join(dir, 'downloads', 'settings.json'), 'utf8')); assert.deepEqual(savedSettings, { subdir: 'short-dramas', nfo: true, threads: 4 }, 'settings.json 同时持久化默认线程数');
      await manager.remove(created.id);
      check(!fs.existsSync(seriesDir), '删除任务后其提供的分集从媒体库清理，空剧集目录移除');
      const state = JSON.parse(await fsp.readFile(path.join(dir, 'downloads', 'tasks.json'), 'utf8')); assert.deepEqual(state.librarySeries, {}, '删除后清空 librarySeries 映射'); assert.equal(state.tasks.length, 0);
    });
  });
});

await test('P10-08 NFO 写入失败只标记 library 失败不回滚下载，手动失败持久化并可重试恢复', async () => {
  await withEnv('DOWNLOAD_NFO', '1', async () => {
    const logs = [];
    let entered; const enteredP = new Promise((resolve) => { entered = resolve; });
    let release; const releaseP = new Promise((resolve) => { release = resolve; });
    const data = mp4Data('ONE');
    // 让分集下载在读取第一块时停住，给测试留出在任务目录内制造真实写入障碍（同名目录 tvshow.nfo）的时间；不破坏任务本身。
    const provider = { async stream() { return { codec: 'h264', channel: 'test', total: data.length, async chunk(offset, end) { entered(); await releaseP; return data.subarray(offset, Math.min(data.length, end + 1)); } }; } };
    const catalog = catalogOf({ s1: { title: '失败恢复测试剧', desc: 'x', episodes: [{ id: 'ep1', name: '第一集' }] } });
    await withManager({ catalog, provider, logs }, async ({ manager, dir }) => {
      const created = await manager.create({ source: 'hongguo', id: 's1', mode: 'all', merge: false, quality: 'auto' });
      await enteredP;
      const blocker = path.join(created.dir, 'tvshow.nfo');
      await fsp.mkdir(blocker);
      release();
      await waitUntil(() => { const t = manager.get(created.id); return t.status === 'done' && t.library && t.library.status === 'failed'; }, '下载成功但 NFO 失败');
      const task = manager.get(created.id);
      assert.equal(task.status, 'done', 'NFO 失败不能把已成功下载标为失败'); const savedRaw = fs.readdirSync(task.dir).filter((name) => /\.mp4$/.test(name)); assert.equal(savedRaw.length, 1, '原始下载文件应仍在（公开 task.episodes[].file 是下载 API URL，不是磁盘文件名）'); check(fs.statSync(path.join(task.dir, savedRaw[0])).size > 0, '原始下载文件非空');
      check(!task.error, '下载错误字段不应被 NFO 污染'); check(task.library.error.includes('写入权限与磁盘空间') && !task.library.error.includes(dir), '对外错误固定且不含内部路径');
      check(logs.some((line) => line.includes('download_library_failed')), '失败日志应可诊断');
      const manualError = await rejects(manager.generateNfo(created.id), /生成 NFO\/封面或整理下载目录失败/, 'DOWNLOAD_NFO_FAILED', '手动生成失败返回稳定业务码');
      check(!String(manualError.message).includes(dir), '手动错误不泄露内部路径');
      const persistedFailed = JSON.parse(await fsp.readFile(path.join(dir, 'downloads', 'tasks.json'), 'utf8'));
      assert.equal(persistedFailed.tasks[0].library.status, 'failed', '手动失败状态应已落盘，UI 刷新可见');
      await fsp.rmdir(blocker);
      const fixed = await manager.generateNfo(created.id); assert.equal(fixed.library.status, 'done'); assert.equal(fixed.library.episodes, 1);
      assert.equal(fixed.library.mode, 'episodes'); assert.equal(fixed.library.dir, task.dir, '解除阻塞后 NFO 写入任务目录');
      check(fs.existsSync(path.join(fixed.library.dir, 'tvshow.nfo')), '解除阻塞后重试成功生成 tvshow.nfo');
      check(fs.existsSync(path.join(task.dir, savedRaw[0])), '重试 NFO 不触碰已下载视频');
      check(fixed.episodes.length === 1 && !fixed.episodes[0].purged, '无合集时保留分集');
      check(!fs.existsSync(libRootOf(dir)), '不创建旧媒体库目录');
      assertNoNfoTemps(task.dir);
    });
  });
});

await test('P10-09 同剧多任务无合集共用任务目录，删除其一时重算 tvshow 并仅清理被删任务自己的分集', async () => {
  await withEnv('DOWNLOAD_NFO', '1', async () => {
    const catalog = catalogOf({ s1: { title: '多任务同剧', desc: '多任务简介', episodes: [{ id: 'ep1', name: '第一集' }, { id: 'ep2', name: '第二集' }] } });
    const provider = providerOf({ ep1: mp4Data('ONE'), ep2: mp4Data('TWO') });
    await withManager({ catalog, provider }, async ({ manager, dir }) => {
      const first = await manager.create({ source: 'hongguo', id: 's1', mode: 'episodes', episodes: [0], merge: false, quality: 'auto' });
      await waitUntil(() => { const t = manager.get(first.id); return t.status === 'done' && t.library.status === 'done'; }, '第一个任务生成第1集');
      const second = await manager.create({ source: 'hongguo', id: 's1', mode: 'episodes', episodes: [1], merge: false, quality: 'auto' });
      check(second.id !== first.id, '已完成任务的同剧追点应创建第二个任务而不是追加');
      assert.equal(second.dir, first.dir, '同剧任务沿用同一任务目录');
      await waitUntil(() => { const t = manager.get(second.id); return t.status === 'done' && t.library.status === 'done' && t.library.episodes === 2; }, '第二个任务加入同目录');
      const t1 = manager.get(first.id), t2 = manager.get(second.id); const taskDir = t2.dir;
      assert.equal(t1.library.dir, taskDir); assert.equal(t2.library.dir, taskDir);
      assert.equal(t1.library.mode, 'episodes'); assert.equal(t2.library.mode, 'episodes');
      const files = walk(taskDir).filter((n) => !path.basename(n).startsWith('.hongguo-'));
      for (const name of ['tvshow.nfo', '001-第一集.mp4', '001-第一集.nfo', '002-第二集.mp4', '002-第二集.nfo']) check(files.includes(name), '任务目录应有 ' + name + '：' + files.join(','));
      assert.equal(files.length, 5, '无合集：只有 tvshow + 两集 raw/nfo，无 movie.nfo/Season：' + files.join(','));
      const tvBefore = await fsp.readFile(path.join(taskDir, 'tvshow.nfo'), 'utf8'); check(tvBefore.includes('多任务简介'), 'tvshow 保留详情元数据');
      await manager.remove(first.id);
      const left = manager.get(second.id); assert.equal(left.status, 'done'); assert.equal(left.library.status, 'done'); assert.equal(left.library.episodes, 1, '只剩第二任务时重算为 1 集'); assert.equal(left.library.mode, 'episodes');
      check(fs.existsSync(taskDir), '同目录还有任务时不得删除目录');
      check(!fs.existsSync(path.join(taskDir, '001-第一集.mp4')), '被删除任务自己的第1集视频应清理');
      check(!fs.existsSync(path.join(taskDir, '001-第一集.nfo')), '被删除任务自己的第1集 NFO 应清理');
      check(fs.existsSync(path.join(taskDir, '002-第二集.mp4')) && fs.existsSync(path.join(taskDir, '002-第二集.nfo')), '剩余任务的分集与 NFO 应保留');
      const tv = await fsp.readFile(path.join(taskDir, 'tvshow.nfo'), 'utf8'); check(tv.includes('多任务简介'), '刷新时保留详情元数据');
      await manager.remove(second.id);
      check(!fs.existsSync(taskDir), '最后一个任务删除后任务目录应清理');
      const state = JSON.parse(await fsp.readFile(path.join(dir, 'downloads', 'tasks.json'), 'utf8')); assert.deepEqual(state.librarySeries, {});
      check(!fs.existsSync(libRootOf(dir)), '不创建旧媒体库目录');
    });
  });
});

await test('P10-10 同名不同剧使用独立媒体库目录并追加 -2', async () => {
  await withEnv('DOWNLOAD_NFO', '1', async () => {
    const catalog = catalogOf({ a: { title: '同名短剧', episodes: [{ id: 'a1', name: 'A 第一集' }] }, b: { title: '同名短剧', episodes: [{ id: 'b1', name: 'B 第一集' }] } });
    const provider = providerOf({ a1: mp4Data('AONE'), b1: mp4Data('BONE') });
    await withManager({ catalog, provider }, async ({ manager }) => {
      const ta = await manager.create({ source: 'hongguo', id: 'a', mode: 'all', merge: false, quality: 'auto' });
      await waitUntil(() => manager.get(ta.id).status === 'done' && manager.get(ta.id).library.status === 'done', 'A 剧生成');
      const tb = await manager.create({ source: 'hongguo', id: 'b', mode: 'all', merge: false, quality: 'auto' });
      await waitUntil(() => manager.get(tb.id).status === 'done' && manager.get(tb.id).library.status === 'done', 'B 剧生成');
      const da = manager.get(ta.id).library.dir, db = manager.get(tb.id).library.dir;
      assert.equal(path.basename(da), '同名短剧'); assert.equal(path.basename(db), '同名短剧-2', '同名不同剧不得共用/覆盖媒体库目录');
      const filesA = walk(da).filter((n) => !path.basename(n).startsWith('.hongguo-')), filesB = walk(db).filter((n) => !path.basename(n).startsWith('.hongguo-')); check(filesA.length === 3 && filesB.length === 3, '两剧各含 tvshow + 分集 mp4/nfo');
      check(filesA.some((f) => f.includes('A 第一集')) && filesB.some((f) => f.includes('B 第一集')), '两剧分集内容互不混杂');
    });
  });
});

await test('P10-11 取消时保留已完成分集生成 NFO，重试补完其余分集后刷新同目录 NFO', async () => {
  await withEnv('DOWNLOAD_NFO', '1', async () => {
    const catalog = catalogOf({ s1: { title: '取消重试测试剧', desc: '重试简介', episodes: [{ id: 'ep1', name: '第一集' }, { id: 'ep2', name: '第二集' }] } });
    let slowStarted = false; let slow = true;
    const provider = providerOf({ ep1: () => streamOf(mp4Data('ONE')), ep2: () => { if (slow) { slow = false; return { codec: 'h264', channel: 'test', total: 16, async chunk(offset, end) { slowStarted = true; await sleep(90); return mp4Data('TWO').subarray(offset, Math.min(16, end + 1)); } }; } return streamOf(mp4Data('TWO')); } });
    await withManager({ catalog, provider }, async ({ manager, dir }) => {
      const created = await manager.create({ source: 'hongguo', id: 's1', mode: 'all', merge: false, quality: 'auto' });
      await waitUntil(() => slowStarted, '第二集进入分块读取');
      const canceled = await manager.cancel(created.id);
      assert.equal(canceled.status, 'canceled', '取消返回 canceled');
      assert.equal(canceled.library.status, 'done', '取消前已完成的第一集仍应生成 NFO'); assert.equal(canceled.library.episodes, 1);
      assert.equal(canceled.library.mode, 'episodes'); assert.equal(canceled.library.dir, canceled.dir, 'NFO 直接写入任务目录');
      const taskDir = canceled.library.dir;
      check(fs.existsSync(path.join(taskDir, '001-第一集.mp4')) && fs.existsSync(path.join(taskDir, '001-第一集.nfo')), '已完成第一集的 raw 与同名 NFO 保留在任务目录');
      check(fs.existsSync(path.join(taskDir, 'tvshow.nfo')), 'tvshow.nfo 写入任务目录');
      check(!fs.existsSync(path.join(taskDir, '002-第二集.mp4')) && !fs.existsSync(path.join(taskDir, '002-第二集.nfo')), '未完成的第二集不得生成视频或 NFO');
      check(!fs.existsSync(path.join(taskDir, 'Season 01')) && !fs.existsSync(libRootOf(dir)), '不创建 Season 目录或旧媒体库');
      const retried = await manager.retry(created.id); assert.equal(retried.status, 'queued'); assert.equal(retried.library.status, 'pending', '重试时 library 重置 pending');
      await waitUntil(() => { const t = manager.get(created.id); return t.status === 'done' && t.library.status === 'done' && t.library.episodes === 2; }, '重试后两集都生成');
      const done = manager.get(created.id);
      assert.equal(done.library.mode, 'episodes'); assert.equal(done.library.dir, done.dir, '重试后仍写入同一任务目录');
      for (const base of ['001-第一集', '002-第二集']) check(fs.existsSync(path.join(taskDir, base + '.mp4')) && fs.existsSync(path.join(taskDir, base + '.nfo')), '重试补完两集 raw+nfo：' + base);
      const tv = await fsp.readFile(path.join(taskDir, 'tvshow.nfo'), 'utf8'); check(tv.includes('重试简介'), 'tvshow 保留详情元数据');
      check(done.episodes.every((e) => e.status === 'done' && !e.purged), '重试后两集都已完成且未被清除'); assert.equal(done.library.episodes, 2);
      assertNoNfoTemps(taskDir);
    });
  });
});

console.log((failed ? 'FAILED ' : 'PASS ') + passed + '/' + (passed + failed) + ' tests');
process.exitCode = failed ? 1 : 0;
