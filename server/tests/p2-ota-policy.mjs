import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

// P2-01/02/03/04 OTA 策略、重启闸门、持久化幂等与响应流式上限专项回归。
// 自包含：只使用 Node 内置模块；通过 OTA_UPDATER_MODULE 可指向修复前基线模块做对照。
const MODULE_URL = process.env.OTA_UPDATER_MODULE
  ? pathToFileURL(path.resolve(process.env.OTA_UPDATER_MODULE)).href
  : new URL("../updater.mjs", import.meta.url).href;
const updaterModule = await import(MODULE_URL);

const roots = [];
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p2-ota-"));
  roots.push(root);
  return root;
}
function writeFileEnsured(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
function writeJson(file, value) { writeFileEnsured(file, JSON.stringify(value, null, 2) + "\n"); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function sha256(data) { return crypto.createHash("sha256").update(data).digest("hex"); }

function createFakeTimers() {
  const saved = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const state = { now: Date.now(), seq: 1, timers: new Map() };
  const handle = (id) => ({ id, unref() { return this; }, ref() { return this; } });
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = state.seq += 1;
    state.timers.set(id, { id, at: state.now + Math.max(0, Number(ms) || 0), fn, args, interval: 0 });
    return handle(id);
  };
  globalThis.clearTimeout = (h) => { state.timers.delete(h && typeof h === "object" ? h.id : h); };
  globalThis.setInterval = (fn, ms = 1, ...args) => {
    const id = state.seq += 1;
    const delay = Math.max(1, Number(ms) || 1);
    state.timers.set(id, { id, at: state.now + delay, fn, args, interval: delay });
    return handle(id);
  };
  globalThis.clearInterval = (h) => { state.timers.delete(h && typeof h === "object" ? h.id : h); };
  return {
    advance(ms) {
      const target = state.now + Math.max(0, Number(ms) || 0);
      while (true) {
        let next = null;
        for (const t of state.timers.values()) {
          if (t.at <= target && (!next || t.at < next.at)) next = t;
        }
        if (!next) break;
        state.now = next.at;
        if (next.interval) next.at = state.now + next.interval;
        else state.timers.delete(next.id);
        next.fn(...(next.args || []));
      }
      state.now = target;
    },
    pendingCount() { return state.timers.size; },
    restore() {
      globalThis.setTimeout = saved.setTimeout;
      globalThis.clearTimeout = saved.clearTimeout;
      globalThis.setInterval = saved.setInterval;
      globalThis.clearInterval = saved.clearInterval;
    },
  };
}

function fixture() {
  const root = tempRoot();
  const appRoot = path.join(root, "app");
  const dataDir = path.join(root, "data");
  const updatesDir = path.join(dataDir, "updates");
  const factoryDir = path.join(updatesDir, "factory");
  const appFile = path.join(appRoot, "web", "app.js");
  writeFileEnsured(appFile, "// old version\n");
  writeFileEnsured(path.join(factoryDir, "web", "index.html"), "<!doctype html>\n");
  const stateFile = path.join(updatesDir, "state.json");
  const pendingFile = path.join(updatesDir, "pending.json");
  const markerFile = path.join(updatesDir, "boot-ready.json");
  const baseEnv = {
    UPDATE_MANIFEST_URL: "https://updates.test/update-manifest.json",
    UPDATE_ALLOW_UNSIGNED: "1",
    UPDATE_RESTART: "1",
    UPDATE_AUTO: "1",
    UPDATE_HEALTHY_DELAY_SECONDS: "3",
    UPDATE_FACTORY_DIR: factoryDir,
    UPDATE_CHECK_INTERVAL_MINUTES: "15",
  };
  function makeUpdater(extra = {}) {
    return updaterModule.createUpdater({
      appRoot,
      dataDir,
      baseVersion: "0.18.0",
      logger: extra.logger || (() => {}),
      ...extra,
      env: { ...baseEnv, ...(extra.env || {}) },
    });
  }
  return { root, appRoot, dataDir, updatesDir, factoryDir, appFile, stateFile, pendingFile, markerFile, makeUpdater };
}

function makeRelease(version = "0.19.0", code = "// new version\n") {
  const data = Buffer.from(code);
  const tar = updaterModule.buildTarGz([{ path: "web/app.js", data }]);
  const archiveUrl = `https://updates.test/patch-${version}.tar.gz`;
  const manifest = {
    schema: 1,
    app: "hongguo-web",
    version,
    releasedAt: "2026-12-18T00:00:00.000Z",
    notes: "P2 policy regression",
    htmlUrl: "https://updates.test/releases/" + version,
    archive: { name: `patch-${version}.tar.gz`, sha256: sha256(tar), size: tar.length, url: archiveUrl },
    files: [{ path: "web/app.js", sha256: sha256(data), size: data.length }],
  };
  return { version, code, data, tar, manifest, archiveUrl };
}

function releaseFetch(release, overrides = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const target = String(url);
    calls.push(target);
    if (overrides.custom) {
      const custom = await overrides.custom(target);
      if (custom) return custom;
    }
    if (target === release.archiveUrl) {
      return new Response(release.tar, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    if (target === "https://updates.test/update-manifest.json") {
      return new Response(JSON.stringify(release.manifest), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("unexpected fetch: " + target);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

// 兼容流式 reader 与旧实现 arrayBuffer 的响应桩；故意不提供 asyncIterator，
// 以便修复前基线走 arrayBuffer 整读路径，同时精确统计取消/销毁。
function mockStreamResponse(chunks, headersInit = {}) {
  const stats = { reads: 0, cancelled: false, destroyed: false, bodyDestroyed: false, arrayBufferCalls: 0 };
  const headers = new Headers(headersInit);
  const body = {
    getReader() {
      return {
        async read() {
          // 真实网络流的每个分块是异步到达的；同步 resolve 会让 Node 22 在一次微任务链里
          // 提前把输入全部读完，掩盖解压超限后取消底层 reader 的路径。
          await new Promise((resolve) => setImmediate(resolve));
          if (stats.reads >= chunks.length) return { done: true, value: undefined };
          const value = chunks[stats.reads];
          stats.reads += 1;
          return { done: false, value };
        },
        async cancel() { stats.cancelled = true; },
      };
    },
    destroy() { stats.bodyDestroyed = true; },
  };
  const res = {
    ok: true,
    status: 200,
    type: "default",
    headers,
    body,
    destroy() { stats.destroyed = true; },
    async arrayBuffer() {
      stats.arrayBufferCalls += 1;
      return Buffer.concat(chunks.map((c) => Buffer.from(c))).buffer;
    },
  };
  return { res, stats };
}

async function waitMicro(predicate, tries = 50) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test("P2-01 tick mode=off 不联网，手动 check 不受限", async () => {
  const fx = fixture();
  const release = makeRelease("0.18.0");
  const fetchImpl = releaseFetch(release);
  const up = fx.makeUpdater({ fetchImpl });
  up.updateSettings({ mode: "off" });
  await up.tick();
  assert.equal(fetchImpl.calls.length, 0, "mode=off 的自动 tick 不应发起任何请求");
  await up.check({ force: true });
  assert.equal(fetchImpl.calls.length, 1, "手动 check 在 mode=off 下仍应可检查");
});

test("P2-01 tick idle 离窗不联网，窗口内才检查", async () => {
  const fx = fixture();
  const release = makeRelease("0.18.0");
  const fetchImpl = releaseFetch(release);
  const up = fx.makeUpdater({ fetchImpl });
  const hour = new Date().getHours();
  const outside = hour >= 22 ? { start: 0, end: 1 } : { start: hour + 1, end: hour + 2 };
  const inside = hour === 23 ? { start: 23, end: 0 } : { start: hour, end: hour + 1 };
  up.updateSettings({ mode: "idle", windowStart: outside.start, windowEnd: outside.end });
  await up.tick();
  assert.equal(fetchImpl.calls.length, 0, "idle 时间窗外不得拉取更新清单");
  up.updateSettings({ mode: "idle", windowStart: inside.start, windowEnd: inside.end });
  await up.tick();
  assert.equal(fetchImpl.calls.length, 1, "idle 时间窗内应发起一次检查");
});

test("P2-01 tick notify 只检查不应用", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0");
  const fetchImpl = releaseFetch(release);
  const up = fx.makeUpdater({ fetchImpl });
  up.updateSettings({ mode: "notify" });
  await up.tick();
  assert.equal(fetchImpl.calls.length, 1, "notify 只应请求清单");
  assert.equal(fetchImpl.calls[0], "https://updates.test/update-manifest.json");
  const status = up.status();
  assert.equal(status.pending, null);
  assert.equal(status.applied.length, 0);
  assert.equal(up.effectiveVersion(), "0.18.0");
});

test("P2-01/P2-02 tick 在下载活跃时跳过自动应用", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0");
  const fetchImpl = releaseFetch(release);
  const events = [];
  const up = fx.makeUpdater({
    fetchImpl,
    logger: (line) => events.push(String(line)),
    isSafe: () => ({ streams: 0, transcodes: 0, hls: 0, downloads: 1, downloadsActive: 0 }),
  });
  up.updateSettings({ mode: "realtime" });
  await up.tick();
  assert.equal(fetchImpl.calls.length, 1, "下载活跃时不应继续拉取补丁包或启动应用");
  assert.equal(fetchImpl.calls.some((u) => u.endsWith(".tar.gz")), false);
  assert.equal(up.status().applied.length, 0);
  assert.equal(up.status().pending, null);
  assert.equal(events.some((line) => line.includes("ota_auto_skip_busy")), true);
});

test("P2-02 safe 透传 downloads/downloadsActive 并正确拒绝忙碌", async () => {
  const fx = fixture();
  const up = fx.makeUpdater({ isSafe: () => ({ streams: 0, transcodes: 0, hls: 0, downloads: 2 }) });
  const first = up.status().safe;
  assert.equal(first.ok, false);
  assert.equal(first.downloads, 2);
  assert.equal(first.downloadsActive, 2);
  up.setSafeHandler(() => ({ streams: 0, transcodes: 0, hls: 0, downloadsActive: 1 }));
  const second = up.status().safe;
  assert.equal(second.ok, false);
  assert.equal(second.downloads, 1);
  assert.equal(second.downloadsActive, 1);
  up.setSafeHandler(() => ({ streams: 0, transcodes: 0, hls: 0, downloads: 0, downloadsActive: 0 }));
  const idle = up.status().safe;
  assert.equal(idle.ok, true);
  assert.equal(idle.downloads, 0);
  assert.equal(idle.downloadsActive, 0);
  up.setSafeHandler(() => { throw new Error("probe failed"); });
  const failed = up.status().safe;
  assert.equal(failed.ok, false);
  assert.equal(failed.downloads, 0);
  assert.equal(failed.downloadsActive, 0);
  assert.equal(failed.reason.startsWith("无法确认播放/转码状态："), true);
});

test("P2-02 scheduleRestart 真正重启前复核 safe，忙时等待并于空闲重试", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0");
  const fetchImpl = releaseFetch(release);
  let safeState = { streams: 0, transcodes: 0, hls: 0, downloads: 0, downloadsActive: 2 };
  let restarts = 0;
  const events = [];
  const up = fx.makeUpdater({
    fetchImpl,
    logger: (line) => events.push(String(line)),
    isSafe: () => ({ ...safeState }),
    restart: () => { restarts += 1; },
  });
  const timers = createFakeTimers();
  try {
    const result = await up.applyNow();
    assert.equal(result.restartRequired, true);
    assert.equal(restarts, 0, "apply 完成后忙态不得立即重启");
    assert.equal(up.job.phase, "restart_required");
    assert.equal(up.status().restartRequired, true);
    assert.equal(fs.readFileSync(fx.appFile, "utf8"), release.code);
    assert.equal(events.some((line) => line.includes("ota_restart_waiting")), true);
    timers.advance(600);
    assert.equal(restarts, 0, "下载/播放仍忙时定时复核不得调用 restart");
    assert.equal(up.job.phase, "restart_required");
    assert.equal(up.status().restartRequired, true);
    safeState = { streams: 0, transcodes: 0, hls: 0, downloads: 0, downloadsActive: 0 };
    timers.advance(600);
    assert.equal(restarts, 1, "空闲后的下一次自动复核应调用 restart");
    assert.equal(events.some((line) => line.includes("ota_restarting")), true);
    assert.equal(up.status().restartRequired, false);
    assert.equal(up.job.phase, "restarting");
    assert.equal(timers.pendingCount(), 0, "重启触发后不应残留重试定时器");
  } finally { timers.restore(); }
});

test("P2-03 ready 确认落盘失败抛错且不启动健康计时，观察窗口未完成前重启回滚旧版本", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0", "// v019\n");
  const fetchImpl = releaseFetch(release);
  const up1 = fx.makeUpdater({ fetchImpl, restart: () => {} });
  const applyTimers = createFakeTimers();
  try { await up1.applyNow(); } finally { applyTimers.restore(); }
  assert.equal(fs.readFileSync(fx.appFile, "utf8"), release.code);
  const logs = [];
  const up2 = fx.makeUpdater({ logger: (line) => logs.push(String(line)) });
  const timers = createFakeTimers();
  try {
    const pre = await up2.preflight();
    assert.equal(pre.pending, true);
    assert.equal(pre.version, "0.19.0");
    const originalRename = fs.renameSync;
    let failed = 0;
    fs.renameSync = function patchedRename(src, dest) {
      if (failed === 0 && /[\\/]pending\.json$/.test(String(dest))) {
        failed += 1;
        throw new Error("INJECT pending write failure");
      }
      return originalRename.apply(this, arguments);
    };
    let thrown = null;
    try { up2.ready(); } catch (error) { thrown = error; } finally { fs.renameSync = originalRename; }
    assert.ok(thrown, "ready 确认持久化失败必须抛出错误");
    assert.equal(thrown.code, "UPDATE_READY");
    assert.equal(thrown.message.includes("监听成功确认落盘失败"), true);
    assert.equal(timers.pendingCount(), 0, "持久化失败不得进入健康观察计时");
    assert.equal(up2.status().applied.length, 0);
    assert.equal(up2.status().pending && up2.status().pending.version, "0.19.0");
    assert.equal(logs.some((line) => line.includes("ota_healthy")), false);
    timers.advance(5000);
    assert.equal(up2.status().applied.length, 0, "失败后计时前进也不得被记为生效");
    assert.equal(fs.readFileSync(fx.appFile, "utf8"), release.code);
  } finally { timers.restore(); }
  const up3 = fx.makeUpdater();
  const pre3 = await up3.preflight();
  assert.equal(pre3.pending, false);
  assert.equal(pre3.rolledBack, true, "观察窗口未完整通过前重启必须回滚");
  assert.equal(pre3.version, "0.19.0");
  assert.equal(up3.status().applied.length, 0, "未完成观察窗口的补丁不得记为生效");
  assert.equal(up3.status().pending, null);
  assert.equal(fs.existsSync(fx.pendingFile), false);
  assert.equal(fs.existsSync(fx.markerFile), false);
  assert.equal(fs.readFileSync(fx.appFile, "utf8"), "// old version\n", "重启后必须回滚到旧版本");
  const info3 = up3.updateInfo();
  assert.equal(info3.available, true, "回滚后同一版本应重新可更新");
  assert.equal(info3.version, "0.19.0");
  const again = fx.makeUpdater({ fetchImpl, restart: () => {} });
  const preAgain = await again.preflight();
  assert.equal(preAgain.pending, false);
  const retryTimers = createFakeTimers();
  try { await again.applyNow(); } finally { retryTimers.restore(); }
  assert.equal(fs.readFileSync(fx.appFile, "utf8"), release.code, "回滚后应能重新应用同一补丁");
});

test("P2-03 ready 观察窗口内健康探测失败立即回滚旧版本并请求重启", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0", "// v019\n");
  const fetchImpl = releaseFetch(release);
  const up1 = fx.makeUpdater({ fetchImpl, restart: () => {} });
  const applyTimers = createFakeTimers();
  try { await up1.applyNow(); } finally { applyTimers.restore(); }
  assert.equal(fs.readFileSync(fx.appFile, "utf8"), release.code);
  const restarts = [];
  const logs = [];
  const up2 = fx.makeUpdater({
    logger: (line) => logs.push(String(line)),
    restart: (reason) => { restarts.push(reason); },
  });
  const timers = createFakeTimers();
  try {
    const pre = await up2.preflight();
    assert.equal(pre.pending, true);
    assert.equal(pre.version, "0.19.0");
    let probes = 0;
    up2.ready({ healthCheck: async () => { probes += 1; return { ok: false, reason: "storage unavailable" }; } });
    assert.equal(probes, 0, "健康探测应由观察计时器驱动，不应在 ready 内同步阻塞");
    assert.equal(timers.pendingCount(), 1, "确认成功后应进入健康观察计时");
    timers.advance(750);
    assert.equal(await waitMicro(() => probes === 1 && up2.status().pending === null), true, "首次观察探测应在计时器到点后执行并立即回滚");
    assert.equal(up2.status().applied.length, 0, "健康检查失败的补丁不得记为生效");
    assert.equal(fs.readFileSync(fx.appFile, "utf8"), "// old version\n", "健康检查失败必须还原旧版本文件");
    timers.advance(600);
    assert.equal(restarts.length, 1, "回滚后应在重启闸门延迟后请求重启");
    assert.equal(restarts[0], "health_check_failed");
    assert.equal(up2.status().pending, null);
    assert.equal(fs.existsSync(fx.pendingFile), false);
    assert.equal(fs.existsSync(fx.markerFile), false);
    const boot = up2.status().lastBoot;
    assert.equal(boot && boot.rolledBack, true);
    assert.equal(boot && boot.reason, "health_check_failed");
    assert.equal(logs.some((line) => line.includes("health_check_failed")), true);
    assert.equal(logs.some((line) => line.includes("rollback_ok")), true);
    assert.equal(logs.some((line) => line.includes("ota_healthy")), false);
    assert.equal(timers.pendingCount(), 0, "回滚后不应残留观察或重试定时器");
    const info = up2.updateInfo();
    assert.equal(info.available, true, "健康失败回滚后同一版本应重新可更新");
    assert.equal(info.version, "0.19.0");
  } finally { timers.restore(); }
});

test("P2-03 markHealthy 保存失败不生效，成功幂等且崩溃恢复不重复 applied", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0");
  const fetchImpl = releaseFetch(release);
  const up = fx.makeUpdater({ fetchImpl, restart: () => {} });
  const applyTimers = createFakeTimers();
  try { await up.applyNow(); } finally { applyTimers.restore(); }
  const savedPendingRaw = fs.readFileSync(fx.pendingFile, "utf8");
  const originalRename = fs.renameSync;
  let failed = 0;
  fs.renameSync = function patchedRename(src, dest) {
    if (failed === 0 && /[\\/]state\.json$/.test(String(dest))) {
      failed += 1;
      throw new Error("INJECT state write failure");
    }
    return originalRename.apply(this, arguments);
  };
  let thrown = null;
  try { up.markHealthy(); } catch (error) { thrown = error; } finally { fs.renameSync = originalRename; }
  assert.ok(thrown, "saveState 失败必须抛错");
  assert.equal(thrown.code, "UPDATE_STATE");
  assert.equal(thrown.message.includes("保存生效状态失败"), true);
  assert.equal(up.status().applied.length, 0, "保存失败不得在内存遗留 applied");
  assert.equal(up.status().pending && up.status().pending.version, "0.19.0");
  assert.equal(readJson(fx.stateFile).applied.length, 0);
  up.markHealthy();
  assert.equal(up.status().applied.length, 1);
  assert.equal(up.status().pending, null);
  assert.equal(up.job.phase, "idle");
  const diskState = readJson(fx.stateFile);
  assert.equal(diskState.applied.length, 1);
  assert.equal(Boolean(diskState.applied[0].patchId), true);
  // 模拟 state.json 已提交 applied、但 clearPending 之前进程崩溃：恢复时按 patchId/version 幂等。
  const stalePending = JSON.parse(savedPendingRaw);
  stalePending.boots = 1;
  stalePending.readyAt = Date.now();
  stalePending.state = "restart_pending";
  writeJson(fx.pendingFile, stalePending);
  const up2 = fx.makeUpdater();
  const pre = await up2.preflight();
  assert.equal(pre.pending, false);
  assert.equal(up2.status().applied.length, 1, "pending+applied 崩溃恢复不得重复记 applied");
  assert.equal(up2.status().pending, null);
  assert.equal(fs.existsSync(fx.pendingFile), false);
  assert.equal(readJson(fx.stateFile).applied.length, 1);
});

