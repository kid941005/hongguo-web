import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import zlib from "node:zlib";
import sm3Fallback from "./sign/sm3.cjs";
import axios from "axios";
import { fail } from "./errors.mjs";
import { createCardMetaStore, mergeCardMetadata, normalizeCoverUrl } from "./card-meta.mjs";
import { createOfficial, dataDir } from "./official.mjs";
import { createDeviceStore } from "./device.mjs";
import { withTimeout, isEpisodeId, isTokenEpisodeId } from "./util.mjs";
import { fetchSeriesWebTokens } from "./webtokens.mjs";
import {
  acquire,
  breakerSeconds,
  breakerState,
  breakerSummary,
  createBreaker,
  releaseProbe,
  reportOk,
  reportReject,
} from "./breaker.mjs";

// ---- vendored 源加载（A1：显式依赖注入 + 导出白名单） ----
// server/vendor/hongguo.cjs 与 drpys 上游逐字节一致，不在这里改源本体；
// 加载点收敛成一处 loadVendor()，避免「谁都能往 vm 里塞东西」。
// 依赖只给真正需要的：node:crypto / node:zlib 与一个关掉代理的 axios 实例。
// 导出只暴露本服务实际调用的成员，新增调用必须先加进 VENDOR_EXPORTS，否则加载即失败。
const VENDOR_FILE = new URL("./vendor/hongguo.cjs", import.meta.url);
// 本地补丁：不属于上游源本体，追加到同一 vm 作用域内执行（详见 patch 文件头注释）。
// 好处是 vendor 源保持与上游逐字节一致，升级上游时只需替换 hongguo.cjs 这一个文件。
const VENDOR_PATCHES = [
  new URL("./vendor/hongguo.series.patch.js", import.meta.url),
  new URL("./vendor/hongguo.cenc.patch.js", import.meta.url),
];

// 运行期最小补丁：不属于上游源本体，也不改 vendor 文件（保持其字节/哈希不变）。
// 仅覆盖四个内部函数，见补丁内注释。
const VENDOR_RUNTIME_PATCH = String.raw`
// ---- 运行时最小补丁（P2-06/07/08）----
// 不改 vendor 源文件本体，在 vm 同一作用域内覆盖 4 个内部函数：
//   markChannel      通道诊断只记分类，不再保存含签名 URL/token 的原始错误
//   tabVideoModelOnce / modelForVideo  仅接受 key 与请求 vid 一致且结构合法的模型
//   remoteRange      强制 206+Content-Range 校验；200 回退改为有上限的流式前缀读取并在够数后主动 destroy
var __HG_RANGE_MAX_BYTES = 16 * 1024 * 1024;

function __hgErrCategory(message) {
  var text = String(message || '');
  if (/101000|不存在|无效|404|下架|not found/i.test(text)) return 'not_found';
  if (/风控|HTTP 40[13]|HTTP 429|限流|冷却/.test(text)) return 'rate_limited';
  if (/空响应|video_model|video_tab|device_register|web 播放|错误码|缺少条目|没有 video_model|video_list|fallback_api|播放片源/.test(text)) return 'rejected';
  if (/TIMEOUT|ETIMEDOUT|超时|timeout/i.test(text)) return 'timeout';
  if (/EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNABORTED|EPIPE|socket hang up|TLS|Client network socket|getaddrinfo|网络|ENETUNREACH|ECONNREFUSED/.test(text)) return 'network';
  if (/Range|Content-Range|206|媒体|超限|上限|分片|长度/.test(text)) return 'range';
  if (/解析|JSON|格式|结构|字段|没有对应视频|内容为空|视频标识/.test(text)) return 'format';
  if (/HTTP 5\d\d/.test(text)) return 'http_5xx';
  if (/HTTP 4\d\d/.test(text)) return 'http_4xx';
  return 'other';
}

markChannel = function markChannel(name, ok, message) {
    var bucket = channelStats[name];
    if (!bucket) return;
    if (ok) { bucket.ok += 1; bucket.lastOkAt = Date.now(); return; }
    bucket.fail += 1; bucket.lastError = __hgErrCategory(message); bucket.lastErrorAt = Date.now();
};

function __hgPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function __hgEntryMatchesVid(entry, vid) {
    if (!__hgPlainObject(entry)) return false;
    var expected = str(vid);
    var keys = ['video_id', 'vid'];
    for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        if (!Object.prototype.hasOwnProperty.call(entry, key)) continue;
        var value = entry[key];
        if (value === undefined || value === null || value === '') continue;
        if (str(value) !== expected) return false;
    }
    return true;
}

function __hgValidModelShape(model) {
    if (!__hgPlainObject(model)) return false;
    if (model.video_list !== undefined && model.video_list !== null && !Array.isArray(model.video_list) && !__hgPlainObject(model.video_list)) return false;
    if (model.video_meta !== undefined && model.video_meta !== null && !__hgPlainObject(model.video_meta)) return false;
    var list = Array.isArray(model.video_list) ? model.video_list : (__hgPlainObject(model.video_list) ? Object.values(model.video_list) : []);
    var playable = false;
    for (var i = 0; i < list.length; i += 1) {
        var item = list[i];
        if (!__hgPlainObject(item)) continue;
        var main = typeof item.main_url === 'string' && item.main_url.trim().length > 0;
        var backup = typeof item.backup_url === 'string' && item.backup_url.trim().length > 0;
        if (main || backup) { playable = true; break; }
    }
    if (!playable) {
        var fallback = parseFallback(model.fallback_api);
        if (typeof fallback !== 'string' || !/^https?:\/\//i.test(fallback.trim())) return false;
    }
    return true;
}

function __hgParseModel(entry) {
    if (!__hgPlainObject(entry)) return null;
    var model = entry.video_model;
    if (typeof model === 'string') {
        try { model = jsonBody(model); } catch (error) { return null; }
    }
    return __hgPlainObject(model) ? model : null;
}

tabVideoModelOnce = async function tabVideoModelOnce(vid, identity) {
    var device = {
        ...PLAYBACK_DEVICE_PARAMS,
        device_id: identity.device_id, iid: identity.iid,
        video_id: str(vid), video_id_type: '0', device_level: '1',
        need_all_video_definition: '1', need_mp4_align: '0', use_os_player: '0',
        video_platform: '1024', source: '0', from_video_id: '',
    };
    var body = null;
    var khronos = Math.floor(Date.now() / 1000);
    var ticketBase = Date.now();
    var hosts = [PLAYBACK_HOST, PLAYBACK_HOST_ALT];
    var expectedKey = str(vid);
    var lastInvalid = '';
    for (var hi = 0; hi < hosts.length; hi += 1) {
        var host = hosts[hi];
        var query = ''; var url = ''; var requestTicket = ticketBase;
        for (var n = 0; n < 128; n += 1) {
            requestTicket = ticketBase + n;
            query = playbackEncode({ ...device, ts: String(khronos), _rticket: String(requestTicket) });
            url = 'https://' + host + PLAYBACK_TAB_PATH + '?' + query;
            if (branchOf(url, body, khronos) === 0) break;
            if (n === 127) throw new Error('无法生成播放请求签名');
        }
        var headers = {
            'User-Agent': VIDEO_UA, Accept: 'application/json; charset=utf-8,application/x-protobuf',
            'x-ss-req-ticket': String(requestTicket), 'sdk-version': '2', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
            'x-gorgon': xGorgon(query, body, khronos, Math.floor(Math.random() * 65536)),
            'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
            'x-helios': helios(khronos), 'x-medusa': buildMedusa(url, body, khronos, device), 'x-tt-dt': '',
        };
        var resp = await axios.get(url, { headers: headers, timeout: 20000, responseType: 'text' });
        var text = typeof resp.data === 'string' ? resp.data : (resp.data == null ? '' : JSON.stringify(resp.data));
        if (resp.status !== 200 || !text.trim()) continue;
        var root = jsonBody(text);
        if (!root) continue;
        var code = Number(root.Code != null ? root.Code : (root.code != null ? root.code : 0));
        if (code !== 0) continue;
        var data = root.data || {};
        var rows = data.video_model_data || data;
        if (!__hgPlainObject(rows)) { lastInvalid = 'video_model 结构无效'; continue; }
        // 只接受 key 与请求 vid 完全一致的条目：不再拿 map 的第一项/任意项顶替。
        if (!Object.prototype.hasOwnProperty.call(rows, expectedKey)) { lastInvalid = 'video_model 缺少对应视频'; continue; }
        var entry = rows[expectedKey];
        if (!__hgPlainObject(entry) || !__hgEntryMatchesVid(entry, expectedKey)) { lastInvalid = 'video_model 视频标识不匹配'; continue; }
        var model = __hgParseModel(entry);
        if (!model || !__hgValidModelShape(model)) { lastInvalid = 'video_model 结构无效'; continue; }
        return model;
    }
    if (lastInvalid) throw new Error(lastInvalid);
    return null;
};

modelForVideo = function modelForVideo(data, vid) {
    var key = str(vid);
    var map = data && data.data;
    if (!__hgPlainObject(map) || !Object.prototype.hasOwnProperty.call(map, key)) throw new Error('video_model 缺少对应视频');
    var entry = map[key];
    if (!__hgPlainObject(entry) || !__hgEntryMatchesVid(entry, key)) throw new Error('video_model 视频标识不匹配');
    var model = __hgParseModel(entry);
    if (!model || !__hgValidModelShape(model)) throw new Error('video_model 结构无效');
    return model;
};

function __hgDestroyBody(body) {
    try { if (body && typeof body.destroy === 'function' && !body.destroyed) body.destroy(); } catch (error) { /* 已中止 */ }
}

function __hgAbortError() {
    var error = new Error('媒体请求已取消');
    error.name = 'AbortError';
    error.code = 'ABORTED';
    return error;
}

function __hgRangeTimeoutError(message) {
    var error = new Error(message || '媒体 Range 读取超时');
    error.name = 'TimeoutError';
    error.code = 'TIMEOUT';
    return error;
}

function __hgIsAbortError(error) {
    if (!error) return false;
    return error.name === 'AbortError' || error.name === 'CanceledError' || error.code === 'ERR_CANCELED' || error.code === 'ABORT_ERR' || error.code === 'ABORTED';
}

function __hgPositiveMs(value, fallback) {
    var number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

function __hgHeader(headers, name) {
    if (!headers || typeof headers !== 'object') return undefined;
    var wanted = String(name).toLowerCase();
    if (typeof headers.get === 'function') {
        try { var got = headers.get(wanted); if (got !== undefined && got !== null) return Array.isArray(got) ? got.join(', ') : got; } catch (error) { /* 回落遍历 */ }
    }
    var keys = Object.keys(headers);
    for (var i = 0; i < keys.length; i += 1) {
        if (keys[i].toLowerCase() !== wanted) continue;
        var value = headers[keys[i]];
        if (Array.isArray(value)) return value.join(', ');
        if (value !== undefined && value !== null) return String(value);
    }
    return undefined;
}

// 严格解析 Content-Length：缺失返回 null，非法返回 NaN。
function __hgHeaderInt(raw) {
    if (raw === undefined || raw === null) return null;
    var text = String(raw).trim();
    if (!/^\d+$/.test(text)) return NaN;
    var value = Number(text);
    return Number.isSafeInteger(value) ? value : NaN;
}

// 只读取响应体的前 wanted 字节；够数立刻摘除监听并 destroy，剩余响应不再进入内存。
// strict=true（206）时响应体必须恰好 wanted 字节；false（200 回退）时允许更长但只读 wanted。
// options.signal 取消时 destroy 响应体并抛 AbortError；空闲超时/整体超时会 destroy 响应体并抛 TimeoutError。
function __hgReadPrefix(body, wanted, strict, options) {
    options = options || {};
    var signal = options.signal || null;
    return new Promise(function (resolve, reject) {
        var binary = null;
        if (Buffer.isBuffer(body)) binary = body;
        else if (body instanceof ArrayBuffer) binary = Buffer.from(new Uint8Array(body));
        else if (ArrayBuffer.isView(body)) binary = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        if (binary) {
            if (signal && signal.aborted) { reject(__hgAbortError()); return; }
            if (strict && binary.length !== wanted) { reject(new Error('媒体 Range 长度异常')); return; }
            if (binary.length < wanted) { reject(new Error('媒体 Range 响应不完整')); return; }
            resolve(Buffer.from(binary.subarray(0, wanted)));
            return;
        }
        if (!body || typeof body.on !== 'function') { reject(new Error('媒体 Range 响应体异常')); return; }
        if (signal && signal.aborted) { __hgDestroyBody(body); reject(__hgAbortError()); return; }
        var chunks = []; var got = 0; var done = false;
        var noop = function () {};
        var idleMs = __hgPositiveMs(options.idleTimeoutMs, 20000);
        var totalMs = __hgPositiveMs(options.timeoutMs, 300000);
        var idleTimer = null; var totalTimer = null;
        var clearTimers = function () {
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
            if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
        };
        var onAbort = function () { finish(__hgAbortError()); };
        var armIdle = function () {
            if (done) return;
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(function () { finish(__hgRangeTimeoutError('媒体 Range 响应体读取超时')); }, idleMs);
            if (idleTimer.unref) idleTimer.unref();
        };
        var finish = function (error, data) {
            if (done) return;
            done = true;
            clearTimers();
            if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (e) { /* 已移除 */ } }
            body.removeListener('data', onData);
            body.removeListener('end', onEnd);
            body.removeListener('close', onClose);
            body.removeListener('error', onError);
            body.on('error', noop);
            if (error) { __hgDestroyBody(body); reject(error); return; }
            __hgDestroyBody(body);
            resolve(data);
        };
        var onData = function (chunk) {
            if (done) return;
            var buf;
            try {
                if (Buffer.isBuffer(chunk)) buf = chunk;
                else if (ArrayBuffer.isView(chunk)) buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                else buf = Buffer.from(String(chunk));
            } catch (error) { finish(new Error('媒体 Range 响应体异常')); return; }
            if (!buf.length) return;
            armIdle();
            var room = wanted - got;
            if (buf.length > room) {
                if (strict) { finish(new Error('媒体 Range 长度异常')); return; }
                // 只复制所需前缀，避免把超大 chunk 整体留在内存里。
                chunks.push(Buffer.from(buf.subarray(0, room)));
                got += room;
                finish(null, Buffer.concat(chunks, wanted));
                return;
            }
            chunks.push(buf);
            got += buf.length;
            if (got === wanted) finish(null, Buffer.concat(chunks, wanted));
        };
        var onEnd = function () {
            if (done) return;
            if (got === wanted) finish(null, Buffer.concat(chunks, wanted));
            else finish(new Error('媒体 Range 响应不完整'));
        };
        var onClose = function () {
            if (done) return;
            if (got === wanted) finish(null, Buffer.concat(chunks, wanted));
            else finish(new Error('媒体 Range 响应不完整'));
        };
        var onError = function (error) {
            if ((signal && signal.aborted) || __hgIsAbortError(error)) { finish(__hgAbortError()); return; }
            finish(new Error('媒体 Range 响应读取失败'));
        };
        if (body.errored) { finish(new Error('媒体 Range 响应读取失败')); return; }
        body.on('data', onData);
        body.on('end', onEnd);
        body.on('close', onClose);
        body.on('error', onError);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        armIdle();
        totalTimer = setTimeout(function () { finish(__hgRangeTimeoutError('媒体 Range 响应体读取超时')); }, totalMs);
        if (totalTimer.unref) totalTimer.unref();
    });
}

remoteRange = async function remoteRange(stream, start, end, options) {
    options = options || {};
    var signal = options.signal || null;
    if (signal && signal.aborted) throw __hgAbortError();
    if (!stream || typeof stream !== 'object' || typeof stream.url !== 'string' || !stream.url) throw new Error('媒体 Range 请求参数无效');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new Error('媒体 Range 参数非法');
    var expected = end - start + 1;
    if (!Number.isSafeInteger(expected) || expected <= 0 || expected > __HG_RANGE_MAX_BYTES) throw new Error('媒体 Range 请求超限');
    var resp;
    try {
        resp = await axios(stream.url, {
            headers: { 'User-Agent': stream.ua || VIDEO_UA, Referer: stream.referer || 'https://novel.snssdk.com/', Range: 'bytes=' + start + '-' + end },
            timeout: __hgPositiveMs(options.requestTimeoutMs, 30000), signal: signal || undefined,
            responseType: 'stream', maxContentLength: -1, maxBodyLength: -1,
            validateStatus: function () { return true; },
        });
    } catch (error) {
        if ((signal && signal.aborted) || __hgIsAbortError(error)) throw __hgAbortError();
        throw new Error('媒体 Range 请求失败');
    }
    if (!resp || typeof resp !== 'object') throw new Error('媒体 Range 响应异常');
    if (signal && signal.aborted) { __hgDestroyBody(resp.data); throw __hgAbortError(); }
    var status = Number(resp.status);
    var headers = resp.headers;
    if (status === 206) {
        var crRaw = __hgHeader(headers, 'content-range');
        var match = typeof crRaw === 'string' ? crRaw.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i) : null;
        if (!match) { __hgDestroyBody(resp.data); throw new Error('媒体 Range 响应缺少合法 Content-Range'); }
        var crStart = Number(match[1]); var crEnd = Number(match[2]); var total = Number(match[3]);
        if (!Number.isSafeInteger(crStart) || !Number.isSafeInteger(crEnd) || !Number.isSafeInteger(total) || total <= 0 || crEnd < crStart || crEnd >= total || crStart !== start || crEnd !== end) {
            __hgDestroyBody(resp.data);
            throw new Error('媒体 Range 响应范围与请求不一致');
        }
        var clRaw = __hgHeader(headers, 'content-length');
        var cl = __hgHeaderInt(clRaw);
        if (clRaw !== undefined && clRaw !== null && (!Number.isSafeInteger(cl) || cl !== expected)) {
            __hgDestroyBody(resp.data);
            throw new Error('媒体 Range 响应长度与 Content-Range 不一致');
        }
        var data206;
        try { data206 = await __hgReadPrefix(resp.data, expected, true, options); }
        catch (error) { if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error; throw new Error(error && error.message || '媒体 Range 响应读取失败'); }
        return { data: data206, total: total };
    }
    if (status === 200) {
        var need = end + 1;
        if (!Number.isSafeInteger(need) || need <= 0 || need > __HG_RANGE_MAX_BYTES) {
            __hgDestroyBody(resp.data);
            throw new Error('媒体 Range 回退读取超限');
        }
        var lenRaw = __hgHeader(headers, 'content-length');
        var length = __hgHeaderInt(lenRaw);
        if (lenRaw !== undefined && lenRaw !== null && !Number.isSafeInteger(length)) {
            __hgDestroyBody(resp.data);
            throw new Error('媒体 Range 响应长度非法');
        }
        if (Number.isSafeInteger(length) && length < need) {
            __hgDestroyBody(resp.data);
            throw new Error('媒体 Range 响应范围不足');
        }
        var prefix;
        try { prefix = await __hgReadPrefix(resp.data, need, false, options); }
        catch (error) { if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error; throw new Error(error && error.message || '媒体 Range 响应读取失败'); }
        return { data: prefix.subarray(start, end + 1), total: Number.isSafeInteger(length) ? length : 0 };
    }
    __hgDestroyBody(resp.data);
    throw new Error('媒体 Range 响应状态异常: HTTP ' + (Number.isFinite(status) ? status : 'invalid'));
};
`;


