"use strict";

// Node.js port of the request-signing parts of MyDouyin's internal/hg/hgsign.
// Upstream: https://github.com/margbug01/MyDouyin (Apache License 2.0).
// See NOTICE-ACCOUNT-SIGN.md for attribution and LICENSE-APACHE-2.0.txt for the license. Only request signing for the account
// cloud API is ported; this module does no network, file or environment I/O.

const { createHash, randomBytes } = require("node:crypto");
const { URLSearchParams } = require("node:url");

const APP_ID = "8662";
const PLAYBACK_V5_LICENSE = "646637794";
const PLAYBACK_V5_MAGIC = Buffer.from("2d4b4fca49750d433fb5ae2c226dcc56", "hex");
const PLAYBACK_V5_SIGN_KEY = Buffer.from("b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d", "hex");
const PLAYBACK_V5_SBOX = Buffer.from("53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0df37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1dd12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe127400248591238922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c894545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dccd759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8de0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd288fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5d09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac91fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443fd830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f44591681335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e", "hex");
const MEDUSA_V5_VERSION = 5;
const MEDUSA_V5_SDK_VERSION = "v04.10.03-ml-android";
const MEDUSA_V5_SDK_CODE = 0x040a0300;
const MEDUSA_V5_ENV_VERSION = "v04.10.03.04-bugfix";
const MEDUSA_V5_PACKED_HEAD = 0xca;
const MEDUSA_NOT_SET = "!notset!";
const MEDUSA_UNSET_INT = -999999;
const MEDUSA_UNSET_COUNT = 694367;
const MEDUSA_NO_PERM = "!noperm!";
const MEDUSA_NO_PERM_INT = -888888;
const MEDUSA_DEVICE_STATUS = 369;
const MEDUSA_INSTALL_ANCHOR = 1795440816000;
const MEDUSA_DAY_MS = 86400000;
const MEDUSA_EMULATOR_FLAGS = Buffer.from([0x08, 0, 0, 0, 0, 0, 0, 0]);
const MEDUSA_DEVICE_FLAGS = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]);
const U64 = 0xffffffffffffffffn;

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function concat() {
  const parts = [];
  for (let i = 0; i < arguments.length; i++) {
    const part = arguments[i];
    if (part === null || part === undefined || part.length === 0) continue;
    parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function rol32(value, count) {
  const v = value >>> 0;
  const n = count & 31;
  if (n === 0) return v;
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function ror32(value, count) {
  const v = value >>> 0;
  const n = count & 31;
  if (n === 0) return v;
  return ((v >>> n) | (v << (32 - n))) >>> 0;
}

function ror64(value, count) {
  const v = value & U64;
  const n = Number(count & 63n);
  if (n === 0) return v;
  return ((v >> BigInt(n)) | (v << BigInt(64 - n))) & U64;
}

function ror8(value, count) {
  const n = count & 7;
  return ((value >>> n) | (value << (8 - n))) & 255;
}

function reverseBits(value) {
  let result = 0;
  for (let i = 0; i < 8; i++) result = ((result << 1) | ((value >>> i) & 1)) & 255;
  return result;
}

function le32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0, 0);
  return b;
}

function be32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value >>> 0, 0);
  return b;
}

function md5Raw(value) {
  return createHash("md5").update(value).digest();
}

function xorBytes(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i % b.length];
  return out;
}

function getIV(iv, data) {
  let value = iv >>> 0;
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if ((i & 1) === 0) {
      value = ((value >>> 4) ^ value ^ (value << 6) ^ b) >>> 0;
    } else {
      const inner = ((value >>> 7) ^ value ^ ((b | (value << 12)) >>> 0)) >>> 0;
      value = (~inner) >>> 0;
    }
  }
  return value;
}

function queryValue(query, name) {
  if (!query) return "";
  try {
    const values = new URLSearchParams(query);
    const value = values.get(name);
    return value === null ? "" : value;
  } catch (err) {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Query encoding (Go net/url style component escaping)
// ---------------------------------------------------------------------------

function encodeComponent(s) {
  const text = String(s);
  const bytes = Buffer.from(text, "utf8");
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    const alnum = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    const unreserved = c === 0x2d || c === 0x5f || c === 0x2e || c === 0x21 || c === 0x7e || c === 0x2a || c === 0x27 || c === 0x28 || c === 0x29;
    if (alnum || unreserved) {
      out += String.fromCharCode(c);
    } else {
      out += "%" + (c < 16 ? "0" : "") + c.toString(16).toUpperCase();
    }
  }
  return out;
}

function encodeQuery(pairs) {
  const parts = new Array(pairs.length);
  for (let i = 0; i < pairs.length; i++) {
    parts[i] = encodeComponent(pairs[i][0]) + "=" + encodeComponent(pairs[i][1]);
  }
  return parts.join("&");
}

// ---------------------------------------------------------------------------
// SM3
// ---------------------------------------------------------------------------

const SM3_IV = [0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600, 0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e];

function sm3P0(x) {
  return ((x >>> 0) ^ rol32(x, 9) ^ rol32(x, 17)) >>> 0;
}

function sm3P1(x) {
  return ((x >>> 0) ^ rol32(x, 15) ^ rol32(x, 23)) >>> 0;
}

function sm3Sum(input) {
  const msg = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const h = SM3_IV.slice();
  const total = Math.ceil((msg.length + 9) / 64) * 64;
  const padded = Buffer.alloc(total);
  msg.copy(padded, 0);
  padded[msg.length] = 0x80;
  padded.writeBigUInt64BE(BigInt.asUintN(64, BigInt(msg.length) * 8n), total - 8);
  const w = new Uint32Array(68);
  const wp = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = padded.readUInt32BE(off + i * 4);
    for (let j = 16; j < 68; j++) {
      const x = (w[j - 16] ^ w[j - 9] ^ rol32(w[j - 3], 15)) >>> 0;
      w[j] = (sm3P1(x) ^ rol32(w[j - 13], 7) ^ w[j - 6]) >>> 0;
    }
    for (let j = 0; j < 64; j++) wp[j] = (w[j] ^ w[j + 4]) >>> 0;
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let j = 0; j < 64; j++) {
      const tj = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const ss1 = rol32((rol32(a, 12) + e + rol32(tj, j)) >>> 0, 7);
      const ss2 = (ss1 ^ rol32(a, 12)) >>> 0;
      let ff, gg;
      if (j < 16) {
        ff = (a ^ b ^ c) >>> 0;
        gg = (e ^ f ^ g) >>> 0;
      } else {
        ff = ((a & b) | (a & c) | (b & c)) >>> 0;
        gg = ((e & f) | ((~e) & g)) >>> 0;
      }
      const tt1 = (ff + d + ss2 + wp[j]) >>> 0;
      const tt2 = (gg + hh + ss1 + w[j]) >>> 0;
      d = c;
      c = rol32(b, 9);
      b = a;
      a = tt1;
      hh = g;
      g = rol32(f, 19);
      f = e;
      e = sm3P0(tt2);
    }
    h[0] = (h[0] ^ a) >>> 0;
    h[1] = (h[1] ^ b) >>> 0;
    h[2] = (h[2] ^ c) >>> 0;
    h[3] = (h[3] ^ d) >>> 0;
    h[4] = (h[4] ^ e) >>> 0;
    h[5] = (h[5] ^ f) >>> 0;
    h[6] = (h[6] ^ g) >>> 0;
    h[7] = (h[7] ^ hh) >>> 0;
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(h[i] >>> 0, i * 4);
  return out;
}

