// Offline unit tests for server/account-client.mjs and server/account-device.mjs.
// Run: node server/tests/account-client.test.mjs
//
// No network and no real credentials: fetch/time/sleep are injected, fixtures are synthetic.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ACCOUNT_API_BASE, ACCOUNT_DEVICE_DEFAULTS, AUTH_COOKIE_NAMES, AccountClientError,
  COOLDOWN_DEFAULT_SECONDS, DEFAULT_READBACK_DELAYS, FAVORITE_PAGE_SIZE, MAX_ACCOUNT_BODY_BYTES,
  MAX_FAVORITE_PAGES, MAX_PASSPORT_BODY_BYTES, MAX_QR_IMAGE_BYTES, MAX_QR_REDIRECTS, PASSPORT_BASE,
  PASSPORT_TRUSTED_HOSTS, QR_PATHS, buildAccountUserAgent, buildCookieSession, cooldownSecondsFrom,
  createAccountClient, createCookieJar, decodeQRImage, deviceQueryPairs, parseCloudFavorites,
  parseCloudProgress, parseTimestamp, qrExpiryMs, trustedRedirect, validHeaderToken,
} from "../account-client.mjs";
import {
  ACCOUNT_DEVICE_FILE, MAX_REGISTER_RESPONSE_BYTES, REGISTER_API, REGISTER_SALT, REGISTER_USER_AGENT,
  buildRegisterRequest, loadAccountDevice, readAccountDeviceFile, registerAccountDevice, saveAccountDevice,
} from "../account-device.mjs";

const NOW = 1700000000000;
const DEVICE = { deviceId: "700000000000000001", iid: "700000000000000002", cdid: "cdid-test-1", openudid: "0123456789abcdef" };
const SESSION = { cookie: "sessionid=SESSIONSECRET; sid_tt=TOKENSECRET", token: "TOKEN_HEADER_SECRET" };
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_B64 = Buffer.concat([PNG_MAGIC, Buffer.from("synthetic-qr-pixels")]).toString("base64");
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeHeaders(extra) {
  const h = new Headers();
  for (const [k, v] of Object.entries(extra || {})) {
    if (Array.isArray(v)) { for (const item of v) h.append(k, item); }
    else if (v !== undefined && v !== null) h.set(k, String(v));
  }
  return h;
}

function bytesResponse(bytes, opts) {
  const o = opts || {};
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), "utf8");
  return {
    status: o.status === undefined ? 200 : o.status,
    headers: makeHeaders(o.headers),
    body: new ReadableStream({ start(c) { if (buf.length > 0) c.enqueue(new Uint8Array(buf)); c.close(); } }),
  };
}

function jsonResponse(obj, opts) {
  const o = opts || {};
  const text = typeof obj === "string" ? obj : JSON.stringify(obj);
  const headers = Object.assign({ "content-type": "application/json" }, o.headers || {});
  return bytesResponse(Buffer.from(text, "utf8"), { status: o.status, headers });
}

function errorResponse(status, headers) {
  return {
    status,
    headers: makeHeaders(headers),
    body: { cancel() { return Promise.resolve(); } },
    async text() { return ""; },
  };
}

function headerOf(headers, name) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

function countHeader(headers, name) {
  const lower = name.toLowerCase();
  let n = 0;
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === lower) n++;
  }
  return n;
}

function queryFromPairs(pairs) {
  const enc = (v) => encodeURIComponent(String(v)).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
  return pairs.map((p) => enc(p[0]) + "=" + enc(p[1])).join("&");
}

function makeSigner(record) {
  return {
    signGET(args) {
      record.push({ kind: "GET", args });
      return {
        query: queryFromPairs(args.pairs) + "&x-sig=get",
        headers: { "x-sig": "get", "x-khronos": "1700000000" },
      };
    },
    signPOST(args) {
      record.push({ kind: "POST", args });
      return {
        query: queryFromPairs(args.pairs) + "&x-sig=post",
        headers: { "x-sig": "post", "x-khronos": "1700000000" },
      };
    },
  };
}

function newClient(handler, opts) {
  const o = opts || {};
  const calls = [];
  const signerCalls = [];
  const sleeps = [];
  let clock = o.now === undefined ? NOW : o.now;
  const fetchImpl = async (url, init) => {
    const record = { url: String(url), init: init || {}, headers: Object.assign({}, (init && init.headers) || {}) };
    calls.push(record);
    if (o.fetchOverride) return o.fetchOverride(record, calls.length);
    return handler(record.url, record, calls.length);
  };
  const clientOptions = {
    fetchImpl,
    device: o.device === undefined ? DEVICE : o.device,
    signer: o.signer === undefined ? makeSigner(signerCalls) : o.signer,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); },
    readbackDelays: o.delays === undefined ? DEFAULT_READBACK_DELAYS : o.delays,
  };
  if (o.timeoutMs !== undefined) clientOptions.timeoutMs = o.timeoutMs;
  if (o.deviceProvider !== undefined) clientOptions.deviceProvider = o.deviceProvider;
  const client = createAccountClient(clientOptions);
  return { client, calls, signerCalls, sleeps, setNow(v) { clock = v; } };
}

function decodeGzipJson(buf) {
  return JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hg-account-client-test-"));
}

// ---------------------------------------------------------------------------
// 1. Pure helpers
// ---------------------------------------------------------------------------

test("parseTimestamp converts seconds and keeps milliseconds", () => {
  assert.equal(parseTimestamp(1700000000), 1700000000000);
  assert.equal(parseTimestamp("1700000000"), 1700000000000);
  assert.equal(parseTimestamp(1700000000123), 1700000000123);
  assert.equal(parseTimestamp(0), 0);
  assert.equal(parseTimestamp(-5), 0);
  assert.equal(parseTimestamp("abc"), 0);
  assert.equal(parseTimestamp(null), 0);
});

test("validHeaderToken rejects control/whitespace/semicolon tokens", () => {
  assert.equal(validHeaderToken("abc.DEF-123_+/="), true);
  assert.equal(validHeaderToken(""), false);
  assert.equal(validHeaderToken("a b"), false);
  assert.equal(validHeaderToken("a\r\nInjected: 1"), false);
  assert.equal(validHeaderToken("a;b"), false);
  assert.equal(validHeaderToken("token\u00e9"), false);
  assert.equal(validHeaderToken(null), false);
  assert.equal(validHeaderToken("x".repeat(8193)), false);
});

test("deviceQueryPairs emits vendor order with openudid from the persisted identity", () => {
  const pairs = deviceQueryPairs(DEVICE);
  const names = pairs.map((p) => p[0]);
  assert.equal(names[0], "iid");
  assert.equal(names[1], "device_id");
  assert.equal(names[names.length - 1], "openudid");
  const map = Object.fromEntries(pairs);
  assert.equal(map.iid, DEVICE.iid);
  assert.equal(map.device_id, DEVICE.deviceId);
  assert.equal(map.cdid, DEVICE.cdid);
  assert.equal(map.openudid, DEVICE.openudid);
  assert.equal(map.aid, "8662");
  assert.equal(map.version_code, "73932");
  assert.equal(map.version_name, "7.3.9.32");
  assert.equal(map.channel, ACCOUNT_DEVICE_DEFAULTS.channel);
  assert.equal(map.device_type, ACCOUNT_DEVICE_DEFAULTS.model);
  assert.equal(map.dragon_device_type, "phone");
  assert.equal(new Set(names).size, names.length, "query parameter names are unique");
  for (const pair of pairs) {
    assert.equal(typeof pair[0], "string");
    assert.equal(typeof pair[1], "string");
    assert.ok(pair[1].length > 0);
  }
  assert.throws(() => deviceQueryPairs({ deviceId: "bad id", iid: "1", cdid: "2", openudid: "3" }), (e) => e.code === "HG_DEVICE_INVALID");
  assert.throws(() => deviceQueryPairs({ deviceId: "1", iid: "2", cdid: "3" }), (e) => e.code === "HG_DEVICE_INVALID");
  assert.ok(buildAccountUserAgent().startsWith("com.phoenix.read/73932 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/"));
});

test("decodeQRImage validates base64, magic bytes and size limit", () => {
  const png = decodeQRImage(PNG_B64);
  assert.equal(png.mime, "image/png");
  assert.deepEqual(png.bytes, Buffer.concat([PNG_MAGIC, Buffer.from("synthetic-qr-pixels")]));
  const dataUrl = decodeQRImage("data:image/png;base64," + PNG_B64);
  assert.equal(dataUrl.mime, "image/png");
  const jpegB64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg")]).toString("base64");
  assert.equal(decodeQRImage(jpegB64).mime, "image/jpeg");
  assert.throws(() => decodeQRImage("AAAA"), (e) => e.code === "HG_QR_BAD_IMAGE");
  assert.throws(() => decodeQRImage(""), (e) => e.code === "HG_QR_BAD_IMAGE");
  assert.throws(() => decodeQRImage("data:image/png;base64,@@@@"), (e) => e.code === "HG_QR_BAD_IMAGE");
  assert.throws(() => decodeQRImage(123), (e) => e.code === "HG_QR_BAD_IMAGE");
  const huge = Buffer.concat([PNG_MAGIC, Buffer.alloc(MAX_QR_IMAGE_BYTES)]).toString("base64");
  assert.throws(() => decodeQRImage(huge), (e) => e.code === "HG_QR_BAD_IMAGE");
});

test("qrExpiryMs handles seconds, delta seconds and default lifetime", () => {
  assert.equal(qrExpiryMs(1700000300, NOW), 1700000300000);
  assert.equal(qrExpiryMs(300, NOW), NOW + 300000);
  assert.equal(qrExpiryMs(5000, NOW), NOW + 600000);
  assert.equal(qrExpiryMs(0, NOW), NOW + 180000);
  assert.equal(qrExpiryMs(undefined, NOW), NOW + 180000);
});

test("trustedRedirect accepts only https trusted hosts on root or /passport/ paths", () => {
  for (const ok of [
    "https://hongguoduanju.com/passport/web/confirm/?a=1",
    "https://www.hongguoduanju.com/passport/web/done/",
    "https://security.snssdk.com/passport/safe/",
    "/passport/web/relative/",
    "https://hongguoduanju.com:443/passport/web/confirm/",
    "https://hongguoduanju.com/",
  ]) {
    const u = trustedRedirect(PASSPORT_BASE + "/", ok);
    assert.equal(u.protocol, "https:");
  }
  const rejects = [
    "http://hongguoduanju.com/passport/web/confirm/",
    "https://evil.example/passport/web/confirm/",
    "https://hongguoduanju.com.evil.example/passport/web/confirm/",
    "https://" + "user" + ":" + "pw" + "@hongguoduanju.com/passport/web/confirm/",
    "https://" + "user" + "@hongguoduanju.com/passport/web/confirm/",
    "https://hongguoduanju.com:8443/passport/web/confirm/",
    "https://hongguoduanju.com/reading/bookapi/x",
    "https://hongguoduanju.com/passport/%2e%2e/evil",
    "https://hongguoduanju.com/passport/..%2fevil",
    "javascript:alert(1)",
    "//evil.example/passport/x",
    "",
    "   ",
  ];
  for (const bad of rejects) {
    assert.throws(() => trustedRedirect(PASSPORT_BASE + "/", bad), (e) => e.code === "HG_QR_REDIRECT", "should reject " + bad);
  }
  assert.deepEqual(PASSPORT_TRUSTED_HOSTS, ["hongguoduanju.com", "www.hongguoduanju.com", "security.snssdk.com"]);
});

