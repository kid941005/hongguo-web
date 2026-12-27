// p7-audit-media.mjs — 对抗性审查 F01 / F02 / F10 回归（自包含，仅内置模块，不依赖真实 ffmpeg / GPU / 外网）。
// F01：分片/初始化端点只服务已存在任务，绝不凭历史上下文自动 createJob / 调 provider / spawn；无任务 404；非法参数不污染有效任务。
// F02：episode-cache 按 codec + 真实 actual 档位过滤（auto/compat 默认拒绝 VVC/未知编码，allowVvc 显式放开），回落档不冒充 wanted，
//      旧 policyVersion 实体失效；hls-tc runJob 缓存不匹配回退 provider.stream；stream.mjs 缓存命中前校验 codec/实际档位。
// F10：清单 URI 携带随机任务代次 gen，口令与 gen 拼接正确；无/旧/错 gen 404 不命中新任务；重建/换编码器后 gen 不同；ETag 含 gen。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p7-media-"));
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
  HLS_TC_IDLE_MS: "60000",
  HLS_TC_SWEEP_INTERVAL_MS: "1000",
  HLS_TC_TTL_MS: "60000",
  HLS_TC_FIRST_SEGMENT_WAIT_MS: "8000",
  TRANSCODE_MAX_CONCURRENT: "2",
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
function extractGen(body) {
  const m = /[?&]gen=([A-Za-z0-9_-]{16,})/.exec(String(body || ""));
  return m ? m[1] : "";
}

// 假 ffmpeg：真实 Node 子进程，忽略转码参数，按模式落盘分片夹具或失败。
const HLS_WORKER = path.join(TEMP, "fake-hls-worker.mjs");
fs.writeFileSync(HLS_WORKER, [
  "import fs from 'node:fs';",
  "const mode = process.env.P7_FFMPEG_MODE || 'emit';",
  "function emit() {",
  "  fs.writeFileSync('init.mp4', Buffer.from('init'));",
  "  fs.writeFileSync('seg_00000.m4s', Buffer.from('seg'));",
  "  fs.writeFileSync('index.m3u8', ['#EXTM3U', '#EXT-X-MAP:URI=\"init.mp4\"', '#EXTINF:4.0,', 'seg_00000.m4s', ''].join(String.fromCharCode(10)));",
  "}",
  "if (mode === 'emit') { emit(); }",
  "else if (mode === 'emitHang') { emit(); setInterval(() => {}, 1000); }",
  "else { process.stderr.write('fake encoder failed' + String.fromCharCode(10)); process.exit(4); }",
].join("\n"));

const streamMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "stream.mjs")).href);
const hlsMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "hls-tc.mjs")).href);
const cacheMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "episode-cache.mjs")).href);
const transcodeMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "transcode.mjs")).href);

const IMMUTABLE = "private, max-age=31536000, immutable";