test("P2-03 applying 状态崩溃由 preflight 恢复旧文件并清理 pending", async () => {
  const fx = fixture();
  const goodCode = "// known good\n";
  const backupDir = path.join(fx.updatesDir, "backup", "incomplete");
  writeFileEnsured(path.join(backupDir, "web", "app.js"), goodCode);
  writeFileEnsured(fx.appFile, "// half applied new\n");
  writeJson(fx.pendingFile, {
    version: "0.19.0",
    patchId: "patch-incomplete",
    files: [{ path: "web/app.js", hadOriginal: true }],
    backupDir,
    boots: 0,
    startedAt: Date.now() - 1000,
    tag: "v0.19.0",
    sha256: "b".repeat(64),
    state: "applying",
  });
  const up = fx.makeUpdater();
  const pre = await up.preflight();
  assert.equal(pre.pending, false);
  assert.equal(pre.rolledBack, true);
  assert.equal(pre.version, "0.19.0");
  assert.equal(fs.readFileSync(fx.appFile, "utf8"), goodCode);
  assert.equal(up.status().pending, null);
  assert.equal(up.status().applied.length, 0);
  assert.equal(up.status().lastBoot && up.status().lastBoot.reason, "apply_incomplete");
  assert.equal(fs.existsSync(fx.pendingFile), false);
  const again = await up.preflight();
  assert.deepEqual(again, { pending: false });
});