// ---------------------------------------------------------------------------
// Protobuf wire helpers
// ---------------------------------------------------------------------------

function varint(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  const out = [];
  while (v > 127n) {
    out.push(Number(v & 127n) | 128);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function protoKey(tag, wire) {
  return varint((BigInt(tag) << 3n) | BigInt(wire));
}

function protoBytes(tag, body) {
  if (!body || body.length === 0) return Buffer.alloc(0);
  return Buffer.concat([protoKey(tag, 2), varint(body.length), body]);
}

function protoString(tag, s) {
  return protoBytes(tag, Buffer.from(String(s), "utf8"));
}

function zigzag(value) {
  const v = BigInt.asIntN(64, BigInt(value));
  return BigInt.asUintN(64, (v << 1n) ^ (v >> 63n));
}

function protoSInt(tag, value) {
  return Buffer.concat([protoKey(tag, 0), varint(zigzag(value))]);
}

function protoFloat(tag, value) {
  const b = Buffer.alloc(4);
  b.writeFloatLE(Math.fround(value), 0);
  return Buffer.concat([protoKey(tag, 5), b]);
}

function protoEmpty(tag) {
  return Buffer.concat([protoKey(tag, 2), Buffer.from([0])]);
}

// ---------------------------------------------------------------------------
// x-gorgon (custom RC4-like stream)
// ---------------------------------------------------------------------------

function rc4Gorgon(data, key) {
  const s = Buffer.alloc(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    s[i] = s[j];
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    const x = s[i];
    j = (j + x) & 255;
    const y = s[j];
    s[i] = y;
    out[k] = data[k] ^ s[(y + y) & 255];
  }
  return out;
}

function xGorgonFlags(query, body, hasBody, khronos, random, flags) {
  const queryMD5 = md5Raw(Buffer.from(query, "utf8"));
  const bodyMD5 = hasBody ? md5Raw(body) : Buffer.alloc(16);
  const input = Buffer.concat([
    queryMD5.subarray(0, 4),
    bodyMD5.subarray(0, 4),
    Buffer.from([0, 0, 0, 0]),
    le32(MEDUSA_V5_SDK_CODE),
    be32(khronos),
  ]);
  const rnd = random >>> 0;
  const key = Buffer.from([0x4a, flags[0], 0x16, (rnd >>> 8) & 255, 0x47, 0x6c, flags[1], rnd & 255]);
  const out = rc4Gorgon(input, key);
  const n = out.length;
  for (let i = 0; i < n; i++) {
    const value = out[i];
    const swapped = ((value >>> 4) | (value << 4)) & 255;
    const next = i + 1 < n ? out[i + 1] : out[0];
    out[i] = (~(reverseBits((next ^ swapped) & 255) ^ 20)) & 255;
  }
  const result = Buffer.concat([
    Buffer.from([0x84, 0x04, rnd & 255, (rnd >>> 8) & 255, flags[0], flags[1]]),
    out,
  ]);
  return result.toString("hex");
}

function xGorgon(query, body, hasBody, khronos, random) {
  return xGorgonFlags(query, body, hasBody, khronos, random, MEDUSA_EMULATOR_FLAGS);
}

// ---------------------------------------------------------------------------
// x-helios (ARX cipher)
// ---------------------------------------------------------------------------

function diffuse(words) {
  const table = [words[0]];
  let b0 = words[0];
  let b8 = words[1];
  const queue = [words[2], words[3]];
  for (let i = 0n; i < 34n; i++) {
    let x8 = (ror64(b8, 8n) + b0) & U64;
    x8 ^= i;
    queue.push(x8);
    x8 = (x8 ^ ror64(b0, 61n)) & U64;
    table.push(x8);
    b0 = x8;
    b8 = queue.shift();
  }
  return table;
}

function heliosV5(ts, random) {
  const rnd = random >>> 0;
  const seed = md5Raw(Buffer.concat([le32(rnd), Buffer.from(APP_ID, "utf8")]));
  const ascii = Buffer.from(seed.toString("hex"), "ascii");
  const words = [];
  for (let i = 0; i < 4; i++) words.push(ascii.readBigUInt64LE(i * 8));
  const table = diffuse(words);
  let text = Buffer.from(String(ts) + "-" + PLAYBACK_V5_LICENSE + "-" + APP_ID, "utf8");
  const padding = 16 - (text.length % 16);
  text = Buffer.concat([text, Buffer.alloc(padding, padding)]);
  const outParts = [le32(rnd)];
  for (let at = 0; at < text.length; at += 16) {
    let a = text.readBigUInt64LE(at);
    let b = text.readBigUInt64LE(at + 8);
    for (let k = 0; k < 34; k++) {
      const key = table[k];
      b = (key ^ ((a + ror64(b, 8n)) & U64)) & U64;
      a = (b ^ ror64(a, 61n)) & U64;
    }
    const block = Buffer.alloc(16);
    block.writeBigUInt64LE(a, 0);
    block.writeBigUInt64LE(b, 8);
    outParts.push(block);
  }
  return Buffer.concat(outParts).toString("base64");
}

// ---------------------------------------------------------------------------
// Field 13 digest (SDK variants 5 and 12)
// ---------------------------------------------------------------------------

const F13_BRANCH0_TT = [
  0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
  0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
  0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
  0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
  0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
  0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
  0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
  0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586,
];

const F13_BRANCH0_INIT = [
  0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f,
  984304912, 3005047866, 2874125293, 2152413264,
];

const F13_V5_IV = [0x79e0f2fb, 0xc8b52570, 0xebc2f8cd, 0x7c104d93];
const F13_V5_FINAL = [0x19be4866, 0xe85986b4, 0xe19b326e, 0x71d1d7d4];
const F13_V5_PAD = [0x84, 0x96, 0x77, 0x9d, 0xd4, 0x15, 0x0b, 0xf8];
const F13_V5_K = [
  0xa7aefe20, 0x7149f1d6, 0x47e4ca07, 0xe9b58f67, 0x93b924de, 0xc614d0f5, 0x38afe0ef, 0xb2bbad73,
  0xe24444c3, 0x9d3aec9b, 0xdf7b37e4, 0xd8b16d40, 0xf8ac31b8, 0x76b9a90b, 0x31d833ee, 0x953fce64,
  0x6a6b2b48, 0x8c138276, 0x6d24a010, 0x18da124b, 0xbbeb82ee, 0x39f7ea56, 0x149f4fe1, 0x229946bc,
  0x0327f309, 0xf4f50e66, 0x62d569aa, 0x78419f92, 0x4db088a7, 0x7430a018, 0xf31d88f4, 0x2f4ed651,
  0x9b13fe59, 0x45c5910d, 0x374bf0ec, 0xd5a5b69e, 0xefaceb16, 0x714f4811, 0x4c98233b, 0xc9e6e7b1,
  0xd0623b3f, 0xdf5e4f6f, 0xccb31244, 0xaddab856, 0x6faf9c9e, 0x62804e10, 0x6fa7e29d, 0x7e429d51,
  0xcdb31e01, 0xb339e419, 0xe497a8a3, 0xebeca6bc, 0x1746cd57, 0xfbf4f54a, 0xd5ea2a8b, 0xb4f02ed2,
  0x0512b192, 0xefad4d29, 0xd59bec05, 0x2a1436e2, 0xfaea73c1, 0x1ebdbae8, 0x8ff257bd, 0x2d59351d,
];
const F13_V5_ORDER = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  0, 10, 5, 14, 3, 4, 15, 13, 6, 1, 12, 8, 9, 7, 11, 2,
  8, 10, 3, 1, 14, 3, 7, 2, 5, 0, 13, 9, 11, 4, 15, 12,
  8, 9, 15, 10, 2, 6, 5, 13, 13, 1, 7, 3, 11, 14, 4, 12,
];
const F13_V5_SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

function f13V5Variant(querySM3, bodyMD5, ts) {
  return getIV(getIV(getIV(0x20230928, querySM3), bodyMD5), le32(ts)) & 15;
}

function f13V5Supported(variant) {
  return variant === 5 || variant === 12;
}

function expandWords(data) {
  const di = [];
  for (let off = 0; off + 4 <= data.length; off += 4) di.push(data.readUInt32BE(off));
  let di0 = di[0];
  for (let i = 0; i < 112; i++) {
    const di1 = di[i + 1];
    const di14 = di[i + 14];
    const r1 = (rol32(di1, 14) ^ rol32(di1, 25) ^ (di1 >>> 3)) >>> 0;
    const r2 = (rol32(di14, 13) ^ rol32(di14, 15) ^ (di14 >>> 10)) >>> 0;
    di.push((di0 + di[i + 9] + r1 + r2) >>> 0);
    di0 = di1;
  }
  return di;
}

function mixRounds(state, rounds, di, tt, ivV1) {
  for (let i = 0; i < rounds[0]; i++) {
    const base = (ivV1 + i) >>> 0;
    const w = di[base & 127];
    const s1 = state[rounds[1]];
    const s2 = state[rounds[2]];
    const s3 = state[rounds[3]];
    const s4 = state[rounds[4]];
    const s5 = state[rounds[5]];
    const s6 = state[rounds[6]];
    const s7 = state[rounds[7]];
    const n1 = (((s3 ^ s4) & s1) ^ s3) >>> 0;
    const n2 = (rol32(s1, 26) ^ rol32(s1, 21) ^ rol32(s1, 7)) >>> 0;
    const n4 = (w + n1 + n2 + tt[base & 63] + s5) >>> 0;
    const n5 = (rol32(s2, 30) ^ rol32(s2, 19) ^ rol32(s2, 10)) >>> 0;
    const n6 = ((s2 & s6) | ((s2 | s6) & s7)) >>> 0;
    const n7 = (n5 + n6) >>> 0;
    const old = state[rounds[9]];
    const last = state[state.length - 1];
    state.pop();
    state.unshift(last);
    state[rounds[10]] = (n7 + n4) >>> 0;
    state[rounds[8]] = (old + n4) >>> 0;
  }
  return state;
}

function f13V5HeadMD5(querySM3, bodyMD5, ts) {
  const t = ts >>> 0;
  const input = Buffer.alloc(52);
  querySM3.copy(input, 0);
  bodyMD5.copy(input, 32);
  input.writeUInt32LE(t, 48);
  const w = function (at) { return input.readUInt32LE(at); };
  const pad = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) pad[i] = ror8(F13_V5_PAD[i], (t - 1) & 7);
  const m = [
    w(36), w(32), pad.readUInt32LE(0), w(24),
    w(40), w(28), pad.readUInt32LE(4), w(44),
    w(0), w(4), w(8), 0x1a0,
    w(48), w(16), w(20), w(12),
  ];
  const iv = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) iv[i] = ror32(F13_V5_IV[i], (t + 2) & 31);
  let a = iv[0], b = iv[1], c = iv[2], d = iv[3];
  for (let i = 0; i < 64; i++) {
    let f;
    const round = Math.floor(i / 16);
    if (round === 0) f = (d ^ (b & (c ^ d))) >>> 0;
    else if (round === 1) f = (c ^ (d & (b ^ c))) >>> 0;
    else if (round === 2) f = (b ^ c ^ d) >>> 0;
    else f = (c ^ (b | (~d))) >>> 0;
    const k = ror32(F13_V5_K[i], (t + 3 + round) & 31);
    const x = (a + f + m[F13_V5_ORDER[i]] + k) >>> 0;
    const oldB = b;
    const newB = (oldB + rol32(x, F13_V5_SHIFT[i])) >>> 0;
    a = d;
    d = c;
    c = oldB;
    b = newB;
  }
  const state = [a, b, c, d];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 4; i++) {
    const v = (((iv[i] + state[i]) >>> 0) ^ ror32(F13_V5_FINAL[i], (t + 8) & 31)) >>> 0;
    out.writeUInt32LE(v, i * 4);
  }
  return out;
}

