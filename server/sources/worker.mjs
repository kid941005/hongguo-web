import vm from "node:vm";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { htmlShim } from "./shims.js";

let sourceCode = "";
let sourceFile = "source.js";

let activeContext = null;
let nextFetchId = 1;
let runtimeReady = false;
let bootPhase = "idle"; // idle | loading | ready | failed
let callbackTimeoutMs = 5000;
let heartbeatMs = 1000;
let heartbeatTimer = null;
const pendingFetches = new Map();
const pendingInvokes = new Set();
const decoderTable = new Map();
const DECODER_TABLE_MAX = 256;
const hostTimers = new Map();
// 把宿主 fetch RPC 归属到发起它的源调用，调用结束/超时可以按 callId 回收未完成请求。
const callStorage = new AsyncLocalStorage();

function makeCallEndedError() {
  const error = new Error("源调用已结束，取消在途请求");
  error.code = "SOURCE_LOAD";
  return error;
}

function failFetchesForCall(callId, error) {
  if (callId === undefined || callId === null) return;
  for (const [id, pending] of Array.from(pendingFetches.entries())) {
    if (pending.callId !== callId) continue;
    pendingFetches.delete(id);
    try { pending.reject(error); } catch {}
  }
}

function send(message) {
  try { if (process.connected) process.send(message); } catch {}
}

function sendLog(line) {
  send({ type: "log", line: String(line).slice(0, 400) });
}

function serializeError(error) {
  const code = error && error.code ? String(error.code) : "SOURCE_ERROR";
  if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
    return { message: "源脚本执行超时", code: "TIMEOUT" };
  }
  return {
    message: String((error && error.message) || error || "未知错误"),
    code: code,
  };
}

// 子进程只允许用纯字符串把失败原因带回 guest，宿主 Error 对象绝不跨越 realm 边界。
function serializeRpcError(error) {
  return JSON.stringify({
    code: String((error && error.code) || ""),
    name: String((error && error.name) || ""),
    message: String((error && error.message) || "网络请求失败"),
  });
}

function rpcFetch(payload) {
  const id = nextFetchId++;
  const callId = callStorage.getStore();
  return new Promise((resolve, reject) => {
    pendingFetches.set(id, {
      resolve,
      reject: (error) => reject(serializeRpcError(error)),
      callId: callId === undefined ? null : callId,
    });
    send({ type: "fetch", id, payload, callId: callId === undefined ? null : callId });
  });
}

function parseGuestError(payload) {
  try {
    const parsed = JSON.parse(String(payload || ""));
    if (parsed && typeof parsed === "object") {
      const code = typeof parsed.code === "string" && parsed.code ? parsed.code : "SOURCE_ERROR";
      const message = typeof parsed.message === "string" ? parsed.message : "未知错误";
      if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return { code: "TIMEOUT", message: "源脚本执行超时" };
      return { code, message };
    }
  } catch {}
  return { code: "SOURCE_ERROR", message: "未知错误" };
}