function makeTracker(mode) {
  const children = [];
  let calls = 0;
  const spawnImpl = (cmd, args, opts) => {
    calls += 1;
    const child = spawn(process.execPath, [HLS_WORKER, ...args], {
      cwd: opts && opts.cwd,
      env: { ...process.env, P7_FFMPEG_MODE: typeof mode === "function" ? mode() : mode },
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

// 构造最小 VVC MP4，供真实 stageVvcInput 验证后交给假 ffmpeg 子进程（与 p6-hls 同一夹具）。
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
// 最小合法 MP4 首块（ftyp box），供 stream.mjs 首块结构校验。
const H264_MP4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(4)]);

function fakeVvcStream(epId, quality) {
  return {
    total: VVC_MP4.length,
    quality,
    codec: "vvc",
    channel: "app",
    async chunk(start, end) {
      return VVC_MP4.subarray(start, Math.min(VVC_MP4.length, end + 1));
    },
  };
}
function makeVvcProvider() {
  const calls = [];
  return {
    calls,
    async stream(epId, opts) {
      const quality = (opts && opts.quality) || "720p";
      calls.push({ epId, quality, hasSignal: Boolean(opts && opts.signal) });
      return fakeVvcStream(epId, quality);
    },
  };
}
function fakeH264Stream(requested) {
  const quality = requested === "auto" ? "720p" : requested;
  return {
    total: H264_MP4.length,
    quality,
    codec: "h264",
    channel: "app",
    async chunk(start, end) {
      return H264_MP4.subarray(start, Math.min(H264_MP4.length, end + 1));
    },
  };
}

// 真实 HTTP 服务：/api/tc/<ep>/<q>/<file> → serveTranscodeFile；/api/stream/<ep>?q=&vvc=1 → stream handler。
// 错误映射与 http.mjs 的 statusOf/headersOf 契约一致（NOT_FOUND 404 / BUSY 503 / BAD_INPUT 400 / CODEC_UNSUPPORTED 415 / UPSTREAM_* 502 / no-store）。
let server;
let port = 0;
const streamProvider = {
  calls: [],
  stream(epId, opts) {
    this.calls.push({ epId, quality: opts && opts.quality });
    return streamProviderImpl(epId, opts);
  },
};
let streamProviderImpl = null;
let streamCache = null;
const streamCacheProxy = {
  open(epId, wanted, options) {
    return streamCache ? streamCache.open(epId, wanted, options) : Promise.resolve(null);
  },
};
const streamHandler = streamMod.createStreamHandler({ provider: streamProvider, limit: 6, cache: streamCacheProxy, log: () => {} });

function startServer() {
  server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, "http://127.0.0.1");
      let m = u.pathname.match(/^\/api\/tc\/([^/]+)\/([^/]+)\/([^/]+)$/);
      if (m) {
        await hlsMod.serveTranscodeFile({
          epId: decodeURIComponent(m[1]),
          quality: decodeURIComponent(m[2]),
          file: decodeURIComponent(m[3]),
          req,
          res,
        });
        return;
      }
      m = u.pathname.match(/^\/api\/stream\/([^/]+)$/);
      if (m) {
        await streamHandler(req, res, decodeURIComponent(m[1]), u.searchParams.get("q") || "auto", u.searchParams.get("vvc") === "1");
        return;
      }
      res.statusCode = 404;
      res.end("no-route");
    } catch (error) {
      if (!res.headersSent) {
        const code = error && error.code;
        const status = code === "NOT_FOUND" ? 404
          : code === "BUSY" ? 503
          : code === "BAD_INPUT" || code === "BAD_METHOD" ? 400
          : code === "CODEC_UNSUPPORTED" ? 415
          : code === "UPSTREAM_EMPTY" || code === "UPSTREAM_ERROR" ? 502
          : code === "UPSTREAM_COOLDOWN" ? 503
          : 500;
        const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
        if (error && error.retryAfter) headers["retry-after"] = String(error.retryAfter);
        res.writeHead(status, headers);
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

// ============================================================================================
// F01
// ============================================================================================
await test("F01 无任务：GET/HEAD init.mp4 与 seg_00000.m4s 均 404，不调 provider、不建任务/不 spawn", async () => {
  const tracker = makeTracker("emit");
  const before = hlsMod.hlsTranscodeStats();
  const dirsBefore = dirsIn(HLS_ROOT);
  for (const method of ["GET", "HEAD"]) {
    for (const file of ["init.mp4", "seg_00000.m4s", "seg_00000.m4s?gen=abcdefghijklmnopqrstuvwx"]) {
      const url = "/api/tc/96001/720p/" + file;
      const r = await request(url, { method });
      assert.equal(r.status, 404, method + " " + url + " 应 404");
      assert.equal(r.headers["cache-control"], "no-store", method + " " + url + " 失败响应不得 immutable");
      assert.notEqual(r.headers["cache-control"], IMMUTABLE);
      if (method === "GET") {
        assert.equal(JSON.parse(r.body.toString()).code, "NOT_FOUND");
      }
    }
  }
  // 任意 ep / quality / 分片名 / gen 组合都不能触发转码资源创建
  for (const url of [
    "/api/tc/96001/720p/init.mp4",
    "/api/tc/88888/1080p/seg_00000.m4s?gen=zzzzzzzzzzzzzzzzzzzzzzzz",
    "/api/tc/88888/compat/init.mp4?gen=zzzzzzzzzzzzzzzzzzzzzzzz",
    "/api/tc/77777/999p/seg_00000.m4s?gen=zzzzzzzzzzzzzzzzzzzzzzzz",
    "/api/tc/abc/720p/seg_00000.m4s?gen=zzzzzzzzzzzzzzzzzzzzzzzz",
    "/api/tc/96001/720p/evil.mp4?gen=zzzzzzzzzzzzzzzzzzzzzzzz",
  ]) {
    const r = await request(url);
    assert.ok(r.status === 404 || r.status === 400, url + " 应 404/400 而非 " + r.status);
    assert.equal(r.headers["cache-control"], "no-store");
  }
  const after = hlsMod.hlsTranscodeStats();
  assert.equal(after.jobs, before.jobs, "无任务分片请求不得创建任务");
  assert.equal(after.active, before.active);
  assert.deepEqual(dirsIn(HLS_ROOT), dirsBefore, "不得创建任务目录");
  assert.equal(tracker.calls(), 0, "不得 spawn ffmpeg");
});

await test("F01 HEAD 清单只查既有任务；非法参数 GET/HEAD 不调用 provider、不建任务、不 spawn", async () => {
  const tracker = makeTracker("emit");
  const provider = {
    calls: 0,
    stream() { provider.calls += 1; throw new Error("provider.stream 不应被调用"); },
  };
  const before = hlsMod.hlsTranscodeStats();
  const dirsBefore = dirsIn(HLS_ROOT);
  for (const [ep, q, expectCode] of [
    ["96002", "720p", "NOT_FOUND"],
    ["96002", "1080p", "NOT_FOUND"],
    ["96002", "compat", "NOT_FOUND"],
    ["96002", "999p", "BAD_INPUT"],
    ["abc", "720p", "BAD_INPUT"],
  ]) {
    const res = mockRes();
    const r = await track(hlsMod.serveTranscodePlaylist({ provider, epId: ep, quality: q, req: { method: "HEAD", headers: {} }, res, spawnImpl: tracker.spawnImpl, transcodeReady: true }));
    assert.equal(r.ok, false, "HEAD " + ep + "/" + q + " 不应成功");
    assert.equal(r.error.code, expectCode, "HEAD " + ep + "/" + q + " 错误码: " + r.error.code + " " + r.error.message);
    assert.equal(res.state.status, 0, "失败 HEAD 不应写成功响应头");
  }
  for (const [ep, q] of [["96003", "999p"], ["abc", "720p"], ["96003", "../720p"], ["", "720p"], ["96003", "auto/../x"]]) {
    const res = mockRes();
    const r = await track(hlsMod.serveTranscodePlaylist({ provider, epId: ep, quality: q, req: { method: "GET", headers: {} }, res, spawnImpl: tracker.spawnImpl, transcodeReady: true }));
    assert.equal(r.ok, false, "非法参数 GET " + ep + "/" + q + " 不应成功");
    assert.equal(r.error.code, "BAD_INPUT", "非法参数错误码: " + r.error.code + " " + r.error.message);
    assert.equal(res.state.status, 0);
  }
  {
    const res = mockRes();
    const r = await track(hlsMod.serveTranscodePlaylist({ provider, epId: "96003", quality: "720p", req: { method: "POST", headers: {} }, res, spawnImpl: tracker.spawnImpl, transcodeReady: true }));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "BAD_METHOD");
    assert.equal(res.state.status, 0);
  }
  const after = hlsMod.hlsTranscodeStats();
  assert.equal(provider.calls, 0, "非法参数/HEAD 不得调用 provider.stream");
  assert.equal(tracker.calls(), 0, "非法参数/HEAD 不得 spawn ffmpeg");
  assert.equal(after.jobs, before.jobs, "非法参数/HEAD 不得创建任务");
  assert.deepEqual(dirsIn(HLS_ROOT), dirsBefore, "不得创建任务目录");
});

await test("F01 非法参数不覆盖有效上下文：已有有效任务 A 后非法请求均失败，A 的合法 gen URL 仍可用", async () => {
  const tracker = makeTracker("emit");
  const provider = makeVvcProvider();
  const res = mockRes();
  const r = await withTimeout(track(hlsMod.serveTranscodePlaylist({
    provider, epId: "96010", quality: "720p", req: { method: "GET", headers: {} }, res,
    authSuffix: "?at=f01", spawnImpl: tracker.spawnImpl, transcodeReady: true,
  })), 8000, "有效任务 A 清单");
  assert.equal(r.ok, true, "有效清单应成功: " + (r.error && (r.error.code + " " + r.error.message)));
  const body = res.state.body;
  const gen = extractGen(body);
  assert.ok(gen, "清单应含 gen: " + body);
  assert.equal(provider.calls.length, 1, "有效任务只取流一次");
  assert.equal(tracker.calls(), 1, "有效任务只 spawn 一次");
  const before = hlsMod.hlsTranscodeStats();

  const bad = [
    { epId: "96010", quality: "999p", file: "seg_00000.m4s", method: "GET", url: "/api/tc/96010/999p/seg_00000.m4s?gen=" + gen },
    { epId: "abc", quality: "720p", file: "seg_00000.m4s", method: "GET", url: "/api/tc/abc/720p/seg_00000.m4s?gen=" + gen },
    { epId: "96010", quality: "720p", file: "evil.mp4", method: "GET", url: "/api/tc/96010/720p/evil.mp4?gen=" + gen },
    { epId: "96010", quality: "720p", file: "../index.m3u8", method: "GET", url: "/api/tc/96010/720p/../index.m3u8?gen=" + gen },
    { epId: "96010", quality: "720p", file: "seg_00000.m4s", method: "GET", url: "/api/tc/96010/720p/seg_00000.m4s" },
    { epId: "96010", quality: "720p", file: "seg_00000.m4s", method: "GET", url: "/api/tc/96010/720p/seg_00000.m4s?gen=wronggenwronggenwronggen" },
    { epId: "96010", quality: "720p", file: "init.mp4", method: "GET", url: "/api/tc/96010/720p/init.mp4?gen=wrong&gen=" + gen },
    { epId: "96010", quality: "720p", file: "seg_00000.m4s", method: "GET", url: "/api/tc/96010/720p/seg_00000.m4s?gen=" },
    { epId: "96010", quality: "720p", file: "seg_00000.m4s", method: "POST", url: "/api/tc/96010/720p/seg_00000.m4s?gen=" + gen },
    { epId: "96010", quality: "720p", file: "index.m3u8", method: "GET", url: "/api/tc/96010/720p/index.m3u8?gen=" + gen },
  ];
  for (const c of bad) {
    const rr = mockRes();
    const out = await track(hlsMod.serveTranscodeFile({ epId: c.epId, quality: c.quality, file: c.file, req: { method: c.method, url: c.url, headers: {} }, res: rr, logger: () => {} }));
    assert.equal(out.ok, false, "非法请求不应成功: " + c.url);
    assert.ok(["BAD_INPUT", "BAD_METHOD", "NOT_FOUND"].includes(out.error.code), c.url + " => " + out.error.code);
    assert.equal(rr.state.status, 0, "非法请求不应写出成功响应头: " + c.url);
  }
  const mid = hlsMod.hlsTranscodeStats();
  assert.equal(mid.jobs, before.jobs, "非法请求不得创建/替换任务");
  assert.equal(provider.calls.length, 1, "非法请求不得触发 provider.stream");
  assert.equal(tracker.calls(), 1, "非法请求不得 spawn ffmpeg");

  // 非法请求之后，A 的合法 URL 仍能正常取到分片/初始化段
  const seg = await request("/api/tc/96010/720p/seg_00000.m4s?gen=" + gen + "&at=f01");
  assert.equal(seg.status, 200, "非法请求后合法 gen URL 应仍 200: " + seg.body.toString());
  assert.equal(seg.body.toString(), "seg");
  assert.equal(seg.headers["cache-control"], IMMUTABLE);
  const init = await request("/api/tc/96010/720p/init.mp4?gen=" + gen + "&at=f01");
  assert.equal(init.status, 200);
  assert.equal(init.body.toString(), "init");

  // 再次 GET 清单复用同一任务（gen 不变），不会因非法请求被覆盖/重建
  const res2 = mockRes();
  const r2 = await withTimeout(track(hlsMod.serveTranscodePlaylist({
    provider, epId: "96010", quality: "720p", req: { method: "GET", headers: {} }, res: res2,
    authSuffix: "?at=f01", spawnImpl: tracker.spawnImpl, transcodeReady: true,
  })), 8000, "再次 GET 清单");
  assert.equal(r2.ok, true, "再次 GET 清单应成功: " + (r2.error && r2.error.message));
  assert.equal(extractGen(res2.state.body), gen, "同任务复用应保持同一 gen");
  assert.equal(provider.calls.length, 1, "复用任务不应重复取流");
  assert.equal(tracker.calls(), 1, "复用任务不应重复 spawn");
});

// ============================================================================================
// F02 — episode-cache
// ============================================================================================
await test("F02 episode-cache：auto/compat 拒绝 VVC 缓存；allowVvc 显式放开；回落档不冒充 wanted；旧 meta 失效", async () => {
  assert.equal(cacheMod.EPISODE_CACHE_POLICY_VERSION, 2, "缓存策略版本应为 2");
  const cacheDir = path.join(DATA_DIR, "episode-cache-f02");
  const spec = {};
  const provider = {
    calls: [],
    async stream(epId, opts) {
      const wanted = opts && opts.quality;
      this.calls.push(epId + "|" + wanted);
      const s = spec[epId] || {};
      const codec = s.codec || "h264";
      const quality = s.quality || wanted;
      const bytes = codec === "vvc" ? VVC_MP4 : H264_MP4;
      return {
        total: bytes.length,
        quality,
        codec,
        channel: "app",
        async chunk(start, end) { return bytes.subarray(start, Math.min(bytes.length, end + 1)); },
      };
    },
  };
  const cache = cacheMod.createEpisodeCache({ provider, dir: cacheDir, maxFiles: 10, maxBytes: 10 * 1024 * 1024, ttlMs: 3600000, logger: () => {} });
  const listDir = () => fs.readdirSync(cacheDir).sort();

  // 1) 720p VVC 预热：显式 720p 可命中（供转码/vvc=1），auto/compat 默认不命中；allowVvc:true 才允许 auto
  spec["3001"] = { codec: "vvc", quality: "720p" };
  const e1 = await cache.prewarm("3001", "720p");
  assert.ok(e1, "720p VVC 预热应成功");
  assert.equal(e1.quality, "720p");
  assert.equal(e1.codec, "vvc");
  const meta1 = JSON.parse(fs.readFileSync(path.join(cacheDir, "3001.720p.json"), "utf8"));
  assert.equal(meta1.policyVersion, 2, "新 meta 必须带 policyVersion=2");
  assert.equal(meta1.actual, "720p");
  assert.equal(meta1.aliases.length, 1);
  assert.deepEqual(meta1.aliases, ["720p"], "aliases 只反映真实 actual");
  assert.equal(await cache.open("3001", "auto"), null, "auto 不得命中 VVC 720p 缓存");
  assert.equal(await cache.open("3001", "compat"), null, "compat 不得命中 VVC 720p 缓存");
  const hit720 = await cache.open("3001", "720p");
  assert.ok(hit720, "显式 720p 可命中 VVC 缓存");
  assert.equal(hit720.quality, "720p");
  assert.equal(hit720.codec, "vvc");
  const hitAutoVvc = await cache.open("3001", "auto", { allowVvc: true });
  assert.ok(hitAutoVvc, "显式 allowVvc:true 时 auto 可命中 VVC");
  assert.equal(hitAutoVvc.quality, "720p");
  assert.equal(await cache.open("3001", "compat", { allowVvc: true }), null, "allowVvc 也不让 auto 实际档实体冒充 compat");

  // 2) 1080p 请求回落 compat/h264：只落 3002.compat.*，aliases 只含 compat，不污染 1080p/720p
  spec["3002"] = { codec: "h264", quality: "compat" };
  const e2 = await cache.prewarm("3002", "1080p");
  assert.ok(e2);
  assert.equal(e2.quality, "compat");
  assert.equal(e2.codec, "h264");
  const meta2 = JSON.parse(fs.readFileSync(path.join(cacheDir, "3002.compat.json"), "utf8"));
  assert.equal(meta2.policyVersion, 2);
  assert.equal(meta2.wanted, "1080p");
  assert.equal(meta2.actual, "compat");
  assert.equal(meta2.quality, "compat");
  assert.deepEqual(meta2.aliases, ["compat"], "回落 compat 不得写成 wanted=1080p 别名");
  assert.equal(fs.existsSync(path.join(cacheDir, "3002.1080p.json")), false);
  assert.equal(fs.existsSync(path.join(cacheDir, "3002.1080p.mp4")), false);
  assert.equal(fs.existsSync(path.join(cacheDir, "3002.720p.mp4")), false);
  assert.equal(await cache.open("3002", "1080p"), null, "回落 compat 缓存不得被当成 1080p");
  assert.equal(await cache.open("3002", "720p"), null, "回落 compat 缓存不得被当成 720p");
  const c2 = await cache.open("3002", "compat");
  assert.ok(c2, "compat 可命中真实 compat 实体");
  assert.equal(c2.quality, "compat");
  assert.equal(c2.codec, "h264");
  const a2 = await cache.open("3002", "auto");
  assert.ok(a2, "auto 可命中 h264 直放的 compat 实体");
  assert.equal(a2.quality, "compat");

  // 3) compat 请求实际返回 360p/h264：实体身份是 360p，不冒充 compat；compat 只认 actual=compat
  spec["3003"] = { codec: "h264", quality: "360p" };
  const e3 = await cache.prewarm("3003", "compat");
  assert.ok(e3);
  assert.equal(e3.quality, "360p");
  const meta3 = JSON.parse(fs.readFileSync(path.join(cacheDir, "3003.360p.json"), "utf8"));
  assert.equal(meta3.wanted, "compat");
  assert.equal(meta3.actual, "360p");
  assert.deepEqual(meta3.aliases, ["360p"]);
  assert.equal(await cache.open("3003", "compat"), null, "compat 请求实际 360p 的实体不得被当成 compat");
  const hit360 = await cache.open("3003", "360p");
  assert.ok(hit360);
  assert.equal(hit360.quality, "360p");
  const auto3 = await cache.open("3003", "auto");
  assert.ok(auto3);
  assert.equal(auto3.quality, "360p");

  // 4) 旧版 meta（无 policyVersion）失效：不命中且被清理，不占目录；重新预热按真实档重建
  fs.writeFileSync(path.join(cacheDir, "3004.720p.mp4"), H264_MP4);
  fs.writeFileSync(path.join(cacheDir, "3004.720p.json"), JSON.stringify({
    epId: "3004", wanted: "1080p", actual: "720p", quality: "720p",
    aliases: ["1080p", "720p"], codec: "h264", bytes: H264_MP4.length, createdAt: Date.now(),
  }));
  assert.equal(await cache.open("3004", "720p"), null, "旧版 meta 不得命中显式档");
  assert.equal(await cache.open("3004", "auto"), null, "旧版 meta 不得命中 auto");
  assert.equal(fs.existsSync(path.join(cacheDir, "3004.720p.mp4")), false, "旧版实体文件应被清理");
  assert.equal(fs.existsSync(path.join(cacheDir, "3004.720p.json")), false, "旧版 meta 应被清理");
  // 旧 policyVersion=1 同样失效
  fs.writeFileSync(path.join(cacheDir, "3005.720p.mp4"), H264_MP4);
  fs.writeFileSync(path.join(cacheDir, "3005.720p.json"), JSON.stringify({
    policyVersion: 1, epId: "3005", wanted: "720p", actual: "720p", quality: "720p",
    aliases: ["720p"], codec: "h264", bytes: H264_MP4.length, createdAt: Date.now(),
  }));
  assert.equal(await cache.open("3005", "720p"), null, "policyVersion=1 不得命中");
  assert.equal(fs.existsSync(path.join(cacheDir, "3005.720p.mp4")), false, "旧版本实体应被清理");
  assert.equal(fs.existsSync(path.join(cacheDir, "3005.720p.json")), false);
  spec["3004"] = { codec: "h264", quality: "720p" };
  const callsBefore = provider.calls.length;
  const e4 = await cache.prewarm("3004", "720p");
  assert.ok(e4, "旧 meta 清理后应可重新预热");
  assert.equal(provider.calls.length, callsBefore + 1, "旧 meta 失效后必须重新拉取上游");
  const meta4 = JSON.parse(fs.readFileSync(path.join(cacheDir, "3004.720p.json"), "utf8"));
  assert.equal(meta4.policyVersion, 2);
  assert.equal(meta4.actual, "720p");
  assert.deepEqual(meta4.aliases, ["720p"]);
  const h4 = await cache.open("3004", "720p");
  assert.ok(h4);
  assert.equal(h4.quality, "720p");
  const a4 = await cache.open("3004", "auto");
  assert.ok(a4);
  assert.equal(a4.quality, "720p");

  assert.equal(cache.stats().policyVersion, 2, "stats 应暴露 policyVersion=2");
  assert.ok(listDir().includes("3002.compat.mp4") && !listDir().some((n) => n.startsWith("3002.1080p") || n.startsWith("3002.720p")));
  await cache.clear();
});

// ============================================================================================
// F02 — hls-tc runJob
// ============================================================================================
await test("F02 hls-tc：缓存档位/编码不匹配时回退 provider.stream 重新取流；匹配缓存仍直接复用", async () => {
  const tracker = makeTracker("emit");
  const mismatchCache = {
    calls: [],
    async open(epId, quality) {
      this.calls.push({ epId, quality });
      return {
        codec: "h264",
        quality: "compat",
        total: VVC_MP4.length,
        async chunk(start, end) { return VVC_MP4.subarray(start, Math.min(VVC_MP4.length, end + 1)); },
      };
    },
  };
  const provider = makeVvcProvider();
  const res = mockRes();
  const r = await withTimeout(track(hlsMod.serveTranscodePlaylist({
    provider, epId: "96020", quality: "720p", req: { method: "GET", headers: {} }, res,
    authSuffix: "?at=f02", cache: mismatchCache, spawnImpl: tracker.spawnImpl, transcodeReady: true,
  })), 8000, "缓存不匹配回退 provider 的清单");
  assert.equal(r.ok, true, "缓存不匹配应回退 provider.stream 并成功: " + (r.error && (r.error.code + " " + r.error.message)));
  assert.equal(mismatchCache.calls.length, 1);
  assert.equal(mismatchCache.calls[0].epId, "96020");
  assert.equal(mismatchCache.calls[0].quality, "720p");
  assert.equal(provider.calls.length, 1, "缓存不匹配应重新取流一次（不是直接 UPSTREAM_COOLDOWN）");
  assert.equal(provider.calls[0].epId, "96020");
  assert.equal(provider.calls[0].quality, "720p");
  assert.equal(tracker.calls(), 1, "重新取流成功后应 spawn 转码一次");
  const gen = extractGen(res.state.body);
  assert.ok(gen);
  assert.ok(res.state.body.includes("/api/tc/96020/720p/seg_00000.m4s?gen=" + gen + "&at=f02"), res.state.body);
  assert.ok(res.state.body.includes("/api/tc/96020/720p/init.mp4?gen=" + gen + "&at=f02"), res.state.body);
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "任务 96020 完成释放槽位");

  // 匹配的 VVC 720p 缓存仍直接复用，不调 provider.stream
  const provider2 = makeVvcProvider();
  const matchCache = {
    calls: [],
    async open(epId, quality) {
      this.calls.push({ epId, quality });
      return fakeVvcStream(epId, quality);
    },
  };
  const res2 = mockRes();
  const r2 = await withTimeout(track(hlsMod.serveTranscodePlaylist({
    provider: provider2, epId: "96022", quality: "720p", req: { method: "GET", headers: {} }, res: res2,
    cache: matchCache, spawnImpl: tracker.spawnImpl, transcodeReady: true,
  })), 8000, "匹配缓存直接复用的清单");
  assert.equal(r2.ok, true, "匹配 VVC 缓存应成功: " + (r2.error && r2.error.message));
  assert.equal(matchCache.calls.length, 1);
  assert.equal(provider2.calls.length, 0, "缓存档位/编码匹配时不应回退 provider.stream");
  assert.equal(tracker.calls(), 2, "匹配缓存路径 spawn 一次");
  assert.ok(extractGen(res2.state.body));
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "任务 96022 完成释放槽位");
});