function f13V5HeadSHA(querySM3, bodyMD5, ts) {
  const seed = 0x9d4a97c2;
  const count = (seed + (ts >>> 0)) >>> 0;
  const table = F13_BRANCH0_TT.map(function (v) { return ror32(v, count + 1); });
  const padSource = [0xfa, 0x45, 0x61, 0xd7];
  const pad = Buffer.alloc(4);
  for (let i = 0; i < 4; i++) {
    const v = padSource[i];
    const word16 = (v | (v << 8)) & 0xffff;
    pad[i] = (word16 >>> ((count + 2) & 7)) & 255;
  }
  const words = expandWords(concat(querySM3, bodyMD5, le32(ts), pad, Buffer.from([0, 0, 0, 0, 0, 0, 0x01, 0xa0])));
  const initial = F13_BRANCH0_INIT.map(function (v) { return ror32(v, count); });
  const state = mixRounds(initial.slice(), [96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7], words, table, seed);
  const result = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) result.writeUInt32BE((state[i] + initial[i]) >>> 0, i * 4);
  const out = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) out[i] = result[i] ^ result[i + 16];
  return out;
}

function f13V5Tail(head) {
  let h = 0x20220420;
  for (let i = 0; i < 8; i++) {
    const cb = head[i];
    if ((i & 1) === 0) {
      h = (((h << 7) >>> 0) ^ cb ^ (h >>> 3) ^ h) >>> 0;
    } else {
      h = (~((((h << 11) | cb) >>> 0) ^ (h >>> 5) ^ h)) >>> 0;
    }
  }
  const out = le32(h);
  out[0] &= 0xdb;
  out[3] ^= 1;
  return out;
}

