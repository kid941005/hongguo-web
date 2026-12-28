// P2-06 / P2-07 / P2-08 专项回归（自包含、可重复运行）。
// 用法：node server/tests/p2-upstream.mjs
//   P2_APP_ROOT 可指向只读基线以做修复前后对照（模块路径与 node_modules 从该根解析）。
// 每个场景在独立子进程中执行：互不污染熔断器/缓存/模块级状态。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const FILE = fileURLToPath(import.meta.url);
const TEST_DIR = path.dirname(FILE);
const APP_ROOT = path.resolve(process.env.P2_APP_ROOT || path.resolve(TEST_DIR, "..", ".."));
const SERVER_DIR = path.join(APP_ROOT, "server");
const SCENARIO = process.env.P2_SCENARIO || "";
const SCENARIOS = ["secret-leak-api", "model-key-structure", "range-stream-limit"];

if (!SCENARIO) {
  let failed = 0;
  console.log(`[p2-upstream] app=${APP_ROOT}`);
  for (const name of SCENARIOS) {
    const child = spawnSync(process.execPath, [FILE], {
      env: { ...process.env, P2_SCENARIO: name, P2_APP_ROOT: APP_ROOT },
      encoding: "utf8",
      timeout: 90000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (child.status === 0) {
      console.log(`[PASS] ${name}`);
      const out = (child.stdout || "").trim();
      if (out) console.log(out.split("\n").map((line) => "  " + line).join("\n"));
    } else {
      failed += 1;
      console.log(`[FAIL] ${name} (exit=${child.status}, signal=${child.signal || ""})`);
      for (const chunk of [child.stdout, child.stderr]) {
        const text = (chunk || "").trim();
        if (text) console.log(text.split("\n").map((line) => "  " + line).join("\n"));
      }
      if (child.error) console.log("  spawn error: " + child.error.message);
    }
  }
  console.log(failed ? `[p2-upstream] FAILED (${failed}/${SCENARIOS.length})` : `[p2-upstream] ALL PASS (${SCENARIOS.length})`);
  process.exit(failed ? 1 : 0);
} else {
  await runChild(SCENARIO);
}

async function runChild(name) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p2-upstream-"));
  Object.assign(process.env, {
    DATA_DIR: tmp,
    HONGGUO_PRELOAD: "0",
    HONGGUO_SDK_PLAYBACK: "0",
    HONGGUO_CURRENT_APP: "0",
    HONGGUO_OFFICIAL_UNSIGNED: "1",
    HONGGUO_DEVICE_ID: "1234567890123",
    HONGGUO_INSTALL_ID: "1234567890124",
    HONGGUO_HEVC_TRANSCODE: "0",
    HONGGUO_VVC_TRANSCODE: "0",
  });
  const captured = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const key of Object.keys(original)) {
    console[key] = (...args) => captured.push(args.map((arg) => {
      if (typeof arg === "string") return arg;
      try { return JSON.stringify(arg); } catch { return String(arg); }
    }).join(" "));
  }
  const report = (line) => process.stdout.write(line + "\n");
  const failures = [];
  const check = (condition, label, actual = "") => {
    if (!condition) failures.push(label + (actual ? ` :: ${actual}` : ""));
  };
  try {
    // provider 通过 ESM import 加载 axios（index.js），必须覆盖同一个 ESM 实例的默认 adapter；
    // createRequire("axios") 得到的是 dist/node/axios.cjs，与 ESM 模块并非同一对象，直接改它不会拦截请求。
    const axiosEsmMod = await import(pathToFileURL(path.join(SERVER_DIR, "node_modules", "axios", "index.js")).href);
    const axios = axiosEsmMod.default || axiosEsmMod;
    let adapterRoute = async () => { throw new Error("mock adapter not configured"); };
    axios.defaults.adapter = (config) => adapterRoute(config);
    const providerMod = await import(pathToFileURL(path.join(SERVER_DIR, "provider.mjs")).href);
    const provider = providerMod.provider;
    const vendor = providerMod.vendor;
    if (name === "secret-leak-api") await scenarioSecret({ provider, check, captured, report, setRoute: (fn) => { adapterRoute = fn; } });
    else if (name === "model-key-structure") await scenarioModel({ provider, setRoute: (fn) => { adapterRoute = fn; }, check, report });
    else if (name === "range-stream-limit") await scenarioRange({ vendor, setRoute: (fn) => { adapterRoute = fn; }, check, report });
    else failures.push("unknown scenario: " + name);
  } catch (error) {
    failures.push("scenario threw: " + String((error && error.stack) || error));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }
  }
  if (failures.length) {
    report(`[FAIL] ${name} (${failures.length} assertion(s))`);
    for (const item of failures) report("  - " + item);
    process.exit(1);
  }
  report(`[PASS] ${name}`);
  process.exit(0);
}