test("P2-03 写入补丁失败自动回滚旧版本并清理 pending", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0");
  const fetchImpl = releaseFetch(release);
  const up = fx.makeUpdater({ fetchImpl, restart: () => {} });
  const originalRename = fs.renameSync;
  let failed = 0;
  fs.renameSync = function patchedRename(src, dest) {
    if (failed === 0 && path.resolve(String(dest)) === path.resolve(fx.appFile)) {
      failed += 1;
      throw new Error("INJECT apply write failure");
    }
    return originalRename.apply(this, arguments);
  };
  let thrown = null;
  try { await up.applyNow(); } catch (error) { thrown = error; } finally { fs.renameSync = originalRename; }
  assert.ok(thrown, "写入失败必须抛错");
  assert.equal(thrown.code, "UPDATE_APPLY");
  assert.equal(thrown.message.includes("写入补丁失败"), true);
  assert.equal(thrown.message.includes("已回滚"), true);
  assert.equal(fs.readFileSync(fx.appFile, "utf8"), "// old version\n");
  assert.equal(up.status().pending, null);
  assert.equal(up.status().applied.length, 0);
  assert.equal(fs.existsSync(fx.pendingFile), false);
  assert.equal(up.job.phase, "error");
});

test("P2-03 兼容旧版 state.json 与无 patchId/state 的旧 pending.json", async () => {
  const fx = fixture();
  const legacyNew = "// legacy new\n";
  const legacyOld = "// legacy old\n";
  const backupDir = path.join(fx.updatesDir, "backup", "legacy");
  writeFileEnsured(path.join(backupDir, "web", "app.js"), legacyOld);
  writeFileEnsured(fx.appFile, legacyNew);
  writeJson(fx.stateFile, {
    schema: 1,
    applied: [{ version: "0.18.5", appliedAt: 1700000000000, files: [], backupDir: "" }],
    lastCheck: null,
  });
  writeJson(fx.pendingFile, {
    version: "0.19.0",
    files: [{ path: "web/app.js", hadOriginal: true }],
    backupDir,
    boots: 0,
    startedAt: 1700000001000,
    tag: "v0.19.0",
    sha256: "c".repeat(64),
  });
  const up = fx.makeUpdater();
  const timers = createFakeTimers();
  try {
    const pre = await up.preflight();
    assert.equal(pre.pending, true);
    assert.equal(pre.version, "0.19.0");
    assert.equal(up.status().applied.length, 1);
    assert.equal(up.status().pending && up.status().pending.version, "0.19.0");
    up.ready();
    assert.equal(timers.pendingCount(), 1, "确认成功后应进入健康观察计时");
    timers.advance(3000);
    assert.equal(up.status().applied.length, 2);
    assert.equal(up.status().applied[1].version, "0.19.0");
    assert.equal(up.status().pending, null);
    assert.equal(fs.existsSync(fx.pendingFile), false);
    assert.equal(fs.readFileSync(fx.appFile, "utf8"), legacyNew);
  } finally { timers.restore(); }
});