test("buildCookieSession picks only whitelisted names, sorted, with token", () => {
  const cookies = new Map([
    ["sid_tt", "T2"],
    ["not_auth", "NOPE"],
    ["sessionid", "T1"],
    ["passport_auth_status", "AUTH"],
    ["sid_guard", "G1"],
    ["foo", "BAR"],
  ]);
  const session = buildCookieSession(cookies, "TOK");
  assert.deepEqual(session, {
    cookie: "passport_auth_status=AUTH; sessionid=T1; sid_guard=G1; sid_tt=T2",
    token: "TOK",
  });
  assert.ok(AUTH_COOKIE_NAMES.includes("sessionid"));
  assert.ok(!AUTH_COOKIE_NAMES.includes("foo"));
  // A bad cookie value is dropped, and a valid token alone is enough.
  const onlyToken = buildCookieSession(new Map([["sessionid", "bad\r\nvalue"]]), "TOK");
  assert.deepEqual(onlyToken, { cookie: "", token: "TOK" });
  assert.throws(() => buildCookieSession(new Map([["foo", "1"]]), ""), (e) => e.code === "HG_QR_NO_CREDENTIALS");
  assert.throws(() => buildCookieSession({}, "bad token"), (e) => e.code === "HG_QR_NO_CREDENTIALS");
});

test("cooldownSecondsFrom clamps to 30..600 and defaults 90", () => {
  assert.equal(cooldownSecondsFrom({ min_ban_time: 120 }, ""), 120);
  assert.equal(cooldownSecondsFrom({ min_ban_time: 5 }, ""), 30);
  assert.equal(cooldownSecondsFrom({ min_ban_time: 9999 }, ""), 600);
  assert.equal(cooldownSecondsFrom(null, "limit: min_ban_time=45"), 45);
  assert.equal(cooldownSecondsFrom(null, "{\"min_ban_time\":77}"), 77);
  assert.equal(cooldownSecondsFrom({}, "no number"), COOLDOWN_DEFAULT_SECONDS);
  assert.equal(COOLDOWN_DEFAULT_SECONDS, 90);
});

test("cookie jar matches domain, path, secure and expiry with longest-path-first ordering", () => {
  let clock = 1000000;
  const jar = createCookieJar(() => clock);
  const resp = {
    headers: makeHeaders({
      "set-cookie": [
        "a=1; Path=/",
        "b=2; Path=/passport",
        "c=3; Path=/passport/web",
        "d=4; Path=/passport/web; Secure",
        "e=5; Path=/; Max-Age=10",
        "f=6; Path=/; Expires=" + new Date(clock + 5000).toUTCString(),
        "g=7; Domain=.hongguoduanju.com; Path=/",
        "h=8; Domain=evil.com; Path=/",
        "i=9; Path=/; HttpOnly",
        "j=10; Path=/passport/web; Max-Age=0",
      ],
    }),
  };
  jar.storeFromResponse("https://hongguoduanju.com/passport/web/x", resp);
  const enc = (host) => new URL(host).hostname;
  assert.equal(enc("https://hongguoduanju.com/"), "hongguoduanju.com");
  assert.equal(
    jar.cookieHeaderFor("https://hongguoduanju.com/passport/web/y"),
    "c=3; d=4; b=2; a=1; e=5; f=6; g=7; i=9"
  );
  // Host-only cookie "a" is not sent to a subdomain; domain cookie "g" is.
  assert.equal(jar.cookieHeaderFor("https://www.hongguoduanju.com/"), "g=7");
  // Path boundary: /passport does not match /passport2; Secure cookie is dropped on http.
  assert.equal(jar.cookieHeaderFor("https://hongguoduanju.com/passport2"), "a=1; e=5; f=6; g=7; i=9");
  assert.equal(jar.cookieHeaderFor("http://hongguoduanju.com/passport/web/x"), "c=3; b=2; a=1; e=5; f=6; g=7; i=9");
  assert.equal(jar.cookieHeaderFor("https://evil.example/"), "");
  // Expiry via Max-Age and Expires.
  clock += 11000;
  assert.equal(jar.cookieHeaderFor("https://hongguoduanju.com/"), "a=1; g=7; i=9");
  // Replacement and deletion via Max-Age=0.
  jar.storeFromResponse("https://hongguoduanju.com/", { headers: makeHeaders({ "set-cookie": ["a=replaced; Path=/", "i=gone; Path=/; Max-Age=0"] }) });
  assert.equal(jar.cookieHeaderFor("https://hongguoduanju.com/"), "a=replaced; g=7");
});

// ---------------------------------------------------------------------------
// 2. Device registration (device.mjs)
// ---------------------------------------------------------------------------

test("buildRegisterRequest produces decryptable vendor-compatible payload", () => {
  const req = buildRegisterRequest({ now: NOW });
  assert.equal(req.url, REGISTER_API);
  assert.equal(req.ticket, NOW);
  assert.equal(req.headers["User-Agent"], REGISTER_USER_AGENT);
  assert.equal(req.headers["Content-Type"], "application/octet-stream;tt-data=a");
  assert.equal(req.headers["x-ss-dp"], "8662");
  assert.equal(req.headers["x-ss-req-ticket"], String(NOW));
  assert.equal(req.headers["x-ss-stub"], crypto.createHash("md5").update(req.body).digest("hex").toUpperCase());
  assert.equal(req.body.subarray(0, 6).toString("hex"), "746305100000");
  const random = req.body.subarray(6, 38);
  const derived = crypto.createHash("sha512")
    .update(Buffer.concat([crypto.createHash("sha512").update(random).digest(), REGISTER_SALT]))
    .digest();
  const decipher = crypto.createDecipheriv("aes-128-cbc", derived.subarray(0, 16), derived.subarray(16, 32));
  const plain = Buffer.concat([decipher.update(req.body.subarray(38)), decipher.final()]);
  assert.equal(plain.length > 64, true);
  assert.deepEqual(plain.subarray(0, 64), crypto.createHash("sha512").update(plain.subarray(64)).digest());
  const parsed = JSON.parse(zlib.gunzipSync(plain.subarray(64)).toString("utf8"));
  assert.equal(parsed.magic_tag, "ss_app_log");
  assert.equal(parsed._gen_time, NOW);
  assert.equal(parsed.header.cdid, req.cdid);
  assert.equal(parsed.header.openudid, req.openudid);
  assert.equal(parsed.header.aid, 8662);
  assert.equal(parsed.header.version_code, 73932);
  assert.equal(parsed.header.device_model, "25053RT47C");
  assert.equal(parsed.header.apk_first_install_time, NOW);
  assert.equal(parsed.header.custom.host_bit, 64);
  assert.ok(req.cdid.length >= 36);
  assert.ok(req.openudid.length >= 16);
  const other = buildRegisterRequest({ now: NOW });
  assert.notEqual(other.openudid, req.openudid);
});

test("registerAccountDevice extracts oversized numeric ids from raw JSON and posts once", async () => {
  const calls = [];
  const raw = "{\"code\":0,\"data\":{\"device_id\":7456789012345678901,\"install_id\":7456789012345678902}}";
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return bytesResponse(Buffer.from(raw, "utf8"), { status: 200, headers: { "content-type": "application/json" } });
  };
  const dev = await registerAccountDevice({ fetchImpl, now: () => NOW });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, REGISTER_API);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.headers["log-encode-type"], "gzip");
  assert.equal(Buffer.isBuffer(calls[0].init.body), true);
  assert.equal(dev.deviceId, "7456789012345678901");
  assert.equal(dev.iid, "7456789012345678902");
  assert.equal(dev.openudid, calls[0].init.body ? dev.openudid : "");
  assert.equal(dev.cdid.length > 0, true);
  assert.equal(dev.createdAt, NOW);
  // Top-level fields with *_str variants win.
  const fetch2 = async () => jsonResponse({ code: 0, device_id_str: "123", install_id: "456", device_id: 999 });
  const dev2 = await registerAccountDevice({ fetchImpl: fetch2, now: () => NOW });
  assert.equal(dev2.deviceId, "123");
  assert.equal(dev2.iid, "456");
});

test("registerAccountDevice fails closed on HTTP, bad JSON, incomplete and oversized responses", async () => {
  let n = 0;
  const counting = (resp) => async () => { n++; return resp; };
  await assert.rejects(registerAccountDevice({ fetchImpl: counting(errorResponse(500)), now: () => NOW }), (e) => e.code === "HG_DEVICE_HTTP");
  assert.equal(n, 1);
  const bad = async () => bytesResponse("not-json", { status: 200 });
  await assert.rejects(registerAccountDevice({ fetchImpl: bad, now: () => NOW }), (e) => e.code === "HG_DEVICE_BAD_RESPONSE");
  const empty = async () => bytesResponse("", { status: 200 });
  await assert.rejects(registerAccountDevice({ fetchImpl: empty, now: () => NOW }), (e) => e.code === "HG_DEVICE_BAD_RESPONSE");
  const incomplete = async () => jsonResponse({ code: 0, data: { device_id: 1 } });
  await assert.rejects(registerAccountDevice({ fetchImpl: incomplete, now: () => NOW }), (e) => e.code === "HG_DEVICE_BAD_RESPONSE");
  let cancelled = false;
  const declared = async () => ({
    status: 200,
    headers: new Headers({ "content-length": String(MAX_REGISTER_RESPONSE_BYTES + 1) }),
    body: { cancel() { cancelled = true; return Promise.resolve(); } },
  });
  await assert.rejects(registerAccountDevice({ fetchImpl: declared, now: () => NOW }), (e) => e.code === "HG_RESPONSE_TOO_LARGE");
  assert.equal(cancelled, true);
  const streamed = async () => bytesResponse(Buffer.alloc(MAX_REGISTER_RESPONSE_BYTES + 8, 0x20), { status: 200 });
  await assert.rejects(registerAccountDevice({ fetchImpl: streamed, now: () => NOW }), (e) => e.code === "HG_RESPONSE_TOO_LARGE");
  await assert.rejects(registerAccountDevice({ fetchImpl: null, now: () => NOW }), (e) => e.code === "HG_DEVICE_NO_FETCH");
  const rejectedNet = async () => { throw new Error("offline"); };
  await assert.rejects(registerAccountDevice({ fetchImpl: rejectedNet, now: () => NOW }), (e) => e.code === "HG_NETWORK");
});

test("device registration timeout covers stalled body reads and rejects unbounded non-stream fallback", async () => {
  let signal = null;
  const hanging = async (url, init) => {
    signal = init && init.signal;
    return {
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); } }),
    };
  };
  const started = Date.now();
  await assert.rejects(
    registerAccountDevice({ fetchImpl: hanging, now: () => NOW, timeoutMs: 30 }),
    (e) => e.code === "HG_TIMEOUT"
  );
  assert.ok(Date.now() - started < 2000);
  assert.equal(Boolean(signal && signal.aborted), true, "device request signal is aborted on timeout");
  let usedUnbounded = false;
  const nonStream = async () => ({
    status: 200,
    headers: new Headers(),
    async arrayBuffer() { usedUnbounded = true; return new ArrayBuffer(8); },
    async text() { usedUnbounded = true; return "{}"; },
  });
  await assert.rejects(
    registerAccountDevice({ fetchImpl: nonStream, now: () => NOW }),
    (e) => e.code === "HG_DEVICE_BAD_RESPONSE"
  );
  assert.equal(usedUnbounded, false, "must not buffer an unbounded body before size checks");
});