// 宿主侧 URL / URLSearchParams / 编解码实现：只接收纯字符串参数，只返回 JSON 字符串或布尔值。
// guest 永远拿不到这些宿主对象，只能拿到原始值。
const URL_GET_PROPS = new Set(["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"]);
const URL_SET_PROPS = new Set(["href", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"]);

function hostUrlConstruct(args) {
  const input = args[0] === undefined || args[0] === null ? "" : String(args[0]);
  const hasBase = args[2] === true;
  return hasBase ? new URL(input, String(args[1])) : new URL(input);
}

function hostBridgeOp(op, argsJson) {
  try {
    let args = [];
    try { args = JSON.parse(String(argsJson || "[]")); } catch { args = []; }
    if (!Array.isArray(args)) args = [];
    switch (op) {
      case "url:new": {
        const u = hostUrlConstruct(args);
        return JSON.stringify({ ok: true, v: u.href });
      }
      case "url:canParse": {
        try {
          hostUrlConstruct(args);
          return JSON.stringify({ ok: true, v: true });
        } catch {
          return JSON.stringify({ ok: true, v: false });
        }
      }
      case "url:get": {
        const u = new URL(String(args[0]));
        const prop = String(args[1]);
        if (!URL_GET_PROPS.has(prop)) return JSON.stringify({ ok: false, e: "不支持的 URL 属性: " + prop });
        return JSON.stringify({ ok: true, v: String(u[prop]) });
      }
      case "url:set": {
        const u = new URL(String(args[0]));
        const prop = String(args[1]);
        if (!URL_SET_PROPS.has(prop)) return JSON.stringify({ ok: false, e: "不支持的 URL 属性: " + prop });
        u[prop] = String(args[2]);
        return JSON.stringify({ ok: true, v: u.href });
      }
      case "params:new": {
        const q = new URLSearchParams(args[0] === undefined || args[0] === null ? "" : String(args[0]));
        return JSON.stringify({ ok: true, v: q.toString() });
      }
      case "params:op": {
        const q = new URLSearchParams(String(args[0] || ""));
        const method = String(args[1]);
        const key = args[2] === undefined || args[2] === null ? "" : String(args[2]);
        const value = args[3] === undefined || args[3] === null ? "" : String(args[3]);
        switch (method) {
          case "append": q.append(key, value); return JSON.stringify({ ok: true, v: q.toString(), q: true });
          case "delete":
            if (args[3] === undefined || args[3] === null) q.delete(key);
            else q.delete(key, value);
            return JSON.stringify({ ok: true, v: q.toString(), q: true });
          case "set": q.set(key, value); return JSON.stringify({ ok: true, v: q.toString(), q: true });
          case "sort": q.sort(); return JSON.stringify({ ok: true, v: q.toString(), q: true });
          case "get": return JSON.stringify({ ok: true, v: q.get(key) });
          case "getAll": return JSON.stringify({ ok: true, v: q.getAll(key) });
          case "has": return JSON.stringify({ ok: true, v: q.has(key) });
          case "toString": return JSON.stringify({ ok: true, v: q.toString() });
          case "entries": return JSON.stringify({ ok: true, v: Array.from(q.entries()) });
          case "keys": return JSON.stringify({ ok: true, v: Array.from(q.keys()) });
          case "values": return JSON.stringify({ ok: true, v: Array.from(q.values()) });
          case "size": return JSON.stringify({ ok: true, v: Array.from(q.entries()).length });
          default: return JSON.stringify({ ok: false, e: "不支持的 URLSearchParams 操作: " + method });
        }
      }
      case "encode:utf8": {
        const s = args[0] === undefined || args[0] === null ? "" : String(args[0]);
        return JSON.stringify({ ok: true, v: Buffer.from(s, "utf8").toString("latin1") });
      }
      case "decoder:create": {
        const label = args[0] === undefined || args[0] === null ? "utf-8" : String(args[0]);
        const decoder = new TextDecoder(label, { fatal: Boolean(args[1]), ignoreBOM: Boolean(args[2]) });
        const token = randomBytes(16).toString("hex");
        decoderTable.set(token, decoder);
        while (decoderTable.size > DECODER_TABLE_MAX) {
          const oldest = decoderTable.keys().next().value;
          decoderTable.delete(oldest);
        }
        return JSON.stringify({ ok: true, v: token, encoding: decoder.encoding, fatal: decoder.fatal, ignoreBOM: decoder.ignoreBOM });
      }
      case "decoder:decode": {
        const decoder = decoderTable.get(String(args[0]));
        if (!decoder) return JSON.stringify({ ok: false, e: "TextDecoder 已失效" });
        const bin = typeof args[1] === "string" ? args[1] : "";
        const text = decoder.decode(Buffer.from(bin, "latin1"), { stream: Boolean(args[2]) });
        return JSON.stringify({ ok: true, v: text });
      }
      case "atob":
        return JSON.stringify({ ok: true, v: atob(args[0] === undefined || args[0] === null ? "" : String(args[0])) });
      case "btoa":
        return JSON.stringify({ ok: true, v: btoa(args[0] === undefined || args[0] === null ? "" : String(args[0])) });
      default:
        return JSON.stringify({ ok: false, e: "未知桥接操作" });
    }
  } catch (error) {
    return JSON.stringify({ ok: false, e: String((error && error.message) || error) });
  }
}

// 只有纯原始值的入口：guest 传进来的东西一律先转成 string / number / boolean。
function bridgeOpGuest(op, argsJson) {
  try { return hostBridgeOp(typeof op === "string" ? op : String(op), typeof argsJson === "string" ? argsJson : "[]"); }
  catch (error) { return JSON.stringify({ ok: false, e: String((error && error.message) || error) }); }
}

function deliverResult(id, ok, payload) {
  if (id === "init") {
    if (bootPhase !== "loading") return;
    failFetchesForCall("init", makeCallEndedError());
    if (ok) {
      bootPhase = "ready";
      runtimeReady = true;
      send({ type: "ready" });
    } else {
      bootPhase = "failed";
      send({ type: "load-error", error: parseGuestError(payload) });
    }
    return;
  }
  const numericId = typeof id === "number" ? id : (typeof id === "string" && /^\d+$/.test(id) ? Number(id) : NaN);
  if (!Number.isSafeInteger(numericId) || !pendingInvokes.has(numericId)) return;
  pendingInvokes.delete(numericId);
  failFetchesForCall(numericId, makeCallEndedError());
  if (ok) send({ type: "result", id: numericId, json: payload === undefined ? null : payload });
  else send({ type: "result", id: numericId, error: parseGuestError(payload) });
}

function deliverGuest(rawId, rawOk, rawPayload) {
  try {
    const ok = rawOk === true;
    const payload = typeof rawPayload === "string" ? rawPayload : String(rawPayload === undefined || rawPayload === null ? "" : rawPayload);
    const id = typeof rawId === "number" ? rawId : String(rawId);
    deliverResult(id, ok, payload);
  } catch {}
}

function runGuestCallback(kind, id) {
  const context = activeContext;
  if (!context) return;
  try {
    const script = kind === "timer" ? "__fireTimer(" + Number(id) + ")" : "__fireMicrotask(" + Number(id) + ")";
    vm.runInContext(script, context, { timeout: callbackTimeoutMs });
  } catch (error) {
    // 回调超时/异常与运行期异常同样处理：让父进程回收 isolate，避免留下半死进程。
    send({ type: "crash", error: serializeError(error) });
  }
}

function scheduleHostTimer(id, delay) {
  const ms = Math.max(0, Math.min(Number.isFinite(delay) ? Math.floor(delay) : 0, 2147483647));
  const handle = setTimeout(function () {
    hostTimers.delete(id);
    runGuestCallback("timer", id);
  }, ms);
  hostTimers.set(id, handle);
}

function cancelHostTimer(id) {
  const handle = hostTimers.get(id);
  if (handle !== undefined) {
    hostTimers.delete(id);
    clearTimeout(handle);
  }
}

function scheduleHostMicrotask(id) {
  queueMicrotask(function () { runGuestCallback("microtask", id); });
}

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(function () { send({ type: "heartbeat" }); }, heartbeatMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
}

// 这个函数会被 toString() 后放进 vm 上下文里重新编译。
// 它只能依赖 deps 参数与 guest realm 自身的原生对象，不能闭包引用模块作用域中的任何东西。
// 安全约定：deps 里的宿主函数只接收原始值，只返回原始值；宿主对象（URL/TextDecoder/Error 等）
// 一律不出现在 guest 可见的任何位置（包括 guest 的 WeakMap/Map/数组/对象）。
function createBridge(deps) {
  const hostLog = deps.log;
  const hostFetch = deps.fetch;
  const hostBridge = deps.op;
  const hostDeliver = deps.deliver;
  const hostScheduleTimer = deps.scheduleTimer;
  const hostCancelTimer = deps.cancelTimer;
  const hostScheduleMicrotask = deps.scheduleMicrotask;

  // 在源码运行前捕获本 realm 的原生对象，之后 guest 改写全局原型也影响不到桥接内部。
  const NativeObject = Object;
  const NativeObjectKeys = Object.keys;
  const NativeDefineProperty = Object.defineProperty;
  const NativeIsArray = Array.isArray;
  const NativeJSONStringify = JSON.stringify;
  const NativeJSONParse = JSON.parse;
  const NativeString = String;
  const NativeNumber = Number;
  const NativeBoolean = Boolean;
  const NativeError = Error;
  const NativeTypeError = TypeError;
  const NativeUint8Array = Uint8Array;
  const NativeArrayBuffer = ArrayBuffer;
  const nativeIsView = ArrayBuffer.isView;
  const nativeSlice = ArrayBuffer.prototype.slice;
  const nativeCall = Function.prototype.call.bind(Function.prototype.call);
  const nativeApply = Function.prototype.call.bind(Function.prototype.apply);
  const fromCharCode = String.fromCharCode;
  const NativeEncodeURIComponent = encodeURIComponent;
  const NativeIteratorSymbol = Symbol.iterator;
  const NativeWeakMap = WeakMap;
  const NativeMap = Map;
  const weakGet = Function.prototype.call.bind(WeakMap.prototype.get);
  const weakSet = Function.prototype.call.bind(WeakMap.prototype.set);
  const weakHas = Function.prototype.call.bind(WeakMap.prototype.has);
  const mapGet = Function.prototype.call.bind(Map.prototype.get);
  const mapSet = Function.prototype.call.bind(Map.prototype.set);
  const mapDelete = Function.prototype.call.bind(Map.prototype.delete);
  const mapHas = Function.prototype.call.bind(Map.prototype.has);
  const NativeFinalizationRegistry = typeof FinalizationRegistry === "function" ? FinalizationRegistry : null;
  const nativeFloor = Math.floor;

  function setKey(obj, key, value) {
    try {
      NativeDefineProperty(obj, key, { value: value, enumerable: true, writable: true, configurable: true });
    } catch {
      obj[key] = value;
    }
  }

  function errorMessage(error) {
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && typeof error.message === "string") return error.message;
    return "未知错误";
  }

  function hostOp(op, args) {
    let raw;
    try { raw = hostBridge(NativeString(op), NativeJSONStringify(args)); }
    catch { return { ok: false, e: "桥接调用失败" }; }
    if (typeof raw !== "string") return { ok: false, e: "桥接响应异常" };
    try {
      const parsed = NativeJSONParse(raw);
      return parsed && typeof parsed === "object" ? parsed : { ok: false, e: "桥接响应异常" };
    } catch {
      return { ok: false, e: "桥接响应异常" };
    }
  }

  function printable(value) {
    if (typeof value === "string") return value;
    try { return NativeJSONStringify(value); } catch { return NativeString(value); }
  }

  function makeLog() {
    return function (...args) {
      try {
        let line = "";
        for (let i = 0; i < args.length; i += 1) line += (i ? " " : "") + printable(args[i]);
        hostLog(line);
      } catch {}
    };
  }

  const console = {
    log: makeLog(),
    info: makeLog(),
    warn: makeLog(),
    error: makeLog(),
    debug: makeLog(),
    trace: makeLog(),
  };

  // ---------- URL / URLSearchParams：guest 只保存字符串，宿主侧无状态计算 ----------
  const urlState = new NativeWeakMap();
  const paramsState = new NativeWeakMap();

  function urlInfo(u) {
    const st = weakGet(urlState, u);
    if (!st) throw new NativeTypeError("Illegal invocation");
    return st;
  }
  function paramsInfo(p) {
    const st = weakGet(paramsState, p);
    if (!st) throw new NativeTypeError("Illegal invocation");
    return st;
  }

  function syncParamsToUrl(params) {
    const st = paramsInfo(params);
    if (!st.owner) return;
    const owner = st.owner;
    const ust = urlInfo(owner);
    const r = hostOp("url:set", [ust.href, "search", st.q]);
    if (!r.ok) return;
    ust.href = NativeString(r.v);
    const q = hostOp("url:get", [ust.href, "search"]);
    if (q.ok) st.q = NativeString(q.v).replace(/^\?/, "");
  }

  function paramsOp(self, method, key, value, hasValue) {
    const st = paramsInfo(self);
    const args = [st.q, method, key];
    if (hasValue) args.push(value);
    const r = hostOp("params:op", args);
    if (!r.ok) throw new NativeTypeError(NativeString(r.e || "URLSearchParams 操作失败"));
    if (r.q === true) {
      st.q = NativeString(r.v);
      syncParamsToUrl(self);
      return undefined;
    }
    return r.v;
  }

  class URLSearchParams {
    constructor(init) {
      let text = "";
      try {
        if (init !== undefined && init !== null) {
          if (typeof init === "string") {
            text = init;
          } else if (typeof init === "object" && weakHas(paramsState, init)) {
            text = weakGet(paramsState, init).q;
          } else if (typeof init === "object" && typeof init[NativeIteratorSymbol] === "function") {
            const pairs = [];
            const iterator = init[NativeIteratorSymbol]();
            for (;;) {
              const step = iterator.next();
              if (step.done) break;
              const pair = step.value;
              if (!pair || typeof pair.length !== "number" || pair.length !== 2) {
                throw new NativeTypeError("URLSearchParams 初始化项必须是键值对");
              }
              pairs.push(NativeEncodeURIComponent(NativeString(pair[0])) + "=" + NativeEncodeURIComponent(NativeString(pair[1])));
            }
            text = pairs.join("&");
          } else if (typeof init === "object" && typeof init.forEach === "function") {
            const pairs = [];
            init.forEach(function (value, key) {
              pairs.push(NativeEncodeURIComponent(NativeString(key)) + "=" + NativeEncodeURIComponent(NativeString(value)));
            });
            text = pairs.join("&");
          } else if (typeof init === "object") {
            const keys = NativeObjectKeys(init);
            const pairs = [];
            for (let i = 0; i < keys.length; i += 1) {
              pairs.push(NativeEncodeURIComponent(NativeString(keys[i])) + "=" + NativeEncodeURIComponent(NativeString(init[keys[i]])));
            }
            text = pairs.join("&");
          } else {
            text = NativeString(init);
          }
        }
        const r = hostOp("params:new", [text]);
        if (!r.ok) throw new NativeTypeError(NativeString(r.e || "Invalid URLSearchParams"));
        weakSet(paramsState, this, { q: NativeString(r.v), owner: null });
      } catch (error) {
        if (error instanceof NativeTypeError) throw error;
        throw new NativeTypeError(errorMessage(error));
      }
    }
    append(key, value) { paramsOp(this, "append", NativeString(key), NativeString(value), true); }
    delete(key, value) {
      if (value === undefined) paramsOp(this, "delete", NativeString(key), undefined, false);
      else paramsOp(this, "delete", NativeString(key), NativeString(value), true);
    }
    get(key) { return paramsOp(this, "get", NativeString(key), undefined, false); }
    getAll(key) { return paramsOp(this, "getAll", NativeString(key), undefined, false); }
    has(key) { return paramsOp(this, "has", NativeString(key), undefined, false); }
    set(key, value) { paramsOp(this, "set", NativeString(key), NativeString(value), true); }
    sort() { paramsOp(this, "sort", "", undefined, false); }
    toString() { return paramsInfo(this).q; }
    get size() { return paramsOp(this, "size", "", undefined, false); }
    forEach(callback, thisArg) {
      if (typeof callback !== "function") throw new NativeTypeError("URLSearchParams.forEach 回调必须是函数");
      const pairs = paramsOp(this, "entries", "", undefined, false);
      for (let i = 0; i < pairs.length; i += 1) nativeCall(callback, thisArg, pairs[i][1], pairs[i][0], this);
    }
    entries() { return paramsOp(this, "entries", "", undefined, false)[NativeIteratorSymbol](); }
    keys() { return paramsOp(this, "keys", "", undefined, false)[NativeIteratorSymbol](); }
    values() { return paramsOp(this, "values", "", undefined, false)[NativeIteratorSymbol](); }
    [NativeIteratorSymbol]() { return this.entries(); }
  }

  class URL {
    constructor(input, base) {
      try {
        const hasBase = base !== undefined;
        const r = hostOp("url:new", [NativeString(input), hasBase ? NativeString(base) : null, hasBase]);
        if (!r.ok) throw new NativeTypeError(NativeString(r.e || "Invalid URL"));
        weakSet(urlState, this, { href: NativeString(r.v), params: null });
      } catch (error) {
        if (error instanceof NativeTypeError) throw error;
        throw new NativeTypeError(errorMessage(error));
      }
    }
    _read(prop) {
      const st = urlInfo(this);
      const r = hostOp("url:get", [st.href, prop]);
      if (!r.ok) throw new NativeTypeError(NativeString(r.e || "URL 读取失败"));
      return NativeString(r.v);
    }
    _write(prop, value) {
      const st = urlInfo(this);
      const r = hostOp("url:set", [st.href, prop, NativeString(value)]);
      if (!r.ok) throw new NativeTypeError(NativeString(r.e || "URL 设置失败"));
      st.href = NativeString(r.v);
      if (st.params) {
        const q = hostOp("url:get", [st.href, "search"]);
        if (q.ok) weakGet(paramsState, st.params).q = NativeString(q.v).replace(/^\?/, "");
      }
    }
    get href() { return urlInfo(this).href; }
    set href(value) { this._write("href", value); }
    get origin() { return this._read("origin"); }
    get protocol() { return this._read("protocol"); }
    set protocol(value) { this._write("protocol", value); }
    get username() { return this._read("username"); }
    set username(value) { this._write("username", value); }
    get password() { return this._read("password"); }
    set password(value) { this._write("password", value); }
    get host() { return this._read("host"); }
    set host(value) { this._write("host", value); }
    get hostname() { return this._read("hostname"); }
    set hostname(value) { this._write("hostname", value); }
    get port() { return this._read("port"); }
    set port(value) { this._write("port", value); }
    get pathname() { return this._read("pathname"); }
    set pathname(value) { this._write("pathname", value); }
    get search() { return this._read("search"); }
    set search(value) { this._write("search", value); }
    get hash() { return this._read("hash"); }
    set hash(value) { this._write("hash", value); }
    get searchParams() {
      const st = urlInfo(this);
      if (!st.params) {
        const q = hostOp("url:get", [st.href, "search"]);
        const query = q.ok ? NativeString(q.v).replace(/^\?/, "") : "";
        const params = new URLSearchParams(query);
        weakGet(paramsState, params).owner = this;
        st.params = params;
      }
      return st.params;
    }
    toString() { return urlInfo(this).href; }
    toJSON() { return urlInfo(this).href; }
    static canParse(input, base) {
      const hasBase = base !== undefined;
      const r = hostOp("url:canParse", [NativeString(input), hasBase ? NativeString(base) : null, hasBase]);
      return r.ok && r.v === true;
    }
    static parse(input, base) {
      try { return base === undefined ? new URL(input) : new URL(input, base); }
      catch { return null; }
    }
  }

  // ---------- TextEncoder / TextDecoder：宿主对象留在宿主闭包，guest 只拿 token 字符串 ----------
  const encoderStore = new NativeWeakMap();
  const decoderStore = new NativeWeakMap();
  const decoderDropper = NativeFinalizationRegistry
    ? new NativeFinalizationRegistry(function (token) { try { deps.dropDecoder(token); } catch {} })
    : null;

  function bytesToLatin1(bytes) {
    const length = bytes.length;
    let out = "";
    for (let i = 0; i < length; i += 8192) {
      const end = i + 8192 < length ? i + 8192 : length;
      const chunk = new NativeUint8Array(end - i);
      for (let j = 0; j < chunk.length; j += 1) chunk[j] = bytes[i + j];
      out += nativeApply(fromCharCode, null, chunk);
    }
    return out;
  }

  function copyHostBytes(source) {
    let length = 0;
    try {
      const l = source && source.length;
      length = typeof l === "number" && l > 0 ? nativeFloor(l) : 0;
    } catch { length = 0; }
    const copy = new NativeUint8Array(length);
    for (let index = 0; index < length; index += 1) copy[index] = source[index];
    return copy;
  }

  class TextEncoder {
    constructor() { weakSet(encoderStore, this, true); }
    get encoding() { return "utf-8"; }
    encode(input) {
      if (!weakGet(encoderStore, this)) throw new NativeTypeError("Illegal invocation");
      const str = NativeString(input === undefined ? "" : input);
      const r = hostOp("encode:utf8", [str]);
      if (!r.ok) throw new NativeError(NativeString(r.e || "编码失败"));
      const src = NativeString(r.v);
      const out = new NativeUint8Array(src.length);
      for (let i = 0; i < src.length; i += 1) out[i] = src.charCodeAt(i) & 0xff;
      return out;
    }
    encodeInto(input, destination) {
      if (!weakGet(encoderStore, this)) throw new NativeTypeError("Illegal invocation");
      if (!nativeIsView(destination) || !(destination instanceof NativeUint8Array)) throw new NativeTypeError("encodeInto 目标必须是 Uint8Array");
      const str = NativeString(input === undefined ? "" : input);
      const r = hostOp("encode:utf8", [str]);
      if (!r.ok) throw new NativeError(NativeString(r.e || "编码失败"));
      const src = NativeString(r.v);
      const cap = destination.length;
      let read = 0;
      let bytes = 0;
      for (let i = 0; i < str.length;) {
        const cp = str.codePointAt(i);
        const units = cp > 0xffff ? 2 : 1;
        const need = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
        if (bytes + need > cap) break;
        bytes += need;
        read += units;
        i += units;
      }
      for (let i = 0; i < bytes; i += 1) destination[i] = src.charCodeAt(i) & 0xff;
      return { read: read, written: bytes };
    }
  }

  class TextDecoder {
    constructor(label, options) {
      try {
        const lab = label === undefined ? "utf-8" : NativeString(label);
        let fatal = false;
        let ignoreBOM = false;
        if (options && typeof options === "object") {
          fatal = NativeBoolean(options.fatal);
          ignoreBOM = NativeBoolean(options.ignoreBOM);
        }
        const r = hostOp("decoder:create", [lab, fatal, ignoreBOM]);
        if (!r.ok) throw new NativeTypeError(NativeString(r.e || "不支持的编码"));
        weakSet(decoderStore, this, {
          token: NativeString(r.v),
          encoding: NativeString(r.encoding),
          fatal: r.fatal === true,
          ignoreBOM: r.ignoreBOM === true,
        });
        if (decoderDropper) { try { decoderDropper.register(this, r.v); } catch {} }
      } catch (error) {
        if (error instanceof NativeTypeError) throw error;
        throw new NativeTypeError(errorMessage(error));
      }
    }
    _info() {
      const info = weakGet(decoderStore, this);
      if (!info) throw new NativeTypeError("Illegal invocation");
      return info;
    }
    get encoding() { return this._info().encoding; }
    get fatal() { return this._info().fatal; }
    get ignoreBOM() { return this._info().ignoreBOM; }
    decode(input, options) {
      const info = this._info();
      let latin1 = "";
      try {
        if (input !== undefined) {
          if (input instanceof NativeArrayBuffer) {
            latin1 = bytesToLatin1(new NativeUint8Array(input));
          } else if (nativeIsView(input)) {
            const view = new NativeUint8Array(input.buffer, input.byteOffset, input.byteLength);
            latin1 = bytesToLatin1(view);
          } else {
            throw new NativeTypeError("TextDecoder.decode 参数必须是 ArrayBuffer 或 TypedArray");
          }
        }
      } catch (error) {
        if (error instanceof NativeTypeError) throw error;
        throw new NativeTypeError(errorMessage(error));
      }
      const stream = NativeBoolean(options && options.stream);
      const r = hostOp("decoder:decode", [info.token, latin1, stream]);
      if (!r.ok) throw new NativeError(NativeString(r.e || "解码失败"));
      return NativeString(r.v);
    }
  }

  // ---------- fetch：宿主返回对象只在本函数内读取原始字段，不交给任何可被 guest 改写的函数 ----------
  async function fetch(input, options) {
    options = options || {};
    const rawUrl = typeof input === "string" ? input : NativeString((input && input.url) || input);
    const method = NativeString(options.method || "GET").toUpperCase();
    const headers = {};
    if (options.headers) {
      try {
        if (NativeIsArray(options.headers)) {
          for (let i = 0; i < options.headers.length; i += 1) {
            const pair = options.headers[i];
            if (pair && pair.length >= 2) setKey(headers, NativeString(pair[0]), NativeString(pair[1]));
          }
        } else if (typeof options.headers.forEach === "function") {
          options.headers.forEach(function (value, key) { setKey(headers, NativeString(key), NativeString(value)); });
        } else {
          const keys = NativeObjectKeys(options.headers);
          for (let i = 0; i < keys.length; i += 1) setKey(headers, NativeString(keys[i]), NativeString(options.headers[keys[i]]));
        }
      } catch {
        // 头部格式不合法时保持空头部，由宿主按无头部请求处理。
      }
    }
    let body = options.body;
    if (body && typeof body === "object" && !(body instanceof NativeArrayBuffer) && !nativeIsView(body)) {
      // URLSearchParams 必须序列化成 query string，否则 JSON.stringify 会得到 "{}"。
      if (typeof body.append === "function" && typeof body.get === "function" && typeof body.toString === "function") {
        body = body.toString();
      } else {
        try { body = NativeJSONStringify(body); } catch { body = NativeString(body); }
      }
    }
    const timeoutValue = NativeNumber(options.timeoutMs);
    const payload = {
      url: rawUrl,
      method: method,
      headers: headers,
      body: body,
      timeoutMs: timeoutValue > 0 ? timeoutValue : 12000,
      redirect: options.redirect || "follow",
    };
    let result;
    try {
      result = await hostFetch(payload);
    } catch (error) {
      let code = "";
      let name = "";
      let message = "网络请求失败";
      if (typeof error === "string") {
        try {
          const parsed = NativeJSONParse(error);
          if (parsed && typeof parsed === "object") {
            if (typeof parsed.code === "string") code = parsed.code;
            if (typeof parsed.name === "string") name = parsed.name;
            if (typeof parsed.message === "string") message = parsed.message;
          }
        } catch {}
      } else if (error && typeof error === "object") {
        if (typeof error.code === "string") code = error.code;
        if (typeof error.name === "string") name = error.name;
        if (typeof error.message === "string") message = error.message;
      }
      if (code === "BAD_URL") {
        const blocked = new NativeError(message || "地址不可访问");
        blocked.code = "BAD_URL";
        throw blocked;
      }
      const aborted = code === "TIMEOUT" || name === "AbortError" || name === "TimeoutError";
      if (!aborted && ["TOO_BIG", "RATE_LIMITED", "BUSY", "UPSTREAM", "SOURCE_LOAD"].indexOf(code) !== -1) {
        const failure = new NativeError(message || "网络请求失败");
        failure.code = code;
        throw failure;
      }
      const failure = new NativeError(aborted ? "网络请求超时" : "网络请求失败");
      failure.code = aborted ? "TIMEOUT" : "HTTP_0";
      throw failure;
    }
    let bytes = new NativeUint8Array(0);
    try {
      const rawBytes = result && result.bytes;
      if (rawBytes) bytes = copyHostBytes(rawBytes);
    } catch { bytes = new NativeUint8Array(0); }
    const text = result && typeof result.text === "string" ? result.text : "";
    const responseHeaders = {};
    try {
      const rawHeaders = result && result.headers;
      if (rawHeaders && typeof rawHeaders === "object") {
        const keys = NativeObjectKeys(rawHeaders);
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i];
          const value = rawHeaders[key];
          if (typeof value === "string") setKey(responseHeaders, NativeString(key), value);
          else if (typeof value === "number" || typeof value === "boolean") setKey(responseHeaders, NativeString(key), NativeString(value));
        }
      }
    } catch {}
    const status = result && typeof result.status === "number" ? result.status : 0;
    const ok = Boolean(result && result.ok === true);
    const finalUrl = result && typeof result.url === "string" ? result.url : rawUrl;
    return {
      status: status,
      ok: ok,
      url: finalUrl,
      headers: responseHeaders,
      body: text,
      text: async function () { return text; },
      json: async function () {
        try { return NativeJSONParse(text); }
        catch {
          const failure = new NativeError("源接口返回的不是合法 JSON");
          failure.code = "INVALID_RESPONSE";
          throw failure;
        }
      },
      arrayBuffer: async function () {
        return nativeCall(nativeSlice, bytes.buffer, bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    };
  }

  // ---------- 定时器 / 微任务：回调留在 guest 内，由宿主用带超时的 vm.runInContext 触发 ----------
  let nextTimerId = 1;
  const timers = new NativeMap();
  const microtasks = new NativeMap();

  function setTimeoutWrapped(callback, delay) {
    if (typeof callback !== "function") throw new NativeTypeError("setTimeout 回调必须是函数");
    const extra = [];
    for (let i = 2; i < arguments.length; i += 1) extra.push(arguments[i]);
    let ms = NativeNumber(delay);
    if (!(ms >= 0)) ms = 0;
    if (ms > 2147483647) ms = 2147483647;
    const id = nextTimerId;
    nextTimerId += 1;
    mapSet(timers, id, { callback: callback, args: extra });
    hostScheduleTimer(id, ms);
    return id;
  }

  function clearTimeoutWrapped(id) {
    const key = NativeNumber(id);
    if (mapHas(timers, key)) mapDelete(timers, key);
    hostCancelTimer(key);
  }

  function queueMicrotaskWrapped(callback) {
    if (typeof callback !== "function") throw new NativeTypeError("queueMicrotask 回调必须是函数");
    const id = nextTimerId;
    nextTimerId += 1;
    mapSet(microtasks, id, callback);
    hostScheduleMicrotask(id);
  }

  function fireTimer(id) {
    const entry = mapGet(timers, id);
    if (!entry) return;
    mapDelete(timers, id);
    try { nativeApply(entry.callback, undefined, entry.args); }
    catch (error) { try { hostLog("定时器回调异常: " + errorMessage(error)); } catch {} }
  }

  function fireMicrotask(id) {
    const callback = mapGet(microtasks, id);
    if (callback === undefined) return;
    mapDelete(microtasks, id);
    try { nativeCall(callback, undefined); }
    catch (error) { try { hostLog("微任务回调异常: " + errorMessage(error)); } catch {} }
  }

  function atobWrapped(value) {
    const r = hostOp("atob", [NativeString(value)]);
    if (!r.ok) throw new NativeError(NativeString(r.e || "无效的 Base64 字符串"));
    return NativeString(r.v);
  }

  function btoaWrapped(value) {
    const r = hostOp("btoa", [NativeString(value)]);
    if (!r.ok) throw new NativeError(NativeString(r.e || "无效的字符"));
    return NativeString(r.v);
  }

  // ---------- 源调用入口与结果回传：宿主不再 then() guest Promise，避免宿主回调流入 guest ----------
  function errorJson(error) {
    try {
      let code = "SOURCE_ERROR";
      let message = "未知错误";
      if (typeof error === "string") {
        message = error;
      } else if (error && typeof error === "object") {
        if (typeof error.code === "string" && error.code) code = error.code;
        if (typeof error.message === "string") message = error.message;
      }
      if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        code = "TIMEOUT";
        message = "源脚本执行超时";
      }
      return NativeJSONStringify({ code: code, message: message });
    } catch {
      return '{"code":"SOURCE_ERROR","message":"未知错误"}';
    }
  }

  function deliver(id, ok, payload) {
    try { hostDeliver(id, ok, payload); } catch {}
  }

  function startGuestCall(id, method, argsJson) {
    let pending;
    try {
      const invoke = globalThis.__invoke;
      if (typeof invoke !== "function") throw new NativeError("源调用入口缺失");
      pending = invoke(NativeString(method), NativeJSONParse(argsJson));
    } catch (error) {
      deliver(id, false, errorJson(error));
      return;
    }
    try {
      pending.then(
        function (value) { deliver(id, true, typeof value === "string" ? value : "null"); },
        function (error) { deliver(id, false, errorJson(error)); }
      );
    } catch (error) {
      deliver(id, false, errorJson(error));
    }
  }

  const hooks = {
    __fireTimer: fireTimer,
    __fireMicrotask: fireMicrotask,
    __deliver: deliver,
    __start: startGuestCall,
    __errorJson: errorJson,
  };

  return {
    console: console,
    fetch: fetch,
    setTimeout: setTimeoutWrapped,
    clearTimeout: clearTimeoutWrapped,
    queueMicrotask: queueMicrotaskWrapped,
    atob: atobWrapped,
    btoa: btoaWrapped,
    URL: URL,
    URLSearchParams: URLSearchParams,
    TextEncoder: TextEncoder,
    TextDecoder: TextDecoder,
    __hooks: hooks,
  };
}