test("P2-04 fetchBuffer 流式超限早停、取消并 destroy，不调用 arrayBuffer", async () => {
  const fx = fixture();
  const chunks = Array.from({ length: 48 }, () => Buffer.alloc(256 * 1024, 0x41));
  const { res, stats } = mockStreamResponse(chunks, { "content-type": "application/json" });
  const up = fx.makeUpdater({ fetchImpl: async () => res });
  let thrown = null;
  try { await up.check({ force: true }); } catch (error) { thrown = error; }
  assert.ok(thrown, "超大清单响应必须失败");
  assert.equal(thrown.code, "UPDATE_DOWNLOAD");
  assert.equal(thrown.message, "下载内容超过大小上限");
  assert.equal(stats.arrayBufferCalls, 0, "不得先整读响应再检查大小");
  assert.equal(stats.reads <= 12, true, `应在阈值附近早停，实际读取 ${stats.reads} 块`);
  assert.equal(await waitMicro(() => stats.cancelled && stats.destroyed), true, "早停必须取消 reader 并 destroy 响应");
  assert.equal(stats.bodyDestroyed, true);
});

test("P2-04 fetchBuffer 按解压后大小计限（gzip 流式早停）", async () => {
  const fx = fixture();
  // 每 3 字节保留 1 字节随机、其余清零：3MB 解压输出压缩后约 1.46MB（低于 2MB 声明上限），
  // 解压输出超过 2MB 时输入流尚未读完，可验证按解压后大小计限并真正早停取消。
  const payload = crypto.randomBytes(3 * 1024 * 1024);
  for (let i = 0; i < payload.length; i += 1) if (i % 3 !== 0) payload[i] = 0;
  const compressed = zlib.gzipSync(payload, { level: 1 });
  assert.ok(compressed.length < 2 * 1024 * 1024, "测试载荷压缩后应低于声明上限");
  const chunks = [];
  for (let offset = 0; offset < compressed.length; offset += 16 * 1024) chunks.push(compressed.subarray(offset, offset + 16 * 1024));
  const { res, stats } = mockStreamResponse(chunks, {
    "content-type": "application/json",
    "content-encoding": "gzip",
    "content-length": String(compressed.length),
  });
  const up = fx.makeUpdater({ fetchImpl: async () => res });
  let thrown = null;
  try { await up.check({ force: true }); } catch (error) { thrown = error; }
  assert.ok(thrown, "gzip 解压后超限必须失败");
  assert.equal(thrown.code, "UPDATE_DOWNLOAD");
  assert.equal(thrown.message, "下载内容超过大小上限");
  assert.equal(stats.arrayBufferCalls, 0);
  assert.equal(await waitMicro(() => stats.cancelled && stats.destroyed), true, "解压超限必须取消底层流并 destroy：" + JSON.stringify(stats));
  assert.equal(stats.reads < chunks.length, true, "不应读完整段压缩输入");
});