function f13V5(querySM3, bodyMD5, ts) {
  const variant = f13V5Variant(querySM3, bodyMD5, ts);
  let head;
  if (variant === 5) head = f13V5HeadMD5(querySM3, bodyMD5, ts);
  else if (variant === 12) head = f13V5HeadSHA(querySM3, bodyMD5, ts);
  else return { digest: Buffer.alloc(20), ok: false, variant: variant };
  const out = Buffer.alloc(20);
  head.copy(out, 0);
  f13V5Tail(head).copy(out, 16);
  return { digest: out, ok: true, variant: variant };
}

// ---------------------------------------------------------------------------
// x-medusa key derivation
// ---------------------------------------------------------------------------

function keyHash(signKey, random) {
  const rnd = random >>> 0;
  const hash = sm3Sum(concat(signKey, le32(rnd), signKey));
  const d1 = (rnd >>> 16) & 255;
  let d2 = (((d1 << 11) | (rnd >>> 24)) >>> 0);
  d2 = (d2 ^ (d1 >>> 5) ^ d1) >>> 0;
  d2 = (~d2) >>> 0;
  return { hash: hash, seed: le32(d2) };
}

function xmxor(data, key) {
  const n = data.length;
  const encoded = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const at = (i * 4) & 28;
    const d0 = key[at];
    const d1 = key[at + 1];
    let d2 = ((((data[i] << 4) | (data[i] >>> 4)) & 255) + d0) & 255;
    d2 = ((~d2) & 255) ^ d1;
    d2 = ((d2 << 3) | (d2 >>> 5)) & 255;
    d2 = (d2 + d1) & 255;
    d2 = (d2 ^ d0) & 255;
    encoded[n - i - 1] = (~d2) & 255;
  }
  const last = encoded[n - 1] ^ encoded[n - 2];
  const first = encoded[0];
  encoded[0] = (((~last) & 255) + first) & 255;
  encoded[1] = ((encoded[0] ^ encoded[n - 1] ^ 254) + encoded[1]) & 255;
  const shifted = ((encoded[1] << 3) | (encoded[1] >>> 5)) & 255;
  const fix2 = (((last - first) & 255) ^ (shifted ^ 2)) & 255;
  encoded[2] = (encoded[2] + fix2) & 255;
  for (let i = 0; i < n - 4; i++) {
    const sh = ((encoded[i + 2] << 3) | (encoded[i + 2] >>> 5)) & 255;
    const temp = (sh ^ encoded[i + 1] ^ ((i + 3) & 255)) & 255;
    encoded[i + 3] = (((~temp) & 255) + encoded[i + 3]) & 255;
  }
  encoded[n - 1] = (encoded[n - 1] ^ encoded[n - 2]) & 255;
  let sum = 0;
  for (let i = 1; i < n; i++) sum = (sum + encoded[i]) & 255;
  encoded[0] = (((encoded[0] ^ encoded[1]) & 255) + sum) & 255;
  return encoded;
}

// ---------------------------------------------------------------------------
// Playback v5 AES-oriented block cipher used by x-medusa
// ---------------------------------------------------------------------------