const VENDOR_EXPORTS = [
  "categoryPage",
  "categoryData",
  "itemToCard",
  "appSearchPage",
  "appSeriesSeasons",
  "appSeriesEpisodes",
  "appSeriesDetail",
  "appSeriesDirectory",
  "APP_DEVICE",
  "websiteSearch",
  "routerData",
  "resolveStream",
  "webPlayStream",
  "webSeriesVidList",
  "prepareHeader",
  "remoteRange",
  "decryptPartial",
  "streamCache",
  "videoInfoCache",
  "pageCache",
  "appSearchCache",
  "webSearchCache",
  "rankPageRich",
  "rankPayload",
  "rule",
  "CATEGORIES",
  "CATEGORY_CONFIG",
  "FILTERS",
  "channelStats",
  "registerPlaybackDevice",
  "deriveContentKey",
  "cencInspect",
];

export function loadVendor() {
  const source = fs.readFileSync(VENDOR_FILE, "utf8");
  const patchSource = VENDOR_PATCHES.map((file) => fs.readFileSync(file, "utf8")).join("\n");
  const context = vm.createContext({
    require: (name) => {
      if (name === "node:crypto") return crypto;
      if (name === "node:zlib") return zlib;
      throw new Error("Unsupported module: " + name);
    },
    Buffer,
    URL,
    URLSearchParams,
    // remoteRange 的响应体空闲/整体超时依赖计时器；vm 上下文不会自动注入 Node 全局，需显式传入。
    setTimeout,
    clearTimeout,
    log: () => {},
    sm3Fallback,
    setResult: (value) => value,
    // proxy:false 是关键：宿主机配了 HTTP(S)_PROXY 时 axios 默认会走代理，
    // 上游是字节系 CDN，经代理只会拿到 403 / 空正文，表现成「播放源不可用」。
    axios: axios.create({
      timeout: 30000,
      maxContentLength: 16 * 1024 * 1024,
      maxBodyLength: 1024 * 1024,
      proxy: false,
    }),
  });
  vm.runInContext(
    source + "\n" + patchSource + "\n" + VENDOR_RUNTIME_PATCH + "\nthis.api = {" + VENDOR_EXPORTS.join(", ") + "};",
    context,
    { timeout: 5000 }
  );
  const loaded = context.api || {};
  // 上游文件被替换/改名时立刻失败，而不是等到某个接口调用点抛 "xxx is not a function"。
  const missing = VENDOR_EXPORTS.filter((name) => loaded[name] === undefined);
  if (missing.length) throw new Error("vendor 导出缺失：" + missing.join(", "));
  console.log(
    JSON.stringify({
      event: "vendor_loaded",
      file: "server/vendor/hongguo.cjs",
      bytes: Buffer.byteLength(source),
      sha256_12: crypto.createHash("sha256").update(source).digest("hex").slice(0, 12),
      patch_bytes: Buffer.byteLength(patchSource),
      exports: VENDOR_EXPORTS.length,
    })
  );
  return loaded;
}

const api = loadVendor();
// 自测（server/selftest.mjs）直接复用这一份已加载的 vendor 上下文，不重复起 vm。
export const vendor = api;