test("P2-04 fetchBuffer 对 1 字节 gzip 分块仍按解压后大小拒绝", async () => {
  const fx = fixture();
  const bomb = zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024, 0x61), { level: 9 });
  assert.ok(bomb.length < 2 * 1024 * 1024, "压缩载荷本身应低于声明上限");
  const chunks = [];
  for (let i = 0; i < bomb.length; i += 1) chunks.push(bomb.subarray(i, i + 1));
  const { res, stats } = mockStreamResponse(chunks, {
    "content-type": "application/json",
    "content-encoding": "gzip",
    "content-length": String(bomb.length),
  });
  const up = fx.makeUpdater({ fetchImpl: async () => res });
  let thrown = null;
  try { await up.check({ force: true }); } catch (error) { thrown = error; }
  assert.ok(thrown, "1 字节分块的 gzip 炸弹必须失败");
  assert.equal(thrown.code, "UPDATE_DOWNLOAD");
  assert.equal(thrown.message, "下载内容超过大小上限", `实际错误：${thrown.message}`);
  assert.equal(stats.arrayBufferCalls, 0);
  assert.equal(await waitMicro(() => stats.cancelled && stats.destroyed && stats.bodyDestroyed), true, "超限必须取消底层流并 destroy 响应：" + JSON.stringify(stats));
});