const V5_INITIAL = [0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9];
const V5_CON2 = [[2, 0, 3, 1], [1, 3, 2, 0], [3, 2, 1, 0], [2, 3, 1, 0]];
const V5_ORDER = [
  [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
  [0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7],
  [0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7],
  [0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7],
];
const V5_WIRE = [6, 5, 3, 4, 2, 7, 1, 0];
const V5_COMPACT = [1, 7, 3, 6, 2, 0, 4, 5];

function expandAESWith(key, init, box) {
  const initial = Buffer.concat([le32(init), le32(init), le32(init), le32(init)]);
  const expanded = Buffer.alloc(48);
  for (let i = 0; i < 16; i++) expanded[i] = initial[i] ^ key[i % key.length];
  let rounds = 8;
  for (let i = 4; i < 12; i++) {
    const at = 4 * (i - 1);
    let a = expanded[at], b = expanded[at + 1], c = expanded[at + 2], d = expanded[at + 3];
    if ((i & 3) === 0) {
      const t = (((init >>> (rounds & 24)) ^ box[b]) & 255);
      b = box[c];
      c = box[d];
      d = box[a];
      a = t;
    }
    rounds += 2;
    expanded[at + 4] = a ^ expanded[at - 12];
    expanded[at + 5] = b ^ expanded[at - 11];
    expanded[at + 6] = c ^ expanded[at - 10];
    expanded[at + 7] = d ^ expanded[at - 9];
  }
  const keys = [];
  for (let i = 0; i < 12; i++) keys.push(Buffer.from(expanded.subarray(i * 4, i * 4 + 4)));
  return keys;
}

function v5AddCon(state, keys, con2) {
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) state[i * 4 + j] ^= keys[i][con2[j]];
}

function v5Sub(state, cipher) {
  for (let i = 0; i < 16; i++) state[i] = cipher.box[state[i]];
  const old = Buffer.from(state);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) state[i * 4 + j] = old[cipher.con2[i] * 4 + j];
}

function v5Shift(state, order) {
  const old = Buffer.from(state);
  for (let i = 0; i < 16; i++) state[i] = old[order[i]];
}

function v5ShiftCon(state, con2) {
  const old = Buffer.from(state);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) state[i * 4 + j] = old[i * 4 + con2[j]];
}

function v5MixColumns(state) {
  const xt = function (x) {
    const v = (x << 1) & 255;
    return (x & 128) !== 0 ? (v ^ 0x1b) : v;
  };
  for (let i = 0; i < 4; i++) {
    const t = state[i] ^ state[4 + i] ^ state[8 + i] ^ state[12 + i];
    const u = state[i];
    state[i] ^= t ^ xt(state[i] ^ state[4 + i]);
    state[4 + i] ^= t ^ xt(state[4 + i] ^ state[8 + i]);
    state[8 + i] ^= t ^ xt(state[8 + i] ^ state[12 + i]);
    state[12 + i] ^= t ^ xt(state[12 + i] ^ u);
  }
}

function v5Block(value, cipher) {
  const state = Buffer.from(value);
  v5AddCon(state, cipher.keys.slice(0, 4), cipher.con2);
  for (let i = 1; i < 3; i++) {
    v5Sub(state, cipher);
    v5Shift(state, cipher.order);
    if (i === 1) {
      v5ShiftCon(state, cipher.con2);
      v5MixColumns(state);
    }
    v5AddCon(state, cipher.keys.slice(i * 4, i * 4 + 4), cipher.con2);
  }
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) state[i * 4 + j] ^= cipher.keys[4 + i][j];
  return state;
}

function encryptPlaybackV5(data, key, iv, timestamp) {
  const word = timestamp & 3;
  const box = PLAYBACK_V5_SBOX.subarray(word * 256, (word + 1) * 256);
  const cipher = {
    box: box,
    con2: V5_CON2[word],
    order: V5_ORDER[word],
    keys: expandAESWith(key, V5_INITIAL[word], box),
  };
  const plain = Buffer.alloc(32);
  for (let i = 0; i < 31; i++) {
    for (let j = 0; j < 8; j++) {
      const at = i * 8 + j;
      if (at < data.length) {
        plain[i] |= ((data[at] >>> V5_WIRE[j]) & 1) << V5_COMPACT[j];
      }
    }
  }
  plain[31] = 1;
  const first = v5Block(xorBytes(plain.subarray(0, 16), iv), cipher);
  const second = v5Block(xorBytes(plain.subarray(16, 32), first), cipher);
  const bits = Buffer.concat([first, second]);
  const out = Buffer.from(data);
  for (let i = 0; i < 31; i++) {
    for (let j = 0; j < 8; j++) {
      const at = i * 8 + j;
      if (at < out.length) {
        out[at] = (out[at] & ~(1 << V5_WIRE[j])) | (((bits[i] >>> V5_COMPACT[j]) & 1) << V5_WIRE[j]);
      }
    }
  }
  return Buffer.concat([Buffer.from([bits[31]]), out]);
}

// ---------------------------------------------------------------------------
// x-medusa environment and message
// ---------------------------------------------------------------------------

function defaultMedusaEnv(launchMillis) {
  return {
    PID: 4321,
    PPID: 1234,
    LaunchMillis: launchMillis,
    Clock18: 766353820,
    Clock19: 16,
    Clock20: -1072050540,
    Channel: "xiaomi_8662_64",
    UnH: 2398682137,
    Sts: 27,
    Fkd: 1963693275,
    Pd: 1442983616,
    Lp: "2|520830913092|521433182354|2078052786776|1081701896",
    Fl: "0|0|2523408538|2586339478|997724116|0|0|0|0|606600138",
    Status: MEDUSA_DEVICE_STATUS,
    Device: null,
  };
}

function envFlags(env) {
  return env.Device !== null && env.Device !== undefined ? MEDUSA_DEVICE_FLAGS : MEDUSA_EMULATOR_FLAGS;
}

