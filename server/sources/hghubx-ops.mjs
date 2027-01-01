// HGhubX v1 宿主侧纯函数：HTML/CSS 选择器查询与 host.crypto 的 Node 实现。
// HTML 解析与选择器语义对齐 HGhubX 官方 scripts/verify-source.mjs 参考实现。
import crypto from "node:crypto";
import zlib from "node:zlib";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HTML_RESULTS = 5000;
const VOID_TAGS = new Set(["area", "base", "basefont", "br", "col", "embed", "frame", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function decodeHtmlEntities(str) {
  const safeCodePoint = (cp, fallback) => (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : fallback);
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (full, hex) => safeCodePoint(parseInt(hex, 16), full))
    .replace(/&#(\d+);/g, (full, dec) => safeCodePoint(parseInt(dec, 10), full));
}

function parseHtmlTree(html) {
  const root = { tag: "#root", attrs: {}, children: [], parent: null, innerStart: 0, innerEnd: html.length };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^<>'"=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
  let lastIndex = 0;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const parent = stack[stack.length - 1];
    if (m.index > lastIndex) {
      const text = html.slice(lastIndex, m.index);
      if (text) parent.children.push({ text });
    }
    lastIndex = tokenRe.lastIndex;
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closeTag = m[1].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === closeTag) {
          stack[i].innerEnd = m.index;
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const tag = m[2].toLowerCase();
    const attrSrc = m[3] || "";
    const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
    const attrs = {};
    const attrRe = /([^\s=/>"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrSrc)) !== null) {
      const key = am[1].toLowerCase();
      const val = am[2] ?? am[3] ?? am[4] ?? "";
      attrs[key] = decodeHtmlEntities(val);
    }
    const node = { tag, attrs, children: [], parent, innerStart: tokenRe.lastIndex, innerEnd: tokenRe.lastIndex };
    parent.children.push(node);
    if (!selfClose) {
      if (tag === "script" || tag === "style") {
        const endRe = new RegExp(`</${tag}\\s*>`, "i");
        const rest = html.slice(tokenRe.lastIndex);
        const em = endRe.exec(rest);
        if (em) {
          node.innerEnd = tokenRe.lastIndex + em.index;
          const body = rest.slice(0, em.index);
          if (body) node.children.push({ text: body });
          tokenRe.lastIndex = node.innerEnd + em[0].length;
          lastIndex = tokenRe.lastIndex;
        }
      } else {
        stack.push(node);
      }
    }
  }
  if (lastIndex < html.length) {
    stack[stack.length - 1].children.push({ text: html.slice(lastIndex) });
  }
  while (stack.length > 1) {
    stack.pop().innerEnd = html.length;
  }
  return root;
}

function nodeText(node) {
  let out = "";
  for (const child of node.children) {
    if ("text" in child) out += decodeHtmlEntities(child.text);
    else if (child.tag !== "script" && child.tag !== "style") out += nodeText(child);
  }
  return out;
}

function matchSimpleSelector(node, sel) {
  if (!node || !node.tag || node.tag === "#root") return false;
  let rest = sel.trim();
  const pseudoMatch = rest.match(/:(first-child|last-child|nth-child\(\s*(\d+)\s*\))$/i);
  if (pseudoMatch) {
    rest = rest.slice(0, pseudoMatch.index);
    const siblings = (node.parent?.children || []).filter((c) => c.tag);
    const pos = siblings.indexOf(node);
    const kind = pseudoMatch[1].toLowerCase();
    if (kind === "first-child" && pos !== 0) return false;
    if (kind === "last-child" && pos !== siblings.length - 1) return false;
    if (kind.startsWith("nth-child") && pos + 1 !== Number(pseudoMatch[2])) return false;
  }
  const attrChecks = [];
  rest = rest.replace(/\[([^\]]+)\]/g, (_, body) => {
    const m = body.match(/^\s*([^\s~|^$*=]+)(?:\s*([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?\s*$/);
    if (m) attrChecks.push({ name: m[1].toLowerCase(), op: m[2] || "", val: m[3] ?? m[4] ?? m[5] ?? "" });
    return "";
  });
  const tagMatch = rest.match(/^([a-zA-Z][\w:-]*|\*)/);
  if (tagMatch) {
    if (tagMatch[1] !== "*" && node.tag !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const idClasses = rest.match(/[#.][^#.]+/g) || [];
  const nodeClasses = String(node.attrs.class || "").trim().split(/\s+/).filter(Boolean);
  for (const tok of idClasses) {
    if (tok[0] === "#" && node.attrs.id !== tok.slice(1)) return false;
    if (tok[0] === "." && !nodeClasses.includes(tok.slice(1))) return false;
  }
  for (const a of attrChecks) {
    if (!(a.name in node.attrs)) return false;
    const actual = node.attrs[a.name];
    if (a.op === "=" && actual !== a.val) return false;
    if (a.op === "^=" && !actual.startsWith(a.val)) return false;
    if (a.op === "$=" && !actual.endsWith(a.val)) return false;
    if (a.op === "*=" && !actual.includes(a.val)) return false;
    if (a.op === "~=" && !actual.split(/\s+/).includes(a.val)) return false;
    if (a.op === "|=" && !(actual === a.val || actual.startsWith(`${a.val}-`))) return false;
  }
  return true;
}

function matchCompoundChain(node, parts) {
  let idx = parts.length - 1;
  if (!matchSimpleSelector(node, parts[idx].sel)) return false;
  let cur = node;
  while (idx > 0) {
    const comb = parts[idx].comb;
    idx -= 1;
    const targetSel = parts[idx].sel;
    if (comb === ">") {
      cur = cur.parent;
      if (!cur || !matchSimpleSelector(cur, targetSel)) return false;
    } else {
      let anc = cur.parent;
      let found = null;
      while (anc && anc.tag !== "#root") {
        if (matchSimpleSelector(anc, targetSel)) { found = anc; break; }
        anc = anc.parent;
      }
      if (!found) return false;
      cur = found;
    }
  }
  return true;
}

function splitSelectorChain(raw) {
  const tokens = [];
  let buf = "";
  let inBracket = 0;
  let quote = "";
  let comb = " ";
  const flush = (nextComb) => {
    const t = buf.trim();
    if (t) tokens.push({ comb, sel: t });
    buf = "";
    comb = nextComb;
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      buf += ch;
      if (ch === quote && raw[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === "[") { inBracket++; buf += ch; continue; }
    if (ch === "]") { inBracket = Math.max(0, inBracket - 1); buf += ch; continue; }
    if (!inBracket && ch === ">") { flush(">"); continue; }
    if (!inBracket && /\s/.test(ch)) {
      if (buf.trim()) flush(" ");
      continue;
    }
    buf += ch;
  }
  flush(" ");
  return tokens;
}

function runHtmlQuery(html, selector) {
  const src = String(html ?? "");
  const sel = String(selector ?? "").trim();
  if (Buffer.byteLength(src) > MAX_RESPONSE_BYTES) throw new Error("HTML_TOO_LARGE (> 2 MiB)");
  if (!sel || Buffer.byteLength(sel) > 256) throw new Error("INVALID_SELECTOR");
  const groups = sel.split(",").map((g) => splitSelectorChain(g.trim())).filter((g) => g.length > 0);
  const tree = parseHtmlTree(src);
  const out = [];
  const walk = (node) => {
    if (out.length >= MAX_HTML_RESULTS) return;
    if (node.tag && node.tag !== "#root" && groups.some((g) => matchCompoundChain(node, g))) {
      out.push({
        text: nodeText(node).trim(),
        html: src.slice(node.innerStart, node.innerEnd),
        attrs: { ...node.attrs },
      });
    }
    for (const child of node.children) {
      if (child.tag) walk(child);
      if (out.length >= MAX_HTML_RESULTS) return;
    }
  };
  walk(tree);
  return out;
}

const AES_BITS = new Set([128, 192, 256]);
const HASH_ALGS = new Set(["md5", "sha1", "sha224", "sha256", "sha384", "sha512"]);
const GCM_NONCE_RE = /^[A-Za-z0-9+/_-]+=*$/;
function hgErr(message, code) { const e = new Error(message); if (code) e.code = code; return e; }
function normAlg(alg) {
  const a = String(alg || "sha256").trim().toLowerCase().replace(/[-_]/g, "");
  if (a === "sha256") return "sha256";
  if (a === "sha1") return "sha1";
  if (a === "sha224") return "sha224";
  if (a === "sha384") return "sha384";
  if (a === "sha512") return "sha512";
  if (a === "md5") return "md5";
  throw hgErr("不支持的算法: " + alg, "INVALID_ALG");
}
function hasField(obj, prefix) {
  if (!obj || typeof obj !== "object") return false;
  for (const suffix of ["B64Url", "B64", "Hex", "Utf8"]) if (typeof obj[prefix + suffix] === "string") return true;
  return false;
}
function decodeOne(kind, value) {
  const s = String(value);
  if (kind === "Utf8") return Buffer.from(s, "utf8");
  if (kind === "Hex") return Buffer.from(s.replace(/\s+/g, ""), "hex");
  if (kind === "B64") return Buffer.from(s, "base64");
  if (kind === "B64Url") return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  throw hgErr("未知编码", "INVALID_INPUT");
}
// Rust 侧字节字段优先级：B64Url → B64 → Hex → Utf8。prefix 可为数组（按顺序尝试）。
function decodeCryptoInput(obj, prefix = "data") {
  if (typeof obj === "string") return Buffer.from(obj, "utf8");
  if (Buffer.isBuffer(obj)) return obj;
  if (Array.isArray(obj)) return Buffer.from(obj);
  if (obj && ArrayBuffer.isView(obj)) return Buffer.from(obj.buffer, obj.byteOffset, obj.byteLength);
  if (obj instanceof ArrayBuffer) return Buffer.from(obj);
  if (!obj || typeof obj !== "object") return Buffer.alloc(0);
  const prefixes = Array.isArray(prefix) ? prefix : [prefix];
  for (const p of prefixes) {
    for (const suffix of ["B64Url", "B64", "Hex", "Utf8"]) {
      const key = p + suffix;
      if (typeof obj[key] === "string") return decodeOne(suffix, obj[key]);
    }
  }
  return Buffer.alloc(0);
}
function requireBytes(obj, prefix, label) {
  const has = (Array.isArray(prefix) ? prefix : [prefix]).some((p) => hasField(obj, p)) || typeof obj === "string";
  if (!has) throw hgErr("缺少字段: " + label, "MISSING_FIELD");
  return decodeCryptoInput(obj, prefix);
}
function encodeOut(buf) {
  const b = Buffer.from(buf);
  return { ciphertextB64: b.toString("base64"), ciphertextB64Url: b.toString("base64url"), ciphertextHex: b.toString("hex") };
}
function encodeDerived(buf) {
  const b = Buffer.from(buf);
  return { b64: b.toString("base64"), b64url: b.toString("base64url"), hex: b.toString("hex") };
}
function decodeDerivedOut(buf) {
  const b = Buffer.from(buf);
  return { plaintextUtf8: b.toString("utf8"), plaintextB64: b.toString("base64"), plaintextHex: b.toString("hex") };
}
function aesAlg(mode, keyLen, bits) {
  const b = Number(bits) || keyLen * 8;
  if (!AES_BITS.has(b) || keyLen * 8 !== b) throw hgErr("INVALID_AES_KEY_LENGTH", "INVALID_AES_KEY_LENGTH");
  return "aes-" + b + "-" + mode;
}
function aesEnc(mode, req) {
  req = req || {};
  const key = requireBytes(req, "key", "key");
  const iv = mode === "ecb" ? null : requireBytes(req, "iv", "iv");
  const plain = decodeCryptoInput(req, "plaintext");
  if ((mode === "cbc" || mode === "ctr") && (!iv || iv.length !== 16)) throw hgErr("INVALID_AES_IV", "INVALID_AES_IV");
  const cipher = crypto.createCipheriv(aesAlg(mode, key.length, req.bits), key, iv);
  if (mode !== "ctr" && (req.padding === "none" || req.noPadding === true)) cipher.setAutoPadding(false);
  return encodeOut(Buffer.concat([cipher.update(plain), cipher.final()]));
}
function aesDec(mode, req) {
  req = req || {};
  const key = requireBytes(req, "key", "key");
  const iv = mode === "ecb" ? null : requireBytes(req, "iv", "iv");
  const ct = decodeCryptoInput(req, "ciphertext");
  if ((mode === "cbc" || mode === "ctr") && (!iv || iv.length !== 16)) throw hgErr("INVALID_AES_IV", "INVALID_AES_IV");
  const decipher = crypto.createDecipheriv(aesAlg(mode, key.length, req.bits), key, iv);
  if (mode !== "ctr" && (req.padding === "none" || req.noPadding === true)) decipher.setAutoPadding(false);
  const out = Buffer.concat([decipher.update(ct), decipher.final()]);
  return decodeDerivedOut(out);
}
function gcmAad(req) {
  for (const p of ["aad"]) {
    if (hasField(req, p)) return decodeCryptoInput(req, p);
  }
  return null;
}
function gcmNonce(req) { return decodeCryptoInput(req, ["nonce", "iv"]); }
function gcmEnc(req) {
  req = req || {};
  const key = requireBytes(req, "key", "key");
  const nonce = gcmNonce(req);
  if (!nonce || nonce.length !== 12) throw hgErr("INVALID_GCM_NONCE", "INVALID_GCM_NONCE");
  const plain = decodeCryptoInput(req, "plaintext");
  const cipher = crypto.createCipheriv(aesAlg("gcm", key.length, req.bits), key, nonce);
  const aad = gcmAad(req); if (aad && aad.length) cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([body, tag]);
  return Object.assign(encodeOut(combined), { tagB64: tag.toString("base64"), tagB64Url: tag.toString("base64url"), tagHex: tag.toString("hex") });
}
function gcmDec(req) {
  req = req || {};
  const key = requireBytes(req, "key", "key");
  const nonce = gcmNonce(req);
  if (!nonce || nonce.length !== 12) throw hgErr("INVALID_GCM_NONCE", "INVALID_GCM_NONCE");
  let ct = Buffer.from(decodeCryptoInput(req, "ciphertext"));
  let tag = null;
  if (hasField(req, "tag")) tag = Buffer.from(decodeCryptoInput(req, "tag"));
  if (!tag) { if (ct.length < 16) throw hgErr("SRC_RUNTIME: AES-256-GCM decryption failed", "GCM_DECRYPT_FAILED"); tag = ct.subarray(ct.length - 16); ct = ct.subarray(0, ct.length - 16); }
  if (tag.length !== 16) throw hgErr("SRC_RUNTIME: AES-256-GCM decryption failed", "GCM_DECRYPT_FAILED");
  let decipher;
  try {
    decipher = crypto.createDecipheriv(aesAlg("gcm", key.length, req.bits), key, nonce);
    const aad = gcmAad(req); if (aad && aad.length) decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]);
    return decodeDerivedOut(out);
  } catch (e) { throw hgErr("SRC_RUNTIME: AES-256-GCM decryption failed", "GCM_DECRYPT_FAILED"); }
}
function hashOf(alg, data) { return crypto.createHash(normAlg(alg)).update(decodeCryptoInput(data, "data")).digest(); }
function hmacOf(alg, req) {
  req = req || {};
  const key = requireBytes(req, "key", "key");
  const data = decodeCryptoInput(req, "data");
  return crypto.createHmac(normAlg(alg), key).update(data).digest();
}
function asBytes(buf) { return { __hgBytes: Buffer.from(buf).toString("base64") }; }
function byteInput(v) {
  if (typeof v === "string") return Buffer.from(v, "utf8");
  if (Buffer.isBuffer(v)) return v;
  if (v && typeof v === "object" && typeof v.__hgBytes === "string") return Buffer.from(v.__hgBytes, "base64");
  if (v instanceof ArrayBuffer) return Buffer.from(v);
  if (v && ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return Buffer.from(v);
  return Buffer.alloc(0);
}
let ecdhSeq = 0;
const ecdhHandles = new Map();
const ECDH_MAX_CREATE = 16;
function decompressWith(fn, req, maxBytes) {
  const input = typeof req === "string" ? Buffer.from(req, "utf8") : decodeCryptoInput(req, "data");
  const limit = Math.max(1, Math.min(8 * 1024 * 1024, Number(req && req.maxBytes) || maxBytes || 8 * 1024 * 1024));
  const out = fn(input, { maxOutputLength: limit });
  return { b64: out.toString("base64"), b64url: out.toString("base64url"), hex: out.toString("hex"), text: out.toString("utf8"), utf8: out.toString("utf8") };
}
function compressWith(fn, req) {
  let input; let level = 6;
  if (typeof req === "string") input = Buffer.from(req, "utf8");
  else { req = req || {}; input = decodeCryptoInput(req, "data"); if (Number.isFinite(Number(req.level))) level = Math.max(0, Math.min(9, Math.floor(Number(req.level)))); }
  const out = fn(input, { level });
  return encodeDerived(out);
}
const CRYPTO_METHODS = {
  md5Hex: (s) => crypto.createHash("md5").update(String(s == null ? "" : s), "utf8").digest("hex"),
  sha1Hex: (s) => crypto.createHash("sha1").update(String(s == null ? "" : s), "utf8").digest("hex"),
  sha256Hex: (s) => crypto.createHash("sha256").update(String(s == null ? "" : s), "utf8").digest("hex"),
  sha384Hex: (s) => crypto.createHash("sha384").update(String(s == null ? "" : s), "utf8").digest("hex"),
  sha512Hex: (s) => crypto.createHash("sha512").update(String(s == null ? "" : s), "utf8").digest("hex"),
  hash: (a, b) => { const req = a && typeof a === "object" ? a : b; const alg = a && typeof a === "object" ? a.alg : a; return encodeDerived(hashOf(alg, req)); },
  hashHex: (alg, data) => hashOf(alg, data).toString("hex"),
  hmacMd5: (req) => { const b = hmacOf("md5", req); return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") }; },
  hmacSha1: (req) => { const b = hmacOf("sha1", req); return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") }; },
  hmacSha256: (req) => { const b = hmacOf("sha256", req); return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") }; },
  hmacSha512: (req) => { const b = hmacOf("sha512", req); return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") }; },
  hmac: (a, b) => { const req = a && typeof a === "object" ? a : b; const alg = a && typeof a === "object" ? a.alg : a; return encodeDerived(hmacOf(alg, req)); },
  aesCbcEncrypt: (req) => aesEnc("cbc", req),
  aesCbcDecrypt: (req) => aesDec("cbc", req),
  aesEcbEncrypt: (req) => aesEnc("ecb", req),
  aesEcbDecrypt: (req) => aesDec("ecb", req),
  aesCtrEncrypt: (req) => aesEnc("ctr", req),
  aesCtrDecrypt: (req) => aesDec("ctr", req),
  aesGcmEncrypt: gcmEnc,
  aesGcmDecrypt: gcmDec,
  aes256GcmEncrypt: (req) => gcmEnc(Object.assign({}, req, { bits: 256 })),
  aes256GcmDecrypt: (req) => gcmDec(Object.assign({}, req, { bits: 256 })),
  pbkdf2: (req) => {
    req = req || {};
    const password = requireBytes(req, "password", "password");
    const salt = decodeCryptoInput(req, "salt");
    const iterations = Math.max(1, Math.min(250000, Math.floor(Number(req.iterations) || 10000)));
    const len = Math.max(1, Math.min(256, Math.floor(Number(req.len ?? req.keyLen) || 32)));
    return encodeDerived(crypto.pbkdf2Sync(password, salt, iterations, len, normAlg(req.alg)));
  },
  hkdf: (req) => {
    req = req || {};
    let ikm = hasField(req, "ikm") ? decodeCryptoInput(req, "ikm") : hasField(req, "key") ? decodeCryptoInput(req, "key") : null;
    if (!ikm || !ikm.length) throw hgErr("缺少字段: ikm", "MISSING_FIELD");
    const salt = decodeCryptoInput(req, "salt");
    const info = decodeCryptoInput(req, "info");
    const len = Math.max(1, Math.min(1024, Math.floor(Number(req.len ?? req.keyLen) || 32)));
    return encodeDerived(Buffer.from(crypto.hkdfSync(normAlg(req.alg), ikm, salt, info, len)));
  },
  randomBytes: (len = 16) => { const n = Math.max(1, Math.min(256, Math.floor(Number(len) || 16))); return encodeDerived(crypto.randomBytes(n)); },
  gzipCompress: (req) => compressWith(zlib.gzipSync, req),
  gzip: (req) => compressWith(zlib.gzipSync, req),
  gzipDecompress: (req) => decompressWith(zlib.gunzipSync, req),
  gunzip: (req) => decompressWith(zlib.gunzipSync, req),
  zlibDeflate: (req) => compressWith(zlib.deflateSync, req),
  zlibInflate: (req) => decompressWith(zlib.inflateSync, req),
  deflateRaw: (req) => compressWith(zlib.deflateRawSync, req),
  inflateRaw: (req) => decompressWith(zlib.inflateRawSync, req),
  base64Encode: (s) => { const b = Buffer.from(String(s == null ? "" : s), "utf8"); return { b64: b.toString("base64"), b64url: b.toString("base64url") }; },
  base64Decode: (s) => Buffer.from(String(s == null ? "" : s), "base64").toString("utf8"),
  base64EncodeBytes: (v) => { const b = byteInput(v); return { b64: b.toString("base64"), b64url: b.toString("base64url") }; },
  base64DecodeBytes: (s) => asBytes(Buffer.from(String(s == null ? "" : s).replace(/-/g, "+").replace(/_/g, "/"), "base64")),
  utf8ToBytes: (s) => asBytes(Buffer.from(String(s == null ? "" : s), "utf8")),
  bytesToUtf8: (v) => byteInput(v).toString("utf8"),
  hexEncodeBytes: (v) => byteInput(v).toString("hex"),
  hexDecodeBytes: (s) => asBytes(Buffer.from(String(s == null ? "" : s).replace(/\s+/g, ""), "hex")),
  base64ToHex: (s) => Buffer.from(String(s == null ? "" : s), "base64").toString("hex"),
  hexToBase64: (s) => { const b = Buffer.from(String(s == null ? "" : s), "hex"); return { b64: b.toString("base64"), b64url: b.toString("base64url") }; },
  utf8ToHex: (s) => Buffer.from(String(s == null ? "" : s), "utf8").toString("hex"),
  hexToUtf8: (s) => Buffer.from(String(s == null ? "" : s), "hex").toString("utf8"),
  ecdhP256Create: () => {
    if (ecdhHandles.size >= ECDH_MAX_CREATE) throw hgErr("ECDH 临时密钥数量已达上限", "ECDH_LIMIT");
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    const pub = ecdh.getPublicKey(null, "uncompressed");
    const handle = ++ecdhSeq;
    ecdhHandles.set(handle, ecdh);
    if (ecdhHandles.size > ECDH_MAX_CREATE) { const first = ecdhHandles.keys().next().value; ecdhHandles.delete(first); }
    return { handle, publicKeyB64Url: pub.toString("base64url"), publicKeyB64: pub.toString("base64") };
  },
  ecdhP256Derive: (handle, peerPubB64Url, saltB64Url, infos) => {
    const ecdh = ecdhHandles.get(Number(handle));
    if (!ecdh) throw hgErr("ECDH 句柄无效或已使用", "ECDH_HANDLE");
    if (!Array.isArray(infos) || infos.length < 1 || infos.length > 8) throw hgErr("infos 数量必须为 1~8", "INVALID_INPUT");
    ecdhHandles.delete(Number(handle));
    const peer = decodeB64Flexible(String(peerPubB64Url || ""));
    const salt = decodeB64Flexible(String(saltB64Url || ""));
    let shared;
    try { shared = ecdh.computeSecret(peer); } catch (e) { throw hgErr("ECDH 共享密钥计算失败", "ECDH_DERIVE"); }
    const keys = [];
    for (const info of infos) keys.push(Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(String(info), "utf8"), 32)).toString("base64"));
    return keys;
  },
};
function decodeB64Flexible(s) {
  const clean = String(s || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(clean, "base64");
}
export function runHgCrypto(method, args) {
  const fn = CRYPTO_METHODS[method];
  if (typeof fn !== "function") throw hgErr("不支持的 crypto 方法: " + method, "METHOD_NOT_SUPPORTED");
  return fn.apply(null, Array.isArray(args) ? args : []);
}
export { runHtmlQuery };
