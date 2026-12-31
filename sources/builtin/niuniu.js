/**
 * 牛牛短剧 CatPawOpen Spider (niuniu.js)
 * 旧公开接口 new.tianjinzhitongdaohe.com 已不可达；分类、搜索、详情、播放统一改走
 * 官方 App 内置的穿山甲(CSJ)签名接口，需要 AES-128-ECB + HMAC-SHA256。
 * 本文件内置纯 JS 实现，不依赖 Node crypto / Buffer。
 */
const meta = {
  id: "niuniu",
  name: "牛牛短剧",
  version: "1.1.0",
  description: "牛牛短剧官方接口，支持分类、搜索、详情与直链播放",
  author: "THL adapter",
  type: "video",
  icon: "",
  features: ["search", "categories"],
  updateUrl: "https://raw.githubusercontent.com/kid941005/hongguo-web/main/sources/builtin/niuniu.js"
};

const CSJ_HOST = "https://csj-sp.csjdeveloper.com";
const UA = "okhttp/4.12.0";
const PAGE_SIZE = 24;
const SEARCH_SIZE = 30;
const MAX_PAGE = 50;
const TTL = 30 * 60 * 1000;
const SESSION_TTL = 55 * 60 * 1000;
const states = new Map();

// 旧 screenType 已不可达；以下 10 个分类经 CSJ shortplay/list 实测均有内容。
const CSJ_CATEGORIES = ["现言", "古言", "历史", "都市", "亲情", "玄幻", "热血", "喜剧", "悬疑", "其他剧情"];
// CSJ 业务接口的公共设备参数（与官方 App 实测请求一致）；业务参数与 timestamp 由 csjDetail / csjQuery 追加。
const CSJ_QUERY_BASE = "ac=mobile&os=Android&vod_version=1.10.21.6-tob&os_version=12&clientVersion=v5.2.5" +
  "&uuid=6IDYUSASPQY5BBVACWQW3LLTPV4V7DE26UOCX5TZTVUGX4VUJNXQ01&resolution=1080*2320" +
  "&openudid=82f4175d577a2939&dt=22021211RC&sha1=46121F77CE2FCAD3DBC3B9EC8A24908C1A8AD6D9" +
  "&os_api=31&install_id=1496879012031075&device_brand=Redmi&sdk_version=1.1.3.0" +
  "&package_name=com.niuniu.ztdh.app&siteid=5627189&dev_log_aid=667431&oaid=abec0dfff623201b";
const CSJ_KEYS = {
  login: "dafdb3d2a5c343d6",
  detail: "ce49b18dd4e0a4d8",
  sign: "aceaa47f96b4875d446b2e1d97e03bbb"
};

let accessToken = "";
let accessAt = 0;

const text = (v) => (v === null || v === undefined ? "" : String(v));
const number = (v) => {
  const n = parseInt(v, 10);
  return isNaN(n) ? 0 : n;
};
const cleanText = (v) => text(v).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const failure = (message, code) => Object.assign(new Error(message), { code: code });

/* ---------------- 纯 JS AES-128-ECB / SHA-256 / HMAC ---------------- */
function gmul(a, b) {
  let p = 0;
  let x = a & 0xff;
  let y = b & 0xff;
  for (let i = 0; i < 8; i++) {
    if (y & 1) p ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi) x ^= 0x1b;
    y >>= 1;
  }
  return p & 0xff;
}
function gpow(a, n) {
  let r = 1;
  let x = a & 0xff;
  while (n > 0) {
    if (n & 1) r = gmul(r, x);
    x = gmul(x, x);
    n >>= 1;
  }
  return r;
}
function rotl8(x, n) { return ((x << n) | (x >> (8 - n))) & 0xff; }
const SBOX = (() => {
  const box = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const inv = i === 0 ? 0 : gpow(i, 254);
    box[i] = (inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^ rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63) & 0xff;
  }
  return box;
})();
const INV_SBOX = (() => {
  const box = new Uint8Array(256);
  for (let i = 0; i < 256; i++) box[SBOX[i]] = i;
  return box;
})();