function medusaDeviceOf(query, deviceID) {
  const model = queryValue(query, "device_type");
  if (!model) return null;
  const h = createHash("sha256").update("medusa-device\u0000" + deviceID, "utf8").digest();
  const pick = function (i, n) { return h.readUInt32LE(i * 4) % n; };
  const f32 = Math.fround;
  const storage = f32(f32([106.83, 108.57, 229.36, 233.91, 487.62][pick(0, 5)]) + f32(pick(1, 400) / 1000));
  const memory = f32(f32([5.37, 7.42, 11.18, 15.07][pick(2, 4)]) + f32(pick(3, 90) / 1000));
  const storageFree = f32(storage * f32(0.25 + f32(pick(5, 500) / 1000)));
  const memoryFree = f32(0.35 + f32(pick(6, 900) / 1000));
  return {
    AppVersion: queryValue(query, "version_name"),
    Model: model,
    Brand: queryValue(query, "device_brand"),
    OSVersion: queryValue(query, "os_version"),
    InstallMillis: MEDUSA_INSTALL_ANCHOR - MEDUSA_DAY_MS - pick(4, 20 * MEDUSA_DAY_MS),
    StorageGB: storage,
    StorageFreeGB: storageFree,
    MemoryGB: memory,
    MemoryFreeGB: memoryFree,
  };
}

function medusaV5DeviceBlock(deviceID, env, nowMillis) {
  const d = env.Device;
  const str = function (tag, s) {
    return protoString(tag, s === "" || s === null || s === undefined ? MEDUSA_NOT_SET : s);
  };
  return concat(
    protoSInt(1, 1),
    protoString(3, APP_ID),
    protoString(4, deviceID),
    protoString(5, MEDUSA_NOT_SET),
    protoString(6, MEDUSA_NO_PERM),
    protoSInt(7, MEDUSA_NO_PERM_INT),
    protoSInt(8, MEDUSA_NO_PERM_INT),
    protoSInt(9, 2),
    protoSInt(10, MEDUSA_NO_PERM_INT),
    protoString(11, MEDUSA_NOT_SET),
    protoString(12, "Asia/Shanghai,8"),
    protoString(13, "zh_CN"),
    protoSInt(14, 8),
    protoFloat(16, d.StorageGB),
    protoFloat(17, d.StorageFreeGB),
    protoFloat(18, d.MemoryGB),
    protoFloat(19, d.MemoryFreeGB),
    protoFloat(20, d.StorageGB * 2),
    protoFloat(21, d.StorageFreeGB * 2),
    str(22, d.OSVersion),
    protoSInt(23, 60),
    protoSInt(24, 10),
    protoSInt(25, d.InstallMillis),
    protoSInt(26, env.LaunchMillis + 540),
    protoSInt(27, d.InstallMillis),
    protoSInt(28, nowMillis),
    protoSInt(29, 1),
    str(30, d.Model),
    str(31, d.Brand),
    protoString(32, MEDUSA_NOT_SET),
    protoString(33, MEDUSA_NOT_SET),
    protoString(34, MEDUSA_NOT_SET),
    str(35, d.Brand),
    protoString(36, MEDUSA_NOT_SET),
    protoSInt(38, 3),
    protoSInt(40, env.LaunchMillis),
  );
}

function medusaV5Device(deviceID, env) {
  const out = [protoSInt(1, 1), protoString(3, APP_ID), protoString(4, deviceID)];
  for (let tag = 5; tag <= 40; tag++) {
    if (tag === 5 || tag === 6 || (tag >= 11 && tag <= 13) || tag === 15 || tag === 22 || (tag >= 30 && tag <= 37)) {
      out.push(protoString(tag, MEDUSA_NOT_SET));
    } else if ((tag >= 7 && tag <= 10) || tag === 14 || (tag >= 23 && tag <= 25) || tag === 27 || tag === 29 || tag === 38) {
      out.push(protoSInt(tag, MEDUSA_UNSET_INT));
    } else if (tag >= 16 && tag <= 21) {
      out.push(protoFloat(tag, MEDUSA_UNSET_INT));
    } else if (tag === 26 || tag === 28 || tag === 40) {
      out.push(protoSInt(tag, env.LaunchMillis));
    }
  }
  return concat.apply(null, out);
}

function medusaV5JSON(env) {
  return '{"cmr":16777216,"cmr2":16777216,"un_h":' + env.UnH +
    ',"vpn":0,"sts":' + env.Sts +
    ',"kd":0,"fkd":' + env.Fkd +
    ',"pd":' + env.Pd +
    ',"lp":' + JSON.stringify(env.Lp) +
    ',"fl":' + JSON.stringify(env.Fl) +
    ',"dyn":"","do":0,"tk":true}';
}

let processEnvCache = null;
let medusaCounter = null;

function unixNanos() {
  return BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n);
}

function processMedusaEnv() {
  if (processEnvCache === null) {
    const now = unixNanos();
    const env = defaultMedusaEnv(Number(now / 1000000n));
    env.PID = 3000 + Number(now % 25000n);
    env.PPID = 500 + Number((now / 25000n) % 700n);
    processEnvCache = env;
  }
  return processEnvCache;
}

function requestMedusaEnv(query, deviceID) {
  const env = Object.assign({}, processMedusaEnv());
  env.Device = medusaDeviceOf(query, deviceID);
  return env;
}

function nextMedusaCount() {
  if (medusaCounter === null) {
    medusaCounter = 20 + Number(unixNanos() % 100n);
  }
  medusaCounter += 1;
  return medusaCounter;
}

function medusaRandom(ent) {
  return {
    Message: ((ent.MessageRandom || 0) & 0x7fffffff) >>> 0,
    Key: ((ent.Random || 0) & 0x7fffffff) >>> 0,
    Packed: ((ent.PackedRandom || 0) & 0x7fffffff) >>> 0,
  };
}

function drawEntropy(nowMillis) {
  const buf = randomBytes(16);
  const n = buf.readBigUInt64LE(0);
  return {
    EnvLaunch: Number(100n + (n % 21n)),
    EnvPID: 10001 + (buf.readUInt16LE(8) % 2000),
    NowSecs: Math.trunc(nowMillis / 1000),
    MessageRandom: buf.readUInt32LE(0),
    Random: buf.readUInt32LE(4),
    PackedRandom: buf.readUInt32LE(8),
    GorgonRandom: buf.readUInt16LE(12),
    HeliosRandom: buf.readUInt32LE(12),
  };
}