// ---- P1：vendor 的 5 个缓存是 vm 独立 realm 里 new Map()，宿主侧 instanceof Map 恒为 false。
// 用 Object.prototype.toString 判 Map，并包一层 get/set 计数 + 容量上限（sweep 只管 TTL/大小）。
const VENDOR_CACHES = [
  ["stream", "streamCache", 300000],
  ["videoInfo", "videoInfoCache", 300000],
  ["page", "pageCache", 180000],
  ["appSearch", "appSearchCache", 300000],
  ["webSearch", "webSearchCache", 120000],
];
const VENDOR_CACHE_MAX = 100;
const VENDOR_CACHE_STATS = new Map();
function isVendorCacheMap(cache) {
  return Object.prototype.toString.call(cache) === "[object Map]";
}
function instrumentVendorCache(name, cache) {
  const stat = { hits: 0, misses: 0, sets: 0, evictions: 0, deletes: 0, clears: 0 };
  VENDOR_CACHE_STATS.set(name, stat);
  const rawGet = cache.get.bind(cache);
  const rawSet = cache.set.bind(cache);
  const rawDelete = cache.delete.bind(cache);
  const rawClear = cache.clear.bind(cache);
  const rawKeys = cache.keys.bind(cache);
  cache.get = function (key) {
    const value = rawGet(key);
    if (value === undefined) stat.misses += 1; else stat.hits += 1;
    return value;
  };
  cache.set = function (key, value) {
    rawSet(key, value);
    stat.sets += 1;
    while (cache.size > VENDOR_CACHE_MAX) {
      const oldest = rawKeys().next().value;
      if (oldest === undefined) break;
      rawDelete(oldest);
      stat.evictions += 1;
    }
    return cache;
  };
  cache.delete = function (key) {
    const deleted = rawDelete(key);
    if (deleted) stat.deletes += 1;
    return deleted;
  };
  cache.clear = function () {
    rawClear();
    stat.clears += 1;
  };
}
for (const [name, key] of VENDOR_CACHES) {
  const cache = api[key];
  if (isVendorCacheMap(cache)) instrumentVendorCache(name, cache);
}

// CENC 能力守卫（provider 层错误码映射）：把 cencInspect 的“不支持”结论翻译成本服务的业务码
// CENC_UNSUPPORTED（见 errors.mjs，502）。供官方通道与自测复用；文案与 vendor 补丁保持一致。
const CENC_UNSUPPORTED_MESSAGE = "该剧加密格式暂不支持，请切换其他源";
export function assertCencSupported(buffer) {
  const info = api.cencInspect(buffer);
  if (!info.supported) throw fail("CENC_UNSUPPORTED", CENC_UNSUPPORTED_MESSAGE);
  return info;
}
// 官方播放模型（多档 HEVC）：设备身份注册与内容密钥派生都复用 vendor 里已验证的实现。
const devices = createDeviceStore({
  file: path.join(dataDir(), "device.json"),
  envId: process.env.HONGGUO_DEVICE_ID,
  envIid: process.env.HONGGUO_INSTALL_ID,
  register: () => api.registerPlaybackDevice(),
});
const cardMeta = createCardMetaStore({ file: path.join(dataDir(), "card-meta.json") });

const official = createOfficial({
  devices,
  register: () => api.registerPlaybackDevice(),
  deriveContentKey: (value) => api.deriveContentKey(value),
});
// ---- App 签名通道的设备身份（风控绕行） ----
// 上游网关对「签名请求」的风控是静默的：设备身份被判定为批量/公开身份时，
// 直接回 HTTP 200 + 0 字节正文（既不是 4xx，也没有业务错误码），
// 于是 appSearchPage 只能报 "App search failed: 200"。
// 公开 GPL 源里写死的 device_id/iid 早已人人可用、被批量拉黑，
// 必须向 device_register 领一对新身份；同一身份用久了也会失效，故设 TTL + 空正文时换新。
// 身份仓库与播放通道共用同一个 store，轮换节流、持久化、env 钉死都由 device.mjs 负责。
const APP_IDENTITY_MAX_AGE = 6 * 60 * 60 * 1000;
const APP_EMPTY_BODY = /App search failed: 200\b/;

// vendor 的 appSearchParams 每次调用都会展开 APP_DEVICE，所以每次搜索前把身份写进去。
function useAppIdentity(identity) {
  api.APP_DEVICE.device_id = String(identity.device_id);
  api.APP_DEVICE.iid = String(identity.iid);
}

async function appSearch(keyword, page) {
  useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
  try {
    return await api.appSearchPage(keyword, 11, page, 20);
  } catch (error) {
    if (!APP_EMPTY_BODY.test(String(error && error.message))) throw error;
    // 空正文 = 身份被风控：换一对身份重试一次，仍空就把错误抛给上层走别的通道。
    const result = await devices.rotate("search-risk");
    if (result.rotated && result.identity) useAppIdentity(result.identity);
    else useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
    return api.appSearchPage(keyword, 11, page, 20);
  }
}


// ---- 官方季表：多季剧的季列表（seriesSeasons 通道） ----
// 与 App 搜索共用同一设备身份；身份被风控（200 空正文）时同样换身份重试一次。
// 上游 plan/v 一次可返回整部剧的全部季（实测 1–6 季，含「待上线」季），
// 故这里加重结果缓存，避免每次打开详情都打一次签名接口。
const SERIES_TTL = 10 * 60 * 1000;
// 单季剧/非系列作品会被上游明确拒绝（SERIES_REJECTED），这类结论短期不会变；
// 缓存一个较短 TTL 的空结果，避免每次打开详情都白打一次签名接口（占多数剧集）。
const SERIES_NEGATIVE_TTL = 5 * 60 * 1000;
const SERIES_NEGATIVE_CODES = /SERIES_REJECTED|INVALID_SERIES_ID|INVALID_SERIES_CURSOR/;
const seriesCache = new Map();
const seriesPending = new Map();

async function seriesSeasons(rawId) {
  const id = String(rawId == null ? "" : rawId).replace(/^hongguo:/, "");
  if (!/^[1-9]\d{9,29}$/.test(id)) throw fail("BAD_INPUT", "剧集 id 无效");
  const cached = seriesCache.get(id);
  if (cached && Date.now() - cached.at < (cached.ttl || SERIES_TTL)) return cached.value;
  if (seriesPending.has(id)) return seriesPending.get(id);
  const task = (async () => {
    useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
    let list;
    try {
      ({ list } = await api.appSeriesSeasons(id));
    } catch (error) {
      const message = String((error && error.message) || "");
      if (!APP_EMPTY_BODY.test(message)) {
        if (SERIES_NEGATIVE_CODES.test(message)) {
          seriesCache.set(id, { at: Date.now(), value: [], ttl: SERIES_NEGATIVE_TTL });
          while (seriesCache.size > 200) seriesCache.delete(seriesCache.keys().next().value);
        }
        throw error;
      }
      const result = await devices.rotate("series-risk");
      if (result.rotated && result.identity) useAppIdentity(result.identity);
      else useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
      ({ list } = await api.appSeriesSeasons(id));
    }
    const value = Array.isArray(list) ? list : [];
    seriesCache.set(id, { at: Date.now(), value });
    while (seriesCache.size > 200) seriesCache.delete(seriesCache.keys().next().value);
    return value;
  })().finally(() => seriesPending.delete(id));
  seriesPending.set(id, task);
  return task;
}

// ---- 官方 App：短剧「全量分集列表」 ----
// 官网 SSR 只给 accessible_episode_cnt 集（实测 3 集，且分集 id 是 v1_ token，
// 官方播放接口不认）；App 的 video_tab/multi_video_detail 通道才给全量分集，
// 且每集是官方播放接口唯一接受的「数字 vid」。
// 与 App 搜索/季表共用同一设备身份；空正文（风控）时同样换身份重试一次。
const EPISODE_TTL = 10 * 60 * 1000;
const EPISODE_NEGATIVE_TTL = 5 * 60 * 1000;
const EPISODE_NEGATIVE_CODES = /EPISODE_REJECTED|EPISODE_EMPTY|EPISODE_INDEX_GAP|INVALID_SERIES_ID/;
const episodeCache = new Map();
const episodePending = new Map();

// 把 App 返回的分集行归一成服务内部的分集结构；格式异常一律抛「分集数据异常」。
export function toEpisodeList(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const episodes = list.map((row, position) => {
    const id = String((row && (row.vid ?? row.id)) || "");
    const number = Number(row && row.index) > 0 ? Number(row.index) : position + 1;
    return {
      id,
      title: `第 ${number} 集`,
      number,
      duration: Number((row && row.duration) || 0) || 0,
    };
  });
  if (!episodes.length) throw new Error("分集数据异常");
  if (episodes.some((e) => !isEpisodeId(e.id))) throw new Error("分集数据异常");
  if (new Set(episodes.map((e) => e.id)).size !== episodes.length) throw new Error("分集数据异常");
  return episodes;
}

async function seriesEpisodes(rawId) {
  const id = String(rawId == null ? "" : rawId).replace(/^hongguo:/, "");
  if (!/^[1-9]\d{9,29}$/.test(id)) throw fail("BAD_INPUT", "剧集 id 无效");
  const cached = episodeCache.get(id);
  if (cached && Date.now() - cached.at < (cached.ttl || EPISODE_TTL)) return cached.value;
  if (episodePending.has(id)) return episodePending.get(id);
  const task = (async () => {
    useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
    let result;
    try {
      result = await api.appSeriesEpisodes(id);
    } catch (error) {
      const message = String((error && error.message) || "");
      if (!APP_EMPTY_BODY.test(message)) {
        if (EPISODE_NEGATIVE_CODES.test(message)) {
          episodeCache.set(id, { at: Date.now(), value: null, ttl: EPISODE_NEGATIVE_TTL });
          while (episodeCache.size > 200) episodeCache.delete(episodeCache.keys().next().value);
        }
        throw error;
      }
      // 空正文 = 身份被风控：换一对身份重试一次。
      const rotated = await devices.rotate("episode-risk");
      if (rotated.rotated && rotated.identity) useAppIdentity(rotated.identity);
      else useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
      result = await api.appSeriesEpisodes(id);
    }
    const value = {
      ...result,
      episodes: toEpisodeList(result && result.episodes),
    };
    episodeCache.set(id, { at: Date.now(), value });
    while (episodeCache.size > 200) episodeCache.delete(episodeCache.keys().next().value);
    return value;
  })().finally(() => episodePending.delete(id));
  episodePending.set(id, task);
  return task;
}

// ---- 官网 web 通道（360P 明文 mp4）的分集 token 对齐 ----
// 官网 fallback-play-info 只认 v1_ token 分集 id；App 通道给的是数字 vid，
// 两者不是同一个 id 体系。官网 SSR 的 vid_list 与 App 分集列表同序（第 1 集起），
// 据此把 token 对齐记下来：官方通道失效时，这些集仍能退到 360P 兼容线路。
const WEB_TOKEN_TTL = 30 * 60 * 1000;
const webTokens = new Map(); // 数字 vid -> { token, at }

function rememberWebTokens(tokens, episodes) {
  const list = Array.isArray(tokens) ? tokens : [];
  const rows = Array.isArray(episodes) ? episodes : [];
  const limit = Math.min(list.length, rows.length);
  for (let index = 0; index < limit; index += 1) {
    const vid = String((rows[index] && rows[index].id) || "");
    const token = String(list[index] || "");
    if (!vid || !token) continue;
    webTokens.set(vid, { token, at: Date.now() });
  }
  while (webTokens.size > 2000) webTokens.delete(webTokens.keys().next().value);
}

