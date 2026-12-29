// 红果账号的匿名设备身份：注册与持久化。
// 设备注册报文格式（gzip JSON + AES-128-CBC 封装、固定设备参数与请求头）派生自本仓库
// server/vendor/hongguo.cjs 的 registerPayload/registerPlaybackDevice（GPL-3.0-only），
// 并额外持久化账号协议所需的 openudid；来源与许可见 NOTICE-ACCOUNT-DEVICE.md。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const ACCOUNT_DEVICE_FILE = "account-device.json";
export const REGISTER_API = "https://log5-applog-lf.fqnovel.com/service/2/device_register/?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1";
export const REGISTER_USER_AGENT = "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)";
export const REGISTER_SALT = Buffer.from("4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58", "hex");
export const MAX_REGISTER_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_REGISTER_TIMEOUT_MS = 15000;
const MAX_DEVICE_FILE_BYTES = 64 * 1024;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export class AccountDeviceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AccountDeviceError";
    this.code = code;
  }
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function cleanId(raw) {
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "bigint") return "";
  const s = String(raw).trim();
  return SAFE_ID.test(s) ? s : "";
}

function normalizeDevice(obj, code, message) {
  if (!isPlainObject(obj)) throw new AccountDeviceError(code, message);
  const deviceId = cleanId(obj.deviceId);
  const iid = cleanId(obj.iid);
  const cdid = cleanId(obj.cdid);
  const openudid = cleanId(obj.openudid);
  const createdAt = Number(obj.createdAt);
  if (!deviceId || !iid || !cdid || !openudid || !Number.isFinite(createdAt) || createdAt < 0) {
    throw new AccountDeviceError(code, message);
  }
  return { deviceId, iid, cdid, openudid, createdAt: Math.trunc(createdAt) };
}

// 生成一次设备注册请求（不发送网络请求）。body 与 vendor 的 registerPlaybackDevice 完全同构。
export function buildRegisterRequest({ now = Date.now() } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Math.max(0, Math.trunc(Number(now))) : Date.now();
  const cdid = crypto.randomUUID();
  const openudid = crypto.randomBytes(8).toString("hex");
  const header = {
    display_name: "红果免费短剧", update_version_code: 73932, manifest_version_code: 73932,
    app_version_minor: "7.3.9.32", aid: 8662, channel: "update_64", package: "com.phoenix.read",
    app_version: "7.3.9.32", version_code: 73932, sdk_version: "3.7.0-rc.34-fanqie-xiaoshuo",
    sdk_target_version: 29, git_hash: "3a88f4e", os: "Android", os_version: "16", os_api: 36,
    device_model: "25053RT47C", device_brand: "Redmi", device_manufacturer: "Redmi",
    cpu_abi: "arm64-v8a", release_build: "b5e187f", density_dpi: 520, display_density: "mdpi",
    resolution: "1280x2772", language: "zh", timezone: 8, access: "wifi", not_request_sender: 0,
    carrier: "CHINA MOBILE", mcc_mnc: "46000", rom: "eng.root.20231116.160340",
    rom_version: "W528JS release-keys", cdid, sig_hash: "56a962410c494bbaf0b58dba20cae56f", openudid,
    clientudid: crypto.randomUUID(), ipv6_list: [], region: "CN", tz_name: "Asia/Shanghai",
    tz_offset: 28800, sim_region: "cn", sim_serial_number: [], oaid_may_support: false,
    req_id: crypto.randomUUID(), device_platform: "android",
    custom: { account_region_src: "fallback", account_region: "cn", host_bit: 64, dragon_device_type: "phone" },
    pre_installed_channel: "", apk_first_install_time: nowMs, is_system_app: 0, sdk_flavor: "china", guest_mode: 0,
  };
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify({ magic_tag: "ss_app_log", header, _gen_time: nowMs }), "utf8"));
  const random = crypto.randomBytes(32);
  const derived = crypto.createHash("sha512")
    .update(Buffer.concat([crypto.createHash("sha512").update(random).digest(), REGISTER_SALT]))
    .digest();
  const cipher = crypto.createCipheriv("aes-128-cbc", derived.subarray(0, 16), derived.subarray(16, 32));
  const plain = Buffer.concat([crypto.createHash("sha512").update(compressed).digest(), compressed]);
  const body = Buffer.concat([Buffer.from("746305100000", "hex"), random, cipher.update(plain), cipher.final()]);
  const headers = {
    "User-Agent": REGISTER_USER_AGENT,
    Accept: "application/json",
    "Content-Type": "application/octet-stream;tt-data=a",
    "log-encode-type": "gzip",
    "x-ss-dp": "8662",
    "x-ss-req-ticket": String(nowMs),
    "x-vc-bdturing-sdk-version": "4.0.3.cn",
    lc: "101",
    "sdk-version": "2",
    "passport-sdk-version": "5051452",
    "x-neptune": "-8|50:51:59:30:40:47:49:39",
    "x-ss-stub": crypto.createHash("md5").update(body).digest("hex").toUpperCase(),
  };
  return { url: REGISTER_API, headers, body, ticket: nowMs, cdid, openudid };
}

