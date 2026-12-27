// p6-hls.mjs — P6 HLS 低风险优化专项回归（自包含，仅内置模块，不依赖真实 ffmpeg / GPU / 网络）。
// 覆盖：分片私有不可变缓存头 + ETag/304 + Range/206/416 + HEAD；HEAD/清单刷新 idle；慢首片 BUSY 且任务存活；失败任务保留原错误；客户端中断大分片不产生未处理 error。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p6-hls-"));
const HLS_ROOT = path.join(TEMP, "hls-root");
const STAGE_ROOT = path.join(TEMP, "stage-root");
const DATA_DIR = path.join(TEMP, "data");
const NO_FFMPEG = path.join(TEMP, "no-such-ffmpeg.exe");

// 所有模块在 env 固定后动态加载；FFMPEG_PATH 指向不存在文件，避免误用本机 ffmpeg。
Object.assign(process.env, {
  HLS_TC_ROOT: HLS_ROOT,
  TRANSCODE_STAGE_ROOT: STAGE_ROOT,
  DATA_DIR,
  FFMPEG_PATH: NO_FFMPEG,
  TRANSCODE_ENCODER: "x264",
  HONGGUO_HEVC_TRANSCODE: "1",
  HLS_TC_IDLE_MS: "320",
  HLS_TC_SWEEP_INTERVAL_MS: "40",
  HLS_TC_TTL_MS: "60000",
  // 首片等待窗口必须小于 idle 回收窗口，否则等待中的任务会先被 idle 取消（生产默认 25s < 60s）。
  HLS_TC_FIRST_SEGMENT_WAIT_MS: "220",
  TRANSCODE_MAX_CONCURRENT: "1",
  TRANSCODE_QUEUE_WAIT_MS: "8000",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待超时(" + ms + "ms): " + label)), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}
function track(promise) {
  return Promise.resolve(promise).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error })
  );
}
async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { if (predicate()) return; } catch { /* 继续等 */ }
    await sleep(15);
  }
  throw new Error("条件未满足(" + ms + "ms): " + label);
}
function dirsIn(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch { return []; }
}

// 假 ffmpeg：真实 Node 子进程，忽略转码参数，只按模式落盘分片夹具或挂起/失败。
const HLS_WORKER = path.join(TEMP, "fake-hls-worker.mjs");
fs.writeFileSync(HLS_WORKER, [
  "import fs from 'node:fs';",
  "const mode = process.env.P6_FFMPEG_MODE || 'hang';",
  "function emit() {",
  "  fs.writeFileSync('init.mp4', Buffer.from('init'));",
  "  fs.writeFileSync('seg_00000.m4s', Buffer.from('seg'));",
  "  fs.writeFileSync('index.m3u8', ['#EXTM3U', '#EXT-X-MAP:URI=\"init.mp4\"', '#EXTINF:4.0,', 'seg_00000.m4s', ''].join(String.fromCharCode(10)));",
  "}",
  "if (mode === 'emit') { emit(); }",
  "else if (mode === 'emitHang') { emit(); setInterval(() => {}, 1000); }",
  "else if (mode === 'hang') { setInterval(() => {}, 1000); }",
  "else { process.stderr.write('fake encoder failed' + String.fromCharCode(10)); process.exit(4); }",
].join("\n"));

const streamMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "stream.mjs")).href);
const hlsMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "hls-tc.mjs")).href);
const QUALITY = streamMod.QUALITIES.has("720p") ? "720p" : Array.from(streamMod.QUALITIES)[0];

function makeHlsTracker(mode) {
  const children = [];
  let calls = 0;
  const spawnImpl = (cmd, args, opts) => {
    calls += 1;
    const child = spawn(process.execPath, [HLS_WORKER, ...args], {
      cwd: opts && opts.cwd,
      env: { ...process.env, P6_FFMPEG_MODE: typeof mode === "function" ? mode() : mode },
      stdio: opts && opts.stdio,
    });
    children.push(child);
    return child;
  };
  return { spawnImpl, children, calls: () => calls };
}
function mockRes() {
  const state = { status: 0, headers: null, body: "", ended: false };
  return {
    state,
    writeHead(status, headers) { state.status = status; state.headers = headers || {}; },
    end(body) { if (body != null) state.body += String(body); state.ended = true; },
  };
}

