// p2-lifecycle.mjs — P2-09/P2-10/P3-3 专项回归（自包含，仅内置模块，可用 HONGGUO_TEST_APP_ROOT 指向基线副本对照）。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p2-lifecycle-"));
const HLS_ROOT = path.join(TEMP, "hls-root");
const STAGE_ROOT = path.join(TEMP, "stage-root");
const DATA_DIR = path.join(TEMP, "data");
const CACHE_DIR = path.join(TEMP, "sdk-cache");
const NO_FFMPEG = path.join(TEMP, "no-such-ffmpeg.exe");

// 所有模块在 env 固定后动态加载；FFMPEG_PATH 指向不存在文件，基线缺转码时不会误用本机 ffmpeg。
Object.assign(process.env, {
  HLS_TC_ROOT: HLS_ROOT,
  TRANSCODE_STAGE_ROOT: STAGE_ROOT,
  DATA_DIR,
  FFMPEG_PATH: NO_FFMPEG,
  TRANSCODE_ENCODER: "x264",
  HONGGUO_HEVC_TRANSCODE: "1",
  HLS_TC_IDLE_MS: "260",
  HLS_TC_SWEEP_INTERVAL_MS: "45",
  HLS_TC_TTL_MS: "60000",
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
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === "EPERM"; }
}
function deadPid() {
  for (let pid = 200000; pid < 420000; pid += 997) {
    if (!pidAlive(pid)) return pid;
  }
  throw new Error("找不到可用的死亡 pid 做启动清理夹具");
}
function dirsIn(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch { return []; }
}
function findChildPid(children) {
  return children.map((c) => c.pid).filter(Boolean);
}
async function killFallback(children) {
  for (const child of children) {
    try { if (child.pid && pidAlive(child.pid)) child.kill("SIGKILL"); } catch { /* 已退出 */ }
  }
}

// 子进程夹具：SDK 用真实 Node 子进程模拟 python resolve_cli.py；HLS 用真实 Node 子进程模拟 ffmpeg。
const SDK_WORKER = path.join(TEMP, "fake-sdk-worker.mjs");
fs.writeFileSync(SDK_WORKER, [
  "const mode = process.env.P2_SDK_MODE || 'hang';",
  "const epId = process.argv[process.argv.indexOf('--video') + 1];",
  "function ok() { process.stdout.write(JSON.stringify({ ok: true, model: { video_list: [{ ep_id: epId }] } }) + String.fromCharCode(10)); }",
  "if (mode === 'hang') { setInterval(() => {}, 1000); }",
  "else if (mode === 'ok') { ok(); }",
  "else if (mode === 'unavailableSlow') { setTimeout(() => { process.stderr.write('ModuleNotFoundError: No module named fake' + String.fromCharCode(10)); process.exit(1); }, 250); }",
  "else { process.exit(3); }",
].join("\n"));

const HLS_WORKER = path.join(TEMP, "fake-hls-worker.mjs");
fs.writeFileSync(HLS_WORKER, [
  "import fs from 'node:fs';",
  "const mode = process.env.P2_FFMPEG_MODE || 'hang';",
  "function emit() {",
  "  fs.writeFileSync('init.mp4', Buffer.from('init'));",
  "  fs.writeFileSync('seg_00000.m4s', Buffer.from('seg'));",
  "  fs.writeFileSync('index.m3u8', '#EXTM3U' + String.fromCharCode(10) + '#EXT-X-MAP:URI=' + String.fromCharCode(34) + 'init.mp4' + String.fromCharCode(34) + String.fromCharCode(10) + '#EXTINF:4.0,' + String.fromCharCode(10) + 'seg_00000.m4s' + String.fromCharCode(10));",
  "}",
  "if (mode === 'emit') { emit(); }",
  "else if (mode === 'emitHang') { emit(); setInterval(() => {}, 1000); }",
  "else if (mode === 'hang') { setInterval(() => {}, 1000); }",
  "else { process.exit(4); }",
].join("\n"));

const sdkMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "sdk-playback.mjs")).href);
const hlsMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "hls-tc.mjs")).href);
const streamMod = await import(pathToFileURL(path.join(APP_ROOT, "server", "stream.mjs")).href);
const QUALITY = streamMod.QUALITIES.has("720p") ? "720p" : Array.from(streamMod.QUALITIES)[0];
const api = { ...sdkMod, ...hlsMod };