function medusaV5Env(ts, deviceID, env, rnd) {
  if (env.Device !== null && env.Device !== undefined) {
    const d = env.Device;
    const uptime = Math.max(1, ts - Math.floor(env.LaunchMillis / 1000));
    const version = d.AppVersion === undefined || d.AppVersion === "" ? MEDUSA_NOT_SET : d.AppVersion;
    return concat(
      protoSInt(1, uptime),
      protoString(6, MEDUSA_V5_ENV_VERSION),
      protoSInt(7, env.PID),
      protoString(8, env.Channel),
      protoBytes(12, medusaV5DeviceBlock(deviceID, env, ts * 1000 + (rnd.Message % 1000))),
      protoEmpty(13),
      protoString(14, version),
      protoSInt(15, env.PPID),
      protoSInt(18, ts + env.Clock18),
      protoSInt(19, ts + env.Clock19),
      protoSInt(20, ts + env.Clock20),
    );
  }
  return concat(
    protoString(6, MEDUSA_V5_ENV_VERSION),
    protoSInt(7, env.PID),
    protoString(8, env.Channel),
    protoBytes(12, medusaV5Device(deviceID, env)),
    protoEmpty(13),
    protoString(14, MEDUSA_NOT_SET),
    protoSInt(15, env.PPID),
    protoSInt(18, ts + env.Clock18),
    protoSInt(19, ts + env.Clock19),
    protoSInt(20, ts + env.Clock20),
  );
}

function medusaV5Message(input, deviceID, env, rnd, flags) {
  const ts = input.ts;
  let counters = concat(
    protoSInt(1, MEDUSA_UNSET_COUNT),
    protoSInt(2, MEDUSA_UNSET_COUNT),
    protoSInt(3, MEDUSA_UNSET_COUNT),
    protoSInt(5, MEDUSA_UNSET_COUNT),
  );
  let appVersion = Buffer.alloc(0);
  if (env.Device !== null && env.Device !== undefined) {
    counters = concat(
      protoSInt(1, nextMedusaCount()),
      protoSInt(2, 5),
      protoSInt(3, MEDUSA_UNSET_COUNT),
      protoSInt(5, MEDUSA_UNSET_COUNT),
    );
    appVersion = protoString(7, env.Device.AppVersion);
  }
  return concat(
    protoBytes(1, PLAYBACK_V5_MAGIC),
    protoSInt(2, MEDUSA_V5_VERSION),
    protoSInt(3, rnd.Message),
    protoString(4, APP_ID),
    protoString(5, deviceID),
    protoString(6, PLAYBACK_V5_LICENSE),
    appVersion,
    protoString(8, MEDUSA_V5_SDK_VERSION),
    protoSInt(9, MEDUSA_V5_SDK_CODE),
    protoBytes(10, flags),
    protoSInt(12, ts),
    protoBytes(13, input.digest),
    protoBytes(14, input.querySM3.subarray(0, 6)),
    protoBytes(15, counters),
    protoSInt(17, ts),
    protoString(20, "none"),
    protoSInt(21, env.Status),
    protoBytes(23, medusaV5Env(ts, deviceID, env, rnd)),
    protoString(24, medusaV5JSON(env)),
  );
}

function sealMedusaV5(message, input, rnd, flags) {
  const ts = input.ts;
  const kh = keyHash(PLAYBACK_V5_SIGN_KEY, rnd.Key);
  const transformed = Buffer.concat([Buffer.from(flags), xmxor(message, kh.hash)]);
  transformed.reverse();
  for (let i = 0; i < transformed.length; i++) transformed[i] ^= kh.seed[(~i) & 3];
  const check = (0x18000001 | ((input.querySM3[0] & 63) << 14) | ((input.digest[0] & 63) << 8)) >>> 0;
  const packed = Buffer.concat([
    Buffer.from([MEDUSA_V5_PACKED_HEAD]),
    le32(rnd.Packed),
    le32(check),
    transformed,
    Buffer.from([(rnd.Key >>> 16) & 255, (rnd.Key >>> 24) & 255]),
  ]);
  const key = md5Raw(PLAYBACK_V5_SIGN_KEY.subarray(0, 16));
  const iv = md5Raw(PLAYBACK_V5_SIGN_KEY.subarray(16, 32));
  const encrypted = encryptPlaybackV5(packed, key, iv, ts);
  const prefix = Buffer.concat([le32(MEDUSA_V5_VERSION), PLAYBACK_V5_MAGIC]);
  for (let i = 0; i < prefix.length; i++) prefix[i] ^= (ts >>> ((i & 3) * 8)) & 255;
  return Buffer.concat([
    prefix,
    Buffer.from([rnd.Key & 255, (rnd.Key >>> 8) & 255, 0, 1]),
    encrypted,
  ]).toString("base64");
}

function assembleMedusaV5WithFlags(input, deviceID, env, rnd, flags) {
  return sealMedusaV5(medusaV5Message(input, deviceID, env, rnd, flags), input, rnd, flags);
}

function assembleMedusaV5(input, deviceID, env, rnd) {
  return assembleMedusaV5WithFlags(input, deviceID, env, rnd, envFlags(env));
}

function newMedusaV5Input(query, body, ts) {
  const querySM3 = sm3Sum(Buffer.from(query, "utf8"));
  const bodyMD5 = body !== null && body !== undefined ? md5Raw(body) : Buffer.alloc(16);
  const made = f13V5(querySM3, bodyMD5, ts);
  return {
    input: { querySM3: querySM3, bodyMD5: bodyMD5, digest: made.digest, ts: ts >>> 0 },
    ok: made.ok,
    variant: made.variant,
  };
}

// ---------------------------------------------------------------------------
// Request signing
// ---------------------------------------------------------------------------

function normalizePairs(pairs) {
  if (!Array.isArray(pairs)) throw new TypeError("pairs must be an array of [key, value] pairs");
  return pairs.map(function (pair) {
    if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("each pair must be [key, value]");
    return [String(pair[0]), String(pair[1])];
  });
}