function headerOf(config, wanted) {
  const headers = config && config.headers;
  if (!headers) return "";
  if (typeof headers.get === "function") {
    try { const value = headers.get(wanted); if (value != null) return String(value); } catch { /* fallback */ }
  }
  const lower = String(wanted).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key] == null ? "" : String(headers[key]);
  }
  return "";
}

function jsonResponse(config, payload, status = 200) {
  return {
    data: typeof payload === "string" ? payload : JSON.stringify(payload),
    status, statusText: status === 200 ? "OK" : "ERR",
    headers: { "content-type": "application/json" },
    config, request: {},
  };
}

function httpGet(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: requestPath, method: "GET", headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.setTimeout(30000, () => req.destroy(new Error("HTTP mock timeout: " + requestPath)));
    req.on("error", reject);
    req.end();
  });
}

async function scenarioSecret({ provider, check, captured, setRoute }) {
  const SENTINELS = ["RAW_LEAK_SENTINEL", "SECRET_TOKEN_MOCK_123", "SECRET_SIGN_MOCK_456", "internal.example"];
  const SECRET_ERROR = "RAW_LEAK_SENTINEL https://internal.example/private?token=SECRET_TOKEN_MOCK_123&sign=SECRET_SIGN_MOCK_456 video_model rejected";
  setRoute(async (config) => {
    const url = String(config.url || "");
    if (url.includes("/service/2/device_register")) {
      return jsonResponse(config, { device_id_str: "1234567890123", install_id_str: "1234567890124" });
    }
    throw new Error(SECRET_ERROR);
  });
  const { createServer } = await import(pathToFileURL(path.join(SERVER_DIR, "http.mjs")).href);
  const { createCatalog } = await import(pathToFileURL(path.join(SERVER_DIR, "catalog.mjs")).href);
  const sources = {
    activeId: "hongguo",
    get(id) { return String(id) === "hongguo" ? { id: "hongguo", type: "builtin", name: "红果" } : null; },
    list() { return { sources: [{ id: "hongguo", type: "builtin", name: "红果" }], activeId: "hongguo" }; },
    runtime() { return { call: async () => ({ error: "unused in p2-upstream mock" }) }; },
  };
  const catalog = createCatalog({ provider, sources });
  const server = createServer({ provider, sources, catalog, webDir: path.join(APP_ROOT, "web"), token: "test-token", version: "0.0.0" });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  const auth = { authorization: "Bearer test-token" };
  const leaks = (text) => SENTINELS.some((token) => String(text).includes(token));
  try {
    const play = await httpGet(port, "/api/play?source=hongguo&id=920001", auth);
    check(play.status === 200, "GET /api/play 应正常返回 200 兼容档", `status=${play.status} body=${play.text.slice(0, 200)}`);
    check(!leaks(play.text), "GET /api/play 响应不得泄漏原始上游错误/URL/token", play.text.slice(0, 300));
    const playJson = JSON.parse(play.text);
    check(playJson && playJson.type === "native" && playJson.quality && Array.isArray(playJson.quality.options), "GET /api/play 应保留合法业务结构与兼容档", play.text.slice(0, 300));

    const stream = await httpGet(port, "/api/stream/920001?q=compat", auth);
    check(stream.status === 503, "上游拒绝时 /api/stream 应返回 503", `status=${stream.status} body=${stream.text.slice(0, 300)}`);
    check(!leaks(stream.text), "/api/stream 响应不得泄漏原始上游错误/URL/token", stream.text.slice(0, 300));
    check(!leaks(JSON.stringify(stream.headers)), "/api/stream 响应头不得泄漏原始上游错误/URL/token", JSON.stringify(stream.headers));
    let streamJson = {};
    try { streamJson = JSON.parse(stream.text); } catch { /* assertion below reports */ }
    check(streamJson.code === "UPSTREAM_EMPTY", "/api/stream 失败应保持稳定业务码 UPSTREAM_EMPTY", `code=${streamJson.code}`);
    check(typeof streamJson.error === "string" && streamJson.error.includes("内容源暂不可用"), "/api/stream 应返回固定通用文案", String(streamJson.error));
    const idMatch = /（错误 ID：([A-Za-z0-9_.:-]{1,64})）$/.exec(String(streamJson.error || ""));
    check(Boolean(idMatch), "/api/stream 固定文案应携带可关联的错误 ID", String(streamJson.error));
    const headerId = stream.headers["x-error-id"];
    check(Boolean(idMatch) && typeof headerId === "string" && headerId === idMatch[1], "/api/stream 响应头 x-error-id 应与响应体错误 ID 一致", `header=${headerId} bodyId=${idMatch && idMatch[1]}`);

    const metrics = await httpGet(port, "/api/metrics", auth);
    check(metrics.status === 200, "/api/metrics 应返回 200", `status=${metrics.status}`);
    check(!leaks(metrics.text), "/api/metrics 不得透传任何原始上游错误/URL/token", metrics.text.slice(0, 400));
    let metricsJson = null;
    try { metricsJson = JSON.parse(metrics.text); } catch { /* assertion below reports */ }
    check(Boolean(metricsJson), "/api/metrics 应为合法 JSON");
    if (metricsJson) {
      // provider 负责的区块（stream/official/breaker*/channels）绝不允许任何 last*Error 原始键；
      // hlsTranscode/upstream/episodeCache 等其它模块的指标不在本次可写范围，只要求其不得透出非空原文。
      const badKeys = [];
      const isProviderPath = (where) => /^metrics\.(stream|official|breaker|breakers|channels)($|\.)/.test(where);
      const walk = (value, where) => {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) { value.forEach((item, index) => walk(item, `${where}[${index}]`)); return; }
        for (const key of Object.keys(value)) {
          const child = value[key];
          if (/Error$/.test(key)) {
            const nonEmpty = typeof child === "string" ? child.length > 0 : child != null;
            if (isProviderPath(where) || nonEmpty) badKeys.push(`${where}.${key}`);
          }
          walk(child, `${where}.${key}`);
        }
      };
      walk(metricsJson, "metrics");
      check(badKeys.length === 0, "provider 指标不得含任何 last*Error 原始键，其它指标不得透出非空原文", badKeys.join(", "));
      check(Boolean(metricsJson.stream) && typeof metricsJson.stream.failures === "number" && metricsJson.stream.failures >= 1, "/api/metrics 应保留分类计数（stream.failures）");
      check(metricsJson.stream && /^[a-z0-9_]+$/.test(String(metricsJson.stream.lastErrorCategory || "")), "/api/metrics 应提供错误分类 lastErrorCategory", JSON.stringify(metricsJson.stream));
      check(metricsJson.stream && /^[A-Za-z0-9_.:-]{1,64}$/.test(String(metricsJson.stream.lastErrorId || "")), "/api/metrics 应提供安全错误 ID", JSON.stringify(metricsJson.stream));
      check(metricsJson.breakers && (!metricsJson.breaker || !("lastError" in metricsJson.breaker)), "/api/metrics breaker 兼容字段不得含 lastError 原文");
    }
    // 自动档没有官网 token 时仍应走「快速失败」闸门：错误脱敏且带安全 errorId；
    // 显式 compat 已在上面验证仍按旧兼容链解析，不被闸门误拦。
    let autoError = null;
    try { await provider.stream("920001", { quality: "auto", track: false }); } catch (error) { autoError = error; }
    check(Boolean(autoError && autoError.code === "UPSTREAM_ERROR"), "自动档无官网 token 时应快速失败并返回 UPSTREAM_ERROR", String(autoError && autoError.message));
    check(Boolean(autoError && typeof autoError.errorId === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(autoError.errorId)), "自动档快速失败应带安全错误 ID", String(autoError && autoError.errorId));
    check(!leaks(String(autoError && autoError.message)), "自动档快速失败文案不得泄漏原始上游错误/URL/token", String(autoError && autoError.message));
    const logLeaks = captured.filter(leaks);
    check(logLeaks.length === 0, "服务端日志不得包含原始上游错误/URL/token", logLeaks.slice(0, 2).join(" | ").slice(0, 400));
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

function patternBuffer(size, offset = 0) {
  const buffer = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 1) buffer[i] = (offset + i) % 251;
  return buffer;
}