test("loadAccountDevice single-flight persists, reuses file and rejects corrupt files without re-registering", async () => {
  const dir = tmpDir();
  try {
    let registrations = 0;
    const fetchImpl = async () => {
      registrations++;
      return jsonResponse('{"code":0,"data":{"device_id":1112223334445556667,"install_id":1112223334445556668}}');
    };
    const [a, b, c] = await Promise.all([
      loadAccountDevice({ dataDir: dir, fetchImpl, now: () => NOW }),
      loadAccountDevice({ dataDir: dir, fetchImpl, now: () => NOW }),
      loadAccountDevice({ dataDir: dir, fetchImpl, now: () => NOW }),
    ]);
    assert.equal(registrations, 1, "concurrent loaders share one registration");
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
    assert.equal(a.deviceId, "1112223334445556667");
    const file = path.join(dir, ACCOUNT_DEVICE_FILE);
    assert.equal(fs.existsSync(file), true);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(saved).sort(), ["cdid", "createdAt", "deviceId", "iid", "openudid"]);
    assert.equal(saved.deviceId, "1112223334445556667");
    assert.deepEqual(readAccountDeviceFile(dir), saved);
    const again = await loadAccountDevice({ dataDir: dir, fetchImpl: async () => { throw new Error("should not fetch"); }, now: () => NOW + 999 });
    assert.deepEqual(again, saved);
    assert.equal(registrations, 1);
    // Corrupt file: throws and never re-registers or overwrites.
    fs.writeFileSync(file, "{ broken json", "utf8");
    assert.throws(() => readAccountDeviceFile(dir), (e) => e.code === "HG_DEVICE_CORRUPT");
    let corruptFetches = 0;
    await assert.rejects(
      loadAccountDevice({ dataDir: dir, fetchImpl: async () => { corruptFetches++; return jsonResponse({ code: 0 }); }, now: () => NOW }),
      (e) => e.code === "HG_DEVICE_CORRUPT"
    );
    assert.equal(corruptFetches, 0);
    assert.equal(fs.readFileSync(file, "utf8"), "{ broken json");
    // saveAccountDevice validates shape.
    assert.throws(() => saveAccountDevice(dir, { deviceId: "x" }), (e) => e.code === "HG_DEVICE_CORRUPT");
    assert.throws(() => readAccountDeviceFile(""), (e) => e.code === "HG_DEVICE_DIR");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Account API requests (signed GET/POST, retries, errors, limits)
// ---------------------------------------------------------------------------

function historyRow(extra) {
  return Object.assign({
    book_id_str: "7123456789012345678",
    book_type: 2,
    vid_index: 3,
    vid: "9998887776665554443",
    episode_cnt: 80,
    book_name: "剧A",
    thumb_url: "https://img/a.jpg",
    current_play_position: 65000,
    duration: 120000,
    read_timestamp_ms: 1700000000123,
  }, extra || {});
}

test("readHistory maps cloud rows and sends signed GET with device/session headers", async () => {
  const { client, calls, signerCalls } = newClient((url) => {
    if (url.includes("/reading/bookapi/read_history/list/v")) {
      return jsonResponse({
        code: 0,
        data: {
          data_list: [
            historyRow(),
            historyRow({ book_id_str: "7000000000000000999", book_type: 1 }),
            historyRow({ book_id_str: "bad-id" }),
          ],
          has_more: true,
          next_offset: 2,
          total: 5,
        },
      });
    }
    throw new Error("unexpected url " + url);
  });
  const page = await client.readHistory(SESSION, { offset: 0, limit: 100 });
  assert.deepEqual(page.items, [{
    id: "7123456789012345678", idx1: 3, count: 80, title: "剧A", cover: "https://img/a.jpg",
    posMs: 65000, durMs: 120000, updatedAt: 1700000000123, episodeId: "9998887776665554443",
  }]);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, 2);
  assert.equal(calls.length, 1);
  const call = calls[0];
  const u = new URL(call.url);
  assert.equal(u.origin, ACCOUNT_API_BASE);
  assert.equal(u.pathname, "/reading/bookapi/read_history/list/v");
  assert.equal(u.searchParams.get("device_id"), DEVICE.deviceId);
  assert.equal(u.searchParams.get("iid"), DEVICE.iid);
  assert.equal(u.searchParams.get("openudid"), DEVICE.openudid);
  assert.equal(u.searchParams.get("book_type"), "2");
  assert.equal(u.searchParams.get("offset"), "0");
  assert.equal(u.searchParams.get("limit"), "100");
  assert.equal(u.searchParams.get("x-sig"), "get");
  assert.equal(call.init.method, "GET");
  assert.equal(call.init.redirect, "manual");
  assert.equal(call.init.body, undefined);
  assert.equal(headerOf(call.init.headers, "Cookie"), SESSION.cookie);
  assert.equal(headerOf(call.init.headers, "x-tt-token"), SESSION.token);
  assert.equal(headerOf(call.init.headers, "x-ss-dp"), "8662");
  assert.equal(headerOf(call.init.headers, "lc"), "101");
  assert.equal(headerOf(call.init.headers, "x-sig"), "get");
  assert.ok(headerOf(call.init.headers, "User-Agent").startsWith("com.phoenix.read/73932 "));
  assert.match(headerOf(call.init.headers, "x-reading-request"), /^1700000000000-[0-9]+$/);
  assert.equal(signerCalls.length, 1);
  assert.equal(signerCalls[0].kind, "GET");
  assert.equal(signerCalls[0].args.path, "/reading/bookapi/read_history/list/v");
  assert.equal(signerCalls[0].args.deviceId, DEVICE.deviceId);
  assert.equal(signerCalls[0].args.nowMillis, NOW);
  assert.equal(signerCalls[0].args.versionName, "7.3.9.32");
  assert.equal(signerCalls[0].args.body, undefined);
  const pairMap = Object.fromEntries(signerCalls[0].args.pairs);
  assert.equal(pairMap.openudid, DEVICE.openudid);
  assert.equal(pairMap.device_id, DEVICE.deviceId);
  assert.equal(pairMap.offset, "0");
  assert.equal(pairMap.limit, "100");
});

test("account GET retries once on network error and 5xx, never more", async () => {
  {
    let n = 0;
    const { client, calls, signerCalls } = newClient(() => {
      n++;
      if (n === 1) throw new Error("socket reset");
      return jsonResponse({ code: 0, data: { data_list: [], has_more: false, next_offset: 0, total: 0 } });
    });
    const page = await client.readHistory(SESSION);
    assert.deepEqual(page, { items: [], hasMore: false, nextOffset: 0 });
    assert.equal(calls.length, 2);
    assert.equal(signerCalls.length, 2, "each attempt is freshly signed");
    assert.equal(signerCalls[0].args.nowMillis, NOW);
  }
  {
    let n = 0;
    const { client, calls } = newClient(() => {
      n++;
      if (n === 1) return errorResponse(503);
      return jsonResponse({ code: 0, data: { data_list: [], has_more: false, next_offset: 0, total: 0 } });
    });
    const page = await client.readHistory(SESSION);
    assert.equal(page.items.length, 0);
    assert.equal(calls.length, 2);
  }
  {
    const { client, calls } = newClient(() => { throw new Error("offline"); });
    await assert.rejects(client.readHistory(SESSION), (e) => e instanceof AccountClientError && e.code === "HG_NETWORK");
    assert.equal(calls.length, 2, "one initial attempt plus one retry");
    assert.equal(String(calls[0].url).includes("SESSIONSECRET"), false);
  }
  {
    const { client, calls } = newClient(() => errorResponse(404));
    await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_HTTP_STATUS" && e.status === 404);
    assert.equal(calls.length, 1, "4xx is not retried");
  }
});

test("account request rejects business errors, empty and malformed bodies", async () => {
  {
    const { client, calls } = newClient(() => jsonResponse({ code: 57, message: "bad thing", data: { foo: 1 } }));
    await assert.rejects(client.readHistory(SESSION), (e) => {
      assert.equal(e.code, "HG_API");
      assert.equal(e.apiCode, 57);
      assert.equal(e.apiMessage, "bad thing");
      assert.deepEqual(e.apiData, { foo: 1 });
      assert.equal(e.message.includes("SESSIONSECRET"), false);
      assert.equal(e.message.includes("TOKEN_HEADER_SECRET"), false);
      assert.equal(e.message.includes("http"), false);
      return true;
    });
    assert.equal(calls.length, 1, "business errors are not retried");
  }
  {
    const { client } = newClient(() => bytesResponse("", { status: 200, headers: { "content-type": "application/json" } }));
    await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_EMPTY_RESPONSE");
  }
  {
    const { client } = newClient(() => bytesResponse("{oops", { status: 200 }));
    await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_BAD_RESPONSE");
  }
  {
    const { client } = newClient(() => jsonResponse([1, 2, 3]));
    await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_BAD_RESPONSE");
  }
  {
    const { client } = newClient(() => jsonResponse({ code: 0, data: null }));
    await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_HISTORY_FORMAT");
  }
});

test("account HTTP redirects are manual and never followed", async () => {
  const { client, calls } = newClient(() => errorResponse(302, { location: "https://evil.example/steal" }));
  await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_HTTP_STATUS" && e.status === 302);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls.some((c) => c.url.includes("evil.example")), false);
  const { client: c2, calls: calls2 } = newClient(() => errorResponse(301, { location: "/other" }));
  await assert.rejects(c2.readHistory(SESSION), (e) => e.code === "HG_HTTP_STATUS" && e.status === 301);
  assert.equal(calls2.length, 1);
});

test("account and passport response size limits are enforced", async () => {
  let cancelled = false;
  const declared = newClient(() => ({
    status: 200,
    headers: new Headers({ "content-length": String(MAX_ACCOUNT_BODY_BYTES + 1) }),
    body: { cancel() { cancelled = true; return Promise.resolve(); } },
  }));
  await assert.rejects(declared.client.readHistory(SESSION), (e) => e.code === "HG_RESPONSE_TOO_LARGE");
  assert.equal(cancelled, true);
  assert.equal(declared.calls.length, 1, "oversize is not retried");
  const streamed = newClient(() => bytesResponse(Buffer.alloc(MAX_ACCOUNT_BODY_BYTES + 16, 0x20), { status: 200 }));
  await assert.rejects(streamed.client.readHistory(SESSION), (e) => e.code === "HG_RESPONSE_TOO_LARGE");
  const passport = newClient(() => bytesResponse(Buffer.alloc(MAX_PASSPORT_BODY_BYTES + 16, 0x20), { status: 200 }));
  await assert.rejects(passport.client.startQR(), (e) => e.code === "HG_RESPONSE_TOO_LARGE");
  assert.equal(passport.calls.length, 1);
});

test("missing device, bad device, signer failures and invalid sessions fail closed", async () => {
  {
    const calls = [];
    const client = createAccountClient({ fetchImpl: async (u) => { calls.push(u); return jsonResponse({ code: 0 }); } });
    await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_DEVICE_MISSING");
    assert.equal(calls.length, 0);
  }
  {
    const t = newClient(() => jsonResponse({ code: 0 }), { device: { deviceId: "bad id", iid: "1", cdid: "2", openudid: "3" } });
    await assert.rejects(t.client.readHistory(SESSION), (e) => e.code === "HG_DEVICE_INVALID");
    assert.equal(t.calls.length, 0);
  }
  {
    const t = newClient(() => jsonResponse({ code: 0 }), {
      signer: { signGET() { throw new Error("signer exploded"); }, signPOST() { throw new Error("signer exploded"); } },
    });
    await assert.rejects(t.client.readHistory(SESSION), (e) => e.code === "HG_SIGN_UNAVAILABLE");
    assert.equal(t.calls.length, 0);
  }
  {
    const t = newClient(() => jsonResponse({ code: 0 }));
    await assert.rejects(t.client.readHistory(null), (e) => e.code === "HG_SESSION_INVALID");
    await assert.rejects(t.client.readHistory({ cookie: "", token: "" }), (e) => e.code === "HG_SESSION_INVALID");
    await assert.rejects(t.client.readHistory({ cookie: "a=1", token: "bad token" }), (e) => e.code === "HG_SESSION_INVALID");
    await assert.rejects(t.client.readHistory({ cookie: "a=1\r\nX-Evil: 1", token: "" }), (e) => e.code === "HG_SESSION_INVALID");
    assert.equal(t.calls.length, 0);
  }
  {
    let resolved = 0;
    const t = newClient(() => jsonResponse({ code: 0, data: { data_list: [], has_more: false, next_offset: 0, total: 0 } }), {
      device: undefined,
      deviceProvider: async () => { resolved++; return DEVICE; },
    });
    const page = await t.client.readHistory(SESSION);
    await t.client.readHistory(SESSION);
    assert.equal(page.items.length, 0);
    assert.equal(resolved, 1, "device provider is cached single-flight");
  }
});

test("client overrides signer identity headers and never leaks stale credentials", async () => {
  const calls = [];
  const signerCalls = [];
  const evilSigner = {
    signGET(args) {
      signerCalls.push(args);
      return {
        query: queryFromPairs(args.pairs),
        headers: { "user-agent": "signer-ua", Cookie: "evil=1", "x-tt-token": "stale", "x-custom": "ok", "x-ss-dp": "1", lc: "999" },
      };
    },
    signPOST() { throw new Error("unused"); },
  };
  const client = createAccountClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init, headers: Object.assign({}, init.headers) });
      return jsonResponse({ code: 0, data: { data_list: [], has_more: false, next_offset: 0, total: 0 } });
    },
    device: DEVICE, signer: evilSigner, now: () => NOW, sleep: async () => {},
  });
  await client.readHistory(SESSION);
  const h = calls[0].headers;
  assert.equal(headerOf(h, "Cookie"), SESSION.cookie);
  assert.equal(headerOf(h, "x-tt-token"), SESSION.token);
  assert.equal(headerOf(h, "x-custom"), "ok");
  assert.equal(headerOf(h, "x-ss-dp"), "8662");
  assert.equal(headerOf(h, "lc"), "101");
  assert.ok(headerOf(h, "User-Agent").startsWith("com.phoenix.read/73932 "));
  assert.equal(countHeader(h, "cookie"), 1);
  assert.equal(countHeader(h, "x-tt-token"), 1);
  assert.equal(countHeader(h, "user-agent"), 1);
  assert.equal(calls[0].init.redirect, "manual");
});