await test("F02 hls-tc：缓存不匹配且 provider 仍回落不匹配档位 → 可读错误，不 spawn ffmpeg", async () => {
  const tracker = makeTracker("emit");
  const mismatchCache = {
    async open() {
      return {
        codec: "h264",
        quality: "compat",
        total: H264_MP4.length,
        async chunk(start, end) { return H264_MP4.subarray(start, Math.min(H264_MP4.length, end + 1)); },
      };
    },
  };
  const provider = {
    calls: [],
    async stream(epId, opts) {
      this.calls.push({ epId, quality: opts && opts.quality });
      return {
        codec: "h264",
        quality: "compat",
        total: H264_MP4.length,
        async chunk(start, end) { return H264_MP4.subarray(start, Math.min(H264_MP4.length, end + 1)); },
      };
    },
  };
  const res = mockRes();
  const r = await withTimeout(track(hlsMod.serveTranscodePlaylist({
    provider, epId: "96021", quality: "720p", req: { method: "GET", headers: {} }, res,
    cache: mismatchCache, spawnImpl: tracker.spawnImpl, transcodeReady: true,
  })), 8000, "provider 仍回落的清单");
  assert.equal(r.ok, false, "provider 仍回落不匹配档位时不应成功");
  assert.equal(r.error.code, "UPSTREAM_ERROR", "播放列表层应报转码失败: " + r.error.code + " " + r.error.message);
  assert.match(r.error.message, /转码失败/, "错误应可读: " + r.error.message);
  assert.match(r.error.message, /720p/, "错误应指出请求档位: " + r.error.message);
  assert.match(r.error.message, /compat|360P|回落/, "错误应指出实际回落档位: " + r.error.message);
  assert.equal(provider.calls.length, 1, "应回退 provider.stream 且只尝试一次");
  assert.equal(provider.calls[0].quality, "720p");
  assert.equal(tracker.calls(), 0, "仍不匹配时不得 spawn ffmpeg");
  assert.equal(res.state.status, 0, "失败不应写出成功响应头");
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "失败任务 96021 释放槽位");
});