// 构造最小 VVC MP4，供真实 stageVvcInput 验证后交给假 ffmpeg 子进程。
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
    const minf = box("minf", stbl);
    const mdia = box("mdia", minf);
    const trak = box("trak", mdia);
    return box("moov", trak);
  };
  const probe = buildMoov(0);
  const mdatStart = probe.length;
  const moov = buildMoov(mdatStart + 8);
  const mdat = box("mdat", sample);
  return Buffer.concat([moov, mdat]);
}
const VVC_MP4 = makeVvcMp4();
function fakeVvcCache() {
  return {
    async open(epId, quality) {
      return {
        codec: "vvc",
        total: VVC_MP4.length,
        quality,
        async chunk(start, end) {
          return VVC_MP4.subarray(start, Math.min(VVC_MP4.length, end + 1));
        },
      };
    },
  };
}
function getPlaylist(epId, tracker, extra) {
  const res = mockRes();
  const promise = hlsMod.serveTranscodePlaylist({
    provider: { stream() { throw new Error("provider.stream 不应被调用"); } },
    epId,
    quality: QUALITY,
    req: { method: "GET", headers: {} },
    res,
    authSuffix: "?at=p6",
    cache: fakeVvcCache(),
    spawnImpl: tracker.spawnImpl,
    transcodeReady: true,
    ...(extra || {}),
  });
  return { res, result: track(promise) };
}
function headPlaylist(epId, tracker) {
  const res = mockRes();
  const promise = hlsMod.serveTranscodePlaylist({
    provider: { stream() { throw new Error("HEAD 不应访问 provider"); } },
    epId,
    quality: QUALITY,
    req: { method: "HEAD", headers: {} },
    res,
    spawnImpl: tracker.spawnImpl,
    transcodeReady: true,
  });
  return { res, result: track(promise) };
}

// 最小真实 HTTP 服务：把 /api/tc/<ep>/<q>/<file> 交给 serveTranscodeFile，验证真实流式写出与断开。
let server;
let port = 0;
function startServer() {
  server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, "http://127.0.0.1");
      const m = u.pathname.match(/^\/api\/tc\/([^/]+)\/([^/]+)\/([^/]+)$/);
      if (!m) { res.statusCode = 404; res.end("no-route"); return; }
      await hlsMod.serveTranscodeFile({
        epId: decodeURIComponent(m[1]),
        quality: decodeURIComponent(m[2]),
        file: decodeURIComponent(m[3]),
        req,
        res,
      });
    } catch (error) {
      if (!res.headersSent) {
        const code = error && error.code;
        res.statusCode = code === "NOT_FOUND" ? 404 : code === "BUSY" ? 503 : code === "BAD_INPUT" || code === "BAD_METHOD" ? 400 : 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: code || "INTERNAL", message: error && error.message }));
      } else if (!res.destroyed) res.destroy();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => { port = server.address().port; resolve(); }));
}
function request(pathname, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}
// F10：分片/初始化地址必须带清单下发的任务代次 gen；P6-1 从 GET 清单响应体解析后赋值。
let SEG_URL = "";
let INIT_URL = "";
let GEN = "";
const IMMUTABLE = "private, max-age=31536000, immutable";

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("[PASS] " + name + " (" + (Date.now() - started) + "ms)");
  } catch (error) {
    results.push({ name, ok: false });
    console.log("[FAIL] " + name + " (" + (Date.now() - started) + "ms): " + String((error && error.stack) || error).split("\n").slice(0, 4).join(" | "));
  }
}

await startServer();