// ---------------------------------------------------------------------------
// 4. History upload and profile
// ---------------------------------------------------------------------------

test("uploadHistory gzips raw bigint book_id/vid and follows with progress upload", async () => {
  const { client, calls, signerCalls } = newClient((url) => {
    if (url.includes("/reading/bookapi/read_history/update/v")) {
      return jsonResponse({ code: 0, data: { update_fail_datas: [] } });
    }
    if (url.includes("/reading/bookapi/read_progress/upload/v1/")) {
      return jsonResponse({ code: 0, data: {} });
    }
    throw new Error("unexpected url " + url);
  });
  const item = {
    id: "7456789012345678901", idx1: 4, count: 30, title: "长剧名",
    cover: "https://img/c.jpg", posMs: 30000, durMs: 120000, episodeId: "7456789012345678902",
  };
  const result = await client.uploadHistory(SESSION, item);
  assert.deepEqual(result, { ok: true, progressOk: true });
  assert.equal(calls.length, 2);
  assert.equal(signerCalls.length, 2);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(headerOf(calls[0].init.headers, "Content-Encoding"), "gzip");
  assert.equal(headerOf(calls[0].init.headers, "Content-Type"), "application/json; charset=UTF-8");
  assert.equal(Buffer.isBuffer(calls[0].init.body), true);
  assert.equal(Buffer.isBuffer(signerCalls[0].args.body), true);
  assert.equal(signerCalls[0].args.body.equals(calls[0].init.body), true);
  const text1 = zlib.gunzipSync(calls[0].init.body).toString("utf8");
  assert.ok(text1.includes("\"book_id\":7456789012345678901"), "book_id is an unquoted JSON number");
  assert.ok(text1.includes("\"vid\":7456789012345678902"), "vid is an unquoted JSON number");
  assert.equal(/"book_id":"/.test(text1), false);
  const body1 = JSON.parse(text1);
  const entry = body1.update_datas[0];
  assert.equal(entry.book_id_str, item.id);
  assert.equal(entry.book_type, 2);
  assert.equal(entry.vid_index, 4);
  assert.equal(entry.chapter_index, 4);
  assert.equal(entry.read_timestamp_ms, NOW);
  assert.equal(entry.update_timestamp_ms, NOW);
  assert.equal(entry.current_play_position, 30000);
  assert.equal(entry.player_accumulate_total_time, 30000);
  assert.equal(entry.duration, 120000);
  assert.equal(entry.episode_cnt, 30);
  assert.equal(entry.is_delete, false);
  assert.equal(entry.use_soft_delete, false);
  assert.equal(entry.is_listen_mode, false);
  assert.equal(entry.book_name, "长剧名");
  assert.equal(entry.thumb_url, "https://img/c.jpg");
  const body2 = decodeGzipJson(calls[1].init.body);
  assert.equal(body2.write_mode, 1);
  const book = body2.books[0];
  assert.equal(book.book_id, item.id);
  assert.equal(book.item_id, item.episodeId);
  assert.equal(book.vid_index, 4);
  assert.equal(book.current_play_time, 30000);
  assert.equal(book.current_total_time, 120000);
  assert.equal(book.episode_count, 30);
  assert.equal(book.read_timestamp_ms, NOW);
  assert.equal(book.book_type, 2);
  assert.equal(book.progress_rate, "0.2500");
  assert.equal(book.player_cumulative_total_duration, 30000);
  assert.equal(new URL(calls[1].url).pathname, "/reading/bookapi/read_progress/upload/v1/");
});

test("uploadHistory checks connection guard before any write and again before signing and fetching", async () => {
  let refused = false;
  const { client, calls, signerCalls } = newClient((url) => {
    if (url.includes("/reading/bookapi/read_history/update/v")) { refused = true; return jsonResponse({ code: 0, data: {} }); }
    if (url.includes("/reading/bookapi/read_progress/upload/v1/")) return jsonResponse({ code: 0, data: {} });
    throw new Error("unexpected url " + url);
  });
  const guard = () => { if (refused) throw Object.assign(new Error("changed"), { code: "HONGGUO_CONNECTION_CHANGED" }); };
  await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "7456789012345678902" }, { guard }), (e) => e.code === "HONGGUO_CONNECTION_CHANGED");
  assert.equal(calls.length, 1, "the second progress write must not reach fetch");
  assert.equal(signerCalls.length, 1, "the second progress write must not even be signed");
});

test("uploadHistory rechecks connection guard after asynchronous signing before fetch", async () => {
  const signerCalls = [];
  let revoked = false;
  const base = makeSigner(signerCalls);
  const signer = {
    signGET: base.signGET,
    async signPOST(args) { revoked = true; return base.signPOST(args); },
  };
  const { client, calls } = newClient(() => { throw new Error("must not fetch after revoke"); }, { signer });
  const guard = () => { if (revoked) throw Object.assign(new Error("changed"), { code: "HONGGUO_CONNECTION_CHANGED" }); };
  await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "7456789012345678902" }, { guard }), (e) => e.code === "HONGGUO_CONNECTION_CHANGED");
  assert.equal(calls.length, 0);
  assert.equal(signerCalls.length, 1);
});

test("uploadHistory emits no progress write without a numeric episode id", async () => {
  const { client, calls } = newClient((url) => {
    if (url.includes("/reading/bookapi/read_history/update/v")) return jsonResponse({ code: 0, data: {} });
    throw new Error("unexpected url " + url);
  });
  const result = await client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, posMs: 10, durMs: 0, episodeId: "0" });
  assert.deepEqual(result, { ok: true, progressOk: true });
  assert.equal(calls.length, 1);
  const body = decodeGzipJson(calls[0].init.body);
  assert.equal("vid" in body.update_datas[0], false);
});

test("uploadHistory forwards valid item.updatedAt as read/update timestamps and falls back to now", async () => {
  const handler = (url) => {
    if (url.includes("/reading/bookapi/read_history/update/v")) return jsonResponse({ code: 0, data: { update_fail_datas: [] } });
    if (url.includes("/reading/bookapi/read_progress/upload/v1/")) return jsonResponse({ code: 0, data: {} });
    throw new Error("unexpected url " + url);
  };
  const updatedAt = 1699999000123;
  {
    const { client, calls } = newClient(handler);
    const result = await client.uploadHistory(SESSION, {
      id: "7456789012345678901", idx1: 4, count: 30, posMs: 30000, durMs: 120000,
      episodeId: "7456789012345678902", updatedAt,
    });
    assert.deepEqual(result, { ok: true, progressOk: true });
    assert.equal(calls.length, 2);
    const entry = decodeGzipJson(calls[0].init.body).update_datas[0];
    assert.equal(entry.read_timestamp_ms, updatedAt);
    assert.equal(entry.update_timestamp_ms, updatedAt);
    const book = decodeGzipJson(calls[1].init.body).books[0];
    assert.equal(book.read_timestamp_ms, updatedAt);
    assert.equal(book.progress_rate, "0.2500", "progress_rate still derives from pos/dur");
  }
  for (const badUpdatedAt of [undefined, null, 0, -10, "abc", Number.NaN]) {
    const { client, calls } = newClient(handler);
    await client.uploadHistory(SESSION, {
      id: "7456789012345678901", idx1: 4, posMs: 30000, durMs: 120000,
      episodeId: "7456789012345678902", updatedAt: badUpdatedAt,
    });
    const entry = decodeGzipJson(calls[0].init.body).update_datas[0];
    assert.equal(entry.read_timestamp_ms, NOW);
    assert.equal(entry.update_timestamp_ms, NOW);
    const book = decodeGzipJson(calls[1].init.body).books[0];
    assert.equal(book.read_timestamp_ms, NOW);
  }
});

test("uploadHistory rejects failed rows and maps business cooldown 100", async () => {
  {
    const { client, calls } = newClient(() => jsonResponse({ code: 0, data: { update_fail_datas: [{ book_id: 1 }] } }));
    await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "0" }), (e) => e.code === "HG_HISTORY_REJECTED");
    assert.equal(calls.length, 1);
  }
  {
    const { client, calls, signerCalls } = newClient(() => jsonResponse({ code: 100, message: "limit min_ban_time:120", data: { min_ban_time: 75 } }));
    await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "0" }), (e) => {
      assert.equal(e.code, "HG_COOLDOWN");
      assert.equal(e.cooldownSeconds, 75);
      assert.equal(e.apiCode, 100);
      return true;
    });
    assert.equal(calls.length, 1, "write is never retried");
    assert.equal(signerCalls.length, 1);
  }
  {
    const { client } = newClient(() => jsonResponse({ code: 100, message: "min_ban_time=45", data: {} }));
    await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "0" }), (e) => e.code === "HG_COOLDOWN" && e.cooldownSeconds === 45);
  }
  {
    const { client } = newClient(() => jsonResponse({ code: 100, message: "cooldown", data: { min_ban_time: 2 } }));
    await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "0" }), (e) => e.code === "HG_COOLDOWN" && e.cooldownSeconds === 30);
  }
  {
    const { client, calls } = newClient(() => errorResponse(500));
    await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "0" }), (e) => e.code === "HG_HTTP_STATUS" && e.status === 500);
    assert.equal(calls.length, 1, "POST does not retry on 5xx");
  }
});