// ============================================================================================
// F02 — stream.mjs
// ============================================================================================
await test("F02 stream.mjs：缓存命中前校验 codec/真实档位，VVC 不以 video/mp4 给 auto/compat；显式档 415；vvc=1 可直取", async () => {
  const vvcEntity = () => ({
    total: VVC_MP4.length,
    quality: "720p",
    codec: "vvc",
    createReadStream(start, end) { return Readable.from([VVC_MP4.subarray(start, end + 1)]); },
  });

  // 1) auto：即使缓存层误返回 VVC 720p，stream.mjs 也必须忽略并走上游（不出现 x-episode-cache: hit）
  let openCalls = [];
  streamCache = { async open(epId, wanted, options) { openCalls.push({ epId, wanted, options }); return vvcEntity(); } };
  streamProvider.calls.length = 0;
  streamProviderImpl = async (epId, opts) => fakeH264Stream(opts.quality);
  let r = await request("/api/stream/97001?q=auto");
  assert.equal(r.status, 200, "auto 应走上游成功: " + r.body.toString());
  assert.equal(r.headers["x-episode-cache"], undefined, "auto 不得命中 VVC 缓存");
  assert.equal(r.headers["x-stream-codec"], "h264");
  assert.equal(r.headers["x-stream-quality"], "720p");
  assert.equal(r.body.equals(H264_MP4), true, "auto 响应体应来自上游 h264 流");
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].epId, "97001");
  assert.equal(openCalls[0].wanted, "auto");
  assert.equal(openCalls[0].options && openCalls[0].options.allowVvc, false);
  assert.equal(streamProvider.calls.length, 1);
  assert.equal(streamProvider.calls[0].quality, "auto");

  // 2) compat：缓存误返回 VVC 720p → 忽略并走上游
  openCalls = [];
  streamProvider.calls.length = 0;
  r = await request("/api/stream/97002?q=compat");
  assert.equal(r.status, 200, "compat 应走上游成功: " + r.body.toString());
  assert.equal(r.headers["x-episode-cache"], undefined);
  assert.equal(r.headers["x-stream-codec"], "h264");
  assert.equal(r.headers["x-stream-quality"], "compat");
  assert.equal(streamProvider.calls.length, 1);
  assert.equal(streamProvider.calls[0].quality, "compat");
  assert.equal(openCalls[0].options && openCalls[0].options.allowVvc, false);

  // 3) compat：缓存返回 h264 但真实档位是 720p（不是 compat）→ 忽略并走上游
  openCalls = [];
  streamProvider.calls.length = 0;
  streamCache = {
    async open(epId, wanted, options) {
      openCalls.push({ epId, wanted, options });
      return {
        total: H264_MP4.length, quality: "720p", codec: "h264",
        createReadStream(start, end) { return Readable.from([H264_MP4.subarray(start, end + 1)]); },
      };
    },
  };
  r = await request("/api/stream/97008?q=compat");
  assert.equal(r.status, 200, "compat 遇错档缓存应走上游: " + r.body.toString());
  assert.equal(r.headers["x-episode-cache"], undefined, "compat 不得把 720p 实体当 compat");
  assert.equal(r.headers["x-stream-quality"], "compat");
  assert.equal(streamProvider.calls.length, 1);
  assert.equal(streamProvider.calls[0].quality, "compat");

  // 4) 显式 720p 命中 VVC 缓存且未 allowVvc → 415 CODEC_UNSUPPORTED，不调用上游
  openCalls = [];
  streamProvider.calls.length = 0;
  streamCache = { async open(epId, wanted, options) { openCalls.push({ epId, wanted, options }); return vvcEntity(); } };
  r = await request("/api/stream/97003?q=720p");
  assert.equal(r.status, 415, "显式 720p 遇 VVC 缓存应 415: " + r.body.toString());
  assert.equal(JSON.parse(r.body.toString()).code, "CODEC_UNSUPPORTED");
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(streamProvider.calls.length, 0, "VVC 显式档应 415 而非回退上游");
  assert.equal(openCalls[0].options && openCalls[0].options.allowVvc, false);

  // 5) 显式 720p + vvc=1（allowVvc=true）→ 命中 VVC 缓存直出
  openCalls = [];
  streamProvider.calls.length = 0;
  r = await request("/api/stream/97004?q=720p&vvc=1");
  assert.equal(r.status, 200, "vvc=1 应允许命中 VVC 缓存: " + r.body.toString());
  assert.equal(r.headers["x-episode-cache"], "hit");
  assert.equal(r.headers["x-stream-codec"], "vvc");
  assert.equal(r.headers["x-stream-quality"], "720p");
  assert.equal(r.body.equals(VVC_MP4), true);
  assert.equal(streamProvider.calls.length, 0);
  assert.equal(openCalls[0].options && openCalls[0].options.allowVvc, true);

  // 6) 显式 720p 命中 h264 但 actual=compat（错档缓存）→ 忽略缓存走上游 720p
  openCalls = [];
  streamProvider.calls.length = 0;
  streamCache = {
    async open(epId, wanted, options) {
      openCalls.push({ epId, wanted, options });
      return {
        total: H264_MP4.length, quality: "compat", codec: "h264",
        createReadStream(start, end) { return Readable.from([H264_MP4.subarray(start, end + 1)]); },
      };
    },
  };
  streamProviderImpl = async (epId, opts) => fakeH264Stream(opts.quality);
  r = await request("/api/stream/97005?q=720p");
  assert.equal(r.status, 200, "显式 720p 遇错档缓存应走上游: " + r.body.toString());
  assert.equal(r.headers["x-episode-cache"], undefined);
  assert.equal(r.headers["x-stream-quality"], "720p");
  assert.equal(r.headers["x-stream-codec"], "h264");
  assert.equal(streamProvider.calls.length, 1);
  assert.equal(streamProvider.calls[0].quality, "720p");

  // 7) auto 遇未知/空 codec 缓存 → 忽略走上游
  openCalls = [];
  streamProvider.calls.length = 0;
  streamCache = {
    async open(epId, wanted, options) {
      openCalls.push({ epId, wanted, options });
      return {
        total: H264_MP4.length, quality: "720p", codec: "",
        createReadStream(start, end) { return Readable.from([H264_MP4.subarray(start, end + 1)]); },
      };
    },
  };
  r = await request("/api/stream/97006?q=auto");
  assert.equal(r.status, 200, "auto 遇未知 codec 缓存应走上游: " + r.body.toString());
  assert.equal(r.headers["x-episode-cache"], undefined);
  assert.equal(streamProvider.calls.length, 1);

  // 8) HEAD：不查缓存、不取上游
  openCalls = [];
  streamProvider.calls.length = 0;
  r = await request("/api/stream/97007?q=auto", { method: "HEAD" });
  assert.equal(r.status, 200);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.body.length, 0);
  assert.equal(openCalls.length, 0);
  assert.equal(streamProvider.calls.length, 0);
  streamCache = null;
});

