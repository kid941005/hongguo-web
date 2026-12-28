// p8-hls-disk-cache.mjs — HLS 转码结果持久缓存回归（自包含，仅内置模块，不依赖真实 ffmpeg / 网络）。
// 覆盖：完成后发布缓存 → stopAll 保留磁盘条目 → 新实例复用（新 gen、不 spawn/provider）→ 旧 gen 失效 →
//       损坏条目启动清理后重建 → 过期条目按 TTL 清理后重建。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p8-hls-cache-"));
const HLS_ROOT = path.join(TEMP, "hls-root");
const STAGE_ROOT = path.join(TEMP, "stage-root");
const DATA_DIR = path.join(TEMP, "data");
const CACHE_DIR = path.join(TEMP, "hls-cache");
const NO_FFMPEG = path.join(TEMP, "no-such-ffmpeg.exe");
Object.assign(process.env, {
  HLS_TC_ROOT: HLS_ROOT,
  HLS_TC_CACHE_DIR: CACHE_DIR,
  TRANSCODE_STAGE_ROOT: STAGE_ROOT,
  DATA_DIR,
  FFMPEG_PATH: NO_FFMPEG,
  TRANSCODE_ENCODER: "x264",
  HONGGUO_HEVC_TRANSCODE: "1",
  HLS_TC_IDLE_MS: "5000",
  HLS_TC_SWEEP_INTERVAL_MS: "60",
  HLS_TC_TTL_MS: "60000",
  HLS_TC_CACHE_TTL_MS: "60000",
  HLS_TC_CACHE_MAX_BYTES: "1048576",
  HLS_TC_FIRST_SEGMENT_WAIT_MS: "2000",
  TRANSCODE_MAX_CONCURRENT: "1",
  TRANSCODE_QUEUE_WAIT_MS: "8000",
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { if (predicate()) return; } catch { /* 继续等 */ }
    await sleep(15);
  }
  throw new Error("条件未满足(" + ms + "ms): " + label);
}
function dirsIn(root) {
  try { return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; }
}
const HLS_WORKER = path.join(TEMP, "fake-hls-worker.mjs");
fs.writeFileSync(HLS_WORKER, [
  "import fs from 'node:fs';",
  "fs.writeFileSync('init.mp4', Buffer.from('init'));",
  "fs.writeFileSync('seg_00000.m4s', Buffer.from('seg'));",
  "fs.writeFileSync('index.m3u8', ['#EXTM3U', '#EXT-X-MAP:URI=\"init.mp4\"', '#EXTINF:2.0,', 'seg_00000.m4s', ''].join(String.fromCharCode(10)));",
].join("\n"));

const streamMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "stream.mjs")).href);
const QUALITY = streamMod.QUALITIES.has("720p") ? "720p" : Array.from(streamMod.QUALITIES)[0];
let instanceSeq = 0;
async function loadInstance() {
  instanceSeq += 1;
  const url = pathToFileURL(path.join(APP_ROOT, "server", "hls-tc.mjs")).href + "?disk-cache-test=" + instanceSeq;
  return import(url);
}
function makeTracker() {
  let calls = 0;
  const spawnImpl = (_cmd, args, opts) => {
    calls += 1;
    return spawn(process.execPath, [HLS_WORKER, ...args], { cwd: opts && opts.cwd, stdio: opts && opts.stdio });
  };
  return { spawnImpl, calls: () => calls };
}
function mockRes() {
  const state = { status: 0, headers: null, body: "", ended: false };
  return { state, writeHead(status, headers) { state.status = status; state.headers = headers || {}; }, end(body) { if (body != null) state.body += String(body); state.ended = true; } };
}
function mockFileRes() {
  const state = { status: 0, headers: null, body: "", ended: false };
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
  });
  stream.state = state;
  stream.writeHead = (status, headers) => { state.status = status; state.headers = headers || {}; };
  const origEnd = stream.end.bind(stream);
  stream.end = (chunk, enc, cb) => {
    if (typeof chunk === "function") { cb = chunk; chunk = undefined; }
    if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return origEnd(() => { state.body = Buffer.concat(chunks).toString("utf8"); state.ended = true; if (typeof cb === "function") cb(); });
  };
  return stream;
}
function makeVvcMp4() {
  const sample = Buffer.from([0, 0, 0, 3, 0x40, 0x01, 0x0c]);
  const box = (type, payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + payload.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, payload]);
  };
  const buildMoov = (sampleOffset) => {
    const flags = Buffer.alloc(4);
    const stsdEntry = Buffer.alloc(24);
    stsdEntry.writeUInt32BE(24, 0);
    stsdEntry.write("vvc1", 4, "latin1");
    const stsd = box("stsd", Buffer.concat([flags, Buffer.from([0, 0, 0, 1]), stsdEntry]));
    const stszBody = Buffer.alloc(12);
    stszBody.writeUInt32BE(sample.length, 0);
    stszBody.writeUInt32BE(1, 4);
    const stsz = box("stsz", Buffer.concat([flags, stszBody, Buffer.alloc(4)]));
    const stcoBody = Buffer.alloc(8);
    stcoBody.writeUInt32BE(1, 0);
    stcoBody.writeUInt32BE(sampleOffset, 4);
    const stco = box("stco", Buffer.concat([flags, stcoBody]));
    const stscBody = Buffer.alloc(16);
    stscBody.writeUInt32BE(1, 0);
    stscBody.writeUInt32BE(1, 4);
    stscBody.writeUInt32BE(1, 8);
    stscBody.writeUInt32BE(1, 12);
    const stsc = box("stsc", Buffer.concat([flags, stscBody]));
    const stbl = box("stbl", Buffer.concat([stsd, stsz, stco, stsc]));
    return box("moov", box("trak", box("mdia", box("minf", stbl))));
  };
  const probe = buildMoov(0);
  const moov = buildMoov(probe.length + 8);
  return Buffer.concat([moov, box("mdat", sample)]);
}
const VVC_MP4 = makeVvcMp4();
function fakeVvcCache() {
  return { async open(epId, quality) { return { codec: "vvc", total: VVC_MP4.length, quality, async chunk(start, end) { return VVC_MP4.subarray(start, Math.min(VVC_MP4.length, end + 1)); } }; } };
}
async function getPlaylist(mod, epId, tracker, extra = {}) {
  const res = mockRes();
  const promise = mod.serveTranscodePlaylist({
    provider: { stream() { throw new Error("provider.stream 不应被调用"); } },
    epId, quality: QUALITY, req: { method: "GET", headers: {} }, res,
    cache: fakeVvcCache(), spawnImpl: tracker.spawnImpl, transcodeReady: true, diskCache: true, ...extra,
  });
  let error = null;
  try { await promise; } catch (caught) { error = caught; }
  return { res, error };
}
function extractGen(body) {
  const m = /[?&]gen=([A-Za-z0-9_-]{16,})/.exec(body || "");
  return m ? m[1] : "";
}
const results = [];
let gen1 = "";
async function test(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true }); console.log("[PASS] " + name + " (" + (Date.now() - started) + "ms)"); }
  catch (error) { results.push({ name, ok: false }); console.log("[FAIL] " + name + " (" + (Date.now() - started) + "ms): " + (error && error.stack || error)); }
}

await test("DC-1 完成后发布缓存；stopAll 回收临时任务目录但保留磁盘条目", async () => {
  const mod = await loadInstance();
  const tracker = makeTracker();
  const r = await getPlaylist(mod, "99001", tracker);
  assert.equal(r.error, null, "首次清单应成功: " + (r.error && r.error.message));
  assert.equal(r.res.state.status, 200);
  assert.ok(extractGen(r.res.state.body), "清单应带 gen");
  assert.equal(tracker.calls(), 1, "首次应 spawn 一次");
  await waitFor(() => mod.hlsTranscodeStats().diskCache.publishes === 1, 4000, "缓存发布完成");
  const ds = mod.hlsDiskCacheStats();
  assert.equal(ds.entries, 1, "应有一条缓存");
  assert.ok(ds.bytes > 0, "缓存字节数应大于 0");
  const stopped = await mod.stopAllHlsTranscode("dc-1");
  assert.equal(stopped.jobs, 0);
  assert.ok(stopped.removedDirs >= 1, "stopAll 应回收临时任务目录");
  assert.deepEqual(dirsIn(HLS_ROOT), [], "HLS_ROOT 下临时目录应清空");
  assert.equal(mod.hlsDiskCacheStats().entries, 1, "stopAll 不得删除磁盘缓存条目");
  gen1 = extractGen(r.res.state.body);
});