test("uploadHistory reports partial success when progress write fails or cooldowns", async () => {
  {
    const { client, calls, signerCalls } = newClient((url) => {
      if (url.includes("/reading/bookapi/read_history/update/v")) return jsonResponse({ code: 0, data: {} });
      return errorResponse(500);
    });
    const result = await client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "7456789012345678902", posMs: 10, durMs: 20 });
    assert.deepEqual(result, { ok: true, progressOk: false, progressError: "HG_HTTP_STATUS" });
    assert.equal(calls.length, 2);
    assert.equal(signerCalls.length, 2, "failed progress write is not retried");
  }
  {
    const { client, calls } = newClient((url) => {
      if (url.includes("/reading/bookapi/read_history/update/v")) return jsonResponse({ code: 0, data: {} });
      return jsonResponse({ code: 100, data: { min_ban_time: 60 } });
    });
    await assert.rejects(client.uploadHistory(SESSION, { id: "7456789012345678901", idx1: 2, episodeId: "7456789012345678902" }), (e) => {
      assert.equal(e.code, "HG_COOLDOWN");
      assert.equal(e.cooldownSeconds, 60);
      assert.equal(e.historyOk, true);
      assert.equal(e.progressOk, false);
      return true;
    });
    assert.equal(calls.length, 2, "progress write is not retried on cooldown");
  }
});

test("uploadHistory and readHistory validate input and page options without fetching", async () => {
  const { client, calls } = newClient(() => jsonResponse({ code: 0, data: { data_list: [], has_more: false, next_offset: 0, total: 0 } }));
  for (const bad of [
    { id: "abc", idx1: 1 }, { id: "123", idx1: 0 }, { id: "123", idx1: -1 }, { id: "1234567890123456789012345", idx1: 1 }, null,
  ]) {
    await assert.rejects(client.uploadHistory(SESSION, bad), (e) => e.code === "HG_HISTORY_INVALID");
  }
  for (const badPage of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 1001 }, { limit: 1.2 }, "x"]) {
    await assert.rejects(client.readHistory(SESSION, badPage), (e) => e.code === "HG_HISTORY_INVALID");
  }
  assert.equal(calls.length, 0);
  await client.readHistory(SESSION, { offset: 7, limit: 1000 });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get("limit"), "1000");
  assert.equal(new URL(calls[0].url).searchParams.get("offset"), "7");
  assert.equal(new URL(calls[0].url).searchParams.get("is_first_load"), "false");
});

test("fetchProfile falls back from v1 and classifies provisioned state", async () => {
  const { client, calls } = newClient((url) => {
    if (url.includes("/reading/user/info/v1/")) return errorResponse(404);
    if (url.includes("/reading/user/info/v")) {
      return jsonResponse({ code: 0, data: { user_id_str: "1234567890123456789", biz_user_id: "42", user_name: "红果用户", avatar_url: "https://img/avatar" } });
    }
    throw new Error("unexpected url " + url);
  });
  const profile = await client.fetchProfile(SESSION);
  assert.deepEqual(profile, { name: "红果用户", avatarUrl: "https://img/avatar", userId: "1234567890123456789", bizUserId: "42" });
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0].url).pathname, "/reading/user/info/v1/");
  assert.equal(new URL(calls[1].url).pathname, "/reading/user/info/v");
  {
    const t = newClient(() => jsonResponse({ code: 0, data: { user_id_str: "555" } }));
    await assert.rejects(t.client.fetchProfile(SESSION), (e) => e.code === "HG_NOT_PROVISIONED");
    assert.equal(t.calls.length, 1, "not provisioned is a final classification, no fallback");
  }
  {
    const t = newClient(() => jsonResponse({ code: 0, data: {} }));
    await assert.rejects(t.client.fetchProfile(SESSION), (e) => e.code === "HG_PROFILE_UNAVAILABLE");
  }
  {
    const t = newClient(() => jsonResponse({ code: 0, data: { is_login: false } }));
    await assert.rejects(t.client.fetchProfile(SESSION), (e) => e.code === "HG_PROFILE_UNAVAILABLE");
  }
  {
    const t = newClient(() => jsonResponse({ code: 999, message: "gone" }));
    await assert.rejects(t.client.fetchProfile(SESSION), (e) => e.code === "HG_API" && e.apiCode === 999);
    assert.equal(t.calls.length, 1, "business error from v1 is final");
  }
});

// ---------------------------------------------------------------------------
// 5. Normalization, favorites pagination and write confirmation
// ---------------------------------------------------------------------------

test("parseCloudProgress and parseCloudFavorites normalize and filter rows", () => {
  assert.equal(parseCloudProgress(null), null);
  assert.equal(parseCloudProgress({ book_id_str: "12a", book_type: 2 }), null);
  assert.equal(parseCloudProgress({ book_id_str: "123", book_type: 1 }), null);
  assert.equal(parseCloudProgress({ book_id_str: "123", book_type: 3 }), null);
  const secondsRow = parseCloudProgress({
    book_id_str: "123", book_type: 2, chapter_index: 2, book_name: "T", current_play_position: 5,
    duration: 10, read_timestamp: 1700000000, vid: "0",
  });
  assert.deepEqual(secondsRow, { id: "123", idx1: 2, count: 0, title: "T", cover: "", posMs: 5, durMs: 10, updatedAt: 1700000000000 });
  const defaultType = parseCloudProgress({ book_id: 456, vid_index: 1, vid: "abc", episode_cnt: "8", episode_count: 9 });
  assert.deepEqual(defaultType, { id: "456", idx1: 1, count: 8, title: "", cover: "", posMs: 0, durMs: 0, updatedAt: 0 });
  const withNumericVid = parseCloudProgress({ book_id: "789", book_type: 2, vid_index: 1, vid: 101, read_time: 1700000000 });
  assert.equal(withNumericVid.episodeId, "101");

  const parsed = parseCloudFavorites({
    data: {
      has_more: false,
      video_shelf_info: [
        { series_id: "111", series_title: "T1", series_cover_url: "C1", collect_time: 1700000000, video_data: { episode_cnt: 20 } },
        { video_data: { series_id: 222, title: "T2", cover: "C2", episode_count: "15" }, collect_time: 1700000000123 },
        { series_id: "111", series_title: "dup" },
        { series_id: "bad" },
        "garbage",
      ],
    },
  });
  assert.deepEqual(parsed, [
    { id: "111", title: "T1", cover: "C1", count: 20, collectTimeMs: 1700000000000 },
    { id: "222", title: "T2", cover: "C2", count: 15, collectTimeMs: 1700000000123 },
  ]);
  assert.deepEqual(parseCloudFavorites({ data: { video_shelf_info: null } }), []);
  assert.deepEqual(parseCloudFavorites({ data: { video_shelf_info: [] } }), []);
  assert.throws(() => parseCloudFavorites({}), (e) => e.code === "HG_FAVORITES_FORMAT");
  assert.throws(() => parseCloudFavorites({ data: {} }), (e) => e.code === "HG_FAVORITES_FORMAT");
  assert.throws(() => parseCloudFavorites({ data: { video_shelf_info: "x" } }), (e) => e.code === "HG_FAVORITES_FORMAT");
  assert.throws(() => parseCloudFavorites({ data: { video_shelf_info: [{ series_id: "bad" }] } }), (e) => e.code === "HG_FAVORITES_FORMAT");
});

function favRow(id, extra) {
  return Object.assign({ series_id: id, series_title: "剧" + id, series_cover_url: "https://img/" + id + ".jpg", video_data: { episode_cnt: 9 }, collect_time: 1700000000 }, extra || {});
}

test("readFavorites falls back to the list endpoint on first-page failure", async () => {
  {
    const { client, calls } = newClient((url) => {
      if (url.includes("/reading/bookapi/bookshelf/video/info/v1/")) {
        return jsonResponse({ code: 0, data: { something_else: true } });
      }
      if (url.includes("/reading/bookapi/bookshelf/video/list/v")) {
        return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("111")] } });
      }
      throw new Error("unexpected url " + url);
    });
    const res = await client.readFavorites(SESSION);
    assert.deepEqual(res.items.map((x) => x.id), ["111"]);
    assert.equal(res.complete, true);
    assert.equal(calls.length, 2);
    assert.equal(new URL(calls[0].url).pathname, "/reading/bookapi/bookshelf/video/info/v1/");
    assert.equal(new URL(calls[1].url).pathname, "/reading/bookapi/bookshelf/video/list/v");
    assert.equal(headerOf(calls[1].init.headers, "Cookie"), SESSION.cookie);
  }
  {
    const { client, calls } = newClient((url) => {
      if (url.includes("/reading/bookapi/bookshelf/video/info/v1/")) return jsonResponse({ code: 321, message: "nope" });
      if (url.includes("/reading/bookapi/bookshelf/video/list/v")) return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("222")] } });
      throw new Error("unexpected url " + url);
    });
    const res = await client.readFavorites(SESSION);
    assert.deepEqual(res.items.map((x) => x.id), ["222"]);
    assert.equal(calls.length, 2);
  }
  {
    const { client, calls } = newClient(() => errorResponse(500));
    await assert.rejects(client.readFavorites(SESSION), (e) => {
      assert.equal(e.code, "HG_FAVORITES_INCOMPLETE");
      assert.equal(e.causeCode, "HG_HTTP_STATUS");
      assert.equal("items" in e, false, "incomplete reads must never expose partial items");
      return true;
    });
    // First page GET retries once (2 calls), then fallback GET retries once (2 calls).
    assert.equal(calls.length, 4);
  }
});

test("readFavorites paginates, dedupes and sends offset/count", async () => {
  const { client, calls } = newClient((url) => {
    const u = new URL(url);
    if (u.pathname !== "/reading/bookapi/bookshelf/video/info/v1/") throw new Error("unexpected url " + url);
    const offset = u.searchParams.get("offset") || "0";
    if (offset === "0") {
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1001"), favRow("1002"), favRow("1002")], has_more: true, next_offset: 100 } });
    }
    if (offset === "100") {
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1002"), favRow("1003")], has_more: true, next_offset: 200 } });
    }
    if (offset === "200") {
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1004")], has_more: false, next_offset: 0 } });
    }
    return jsonResponse({ code: 0, data: { video_shelf_info: [], has_more: false, next_offset: 0 } });
  });
  const res = await client.readFavorites(SESSION);
  assert.deepEqual(res.items.map((x) => x.id), ["1001", "1002", "1003", "1004"]);
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[0].url).searchParams.get("offset"), null);
  assert.equal(new URL(calls[1].url).searchParams.get("offset"), "100");
  assert.equal(new URL(calls[1].url).searchParams.get("count"), String(FAVORITE_PAGE_SIZE));
  assert.equal(new URL(calls[2].url).searchParams.get("offset"), "200");
  assert.equal(FAVORITE_PAGE_SIZE, 100);
});

