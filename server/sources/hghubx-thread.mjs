// HGhubX v1 插件线程：在独立 worker_thread 的 vm 上下文中执行插件代码。
// 同步 host.fetch 通过 SharedArrayBuffer + Atomics.wait 阻塞该线程，由父 fork 子进程主线程代为访问网络。
import vm from "node:vm";
import { AsyncLocalStorage } from "node:async_hooks";
import { workerData, receiveMessageOnPort } from "node:worker_threads";

const { code = "", filename = "hg-source.js", hostConfig = {}, workerPort: port, signalBuffer } = workerData || {};
const signal = new Int32Array(signalBuffer);
const callContext = new AsyncLocalStorage();
let seq = 0;
const syncWaiters = new Map();
const asyncWaiters = new Map();

function postMessageSafe(msg) { try { port.postMessage(msg); } catch {} }
const beatTimer = setInterval(() => postMessageSafe({ kind: "beat", t: Date.now() }), 200);
if (beatTimer && typeof beatTimer.unref === "function") beatTimer.unref();

function dispatch(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "call") { callContext.run(msg.id, () => { handleCall(msg); }); return; }
  if (msg.kind !== "reply") return;
  if (msg.sync) {
    const waiter = syncWaiters.get(msg.id);
    if (waiter) { waiter.done = true; waiter.ok = !!msg.ok; waiter.result = msg.result; waiter.error = msg.error; }
    return;
  }
  const waiter = asyncWaiters.get(msg.id);
  if (!waiter) return;
  asyncWaiters.delete(msg.id);
  if (msg.ok) waiter.resolve(msg.result);
  else { const err = new Error((msg.error && msg.error.message) || "宿主调用失败"); if (msg.error && msg.error.code) err.code = msg.error.code; err.__hgError = true; waiter.reject(err); }
}
port.on("message", dispatch);

function syncOp(op, payload) {
  const id = ++seq;
  const waiter = { done: false };
  syncWaiters.set(id, waiter);
  let ticket = Atomics.load(signal, 0);
  postMessageSafe({ kind: "op", id, op, payload, sync: true, callId: callContext.getStore() });
  const deadline = Date.now() + 60000;
  while (!waiter.done) {
    const remain = deadline - Date.now();
    if (remain <= 0) { syncWaiters.delete(id); const e = new Error("宿主调用超时"); e.code = "HOST_TIMEOUT"; throw e; }
    Atomics.wait(signal, 0, ticket, Math.min(remain, 500));
    ticket = Atomics.load(signal, 0);
    let m;
    while ((m = receiveMessageOnPort(port))) dispatch(m.message);
  }
  syncWaiters.delete(id);
  if (waiter.ok) return waiter.result;
  const err = new Error((waiter.error && waiter.error.message) || "宿主调用失败");
  if (waiter.error && waiter.error.code) err.code = waiter.error.code;
  throw err;
}

function asyncOp(op, payload) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    asyncWaiters.set(id, { resolve, reject });
    postMessageSafe({ kind: "op", id, op, payload, sync: false, callId: callContext.getStore() });
  });
}

function serializeError(e) {
  let message = "源执行失败";
  if (e && typeof e === "object" && typeof e.message === "string") message = e.message;
  else if (e !== undefined) message = String(e);
  const err = { message: String(message).slice(0, 600) };
  if (e && typeof e === "object" && typeof e.code === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(e.code)) err.code = e.code;
  return err;
}