let mod2 = null;
let gen2 = "";
await test("DC-2 新实例命中磁盘缓存：新 gen、零 spawn/provider、分片可读、旧 gen 404", async () => {
  mod2 = await loadInstance();
  const tracker = makeTracker();
  let providerCalls = 0;
  const res = mockRes();
  const started = Date.now();
  await mod2.serveTranscodePlaylist({
    provider: { stream() { providerCalls += 1; throw new Error("缓存命中不应访问 provider"); } },
    epId: "99001", quality: QUALITY, req: { method: "GET", headers: {} }, res,
    spawnImpl: tracker.spawnImpl, transcodeReady: true, diskCache: true,
  });
  const elapsed = Date.now() - started;
  assert.equal(res.state.status, 200);
  gen2 = extractGen(res.state.body);
  assert.ok(gen2, "命中清单应带 gen");
  assert.notEqual(gen2, gen1, "新实例命中后 gen 必须不同");
  assert.equal(tracker.calls(), 0, "命中不得 spawn ffmpeg");
  assert.equal(providerCalls, 0, "命中不得访问 provider");
  const st = mod2.hlsTranscodeStats();
  assert.equal(st.diskCache.hits, 1, "应记录一次磁盘命中");
  assert.equal(st.diskCache.misses, 0, "命中时不应记 miss");
  assert.equal(st.lastTimings && st.lastTimings.diskCacheHit, true, "lastTimings 应标记 diskCacheHit");
  assert.ok(elapsed < 1500, "命中应在本地快速返回（实测 " + elapsed + "ms）");
  const segRes = mockFileRes();
  await mod2.serveTranscodeFile({ epId: "99001", quality: QUALITY, file: "seg_00000.m4s", req: { method: "GET", headers: {}, url: "/api/tc/99001/" + QUALITY + "/seg_00000.m4s?gen=" + gen2 }, res: segRes, logger: () => {} });
  assert.equal(segRes.state.status, 200);
  assert.equal(segRes.state.body, "seg");
  const oldRes = mockRes();
  let oldErr = null;
  try { await mod2.serveTranscodeFile({ epId: "99001", quality: QUALITY, file: "seg_00000.m4s", req: { method: "GET", headers: {}, url: "/api/tc/99001/" + QUALITY + "/seg_00000.m4s?gen=" + gen1 }, res: oldRes, logger: () => {} }); } catch (caught) { oldErr = caught; }
  assert.ok(oldErr, "旧 gen 应失败");
  assert.equal(oldErr.code, "NOT_FOUND", "旧 gen 应为 NOT_FOUND");
  const stopped = await mod2.stopAllHlsTranscode("dc-2");
  assert.equal(stopped.jobs, 0, "stopAll 应清空内存任务表");
  assert.equal(stopped.removedDirs, 0, "持久缓存命中任务不应计入临时目录回收");
  assert.equal(mod2.hlsDiskCacheStats().entries, 1, "磁盘条目应保留");
});

await test("DC-3 损坏条目（meta 版本不匹配）启动时被清理，随后按 miss 重建并重新发布", async () => {
  const key = "99001-" + QUALITY;
  const entryDir = path.join(CACHE_DIR, key);
  const metaPath = path.join(entryDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, version: 999 }));
  const mod3 = await loadInstance();
  const tracker = makeTracker();
  const r = await getPlaylist(mod3, "99001", tracker);
  assert.equal(r.error, null, "重建清单应成功: " + (r.error && r.error.message));
  assert.equal(tracker.calls(), 1, "损坏条目不得命中，应重新 spawn");
  assert.equal(mod3.hlsTranscodeStats().diskCache.hits, 0);
  assert.equal(mod3.hlsTranscodeStats().diskCache.misses, 1);
  await waitFor(() => mod3.hlsTranscodeStats().diskCache.publishes === 1, 4000, "重建后重新发布");
  const metaAfter = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.equal(metaAfter.version, 1, "重新发布的版本应为当前版本");
  assert.equal(metaAfter.epId, "99001");
  await mod3.stopAllHlsTranscode("dc-3");
});

await test("DC-4 超过 TTL 的条目启动时被清理；过期条目不命中", async () => {
  const metaPath = path.join(CACHE_DIR, "99001-" + QUALITY, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, lastAccess: Date.now() - 10 * 60 * 1000 }));
  const mod4 = await loadInstance();
  assert.equal(mod4.hlsDiskCacheStats().entries, 0, "过期条目应在启动清理后消失");
  assert.ok(mod4.hlsDiskCacheStats().expired >= 1, "应记录过期清理计数");
  const tracker = makeTracker();
  const r = await getPlaylist(mod4, "99001", tracker);
  assert.equal(r.error, null, "过期后重建清单应成功: " + (r.error && r.error.message));
  assert.equal(tracker.calls(), 1, "过期条目不得命中，应重新 spawn");
  await waitFor(() => mod4.hlsTranscodeStats().diskCache.publishes === 1, 4000, "重建发布完成");
  await mod4.stopAllHlsTranscode("dc-4");
});

const failed = results.filter((r) => !r.ok);
console.log("SUMMARY total=" + results.length + " passed=" + (results.length - failed.length) + " failed=" + failed.length);
try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* ignore */ }
if (failed.length) process.exit(1);