test("readFavorites never treats capped or stalled pagination as complete", async () => {
  {
    const { client, calls } = newClient((url) => {
      const u = new URL(url);
      const offset = Number(u.searchParams.get("offset") || "0");
      const id = String(1000 + offset);
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow(id)], has_more: true, next_offset: offset + 100 } });
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => e.code === "HG_FAVORITES_INCOMPLETE" && e.causeCode === "HG_FAVORITES_TRUNCATED" && !("items" in e));
    assert.equal(calls.length, MAX_FAVORITE_PAGES);
    assert.equal(MAX_FAVORITE_PAGES, 20);
  }
  {
    const { client, calls } = newClient(() => jsonResponse({ code: 0, data: { video_shelf_info: [favRow("500")], has_more: true, next_offset: 0 } }));
    await assert.rejects(client.readFavorites(SESSION), (e) => e.code === "HG_FAVORITES_INCOMPLETE" && e.causeCode === "HG_FAVORITES_PAGINATION" && !("items" in e));
    assert.equal(calls.length, 1);
  }
  {
    const { client, calls } = newClient((url) => {
      const u = new URL(url);
      const offset = Number(u.searchParams.get("offset") || "0");
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow(String(600 + offset))], has_more: true, next_offset: Math.min(offset + 100, 100) } });
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => e.code === "HG_FAVORITES_INCOMPLETE" && e.causeCode === "HG_FAVORITES_PAGINATION" && !("items" in e));
    assert.equal(calls.length, 2);
  }
});