// ============================================================================================
// F10
// ============================================================================================
let genA = "";
let etagA = "";
let genB = "";
let genA2 = "";

await test("F10 清单 URI 携带随机 gen 与口令正确组合；各任务 gen 唯一；正确 gen 下发 ETag/immutable，无/错/旧 gen 404 no-store", async () => {
  const tracker = makeTracker("emit");
  const getBody = async (epId, suffix) => {
    const res = mockRes();
    const r = await withTimeout(track(hlsMod.serveTranscodePlaylist({
      provider: makeVvcProvider(), epId, quality: "720p", req: { method: "GET", headers: {} }, res,
      authSuffix: suffix, spawnImpl: tracker.spawnImpl, transcodeReady: true,
    })), 8000, "GET 清单 " + epId);
    assert.equal(r.ok, true, "GET 清单失败 " + epId + ": " + (r.error && (r.error.code + " " + r.error.message)));
    return res.state.body;
  };
  const bodyA = await getBody("96030", "?at=secret");
  genA = extractGen(bodyA);
  assert.match(genA, /^[A-Za-z0-9_-]{16,}$/, "gen 应为足够长的随机串: " + genA);
  assert.ok(!genA.includes("96030") && !genA.toLowerCase().includes("720p"), "gen 不得由 ep/quality 推导: " + genA);
  assert.ok(bodyA.includes('URI="/api/tc/96030/720p/init.mp4?gen=' + genA + '&at=secret"'), "MAP URI 应带 gen 与 at: " + bodyA);
  assert.ok(bodyA.includes("/api/tc/96030/720p/seg_00000.m4s?gen=" + genA + "&at=secret"), "分片 URI 应带 gen 与 at: " + bodyA);
  assert.ok(!bodyA.includes("??") && !bodyA.includes("&&") && !bodyA.includes("?gen=" + genA + "?at"), "口令与 gen 拼接不应出现 ?? / && / 重复 ?: " + bodyA);
  for (const line of bodyA.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (t.charAt(0) === "#" && t.indexOf("#EXT-X-MAP:") !== 0) continue;
    assert.ok(t.includes("gen=" + genA), "每个 MAP/分片 URI 都应带 gen: " + t);
    assert.ok(t.includes("at=secret"), "每个 MAP/分片 URI 都应带访问口令: " + t);
  }

  // authSuffix 为 &at=xxx 与空串时同样正确
  const bodyB = await getBody("96031", "&at=secret2");
  genB = extractGen(bodyB);
  assert.ok(genB && genB !== genA, "不同任务 gen 应唯一");
  assert.ok(bodyB.includes("/api/tc/96031/720p/init.mp4?gen=" + genB + "&at=secret2"), bodyB);
  assert.ok(bodyB.includes("/api/tc/96031/720p/seg_00000.m4s?gen=" + genB + "&at=secret2"), bodyB);
  assert.ok(!bodyB.includes("?&") && !bodyB.includes("&&"), "&at 口令不应拼出 ?& 或 &&: " + bodyB);
  const bodyC = await getBody("96032", "");
  const genC = extractGen(bodyC);
  assert.ok(genC && genC !== genA && genC !== genB, "第三个任务 gen 应唯一");
  assert.ok(bodyC.includes("/api/tc/96032/720p/seg_00000.m4s?gen=" + genC), bodyC);
  assert.ok(bodyC.includes("/api/tc/96032/720p/init.mp4?gen=" + genC + '"'), bodyC);
  assert.ok(!bodyC.includes("&at=") && !bodyC.includes("?gen=" + genC + "&"), "无口令时不应多拼 &: " + bodyC);
  assert.ok(!bodyC.includes("?gen=" + genC + "?") && !bodyC.includes("??"), bodyC);

  // 正确 gen：200 + immutable + ETag 含 gen
  const segUrl = "/api/tc/96030/720p/seg_00000.m4s?gen=" + genA + "&at=secret";
  let r = await request(segUrl);
  assert.equal(r.status, 200, "正确 gen 应 200: " + r.body.toString());
  assert.equal(r.body.toString(), "seg");
  assert.equal(r.headers["cache-control"], IMMUTABLE);
  assert.ok(r.headers.etag && r.headers.etag.includes(genA), "ETag 应含任务代次 gen: " + r.headers.etag);
  etagA = r.headers.etag;
  const init = await request("/api/tc/96030/720p/init.mp4?gen=" + genA + "&at=secret");
  assert.equal(init.status, 200);
  assert.equal(init.body.toString(), "init");
  assert.equal(init.headers["content-type"], "video/mp4");
  assert.equal(init.headers["cache-control"], IMMUTABLE);
  assert.ok(init.headers.etag.includes(genA));
  const nm = await request(segUrl, { headers: { "if-none-match": etagA } });
  assert.equal(nm.status, 304, "正确 gen + 当前 ETag 才可 304");
  assert.equal(nm.headers.etag, etagA);
  assert.equal(nm.headers["cache-control"], IMMUTABLE);
  const headOk = await request(segUrl, { method: "HEAD" });
  assert.equal(headOk.status, 200);
  assert.equal(headOk.body.length, 0);
  assert.equal(headOk.headers.etag, etagA);
  assert.equal(headOk.headers["cache-control"], IMMUTABLE);
  const range = await request(segUrl, { headers: { range: "bytes=1-2" } });
  assert.equal(range.status, 206);
  assert.equal(range.body.toString(), "eg");
  assert.equal(range.headers.etag, etagA);

  // 无 gen / 错 gen / 别的任务 gen / 重复参数首值为错 → 404 NOT_FOUND + no-store（不是 immutable）
  for (const badUrl of [
    "/api/tc/96030/720p/seg_00000.m4s",
    "/api/tc/96030/720p/init.mp4",
    "/api/tc/96030/720p/seg_00000.m4s?gen=",
    "/api/tc/96030/720p/seg_00000.m4s?gen=wronggenwronggenwronggen",
    "/api/tc/96030/720p/init.mp4?gen=" + genB,
    "/api/tc/96030/720p/seg_00000.m4s?gen=" + genA + "x",
    "/api/tc/96030/720p/seg_00000.m4s?gen=wrong&gen=" + genA,
    "/api/tc/96030/720p/init.mp4?gen=wrong&gen=" + genA,
  ]) {
    const d = await request(badUrl);
    assert.equal(d.status, 404, "无/错/别的任务 gen 应 404: " + badUrl);
    assert.equal(JSON.parse(d.body.toString()).code, "NOT_FOUND", badUrl);
    assert.equal(d.headers["cache-control"], "no-store", "错误响应必须 no-store: " + badUrl);
    assert.notEqual(d.headers["cache-control"], IMMUTABLE);
    assert.notEqual(d.body.toString(), "seg");
    assert.notEqual(d.body.toString(), "init");
  }
  const badHead = await request("/api/tc/96030/720p/seg_00000.m4s", { method: "HEAD" });
  assert.equal(badHead.status, 404);
  assert.equal(badHead.headers["cache-control"], "no-store");
  const badInitHead = await request("/api/tc/96030/720p/init.mp4?gen=wronggenwronggenwronggen", { method: "HEAD" });
  assert.equal(badInitHead.status, 404);
  assert.equal(badInitHead.headers["cache-control"], "no-store");
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "任务 96030/96031/96032 完成");
});