test("P2-04 fetchBuffer 声明 content-length 超限立即 destroy 且不读取 body", async () => {
  const fx = fixture();
  const { res, stats } = mockStreamResponse([Buffer.alloc(1024)], {
    "content-type": "application/json",
    "content-length": String(64 * 1024 * 1024),
  });
  const up = fx.makeUpdater({ fetchImpl: async () => res });
  let thrown = null;
  try { await up.check({ force: true }); } catch (error) { thrown = error; }
  assert.ok(thrown && thrown.code === "UPDATE_DOWNLOAD" && thrown.message === "下载内容超过大小上限");
  assert.equal(stats.reads, 0);
  assert.equal(stats.arrayBufferCalls, 0);
  assert.equal(stats.destroyed, true);
  assert.equal(stats.bodyDestroyed, true);
});

test("P2-04 downloadFile 解压炸弹超限早停、取消并报补丁包超限", async () => {
  const fx = fixture();
  const release = makeRelease("0.19.0");
  // 解压后 256MB，远超 64MB 补丁上限；压缩输入只占约 1/4 就会被触发上限，
  // 这样在任意 Node 版本的调度下都能验证提前停止读取并取消底层流。
  const bomb = zlib.gzipSync(Buffer.alloc(256 * 1024 * 1024, 0x30), { level: 1 });
  assert.equal(bomb.length < 2 * 1024 * 1024, true);
  const chunks = [];
  for (let offset = 0; offset < bomb.length; offset += 16 * 1024) chunks.push(bomb.subarray(offset, offset + 16 * 1024));
  const { res, stats } = mockStreamResponse(chunks, {
    "content-type": "application/octet-stream",
    "content-encoding": "gzip",
    "content-length": String(bomb.length),
  });
  const fetchImpl = releaseFetch(release, { custom: async (url) => url === release.archiveUrl ? res : null });
  const up = fx.makeUpdater({ fetchImpl, restart: () => {} });
  let thrown = null;
  try { await up.applyNow(); } catch (error) { thrown = error; }
  assert.ok(thrown, "解压炸弹补丁包必须失败");
  assert.equal(thrown.message.includes("补丁包超过大小上限"), true, `实际错误：${thrown.message}`);
  assert.equal(stats.arrayBufferCalls, 0);
  assert.equal(await waitMicro(() => stats.cancelled && stats.destroyed), true, "超限必须取消底层流并 destroy");
  assert.equal(fs.readFileSync(fx.appFile, "utf8"), "// old version\n");
  assert.equal(fs.existsSync(fx.pendingFile), false);
  assert.equal(up.status().pending, null);
  assert.equal(up.status().applied.length, 0);
});

let failed = 0;
for (const item of tests) {
  try {
    await item.fn();
    console.log("PASS " + item.name);
  } catch (error) {
    failed += 1;
    console.log("FAIL " + item.name + " :: " + String(error && error.message || error).split("\n")[0]);
  }
}
for (const root of roots) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } }
console.log(`SUMMARY tests=${tests.length} passed=${tests.length - failed} failed=${failed}`);
if (failed) process.exitCode = 1;