function webTokenFor(vid) {
  const key = String(vid == null ? "" : vid);
  const hit = webTokens.get(key);
  if (!hit) return "";
  if (Date.now() - hit.at > WEB_TOKEN_TTL) {
    webTokens.delete(key);
    return "";
  }
  return hit.token;
}
// ---- 官网公开播放 id 映射（2026-12）----
// 官网 fallback-play-info 只认不透明的 v1_ item_id（传纯数字 vid 一律 400 public_fallback_unavailable）。
// 官网详情页只公开前 accessible_episode_cnt 集（实测 5 集）的 v1_ id，因此这里按「纯数字分集 id -> v1 id」
// 建缓存，让前几集优先走官网 360P 明文通道；第 6 集起官网不公开，仍回落到 App/官方通道。
const WEB_EP_TTL = 30 * 60 * 1000;
const webEpisodeIds = new Map(); // 纯数字分集 id -> { vid, seriesId, number, at }
const webSeriesCache = new Map(); // seriesId -> { vidList, at }
async function rememberWebEpisodes(seriesId, episodes) {
  try {
    const key = String(seriesId);
    let rec = webSeriesCache.get(key);
    if (!rec || Date.now() - rec.at > WEB_EP_TTL) {
      const info = await api.webSeriesVidList(key);
      rec = { vidList: info.vidList, at: Date.now() };
      webSeriesCache.set(key, rec);
      while (webSeriesCache.size > 200) webSeriesCache.delete(webSeriesCache.keys().next().value);
    }
    rec.vidList.forEach((vid, index) => {
      const ep = episodes[index];
      if (ep && ep.id) webEpisodeIds.set(String(ep.id), { vid, seriesId: key, number: index + 1, at: Date.now() });
    });
    while (webEpisodeIds.size > 1000) webEpisodeIds.delete(webEpisodeIds.keys().next().value);
    return rec.vidList.length;
  } catch {
    return 0;
  }
}
async function webStreamForEpisode(id) {
  const rec = webEpisodeIds.get(String(id));
  if (!rec || !rec.vid) return null;
  try {
    const stream = await api.webPlayStream(rec.vid);
    stream.channel = stream.channel || "web";
    const prepared = await api.prepareHeader(stream);
    return { stream, prepared };
  } catch {
    // 映射里的 v1 id 可能已随官网改版失效：重取该剧前 N 集再试一次，仍失败则交回原通道。
    try {
      const info = await api.webSeriesVidList(rec.seriesId);
      webSeriesCache.set(rec.seriesId, { vidList: info.vidList, at: Date.now() });
      const vid = info.vidList[(rec.number || 1) - 1];
      if (!vid) return null;
      const stream = await api.webPlayStream(vid);
      stream.channel = stream.channel || "web";
      const prepared = await api.prepareHeader(stream);
      webEpisodeIds.set(String(id), { vid, seriesId: rec.seriesId, number: rec.number, at: Date.now() });
      return { stream, prepared };
    } catch {
      return null;
    }
  }
}

// ---- App 完整分集列表（官网匿名态只公开前 5 集后，改读 App 签名 video_detail） ----
// 官网 /detail 的 vid_list 2026-11 起只剩 accessible_episode_cnt 条（实测 5 条）且 ID 是不透明的
// v1_ 字符串；App 的 /novel/player/video_detail/v1/ 仍返回完整分集（纯数字 vid），
// 因此详情以 App 通道优先，官网仅作兜底。设备身份与 App 搜索/季表共用，空正文时轮换一次。
const APP_DETAIL_EMPTY = /App detail failed: 200\b/;
const DETAIL_TTL = 10 * 60 * 1000;
const detailCache = new Map();
const detailPending = new Map();
async function appSeriesDetail(rawId) {
  const id = String(rawId == null ? "" : rawId).replace(/^hongguo:/, "");
  if (!/^[1-9]\d{9,29}$/.test(id)) throw fail("BAD_INPUT", "剧集 id 无效");
  const cached = detailCache.get(id);
  if (cached && Date.now() - cached.at < DETAIL_TTL) return cached.value;
  if (detailPending.has(id)) return detailPending.get(id);
  const task = (async () => {
    useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
    const identity = () => ({ ...api.APP_DEVICE, cdid: crypto.randomUUID() });
    let value;
    // 刚注册/轮换的匿名身份偶尔仍被视频接口判为空正文，等一小会儿再换身份重试；
    // 直接回落官网会只剩前几集，所以这里多给最多 3 次机会（退避 250ms / 600ms）。
    for (let attempt = 0; ; attempt += 1) {
      try {
        value = await api.appSeriesDetail(id, identity());
        break;
      } catch (error) {
        if (!APP_DETAIL_EMPTY.test(String((error && error.message) || "")) || attempt >= 2) throw error;
        const result = await devices.rotate("detail-risk");
        if (result.rotated && result.identity) useAppIdentity(result.identity);
        else useAppIdentity(await devices.get({ maxAgeMs: APP_IDENTITY_MAX_AGE }));
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 250 : 600));
      }
    }
    detailCache.set(id, { at: Date.now(), value });
    while (detailCache.size > 200) detailCache.delete(detailCache.keys().next().value);
    return value;
  })().finally(() => detailPending.delete(id));
  detailPending.set(id, task);
  return task;
}

// App 浏览态完整分集目录（上游 hongguoTV 0.16.30 的 directoryEpisodes）：
// video_detail/v1 对新匿名身份返回 200 空正文时，用普通浏览签名接口拿完整纯数字分集。
const directoryCache = new Map();
async function appSeriesDirectory(rawId) {
  const id = String(rawId == null ? "" : rawId).replace(/^hongguo:/, "");
  if (!/^[1-9]\d{9,29}$/.test(id)) throw fail("BAD_INPUT", "剧集 id 无效");
  const cached = directoryCache.get(id);
  if (cached && Date.now() - cached.at < DETAIL_TTL) return cached.ids;
  const ids = await api.appSeriesDirectory(id);
  directoryCache.set(id, { at: Date.now(), ids });
  while (directoryCache.size > 300) directoryCache.delete(directoryCache.keys().next().value);
  return ids;
}

const SITE = "https://hongguoduanju.com";
const card = (row) => ({
  id: String(row.url),
  title: String(row.title || "").trim(),
  cover: normalizeCoverUrl(row.img || ""),
  description: row.content || "",
  badge: row.desc || "",
  tags: row.tname || "",
});
const cards = (rows) => {
  const items = Array.from(rows)
    .filter((r) => /^\d+$/.test(String(r.url)) && r.title)
    .map(card);
  // 首页/分类/搜索的卡片是详情缺元数据时唯一可靠的标题、封面和简介来源。
  cardMeta.rememberMany(items);
  return items;
};
// 详情（官网或 App）可能拿不到元数据：用卡片缓存按 id 回填非空字段，并记住新拿到的字段。
function withCardMeta(base) {
  const merged = mergeCardMetadata(base, cardMeta.get(String(base.id || "")));
  if (merged.title || merged.cover) cardMeta.remember(merged);
  return merged;
}

// ---- 推荐页数据源：红果四条榜单（真实评分） ----
const RANK_ROUTES = ["hot-drama", "hot-real-drama", "hot-comic-drama", "hot-ai-drama"];
const RECOMMEND_POOL_PAGES = 5; // 每条榜抓 5 页（每页 20 条）
const RECOMMEND_TTL = 10 * 60 * 1000;
let recommendPool = null;
let recommendPoolAt = 0;
let recommendPoolPending = null;

const rankCard = (row) => ({
  id: String(row.url || ""),
  title: String(row.title || ""),
  cover: normalizeCoverUrl(row.img || ""),
  remarks: row.desc || "",
  description: row.content || "",
  tags: row.tname || "",
  score: Number(row.score) || 0,
  scoreText: row.scoreText || "",
  heat: row.heat || "",
  heatValue: Number(row.heatValue) || 0,
  favorite: row.favorite || "",
  like: row.like || "",
  share: row.share || "",
  scoreCount: row.scoreCount || "",
  statusTags: Array.isArray(row.statusTags) ? row.statusTags : [],
  bang: row.bang || "",
  rank: Number(row.rank) || 0,
});

// ---- 榜单富字段：名次 / 热度 / 评分 / 收藏 / 点赞 / 分享 ----
// vendor 的 rule「一级」对 rank 分类走的是 rankPage（只出基础卡片，热度/名次全丢）。
// 但这些字段本来就在 rankPayload 的原始 rankList 里——官网 SSR 直接给
// rank / heatText / scoreText / favoriteText / likeText / shareText。
// 所以这里绕开 rule，直接读原始 rankList 补齐，前端就能显示真正的「榜」。
const RANK_META = {
  rank_hot: { route: "hot-drama", name: "红果热播榜" },
  rank_human: { route: "hot-real-drama", name: "真人剧热播榜" },
  rank_comic: { route: "hot-comic-drama", name: "漫剧热播榜" },
  rank_ai: { route: "hot-ai-drama", name: "AI剧热播榜" },
};

function firstNumberOf(value) {
  const match = String(value == null ? "" : value).match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : 0;
}

// 「9096万热度」「1.2亿热度」→ 可比较的整数
function heatNumberOf(value) {
  const raw = String(value == null ? "" : value);
  const amount = firstNumberOf(raw);
  if (/亿/.test(raw)) return Math.round(amount * 100000000);
  if (/万/.test(raw)) return Math.round(amount * 10000);
  return Math.round(amount);
}

function rankRichCard(item, meta) {
  const base = api.itemToCard({
    series_id: item?.seriesId || item?.id,
    series_name: item?.title,
    series_cover: item?.cover,
    series_intro: item?.description,
    episode_cnt: item?.episodeCount,
    tags: item?.tags,
  });
  return {
    ...base,
    score: firstNumberOf(item?.scoreText),
    scoreText: String(item?.scoreText || ""),
    heat: String(item?.heatText || item?.primaryMetricText || ""),
    heatValue: heatNumberOf(item?.heatText),
    favorite: String(item?.favoriteText || ""),
    like: String(item?.likeText || ""),
    share: String(item?.shareText || ""),
    scoreCount: String(item?.scoreCountText || ""),
    rank: Number(item?.rank || 0),
    bang: meta.name,
    statusTags: Array.isArray(item?.statusTags) ? item.statusTags : [],
  };
}

async function rankItems(route, page, meta) {
  const payload = await withTimeout(api.rankPayload(route, page), 20000, "榜单页超时");
  const rows = Array.isArray(payload?.rankList) ? payload.rankList : [];
  // rankRichCard 出来还是 vendor 的字段名（url/img/desc），
  // 必须再过一遍 rankCard 变成对外的 id/cover/remarks，否则 catalog 会当成无 id 的条目丢掉。
  const list = rows
    .map((row) => rankCard(rankRichCard(row, meta)))
    .filter((row) => row.id && row.title);
  const pageCount = Number(payload?.pagination?.totalPages) || 0;
  return { items: list, page, pageCount, hasMore: pageCount ? page < pageCount : false };
}

// ---- 热搜词：从四条榜的原始数据里抽 ----
// 上游没有「热搜词榜」这个页面（官网只有 4 个 rank 路由，App 私有接口拿不到），
// 但榜目标签里全是题材词（重生/闪婚/复仇…）。把它们按出现频次排出来，
// 再配上头部剧名，就得到一组可点的热搜入口——体验上等价于热搜榜。
const HOT_WORDS_TTL = 10 * 60 * 1000;
const HOT_WORDS_MAX = 24;
let hotWordsCache = null;
let hotWordsAt = 0;
let hotWordsPending = null;