function xtime(a) { return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff; }
function expandKey(keyBytes) {
  const w = new Uint8Array(176);
  for (let i = 0; i < 16; i++) w[i] = keyBytes[i];
  let pos = 16;
  let rcon = 1;
  while (pos < 176) {
    const t0 = w[pos - 4], t1 = w[pos - 3], t2 = w[pos - 2], t3 = w[pos - 1];
    if (pos % 16 === 0) {
      w[pos] = w[pos - 16] ^ SBOX[t1] ^ rcon;
      w[pos + 1] = w[pos - 15] ^ SBOX[t2];
      w[pos + 2] = w[pos - 14] ^ SBOX[t3];
      w[pos + 3] = w[pos - 13] ^ SBOX[t0];
      rcon = xtime(rcon);
    } else {
      w[pos] = w[pos - 16] ^ t0;
      w[pos + 1] = w[pos - 15] ^ t1;
      w[pos + 2] = w[pos - 14] ^ t2;
      w[pos + 3] = w[pos - 13] ^ t3;
    }
    pos += 4;
  }
  return w;
}
function addRoundKey(state, w, round) {
  for (let i = 0; i < 16; i++) state[i] ^= w[round * 16 + i];
}
function subBytes(state, box) {
  for (let i = 0; i < 16; i++) state[i] = box[state[i]];
}
function shiftRows(state) {
  const copy = state.slice();
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) state[r + 4 * c] = copy[r + 4 * ((c + r) % 4)];
  }
}
function invShiftRows(state) {
  const copy = state.slice();
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) state[r + 4 * c] = copy[r + 4 * ((c - r + 4) % 4)];
  }
}
function mixColumns(state) {
  for (let c = 0; c < 4; c++) {
    const a0 = state[4 * c], a1 = state[4 * c + 1], a2 = state[4 * c + 2], a3 = state[4 * c + 3];
    state[4 * c] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
    state[4 * c + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
    state[4 * c + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
    state[4 * c + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
  }
}
function invMixColumns(state) {
  for (let c = 0; c < 4; c++) {
    const a0 = state[4 * c], a1 = state[4 * c + 1], a2 = state[4 * c + 2], a3 = state[4 * c + 3];
    state[4 * c] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
    state[4 * c + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
    state[4 * c + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
    state[4 * c + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
  }
}
function encryptBlock(block, w) {
  const state = block.slice();
  addRoundKey(state, w, 0);
  for (let round = 1; round <= 9; round++) {
    subBytes(state, SBOX);
    shiftRows(state);
    mixColumns(state);
    addRoundKey(state, w, round);
  }
  subBytes(state, SBOX);
  shiftRows(state);
  addRoundKey(state, w, 10);
  return state;
}
function decryptBlock(block, w) {
  const state = block.slice();
  addRoundKey(state, w, 10);
  for (let round = 9; round >= 1; round--) {
    invShiftRows(state);
    subBytes(state, INV_SBOX);
    addRoundKey(state, w, round);
    invMixColumns(state);
  }
  invShiftRows(state);
  subBytes(state, INV_SBOX);
  addRoundKey(state, w, 0);
  return state;
}
function utf8Bytes(str) {
  const out = [];
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c <= 0xdbff) {
      const c2 = s.charCodeAt(++i);
      const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return out;
}
function bytesToUtf8(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 0x80) out += String.fromCharCode(b);
    else if (b < 0xe0) out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[++i] & 0x3f));
    else if (b < 0xf0) out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[++i] & 0x3f) << 6) | (bytes[++i] & 0x3f));
    else {
      const cp = ((b & 0x07) << 18) | ((bytes[++i] & 0x3f) << 12) | ((bytes[++i] & 0x3f) << 6) | (bytes[++i] & 0x3f);
      out += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
    }
  }
  return out;
}
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64_CHARS.charAt(b0 >> 2);
    out += B64_CHARS.charAt(((b0 & 3) << 4) | ((b1 === undefined ? 0 : b1) >> 4));
    out += b1 === undefined ? "=" : B64_CHARS.charAt(((b1 & 15) << 2) | ((b2 === undefined ? 0 : b2) >> 6));
    out += b2 === undefined ? "=" : B64_CHARS.charAt(b2 & 63);
  }
  return out;
}
function base64ToBytes(value) {
  const clean = String(value).replace(/[^A-Za-z0-9+/=]/g, "");
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean.charAt(i);
    if (ch === "=") break;
    const idx = B64_CHARS.indexOf(ch);
    if (idx < 0) continue;
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return out;
}
function aesEncryptBase64(plain, key) {
  const keyBytes = utf8Bytes(key);
  const w = expandKey(keyBytes);
  const input = utf8Bytes(plain);
  const pad = 16 - (input.length % 16);
  for (let i = 0; i < pad; i++) input.push(pad);
  const out = [];
  for (let offset = 0; offset < input.length; offset += 16) {
    const block = encryptBlock(input.slice(offset, offset + 16), w);
    for (let i = 0; i < 16; i++) out.push(block[i]);
  }
  return bytesToBase64(out);
}
function aesDecryptBase64(cipher, key) {
  const keyBytes = utf8Bytes(key);
  const w = expandKey(keyBytes);
  const input = base64ToBytes(cipher);
  const out = [];
  for (let offset = 0; offset < input.length; offset += 16) {
    const block = decryptBlock(Array.prototype.slice.call(input, offset, offset + 16), w);
    for (let i = 0; i < 16; i++) out.push(block[i]);
  }
  const pad = out.length ? out[out.length - 1] : 0;
  if (pad >= 1 && pad <= 16 && pad <= out.length) out.length -= pad;
  return bytesToUtf8(out);
}