await test("P6-1 分片缓存头/ETag/304/Range/416/HEAD 与纯函数", async () => {
  const tracker = makeHlsTracker("emit");
  const got = getPlaylist("95001", tracker);
  const r = await withTimeout(got.result, 6000, "GET 清单");
  assert.equal(r.ok, true, "GET 清单应成功: " + (r.error && r.error.message));
  // F10：清单里每个分片/初始化 URI 都必须带不可预测的 gen 与访问口令（?gen=...&at=...）。
  const playlistBody = got.res.state.body;
  const genMatch = /[?&]gen=([A-Za-z0-9_-]{16,})/.exec(playlistBody);
  assert.ok(genMatch, "清单 URI 应携带 gen: " + playlistBody);
  GEN = genMatch[1];
  assert.ok(playlistBody.includes("/api/tc/95001/" + QUALITY + "/init.mp4?gen=" + GEN + "&at=p6"), "MAP URI 应带 gen+at: " + playlistBody);
  assert.ok(playlistBody.includes("/api/tc/95001/" + QUALITY + "/seg_00000.m4s?gen=" + GEN + "&at=p6"), "分片 URI 应带 gen+at: " + playlistBody);
  SEG_URL = "/api/tc/95001/" + QUALITY + "/seg_00000.m4s?gen=" + GEN;
  INIT_URL = "/api/tc/95001/" + QUALITY + "/init.mp4?gen=" + GEN;
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "emit 任务完成释放槽位");

  // 纯函数：ETag 由 文件名+size+mtime 构成；匹配支持 *、列表、弱比较。
  const e1 = hlsMod.transcodeFileEtag("seg_00000.m4s", { size: 3, mtimeMs: 1000 });
  const e2 = hlsMod.transcodeFileEtag("seg_00000.m4s", { size: 3, mtimeMs: 1001 });
  const e3 = hlsMod.transcodeFileEtag("seg_00000.m4s", { size: 4, mtimeMs: 1000 });
  const e4 = hlsMod.transcodeFileEtag("init.mp4", { size: 3, mtimeMs: 1000 });
  assert.equal(new Set([e1, e2, e3, e4]).size, 4, "ETag 应对文件名/size/mtime 任一变化敏感");
  assert.match(e1, /^"[^"]+"$/);
  assert.equal(hlsMod.etagMatches(e1, e1), true);
  assert.equal(hlsMod.etagMatches("W/" + e1, e1), true);
  assert.equal(hlsMod.etagMatches('"other", ' + e1, e1), true);
  assert.equal(hlsMod.etagMatches("*", e1), true);
  assert.equal(hlsMod.etagMatches('"other"', e1), false);
  assert.equal(hlsMod.etagMatches(undefined, e1), false);

  // 200 GET：私有不可变缓存 + ETag + accept-ranges + content-length。
  const seg = await request(SEG_URL);
  assert.equal(seg.status, 200);
  assert.equal(seg.body.toString(), "seg");
  assert.equal(seg.headers["cache-control"], IMMUTABLE);
  assert.equal(seg.headers["accept-ranges"], "bytes");
  assert.equal(seg.headers["content-type"], "video/iso.segment");
  assert.equal(seg.headers["content-length"], "3");
  assert.match(seg.headers.etag, /^"[^"]+"$/);
  const segEtag = seg.headers.etag;

  // init.mp4 同样私有不可变，类型 video/mp4，ETag 与分片不同。
  const init = await request(INIT_URL);
  assert.equal(init.status, 200);
  assert.equal(init.body.toString(), "init");
  assert.equal(init.headers["cache-control"], IMMUTABLE);
  assert.equal(init.headers["accept-ranges"], "bytes");
  assert.equal(init.headers["content-type"], "video/mp4");
  assert.notEqual(init.headers.etag, segEtag);

  // 带口令查询串（gen + at 组合）的请求同样只进私有缓存（口径与无口令一致）。
  const tok = await request(SEG_URL + "&at=p6secret");
  assert.equal(tok.status, 200);
  assert.equal(tok.headers["cache-control"], IMMUTABLE);
  assert.equal(tok.headers.etag, segEtag);

  // F10：无 gen / 错误 gen 一律 404（不得误服务当前任务分片），且不返回 immutable。
  for (const badUrl of [
    "/api/tc/95001/" + QUALITY + "/seg_00000.m4s",
    "/api/tc/95001/" + QUALITY + "/seg_00000.m4s?gen=wrong-gen-value-000000",
  ]) {
    const denied = await request(badUrl);
    assert.equal(denied.status, 404, "缺/错 gen 应 404: " + badUrl);
    assert.equal(JSON.parse(denied.body.toString()).code, "NOT_FOUND");
    assert.notEqual(denied.headers["cache-control"], IMMUTABLE);
  }

  // GET 无 Range + If-None-Match 命中（强/弱/列表）→ 304 空体，带 ETag/cache-control/accept-ranges。
  for (const inm of [segEtag, "W/" + segEtag, '"nope", ' + segEtag, "*"]) {
    const nm = await request(SEG_URL, { headers: { "if-none-match": inm } });
    assert.equal(nm.status, 304, "If-None-Match=" + inm + " 应 304");
    assert.equal(nm.body.length, 0, "304 必须空体");
    assert.equal(nm.headers.etag, segEtag);
    assert.equal(nm.headers["cache-control"], IMMUTABLE);
    assert.equal(nm.headers["accept-ranges"], "bytes");
  }
  const miss = await request(SEG_URL, { headers: { "if-none-match": '"nope"' } });
  assert.equal(miss.status, 200);
  assert.equal(miss.body.toString(), "seg");

  // HEAD：保持 content-length 与全部缓存/校验头，空体，不因 If-None-Match 变 304。
  const head = await request(SEG_URL, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers["content-length"], "3");
  assert.equal(head.headers.etag, segEtag);
  assert.equal(head.headers["cache-control"], IMMUTABLE);
  assert.equal(head.headers["accept-ranges"], "bytes");
  const headInm = await request(SEG_URL, { method: "HEAD", headers: { "if-none-match": segEtag } });
  assert.equal(headInm.status, 200, "HEAD 保持 200 + content-length，不做 304");
  assert.equal(headInm.headers["content-length"], "3");
  assert.equal(headInm.body.length, 0);

  // Range/206：保留分段语义，且带 ETag/不可变缓存/accept-ranges。
  const part = await request(SEG_URL, { headers: { range: "bytes=1-2" } });
  assert.equal(part.status, 206);
  assert.equal(part.body.toString(), "eg");
  assert.equal(part.headers["content-range"], "bytes 1-2/3");
  assert.equal(part.headers["content-length"], "2");
  assert.equal(part.headers.etag, segEtag);
  assert.equal(part.headers["cache-control"], IMMUTABLE);
  assert.equal(part.headers["accept-ranges"], "bytes");
  const open = await request(SEG_URL, { headers: { range: "bytes=2-" } });
  assert.equal(open.status, 206);
  assert.equal(open.body.toString(), "g");
  assert.equal(open.headers["content-range"], "bytes 2-2/3");
  // Range 优先于 If-None-Match：即使 ETag 命中仍返回 206。
  const rangeInm = await request(SEG_URL, { headers: { range: "bytes=1-2", "if-none-match": segEtag } });
  assert.equal(rangeInm.status, 206);
  assert.equal(rangeInm.body.toString(), "eg");

  // 416：带 accept-ranges: bytes 与 content-range bytes */size。
  const bad = await request(SEG_URL, { headers: { range: "bytes=9-20" } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers["accept-ranges"], "bytes");
  assert.equal(bad.headers["content-range"], "bytes */3");
  assert.equal(bad.body.length, 0);

  // 不存在的分片：NOT_FOUND(404)，不是 500。
  const missing = await request("/api/tc/95001/" + QUALITY + "/seg_99999.m4s?gen=" + GEN);
  assert.equal(missing.status, 404);
  assert.equal(JSON.parse(missing.body.toString()).code, "NOT_FOUND");

  // 大分片客户端中途断开：pipeline 应收敛错误、进程不崩、服务继续可用。
  const jobDirName = dirsIn(HLS_ROOT).find((d) => d.startsWith("95001-"));
  assert.ok(jobDirName, "应存在 95001 任务目录");
  const bigPath = path.join(HLS_ROOT, jobDirName, "seg_00009.m4s");
  fs.writeFileSync(bigPath, Buffer.alloc(4 * 1024 * 1024, 0x61));
  await new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/tc/95001/" + QUALITY + "/seg_00009.m4s?gen=" + GEN }, (res) => {
      res.once("data", () => { req.destroy(); res.destroy(); resolve(); });
      res.on("error", () => resolve());
    });
    req.on("error", () => resolve());
  });
  await sleep(120);
  const afterAbort = await request(SEG_URL);
  assert.equal(afterAbort.status, 200);
  assert.equal(afterAbort.body.toString(), "seg");
  fs.rmSync(bigPath, { force: true });
});