async function buildHotWords() {
  const tagCounts = new Map();
  const titles = [];
  for (const meta of Object.values(RANK_META)) {
    const payload = await withTimeout(api.rankPayload(meta.route, 1), 20000, "榜单页超时").catch(() => null);
    const rows = Array.isArray(payload?.rankList) ? payload.rankList : [];
    rows.forEach((row) => {
      const title = String(row?.title || "").trim();
      if (title && titles.length < 12) {
        titles.push({ word: title, type: "title", bang: meta.name, heat: String(row?.heatText || "") });
      }
      const tags = Array.isArray(row?.tags) ? row.tags : [];
      tags.forEach((tag) => {
        const key = String(tag || "").trim();
        // 太长的多半是人名或剧名片段（"陈极 · 林琅天"），不是题材词
        if (!key || key.length > 6) return;
        const hit = tagCounts.get(key) || { word: key, type: "tag", count: 0 };
        hit.count += 1;
        tagCounts.set(key, hit);
      });
    });
  }
  const tags = Array.from(tagCounts.values())
    .filter((item) => item.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, HOT_WORDS_MAX - titles.length);
  return [...titles, ...tags].slice(0, HOT_WORDS_MAX);
}

async function getHotWords(limit) {
  const now = Date.now();
  if (hotWordsCache && now - hotWordsAt < HOT_WORDS_TTL) return hotWordsCache.slice(0, limit);
  if (!hotWordsPending) {
    hotWordsPending = buildHotWords()
      .then((words) => {
        hotWordsCache = words;
        hotWordsAt = Date.now();
        return words;
      })
      .catch(() => [])
      .finally(() => {
        hotWordsPending = null;
      });
  }
  const words = await hotWordsPending;
  return words.slice(0, limit);
}

// 并发抓四条榜的全部分页，按 seriesId 去重、按真实评分降序（同分比热度）。
// 单页失败只丢该页，不让整批推荐失败。
async function buildRecommendPool() {
  const jobs = [];
  for (const route of RANK_ROUTES)
    for (let page = 1; page <= RECOMMEND_POOL_PAGES; page += 1) jobs.push([route, page]);
  const rows = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const [route, page] = jobs[cursor++];
      try {
        // 直接读原始 rankList（而不是 rankPageRich）：收藏/点赞/分享只有原始数据里有
        const meta = Object.values(RANK_META).find((entry) => entry.route === route);
        const payload = await withTimeout(api.rankPayload(route, page), 20000, "榜单页超时");
        const list = Array.isArray(payload?.rankList) ? payload.rankList : [];
        for (const item of list) rows.push(rankRichCard(item, meta));
      } catch {
        /* 单页失败/超时忽略 */
      }
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  const seen = new Map();
  for (const row of rows) {
    const key = String(row.url || "");
    if (!key) continue;
    const prev = seen.get(key);
    if (!prev || row.score > prev.score || (row.score === prev.score && row.heatValue > prev.heatValue))
      seen.set(key, row);
  }
  const list = Array.from(seen.values())
    .sort((a, b) => b.score - a.score || b.heatValue - a.heatValue || a.rank - b.rank)
    .map(rankCard);
  if (!list.length) throw new Error("推荐榜单暂不可用");
  cardMeta.rememberMany(list);
  return list;
}

// 分集 id 的形态随上游变过（详见 util.mjs 的 EPISODE_ID_RE）：
//   早期官网 SSR 直接下发纯数字；2026-11 起改发 v<版本>_<base64url> 的 vid token。
// 两种都要放行——2026-11-28 就是因为这里写死 /^\d+$/，所有剧目的详情都抛
// 「分集数据异常」，监控探针连续失败把整个播放通道判成 down。
// 仍然拒绝的：空值、畸形值、重复 id（重复 id 会让播放器出现两集同号）。
export function buildEpisodes(vidList) {
  // 官网 SSR 给的是一串分集 id（2026-11 起是 v1_<base64url> token，之前是纯数字）；
  // 归一与校验统一走 toEpisodeList，和 App 全量分集通道共用同一份口径。
  return toEpisodeList(Array.from(vidList || [], (vid) => ({ vid: String(vid) })));
}