function resolveDataDir(dataDir) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new AccountDeviceError("HG_DEVICE_DIR", "未配置红果设备身份目录");
  }
  return path.resolve(dataDir);
}

function readDeviceFile(dir) {
  const file = path.join(dir, ACCOUNT_DEVICE_FILE);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw new AccountDeviceError("HG_DEVICE_IO", "无法读取红果设备身份文件");
  }
  const corrupt = () => new AccountDeviceError("HG_DEVICE_CORRUPT", "红果设备身份文件损坏，请删除后重试");
  if (!stat.isFile() || stat.size > MAX_DEVICE_FILE_BYTES) throw corrupt();
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw new AccountDeviceError("HG_DEVICE_IO", "无法读取红果设备身份文件");
  }
  let obj;
  try {
    obj = JSON.parse(stripBom(raw));
  } catch {
    throw corrupt();
  }
  return normalizeDevice(obj, "HG_DEVICE_CORRUPT", "红果设备身份文件损坏，请删除后重试");
}

// 读取已持久化设备；文件不存在返回 null，损坏/非法抛 HG_DEVICE_CORRUPT（不触发重注册）。
export function readAccountDeviceFile(dataDir) {
  return readDeviceFile(resolveDataDir(dataDir));
}

// 原子写入并返回归一化后的设备对象。
export function saveAccountDevice(dataDir, device) {
  const dir = resolveDataDir(dataDir);
  const normalized = normalizeDevice(device, "HG_DEVICE_CORRUPT", "红果设备身份文件损坏，请删除后重试");
  const file = path.join(dir, ACCOUNT_DEVICE_FILE);
  const tmp = path.join(dir, ".account-device." + process.pid + "." + crypto.randomBytes(6).toString("hex") + ".tmp");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    throw new AccountDeviceError("HG_DEVICE_IO", "无法保存红果设备身份文件");
  }
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(normalized, null, 2) + "\n", "utf8");
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync，尽力而为 */ }
    fs.closeSync(fd);
    fd = undefined;
    try { fs.chmodSync(tmp, 0o600); } catch { /* Windows 上 chmod 语义有限，尽力而为 */ }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* 同上 */ }
  } catch {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new AccountDeviceError("HG_DEVICE_IO", "无法保存红果设备身份文件");
  }
  return normalized;
}

function extractId(text, obj, keys) {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  for (const key of keys) {
    if (typeof obj[key] === "number" && Number.isFinite(obj[key])) {
      // 设备/安装 id 可能超过 JS 安全整数，从原始 JSON 文本中取完整数字串。
      const m = new RegExp("\"" + key + "\"\\s*:\\s*\"?(\\d+)\"?").exec(text);
      if (m) return m[1];
      if (Number.isSafeInteger(obj[key])) return String(obj[key]);
    }
  }
  return "";
}

async function discardResponse(resp) {
  try {
    if (resp && resp.body && typeof resp.body.cancel === "function") await resp.body.cancel();
  } catch { /* ignore */ }
}