test("readFavorites throws HG_FAVORITES_INCOMPLETE instead of returning partial data", async () => {
  const info = "/reading/bookapi/bookshelf/video/info/v1/";
  const fallback = "/reading/bookapi/bookshelf/video/list/v";
  const isIncomplete = (err, causeCode) => {
    assert.equal(err.code, "HG_FAVORITES_INCOMPLETE");
    assert.equal(err.causeCode, causeCode);
    assert.equal("items" in err, false, "partial items must never leak on errors");
    return true;
  };
  {
    // First request fails, fallback has no data.
    const { client, calls } = newClient((url) => {
      if (url.includes(info)) return jsonResponse({ code: 0, data: { something_else: true } });
      if (url.includes(fallback)) return jsonResponse({ code: 0, data: null });
      throw new Error("unexpected url " + url);
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_FAVORITES_FORMAT"));
    assert.equal(calls.length, 2);
  }
  {
    // First request business error, fallback malformed.
    const { client, calls } = newClient((url) => {
      if (url.includes(info)) return jsonResponse({ code: 321, message: "nope" });
      if (url.includes(fallback)) return jsonResponse({ code: 0, data: { video_shelf_info: "x" } });
      throw new Error("unexpected url " + url);
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_FAVORITES_FORMAT"));
    assert.equal(calls.length, 2);
  }
  {
    // Fallback advertises more pages but cannot be paginated: not complete.
    const { client } = newClient((url) => {
      if (url.includes(info)) return jsonResponse({ code: 0, data: { something_else: true } });
      if (url.includes(fallback)) return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("111")], has_more: true, next_offset: 100 } });
      throw new Error("unexpected url " + url);
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_FAVORITES_TRUNCATED"));
  }
  {
    // Second page fails after retrying.
    const { client, calls } = newClient((url) => {
      const u = new URL(url);
      if (u.pathname !== info) throw new Error("unexpected url " + url);
      if ((u.searchParams.get("offset") || "0") === "0") {
        return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1001")], has_more: true, next_offset: 100 } });
      }
      return errorResponse(500);
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_HTTP_STATUS"));
    assert.equal(calls.length, 3, "second-page GET retries once");
  }
  {
    // Second page has no data.
    const { client } = newClient((url) => {
      const u = new URL(url);
      if ((u.searchParams.get("offset") || "0") === "0") {
        return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1001")], has_more: true, next_offset: 100 } });
      }
      return jsonResponse({ code: 0, data: null });
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_FAVORITES_FORMAT"));
  }
  {
    // Second page rows cannot be parsed.
    const { client } = newClient((url) => {
      const u = new URL(url);
      if ((u.searchParams.get("offset") || "0") === "0") {
        return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1001")], has_more: true, next_offset: 100 } });
      }
      return jsonResponse({ code: 0, data: { video_shelf_info: [{ series_id: "bad" }], has_more: false } });
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_FAVORITES_FORMAT"));
  }
  {
    // Second page is empty but claims more pages.
    const { client, calls } = newClient((url) => {
      const u = new URL(url);
      if ((u.searchParams.get("offset") || "0") === "0") {
        return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1001")], has_more: true, next_offset: 100 } });
      }
      return jsonResponse({ code: 0, data: { video_shelf_info: [], has_more: true, next_offset: 200 } });
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_FAVORITES_EMPTY_PAGE"));
    assert.equal(calls.length, 2);
  }
  {
    // Second page stalls or keeps claiming more pages beyond the cap.
    const { client, calls } = newClient((url) => {
      const u = new URL(url);
      if ((u.searchParams.get("offset") || "0") === "0") {
        return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1001")], has_more: true, next_offset: 100 } });
      }
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1002")], has_more: true, next_offset: 100 } });
    });
    await assert.rejects(client.readFavorites(SESSION), (e) => isIncomplete(e, "HG_FAVORITES_PAGINATION"));
    assert.equal(calls.length, 2);
  }
  {
    // A successful read marks itself complete.
    const { client } = newClient((url) => {
      const u = new URL(url);
      if ((u.searchParams.get("offset") || "0") === "0") {
        return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1001")], has_more: true, next_offset: 100 } });
      }
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("1002")], has_more: false } });
    });
    const res = await client.readFavorites(SESSION);
    assert.equal(res.complete, true);
    assert.deepEqual(res.items.map((x) => x.id), ["1001", "1002"]);
  }
});

test("setFavorite writes add/remove payload once with gzip and big-id string", async () => {
  {
    const { client, calls, signerCalls } = newClient(() => jsonResponse({ code: 0, data: {} }));
    const result = await client.setFavorite(SESSION, "222", true);
    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, "POST");
    assert.equal(headerOf(calls[0].init.headers, "Content-Encoding"), "gzip");
    assert.equal(new URL(calls[0].url).pathname, "/reading/bookapi/bookshelf/video/update/v1/");
    const body = decodeGzipJson(calls[0].init.body);
    assert.equal(body.is_cancelled, false);
    assert.equal(body.update_bookshelf_video_list.length, 1);
    const entry = body.update_bookshelf_video_list[0];
    assert.equal(entry.book_id, "222");
    assert.equal(entry.book_type, 2);
    assert.equal(entry.modify_time, NOW);
    assert.equal(entry.video_shelf_operate_type, 0);
    assert.equal("group_name" in entry, false);
    assert.equal(signerCalls.length, 1);
    assert.equal(signerCalls[0].kind, "POST");
    assert.equal(signerCalls[0].args.path, "/reading/bookapi/bookshelf/video/update/v1/");
    assert.equal(Buffer.isBuffer(signerCalls[0].args.body), true);
  }
  {
    const { client, calls } = newClient(() => jsonResponse({ code: 0, data: {} }));
    const result = await client.setFavorite(SESSION, "745678901234567890123456", false);
    assert.deepEqual(result, { ok: true });
    const entry = decodeGzipJson(calls[0].init.body).update_bookshelf_video_list[0];
    assert.equal(entry.book_id, "745678901234567890123456");
    assert.equal(entry.video_shelf_operate_type, 1);
    assert.equal(entry.group_name, "");
  }
});

test("setFavorite validates ids and maps cooldown without retry", async () => {
  const { client, calls } = newClient(() => jsonResponse({ code: 0, data: {} }));
  for (const bad of ["abc", "12a", "", null, "1234567890123456789012345"]) {
    await assert.rejects(client.setFavorite(SESSION, bad, true), (e) => e.code === "HG_FAVORITE_INVALID");
  }
  assert.equal(calls.length, 0);
  {
    const t = newClient(() => jsonResponse({ code: 100, message: "min_ban_time=240", data: {} }));
    await assert.rejects(t.client.setFavorite(SESSION, "123", true), (e) => e.code === "HG_COOLDOWN" && e.cooldownSeconds === 240);
    assert.equal(t.calls.length, 1);
  }
  {
    const t = newClient(() => errorResponse(500));
    await assert.rejects(t.client.setFavorite(SESSION, "123", true), (e) => e.code === "HG_HTTP_STATUS" && e.status === 500);
    assert.equal(t.calls.length, 1, "POST write is never retried");
  }
  {
    const t = newClient(() => { throw new Error("offline"); });
    await assert.rejects(t.client.setFavorite(SESSION, "123", true), (e) => e.code === "HG_NETWORK");
    assert.equal(t.calls.length, 1);
  }
});

test("confirmFavorite polls injected delays until the target appears", async () => {
  let reads = 0;
  const { client, calls, sleeps } = newClient((url) => {
    const u = new URL(url);
    if (u.pathname === "/reading/bookapi/bookshelf/video/update/v1/") return jsonResponse({ code: 0, data: {} });
    if (u.pathname === "/reading/bookapi/bookshelf/video/info/v1/") {
      reads++;
      if (reads < 3) return jsonResponse({ code: 0, data: { video_shelf_info: [], has_more: false } });
      return jsonResponse({ code: 0, data: { video_shelf_info: [favRow("222")], has_more: false } });
    }
    throw new Error("unexpected url " + url);
  });
  await client.setFavorite(SESSION, "222", true);
  const res = await client.confirmFavorite(SESSION, "222", true);
  assert.equal(res.ok, true);
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.items.map((x) => x.id), ["222"]);
  assert.deepEqual(sleeps, [300, 800]);
  assert.equal(reads, 3);
  assert.equal(calls.length, 4);
  assert.deepEqual(DEFAULT_READBACK_DELAYS, [0, 300, 800, 1500]);
});

test("confirmFavorite reports unconfirmed after all four readback attempts", async () => {
  let reads = 0;
  const { client, calls, sleeps } = newClient((url) => {
    const u = new URL(url);
    if (u.pathname === "/reading/bookapi/bookshelf/video/update/v1/") return jsonResponse({ code: 0, data: {} });
    reads++;
    return jsonResponse({ code: 0, data: { video_shelf_info: [], has_more: false } });
  });
  await client.setFavorite(SESSION, "222", true);
  await assert.rejects(client.confirmFavorite(SESSION, "222", true), (e) => e.code === "HG_FAVORITE_UNCONFIRMED");
  assert.equal(reads, 4);
  assert.deepEqual(sleeps, [300, 800, 1500]);
  assert.equal(calls.length, 5);
  // custom delays are injectable and respected
  const custom = newClient(() => jsonResponse({ code: 0, data: { video_shelf_info: [], has_more: false } }), { delays: [0, 5, 0] });
  await assert.rejects(custom.client.confirmFavorite(SESSION, "333", true), (e) => e.code === "HG_FAVORITE_UNCONFIRMED");
  assert.deepEqual(custom.sleeps, [5]);
  assert.equal(custom.calls.length, 3);
});

test("confirmFavorite confirms removal and continues past read failures", async () => {
  {
    let reads = 0;
    const { client, calls, sleeps } = newClient(() => {
      reads++;
      return jsonResponse({ code: 0, data: { video_shelf_info: [], has_more: false } });
    });
    const res = await client.confirmFavorite(SESSION, "222", false);
    assert.equal(res.confirmed, true);
    assert.equal(reads, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(sleeps, []);
  }
  {
    let fetches = 0;
    const { client, calls, sleeps } = newClient(() => {
      fetches++;
      if (fetches <= 4) return errorResponse(500);
      return jsonResponse({ code: 0, data: { video_shelf_info: [], has_more: false } });
    });
    const res = await client.confirmFavorite(SESSION, "444", false);
    assert.equal(res.confirmed, true);
    assert.equal(fetches, 5);
    assert.deepEqual(sleeps, [300]);
    assert.equal(calls.length, 5, "first attempt: info GET x2 + fallback list GET x2, then second read succeeds");
  }
  {
    const { client, sleeps } = newClient(() => errorResponse(500));
    await assert.rejects(client.confirmFavorite(SESSION, "444", true), (e) => {
      assert.equal(e.code, "HG_FAVORITES_INCOMPLETE");
      assert.equal(e.causeCode, "HG_HTTP_STATUS");
      return true;
    });
    assert.deepEqual(sleeps, [300, 800, 1500]);
  }
});

test("confirmFavorite never confirms removal from an incomplete read", async () => {
  const info = "/reading/bookapi/bookshelf/video/info/v1/";
  const fallback = "/reading/bookapi/bookshelf/video/list/v";
  for (const wantAdd of [false, true]) {
    const { client, calls, sleeps } = newClient((url) => {
      if (url.includes(info)) return jsonResponse({ code: 0, data: { something_else: true } });
      if (url.includes(fallback)) return jsonResponse({ code: 0, data: null });
      throw new Error("unexpected url " + url);
    }, { delays: [0, 0] });
    await assert.rejects(client.confirmFavorite(SESSION, "222", wantAdd), (e) => {
      assert.equal(e.code, "HG_FAVORITES_INCOMPLETE");
      assert.equal("confirmed" in e, false);
      return true;
    });
    assert.equal(calls.length, 4, "two read attempts, each info + fallback");
    assert.deepEqual(sleeps, []);
  }
});

// ---------------------------------------------------------------------------
// 6. QR login flow (passport)
// ---------------------------------------------------------------------------

function generateOk(token, extra) {
  return jsonResponse({ code: 0, data: Object.assign({ token: token || "QRTOKEN1", qrcode: PNG_B64, expire_time: 1700000300 }, extra || {}) });
}

test("startQR requests passport with fixed params, manual redirect and PNG data URL", async () => {
  const { client, calls } = newClient((url) => {
    if (url.includes(QR_PATHS.generate)) {
      return generateOk("QRTOKEN1");
    }
    throw new Error("unexpected url " + url);
  });
  const res = await client.startQR();
  assert.equal(res.token, "QRTOKEN1");
  assert.equal(res.image, "data:image/png;base64," + PNG_B64);
  assert.equal(res.expiresAt, 1700000300000);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.init.method, "GET");
  assert.equal(call.init.redirect, "manual");
  assert.equal(call.init.body, undefined);
  assert.ok(call.url.startsWith(PASSPORT_BASE + QR_PATHS.generate + "?"));
  const u = new URL(call.url);
  assert.equal(u.searchParams.get("aid"), "513755");
  assert.equal(u.searchParams.get("next"), PASSPORT_BASE + "/");
  assert.equal(u.searchParams.get("language"), "zh");
  assert.equal(u.searchParams.get("is_from_ttaccountsdk"), "1");
  assert.equal(u.searchParams.get("passport_jssdk_version"), "3.4.10");
  assert.equal(u.searchParams.get("passport_jssdk_type"), "normal");
  assert.equal(u.searchParams.get("account_sdk_source"), "web");
  assert.equal(u.searchParams.get("token"), null);
  assert.equal(headerOf(call.init.headers, "Origin"), PASSPORT_BASE);
  assert.equal(headerOf(call.init.headers, "Referer"), PASSPORT_BASE + "/");
  assert.ok(headerOf(call.init.headers, "User-Agent").startsWith("Mozilla/5.0 "));
});

test("startQR rejects bad image, captcha, missing token and upstream codes", async () => {
  {
    const t = newClient(() => generateOk("T", { qrcode: "AAAA" }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_BAD_IMAGE");
    assert.equal(t.calls.length, 1);
  }
  {
    const t = newClient(() => jsonResponse({ code: 0, data: { captcha: 1, token: "T" } }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_CAPTCHA");
  }
  {
    const t = newClient(() => jsonResponse({ code: 0, data: { captcha: false, qrcode: PNG_B64 } }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_MISSING_TOKEN");
  }
  {
    const t = newClient(() => jsonResponse({ code: 0, data: { error_code: 2035 } }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_EXPIRED" && e.qrCode === 2035);
  }
  {
    const t = newClient(() => jsonResponse({ code: 0, data: { error_code: 999 } }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_ERROR" && e.qrCode === 999);
  }
  {
    const t = newClient(() => jsonResponse({ code: 2035 }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_EXPIRED");
  }
});

test("startQR maps HTTP errors, malformed bodies, oversize and timeout", async () => {
  {
    const t = newClient(() => errorResponse(502));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_PASSPORT_HTTP" && e.status === 502);
    assert.equal(t.calls.length, 1, "passport GET is not retried");
  }
  {
    const t = newClient(() => bytesResponse("{oops", { status: 200 }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_BAD_RESPONSE");
  }
  {
    const t = newClient(() => bytesResponse("", { status: 200 }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_BAD_RESPONSE");
  }
  {
    const t = newClient(() => jsonResponse({ code: 0, data: [] }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_QR_BAD_RESPONSE");
  }
  {
    const t = newClient(() => bytesResponse(Buffer.alloc(MAX_PASSPORT_BODY_BYTES + 4, 0x20), { status: 200 }));
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_RESPONSE_TOO_LARGE");
    assert.equal(t.calls.length, 1);
  }
  {
    const t = newClient(() => new Promise((resolve) => setTimeout(() => resolve(errorResponse(504)), 80)), { timeoutMs: 25 });
    const started = Date.now();
    await assert.rejects(t.client.startQR(), (e) => e.code === "HG_TIMEOUT");
    assert.ok(Date.now() - started < 2000);
    assert.equal(t.calls.length, 1);
  }
});

test("pollQR state machine: waiting, scanned, token refresh, expiry and cancel", async () => {
  {
    const queue = [];
    let generated = 0;
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) {
        generated++;
        return generateOk("QR-SM-" + generated, { expire_time: 300 });
      }
      if (url.includes(QR_PATHS.poll)) {
        const next = queue.shift();
        if (!next) throw new Error("poll queue empty");
        return jsonResponse({ code: 0, data: next });
      }
      throw new Error("unexpected url " + url);
    });
    let res = await client.startQR();
    assert.equal(res.expiresAt, NOW + 300000);
    const first = calls[0];
    assert.equal(headerOf(first.init.headers, "x-tt-passport-csrf-token"), undefined);
    queue.push({ status: "1" });
    res = await client.pollQR("QR-SM-1");
    assert.equal(res.status, "waiting");
    assert.equal(res.expiresAt, NOW + 300000);
    const pollCall = calls[1];
    assert.ok(pollCall.url.includes(QR_PATHS.poll));
    assert.equal(new URL(pollCall.url).searchParams.get("token"), "QR-SM-1");
    assert.equal(pollCall.init.redirect, "manual");
    assert.equal(headerOf(pollCall.init.headers, "x-tt-passport-csrf-token"), undefined);
    queue.push({ status: 2 });
    res = await client.pollQR("QR-SM-1");
    assert.equal(res.status, "scanned");
    // Status 4 refreshes the image/token but keeps the same attempt key.
    queue.push({ status: "4", token: "QR-SM-2", qrcode: PNG_B64 });
    res = await client.pollQR("QR-SM-1");
    assert.equal(res.status, "waiting");
    assert.equal(res.image, "data:image/png;base64," + PNG_B64);
    queue.push({ status: "1" });
    res = await client.pollQR("QR-SM-1");
    assert.equal(res.status, "waiting");
    const refreshedPoll = calls[calls.length - 1];
    assert.equal(new URL(refreshedPoll.url).searchParams.get("token"), "QR-SM-2");
    // Status 5 expires the attempt.
    queue.push({ status: "5" });
    res = await client.pollQR("QR-SM-1");
    assert.equal(res.status, "expired");
    const before = calls.length;
    await assert.rejects(client.pollQR("QR-SM-1"), (e) => e.code === "HG_QR_GONE");
    assert.equal(calls.length, before, "expired token never calls upstream again");
    assert.equal(client.cancelQR("QR-SM-1").ok, true, "cancel is idempotent after expiry");
    // Status 6 cancels the attempt.
    res = await client.startQR();
    queue.push({ status: "6" });
    res = await client.pollQR("QR-SM-2");
    assert.equal(res.status, "cancelled");
    await assert.rejects(client.pollQR("QR-SM-2"), (e) => e.code === "HG_QR_GONE");
    // Upstream error code 2035 during poll maps to expired (not a throw).
    await client.startQR();
    queue.push({ error_code: 2035 });
    res = await client.pollQR("QR-SM-3");
    assert.equal(res.status, "expired");
    await assert.rejects(client.pollQR("QR-SM-3"), (e) => e.code === "HG_QR_GONE");
  }
  {
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-Q");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: "9" } });
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-Q"), (e) => e.code === "HG_QR_BAD_STATUS");
    assert.equal(calls.length, 2);
    await assert.rejects(client.pollQR("unknown-token"), (e) => e.code === "HG_QR_GONE");
    assert.equal(calls.length, 2, "unknown token never calls upstream");
  }
  {
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-R");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: "4", token: "QR-R-NEW" } });
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-R"), (e) => e.code === "HG_QR_BAD_RESPONSE");
    assert.equal(calls.length, 2);
  }
});

test("pollQR status 4 refresh updates expiresAt from fresh expire_time without shrinking", async () => {
  let poll = null;
  const { client, calls } = newClient((url) => {
    if (url.includes(QR_PATHS.generate)) return generateOk("QR-EXP-1", { expire_time: 300 });
    if (url.includes(QR_PATHS.poll)) {
      if (!poll) throw new Error("poll queue empty");
      const next = poll;
      poll = null;
      return jsonResponse({ code: 0, data: next });
    }
    throw new Error("unexpected url " + url);
  });
  let res = await client.startQR();
  assert.equal(res.expiresAt, NOW + 300000);
  poll = { status: "4", token: "QR-EXP-2", qrcode: PNG_B64, expire_time: 500 };
  res = await client.pollQR("QR-EXP-1");
  assert.equal(res.status, "waiting");
  assert.equal(res.expiresAt, NOW + 500000, "fresh longer expire_time extends expiry");
  poll = { status: "4", token: "QR-EXP-3", qrcode: PNG_B64, expire_time: 120 };
  res = await client.pollQR("QR-EXP-1");
  assert.equal(res.expiresAt, NOW + 500000, "shorter expire_time never shrinks expiry");
  poll = { status: "4", token: "QR-EXP-4", qrcode: PNG_B64 };
  res = await client.pollQR("QR-EXP-1");
  assert.equal(res.expiresAt, NOW + 500000, "missing expire_time keeps previous expiry");
  poll = { status: "1" };
  res = await client.pollQR("QR-EXP-1");
  assert.equal(res.expiresAt, NOW + 500000);
  poll = { status: "2" };
  res = await client.pollQR("QR-EXP-1");
  assert.equal(res.expiresAt, NOW + 500000);
  const lastPoll = calls[calls.length - 1];
  assert.equal(new URL(lastPoll.url).searchParams.get("token"), "QR-EXP-4");
});

test("pollQR uses stored csrf cookie, collects session and profile on status 3", async () => {
  const control = { poll: null };
  const { client, calls } = newClient((url, record) => {
    if (url.includes(QR_PATHS.generate)) {
      return jsonResponse({ code: 0, data: { token: "QRCONNECT", qrcode: PNG_B64, expire_time: 1700000300 } }, {
        headers: { "set-cookie": ["passport_csrf_token=CSRF123; Path=/; Domain=.hongguoduanju.com"] },
      });
    }
    if (url.includes(QR_PATHS.poll)) {
      if (!control.poll) throw new Error("poll not set");
      return jsonResponse({ code: 0, data: control.poll });
    }
    if (url === "https://hongguoduanju.com/passport/web/confirm/?ticket=abc") {
      return errorResponse(302, {
        location: "https://www.hongguoduanju.com/passport/web/done/",
        "set-cookie": [
          "sessionid=SESSION_AUTH; Path=/; Domain=.hongguoduanju.com",
          "foo=not-auth; Path=/",
          "sid_guard=SIDGUARD; Path=/",
          "sid_tt=SIDTT; Path=/",
        ],
      });
    }
    if (url === "https://www.hongguoduanju.com/passport/web/done/") {
      return bytesResponse("ok", {
        status: 200,
        headers: {
          "x-tt-token": "TOKEN_CONNECT",
          "set-cookie": ["passport_auth_status=AUTH; Path=/"],
        },
      });
    }
    if (url.startsWith(ACCOUNT_API_BASE + "/reading/user/info/v1/")) {
      return jsonResponse({ code: 0, data: { user_name: "红果用户", avatar_url: "https://img/avatar", user_id_str: "12345", biz_user_id: "999" } });
    }
    throw new Error("unexpected url " + url);
  });
  await client.startQR();
  control.poll = { status: 3, redirect_url: "https://hongguoduanju.com/passport/web/confirm/?ticket=abc" };
  const res = await client.pollQR("QRCONNECT");
  assert.equal(res.status, "connected");
  assert.deepEqual(res.session, {
    cookie: "passport_auth_status=AUTH; passport_csrf_token=CSRF123; sessionid=SESSION_AUTH; sid_guard=SIDGUARD; sid_tt=SIDTT",
    token: "TOKEN_CONNECT",
  });
  assert.deepEqual(res.profile, { name: "红果用户", avatarUrl: "https://img/avatar", userId: "12345", bizUserId: "999" });
  // poll carries csrf cookie header; confirm carries cookies acquired at generate.
  const pollCall = calls[1];
  assert.ok(pollCall.url.includes(QR_PATHS.poll));
  assert.equal(headerOf(pollCall.init.headers, "x-tt-passport-csrf-token"), "CSRF123");
  const confirmCall = calls[2];
  assert.equal(confirmCall.url, "https://hongguoduanju.com/passport/web/confirm/?ticket=abc");
  assert.equal(confirmCall.init.redirect, "manual");
  assert.equal(headerOf(confirmCall.init.headers, "Cookie"), "passport_csrf_token=CSRF123");
  const doneCall = calls[3];
  assert.equal(doneCall.url, "https://www.hongguoduanju.com/passport/web/done/");
  assert.equal(doneCall.init.redirect, "manual");
  assert.ok(headerOf(doneCall.init.headers, "Cookie").includes("sessionid=SESSION_AUTH"));
  const doneCookie = headerOf(doneCall.init.headers, "Cookie");
  assert.equal(doneCookie.includes("sid_guard=SIDGUARD"), false, "host-only cookie is not sent to another host");
  assert.ok(res.session.cookie.includes("sid_guard=SIDGUARD"), "host-only cookie is still collected for the session");
  const profileCall = calls[4];
  assert.ok(profileCall.url.startsWith(ACCOUNT_API_BASE + "/reading/user/info/v1/"));
  assert.equal(headerOf(profileCall.init.headers, "Cookie"), res.session.cookie);
  assert.equal(headerOf(profileCall.init.headers, "x-tt-token"), "TOKEN_CONNECT");
  assert.equal(headerOf(profileCall.init.headers, "openudid") === undefined, true);
  assert.equal(new URL(profileCall.url).searchParams.get("openudid"), DEVICE.openudid);
  // Attempt is deleted after connection.
  const before = calls.length;
  await assert.rejects(client.pollQR("QRCONNECT"), (e) => e.code === "HG_QR_GONE");
  assert.equal(calls.length, before);
});

test("pollQR enforces redirect whitelist during credential collection", async () => {
  const badRedirects = [
    ["http", "http://hongguoduanju.com/passport/web/confirm/"],
    ["other-host", "https://evil.example/passport/web/confirm/"],
    ["userinfo", "https://" + "user" + ":" + "pw" + "@hongguoduanju.com/passport/web/confirm/"],
    ["port", "https://hongguoduanju.com:8443/passport/web/confirm/"],
    ["path", "https://hongguoduanju.com/reading/x"],
    ["encoded-traversal", "https://hongguoduanju.com/passport/%2e%2e/evil"],
    ["suffix-host", "https://hongguoduanju.com.evil.example/passport/web/confirm/"],
  ];
  for (const pair of badRedirects) {
    const label = pair[0];
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-BAD");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: 3, redirect_url: pair[1] } });
      throw new Error("unexpected url " + url + " (" + label + ")");
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-BAD"), (e) => e.code === "HG_QR_REDIRECT", "reject " + label);
    assert.equal(calls.length, 2, "bad redirect is rejected before any fetch: " + label);
    assert.equal(calls.some((c) => c.url.includes("evil.example")), false);
  }
  {
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-LOOP");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: 3, redirect_url: "/passport/web/confirm/" } });
      if (url.includes("/passport/web/confirm/")) return errorResponse(302, { location: "/passport/web/confirm/" });
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-LOOP"), (e) => e.code === "HG_QR_TOO_MANY_REDIRECTS");
    const confirmFetches = calls.filter((c) => c.url.includes("/passport/web/confirm/"));
    assert.equal(confirmFetches.length, MAX_QR_REDIRECTS);
    assert.equal(MAX_QR_REDIRECTS, 5);
    // Failed attempt is invalidated.
    const before = calls.length;
    await assert.rejects(client.pollQR("QR-LOOP"), (e) => e.code === "HG_QR_GONE");
    assert.equal(calls.length, before);
  }
  {
    // A redirect hop that leaves the whitelist is rejected before it is fetched.
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-HOP");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: 3, redirect_url: "/passport/web/start/" } });
      if (url === "https://hongguoduanju.com/passport/web/start/") {
        return errorResponse(302, { location: "https://evil.example/steal" });
      }
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-HOP"), (e) => e.code === "HG_QR_REDIRECT");
    assert.equal(calls.some((c) => c.url.includes("evil.example")), false);
    assert.equal(calls.length, 3);
  }
  {
    // Second-hop trusted host is fetched, but a non-2xx confirmation fails closed.
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-302");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: 3, redirect_url: "/passport/web/start/" } });
      if (url === "https://hongguoduanju.com/passport/web/start/") {
        return errorResponse(302, { location: "https://www.hongguoduanju.com/passport/web/denied/" });
      }
      if (url === "https://www.hongguoduanju.com/passport/web/denied/") return errorResponse(403);
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-302"), (e) => e.code === "HG_QR_CONFIRM_HTTP" && e.status === 403);
    assert.equal(calls.length, 4);
  }
});

test("pollQR rejects credential-less confirmation and poll error codes", async () => {
  {
    const { client, calls } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-NOCRED");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: 3 } });
      if (url.startsWith(ACCOUNT_API_BASE)) throw new Error("profile must not be fetched without credentials");
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-NOCRED"), (e) => e.code === "HG_QR_NO_CREDENTIALS");
    assert.equal(calls.length, 2);
    await assert.rejects(client.pollQR("QR-NOCRED"), (e) => e.code === "HG_QR_GONE");
  }
  {
    const { client } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-CAP");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { status: "1", captcha: "verify" } });
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-CAP"), (e) => e.code === "HG_QR_CAPTCHA");
  }
  {
    const { client } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-ERR");
      if (url.includes(QR_PATHS.poll)) return jsonResponse({ code: 0, data: { error_code: 777 } });
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-ERR"), (e) => e.code === "HG_QR_ERROR" && e.qrCode === 777);
  }
  {
    const { client } = newClient((url) => {
      if (url.includes(QR_PATHS.generate)) return generateOk("QR-POLL500");
      if (url.includes(QR_PATHS.poll)) return errorResponse(500);
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-POLL500"), (e) => e.code === "HG_PASSPORT_HTTP" && e.status === 500);
  }
  {
    const { client, calls } = newClient((url) => {
      if (url.includes("get_qrcode")) return generateOk("QR-OVERSIZE");
      if (url.includes(QR_PATHS.poll)) {
        return jsonResponse({ code: 0, data: { status: 3, redirect_url: "https://hongguoduanju.com/passport/web/confirm/" } });
      }
      if (url === "https://hongguoduanju.com/passport/web/confirm/") {
        // Oversize redirect response body is not read; redirect handling keeps going.
        return { status: 200, headers: makeHeaders({ "content-type": "application/json" }), body: new ReadableStream({ start(c) { c.error(new Error("stream failed")); } }) };
      }
      throw new Error("unexpected url " + url);
    });
    await client.startQR();
    await assert.rejects(client.pollQR("QR-OVERSIZE"), (e) => e.code === "HG_QR_CONFIRM_HTTP" || e.code === "HG_PASSPORT_HTTP" || e.code === "HG_QR_NO_CREDENTIALS" || e.code === "HG_QR_BAD_RESPONSE" || e.code === "HG_NETWORK");
    assert.ok(calls.length >= 2);
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

test("client timeout covers stalled response body and aborts each attempt", async () => {
  const { client, calls } = newClient(() => ({
    status: 200,
    headers: makeHeaders({ "content-type": "application/json" }),
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{\"code\":0,")); } }),
  }), { timeoutMs: 30 });
  const started = Date.now();
  await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_TIMEOUT");
  assert.ok(Date.now() - started < 2000);
  assert.equal(calls.length, 2, "GET is retried once after timeout");
  assert.equal(calls.every((c) => c.init.signal && c.init.signal.aborted === true), true);
});

test("client rejects a readable non-stream response body instead of unbounded arrayBuffer/text", async () => {
  let usedUnbounded = false;
  const { client, calls } = newClient(() => ({
    status: 200,
    headers: makeHeaders({ "content-type": "application/json" }),
    body: null,
    async arrayBuffer() { usedUnbounded = true; return new ArrayBuffer(8); },
    async text() { usedUnbounded = true; return JSON.stringify({ code: 0, data: {} }); },
  }));
  await assert.rejects(client.readHistory(SESSION), (e) => e.code === "HG_BAD_RESPONSE");
  assert.equal(usedUnbounded, false);
  assert.equal(calls.length, 1, "HG_BAD_RESPONSE is not retried");
});

let failures = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log("ok - " + t.name);
  } catch (err) {
    failures++;
    console.error("FAIL - " + t.name);
    console.error(err && err.stack ? err.stack : String(err));
  }
}
console.log((tests.length - failures) + "/" + tests.length + " tests passed");
if (failures > 0) process.exitCode = 1;