export const provider = {
  async hotWords(limit = 20) {
    const max = Math.min(30, Math.max(1, Math.floor(Number(limit) || 20)));
    return getHotWords(max);
  },
  async home(page = 1) {
    const data = await api.categoryPage("tab=1&sort_type=1", page);
    const pageData =
      data?.loaderData?.category_page || data?.loaderData?.["category_$"];
    if (!Array.isArray(pageData?.recommendList))
      throw new Error("首页数据结构已变化");
    return {
      items: cards(pageData.recommendList.map(api.itemToCard)),
      page,
      // 官网 loaderData 自带真实分页（实测 page=5 时 totalPages=34），交给 catalog 判定 hasMore
      pageCount: Number(pageData?.pagination?.totalPages) || 0,
      classes: api.CATEGORIES.map((entry) => ({
        id: String(entry.type_id),
        name: String(entry.type_name || entry.type_id),
      })),
      filters: api.FILTERS,
    };
  },
  async category(typeId, page = 1, filters = {}) {
    const id = String(typeId || "short");
    // 榜单分类走原始 rankList：名次/热度/评分/收藏/点赞都在里面，
    // 走 rule 的话这些字段会被 rankPage 丢掉，前端就只能看到一列剧名。
    const rankMeta = RANK_META[id];
    if (rankMeta) return rankItems(rankMeta.route, page, rankMeta);
    const config = api.CATEGORY_CONFIG[id] || api.CATEGORY_CONFIG.short;
    if (!config) throw new Error("未知分类");
    if (config.kind === "category") {
      const query = new URLSearchParams(config.query || "");
      for (const [key, value] of Object.entries(filters || {})) {
        if (value === undefined || value === null || value === "") continue;
        query.set(key, String(value));
      }
      const data = await api.categoryPage(query.toString(), page);
      const pageData =
        data?.loaderData?.category_page || data?.loaderData?.["category_$"];
      const rows = pageData?.recommendList || pageData?.categoryData?.recommendList;
      if (!Array.isArray(rows)) throw new Error("分类数据结构已变化");
      const pagination = pageData?.pagination || {};
      const totalPages = Number(pagination.totalPages) || 0;
      return {
        items: cards(rows.map(api.itemToCard)),
        page,
        pageCount: totalPages,
        hasMore: totalPages ? page < totalPages : false,
      };
    }
    const rows = await api.rule["一级"](id, page, {}, filters || {});
    const items = cards(Array.isArray(rows) ? rows : []);
    // 该通道不返回分页信息：pageCount=0 让 catalog 走「满页 + 新 id」规则，禁止用条数猜 hasMore
    return { items, page, pageCount: 0 };
  },
  // 官网 /api/search/result 是搜索页自身的 CSR 数据源：只校验 UA，既不走 App 签名，
  // 也不依赖 SSR（搜索页已被 sdk-glue 反爬壳换成 CSR）。App 签名接口与 SSR 解析降为兜底。
  async search(keyword, page = 1) {
    let webError = null;
    try {
      const result = await api.websiteSearch(keyword, page);
      // 200 + searchList 是权威结果：非空就直接返回，不让别的通道给出不一致答案。
      // 但「官网索引为空」只代表官网没收录——App 目录比官网大，
      // 所以空结果再问一次 App 通道（这正是签名通道存在的价值）。
      if (result.list.length)
        return {
          items: cards(result.list),
          page: result.page || page,
          pageCount: Number(result.totalPages) || 0,
          hasMore: Boolean(result.hasMore),
          total: result.total || 0,
          channel: "web",
        };
    } catch (error) {
      webError = error;
    }
    try {
      const result = await appSearch(keyword, page);
      if (result.list.length)
        return { items: cards(result.list), page, channel: "app" };
    } catch {
      /* App 签名接口被风控时继续走 SSR 兜底 */
    }
    try {
      const data = await api.routerData(
        `${SITE}/search/${encodeURIComponent(keyword)}?page=${page}`
      );
      const pageData =
        data?.loaderData?.["search_(keyword)/page"] ||
        data?.loaderData?.search_page;
      if (Array.isArray(pageData?.searchList))
        return { items: cards(pageData.searchList.map(api.itemToCard)), page, channel: "ssr" };
    } catch {
      /* 搜索页已 CSR 化，SSR 兜底通常不可用 */
    }
    // 搜索失败统一收口成带业务码的上游错误：原始 message 只用于内存内分类，
    // 不进日志、不进响应（webError 可能带签名 URL / token）。
    const errorId = newErrorId();
    const category = classifyUpstreamError((webError && webError.message) || "");
    console.warn(
      JSON.stringify({
        event: "upstream_failure",
        stage: "search",
        errorId,
        category,
      })
    );
    const error = fail("UPSTREAM_ERROR", "红果搜索暂不可用，请稍后重试");
    error.errorId = errorId;
    throw error;
  },
  // 官方季表（多季选择）：失败由调用方按「无季信息」处理，不影响详情主流程。
  seriesSeasons,
  // 官方 App 全量分集（数字 vid）：与详情共用缓存，失败时由调用方回落官网 SSR。
  seriesEpisodes,
  // 这一集能不能走官网 360P 兼容通道（web 端只认 token 分集 id）。
  // 官方通道失效时它就是唯一的兜底；没有就别在清晰度菜单里列死选项。
  hasWebFallback(id) {
    const key = String(id == null ? "" : id);
    if (!/^\d{1,30}$/.test(key)) return true; // 本身就是官网 token 分集 id
    return Boolean(webTokenFor(key));
  },

  // 诊断：旧签名链取址（纯 HTTP，不消耗官方 SDK 的会话配额）。
  // 官方 SDK 通道被上游按 IP 限流时，用它确认是否还有别的出路。
  async debugLegacyFetch(epId, options) {
    if (typeof official.debugLegacyFetch !== "function") {
      throw fail("NOT_IMPLEMENTED", "旧签名链诊断入口不可用");
    }
    return official.debugLegacyFetch(epId, options || {});
  },

  // 官网分集 token 同步：官方 SDK 通道被上游限流时，这是唯一还能播的退路。
  //
  // 官网详情页已经 jsvm 加壳，服务端 curl 拿不到路由数据；只有渲染好的页面里
  // 才有 window._ROUTER_DATA。所以这里借一个开着调试端口的浏览器打开官网详情页
  // 把 vid_list 读出来，再与 App 通道的数字分集列表按序对齐（官网 SSR 与 App
  // 分集同序，都是第 1 集起）。对齐后这些集就能走官网 360P 明文线路。
  async syncWebTokens(seriesId, knownEpisodes) {
    const id = String(seriesId || "").trim();
    if (!/^\d{1,30}$/.test(id)) throw fail("BAD_INPUT", "剧 id 无效");
    const grabbed = await fetchSeriesWebTokens(id);
    // 分集列表用 App 通道（数字 vid）；官网 SSR 现在拿不到，只能走 App。
    const raw = Array.isArray(knownEpisodes) && knownEpisodes.length
      ? knownEpisodes
      : await seriesEpisodes(id);
    // seriesEpisodes() 返回的是 { ...上游结果, episodes: [...] }，不是数组本身。
    // 两种形态都要兼容：只认数组会让这里永远抛 EMPTY，官网 token 也就永远
    // 对不上 —— 官方高清通道一挂，360P 兼容线路也跟着一起没了。
    const episodes = Array.isArray(raw) ? raw : Array.isArray(raw && raw.episodes) ? raw.episodes : [];
    if (!episodes.length) {
      throw fail("EMPTY", "该剧没有分集列表，无法对齐官网 token");
    }
    rememberWebTokens(grabbed.tokens, episodes);
    const usable = grabbed.tokens.filter((token) => {
      const index = grabbed.tokens.indexOf(token);
      const vid = String((episodes[index] || {}).id || "");
      return Boolean(vid && webTokenFor(vid));
    });
    return {
      seriesId: id,
      name: grabbed.name || "",
      tokens: grabbed.tokens.length,
      aligned: usable.length,
      episodes: episodes.length,
    };
  },

  // 详情：官网 SSR 给标题/封面/简介/标签，App 通道给全量分集。
  // 官网 SSR 只暴露 accessible_episode_cnt 集（2026-11 实测 3 集，且分集 id 是
  // v1_ token，官方播放接口不认）；App 通道才有 150 集的数字 vid。两条通道并行取。
  async detail(id) {
    const sid = String(id == null ? "" : id).replace(/^hongguo:/, "");
    if (!/^[1-9]\d{9,29}$/.test(sid)) throw fail("BAD_INPUT", "剧集 id 无效");
    const buildEpisodes = (ids) =>
      Array.from(ids, (vid, index) => ({
        id: String(vid),
        title: `第 ${index + 1} 集`,
        number: index + 1,
      }));
    const checkEpisodes = (episodes) => {
      if (
        !episodes.length ||
        episodes.some((e) => !e.id) ||
        new Set(episodes.map((e) => e.id)).size !== episodes.length
      )
        throw fail("SERVER_ERROR", "分集数据异常");
      return episodes;
    };
    // 官网详情页仍提供标题/封面等元数据（匿名态只剩 3 条不透明 v1_ 预览，不能当分集）。
    // 与 App 浏览态目录并行抓取；任一失败都不影响另一条通道出结果。
    const [directoryResult, seriesResult] = await Promise.allSettled([
      appSeriesDirectory(sid),
      api.routerData(`${SITE}/detail?series_id=${sid}`),
    ]);
    const directoryIds = directoryResult.status === "fulfilled" ? directoryResult.value : null;
    const directoryError = directoryResult.status === "rejected" ? directoryResult.reason : null;
    const series =
      (seriesResult.status === "fulfilled" &&
        seriesResult.value?.loaderData?.detail_page?.seriesDetail) ||
      null;
    const websiteCard = series ? { ...card(api.itemToCard(series)), id: sid } : null;
    if (websiteCard) cardMeta.remember(websiteCard);
    // 集数徽标必须与实际能选到的集数一致：官网写「全150集」但只给 3 集时，
    // 页面就会自相矛盾（用户反馈「剧情数量不对」）。分集不全时如实写「可看 N 集 · 共 M 集」。
    const badgeOf = (episodes, total) => {
      const known = Number(total) || episodes.length;
      if (known > episodes.length) return `可看 ${episodes.length} 集 · 共 ${known} 集`;
      return `全${known}集`;
    };
    // 官网 SSR 的 vid_list 与 App 分集列表同序（都是第 1 集起），据此把官网的 v1_ token
    // 对齐记下来：官方高清通道失效时，这些集仍能退到 360P 兼容线路。
    const alignWebTokens = (episodes) => {
      if (series && Array.isArray(series.vid_list)) rememberWebTokens(series.vid_list, episodes);
    };
    // 第一优先：App 浏览态完整目录（普通签名，不依赖播放设备；返回完整纯数字 id）。
    if (directoryIds && directoryIds.length) {
      const episodes = checkEpisodes(buildEpisodes(directoryIds));
      await rememberWebEpisodes(sid, episodes);
      alignWebTokens(episodes);
      const badge = badgeOf(episodes, series && series.episode_cnt);
      if (websiteCard) return withCardMeta({ ...websiteCard, id: sid, badge, episodes });
      return withCardMeta({
        id: sid,
        title: "",
        cover: "",
        description: "",
        badge,
        tags: "",
        episodes,
      });
    }
    // 第二优先：本地 App 全量分集（video_tab/multi_video_detail，带时长）。
    // 上游目录接口对新匿名身份回空正文时，这条本地通道才是全量分集的来源。
    let appError = null;
    try {
      const local = await seriesEpisodes(sid);
      if (local && Array.isArray(local.episodes) && local.episodes.length) {
        const episodes = checkEpisodes(local.episodes);
        alignWebTokens(episodes);
        await rememberWebEpisodes(sid, episodes);
        const badge = badgeOf(episodes, series && series.episode_cnt);
        const base = websiteCard || {
          id: sid,
          title: local.title || "",
          cover: local.cover || "",
          description: local.intro || local.description || "",
          tags: local.tags || "",
        };
        return withCardMeta({ ...base, id: sid, badge, episodes });
      }
    } catch (error) {
      appError = error;
    }
    // 第三优先：App video_detail（可能给出更完整元数据；新匿名身份常返回 200 空正文）。
    try {
      const appDetail = await appSeriesDetail(sid);
      if (appDetail && Array.isArray(appDetail.episodes) && appDetail.episodes.length) {
        const episodes = checkEpisodes(
          appDetail.episodes.map((ep, index) => ({
            id: String(ep.id),
            title: ep.title || `第 ${index + 1} 集`,
            number: Number(ep.number) || index + 1,
          }))
        );
        await rememberWebEpisodes(sid, episodes);
        alignWebTokens(episodes);
        const total = Number(appDetail.episode_count) || episodes.length;
        return withCardMeta({
          id: sid,
          title: appDetail.title || "",
          cover: appDetail.cover || "",
          description: appDetail.description || "",
          badge: badgeOf(episodes, total),
          tags: "",
          episodes,
        });
      }
    } catch (error) {
      appError = error;
    }
    // 最后兜底：官网匿名 vid_list（通常只剩前几集）。
    const sourceIds = series && Array.isArray(series.vid_list) ? series.vid_list : [];
    if (sourceIds.length) {
      const episodes = checkEpisodes(buildEpisodes(sourceIds));
      if (websiteCard) {
        return withCardMeta({ ...websiteCard, id: sid, badge: badgeOf(episodes, series.episode_cnt), episodes });
      }
      return withCardMeta({
        id: sid,
        title: "",
        cover: "",
        description: "",
        badge: badgeOf(episodes, series.episode_cnt),
        tags: "",
        episodes,
      });
    }
    // 只记录分类与关联 ID；目录/详情接口的原始异常可能带签名 URL，不能拼进响应或日志。
    const detailMessage = String(
      (directoryError && directoryError.message) || (appError && appError.message) || ""
    );
    const errorId = newErrorId();
    const category = classifyUpstreamError(detailMessage);
    console.warn(
      JSON.stringify({
        event: "upstream_failure",
        stage: "detail",
        errorId,
        category,
      })
    );
    const error = fail(
      "SERVER_ERROR",
      `分集数据异常，请稍后重试（错误 ID：${errorId}）`
    );
    error.errorId = errorId;
    throw error;
  },
  async recommendPool() {
    if (recommendPool && Date.now() - recommendPoolAt < RECOMMEND_TTL) return recommendPool;
    if (!recommendPoolPending) {
      recommendPoolPending = buildRecommendPool()
        .then((list) => {
          recommendPool = list;
          recommendPoolAt = Date.now();
          recommendPoolPending = null;
          return list;
        })
        .catch((error) => {
          recommendPoolPending = null;
          throw error;
        });
    }
    return recommendPoolPending;
  },
  // 取流：quality = auto | 1080p | 720p | 540p | 480p | 360p | compat
  // 官方 App 通道优先（真实多档、HEVC + CENC）；失败或显式 compat 时回落官网明文 360P（H.264）。
  async stream(id, { fresh = false, quality = "auto", track = true } = {}) {
    const wanted = String(quality || "auto").toLowerCase();
    // 官方通道失败的原因要在块外用到（回落线路不存在时给出可诊断的报错），
    // 所以声明必须在这个 if 块之外 —— 放块内会在块外访问时抛
    // ReferenceError: officialFailure is not defined，把真实原因盖掉。
    let officialFailure = null;
    if (fresh) {
      api.streamCache.delete(`${id}|auto`);
      api.videoInfoCache.delete(id);
    }
    if (wanted !== "compat") {
      // 熔断器在这里只约束「旧签名链」（每次白等 12s 模型超时），**不再**挡住 SDK 通道：
      // 官方通道唯一还能用的路径是 player 签名 / SDK，SDK 的失败是随机的（会话交换被限流），
      // 熔断期直接失败等于让用户几十秒看不了。
      const legacySkip = acquire(BREAKERS.official) > 0;
      if (legacySkip) METRICS.officialSkipped += 1;
      try {
        const picked = await official.stream(id, wanted, { skipLegacy: legacySkip });
        // CDN 节点降级：上游给同一集分配的 CDN 节点是随机的，其中约 1/6 的节点
        // 签名失效（实测 v5-bd-daily-reading-video 恒回 403，其余节点正常 206）。
        // 主节点 403 时换备用节点重试一次即可救回 —— 比重新解析模型快一个数量级
        // （重新解析要 1.5–3.6s 子进程，且上游对该接口有频率限制）。
        const attempts = [picked.stream];
        if (picked.stream.backupUrl && picked.stream.backupUrl !== picked.stream.url) {
          attempts.push({ ...picked.stream, url: picked.stream.backupUrl });
        }
        let stream = null;
        let prepared = null;
        let lastError = null;
        for (const candidate of attempts) {
          try {
            prepared = await api.prepareHeader(candidate);
            stream = candidate;
            break;
          } catch (error) {
            lastError = error;
            // 只有 CDN 取流被拒才降级；CENC 格式不支持是确定结论，换节点也一样。
            if (error && error.code === "CENC_UNSUPPORTED") break;
            if (!isCdnRejected(error)) break;
          }
        }
        if (!stream) throw lastError || new Error("官方通道取流失败");
        reportOk(BREAKERS.official);
        return {
          total: prepared.total,
          channel: "official",
          quality: picked.tier.key,
          codec: picked.tier.codec,
          chunk: async (start, end, options) =>
            api.decryptPartial(
              (await api.remoteRange(stream, start, end, options)).data,
              start,
              stream.key,
              prepared
            ),
        };
      } catch (error) {
        // 加密方案不支持是“确定的格式结论”，不是上游抖动：直接透出 CENC_UNSUPPORTED（502），
        // 不要静默回落成 360P / 花屏，让用户看到明确文案。
        if (error && error.code === "CENC_UNSUPPORTED") {
          releaseProbe(BREAKERS.official); // 确定结论也要释放半开探测，别让熔断卡在 probe 状态
          throw error;
        }
        // 高清通道失败只降级（360P 兜底通常仍可用），但要按同一套判据喂官方通道熔断。
        const message = String((error && error.message) || error).slice(0, 300);
        const category = classifyUpstreamError(message);
        const errorId = newErrorId();
        METRICS.officialFails += 1;
        METRICS.lastOfficialErrorCategory = category;
        METRICS.lastOfficialErrorId = errorId;
        METRICS.lastOfficialErrorAt = Date.now();
        officialFailure = error;
        console.warn(
          JSON.stringify({
            event: "upstream_failure",
            stage: "official_stream",
            errorId,
            category,
          })
        );
        // 熔断器/通道统计只接收安全分类串，原始 message 仅在本函数内存里判语义。
        // 只有旧签名链的失败才熔断：SDK 失败带 sdkChannel 标记，属瞬态，靠重试与短失败缓存恢复。
        if (isUpstreamRejection(message) && !(error && error.sdkChannel))
          reportReject(BREAKERS.official, "upstream_" + category);
        else releaseProbe(BREAKERS.official);
      }
    }
    const waitCompat = acquire(BREAKERS.compat);
    if (waitCompat) {
      METRICS.cooldownHits += 1;
      throw cooldownError(waitCompat);
    }
    if (track) METRICS.attempts += 1;
    // 官网 web 通道只认 v1_ token 分集 id：数字 vid 必须换成对齐好的 token 才走得通。
    // 拿不到 token 的集（官网只开放前几集）在 web 通道必然 public_fallback_unavailable，
    // 不去试它 —— 这些「必然失败」会把 compat 熔断器拉闸，连有 token 的集也一起受害。
    const webEpisodeId = webTokenFor(id) || (isTokenEpisodeId(id) ? String(id) : "");
    // 只有「自动/指定清晰度」走官方失败回落时才需要这条快速失败闸门：
    // 显式 compat 是调用方明确要求走兼容线路，即使没有官网 token 也要按旧逻辑
    // 尝试 legacy 兼容解析（数字 id 本身可被旧签名链接受）。
    if (wanted !== "compat" && !webEpisodeId) {
      // 没有官网回落线路时，错误必须说清楚「官方高清通道为什么失败」——
      // 但原始异常里可能有上游签名 URL/token，只能按分类映射成固定文案。
      const category = officialFailure ? classifyUpstreamError(officialFailure) : "other";
      const reasons = {
        not_found: "该集暂不可播",
        rate_limited: "上游限流",
        rejected: "上游暂时拒绝请求",
        timeout: "上游超时",
        network: "网络异常",
        range: "上游取流受限",
        format: "上游返回格式异常",
        http_5xx: "上游服务异常",
        http_4xx: "上游请求被拒绝",
      };
      const reason = reasons[category] || "官方高清通道暂时不可用";
      const errorId = newErrorId();
      const failure = fail(
        "UPSTREAM_ERROR",
        "官方高清通道不可用：" + reason + "；请稍后重试，或改用其他数据源"
      );
      failure.errorId = errorId;
      console.warn(
        JSON.stringify({
          event: "upstream_failure",
          stage: "stream_no_web_fallback",
          errorId,
          category,
        })
      );
      throw failure;
    }
    // 上游 CDN 偶发 DNS/TLS 抖动（getaddrinfo EAI_AGAIN、socket hang up 等），
    // 这类错误跟身份/风控无关，立刻重试一次就能救回来，没必要把 502 抛给播放器。
    const resolve = async () => {
      // 前 N 集有官网公开 v1_ 播放 id 时优先走官网明文 360P 通道（最稳的一条链路）。
      const direct = await webStreamForEpisode(id);
      if (direct) return direct;
      // 兼容线路：优先用官网的 v1_ token（webToken 对齐表），没有 token 时用分集 id 本身。
      const stream = await api.resolveStream(webEpisodeId || String(id), "auto");
      const prepared = await api.prepareHeader(stream);
      return { stream, prepared };
    };
    try {
      let resolved;
      try {
        resolved = await resolve();
      } catch (error) {
        if (!isTransientNetworkError(error)) throw error;
        METRICS.retries += 1;
        resolved = await resolve();
      }
      const { stream, prepared } = resolved;
      reportOk(BREAKERS.compat);
      return {
        total: prepared.total,
        channel: stream.channel || "app",
        quality: "compat",
        codec: "h264",
        chunk: async (start, end, options) =>
          api.decryptPartial(
            (await api.remoteRange(stream, start, end, options)).data,
            start,
            stream.key,
            prepared
          ),
      };
    } catch (error) {
      // 加密方案不支持是确定的业务结论，原样保留业务码与安全文案（由 errors.mjs 固定）。
      if (error && error.code === "CENC_UNSUPPORTED") {
        releaseProbe(BREAKERS.compat);
        throw error;
      }
      const message = String((error && error.message) || error).slice(0, 300);
      const category = classifyUpstreamError(message);
      const errorId = newErrorId();
      const rejected = isUpstreamRejection(message);
      console.warn(
        JSON.stringify({
          event: "upstream_failure",
          stage: "compat_stream",
          errorId,
          category,
        })
      );
      if (track) {
        METRICS.failures += 1;
        METRICS.lastErrorCategory = category;
        METRICS.lastErrorCode = rejected ? "UPSTREAM_EMPTY" : "UPSTREAM_ERROR";
        METRICS.lastErrorId = errorId;
        METRICS.lastErrorAt = Date.now();
      }
      if (rejected) {
        if (track) METRICS.empty += 1;
        const opened = reportReject(BREAKERS.compat, "upstream_" + category);
        const wait = breakerSeconds(BREAKERS.compat);
        // 刚拉闸时把「多久后自动重试」写进文案：前端不用再猜，也不用额外接口。
        const tail = opened && wait ? `（${wait} 秒后自动重试）` : "";
        const failure = fail("UPSTREAM_EMPTY", "红果播放源暂不可用，请稍后重试" + tail);
        failure.errorId = errorId;
        throw failure;
      }
      // 网络瞬态不算上游拒绝：清掉探测占位，别让熔断器卡在半开。
      releaseProbe(BREAKERS.compat);
      const failure = fail("UPSTREAM_ERROR", "红果播放源异常，请稍后重试");
      failure.errorId = errorId;
      throw failure;
    }
  },
  // 清晰度清单：给 /api/play 用，失败不抛错（前端只显示 360P 兼容档）。
  // timeoutMs 是首次探测的上限：/api/play 不能为了菜单把起播拖住。
  // 「菜单只剩 auto+compat」的偶发退化，多半是上游 6–8s 才返回、刚好越过首个超时窗口，
  // 所以判定为超时/网络抖动时再等一次，总预算 15s。重试不会重复打上游：
  // official.info 内部按集做了 inflight 合并，第二次只是接着等同一份在途请求。
  //
  // 预算从 6s 提到 10s：官方 SDK 通道是子进程冷启动（实测 1.5–3.6s/次），
  // 且遇到上游会话限流会自己重试一次 —— 6s 窗口会把那次重试直接掐断。
  async quality(id, timeoutMs = 10000) {
    // 熔断只约束旧签名链：官方通道唯一还能用的路径是 SDK，不能被熔断挡住。
    // 这里照常 acquire 拿到「旧链是否该跳过」，但不因它直接返回空档位。
    const legacySkip = acquire(BREAKERS.official) > 0;
    const deadline = Date.now() + 15000;
    let lastError = null;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const left = deadline - Date.now();
        const budget =
          attempt === 0
            ? Math.max(1000, Math.min(timeoutMs, left))
            : Math.max(1000, Math.min(3000, left));
        try {
          const info = await withTimeout(
            official.info(String(id), { skipLegacy: legacySkip }),
            budget,
            "清晰度查询超时"
          );
          reportOk(BREAKERS.official);
          return {
            tiers: info.tiers.map((tier) => ({
              key: tier.key,
              label: tier.label,
              height: tier.height,
              codec: tier.codec,
              size: tier.size,
              bitrate: tier.bitrate,
            })),
            expire: info.expire,
          };
        } catch (error) {
          lastError = error;
          const message = String((error && error.message) || error);
          // 只有超时/网络抖动值得再等一次；被上游拒绝（空响应/风控/错误码）重试也没用。
          if (!isTransientNetworkError(message)) break;
          if (attempt === 0) METRICS.qualityRetries += 1;
          if (deadline - Date.now() < 800) break;
        }
      }
      throw lastError || new Error("清晰度查询失败");
    } catch (error) {
      const message = String((error && error.message) || error).slice(0, 300);
      const category = classifyUpstreamError(message);
      const errorId = newErrorId();
      console.warn(
        JSON.stringify({
          event: "upstream_failure",
          stage: "official_quality",
          errorId,
          category,
        })
      );
      // 与 stream() 同一套判据：被拒绝才熔断，超时/网络抖动只放掉探测；
      // SDK 通道的瞬态失败不熔断（熔断它等于让唯一可用的通道也停摆）。
      if (isUpstreamRejection(message) && !(error && error.sdkChannel))
        reportReject(BREAKERS.official, "upstream_" + category);      else releaseProbe(BREAKERS.official);
      // 该字段会进 /api/play 响应，只能用固定文案 + 可关联的错误 ID。
      return {
        tiers: [],
        expire: 0,
        error: `清晰度查询暂不可用，请稍后重试（错误 ID：${errorId}）`,
        errorId,
        errorCategory: category,
      };
    }
  },
  // 节点/模型失效时清掉这一集的取址缓存，下一次 stream() 会重新走上游取址（A3 首块校验失败时调用）。
  // 只清这一集，不动 pageCache/appSearchCache：那两类与播放地址无关。
  invalidate(id) {
    const key = String(id);
    api.streamCache.delete(`${key}|auto`);
    api.videoInfoCache.delete(key);
    if (typeof official.invalidate === "function") official.invalidate(key);
    METRICS.invalidations += 1;
    METRICS.lastInvalidationAt = Date.now();
    return true;
  },
  // 运维：一次清空 vendor 的四层缓存 + 官方播放模型缓存 + 推荐池。
  // 上游风控/签名变化时，这是排查的第一步：比进容器删文件快一个量级。
  clearCache() {
    const cleared = {};
    for (const [name, cacheName] of VENDOR_CACHES) {
      const cache = api[cacheName];
      if (!isVendorCacheMap(cache)) continue;
      cleared[name] = cache.size;
      cache.clear();
    }
    cleared.series = seriesCache.size;
    seriesCache.clear();
    cleared.official = typeof official.clearCache === "function" ? official.clearCache() : 0;
    cleared.recommend = recommendPool ? recommendPool.length : 0;
    recommendPool = null;
    recommendPoolAt = 0;
    METRICS.cacheClears += 1;
    METRICS.lastCacheClearAt = Date.now();
    return cleared;
  },
  cacheStats() {
    const caches = {};
    for (const [name, cacheName, ttlMs] of VENDOR_CACHES) {
      const cache = api[cacheName];
      if (!isVendorCacheMap(cache)) { caches[name] = { available: false }; continue; }
      const stat = VENDOR_CACHE_STATS.get(name) || {};
      caches[name] = {
        size: cache.size, max: VENDOR_CACHE_MAX, ttlMs,
        hits: stat.hits || 0, misses: stat.misses || 0, sets: stat.sets || 0,
        evictions: stat.evictions || 0, deletes: stat.deletes || 0, clears: stat.clears || 0,
      };
    }
    return {
      caches,
      own: { series: seriesCache.size, webSeries: webSeriesCache.size, webEpisodeIds: webEpisodeIds.size,
        detail: detailCache.size, directory: directoryCache.size },
    };
  },
  metrics() {
    return {
      stream: {
        attempts: METRICS.attempts,
        failures: METRICS.failures,
        empty: METRICS.empty,
        retries: METRICS.retries,
        lastErrorCategory: METRICS.lastErrorCategory,
        lastErrorCode: METRICS.lastErrorCode,
        lastErrorId: METRICS.lastErrorId,
        lastErrorAt: METRICS.lastErrorAt,
        officialFails: METRICS.officialFails,
        lastOfficialErrorCategory: METRICS.lastOfficialErrorCategory,
        lastOfficialErrorId: METRICS.lastOfficialErrorId,
        lastOfficialErrorAt: METRICS.lastOfficialErrorAt,
        invalidations: METRICS.invalidations,
        lastInvalidationAt: METRICS.lastInvalidationAt,
        cacheClears: METRICS.cacheClears,
        lastCacheClearAt: METRICS.lastCacheClearAt,
        cooldownHits: METRICS.cooldownHits,
        officialSkipped: METRICS.officialSkipped,
        qualityRetries: METRICS.qualityRetries,
      },
      // official.stats 由另一模块维护，里面有多处原始 last*Error 文本；这里白名单重建，绝不直接回传。
      official: sanitizeOfficialStats(official.stats),
      breakers: {
        official: publicBreakerSummary(BREAKERS.official),
        compat: publicBreakerSummary(BREAKERS.compat),
      },
      // 兼容旧字段（0.9 之前的 /api/metrics 消费者读 breaker.*），等价于 compat 通道。
      breaker: {
        fails: BREAKERS.compat.fails,
        open: breakerState(BREAKERS.compat) === "open",
        openUntil: BREAKERS.compat.openUntil,
        lastErrorCategory: breakerErrorCategory(BREAKERS.compat.lastError),
      },
      // 通道级计数：web=官网明文通道（主），app=App CENC 通道（回落）
      channels: api.channelStats ? sanitizeChannelStats(api.channelStats) : null,
    };
  },
};