const INVOKE_SHIM =
  "(function () {" +
  "  var invoke = async function (method, args) {" +
  "    if (typeof spider === 'undefined' || !spider) throw new Error('spider 未定义');" +
  "    var fn = spider[method];" +
  "    if (typeof fn !== 'function') throw new Error('缺少方法 ' + method);" +
  "    var result = await fn.apply(spider, args);" +
  "    return JSON.stringify(result === undefined ? null : result);" +
  "  };" +
  "  Object.defineProperty(globalThis, '__invoke', { value: invoke, writable: false, enumerable: false, configurable: false });" +
  "})();";

const PUBLIC_BRIDGE_NAMES = ["console", "fetch", "setTimeout", "clearTimeout", "queueMicrotask", "atob", "btoa", "URL", "URLSearchParams", "TextEncoder", "TextDecoder"];
const HOOK_NAMES = ["__fireTimer", "__fireMicrotask", "__deliver", "__start", "__errorJson"];

function buildContext() {
  const context = vm.createContext({}, {
    name: sourceFile,
    codeGeneration: { strings: false, wasm: false },
  });
  vm.runInContext("Object.defineProperty(globalThis, 'constructor', { value: Object, writable: false, configurable: false });", context);
  const factory = vm.runInContext("(" + createBridge.toString() + ")", context);
  const bridge = factory({
    log: function (line) { try { sendLog(typeof line === "string" ? line : String(line)); } catch {} },
    fetch: rpcFetch,
    op: bridgeOpGuest,
    deliver: deliverGuest,
    dropDecoder: function (token) { try { decoderTable.delete(typeof token === "string" ? token : String(token)); } catch {} },
    scheduleTimer: function (id, delay) { try { scheduleHostTimer(Number(id), Number(delay)); } catch {} },
    cancelTimer: function (id) { try { cancelHostTimer(Number(id)); } catch {} },
    scheduleMicrotask: function (id) { try { scheduleHostMicrotask(Number(id)); } catch {} },
  });
  const hooks = bridge.__hooks;
  for (let i = 0; i < PUBLIC_BRIDGE_NAMES.length; i += 1) {
    const name = PUBLIC_BRIDGE_NAMES[i];
    if (Object.prototype.hasOwnProperty.call(bridge, name)) context[name] = bridge[name];
  }
  for (let i = 0; i < HOOK_NAMES.length; i += 1) {
    const name = HOOK_NAMES[i];
    Object.defineProperty(context, name, { value: hooks[name], writable: false, enumerable: false, configurable: false });
  }
  vm.runInContext(htmlShim, context, { filename: "html-shim.js", timeout: 5000 });
  vm.runInContext(INVOKE_SHIM, context, { timeout: 5000 });
  vm.runInContext(sourceCode, context, { filename: sourceFile, timeout: 5000 });
  return context;
}