const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);
function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }
function sha256(bytes) {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ]);
  const bitLen = bytes.length * 8;
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const m = new Uint8Array(total);
  m.set(bytes);
  m[bytes.length] = 0x80;
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  m[total - 8] = (hi >>> 24) & 0xff; m[total - 7] = (hi >>> 16) & 0xff;
  m[total - 6] = (hi >>> 8) & 0xff; m[total - 5] = hi & 0xff;
  m[total - 4] = (lo >>> 24) & 0xff; m[total - 3] = (lo >>> 16) & 0xff;
  m[total - 2] = (lo >>> 8) & 0xff; m[total - 1] = lo & 0xff;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const p = offset + i * 4;
      w[i] = ((m[p] << 24) | (m[p + 1] << 16) | (m[p + 2] << 8) | m[p + 3]) | 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  const out = [];
  for (let i = 0; i < 8; i++) {
    out.push((h[i] >>> 24) & 0xff, (h[i] >>> 16) & 0xff, (h[i] >>> 8) & 0xff, h[i] & 0xff);
  }
  return out;
}
function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
  return out;
}
function hmacSha256Hex(message, key) {
  const msg = utf8Bytes(message);
  let keyBytes = utf8Bytes(key);
  if (keyBytes.length > 64) keyBytes = sha256(keyBytes);
  const block = new Uint8Array(64);
  block.set(keyBytes);
  const inner = new Uint8Array(64 + msg.length);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i] ^ 0x36;
    outer[i] = block[i] ^ 0x5c;
  }
  inner.set(msg, 64);
  outer.set(sha256(inner), 64);
  return toHex(sha256(outer));
}

/* ---------------- 翻页缓存 ---------------- */
function pageState(key) {
  let state = states.get(key);
  if (state && Date.now() - state.updated < TTL) return state;
  state = { pages: new Map(), updated: Date.now() };
  states.delete(key);
  states.set(key, state);
  while (states.size > 32) states.delete(states.keys().next().value);
  return state;
}
function packPage(state, page, list, hasMore, pageCount) {
  const more = hasMore === undefined
    ? (list.length > 0 && page < MAX_PAGE)
    : (Boolean(hasMore) && list.length > 0 && page < MAX_PAGE);
  // pagecount 只回真实总页数（0 = 源端不提供），不再用 page+1 伪造。
  const result = { page: page, pagecount: Number(pageCount) || 0, hasMore: more, list: list };
  state.pages.set(page, result);
  state.updated = Date.now();
  return result;
}