async function readLimitedResponse(resp, maxBytes, timed) {
  const headers = resp && resp.headers;
  let declared = null;
  if (headers && typeof headers.get === "function") {
    const v = headers.get("content-length");
    if (v !== null && v !== undefined) declared = Number(v);
  }
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardResponse(resp);
    throw new AccountDeviceError("HG_RESPONSE_TOO_LARGE", "红果设备注册响应过大");
  }
  const body = resp && resp.body;
  if (!body || typeof body.getReader !== "function") {
    // 非流式响应无法在读取前限制大小，拒绝回退到无界 arrayBuffer/text。
    await discardResponse(resp);
    throw new AccountDeviceError("HG_DEVICE_BAD_RESPONSE", "红果设备注册返回格式异常");
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let oversized = false;
  const timeoutPromise = timed ? timed.timeoutPromise : null;
  const race = (p) => (timeoutPromise ? Promise.race([p, timeoutPromise]) : p);
  try {
    for (;;) {
      const step = await race(reader.read());
      if (!step || step.done) break;
      const value = step.value;
      const chunk = Buffer.isBuffer(value)
        ? value
        : (value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(String(value), "utf8"));
      total += chunk.length;
      if (total > maxBytes) { oversized = true; try { await reader.cancel(); } catch { /* ignore */ } break; }
      chunks.push(chunk);
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* ignore */ }
    if (err instanceof AccountDeviceError) throw err;
    if (timed && timed.timedOut()) throw new AccountDeviceError("HG_TIMEOUT", "红果设备注册超时，请稍后重试");
    throw new AccountDeviceError("HG_NETWORK", "红果设备注册响应读取失败，请稍后重试");
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  if (oversized) throw new AccountDeviceError("HG_RESPONSE_TOO_LARGE", "红果设备注册响应过大");
  return Buffer.concat(chunks, total);
}

// 超时计时器覆盖响应体读取，调用方读取完响应体后必须 finish()。
function beginTimedRequest(fetchImpl, url, init, timeoutMs) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const finalInit = controller ? Object.assign({}, init, { signal: controller.signal }) : init;
  let timer = null;
  let timedOut = false;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { if (controller) controller.abort(); } catch { /* ignore */ }
      reject(new AccountDeviceError("HG_TIMEOUT", "红果设备注册超时，请稍后重试"));
    }, timeoutMs);
  });
  timeoutPromise.catch(() => {});
  const responsePromise = Promise.resolve().then(() => fetchImpl(url, finalInit)).then((resp) => {
    if (!resp || typeof resp !== "object") {
      throw new AccountDeviceError("HG_DEVICE_BAD_RESPONSE", "红果设备注册返回格式异常");
    }
    return resp;
  }).catch((err) => {
    if (err instanceof AccountDeviceError) throw err;
    if (timedOut) throw new AccountDeviceError("HG_TIMEOUT", "红果设备注册超时，请稍后重试");
    throw new AccountDeviceError("HG_NETWORK", "无法连接红果设备注册服务，请稍后重试");
  });
  responsePromise.catch(() => {});
  return {
    response: Promise.race([responsePromise, timeoutPromise]),
    timeoutPromise,
    timedOut: () => timedOut,
    finish() { if (timer) { clearTimeout(timer); timer = null; } },
  };
}

// 向 log5 设备注册接口注册一台匿名设备。只发送一次请求，不自动重试。
export async function registerAccountDevice({ fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = DEFAULT_REGISTER_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== "function") throw new AccountDeviceError("HG_DEVICE_NO_FETCH", "红果设备注册缺少 fetch 实现");
  const nowFn = typeof now === "function" ? now : () => now;
  const rawNow = Number(nowFn());
  const nowMs = Number.isFinite(rawNow) && rawNow >= 0 ? Math.trunc(rawNow) : Date.now();
  const req = buildRegisterRequest({ now: nowMs });
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_REGISTER_TIMEOUT_MS;
  const timed = beginTimedRequest(fetchImpl, req.url, { method: "POST", headers: req.headers, body: req.body, redirect: "manual" }, timeout);
  let body;
  try {
    const resp = await timed.response;
    if (resp.status !== 200) {
      await discardResponse(resp);
      throw new AccountDeviceError("HG_DEVICE_HTTP", "红果设备注册失败（HTTP " + Number(resp.status) + "）");
    }
    body = await readLimitedResponse(resp, MAX_REGISTER_RESPONSE_BYTES, timed);
  } finally {
    timed.finish();
  }
  const text = stripBom(body.toString("utf8"));
  const bad = () => new AccountDeviceError("HG_DEVICE_BAD_RESPONSE", "红果设备注册返回格式异常");
  if (!text.trim()) throw bad();
  let obj;
  try { obj = JSON.parse(text); } catch { throw bad(); }
  if (!isPlainObject(obj)) throw bad();
  const containers = [obj];
  if (isPlainObject(obj.data)) containers.push(obj.data);
  let deviceId = "";
  let iid = "";
  for (const c of containers) {
    deviceId = extractId(text, c, ["device_id_str", "device_id"]);
    iid = extractId(text, c, ["install_id_str", "install_id"]);
    if (deviceId && iid) break;
  }
  if (!deviceId || !iid) throw bad();
  return normalizeDevice({ deviceId, iid, cdid: req.cdid, openudid: req.openudid, createdAt: nowMs }, "HG_DEVICE_BAD_RESPONSE", "红果设备注册返回不完整");
}

const inflightLoads = new Map();

// 读取持久化设备身份；不存在则注册一次并原子写入。同一文件路径并发调用共享同一次加载/注册。
// 已存在的损坏文件会抛 HG_DEVICE_CORRUPT，不会触发重新注册。
export async function loadAccountDevice({ dataDir, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = DEFAULT_REGISTER_TIMEOUT_MS } = {}) {
  const dir = resolveDataDir(dataDir);
  const key = path.join(dir, ACCOUNT_DEVICE_FILE);
  const existing = inflightLoads.get(key);
  if (existing) return existing;
  const task = (async () => {
    const stored = readDeviceFile(dir);
    if (stored) return stored;
    const device = await registerAccountDevice({ fetchImpl, now, timeoutMs });
    return saveAccountDevice(dir, device);
  })();
  inflightLoads.set(key, task);
  try {
    return await task;
  } finally {
    if (inflightLoads.get(key) === task) inflightLoads.delete(key);
  }
}