async function scenarioModel({ provider, setRoute, check, report }) {
  const GOOD_URL = "https://cdn.mock/VALID_MODEL.mp4";
  const WRONG_URL = "https://cdn.mock/WRONG_FIRST_ENTRY.mp4";
  const MISMATCH_URL = "https://cdn.mock/WRONG_VIDEO_ID.mp4";
  const requestedUrls = [];
  let currentVid = "";
  const entryFor = (url) => ({
    video_model: {
      video_list: [{ main_url: url, codec_type: "h264", quality_desc: "360P", width: 640, height: 360 }],
    },
  });
  setRoute(async (config) => {
    const url = String(config.url || "");
    requestedUrls.push(url);
    if (url.includes("/api/video/protected/fallback-play-info")) {
      return jsonResponse(config, { base_resp: { StatusMessage: "mock web unavailable" } });
    }
    if (url.includes("/service/2/device_register")) {
      return jsonResponse(config, { device_id_str: "1234567890123", install_id_str: "1234567890124" });
    }
    if (url.includes("/reading/bookapi/video_tab/multi_video_model/v1/")) {
      let vid = currentVid;
      try { vid = new URL(url).searchParams.get("video_id") || vid; } catch { /* use currentVid */ }
      if (vid === "920001") return jsonResponse(config, { code: 0, data: { video_model_data: { "929999": entryFor(WRONG_URL) } } });
      if (vid === "920011") return jsonResponse(config, { code: 0, data: { video_model_data: { [vid]: { video_id: "929999", ...entryFor(MISMATCH_URL) } } } });
      if (vid === "920021") return jsonResponse(config, { code: 0, data: { video_model_data: { [vid]: { video_model: { video_list: [{ quality_desc: "360P" }] } } } } });
      if (vid === "920041") return jsonResponse(config, { code: 0, data: { video_model_data: { [vid]: entryFor(GOOD_URL) } } });
      return jsonResponse(config, { code: 0, data: { video_model_data: {} } });
    }
    if (url.includes("/novel/player/multi_video_model/v1/")) {
      let vid = currentVid;
      try {
        const raw = Buffer.isBuffer(config.data) ? config.data.toString("utf8") : (typeof config.data === "string" ? config.data : JSON.stringify(config.data));
        const parsed = JSON.parse(raw);
        vid = parsed.mixed_video_id_map["1004"][0] || vid;
      } catch { /* use currentVid */ }
      if (vid === "920001") return jsonResponse(config, { code: 0, data: { "929999": entryFor(WRONG_URL) } });
      if (vid === "920011") return jsonResponse(config, { code: 0, data: { [vid]: { video_id: "929999", ...entryFor(MISMATCH_URL) } } });
      if (vid === "920021") return jsonResponse(config, { code: 0, data: { [vid]: { video_model: { video_list: [{ quality_desc: "360P" }] } } } });
      if (vid === "920041") return jsonResponse(config, { code: 0, data: { [vid]: entryFor(GOOD_URL) } });
      return jsonResponse(config, { code: 0, data: {} });
    }
    if (url === GOOD_URL) {
      const range = headerOf(config, "Range");
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!match || match[1] !== "0" || match[2] !== "262143") throw new Error("valid model probe requested unexpected Range: " + range);
      const head = Buffer.alloc(262144);
      head.writeUInt32BE(16, 0); head.write("ftyp", 4, "ascii"); head.write("isom", 8, "ascii");
      head.writeUInt32BE(16, 16); head.write("moov", 20, "ascii");
      const data = config.responseType === "stream" ? Readable.from([head]) : head;
      return { data, status: 206, statusText: "Partial Content", headers: { "content-range": "bytes 0-262143/400000", "content-length": "262144" }, config, request: {} };
    }
    throw new Error("unexpected upstream request: " + url);
  });
  // 先验证合法 model（熔断器闭合状态下必须可用），再做 3 次非法回退；
  // 后三次会按设计累计 compat 熔断失败，不能放在合法请求之前。
  currentVid = "920041";
  const beforeGood = requestedUrls.length;
  try {
    const good = await provider.stream("920041", { quality: "compat", track: false });
    check(good && good.total === 400000 && good.channel === "app", "key 与请求 vid 一致且结构合法的 model 应正常可用", JSON.stringify({ total: good && good.total, channel: good && good.channel }));
    check(requestedUrls.slice(beforeGood).some((url) => url === GOOD_URL), "合法 model 应走到对应媒体地址");
  } catch (error) {
    check(false, "key 与请求 vid 一致且结构合法的 model 应正常可用", String((error && error.stack) || error));
  }
  for (const [label, vid] of [["map 缺少请求 vid", "920001"], ["entry.video_id 与请求 vid 不一致", "920011"], ["video_model 结构无可用地址", "920021"]]) {
    currentVid = vid;
    const before = requestedUrls.length;
    let rejected = false;
    let info = "";
    try {
      await provider.stream(vid, { quality: "compat", track: false });
    } catch (error) {
      rejected = true;
      info = `code=${error && error.code} errorId=${error && error.errorId}`;
      check(Boolean(error && error.code === "UPSTREAM_EMPTY" || error && error.code === "UPSTREAM_ERROR"), `${label}: 应明确失败并返回业务码`, String(error && error.message));
      check(Boolean(error && typeof error.errorId === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(error.errorId)), `${label}: 失败应带安全错误 ID`, String(error && error.errorId));
      check(!/WRONG_|unexpected upstream/.test(String(error && error.message)), `${label}: 不应把错误模型地址带进失败文案`, String(error && error.message));
    }
    check(rejected, `${label}: 不应接受不匹配/非法的 video_model`, info);
    const recent = requestedUrls.slice(before);
    const mediaAttempts = recent.filter((url) => url.includes("WRONG_") || url.includes("MISMATCH_URL"));
    check(mediaAttempts.length === 0, `${label}: 不得回退到 map 中其它视频的 model 并发起媒体请求`, mediaAttempts.join(", "));
  }
  void report;
}