await test("P6-2 HEAD 清单刷新 idle：持续 HEAD 不回收，停 HEAD 后按 idle 取消", async () => {
  const tracker = makeHlsTracker("emitHang");
  const got = getPlaylist("95002", tracker);
  const r = await withTimeout(got.result, 6000, "GET 清单");
  assert.equal(r.ok, true, "GET 清单应成功: " + (r.error && r.error.message));
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 1 && hlsMod.hlsTranscodeStats().livePids.length === 1, 2000, "任务运行中");
  const baseCancelled = hlsMod.hlsTranscodeStats().cancelled;
  const deadline = Date.now() + 820;
  let headCalls = 0;
  while (Date.now() < deadline) {
    const h = headPlaylist("95002", tracker);
    const hr = await withTimeout(h.result, 1500, "HEAD 清单");
    assert.equal(hr.ok, true, "HEAD 应 200: " + (hr.error && hr.error.code));
    assert.equal(h.res.state.status, 200);
    headCalls += 1;
    await sleep(65);
  }
  assert.ok(headCalls >= 6, "HEAD 刷新次数不足: " + headCalls);
  const during = hlsMod.hlsTranscodeStats();
  assert.equal(during.active, 1, "持续 HEAD 期间任务不得被 idle 回收");
  assert.equal(during.livePids.length, 1, "ffmpeg 子进程应仍存活");
  assert.equal(during.cancelled, baseCancelled, "不应发生 idle 取消");
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "停止 HEAD 后按 idle 取消");
  const after = hlsMod.hlsTranscodeStats();
  assert.equal(after.cancelled, baseCancelled + 1, "停止访问后应被 idle 取消一次");
  assert.equal(after.livePids.length, 0, "取消后子进程应退出");
  const stale = dirsIn(HLS_ROOT).filter((d) => d.startsWith("95002-"));
  assert.deepEqual(stale, [], "取消任务目录应被回收");
});