function requireNowMillis(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError("nowMillis must be a finite number");
  return Math.trunc(n);
}

function signRequestWithEnv(path, pairs, nowMillis, deviceID, versionName, body, entropy, envFn) {
  const now = requireNowMillis(nowMillis);
  const ent = entropy ? Object.assign({}, entropy) : drawEntropy(now);
  const hasBody = body !== null && body !== undefined;
  const bodyBuf = hasBody ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : null;
  const base = BigInt.asUintN(64, BigInt(now));
  let query = "";
  let ticket = 0n;
  let khronos = 0;
  let medusaIn = null;
  for (let offset = 0n; offset < 256n; offset += 1n) {
    ticket = BigInt.asUintN(64, base + offset);
    khronos = Number((ticket / 1000n) & 0xffffffffn);
    const withTicket = pairs.map(function (pair) { return [pair[0], pair[1]]; });
    const khronosText = String(ticket / 1000n);
    withTicket.push(["ts", khronosText], ["_rticket", String(ticket)]);
    query = encodeQuery(withTicket);
    const made = newMedusaV5Input(query, bodyBuf, khronos);
    medusaIn = made.input;
    if (made.ok) break;
  }
  if (!ent.NowSecs) ent.NowSecs = khronos;
  let env;
  let flags;
  if (envFn) {
    const chosen = envFn(query, deviceID);
    env = chosen && chosen.env !== undefined ? chosen.env : chosen;
    flags = chosen && chosen.flags !== undefined ? chosen.flags : envFlags(env);
  } else {
    env = requestMedusaEnv(query, deviceID);
    flags = envFlags(env);
  }
  const rnd = medusaRandom(ent);
  const headers = {
    "Accept": "application/json; charset=utf-8,application/x-protobuf",
    "x-xs-from-web": "0",
    "x-ss-req-ticket": String(ticket),
    "x-tt-request-tag": "t=0;n=0",
    "sdk-version": "2",
    "passport-sdk-version": "50561",
    "x-vc-bdturing-sdk-version": "3.7.2.cn",
    "x-khronos": String(khronos),
    "x-ladon": be32(khronos).toString("base64"),
    "x-argus": le32(khronos).toString("base64"),
    "x-gorgon": xGorgonFlags(query, bodyBuf, hasBody, khronos, (ent.GorgonRandom || 0) >>> 0, flags),
    "x-helios": heliosV5(khronos, (ent.HeliosRandom || 0) >>> 0),
    "x-medusa": assembleMedusaV5WithFlags(medusaIn, deviceID, env, rnd, flags),
    "x-tt-dt": "",
  };
  if (hasBody) {
    headers["Content-Type"] = "application/json; charset=UTF-8";
    headers["x-ss-stub"] = md5Raw(bodyBuf).toString("hex").toUpperCase();
  }
  return { query: query, headers: headers };
}

function signGET(options) {
  if (!options || typeof options !== "object") throw new TypeError("signGET expects an options object");
  const pairs = normalizePairs(options.pairs === undefined ? [] : options.pairs);
  const now = requireNowMillis(options.nowMillis);
  const deviceId = options.deviceId === undefined || options.deviceId === null ? "" : String(options.deviceId);
  const versionName = options.versionName === undefined || options.versionName === null ? "" : String(options.versionName);
  const path = options.path === undefined ? "/reading/bookapi/search/tab/v" : String(options.path);
  return signRequestWithEnv(path, pairs, now, deviceId, versionName, null, null, null);
}

function signPOST(options) {
  if (!options || typeof options !== "object") throw new TypeError("signPOST expects an options object");
  const body = options.body;
  if (body === null || body === undefined) throw new TypeError("signPOST requires body (the gzip bytes to sign)");
  const pairs = normalizePairs(options.pairs === undefined ? [] : options.pairs);
  const now = requireNowMillis(options.nowMillis);
  const deviceId = options.deviceId === undefined || options.deviceId === null ? "" : String(options.deviceId);
  const versionName = options.versionName === undefined || options.versionName === null ? "" : String(options.versionName);
  const path = options.path === undefined ? "/reading/bookapi/search/tab/v" : String(options.path);
  return signRequestWithEnv(path, pairs, now, deviceId, versionName, body, null, null);
}

module.exports = { signGET: signGET, signPOST: signPOST };

Object.defineProperty(module.exports, "_internals", {
  enumerable: false,
  configurable: false,
  writable: false,
  value: Object.freeze({
    encodeQuery: encodeQuery,
    encodeComponent: encodeComponent,
    sm3Sum: sm3Sum,
    md5Raw: md5Raw,
    getIV: getIV,
    xGorgon: xGorgon,
    xGorgonFlags: xGorgonFlags,
    heliosV5: heliosV5,
    keyHash: keyHash,
    xmxor: xmxor,
    f13V5Variant: f13V5Variant,
    f13V5Supported: f13V5Supported,
    f13V5: f13V5,
    f13V5HeadMD5: f13V5HeadMD5,
    f13V5HeadSHA: f13V5HeadSHA,
    f13V5Tail: f13V5Tail,
    newMedusaV5Input: newMedusaV5Input,
    medusaV5Message: medusaV5Message,
    medusaV5Env: medusaV5Env,
    medusaV5DeviceBlock: medusaV5DeviceBlock,
    medusaV5Device: medusaV5Device,
    medusaV5JSON: medusaV5JSON,
    assembleMedusaV5: assembleMedusaV5,
    assembleMedusaV5WithFlags: assembleMedusaV5WithFlags,
    sealMedusaV5: sealMedusaV5,
    encryptPlaybackV5: encryptPlaybackV5,
    medusaDeviceOf: medusaDeviceOf,
    defaultMedusaEnv: defaultMedusaEnv,
    medusaRandom: medusaRandom,
    drawEntropy: drawEntropy,
    signRequestWithEnv: signRequestWithEnv,
    MEDUSA_EMULATOR_FLAGS: MEDUSA_EMULATOR_FLAGS,
    MEDUSA_DEVICE_FLAGS: MEDUSA_DEVICE_FLAGS,
  }),
});