function hostStartGuest(id, method, args) {
  const context = activeContext;
  if (!context) return;
  const argsJson = JSON.stringify(Array.isArray(args) ? args : []);
  const script = "__start(" + JSON.stringify(String(id)) + ", " + JSON.stringify(String(method)) + ", " + JSON.stringify(argsJson) + ")";
  vm.runInContext(script, context, { timeout: 5000 });
}

process.on("message", function (message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "boot") {
    if (runtimeReady || activeContext || bootPhase !== "idle") return;
    const beat = Number(message.heartbeatMs);
    if (Number.isFinite(beat) && beat > 0) {
      const nextBeat = Math.max(20, Math.min(600000, Math.floor(beat)));
      if (nextBeat !== heartbeatMs) {
        heartbeatMs = nextBeat;
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        startHeartbeat();
      }
    }
    const cbTimeout = Number(message.callbackTimeoutMs);
    if (Number.isFinite(cbTimeout) && cbTimeout > 0) callbackTimeoutMs = Math.max(50, Math.min(60000, Math.floor(cbTimeout)));
    sourceCode = String(message.code || "");
    sourceFile = String(message.file || "source.js");
    boot();
    return;
  }
  if (message.type === "fetch-result") {
    const pending = pendingFetches.get(message.id);
    if (!pending) return;
    pendingFetches.delete(message.id);
    if (message.ok) pending.resolve(message.result);
    else {
      const error = new Error((message.error && message.error.message) || "网络请求失败");
      error.code = (message.error && message.error.code) || "HTTP_0";
      error.name = (message.error && message.error.name) || "";
      pending.reject(error);
    }
    return;
  }
  if (message.type === "invoke") {
    if (!activeContext) {
      send({ type: "result", id: message.id, error: { message: "源尚未加载", code: "SOURCE_LOAD" } });
      return;
    }
    const callId = message.id;
    pendingInvokes.add(callId);
    callStorage.run(callId, function () {
      try {
        hostStartGuest(callId, message.method, message.args || []);
      } catch (error) {
        pendingInvokes.delete(callId);
        failFetchesForCall(callId, makeCallEndedError());
        send({ type: "result", id: message.id, error: serializeError(error) });
      }
    });
  }
});

function boot() {
  bootPhase = "loading";
  try {
    activeContext = buildContext();
  } catch (error) {
    bootPhase = "failed";
    send({ type: "load-error", error: serializeError(error) });
    return;
  }
  let hasInit = false;
  try {
    hasInit = vm.runInContext("typeof spider !== 'undefined' && spider && typeof spider.init === 'function'", activeContext);
  } catch (error) {
    bootPhase = "failed";
    send({ type: "load-error", error: serializeError(error) });
    return;
  }
  if (!hasInit) {
    bootPhase = "ready";
    runtimeReady = true;
    send({ type: "ready" });
    return;
  }
  callStorage.run("init", function () {
    try {
      hostStartGuest("init", "init", []);
    } catch (error) {
      failFetchesForCall("init", makeCallEndedError());
      bootPhase = "failed";
      send({ type: "load-error", error: serializeError(error) });
    }
  });
}

process.on("unhandledRejection", function (reason) {
  sendLog("未处理的 Promise 拒绝: " + String((reason && reason.message) || reason));
});
process.on("uncaughtException", function (error) {
  if (runtimeReady) send({ type: "crash", error: serializeError(error) });
  else send({ type: "load-error", error: serializeError(error) });
});

startHeartbeat();