// 该函数会被 toString() 后注入 vm 上下文，必须自包含（只依赖标准 JS 和 __hgSync/__hgAsync）。
function guestHostFactory(hostConfigJson) {
  const cfg = JSON.parse(hostConfigJson);
  const makeError = (e) => {
    const msg = e && typeof e === "object" && typeof e.message === "string" ? e.message : String(e == null ? "宿主调用失败" : e);
    const err = new Error(msg);
    err.name = "HostError";
    if (e && typeof e === "object" && typeof e.code === "string") err.code = e.code;
    return err;
  };
  const syncCall = (op, payload) => {
    let raw;
    try { raw = __hgSync(op, JSON.stringify(payload === undefined ? null : payload)); }
    catch (e) { throw makeError(e); }
    try { return JSON.parse(raw); } catch (e) { throw makeError(e); }
  };
  const asyncCall = (op, payload) => new Promise((resolve, reject) => {
    let p;
    try { p = __hgAsync(op, JSON.stringify(payload === undefined ? null : payload)); }
    catch (e) { reject(makeError(e)); return; }
    p.then((raw) => { try { resolve(JSON.parse(raw)); } catch (e) { reject(makeError(e)); } }, (e) => reject(makeError(e)));
  });
  const freezeArr = (a) => Object.freeze(Array.isArray(a) ? a.slice() : []);
  const info = Object.freeze({
    sourceId: cfg.sourceId,
    name: cfg.name,
    version: cfg.version,
    baseUrl: cfg.baseUrl,
    origins: freezeArr(cfg.origins),
    mediaOrigins: freezeArr(cfg.mediaOrigins),
    publishOrigins: freezeArr(cfg.publishOrigins),
    networkMode: cfg.networkMode || "http",
    limits: Object.freeze({ maxHtmlBytes: 2 * 1024 * 1024, maxResponseBytes: 2 * 1024 * 1024, timeoutMs: 12000 }),
  });
  const authToken = cfg.authToken || null;
  const auth = Object.freeze({ get token() { return authToken; } });
  const fetchSync = (req) => syncCall("fetch", { req: req || {} });
  const fetchAsync = (req) => asyncCall("fetch", { req: req || {} });
  const browserFetch = (req) => asyncCall("browser", { req: Object.assign({}, req || {}, { method: "GET" }) });
  const htmlQuery = (html, selector) => syncCall("htmlQuery", { html: String(html == null ? "" : html), selector: String(selector == null ? "" : selector) });
  const storage = Object.freeze({
    get(key) { return syncCall("storage.get", { key: String(key == null ? "" : key) }); },
    set(key, value) {
      const k = String(key == null ? "" : key);
      if (value === null || value === undefined) { syncCall("storage.delete", { key: k }); return null; }
      syncCall("storage.set", { key: k, value: String(value) });
      return null;
    },
  });
  const toBytes = (v) => {
    if (v && typeof ArrayBuffer !== "undefined" && v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
    if (v && typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(v)) return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    if (Array.isArray(v)) return v.slice();
    return [];
  };
  const base64ToBytes = (input) => {
    const s = String(input == null ? "" : input).replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "").replace(/=+$/, "");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const out = [];
    let buffer = 0; let bits = 0;
    for (let i = 0; i < s.length; i++) {
      const idx = alphabet.indexOf(s.charAt(i));
      if (idx < 0) throw new Error("base64 解码失败");
      buffer = (buffer << 6) | idx; bits += 6;
      if (bits >= 8) { bits -= 8; out.push((buffer >> bits) & 255); }
    }
    return out;
  };
  const BYTE_ARG_METHODS = { base64EncodeBytes: 0, hexEncodeBytes: 0, bytesToUtf8: 0 };
  const BYTE_RETURN_METHODS = { base64DecodeBytes: true, utf8ToBytes: true, hexDecodeBytes: true };
  const cryptoCall = (method, args) => {
    const list = Array.prototype.slice.call(args);
    if (Object.prototype.hasOwnProperty.call(BYTE_ARG_METHODS, method)) {
      const i = BYTE_ARG_METHODS[method]; list[i] = toBytes(list[i]);
    }
    const out = syncCall("crypto", { method, args: list });
    if (BYTE_RETURN_METHODS[method]) return new Uint8Array(base64ToBytes(out && out.__hgBytes));
    return out;
  };
  const cryptoObj = {};
  const CRYPTO_METHOD_NAMES = ["md5Hex", "sha1Hex", "sha256Hex", "sha384Hex", "sha512Hex", "hash", "hashHex", "hmacMd5", "hmacSha1", "hmacSha256", "hmacSha512", "hmac", "aesCbcEncrypt", "aesCbcDecrypt", "aesEcbEncrypt", "aesEcbDecrypt", "aesCtrEncrypt", "aesCtrDecrypt", "aesGcmEncrypt", "aesGcmDecrypt", "aes256GcmEncrypt", "aes256GcmDecrypt", "pbkdf2", "hkdf", "randomBytes", "gzipCompress", "gzip", "gzipDecompress", "gunzip", "zlibDeflate", "zlibInflate", "deflateRaw", "inflateRaw", "base64Encode", "base64Decode", "base64DecodeBytes", "base64EncodeBytes", "hexDecodeBytes", "hexEncodeBytes", "utf8ToBytes", "bytesToUtf8", "base64ToHex", "hexToBase64", "utf8ToHex", "hexToUtf8", "ecdhP256Create", "ecdhP256Derive"];
  for (const name of CRYPTO_METHOD_NAMES) { cryptoObj[name] = function () { return cryptoCall(name, arguments); }; }
  Object.freeze(cryptoObj);
  const host = Object.freeze({ info, auth, fetch: fetchSync, fetchAsync, browserFetch, htmlQuery, storage, crypto: cryptoObj });
  globalThis.host = host;
}