// ---- 上游错误脱敏（P2-06）----
// errorId 只用于服务端日志与客户端响应关联排障，不含任何上游内容。
function newErrorId() {
  return crypto.randomBytes(8).toString("hex");
}

const UPSTREAM_CATEGORIES = new Set([
  "not_found", "rate_limited", "rejected", "timeout", "network", "range", "format",
  "http_5xx", "http_4xx", "other",
]);

// 把任意上游原始异常（含 axios/vendor/官方通道文本）归一成有限分类。
// 仅用于分类计数、脱敏日志和熔断统计，分类结果之外的文本一律不对外。
export function classifyUpstreamError(raw) {
  let text = "";
  if (typeof raw === "string") text = raw;
  else if (raw && typeof raw === "object") {
    const code = typeof raw.code === "string" ? raw.code : "";
    const message = typeof raw.message === "string" ? raw.message : "";
    text = (code + " " + message).trim();
  } else if (raw != null) text = String(raw);
  text = text.slice(0, 4096);
  if (/101000|不存在|下架|not found|HTTP\s+404/i.test(text)) return "not_found";
  if (/风控|HTTP\s+40[13]|HTTP\s+429|限流|冷却/.test(text)) return "rate_limited";
  if (/空响应|video_model|video_tab|device_register|web 播放|错误码|缺少条目|没有 video_model|video_list|fallback_api|播放片源/.test(text)) return "rejected";
  if (/TIMEOUT|ETIMEDOUT|超时|timeout/i.test(text)) return "timeout";
  if (/EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNABORTED|EPIPE|socket hang up|TLS|Client network socket|getaddrinfo|网络|ENETUNREACH|ECONNREFUSED/i.test(text)) return "network";
  if (/Range|Content-Range|206|媒体|超限|上限|分片|长度/.test(text)) return "range";
  if (/解析|JSON|格式|结构|字段|没有对应视频|内容为空|视频标识/.test(text)) return "format";
  if (/HTTP\s+5\d\d/i.test(text)) return "http_5xx";
  if (/HTTP\s+4\d\d/i.test(text)) return "http_4xx";
  return "other";
}