function requireApi(names) {
  const missing = names.filter((name) => typeof api[name] !== "function" && api[name] !== true);
  if (missing.length) throw new Error("基线缺少所需导出/API: " + missing.join(", "));
}
function makeSdkTracker(modeMap, defaultMode) {
  const children = [];
  let calls = 0;
  const spawnImpl = (cmd, args, opts) => {
    calls += 1;
    const index = args.indexOf("--video");
    const epId = index >= 0 ? String(args[index + 1]) : "";
    const mode = (modeMap && modeMap[epId]) || defaultMode || "hang";
    const child = spawn(process.execPath, [SDK_WORKER, ...args], {
      ...opts,
      env: { ...(opts && opts.env), P2_SDK_MODE: mode },
    });
    children.push(child);
    return child;
  };
  return { spawnImpl, children, calls: () => calls };
}
function makeHlsTracker(mode) {
  const children = [];
  let calls = 0;
  const spawnImpl = (cmd, args, opts) => {
    calls += 1;
    const child = spawn(process.execPath, [HLS_WORKER, ...args], {
      cwd: opts && opts.cwd,
      env: { ...process.env, P2_FFMPEG_MODE: typeof mode === "function" ? mode() : mode },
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
function fakeVvcCache(openImpl) {
  let openCalls = 0;
  return {
    get calls() { return openCalls; },
    async open(epId, quality) {
      openCalls += 1;
      if (openImpl) return openImpl(epId, quality);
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
function getPlaylist(hls, epId, tracker, cache, extra) {
  const res = mockRes();
  const promise = hls.serveTranscodePlaylist({
    provider: { stream() { throw new Error("provider.stream 不应被调用"); } },
    epId,
    quality: QUALITY,
    req: { method: "GET", headers: {} },
    res,
    authSuffix: "?at=p2",
    cache,
    spawnImpl: tracker.spawnImpl,
    transcodeReady: true,
    ...(extra || {}),
  });
  return { res, result: track(promise) };
}
function headPlaylist(hls, epId, tracker) {
  const res = mockRes();
  const promise = hls.serveTranscodePlaylist({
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

console.log("=== p2-lifecycle APP_ROOT=" + APP_ROOT + " ===");

// ---------------- SDK P2-09 ----------------
await test("SDK-1 队列上限 fail fast BUSY，排队取消从队列移除且不 spawn", async () => {
  const tracker = makeSdkTracker(null, "hang");
  const s2 = sdkMod.createSdkPlayback({ python: process.execPath, cacheDir: CACHE_DIR, concurrency: 1, queueMax: 1, timeoutMs: 900, disabledMs: 1000, spawnImpl: tracker.spawnImpl });
  assert.equal(typeof s2.getStats, "function", "缺少 getStats");
  assert.equal(s2.queueMax, 1, "queueMax 未生效");
  try {
    const p1 = track(s2.resolve("10001"));
    await waitFor(() => tracker.calls() === 1 && s2.getStats().running === 1, 1500, "首个任务占槽运行");
    const queuedAbort = new AbortController();
    const p2 = track(s2.resolve("10002", { signal: queuedAbort.signal }));
    await waitFor(() => s2.getStats().waiting === 1, 1000, "第二任务进入等待队列");
    assert.equal(tracker.calls(), 1);
    const t0 = Date.now();
    const r3 = await withTimeout(track(s2.resolve("10003")), 800, "满队列立即拒绝");
    assert.equal(r3.ok, false, "满队列必须拒绝而不是入队");
    assert.equal(r3.error.code, "BUSY", "满队列错误码应为 BUSY: " + (r3.error && r3.error.code));
    assert.ok(r3.error.retryAfter > 0, "BUSY 应带 retryAfter");
    assert.ok(Date.now() - t0 < 500, "满队列拒绝不能等待");
    assert.equal(tracker.calls(), 1, "拒绝的请求不得 spawn");
    assert.equal(s2.getStats().waiting, 1, "拒绝后原队列长度保持 1");
    assert.equal(s2.getStats().rejected, 1);
    queuedAbort.abort(new Error("排队用户取消"));
    const r2 = await withTimeout(p2, 1500, "排队取消返回");
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, "SDK_CANCELLED", "排队取消错误码: " + (r2.error && r2.error.code));
    await waitFor(() => s2.getStats().waiting === 0, 1000, "取消后队列移除");
    assert.equal(tracker.calls(), 1, "排队取消绝不得 spawn");
    const pre = new AbortController();
    pre.abort(new Error("已取消信号"));
    const r4 = await withTimeout(track(s2.resolve("10004", { signal: pre.signal })), 500, "预取消立即失败");
    assert.equal(r4.ok, false);
    assert.equal(r4.error.code, "SDK_CANCELLED");
    assert.equal(tracker.calls(), 1, "预取消不得 spawn");
    const closing = await withTimeout(s2.shutdown("test-cleanup"), 3000, "SDK-1 shutdown");
    const r1 = await withTimeout(p1, 1500, "运行任务被关停取消");
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, "SDK_SHUTDOWN");
    assert.equal(closing.running, 0);
    assert.equal(closing.livePids.length, 0);
    await waitFor(() => !pidAlive(findChildPid(tracker.children)[0]), 1500, "SDK-1 子进程退出");
  } finally {
    await killFallback(tracker.children);
    if (typeof s2.shutdown === "function") await s2.shutdown("finally").catch(() => {});
  }
});

await test("SDK-2 总 deadline 覆盖排队+运行，超时取消先 kill 等 close 回收槽位/pid", async () => {
  const tracker = makeSdkTracker({ "20003": "ok" }, "hang");
  const sdk = sdkMod.createSdkPlayback({ python: process.execPath, cacheDir: CACHE_DIR, concurrency: 1, queueMax: 2, timeoutMs: 500, disabledMs: 1000, spawnImpl: tracker.spawnImpl });
  if (typeof sdk.getStats !== "function" || typeof sdk.shutdown !== "function") throw new Error("缺少 getStats/shutdown");
  try {
    const p1 = track(sdk.resolve("20001", { timeoutMs: 380 }));
    await waitFor(() => tracker.calls() === 1 && sdk.getStats().running === 1, 1500, "首个 hang 运行");
    const pid1 = findChildPid(tracker.children)[0];
    assert.ok(pid1 && pidAlive(pid1), "真实子进程应在运行");
    const p2 = track(sdk.resolve("20002", { timeoutMs: 120 }));
    await waitFor(() => sdk.getStats().waiting === 1, 1000, "第二任务排队");
    const r2 = await withTimeout(p2, 1200, "排队总 deadline 超时");
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, "SDK_TIMEOUT", "排队超时错误码: " + (r2.error && r2.error.code));
    assert.equal(tracker.calls(), 1, "排队超时不得 spawn");
    const r1 = await withTimeout(p1, 2500, "运行总 deadline 超时");
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, "SDK_TIMEOUT", "运行超时错误码: " + (r1.error && r1.error.code));
    await waitFor(() => sdk.getStats().running === 0 && sdk.getStats().waiting === 0 && sdk.getStats().livePids.length === 0, 1500, "超时后槽位与 livePids 归零");
    assert.equal(pidAlive(pid1), false, "超时 kill 后必须等子进程 close（PID 已退出）");
    assert.ok(sdk.getStats().timedOut >= 2, "timedOut 计数应覆盖两次超时");
    assert.equal(sdk.getStats().active, 0);
    const r3 = await withTimeout(track(sdk.resolve("20003", { timeoutMs: 2000 })), 1500, "超时后槽位复用成功");
    assert.equal(r3.ok, true, "槽位恢复后应可继续取址: " + (r3.error && r3.error.message));
    assert.equal(r3.value.video_list[0].ep_id, "20003");
    assert.equal(tracker.calls(), 2);
  } finally {
    await killFallback(tracker.children);
    if (typeof sdk.shutdown === "function") await sdk.shutdown("finally").catch(() => {});
  }
});

await test("SDK-3 外部 AbortSignal 取消运行中任务：kill 等 close 回收并复用槽位", async () => {
  const tracker = makeSdkTracker({ "30002": "ok", "30003": "hang" }, "hang");
  const sdk = sdkMod.createSdkPlayback({ python: process.execPath, cacheDir: CACHE_DIR, concurrency: 1, queueMax: 2, timeoutMs: 1800, disabledMs: 1000, spawnImpl: tracker.spawnImpl });
  if (typeof sdk.getStats !== "function" || typeof sdk.shutdown !== "function") throw new Error("缺少 getStats/shutdown");
  try {
    const ac = new AbortController();
    const p1 = track(sdk.resolve("30001", { signal: ac.signal, timeoutMs: 3000 }));
    await waitFor(() => tracker.calls() === 1 && sdk.getStats().running === 1, 1500, "首个任务运行");
    const pid1 = findChildPid(tracker.children)[0];
    assert.ok(pidAlive(pid1));
    ac.abort(new Error("用户中止"));
    const r1 = await withTimeout(p1, 2000, "外部取消运行任务");
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, "SDK_CANCELLED", "外部取消错误码: " + (r1.error && r1.error.code));
    await waitFor(() => sdk.getStats().running === 0 && sdk.getStats().livePids.length === 0, 1500, "取消后槽位/livePids 归零");
    assert.equal(pidAlive(pid1), false, "取消必须 kill 且等待子进程退出");
    assert.ok(sdk.getStats().cancelled >= 1);
    const ok = await withTimeout(track(sdk.resolve("30002", { timeoutMs: 2000 })), 2000, "取消后可复用槽位");
    assert.equal(ok.ok, true, "取消后槽位应释放: " + (ok.error && ok.error.message));
  } finally {
    await killFallback(tracker.children);
    if (typeof sdk.shutdown === "function") await sdk.shutdown("finally").catch(() => {});
  }
});

await test("SDK-4 获槽后复核 disabled：排队期间通道禁用，下一任务不 spawn", async () => {
  const tracker = makeSdkTracker({ "40001": "unavailableSlow", "40002": "hang", "40003": "hang" }, "hang");
  const sdk = sdkMod.createSdkPlayback({ python: process.execPath, cacheDir: CACHE_DIR, concurrency: 1, queueMax: 2, timeoutMs: 1800, disabledMs: 5000, spawnImpl: tracker.spawnImpl });
  if (typeof sdk.getStats !== "function" || typeof sdk.shutdown !== "function") throw new Error("缺少 getStats/shutdown");
  try {
    const p1 = track(sdk.resolve("40001", { timeoutMs: 3000 }));
    await waitFor(() => tracker.calls() === 1 && sdk.getStats().running === 1, 1500, "不可用任务占槽");
    const p2 = track(sdk.resolve("40002", { timeoutMs: 3000 }));
    await waitFor(() => sdk.getStats().waiting === 1, 1000, "第二任务排队");
    const r1 = await withTimeout(p1, 2500, "SDK_UNAVAILABLE 返回");
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, "SDK_UNAVAILABLE", "首个失败码: " + (r1.error && r1.error.code));
    const r2 = await withTimeout(p2, 1500, "获槽复核 disabled");
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, "SDK_DISABLED", "获槽后必须复核 disabled: " + (r2.error && r2.error.code));
    assert.equal(tracker.calls(), 1, "disabled 复核失败不得 spawn");
    assert.equal(sdk.available, false, "available 应为 false");
    assert.ok(sdk.getStats().disabledUntil > Date.now(), "disabledUntil 应在未来");
    const r3 = await withTimeout(track(sdk.resolve("40003", { timeoutMs: 1000 })), 600, "禁用期内快速失败");
    assert.equal(r3.ok, false);
    assert.equal(r3.error.code, "SDK_DISABLED");
    assert.equal(tracker.calls(), 1);
  } finally {
    await killFallback(tracker.children);
    if (typeof sdk.shutdown === "function") await sdk.shutdown("finally").catch(() => {});
  }
});

await test("SDK-5 abortAll 取消运行/排队并等 close，实例不永久关闭；shutdown 幂等且拒绝新请求", async () => {
  const tracker = makeSdkTracker({ "50003": "ok" }, "hang");
  const sdk = sdkMod.createSdkPlayback({ python: process.execPath, cacheDir: CACHE_DIR, concurrency: 1, queueMax: 2, timeoutMs: 2500, disabledMs: 1000, spawnImpl: tracker.spawnImpl });
  if (typeof sdk.getStats !== "function" || typeof sdk.abortAll !== "function" || typeof sdk.shutdown !== "function") throw new Error("缺少 getStats/abortAll/shutdown");
  try {
    const p1 = track(sdk.resolve("50001"));
    await waitFor(() => tracker.calls() === 1 && sdk.getStats().running === 1, 1500, "运行任务");
    const pid1 = findChildPid(tracker.children)[0];
    const p2 = track(sdk.resolve("50002"));
    await waitFor(() => sdk.getStats().waiting === 1, 1000, "排队任务");
    const afterAbort = await withTimeout(sdk.abortAll("批量取消"), 2500, "abortAll");
    assert.equal(afterAbort.running, 0);
    assert.equal(afterAbort.waiting, 0);
    assert.equal(afterAbort.livePids.length, 0);
    const r1 = await withTimeout(p1, 1500, "p1 abortAll 结果");
    const r2 = await withTimeout(p2, 1500, "p2 abortAll 结果");
    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    assert.equal(r1.error.code, "SDK_CANCELLED");
    assert.equal(r2.error.code, "SDK_CANCELLED");
    assert.equal(tracker.calls(), 1, "排队取消不 spawn");
    assert.equal(pidAlive(pid1), false, "abortAll 必须等子进程 close");
    assert.equal(sdk.available, true, "abortAll 不应永久关闭实例");
    const ok = await withTimeout(track(sdk.resolve("50003")), 2000, "abortAll 后可继续工作");
    assert.equal(ok.ok, true, "abortAll 后实例应可用: " + (ok.error && ok.error.message));
    const pid2 = findChildPid(tracker.children)[1];
    const shut1 = sdk.shutdown("测试关停");
    const shut2 = sdk.shutdown("重复关停");
    assert.equal(shut1, shut2, "shutdown 应复用同一 promise");
    const closed = await withTimeout(shut1, 2500, "shutdown");
    assert.equal(closed.running, 0);
    assert.equal(closed.livePids.length, 0);
    const late = await withTimeout(track(sdk.resolve("50004")), 500, "shutdown 后拒绝");
    assert.equal(late.ok, false);
    assert.equal(late.error.code, "SDK_SHUTDOWN");
    void pid2;
  } finally {
    await killFallback(tracker.children);
    if (typeof sdk.shutdown === "function") await sdk.shutdown("finally").catch(() => {});
  }
});

await test("SDK-6 模块级 shutdownAllSdkPlayback 钩子回收实例与子进程", async () => {
  if (typeof api.shutdownAllSdkPlayback !== "function" || typeof sdkMod.sdkPlaybackStats !== "function") {
    throw new Error("缺少模块级 shutdownAllSdkPlayback/sdkPlaybackStats 导出");
  }
  const tracker = makeSdkTracker(null, "hang");
  const sdk = sdkMod.createSdkPlayback({ python: process.execPath, cacheDir: CACHE_DIR, concurrency: 1, queueMax: 2, timeoutMs: 3000, disabledMs: 1000, spawnImpl: tracker.spawnImpl });
  assert.equal(typeof sdk.getStats, "function");
  try {
    const p1 = track(sdk.resolve("60001"));
    await waitFor(() => tracker.calls() === 1 && sdk.getStats().running === 1, 1500, "全局关停前任务运行");
    const pid1 = findChildPid(tracker.children)[0];
    assert.ok(pidAlive(pid1));
    const p2 = track(sdk.resolve("60002"));
    await waitFor(() => sdk.getStats().waiting === 1, 1000, "全局关停前任务排队");
    const list = await withTimeout(sdkMod.shutdownAllSdkPlayback("模块级关停"), 3000, "shutdownAllSdkPlayback");
    assert.ok(Array.isArray(list) && list.length >= 1, "应返回实例统计数组");
    assert.ok(list.some((s) => s.shuttingDown === true && s.running === 0 && s.livePids.length === 0), "应含关停实例实时统计");
    const r1 = await withTimeout(p1, 1500, "全局关停取消运行");
    const r2 = await withTimeout(p2, 1500, "全局关停取消排队");
    assert.equal(r1.error && r1.error.code, "SDK_SHUTDOWN");
    assert.equal(r2.error && r2.error.code, "SDK_SHUTDOWN");
    assert.equal(tracker.calls(), 1);
    assert.equal(pidAlive(pid1), false, "模块级关停必须等子进程退出");
    const late = await withTimeout(track(sdk.resolve("60003")), 500, "全局关停后拒绝");
    assert.equal(late.ok, false);
    assert.equal(late.error.code, "SDK_SHUTDOWN");
  } finally {
    await killFallback(tracker.children);
    if (typeof sdk.shutdown === "function") await sdk.shutdown("finally").catch(() => {});
  }
});

// ---------------- HLS P3-3 / P2-10 ----------------
await test("HLS-1 HEAD 无任务只查元数据：NOT_FOUND，provider/spawn/jobs 零增长", async () => {
  let providerCalls = 0;
  const tracker = makeHlsTracker("emit");
  const before = hlsMod.hlsTranscodeStats();
  const res = mockRes();
  let error = null;
  try {
    await hlsMod.serveTranscodePlaylist({
      provider: { stream() { providerCalls += 1; throw new Error("HEAD 不应访问 provider"); } },
      epId: "91001",
      quality: QUALITY,
      req: { method: "HEAD", headers: {} },
      res,
      spawnImpl: tracker.spawnImpl,
      transcodeReady: true,
    });
  } catch (caught) { error = caught; }
  assert.ok(error, "HEAD 无任务必须返回错误状态而不是 200");
  assert.equal(error.code, "NOT_FOUND", "HEAD 无任务状态应为 NOT_FOUND(404): " + error.code);
  assert.equal(error.retryAfter, undefined);
  assert.equal(providerCalls, 0, "HEAD 不得访问 provider");
  assert.equal(tracker.calls(), 0, "HEAD 不得 spawn 转码进程");
  assert.equal(res.state.status, 0, "HEAD 不应写响应头");
  const after = hlsMod.hlsTranscodeStats();
  assert.equal(after.jobs, before.jobs, "HEAD 不得 createJob");
  assert.equal(after.active, 0);
  assert.deepEqual(dirsIn(HLS_ROOT), [], "HEAD 不得创建任务目录");
});

await test("HLS-2 GET 保持功能：创建任务、改写绝对分片 URL；已有任务 HEAD 200 且不读全清单/不新建", async () => {
  const tracker = makeHlsTracker("emit");
  const cache = fakeVvcCache();
  const beforeHeadSpawn = tracker.calls();
  const got = getPlaylist(hlsMod, "92001", tracker, cache);
  const r = await withTimeout(got.result, 6000, "GET 转码清单");
  assert.equal(r.ok, true, "GET 应成功: " + (r.error && r.error.message));
  assert.equal(got.res.state.status, 200);
  assert.equal(got.res.state.headers["x-stream-transcode"], "1");
  // F10：清单中的分片/初始化 URL 必须携带随机任务代次 gen（?gen=<gen>&at=p2），防止旧 URL 命中新任务
  const genMatch = /[?&]gen=([A-Za-z0-9_-]{16,})/.exec(got.res.state.body);
  assert.ok(genMatch, "清单 URI 应携带 gen 任务代次");
  const gen = genMatch[1];
  assert.match(got.res.state.body, new RegExp('URI="/api/tc/92001/720p/init\\.mp4\\?gen=' + gen + '&at=p2"'));
  assert.match(got.res.state.body, new RegExp('/api/tc/92001/720p/seg_00000\\.m4s\\?gen=' + gen + '&at=p2'));
  assert.ok(!got.res.state.body.includes("URI=\"init.mp4\""), "原始相对 init 路径应被改写");
  assert.equal(tracker.calls(), 1, "GET 应 spawn 一次转码");
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0, 2500, "假 ffmpeg 退出并释放槽位");
  assert.equal(tracker.calls(), beforeHeadSpawn + 1);

  // HEAD 已有任务：只 stat 元数据，不 readFileSync 完整清单，不 createJob/spawn/provider。
  const jobCountBefore = hlsMod.hlsTranscodeStats().jobs;
  const origRead = fs.readFileSync;
  let readCalls = 0;
  fs.readFileSync = function patchedRead(target, ...args) {
    if (String(target).includes("92001")) readCalls += 1;
    return origRead.call(this, target, ...args);
  };
  let head;
  try {
    head = headPlaylist(hlsMod, "92001", tracker);
    const hr = await withTimeout(head.result, 1500, "已有任务 HEAD");
    assert.equal(hr.ok, true, "已有任务 HEAD 应成功: " + (hr.error && hr.error.message));
  } finally {
    fs.readFileSync = origRead;
  }
  assert.equal(head.res.state.status, 200);
  assert.equal(head.res.state.headers["content-type"], "application/vnd.apple.mpegurl; charset=utf-8");
  assert.equal(head.res.state.headers["x-stream-transcode"], "1");
  assert.equal(head.res.state.headers["content-length"], undefined, "HEAD 不应按全清单算 content-length");
  assert.equal(readCalls, 0, "HEAD 不得读取完整 m3u8 清单");
  assert.equal(head.res.state.ended, true);
  assert.equal(tracker.calls(), 1, "已有任务 HEAD 不得重新 spawn");
  assert.equal(hlsMod.hlsTranscodeStats().jobs, jobCountBefore, "已有任务 HEAD 不得新建任务");
});

await test("HLS-3 HEAD 任务尚未就绪：BUSY 503 + retry-after，且不新建任务/不 spawn/provider", async () => {
  if (typeof hlsMod.hlsTranscodeStats !== "function" || typeof hlsMod.stopAllHlsTranscode !== "function") {
    throw new Error("缺少 hlsTranscodeStats/stopAllHlsTranscode");
  }
  const tracker = makeHlsTracker("hang");
  let providerCalls = 0;
  const baselineJobs = hlsMod.hlsTranscodeStats().jobs;
  const cache = { open() { return new Promise(() => {}); } };
  const pendingRes = mockRes();
  const pendingPromise = track(hlsMod.serveTranscodePlaylist({
    provider: { stream() { providerCalls += 1; return new Promise(() => {}); } },
    epId: "93001",
    quality: QUALITY,
    req: { method: "GET", headers: {} },
    res: pendingRes,
    cache,
    spawnImpl: tracker.spawnImpl,
    transcodeReady: true,
  }));
  try {
    await waitFor(() => hlsMod.hlsTranscodeStats().jobs === baselineJobs + 1 && hlsMod.hlsTranscodeStats().active === 1, 1500, "准备阶段任务占位");
    const res = mockRes();
    let err = null;
    try {
      await hlsMod.serveTranscodePlaylist({
        provider: { stream() { providerCalls += 1; throw new Error("HEAD 不应访问 provider"); } },
        epId: "93001",
        quality: QUALITY,
        req: { method: "HEAD", headers: {} },
        res,
        spawnImpl: tracker.spawnImpl,
        transcodeReady: true,
      });
    } catch (caught) { err = caught; }
    assert.ok(err, "未就绪 HEAD 应报错");
    assert.equal(err.code, "BUSY", "未就绪 HEAD 应 BUSY: " + err.code);
    assert.equal(err.retryAfter, 1);
    assert.equal(res.state.status, 0);
    assert.equal(tracker.calls(), 0, "HEAD 未就绪不得 spawn");
    assert.equal(providerCalls, 0, "HEAD 未就绪不得访问 provider");
    assert.equal(hlsMod.hlsTranscodeStats().jobs, baselineJobs + 1, "HEAD 未就绪不得新建任务");
  } finally {
    const stopped = await withTimeout(hlsMod.stopAllHlsTranscode("hls-3-cleanup"), 2500, "stopAll 准备阶段");
    assert.equal(stopped.active, 0);
    const pr = await withTimeout(pendingPromise, 1500, "准备阶段 GET 被取消返回");
    assert.equal(pr.ok, false, "准备阶段 GET 应随清理失败");
  }
});

await test("HLS-4 idle 自动取消：kill 等 close、槽位归零、任务目录立即回收", async () => {
  if (typeof hlsMod.hlsTranscodeStats !== "function" || typeof hlsMod.stopAllHlsTranscode !== "function") {
    throw new Error("缺少 hlsTranscodeStats/stopAllHlsTranscode");
  }
  const tracker = makeHlsTracker("hang");
  const cache = fakeVvcCache();
  const pending = getPlaylist(hlsMod, "94001", tracker, cache);
  await waitFor(() => tracker.calls() === 1 && hlsMod.hlsTranscodeStats().active === 1, 1500, "idle 用例任务开始");
  const pid = findChildPid(tracker.children)[0];
  assert.ok(pid && pidAlive(pid), "假 ffmpeg 应存活");
  const r = await withTimeout(pending.result, 4000, "idle 取消 GET 返回");
  assert.equal(r.ok, false, "无人观看后 GET 应失败");
  assert.equal(r.error.code, "UPSTREAM_ERROR", "idle 取消错误码: " + (r.error && r.error.code));
  await waitFor(() => hlsMod.hlsTranscodeStats().active === 0 && hlsMod.hlsTranscodeStats().livePids.length === 0, 1500, "idle 清理槽位");
  assert.equal(pidAlive(pid), false, "idle 取消必须等子进程 close");
  assert.deepEqual(dirsIn(HLS_ROOT), [], "失败/idle 任务目录应立即删除而不是等 TTL");
  assert.ok(hlsMod.hlsTranscodeStats().cancelled >= 1);
  await hlsMod.stopAllHlsTranscode("hls-4-cleanup");
});

await test("HLS-5 stopAll：取消运行+排队、等 close、回收 pid/槽位/目录/暂存，且实例可复用", async () => {
  if (typeof hlsMod.stopAllHlsTranscode !== "function" || typeof hlsMod.hlsTranscodeStats !== "function") {
    throw new Error("缺少 stopAllHlsTranscode/hlsTranscodeStats");
  }
  const tracker = makeHlsTracker("hang");
  const cache = fakeVvcCache();
  const p1 = getPlaylist(hlsMod, "95001", tracker, cache);
  await waitFor(() => tracker.calls() === 1 && hlsMod.hlsTranscodeStats().active === 1, 2500, "running 任务启动");
  const pid = findChildPid(tracker.children)[0];
  assert.ok(pid && pidAlive(pid), "running 转码子进程应存活");
  const p2 = getPlaylist(hlsMod, "95002", tracker, cache);
  await waitFor(() => hlsMod.hlsTranscodeStats().jobs >= 2 && hlsMod.hlsTranscodeStats().queued >= 1, 1500, "第二任务排队");
  const stopped = await withTimeout(hlsMod.stopAllHlsTranscode("hls-5-stop"), 3000, "stopAll 返回");
  assert.equal(stopped.active, 0, "stopAll 后槽位归零");
  assert.equal(stopped.jobs, 0, "stopAll 后任务表清空");
  assert.equal(stopped.queued, 0);
  assert.equal(stopped.livePids.length, 0);
  assert.ok(stopped.removedDirs >= 2, "stopAll 应回收任务目录");
  const r1 = await withTimeout(p1.result, 1500, "running GET 结束");
  const r2 = await withTimeout(p2.result, 1500, "queued GET 结束");
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(tracker.calls(), 1, "排队任务不得 spawn");
  assert.equal(pidAlive(pid), false, "stopAll 必须等子进程 close");
  assert.deepEqual(dirsIn(HLS_ROOT), [], "stopAll 后 hls 根目录无任务目录");
  assert.equal(fs.existsSync(STAGE_ROOT) ? dirsIn(STAGE_ROOT).length : 0, 0, "stopAll 后暂存目录为空");
  assert.equal(typeof hlsMod.stopAllHlsTranscode, "function");
  // stopAll 不永久关闭：后续 GET 可正常创建并完成。
  const tracker2 = makeHlsTracker("emit");
  const got = getPlaylist(hlsMod, "95003", tracker2, fakeVvcCache());
  const r3 = await withTimeout(got.result, 5000, "stopAll 后复用 GET");
  assert.equal(r3.ok, true, "stopAll 后实例应仍可用: " + (r3.error && r3.error.message));
  assert.equal(got.res.state.status, 200);
  await hlsMod.stopAllHlsTranscode("hls-5-cleanup");
});

await test("HLS-6 可等待 shutdownHlsTranscode：取消运行/排队并清理，此后新任务 BUSY", async () => {
  if (typeof hlsMod.shutdownHlsTranscode !== "function" || typeof hlsMod.hlsTranscodeStats !== "function") {
    throw new Error("缺少 shutdownHlsTranscode/hlsTranscodeStats");
  }
  const tracker = makeHlsTracker("hang");
  const cache = fakeVvcCache();
  const p1 = getPlaylist(hlsMod, "96001", tracker, cache);
  await waitFor(() => tracker.calls() === 1 && hlsMod.hlsTranscodeStats().active === 1, 2500, "shutdown 前 running");
  const pid = findChildPid(tracker.children)[0];
  assert.ok(pid && pidAlive(pid));
  const p2 = getPlaylist(hlsMod, "96002", tracker, cache);
  await waitFor(() => hlsMod.hlsTranscodeStats().jobs >= 2 && hlsMod.hlsTranscodeStats().queued >= 1, 1500, "shutdown 前排队");
  const closed = await withTimeout(hlsMod.shutdownHlsTranscode("hls-6-shutdown"), 3000, "shutdownHlsTranscode");
  assert.equal(closed.shuttingDown, true);
  assert.equal(closed.active, 0);
  assert.equal(closed.jobs, 0);
  assert.equal(closed.livePids.length, 0);
  assert.equal(closed.reason, "hls-6-shutdown");
  const r1 = await withTimeout(p1.result, 1500, "running GET 被 shutdown 取消");
  const r2 = await withTimeout(p2.result, 1500, "queued GET 被 shutdown 取消");
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(tracker.calls(), 1, "排队请求不得 spawn");
  assert.equal(pidAlive(pid), false, "shutdown 必须等待 kill close");
  assert.deepEqual(dirsIn(HLS_ROOT), [], "shutdown 后目录清空");
  const lateRes = mockRes();
  const late = await withTimeout(track(hlsMod.serveTranscodePlaylist({
    provider: { stream() { throw new Error("shutdown 后不应访问 provider"); } },
    epId: "96003",
    quality: QUALITY,
    req: { method: "GET", headers: {} },
    res: lateRes,
    spawnImpl: makeHlsTracker("emit").spawnImpl,
    transcodeReady: true,
  })), 1200, "shutdown 后拒绝新 GET");
  assert.equal(late.ok, false);
  assert.equal(late.error.code, "BUSY", "shutdown 后新任务应 BUSY: " + (late.error && late.error.code));
});

await test("HLS-7 启动清理只删本实例死 pid 目录，保留活 pid/无关目录/其他根目录", async () => {
  const startHls = path.join(TEMP, "startup-hls-root");
  const startStage = path.join(TEMP, "startup-stage-root");
  const otherRoot = path.join(TEMP, "other-instance-root");
  fs.mkdirSync(startHls, { recursive: true });
  fs.mkdirSync(startStage, { recursive: true });
  fs.mkdirSync(otherRoot, { recursive: true });
  const dead = deadPid();
  const live = process.pid;
  const staleDir = path.join(startHls, "97001-720p-p" + dead + "-stale");
  const liveDir = path.join(startHls, "97002-720p-p" + live + "-live");
  const foreignDir = path.join(startHls, "not-a-job-dir");
  const otherDir = path.join(otherRoot, "97001-720p-p" + dead + "-stale");
  const staleStage = path.join(startStage, "s-p" + dead + "-stale");
  const liveStage = path.join(startStage, "s-p" + live + "-live");
  for (const dir of [staleDir, liveDir, foreignDir, otherDir, staleStage, liveStage]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, "index.m3u8"), "# stale");
  fs.writeFileSync(path.join(staleStage, "v.h266"), "stale");
  const code = "await import(" + JSON.stringify(pathToFileURL(path.join(APP_ROOT, "server", "hls-tc.mjs")).href) + ");";
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: {
      ...process.env,
      HLS_TC_ROOT: startHls,
      TRANSCODE_STAGE_ROOT: startStage,
      DATA_DIR: path.join(TEMP, "data-startup"),
      FFMPEG_PATH: NO_FFMPEG,
      HLS_TC_SWEEP_INTERVAL_MS: "50",
      TRANSCODE_ENCODER: "x264",
    },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(child.status, 0, "启动清理子进程应成功退出: " + (child.stderr || child.stdout || child.error));
  assert.equal(fs.existsSync(staleDir), false, "启动应清理本实例死 pid 的 hls 任务目录");
  assert.equal(fs.existsSync(liveDir), true, "启动不得清理活 pid 的任务目录");
  assert.equal(fs.existsSync(foreignDir), true, "启动不得清理非 pid 归属目录");
  assert.equal(fs.existsSync(otherDir), true, "启动不得清理其他实例根目录");
  assert.equal(fs.existsSync(staleStage), false, "启动应清理本实例死 pid 的转码暂存目录");
  assert.equal(fs.existsSync(liveStage), true, "启动不得清理活 pid 的暂存目录");
});

const failed = results.filter((r) => !r.ok).length;
console.log("SUMMARY total=" + results.length + " passed=" + (results.length - failed) + " failed=" + failed);
if (process.env.P2_KEEP !== "1") {
  try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 清理测试临时目录失败不影响摘要 */ }
}
process.exitCode = failed > 0 ? 1 : 0;