await test("F10 重建与换编码器后 gen 不同；旧 gen 不得命中新任务分片/初始化（即使带旧 If-None-Match）", async () => {
  assert.ok(genA && genB && etagA, "依赖上一用例产出的 genA/etagA");
  const tracker = makeTracker("emit");
  const provider = makeVvcProvider();
  // 1) 重建：stopAll 回收已完成任务（目录/表项），同 ep/quality 再 GET 清单 → 新任务新 gen
  await withTimeout(hlsMod.stopAllHlsTranscode("p7-rebuild"), 5000, "stopAllHlsTranscode");
  assert.equal(hlsMod.hlsTranscodeStats().jobs, 0, "stopAll 后任务表应清空");
  const resA2 = mockRes();
  const rA2 = await withTimeout(track(hlsMod.serveTranscodePlaylist({
    provider, epId: "96030", quality: "720p", req: { method: "GET", headers: {} }, res: resA2,
    authSuffix: "?at=secret", spawnImpl: tracker.spawnImpl, transcodeReady: true,
  })), 8000, "重建清单");
  assert.equal(rA2.ok, true, "重建清单应成功: " + (rA2.error && (rA2.error.code + " " + rA2.error.message)));
  genA2 = extractGen(resA2.state.body);
  assert.ok(genA2, "重建清单应含新 gen");
  assert.notEqual(genA2, genA, "重建后 gen 必须不同");
  assert.notEqual(genA2, genB, "重建后 gen 不得复用其他任务 gen");
  assert.ok(resA2.state.body.includes("/api/tc/96030/720p/seg_00000.m4s?gen=" + genA2 + "&at=secret"));

  // 旧 gen 取新任务：404 NOT_FOUND + no-store；即使带旧 ETag 也不得 304/200，不得读到新文件内容
  for (const item of [
    { file: "seg_00000.m4s", headers: { "if-none-match": etagA }, oldContent: "seg" },
    { file: "seg_00000.m4s", headers: {}, oldContent: "seg" },
    { file: "init.mp4", headers: {}, oldContent: "init" },
  ]) {
    const d = await request("/api/tc/96030/720p/" + item.file + "?gen=" + genA + "&at=secret", { headers: item.headers });
    assert.equal(d.status, 404, "旧 gen 不得命中新任务: " + item.file + " " + JSON.stringify(item.headers));
    assert.equal(JSON.parse(d.body.toString()).code, "NOT_FOUND");
    assert.equal(d.headers["cache-control"], "no-store");
    assert.notEqual(d.headers.etag && d.headers.etag.includes(genA2), true, "旧 gen 请求不得返回新任务 ETag");
    assert.notEqual(d.body.toString(), item.oldContent);
  }
  // 新 gen 正常服务，ETag 与旧任务不同
  const fresh = await request("/api/tc/96030/720p/seg_00000.m4s?gen=" + genA2 + "&at=secret");
  assert.equal(fresh.status, 200, "新 gen 应 200: " + fresh.body.toString());
  assert.equal(fresh.body.toString(), "seg");
  assert.equal(fresh.headers["cache-control"], IMMUTABLE);
  assert.ok(fresh.headers.etag.includes(genA2), "新任务 ETag 应含新 gen: " + fresh.headers.etag);
  assert.notEqual(fresh.headers.etag, etagA, "新任务 ETag 不得与旧任务相同");
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "重建任务完成");

  // 2) 换编码器配置：stopAll → 重置编码器探测缓存 → TRANSCODE_ENCODER 改为未知值（回退 libx264，configured 已变化）→ 新任务 gen 再次不同
  await withTimeout(hlsMod.stopAllHlsTranscode("p7-rebuild-2"), 5000, "stopAllHlsTranscode#2");
  const beforeEnc = hlsMod.hlsTranscodeStats();
  const oldEncoder = process.env.TRANSCODE_ENCODER;
  let bodyEnc = "";
  try {
    process.env.TRANSCODE_ENCODER = "x265";
    transcodeMod.resetTranscodeEncoderCache();
    const resA3 = mockRes();
    const rA3 = await withTimeout(track(hlsMod.serveTranscodePlaylist({
      provider, epId: "96030", quality: "720p", req: { method: "GET", headers: {} }, res: resA3,
      authSuffix: "?at=secret", spawnImpl: tracker.spawnImpl, transcodeReady: true,
    })), 8000, "换编码器配置后的清单");
    assert.equal(rA3.ok, true, "换编码器配置后清单应成功: " + (rA3.error && (rA3.error.code + " " + rA3.error.message)));
    bodyEnc = resA3.state.body;
  } finally {
    process.env.TRANSCODE_ENCODER = oldEncoder || "x264";
    transcodeMod.resetTranscodeEncoderCache();
  }
  const genA3 = extractGen(bodyEnc);
  assert.ok(genA3, "换编码器配置后清单应含 gen");
  assert.notEqual(genA3, genA2, "换编码器配置后 gen 必须不同");
  assert.notEqual(genA3, genA, "换编码器配置后 gen 必须不同");
  assert.ok(hlsMod.hlsTranscodeStats().encoderFallbacks >= beforeEnc.encoderFallbacks + 1, "编码器配置变化应触发回退计数（新任务重新选择编码器）");
  const stale2 = await request("/api/tc/96030/720p/seg_00000.m4s?gen=" + genA2 + "&at=secret");
  assert.equal(stale2.status, 404, "换编码器后旧 gen 不得命中新任务");
  assert.equal(stale2.headers["cache-control"], "no-store");
  const staleInit = await request("/api/tc/96030/720p/init.mp4?gen=" + genA2 + "&at=secret");
  assert.equal(staleInit.status, 404);
  const okNew = await request("/api/tc/96030/720p/seg_00000.m4s?gen=" + genA3 + "&at=secret");
  assert.equal(okNew.status, 200, "新 gen 应 200: " + okNew.body.toString());
  assert.equal(okNew.body.toString(), "seg");
  assert.ok(okNew.headers.etag.includes(genA3));
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 3000, "换编码器配置后的任务完成");
});

const failed = results.filter((r) => !r.ok).length;
console.log("SUMMARY total=" + results.length + " passed=" + (results.length - failed) + " failed=" + failed);
try { await withTimeout(hlsMod.shutdownHlsTranscode("p7-media-end"), 5000, "shutdownHlsTranscode"); } catch { /* 继续清理 */ }
try {
  await new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  });
} catch { /* 忽略 */ }
if (process.env.P7_KEEP !== "1") {
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 清理测试临时目录失败不影响摘要 */ }
}
process.exitCode = failed > 0 ? 1 : 0;