await test("P6-3 GET 清单刷新 idle：持续取清单不回收，停取后按 idle 取消", async () => {
  const tracker = makeHlsTracker("emitHang");
  const got = getPlaylist("95003", tracker);
  const r = await withTimeout(got.result, 6000, "GET 清单");
  assert.equal(r.ok, true, "GET 清单应成功: " + (r.error && r.error.message));
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 1 && hlsMod.hlsTranscodeStats().livePids.length === 1, 2000, "任务运行中");
  const baseCancelled = hlsMod.hlsTranscodeStats().cancelled;
  const deadline = Date.now() + 820;
  let getCalls = 0;
  while (Date.now() < deadline) {
    const g = getPlaylist("95003", tracker);
    const gr = await withTimeout(g.result, 1500, "GET 清单");
    assert.equal(gr.ok, true, "GET 清单应 200: " + (gr.error && gr.error.code));
    assert.equal(g.res.state.status, 200);
    getCalls += 1;
    await sleep(65);
  }
  assert.ok(getCalls >= 6, "GET 刷新次数不足: " + getCalls);
  const during = hlsMod.hlsTranscodeStats();
  assert.equal(during.active, 1, "持续 GET 清单期间任务不得被 idle 回收");
  assert.equal(during.livePids.length, 1, "ffmpeg 子进程应仍存活");
  assert.equal(during.cancelled, baseCancelled, "不应发生 idle 取消");
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "停止 GET 后按 idle 取消");
  const after = hlsMod.hlsTranscodeStats();
  assert.equal(after.cancelled, baseCancelled + 1, "停止访问后应被 idle 取消一次");
  assert.equal(after.livePids.length, 0, "取消后子进程应退出");
});