/* ---------------- CSJ 登录 / 加密请求 ---------------- */
async function ensureAccessToken(force) {
  if (!force && accessToken && Date.now() - accessAt < SESSION_TTL) return accessToken;
  // CSJ 登录只依赖内置设备参数；旧的牛牛 visitorInfo 接口已停服，不能放在登录链路前面。
  const t = String(Math.floor(Date.now() / 1000));
  const nonce = "VX1KKGtoBDCi1fB1";
  const body = "ac=wifi&os=Android&vod_version=1.10.21.6-tob&os_version=9&type=1&clientVersion=v5.2.5" +
    "&uuid=Y4WNZ3SAWK7MAJMH7CXCDHJ4VMPVFRZQTBSIA4XTYO4AWEUHIK6Q01&resolution=1280*2618" +
    "&openudid=889edced38f1069b&dt=Pixel%204&sha1=46121F77CE2FCAD3DBC3B9EC8A24908C1A8AD6D9" +
    "&os_api=28&install_id=1549688030634536&device_brand=google&sdk_version=1.1.3.0" +
    "&package_name=com.niuniu.ztdh.app&siteid=5627189&dev_log_aid=667431&oaid=&timestamp=" + t;
  let res;
  try {
    res = await fetch(CSJ_HOST + "/csj_sp/api/v1/user/login?siteid=5627189", {
      method: "POST",
      headers: {
        "X-Salt": "786774955F",
        "X-Nonce": nonce,
        "X-Timestamp": t,
        "X-Signature": hmacSha256Hex(t + nonce + body, CSJ_KEYS.sign),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: aesEncryptBase64(body, CSJ_KEYS.login),
      timeoutMs: 15000
    });
  } catch (err) { throw failure("牛牛 CSJ 登录请求失败", "REQUEST_FAILED"); }
  const raw = await res.text();
  if (!res.ok) throw failure("牛牛 CSJ 登录返回 HTTP " + res.status, "HTTP_" + res.status);
  let data = null;
  try { data = JSON.parse(aesDecryptBase64(raw, CSJ_KEYS.login)); } catch (e) {
    throw failure("牛牛 CSJ 登录响应解密失败", "INVALID_RESPONSE");
  }
  const value = data && data.data && data.data.access_token;
  if (!value) throw failure("牛牛 CSJ 登录失败", "LOGIN_FAILED");
  accessToken = text(value);
  accessAt = Date.now();
  return accessToken;
}

async function csjDetail(thirdPlayId, index, retried) {
  const access = await ensureAccessToken(false);
  const t = String(Math.floor(Date.now() / 1000));
  const nonce = "X9UknYKtLa3DmtjC";
  const body = CSJ_QUERY_BASE + "&not_include=0&lock_free=1&type=1&direction=0&count=1&index=" + index + "&shortplay_id=" + thirdPlayId + "&timestamp=" + t;
  let res;
  try {
    res = await fetch(CSJ_HOST + "/csj_sp/api/v1/shortplay/detail?siteid=5627189", {
      method: "POST",
      headers: {
        "X-Salt": "FD8188A8D5",
        "X-Nonce": nonce,
        "X-Timestamp": t,
        "X-Access-Token": access,
        "X-Signature": hmacSha256Hex(t + nonce + body, CSJ_KEYS.sign),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: aesEncryptBase64(body, CSJ_KEYS.detail),
      timeoutMs: 15000
    });
  } catch (err) { throw failure("牛牛 CSJ 请求失败", "REQUEST_FAILED"); }
  const raw = await res.text();
  if (!res.ok) throw failure("牛牛 CSJ 接口返回 HTTP " + res.status, "HTTP_" + res.status);
  let data = null;
  try { data = JSON.parse(aesDecryptBase64(raw, CSJ_KEYS.detail)); } catch (e) {
    if (!retried) { await ensureAccessToken(true); return await csjDetail(thirdPlayId, index, true); }
    throw failure("牛牛 CSJ 响应解密失败", "INVALID_RESPONSE");
  }
  if (data && data.ret !== undefined && number(data.ret) !== 0) {
    if (!retried) { await ensureAccessToken(true); return await csjDetail(thirdPlayId, index, true); }
    throw failure(text(data.msg) || "牛牛 CSJ 接口拒绝请求", "REJECTED");
  }
  return data || {};
}

// CSJ 列表/搜索：与详情共用登录态与 detail 密钥。body 顺序与客户端实测请求一致，
// 时间戳紧跟公共设备参数；签名按完整明文 body 计算。
async function csjQuery(path, params, retried) {
  const access = await ensureAccessToken(false);
  const t = String(Math.floor(Date.now() / 1000));
  const nonce = "X9UknYKtLa3DmtjC";
  const body = CSJ_QUERY_BASE + "&" + params + "&timestamp=" + t;
  let res;
  try {
    res = await fetch(CSJ_HOST + path + "?siteid=5627189", {
      method: "POST",
      headers: {
        "X-Salt": "FD8188A8D5",
        "X-Nonce": nonce,
        "X-Timestamp": t,
        "X-Access-Token": access,
        "X-Signature": hmacSha256Hex(t + nonce + body, CSJ_KEYS.sign),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: aesEncryptBase64(body, CSJ_KEYS.detail),
      timeoutMs: 15000
    });
  } catch (err) { throw failure("牛牛 CSJ 请求失败", "REQUEST_FAILED"); }
  const raw = await res.text();
  if (!res.ok) throw failure("牛牛 CSJ 接口返回 HTTP " + res.status, "HTTP_" + res.status);
  let data = null;
  try { data = JSON.parse(aesDecryptBase64(raw, CSJ_KEYS.detail)); } catch (e) {
    // 登录态失效时上游返回非密文错误页；强制换新 token 重试一次，仍失败则明确上报。
    if (!retried) { await ensureAccessToken(true); return await csjQuery(path, params, true); }
    throw failure("牛牛 CSJ 响应解密失败", "INVALID_RESPONSE");
  }
  if (data && data.ret !== undefined && number(data.ret) !== 0) {
    if (!retried) { await ensureAccessToken(true); return await csjQuery(path, params, true); }
    throw failure(text(data.msg) || "牛牛 CSJ 接口拒绝请求", "REJECTED");
  }
  return data || {};
}

function extractVideoUrl(videoModel) {
  try {
    const list = videoModel && videoModel.video_list;
    if (!list) return "";
    const candidates = ["video_1", "video_2", "video_3"];
    for (let i = 0; i < candidates.length; i++) {
      const node = list[candidates[i]];
      if (node && node.main_url) {
        const decoded = bytesToUtf8(base64ToBytes(node.main_url));
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
  } catch (e) {}
  return "";
}

/* ---------------- 列表映射 ---------------- */
function toItem(item) {
  const id = text(item.shortplay_id || item.id).trim();
  const remarks = [];
  const total = number(item.total || item.totalEpisode);
  if (total > 0) remarks.push(total + "集");
  if (item.category_name) remarks.push(cleanText(item.category_name));
  else if (item.type) remarks.push(text(item.type));
  else if (item.year) remarks.push(text(item.year));
  return {
    vod_id: id,
    vod_name: cleanText(item.title || item.name) || ("短剧 " + id),
    vod_pic: text(item.cover_image || item.cover),
    vod_remarks: remarks.join(" · ")
  };
}
async function mapRecords(rows) {
  const list = [];
  for (let i = 0; i < (rows || []).length; i++) {
    const item = toItem(rows[i]);
    if (item.vod_id) list.push(item);
  }
  return list;
}

function init(extend) {
  states.clear();
  accessToken = "";
  accessAt = 0;
}

async function home(filter) {
  // 分类用实测有效的固定清单；同时强制取一次真实的 CSJ 列表作为首页内容。
  // 不缓存也不吞错：CSJ 故障时首页/健康检查必须直接失败，而不是返回空首页伪装正常。
  const first = await fetchCategoryPage("现言", 1);
  const classes = CSJ_CATEGORIES.map(function (name) { return { type_id: name, type_name: name }; });
  return { class: classes, filters: {}, list: first.list };
}

async function fetchCategoryPage(area, current) {
  const data = await csjQuery("/csj_sp/api/v1/shortplay/list",
    "num=" + PAGE_SIZE + "&type=2&page=" + current + "&category=" + encodeURIComponent(area));
  const payload = data.data || {};
  const rows = Array.isArray(payload.list) ? payload.list : [];
  const list = await mapRecords(rows);
  const total = number(payload.total);
  const hasMore = payload.has_more !== undefined ? Boolean(payload.has_more) : undefined;
  return { list: list, total: total, hasMore: hasMore };
}

async function category(tid, page, filter, extend) {
  const area = text(tid) || "现言";
  const current = Math.max(1, number(page) || 1);
  const state = pageState("niuniu:" + area);
  if (state.pages.has(current)) return state.pages.get(current);
  try {
    const pageData = await fetchCategoryPage(area, current);
    // CSJ 返回真实的 total/has_more；pagecount 仅在 total 可信时换算，否则为 0。
    return packPage(state, current, pageData.list, pageData.hasMore, pageData.total > 0 ? Math.ceil(pageData.total / PAGE_SIZE) : 0);
  } catch (err) {
    if (current > 1) return { page: current, pagecount: current, hasMore: false, list: [] };
    throw err;
  }
}

async function fetchSearchPage(word, current) {
  const data = await csjQuery("/csj_sp/api/v1/shortplay/search",
    "query=" + encodeURIComponent(word) + "&num=" + SEARCH_SIZE + "&type=1&is_fuzzy=1&page=" + current);
  const payload = data.data || {};
  const rows = Array.isArray(payload.list) ? payload.list : [];
  const list = await mapRecords(rows);
  const total = number(payload.total);
  const hasMore = payload.has_more !== undefined ? Boolean(payload.has_more) : undefined;
  return { list: list, total: total, hasMore: hasMore };
}

async function search(keyword, quick, page) {
  const word = cleanText(keyword).slice(0, 60);
  const current = Math.max(1, number(page) || 1);
  if (!word) return { page: 1, pagecount: 1, hasMore: false, list: [] };
  const state = pageState("niuniu:search:" + word);
  if (state.pages.has(current)) return state.pages.get(current);
  try {
    const pageData = await fetchSearchPage(word, current);
    // CSJ 搜索的 total 恒为 0（不代表无结果），必须以其 has_more 为准。
    return packPage(state, current, pageData.list, pageData.hasMore, pageData.total > 0 ? Math.ceil(pageData.total / SEARCH_SIZE) : 0);
  } catch (err) {
    if (current > 1) return { page: current, pagecount: current, hasMore: false, list: [] };
    throw err;
  }
}

async function detail(id) {
  const did = text(id).replace(/^niuniu:/, "").trim();
  if (!did) throw failure("无效的短剧 ID", "INVALID_ID");
  // CSJ 详情首集返回剧名、简介、封面、总集数、逐集权益和解锁类型。
  // 不吞错：上游失败必须显式抛出，由 catalog 映射为上游故障而不是“暂无播放地址”。
  const data = await csjDetail(did, 1, false);
  const payload = data.data || {};
  const info = (Array.isArray(payload.list) && payload.list[0]) || {};
  const rights = Array.isArray(payload.episode_right_list) ? payload.episode_right_list : [];
  const episodes = [];
  for (let i = 0; i < rights.length; i++) {
    const it = rights[i] || {};
    const index = number(it.index) || (i + 1);
    const lock = text(it.lock_type) || "free";
    // 播放时按 index + 权益 + 剧目 ID 请求 CSJ；非 free 集不绕过付费/广告门槛。
    episodes.push("第" + index + "集$" + index + "+" + lock + "+" + did);
  }
  if (episodes.length === 0 && info.index) {
    const lock = text(info.lock_type) || "free";
    episodes.push("第" + number(info.index) + "集$" + number(info.index) + "+" + lock + "+" + did);
  }
  const total = number(info.total) || number(payload.total) || episodes.length;
  const remarks = [];
  if (total > 0) remarks.push("共" + total + "集");
  if (info.category_name) remarks.push(cleanText(info.category_name));
  const cover = text(info.cover_image);
  return {
    list: [{
      vod_id: did,
      vod_name: cleanText(info.title) || ("短剧 " + did),
      vod_pic: cover,
      vod_content: cleanText(info.desc),
      vod_remarks: remarks.join(" · "),
      vod_play_from: "牛牛短剧",
      vod_play_url: episodes.length > 0 ? episodes.join("#") : "暂无播放地址$0"
    }]
  };
}

async function play(flag, id, flags) {
  const raw = text(id).trim();
  if (/^https?:\/\//i.test(raw)) {
    return { parse: 0, url: raw, header: { "User-Agent": UA } };
  }
  const parts = raw.split("+");
  try {
    if (parts.length === 3) {
      const index = (parts[0].match(/\d+/) || ["1"])[0];
      const lock = parts[1];
      const thirdPlayId = parts[2];
      if (lock === "free" || !lock) {
        const data = await csjDetail(thirdPlayId, index, false);
        const list = data && data.data && data.data.list;
        const url = extractVideoUrl(list && list[0] && list[0].video_model);
        if (/^https?:\/\//i.test(url)) return { parse: 0, url: url, header: { "User-Agent": UA } };
      }
    }
  } catch (e) {
    // 上游网络/限流/接口拒绝不能当成「没有这一集」：打上 UPSTREAM_FAILED 让 catalog 回 502。
    // REJECTED 是 CSJ 在刷新登录后仍返回 ret!=0，属于上游未能提供取流，不是剧集不存在。
    const message = text(e && e.message) || String(e || "");
    const upstreamCode = e && typeof e.code === "string" && /^(REQUEST_FAILED|HTTP_|INVALID_RESPONSE|LOGIN_FAILED|REJECTED)/.test(e.code);
    if (upstreamCode || /ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket|TLS|HTTP\s*\d{3}|timeout|超时|限流|风控/i.test(message)) {
      return { parse: 0, url: "", header: {}, error: "UPSTREAM_FAILED: " + message.slice(0, 200) };
    }
  }
  return { parse: 0, url: "", header: {}, error: "MISSING_EPISODE" };
}

var spider = {
  meta: meta,
  init: init,
  home: home,
  category: category,
  detail: detail,
  search: search,
  play: play
};

globalThis.spider = spider;