// 熔断器/通道桶里只存 "upstream_<category>"（或 vendor 直接存分类）。
function breakerErrorCategory(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (!text) return "";
  if (UPSTREAM_CATEGORIES.has(text)) return text;
  const tagged = /^upstream_([a-z0-9_]+)$/.exec(text);
  if (tagged && UPSTREAM_CATEGORIES.has(tagged[1])) return tagged[1];
  return classifyUpstreamError(text);
}

// /api/metrics 的 breaker 视图：不直接回传 breakerSummary 里的 lastError 原文。
export function publicBreakerSummary(breaker) {
  const summary = breakerSummary(breaker);
  return {
    state: summary.state,
    fails: summary.fails,
    cooldownMs: summary.cooldownMs,
    openUntil: summary.openUntil,
    retryAfter: summary.retryAfter,
    suppressed: summary.suppressed,
    lastErrorCategory: breakerErrorCategory(summary.lastError),
  };
}

const MASKED_ID_RE = /^[A-Za-z0-9*._-]{1,96}$/;

function sanitizeDeviceStats(value) {
  const safe = {};
  for (const key of ["registers", "rotates", "throttled", "rejected", "invalidFile", "lastRotateAt", "playDeviceAt"]) {
    if (typeof value[key] === "number" && Number.isFinite(value[key])) safe[key] = value[key];
  }
  if (typeof value.pinned === "boolean") safe.pinned = value.pinned;
  const source = typeof value.source === "string" && /^[a-z_-]{1,24}$/i.test(value.source) ? value.source : "unknown";
  safe.source = source;
  for (const key of ["device", "lastRotatedFrom", "playDevice"]) {
    safe[key] = typeof value[key] === "string" && MASKED_ID_RE.test(value[key]) ? value[key] : "";
  }
  safe.lastErrorCategory = typeof value.lastError === "string" && value.lastError
    ? classifyUpstreamError(value.lastError)
    : "";
  return safe;
}

// official.stats 是外部模块的可变对象，含多处原始错误文案（lastError/lastCurrentAppError/...）。
// 只复制安全标量、把 *Error 字符串替换为 *ErrorCategory，并重建嵌套的 device/cooldown。
export function sanitizeOfficialStats(stats) {
  const safe = {};
  if (!stats || typeof stats !== "object") return safe;
  let keys = [];
  try { keys = Object.keys(stats); } catch { return safe; }
  for (const key of keys) {
    let value;
    try { value = stats[key]; } catch { continue; }
    if (/Error$/.test(key)) {
      safe[key + "Category"] = typeof value === "string" && value
        ? classifyUpstreamError(value)
        : "";
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value)) { safe[key] = value; continue; }
    if (typeof value === "boolean") { safe[key] = value; continue; }
    if (key === "cooldown" && value && typeof value === "object") {
      safe.cooldown = {
        active: Boolean(value.active),
        until: typeof value.until === "number" && Number.isFinite(value.until) ? value.until : 0,
      };
      continue;
    }
    if (key === "device" && value && typeof value === "object") {
      safe.device = sanitizeDeviceStats(value);
      continue;
    }
    // 其余字符串/对象不原样出站。
  }
  return safe;
}

// vendor channelStats 的 lastError 在补丁后已是分类串；这里仍白名单重建，防止旧格式原文透出。
export function sanitizeChannelStats(stats) {
  const out = {};
  if (!stats || typeof stats !== "object") return out;
  for (const name of Object.keys(stats)) {
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(name)) continue;
    const bucket = stats[name];
    if (!bucket || typeof bucket !== "object") continue;
    const safe = {};
    for (const key of ["ok", "fail", "lastOkAt", "lastErrorAt"]) {
      if (typeof bucket[key] === "number" && Number.isFinite(bucket[key])) safe[key] = bucket[key];
    }
    safe.lastErrorCategory = typeof bucket.lastError === "string" && bucket.lastError
      ? breakerErrorCategory(bucket.lastError)
      : "";
    out[name] = safe;
  }
  return out;
}

// 上游 CDN 侧的瞬时网络故障：DNS 抖动、连接被断、连接重置、读超时。
// 与「200 空正文」这类身份/风控问题区分开，前者可以立刻重试，后者重试也没用。
const TRANSIENT_NETWORK = /EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|socket hang up|TLS|Client network socket|getaddrinfo|网络|超时/i;

// 上游限流窗口里，SDK 取址会回「playback model unavailable」：
// 会话交换成功但上游不吐 video_model，隔几百毫秒再取一次通常就恢复。
// 它不是网络故障，但同样属于「值得立刻重试」的瞬态（official 层已重试过一次，
// 这里再给一次机会：quality 的预算是 10s + 3s，够跑完一次 SDK 冷启动）。
const TRANSIENT_UPSTREAM_MODEL = /playback model unavailable/i;

function isTransientNetworkError(error) {
  const text = String((error && (error.code ? error.code + " " : "") + ((error && error.message) || error)));
  return TRANSIENT_NETWORK.test(text) || TRANSIENT_UPSTREAM_MODEL.test(text);
}

// CDN 明确拒绝取流（签名失效 / 节点不可用）：换备用节点重试有意义。
// 判据只认「上游回了一个 HTTP 状态码」这一类硬拒绝，不含网络抖动
// （网络抖动是另一个问题，重试同一节点更有意义）。
function isCdnRejected(error) {
  if (!error) return false;
  const status = Number(error.response && error.response.status) || 0;
  if (status === 403 || status === 404 || status === 410) return true;
  const text = String((error && error.message) || error);
  return /status code (403|404|410)|HTTP (403|404|410)|Forbidden/i.test(text);
}

// ---- 上游熔断（B2）：连续被拒后短时不再打上游（实现在 server/breaker.mjs）----
// 两条通道分开计数：官方 App 通道被风控时，官网 360P 明文通道通常还活着，不能一起熔断。
const BREAKERS = { official: createBreaker("official"), compat: createBreaker("compat") };

// 只有「上游在明确拒绝我们」的失败才熔断：空正文、签名失效、风控、403/429。
// DNS 抖动、TLS 断连属于网络瞬态，交给 stream() 里的单次重试，不该拉闸。
const UPSTREAM_REJECT =
  /空响应|video_model|video_tab|device_register|web 播放|风控|冷却中|HTTP 40[13]|HTTP 429/i;

function isUpstreamRejection(message) {
  return UPSTREAM_REJECT.test(String(message || ""));
}

function cooldownError(seconds) {
  const error = fail("UPSTREAM_COOLDOWN", `上游限流，${seconds} 秒后重试`);
  // http 层据此回 Retry-After，前端据此显示倒计时。
  error.retryAfter = seconds;
  return error;
}

const METRICS = {
  attempts: 0, failures: 0, empty: 0, retries: 0,
  // 只保留分类/稳定业务码/关联 ID，不保存原始异常文本（可能含签名 URL、token）。
  lastErrorCategory: "", lastErrorCode: "", lastErrorId: "", lastErrorAt: 0,
  officialFails: 0, lastOfficialErrorCategory: "", lastOfficialErrorId: "", lastOfficialErrorAt: 0,
  // 首块校验失败后清缓存重取的次数（A3）：持续增长说明上游签名/CDN 在频繁变化。
  invalidations: 0, lastInvalidationAt: 0,
  // 手动清缓存次数（A6）：排查上游风控时最常用的运维动作。
  cacheClears: 0, lastCacheClearAt: 0,
  // 熔断命中（B2）：被冷却挡下的请求数；持续增长说明上游在持续拒绝我们。
  cooldownHits: 0,
  // 官方通道因熔断被跳过的次数：这些请求直接走了 360P，没有白等模型超时。
  officialSkipped: 0,
  // 清晰度查询二次等待的次数：增长说明上游经常在 6–8s 才返回（而不是真的不可用）。
  qualityRetries: 0,
};

const CACHE_MAX = 100;
// 由定时器调用，也导出给离线测试直接验证 TTL 与容量上限（不等待 60s）。
export function sweepVendorCaches(now = Date.now()) {
  const removed = {};
  for (const [name, cacheName, ttlMs] of VENDOR_CACHES) {
    const cache = api[cacheName];
    // 上游实现变更时某个缓存可能不存在或不是 Map：跳过而不是让定时器抛异常拖垮进程。
    if (!isVendorCacheMap(cache)) continue;
    let count = 0;
    for (const [key, value] of cache) {
      const time = value && typeof value.time === "number" ? value.time : 0;
      if (now - time > ttlMs) {
        cache.delete(key);
        count += 1;
      }
    }
    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
      count += 1;
    }
    if (count) removed[name] = count;
  }
  return removed;
}
setInterval(() => sweepVendorCaches(), 60000).unref();