const context = vm.createContext({
  console: Object.freeze({ log() {}, info() {}, warn() {}, error() {}, debug() {} }),
}, { codeGeneration: { strings: false, wasm: false }, name: "hghubx-guest" });
context.__hgSync = (op, payload) => syncOp(String(op), String(payload));
context.__hgAsync = (op, payload) => asyncOp(String(op), String(payload));

let invoke = null;
let source = null;

async function boot() {
  try {
    const install = vm.runInContext("(" + guestHostFactory.toString() + ")", context, { filename: "hghubx-host-shim.js" });
    install[0] ? install[0](JSON.stringify(hostConfig)) : install(JSON.stringify(hostConfig));
    const wrapper = vm.runInContext("(function (module, exports, host) {\n" + code + "\n})", context, { filename: String(filename || "hg-source.js") });
    const moduleObj = vm.runInContext("({ exports: {} })", context);
    const guestHost = vm.runInContext("globalThis.host", context);
    wrapper.call(moduleObj.exports, moduleObj, moduleObj.exports, guestHost);
    let exported = moduleObj.exports;
    if (!exported || (typeof exported === "object" && Object.keys(exported).length === 0)) {
      const fallback = vm.runInContext("typeof source !== \"undefined\" && source ? source : null", context);
      if (fallback) exported = fallback;
    }
    if (!exported || (typeof exported !== "object" && typeof exported !== "function")) throw new Error("源脚本未导出插件对象（需要 module.exports = { ... }）");
    source = exported;
    vm.runInContext("(function (src) { globalThis.__hgPluginSource = src; })", context)(source);
    invoke = vm.runInContext("(async function (method, argsJson) { const args = JSON.parse(argsJson); const input = args && args.length ? args[0] : {}; const src = globalThis.__hgPluginSource; const fn = src && src[method]; if (typeof fn !== \"function\") { const e = new Error(\"源不支持方法: \" + method); e.code = \"METHOD_NOT_SUPPORTED\"; throw e; } const out = await fn.call(src, input, globalThis.host); return JSON.stringify(out === undefined ? null : out); })", context, { filename: "hghubx-invoke.js" });
    const methods = Object.keys(source).filter((k) => typeof source[k] === "function");
    if (typeof source.init === "function") {
      const raw = await callContext.run("init", () => invoke("init", JSON.stringify([{}])));
      let initResult = null; try { initResult = raw ? JSON.parse(raw) : null; } catch {}
      if (initResult && typeof initResult === "object" && initResult.ok === false) throw new Error(String(initResult.error || initResult.message || "源初始化失败"));
    }
    postMessageSafe({ kind: "ready", methods });
  } catch (e) {
    postMessageSafe({ kind: "load-error", error: serializeError(e) });
  }
}

async function handleCall(msg) {
  try {
    if (typeof invoke !== "function") throw new Error("源尚未就绪");
    const json = await invoke(String(msg.method), String(msg.argsJson || "[]"));
    postMessageSafe({ kind: "call-result", id: msg.id, ok: true, json });
  } catch (e) {
    postMessageSafe({ kind: "call-result", id: msg.id, ok: false, error: serializeError(e) });
  }
}

boot();