async function scenarioRange({ vendor, setRoute, check, report }) {
  const MAX_BYTES = 16 * 1024 * 1024;
  const rangeHeader = (config) => headerOf(config, "Range");
  const parseRange = (value) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(value));
    if (!match) throw new Error("mock: bad Range request: " + value);
    return [Number(match[1]), Number(match[2])];
  };
  const resp206 = (config, start, end, total, buffer, headerOverride) => {
    const headers = {
      "content-range": `bytes ${start}-${end}/${total}`,
      "content-length": String(buffer.length),
      ...(headerOverride || {}),
    };
    const data = config.responseType === "stream" ? Readable.from([buffer]) : buffer;
    return { data, status: 206, statusText: "Partial Content", headers, config, request: {} };
  };
  let activeGiant = null;
  setRoute(async (config) => {
    const target = new URL(String(config.url));
    const pathname = target.pathname;
    if (pathname === "/valid206.mp4") {
      const [start, end] = parseRange(rangeHeader(config));
      const total = 1000;
      return resp206(config, start, end, total, patternBuffer(end - start + 1, start));
    }
    if (pathname === "/wrongrange206.mp4") {
      const [start, end] = parseRange(rangeHeader(config));
      return resp206(config, 0, end - start, 1000, patternBuffer(end - start + 1, start));
    }
    if (pathname === "/missingrange206.mp4") {
      const [start, end] = parseRange(rangeHeader(config));
      const buffer = patternBuffer(end - start + 1, start);
      const data = config.responseType === "stream" ? Readable.from([buffer]) : buffer;
      return { data, status: 206, statusText: "Partial Content", headers: { "content-length": String(buffer.length) }, config, request: {} };
    }
    if (pathname === "/badlength206.mp4") {
      const [start, end] = parseRange(rangeHeader(config));
      const length = end - start + 1;
      return resp206(config, start, end, 1000, patternBuffer(length, start), { "content-length": String(length - 1) });
    }
    if (pathname === "/status500.mp4") {
      const [start, end] = parseRange(rangeHeader(config));
      const buffer = patternBuffer(end - start + 1, start);
      const data = config.responseType === "stream" ? Readable.from([buffer]) : buffer;
      return { data, status: 500, statusText: "Error", headers: { "content-length": String(buffer.length) }, config, request: {} };
    }
    if (pathname === "/big200.mp4") {
      const total = 4 * 1024 * 1024;
      const headers = { "content-length": String(total) };
      if (config.responseType === "stream") {
        const chunkSize = 8192;
        const giant = { produced: 0, destroyed: false, chunkSize };
        giant.stream = new Readable({
          read() {
            if (this.destroyed) return;
            if (giant.produced >= total) { this.push(null); return; }
            const size = Math.min(chunkSize, total - giant.produced);
            const chunk = patternBuffer(size, giant.produced);
            giant.produced += size;
            this.push(chunk);
          },
          destroy(error, callback) { giant.destroyed = true; callback(error); },
        });
        activeGiant = giant;
        return { data: giant.stream, status: 200, statusText: "OK", headers, config, request: {} };
      }
      return { data: patternBuffer(total, 0), status: 200, statusText: "OK", headers, config, request: {} };
    }
    if (pathname === "/overlimit200.mp4") {
      const total = MAX_BYTES + 1024;
      const headers = { "content-length": String(total) };
      if (config.responseType === "stream") {
        const giant = { produced: 0, destroyed: false, chunkSize: 16384 };
        giant.stream = new Readable({
          read() {
            if (this.destroyed) return;
            const size = giant.chunkSize;
            giant.produced += size;
            this.push(Buffer.alloc(size, 7));
          },
          destroy(error, callback) { giant.destroyed = true; callback(error); },
        });
        activeGiant = giant;
        return { data: giant.stream, status: 200, statusText: "OK", headers, config, request: {} };
      }
      return { data: Buffer.alloc(total, 7), status: 200, statusText: "OK", headers, config, request: {} };
    }
    if (pathname === "/overlimit206.mp4") {
      const [start, end] = parseRange(rangeHeader(config));
      const total = end + 2;
      const buffer = patternBuffer(end - start + 1, start);
      return resp206(config, start, end, total, buffer);
    }
    throw new Error("mock: unexpected media URL " + pathname);
  });
  const streamUrl = (name) => ({ url: `https://mock.local/${name}.mp4`, ua: "mock-ua", referer: "https://mock.local/" });
  const expectReject = async (label, fn, pattern) => {
    try {
      await fn();
      check(false, label, "unexpectedly resolved");
    } catch (error) {
      const message = String((error && error.message) || error);
      check(pattern.test(message), `${label}: 错误文案应说明校验原因`, message);
    }
  };
  try {
    const good = await vendor.remoteRange(streamUrl("valid206"), 100, 199);
    check(good && good.total === 1000 && Buffer.compare(good.data, patternBuffer(100, 100)) === 0, "合法 206 + Content-Range 应正常返回精确字节", JSON.stringify({ total: good && good.total, length: good && good.data && good.data.length }));
    await expectReject("206 Content-Range 起始范围不一致应失败", () => vendor.remoteRange(streamUrl("wrongrange206"), 100, 199), /Content-Range|范围/);
    await expectReject("206 缺少 Content-Range 应失败", () => vendor.remoteRange(streamUrl("missingrange206"), 100, 199), /Content-Range/);
    await expectReject("206 Content-Length 与 Content-Range 不一致应失败", () => vendor.remoteRange(streamUrl("badlength206"), 100, 199), /Content-Length|长度/);
    await expectReject("非 200/206 状态应失败", () => vendor.remoteRange(streamUrl("status500"), 100, 199), /状态/);
    const big = await vendor.remoteRange(streamUrl("big200"), 1000, 1999);
    check(big && big.total === 4 * 1024 * 1024 && Buffer.compare(big.data, patternBuffer(1000, 1000)) === 0, "CDN 忽略 Range 返回 200 时应正确截取请求区间", JSON.stringify({ total: big && big.total, length: big && big.data && big.data.length }));
    check(activeGiant && activeGiant.destroyed === true, "200 回退读到 end+1 后应主动 destroy 流");
    check(activeGiant && activeGiant.produced >= 2000 && activeGiant.produced <= 2000 + activeGiant.chunkSize * 2, "200 回退只应读取约 end+1 字节，禁止读完整个巨响应", JSON.stringify(activeGiant && { produced: activeGiant.produced, chunkSize: activeGiant.chunkSize, destroyed: activeGiant.destroyed }));
    activeGiant = null;
    await expectReject("200 回退所需字节超过硬上限应失败", () => vendor.remoteRange(streamUrl("overlimit200"), 1024, MAX_BYTES), /超限|上限/);
    check(!activeGiant || activeGiant.destroyed === true, "200 回退超限时也应销毁响应流");
    await expectReject("单次 Range 长度超过硬上限应失败", () => vendor.remoteRange(streamUrl("overlimit206"), 0, MAX_BYTES), /超限|上限/);
    await expectReject("非法 Range 参数（start > end）应失败", () => vendor.remoteRange(streamUrl("valid206"), 200, 100), /参数非法|范围|长度/);
  } finally {
    if (activeGiant && activeGiant.stream && !activeGiant.stream.destroyed) activeGiant.stream.destroy();
  }
  void report;
}