await test("P6-4 慢首片超时返回 BUSY(retryAfter=3) 且任务仍活；失败任务保留原错误", async () => {
  const tracker = makeHlsTracker("hang");
  const before = hlsMod.hlsTranscodeStats();
  const started = Date.now();
  const got = getPlaylist("95004", tracker);
  const r = await withTimeout(got.result, 5000, "慢首片 GET 清单");
  const elapsed = Date.now() - started;
  assert.equal(r.ok, false, "慢首片不应返回 200");
  assert.equal(r.error.code, "BUSY", "仍 preparing/running 时应 BUSY 而非 UPSTREAM_ERROR: " + r.error.code + " msg=" + r.error.message);
  assert.equal(r.error.retryAfter, 3, "BUSY 应带 retryAfter=3");
  assert.ok(elapsed >= 180, "应真实等待首片超时窗口: " + elapsed + "ms");
  const during = hlsMod.hlsTranscodeStats();
  assert.equal(during.active, 1, "超时返回 BUSY 后任务应仍存活");
  assert.equal(during.jobs, before.jobs + 1, "任务表项应保留供重试复用");
  assert.equal(during.livePids.length, 1, "ffmpeg 子进程应仍存活");
  assert.equal(during.cancelled, before.cancelled, "BUSY 不得误取消任务");
  assert.equal(tracker.calls(), 1, "不应重复 spawn 转码进程");

  // 清理挂起任务：stopAll 取消并回收目录与子进程。
  const stopped = await withTimeout(hlsMod.stopAllHlsTranscode("p6-test-cleanup"), 5000, "stopAllHlsTranscode");
  assert.equal(stopped.active, 0, "stopAll 后 active 应为 0");
  assert.equal(stopped.livePids.length, 0, "stopAll 后不应有存活子进程");

  // 失败任务：保留原错误 UPSTREAM_ERROR（不是 BUSY、无 retryAfter），并计入 failed。
  const failTracker = makeHlsTracker("fail");
  const beforeFail = hlsMod.hlsTranscodeStats();
  const fg = getPlaylist("95005", failTracker);
  const fr = await withTimeout(fg.result, 5000, "失败任务 GET 清单");
  assert.equal(fr.ok, false, "失败任务不应返回 200");
  assert.equal(fr.error.code, "UPSTREAM_ERROR", "失败任务应保留原错误码: " + fr.error.code);
  assert.equal(fr.error.retryAfter, undefined, "失败任务不应带 retryAfter");
  assert.match(String(fr.error.message), /转码失败/, "错误信息应保留转码失败原因: " + fr.error.message);
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 2500, "失败任务释放槽位");
  const afterFail = hlsMod.hlsTranscodeStats();
  assert.equal(afterFail.failed, beforeFail.failed + 1, "失败计数应 +1");
  assert.equal(afterFail.cancelled, beforeFail.cancelled, "失败不得记为取消");
});

await test("P6-5 不存在分片的 404 与等待超时不替任务续命，idle 仍按时回收", async () => {
  const tracker = makeHlsTracker("emitHang");
  const got = getPlaylist("95005", tracker);
  const r = await withTimeout(got.result, 6000, "GET 清单");
  assert.equal(r.ok, true, "GET 清单应成功: " + (r.error && r.error.message));
  const genMatch = /[?&]gen=([A-Za-z0-9_-]{16,})/.exec(got.res.state.body);
  assert.ok(genMatch, "清单 URI 应携带 gen: " + got.res.state.body);
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 1 && hlsMod.hlsTranscodeStats().livePids.length === 1, 2000, "任务运行中");
  const before = hlsMod.hlsTranscodeStats();
  const res = mockRes();
  // 请求一个尚未生成/永不存在的分片：服务端最多等 10s，但期间不得刷新 lastAccess/touched。
  const missing = await withTimeout(track(hlsMod.serveTranscodeFile({
    epId: "95005", quality: QUALITY, file: "seg_99999.m4s",
    req: { method: "GET", url: "/api/tc/95005/" + QUALITY + "/seg_99999.m4s?gen=" + genMatch[1], headers: {} },
    res, logger: () => {},
  })), 3000, "请求不存在分片");
  assert.equal(missing.ok, false, "不存在分片应返回错误");
  assert.equal(missing.error.code, "NOT_FOUND");
  assert.equal(res.state.status, 0, "失败请求不应写出成功响应头");
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0 && hlsMod.hlsTranscodeStats().livePids.length === 0, 2000, "不存在分片的等待不得阻止 idle 回收");
  const after = hlsMod.hlsTranscodeStats();
  assert.equal(after.cancelled, before.cancelled + 1, "任务应在 idle 到期时被取消一次");
  const stale = dirsIn(HLS_ROOT).filter((d) => d.startsWith("95005-"));
  assert.deepEqual(stale, [], "取消任务目录应被回收");
});

const failed = results.filter((r) => !r.ok).length;
console.log("SUMMARY total=" + results.length + " passed=" + (results.length - failed) + " failed=" + failed);
try { await withTimeout(hlsMod.shutdownHlsTranscode("p6-test-end"), 5000, "shutdownHlsTranscode"); } catch { /* 继续清理 */ }
try { await new Promise((resolve) => server.close(resolve)); } catch { /* 忽略 */ }
if (process.env.P6_KEEP !== "1") {
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 清理测试临时目录失败不影响摘要 */ }
}
process.exitCode = failed > 0 ? 1 : 0;
