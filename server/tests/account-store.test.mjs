#!/usr/bin/env node
// account-store.test.mjs — 红果账号连接密文存储 / 密钥管理 / v4 迁移专项测试（隔离临时目录，不联网）。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const { openDb } = await import(pathToFileURL(path.join(APP_ROOT, "server", "db.mjs")).href);
const { UserStore } = await import(pathToFileURL(path.join(APP_ROOT, "server", "users.mjs")).href);
const storeModule = await import(pathToFileURL(path.join(APP_ROOT, "server", "account-store.mjs")).href);
const { AccountStore, createAccountStore, parseAccountKey, isSecureKeyFileMode, ACCOUNT_KEY_FILE } = storeModule;
const STORE_SOURCE = fs.readFileSync(path.join(APP_ROOT, "server", "account-store.mjs"), "utf8");

const POSIX = process.platform !== "win32";
const KEY_A_HEX = "7a".repeat(32);
const KEY_B_HEX = "3c".repeat(32);
const KEY_B64 = Buffer.alloc(32, 0x5a).toString("base64url");
const COOKIE = "sessionid=COOKIE_SECRET_9f3a7c1e; uid_tt=TOKEN_COOKIE_4b2d";
const TOKEN = "x-tt-token-TOKEN_SECRET_5e8d1f0a9c";
const AAD_PREFIX = "hongguo_links:secrets:v1:user:";

const ORIGINAL_ENV = process.env.HG_ACCOUNT_KEY;
const activeDirs = [];
let passed = 0;
const failures = [];

function freshDir(prefix = "hg-account-store-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  activeDirs.push(dir);
  return dir;
}
function cleanupDirs() {
  for (const dir of activeDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
function resetEnv() {
  if (ORIGINAL_ENV === undefined) delete process.env.HG_ACCOUNT_KEY;
  else process.env.HG_ACCOUNT_KEY = ORIGINAL_ENV;
}
async function test(name, fn) {
  resetEnv();
  try {
    await fn();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    failures.push({ name, error });
    console.log("FAIL " + name + " :: " + String((error && error.stack) || error));
  } finally {
    cleanupDirs();
    resetEnv();
  }
}
function eq(actual, expected, message) { assert.deepEqual(actual, expected, message); }
function ok(value, message) { assert.ok(value, message); }
function expectCode(fn, code, message) {
  assert.throws(fn, (error) => {
    assert.equal(error && error.code, code, (message || "") + " :: got " + (error && error.code) + " / " + (error && error.message));
    return true;
  });
}

// 测试便捷包装：每次按当前连接代次更新；不带代次/旧代次的拒绝行为由专门用例直接调用原始方法验证。
function syncUpdate(store, userId, ...args) {
  return store.updateSyncState(userId, ...args, { expectedConnectionId: store.getConnectionId(userId) });
}

function openEnv(dir = freshDir()) {
  const db = openDb(dir);
  return { dir, db, close() { try { db.close(); } catch { /* ignore */ } } };
}
function mkUser(db, name) {
  const info = db.prepare("INSERT INTO users (username, phash, salt, created_at) VALUES (?, 'phash', 'salt', ?)").run(name, Date.now());
  return Number(info.lastInsertRowid);
}
function readRow(db, userId) {
  return db.prepare("SELECT * FROM hongguo_links WHERE user_id = ?").get(userId);
}
function flipByte(b64, index) {
  const buf = Buffer.from(b64, "base64");
  buf[index % buf.length] ^= 0x01;
  return buf.toString("base64");
}

await test("v4 迁移：创建 hongguo_links 表、外键 CASCADE 与列集合", () => {
  const env = openEnv();
  try {
    const version = env.db.prepare("PRAGMA user_version").get();
    eq(Number(version.user_version), 4);
    const columns = env.db.prepare("PRAGMA table_info(hongguo_links)").all().map((c) => c.name);
    eq(columns, ["user_id", "secrets", "account_json", "connected_at", "expires_at", "last_sync_at", "last_error", "last_summary", "sync_state"]);
    const fks = env.db.prepare("PRAGMA foreign_key_list(hongguo_links)").all();
    eq(fks.length, 1);
    eq(fks[0].table, "users");
    eq(fks[0].from, "user_id");
    eq(fks[0].to, "id");
    eq(String(fks[0].on_delete).toUpperCase(), "CASCADE");
  } finally { env.close(); }
});

await test("v4 迁移：已有 v3 库升级只补齐 v4，不清空既有用户数据", () => {
  const dir = freshDir();
  let env = openEnv(dir);
  const uid = mkUser(env.db, "upgrade_user");
  env.db.exec("DROP TABLE hongguo_links");
  env.db.exec("PRAGMA user_version = 3");
  env.close();
  env = openEnv(dir);
  try {
    eq(Number(env.db.prepare("PRAGMA user_version").get().user_version), 4);
    ok(env.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hongguo_links'").get());
    ok(env.db.prepare("SELECT id FROM users WHERE id = ?").get(uid));
  } finally { env.close(); }
});

await test("密钥文件：无环境变量时自动生成 32 字节 hex、权限 0600、原子无残留、可复用", () => {
  delete process.env.HG_ACCOUNT_KEY;
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "keyfile_user");
    const nowStore = createAccountStore(env.db, { dataDir: env.dir });
    ok(nowStore instanceof AccountStore);
    const keyFile = path.join(env.dir, ACCOUNT_KEY_FILE);
    ok(fs.existsSync(keyFile), "account.key 应被创建");
    const content = fs.readFileSync(keyFile, "utf8");
    ok(/^[0-9a-f]{64}\n$/.test(content), "密钥文件应为 64 位小写 hex + 换行");
    eq(Buffer.from(content.trim(), "hex").length, 32);
    if (POSIX) eq(fs.statSync(keyFile).mode & 0o777, 0o600);
    else console.log("  (win32: POSIX mode 不适用，已校验文件内容与 0o600 创建参数)");
    eq(fs.readdirSync(env.dir).filter((n) => n.includes(".tmp")), []);
    nowStore.setConnection(uid, { cookie: "cookie-kf", token: "token-kf", account: { name: "红果甲" } });
    const again = new AccountStore(env.db, { dataDir: env.dir });
    eq(again.getConnection(uid).cookie, "cookie-kf");
    eq(fs.readFileSync(keyFile, "utf8"), content);
  } finally { env.close(); }
});

await test("密钥文件：不存在的 dataDir 也能创建（含嵌套目录）", () => {
  delete process.env.HG_ACCOUNT_KEY;
  const root = freshDir();
  const nested = path.join(root, "nested", "data");
  const fakeDb = { prepare() { throw new Error("不应访问数据库"); } };
  createAccountStore(fakeDb, { dataDir: nested });
  ok(fs.statSync(path.join(nested, ACCOUNT_KEY_FILE)).isFile());
});

await test("密钥文件：权限过宽显式失败（POSIX）且不改写文件", () => {
  ok(isSecureKeyFileMode(0o600));
  ok(isSecureKeyFileMode(0o400));
  eq(isSecureKeyFileMode(0o644), false);
  eq(isSecureKeyFileMode(0o640), false);
  eq(isSecureKeyFileMode(0o604), false);
  eq(isSecureKeyFileMode(0o666), false);
  delete process.env.HG_ACCOUNT_KEY;
  const env = openEnv();
  try {
    createAccountStore(env.db, { dataDir: env.dir });
    const keyFile = path.join(env.dir, ACCOUNT_KEY_FILE);
    if (!POSIX) { console.log("  (win32: 跳过 chmod 0644 端到端权限用例; isSecureKeyFileMode 已跨平台覆盖)"); return; }
    const before = fs.readFileSync(keyFile, "utf8");
    fs.chmodSync(keyFile, 0o644);
    expectCode(() => createAccountStore(env.db, { dataDir: env.dir }), "ACCOUNT_KEY_PERMISSIONS");
    eq(fs.readFileSync(keyFile, "utf8"), before, "失败时不得改写密钥文件");
    fs.chmodSync(keyFile, 0o600);
    ok(createAccountStore(env.db, { dataDir: env.dir }));
  } finally { env.close(); }
});

await test("密钥文件：内容无效/空/长度不对/是目录时显式失败且不悄悄换钥", () => {
  delete process.env.HG_ACCOUNT_KEY;
  const cases = ["not-a-key\n", "", "ab".repeat(31) + "\n", "zz".repeat(32) + "\n", KEY_A_HEX.toUpperCase() + "00\n"];
  for (const bad of cases) {
    const env = openEnv();
    try {
      const keyFile = path.join(env.dir, ACCOUNT_KEY_FILE);
      fs.writeFileSync(keyFile, bad, { mode: 0o600 });
      if (POSIX) fs.chmodSync(keyFile, 0o600);
      expectCode(() => createAccountStore(env.db, { dataDir: env.dir }), "ACCOUNT_KEY_INVALID");
      eq(fs.readFileSync(keyFile, "utf8"), bad, "损坏的密钥文件必须保持原样");
    } finally { env.close(); }
  }
  const env = openEnv();
  try {
    const keyFile = path.join(env.dir, ACCOUNT_KEY_FILE);
    fs.mkdirSync(keyFile);
    expectCode(() => createAccountStore(env.db, { dataDir: env.dir }), "ACCOUNT_KEY_INVALID");
  } finally { env.close(); }
});

await test("parseAccountKey：接受 hex/base64url/Buffer(32)，拒绝错误长度与非法字符，不回显输入", () => {
  eq(parseAccountKey(KEY_A_HEX).toString("hex"), KEY_A_HEX);
  eq(parseAccountKey("  " + KEY_A_HEX + "\n").toString("hex"), KEY_A_HEX);
  eq(parseAccountKey(KEY_B64).toString("hex"), Buffer.alloc(32, 0x5a).toString("hex"));
  eq(parseAccountKey(KEY_B64 + "=").toString("hex"), Buffer.alloc(32, 0x5a).toString("hex"));
  eq(parseAccountKey(Buffer.alloc(32, 1)).toString("hex"), "01".repeat(32));
  const bads = ["", "abc", "ab".repeat(31), "zz".repeat(32), KEY_B64.slice(0, 42), KEY_B64 + "==", Buffer.alloc(31), Buffer.alloc(33), 123, null];
  for (const bad of bads) expectCode(() => parseAccountKey(bad), "ACCOUNT_KEY_INVALID");
  try { parseAccountKey("SUPER_SECRET_INPUT_DO_NOT_ECHO"); } catch (error) {
    ok(!String(error.message).includes("SUPER_SECRET_INPUT_DO_NOT_ECHO"), "错误消息不得回显密钥内容");
  }
});

await test("HG_ACCOUNT_KEY：hex 与 base64url 优先于密钥文件，不创建 account.key", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "env_user");
    process.env.HG_ACCOUNT_KEY = KEY_A_HEX;
    const a = createAccountStore(env.db, { dataDir: env.dir });
    a.setConnection(uid, { cookie: "cookie-env", token: "token-env", account: { name: "env" } });
    ok(!fs.existsSync(path.join(env.dir, ACCOUNT_KEY_FILE)), "环境变量存在时不应生成密钥文件");
    process.env.HG_ACCOUNT_KEY = KEY_B64;
    const b = createAccountStore(env.db, { dataDir: env.dir });
    expectCode(() => b.getConnection(uid), "ACCOUNT_DECRYPT_FAILED");
    process.env.HG_ACCOUNT_KEY = Buffer.from(KEY_B64, "base64url").toString("hex");
    b.setConnection(uid, { cookie: "cookie-b64", token: "token-b64", account: { name: "b64" } });
    process.env.HG_ACCOUNT_KEY = KEY_B64;
    const c = createAccountStore(env.db, { dataDir: env.dir });
    eq(c.getConnection(uid).token, "token-b64");
    process.env.HG_ACCOUNT_KEY = KEY_A_HEX;
    const d = createAccountStore(env.db, { dataDir: env.dir });
    expectCode(() => d.getConnection(uid), "ACCOUNT_DECRYPT_FAILED");
    process.env.HG_ACCOUNT_KEY = "bad-env-key";
    expectCode(() => createAccountStore(env.db, { dataDir: env.dir }), "ACCOUNT_KEY_INVALID");
    ok(!fs.existsSync(path.join(env.dir, ACCOUNT_KEY_FILE)));
  } finally { env.close(); }
});

await test("显式 key 参数优先于 HG_ACCOUNT_KEY", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "explicit_user");
    process.env.HG_ACCOUNT_KEY = KEY_A_HEX;
    const explicit = createAccountStore(env.db, { key: KEY_B_HEX });
    explicit.setConnection(uid, { cookie: "cookie-exp", token: "token-exp", account: { name: "explicit" } });
    const viaEnv = createAccountStore(env.db, { dataDir: env.dir });
    expectCode(() => viaEnv.getConnection(uid), "ACCOUNT_DECRYPT_FAILED");
    delete process.env.HG_ACCOUNT_KEY;
    const sameKey = createAccountStore(env.db, { key: KEY_B_HEX });
    eq(sameKey.getConnection(uid).cookie, "cookie-exp");
    ok(!fs.existsSync(path.join(env.dir, ACCOUNT_KEY_FILE)));
  } finally { env.close(); }
});

await test("AES-256-GCM 往返：字段对齐、密文布局 iv|tag|ciphertext、随机 IV、库文件无明文", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "crypto_user");
    let clock = 1700000000123;
    const store = createAccountStore(env.db, { key: KEY_A_HEX, now: () => clock });
    eq(store.getConnection(uid), null);
    eq(store.getPublic(uid), null);
    const account = { name: "红果用户甲", avatarUrl: "https://p.example.com/a.png", userId: "hg-123", bizUserId: "biz-456" };
    const pub = store.setConnection(uid, { cookie: "cookie-rt", token: "token-rt", account, connectedAt: 1700000000000, expiresAt: 1700003600000 });
    eq(pub, { connected: true, account: { name: "红果用户甲", avatarUrl: "https://p.example.com/a.png" }, connectedAt: 1700000000000, lastSyncAt: null, lastError: null, summary: null });
    const conn = store.getConnection(uid);
    ok(/^[0-9a-f]{64}$/.test(conn.connectionId), "每次连接有 64 位 hex 内部代次");
    const { connectionId: _generation, ...connRest } = conn;
    eq(connRest, {
      cookie: "cookie-rt",
      token: "token-rt",
      account: { name: "红果用户甲", avatarUrl: "https://p.example.com/a.png", userId: "hg-123", bizUserId: "biz-456", provisioned: true },
      connectedAt: 1700000000000,
      expiresAt: 1700003600000,
      lastSyncAt: null,
      lastError: null,
      summary: null,
      syncState: null,
    });
    const row = readRow(env.db, uid);
    ok(!row.secrets.includes("cookie-rt") && !row.secrets.includes("token-rt"));
    ok(!row.account_json.includes("cookie-rt") && !row.account_json.includes("token-rt"));
    const blob = Buffer.from(row.secrets, "base64");
    ok(blob.length > 28, "密文应包含 iv+tag+密文");
    const decipher = crypto.createDecipheriv("aes-256-gcm", parseAccountKey(KEY_A_HEX), blob.subarray(0, 12));
    decipher.setAAD(Buffer.from(AAD_PREFIX + uid, "utf8"));
    decipher.setAuthTag(blob.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString("utf8");
    eq(JSON.parse(plain), { cookie: "cookie-rt", token: "token-rt" });
    // 再用真实长度的凭据写入，验证库文件（含 WAL）不含明文。
    store.setConnection(uid, { cookie: COOKIE, token: TOKEN, account });
    clock = 1700000001000;
    const pub2 = store.setConnection(uid, { cookie: "cookie-rt2", token: "token-rt2", account });
    eq(pub2.connectedAt, clock, "未传 connectedAt 时应使用注入的 now()");
    let blobA = Buffer.from(readRow(env.db, uid).secrets, "base64");
    store.setConnection(uid, { cookie: "cookie-rt2", token: "token-rt2", account });
    const blobB = Buffer.from(readRow(env.db, uid).secrets, "base64");
    ok(!blobA.subarray(0, 12).equals(blobB.subarray(0, 12)), "每次密封必须使用新的随机 IV");
    ok(!blobA.subarray(28).equals(blobB.subarray(28)), "相同明文+不同 IV 的密文应不同");
    store.setConnection(uid, { cookie: COOKIE, token: TOKEN, account });
    eq(store.getConnection(uid).cookie, COOKIE);
    for (const name of fs.readdirSync(env.dir)) {
      if (name === ACCOUNT_KEY_FILE) continue;
      const buf = fs.readFileSync(path.join(env.dir, name));
      ok(!buf.includes(Buffer.from(COOKIE)), "明文 cookie 泄露到 " + name);
      ok(!buf.includes(Buffer.from(TOKEN)), "明文 token 泄露到 " + name);
    }
  } finally { env.close(); }
});

await test("AAD 绑定 userId：把 A 的密文行复制给 B 时 B 解密失败，A 不受影响", () => {
  const env = openEnv();
  try {
    const a = mkUser(env.db, "aad_a");
    const b = mkUser(env.db, "aad_b");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    store.setConnection(a, { cookie: "cookie-A", token: "token-A", account: { name: "A" } });
    store.setConnection(b, { cookie: "cookie-B", token: "token-B", account: { name: "B" } });
    const blobA = readRow(env.db, a).secrets;
    const blobB = readRow(env.db, b).secrets;
    env.db.prepare("UPDATE hongguo_links SET secrets = ? WHERE user_id = ?").run(blobA, b);
    expectCode(() => store.getConnection(b), "ACCOUNT_DECRYPT_FAILED");
    eq(store.getConnection(a).cookie, "cookie-A");
    eq(store.getConnection(a).token, "token-A");
    env.db.prepare("UPDATE hongguo_links SET secrets = ? WHERE user_id = ?").run(blobB, b);
    eq(store.getConnection(b).cookie, "cookie-B");
  } finally { env.close(); }
});

await test("篡改密文：IV/tag/ciphertext/截断/非法 base64 均抛 ACCOUNT_DECRYPT_FAILED，恢复后可解", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "tamper_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    store.setConnection(uid, { cookie: COOKIE, token: TOKEN, account: { name: "tamper" } });
    const original = readRow(env.db, uid).secrets;
    const setSecrets = (value) => env.db.prepare("UPDATE hongguo_links SET secrets = ? WHERE user_id = ?").run(value, uid);
    const raw = Buffer.from(original, "base64");
    const cases = [
      ["iv 翻转", flipByte(original, 3)],
      ["tag 翻转", flipByte(original, 12 + 5)],
      ["ciphertext 翻转", flipByte(original, 28 + 2)],
      ["截断 1 字节", raw.subarray(0, raw.length - 1).toString("base64")],
      ["截去全部密文", raw.subarray(0, 28).toString("base64")],
      ["字符串截断", original.slice(0, -4)],
      ["非法字符", "!!!!not-base64!!!!"],
      ["长度非 4 倍数", original.slice(0, -1)],
      ["空串", ""],
      ["过短", Buffer.from("short").toString("base64")],
    ];
    for (const [label, value] of cases) {
      setSecrets(value);
      expectCode(() => store.getConnection(uid), "ACCOUNT_DECRYPT_FAILED", label);
    }
    setSecrets(original);
    eq(store.getConnection(uid).cookie, COOKIE);
  } finally { env.close(); }
});

await test("错误密钥：另一把 32 字节 key 抛 ACCOUNT_DECRYPT_FAILED；密钥文件被替换也能发现", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "wrong_key");
    delete process.env.HG_ACCOUNT_KEY;
    const good = createAccountStore(env.db, { dataDir: env.dir });
    good.setConnection(uid, { cookie: "cookie-good", token: "token-good", account: { name: "k" } });
    const before = readRow(env.db, uid).secrets;
    const wrong = createAccountStore(env.db, { key: KEY_B_HEX });
    expectCode(() => wrong.getConnection(uid), "ACCOUNT_DECRYPT_FAILED");
    eq(readRow(env.db, uid).secrets, before, "解密失败不得改写密文行");
    ok(!JSON.stringify(wrong.getPublic(uid)).includes("cookie-good"));
    const keyFile = path.join(env.dir, ACCOUNT_KEY_FILE);
    const originalKeyFile = fs.readFileSync(keyFile, "utf8");
    fs.writeFileSync(keyFile, KEY_B_HEX + "\n");
    if (POSIX) fs.chmodSync(keyFile, 0o600);
    const replaced = createAccountStore(env.db, { dataDir: env.dir });
    expectCode(() => replaced.getConnection(uid), "ACCOUNT_DECRYPT_FAILED");
    eq(readRow(env.db, uid).secrets, before);
    fs.writeFileSync(keyFile, originalKeyFile);
    if (POSIX) fs.chmodSync(keyFile, 0o600);
    eq(createAccountStore(env.db, { dataDir: env.dir }).getConnection(uid).cookie, "cookie-good");
  } finally { env.close(); }
});

await test("重复 setConnection 替换旧连接：整行覆盖、旧凭据失效、同步状态清零（保持 connectedAt 语义）", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "replace_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    store.setConnection(uid, { cookie: "old-cookie", token: "old-token", account: { name: "旧号", avatarUrl: "https://p.example.com/old.png", userId: "old-id", bizUserId: "old-biz" } });
    syncUpdate(store, uid, { syncState: { cursor: 9 }, lastSyncAt: 111, lastError: "旧错误", summary: { text: "旧摘要" } });
    eq(store.getPublic(uid).summary, { text: "旧摘要" });
    const oldSecrets = readRow(env.db, uid).secrets;
    const newPub = store.setConnection(uid, { cookie: "new-cookie", token: "new-token", account: { name: "新号", avatarUrl: "https://p.example.com/new.png", userId: "new-id", bizUserId: "new-biz" }, connectedAt: 222, expiresAt: 333 });
    eq(newPub, { connected: true, account: { name: "新号", avatarUrl: "https://p.example.com/new.png" }, connectedAt: 222, lastSyncAt: null, lastError: null, summary: null });
    eq(env.db.prepare("SELECT COUNT(*) AS n FROM hongguo_links").get().n, 1);
    const conn = store.getConnection(uid);
    eq(conn.cookie, "new-cookie");
    eq(conn.token, "new-token");
    eq(conn.account, { name: "新号", avatarUrl: "https://p.example.com/new.png", userId: "new-id", bizUserId: "new-biz", provisioned: true });
    eq(conn.connectedAt, 222);
    eq(conn.expiresAt, 333);
    eq(conn.lastSyncAt, null);
    eq(conn.lastError, null);
    eq(conn.summary, null);
    eq(conn.syncState, null);
    ok(readRow(env.db, uid).secrets !== oldSecrets);
    ok(!store.getConnection(uid).cookie.includes("old"));
    // setConnection 不传 connectedAt 时使用 now()；显式传 null 的 expiresAt 清空
    store.setConnection(uid, { cookie: "c3", token: "t3", account: { name: "三" }, connectedAt: 444 });
    eq(store.getConnection(uid).expiresAt, null);
  } finally { env.close(); }
});

await test("getPublic 只含脱敏资料与同步摘要，永不返回 cookie/token/syncState/userId/bizUserId", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "public_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    eq(store.getPublic(uid), null);
    store.setConnection(uid, { cookie: COOKIE, token: TOKEN, account: { name: "公开名", avatarUrl: "https://p.example.com/a.png", userId: "hidden-id", bizUserId: "hidden-biz" } });
    syncUpdate(store, uid, { syncState: { opaque: true }, lastSyncAt: 1700000009999, lastError: null, summary: { ok: 3, label: "同步了 3 个账号" } });
    const pub = store.getPublic(uid);
    eq(Object.keys(pub).sort(), ["account", "connected", "connectedAt", "lastError", "lastSyncAt", "summary"]);
    eq(Object.keys(pub.account).sort(), ["avatarUrl", "name"]);
    eq(pub.connected, true);
    eq(pub.account, { name: "公开名", avatarUrl: "https://p.example.com/a.png" });
    eq(pub.lastSyncAt, 1700000009999);
    eq(pub.lastError, null);
    eq(pub.summary, { ok: 3, label: "同步了 3 个账号" });
    const text = JSON.stringify(pub);
    for (const secret of [COOKIE, TOKEN, "hidden-id", "hidden-biz", "opaque"]) ok(!text.includes(secret), "getPublic 泄露了 " + secret);
  } finally { env.close(); }
});

await test("updateSyncState：部分更新不影响凭据与账号；null 清空；undefined 保持；不存在或非法参数报错", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "sync_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    eq(syncUpdate(store, uid, { lastError: "无连接" }), null);
    store.setConnection(uid, { cookie: "cookie-s", token: "token-s", account: { name: "同步号" }, connectedAt: 100 });
    const secretsBefore = readRow(env.db, uid).secrets;
    const accountBefore = readRow(env.db, uid).account_json;
    const state = { cursor: 3, items: [1, 2, 3] };
    eq(syncUpdate(store, uid, { syncState: state }), { connected: true, account: { name: "同步号", avatarUrl: "" }, connectedAt: 100, lastSyncAt: null, lastError: null, summary: null });
    eq(store.getConnection(uid).syncState, state);
    syncUpdate(store, uid, { lastSyncAt: 500, lastError: "超时" });
    syncUpdate(store, uid, { summary: { position: 3 } });
    eq(store.getConnection(uid).syncState, state);
    eq(store.getConnection(uid).lastSyncAt, 500);
    eq(store.getConnection(uid).lastError, "超时");
    eq(store.getConnection(uid).summary, { position: 3 });
    eq(readRow(env.db, uid).secrets, secretsBefore);
    eq(readRow(env.db, uid).account_json, accountBefore);
    syncUpdate(store, uid, { lastSyncAt: undefined, lastError: undefined, summary: undefined, syncState: undefined });
    eq(store.getConnection(uid).lastSyncAt, 500);
    eq(store.getConnection(uid).lastError, "超时");
    eq(store.getConnection(uid).summary, { position: 3 });
    eq(store.getConnection(uid).syncState, state);
    syncUpdate(store, uid, { syncState: null, lastSyncAt: null, lastError: null, summary: null });
    const cleared = store.getConnection(uid);
    eq([cleared.syncState, cleared.lastSyncAt, cleared.lastError, cleared.summary], [null, null, null, null]);
    eq(cleared.cookie, "cookie-s");
    eq(cleared.token, "token-s");
    eq(cleared.connectedAt, 100);
    eq(syncUpdate(store, uid, {}), store.getPublic(uid));
    expectCode(() => syncUpdate(store, uid, { lastSyncAt: "昨天" }), "BAD_INPUT");
    expectCode(() => syncUpdate(store, uid, { lastSyncAt: -1 }), "BAD_INPUT");
    expectCode(() => syncUpdate(store, uid, { lastSyncAt: 1.5 }), "BAD_INPUT");
    expectCode(() => syncUpdate(store, uid, { lastError: 123 }), "BAD_INPUT");
    expectCode(() => syncUpdate(store, uid, { summary: "字符串摘要" }), "BAD_INPUT");
    expectCode(() => syncUpdate(store, uid, { syncState: "{\"version\":1}" }), "BAD_INPUT");
    eq(syncUpdate(store, uid, { unknownField: 1 }), store.getPublic(uid));
    expectCode(() => syncUpdate(store, "not-a-user", { summary: "x" }), "BAD_INPUT");
    eq(syncUpdate(store, uid, { lastError: "错".repeat(500) }).lastError.length, 300);
    eq(syncUpdate(store, uid, { summary: { items: Array.from({ length: 5 }, (_, i) => i) } }).summary, { items: [0, 1, 2, 3, 4] });
    eq(store.getConnection(uid).cookie, "cookie-s");
  } finally { env.close(); }
});

await test("clearConnection：返回布尔、删除密文行、可重复清除、未连接用户 false", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "clear_user");
    const other = mkUser(env.db, "clear_other");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    eq(store.clearConnection(uid), false);
    store.setConnection(uid, { cookie: COOKIE, token: TOKEN, account: { name: "清除" } });
    store.setConnection(other, { cookie: "cookie-other", token: "token-other", account: { name: "保留" } });
    eq(store.clearConnection(uid), true);
    eq(readRow(env.db, uid), undefined);
    eq(store.getConnection(uid), null);
    eq(store.getPublic(uid), null);
    eq(store.clearConnection(uid), false);
    eq(store.getConnection(other).cookie, "cookie-other");
  } finally { env.close(); }
});

await test("删用户级联：UserStore.deleteAccount 清除 hongguo_links，其它用户不受影响", async () => {
  const env = openEnv();
  try {
    eq(Number(env.db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1);
    const users = new UserStore(env.db);
    const regA = await users.register("hg_cascade_a", "pw-hongguo-1");
    const regB = await users.register("hg_cascade_b", "pw-hongguo-2");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    store.setConnection(regA.user.id, { cookie: "cookie-A", token: "token-A", account: { name: "甲" } });
    store.setConnection(regB.user.id, { cookie: "cookie-B", token: "token-B", account: { name: "乙" } });
    await users.deleteAccount(regA.user.id, "pw-hongguo-1");
    eq(readRow(env.db, regA.user.id), undefined);
    eq(store.getConnection(regA.user.id), null);
    eq(store.getPublic(regA.user.id), null);
    eq(store.getConnection(regB.user.id).cookie, "cookie-B");
    eq(env.db.prepare("SELECT COUNT(*) AS n FROM hongguo_links").get().n, 1);
    await users.deleteAccount(regB.user.id, "pw-hongguo-2");
    eq(env.db.prepare("SELECT COUNT(*) AS n FROM hongguo_links").get().n, 0);
    // 外键约束生效：为不存在的用户直接插行会被拒绝
    expectCode(() => env.db.prepare("INSERT INTO hongguo_links (user_id, secrets, account_json, connected_at) VALUES (999999, 'x', '{}', 1)").run(), "ERR_SQLITE_ERROR");
    eq(env.db.prepare("SELECT COUNT(*) AS n FROM hongguo_links").get().n, 0);
  } finally { env.close(); }
});

await test("参数校验与脱敏：非法 userId/缺凭据/超长/非法时间/头像 URL/资料截断", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "validate_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    for (const bad of [undefined, null, 0, -1, 1.5, "abc", "", {}, [], NaN, Infinity]) {
      expectCode(() => store.setConnection(bad, { cookie: "c", token: "t" }), "BAD_INPUT");
      expectCode(() => store.getConnection(bad), "BAD_INPUT");
      expectCode(() => store.getPublic(bad), "BAD_INPUT");
      expectCode(() => store.clearConnection(bad), "BAD_INPUT");
    }
    expectCode(() => createAccountStore(null, { key: KEY_A_HEX }), "BAD_INPUT");
    expectCode(() => createAccountStore({}, { key: KEY_A_HEX }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, {}), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "" }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { token: "   " }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "", token: "  " }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "   ", token: "" }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: 123, token: "t" }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "c", token: 123 }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, null), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "c".repeat(64 * 1024 + 1), token: "t" }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "c", token: "t".repeat(16 * 1024 + 1) }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "c", token: "t", connectedAt: "昨天" }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "c", token: "t", connectedAt: -5 }), "BAD_INPUT");
    expectCode(() => store.setConnection(uid, { cookie: "c", token: "t", expiresAt: "never" }), "BAD_INPUT");
    eq(readRow(env.db, uid), undefined, "校验失败的 setConnection 不应写入任何行");
    // 设计约定：Cookie 会话与 x-tt-token 至少一种；扫码登录可能只下发 Cookie 会话。
    const cookieOnly = store.setConnection(uid, { cookie: "c-only", token: "" });
    eq(cookieOnly.connected, true);
    eq(store.getConnection(uid).cookie, "c-only");
    eq(store.getConnection(uid).token, "");
    const tokenOnly = store.setConnection(uid, { cookie: "   ", token: "t-only" });
    eq(tokenOnly.connected, true);
    eq(store.getConnection(uid).cookie, "");
    eq(store.getConnection(uid).token, "t-only");
    const pub = store.setConnection(uid, {
      cookie: "  cookie-trim  ",
      token: "  token-trim  ",
      account: {
        name: "  " + "名".repeat(200) + "  ",
        avatarUrl: "javascript:alert(1)",
        userId: "u".repeat(200),
        bizUserId: "b".repeat(200),
        extra: "should-not-persist",
      },
    });
    const conn = store.getConnection(uid);
    eq(conn.cookie, "cookie-trim");
    eq(conn.token, "token-trim");
    eq(conn.account.avatarUrl, "");
    eq(conn.account.name.length, 120);
    eq(conn.account.userId.length, 64);
    eq(conn.account.bizUserId.length, 64);
    eq(conn.account.provisioned, true);
    eq(Object.keys(conn.account).sort(), ["avatarUrl", "bizUserId", "name", "provisioned", "userId"]);
    ok(!readRow(env.db, uid).account_json.includes("should-not-persist"));
    ok(!JSON.stringify(pub).includes("javascript:"));
    eq(store.getPublic(uid).account.avatarUrl, "");
    store.setConnection(uid, { cookie: "c", token: "t", account: { name: "http", avatarUrl: "http://p.example.com/x.png" } });
    eq(store.getConnection(uid).account.avatarUrl, "http://p.example.com/x.png");
    store.setConnection(uid, { cookie: "c", token: "t", account: { name: "data", avatarUrl: "data:text/html,<script>" } });
    eq(store.getConnection(uid).account.avatarUrl, "");
    store.setConnection(uid, { cookie: "c", token: "t", account: null });
    eq(store.getConnection(uid).account, { name: "", avatarUrl: "", userId: "", bizUserId: "", provisioned: true });
    eq(syncUpdate(store, uid, null), store.getPublic(uid));
    expectCode(() => syncUpdate(store, uid, { lastError: null, summary: 5 }), "BAD_INPUT");
    expectCode(() => syncUpdate(store, uid, { syncState: [] }), "BAD_INPUT");
  } finally { env.close(); }
});

await test("数据损坏：account_json/sync_state/last_summary 非 JSON 时抛 ACCOUNT_DATA_CORRUPT", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "corrupt_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    store.setConnection(uid, { cookie: "cookie-c", token: "token-c", account: { name: "损坏" } });
    syncUpdate(store, uid, { syncState: { version: 1 }, summary: { ok: 1 }, lastError: "e" });
    const set = (sql, value) => env.db.prepare(sql).run(value, uid);
    set("UPDATE hongguo_links SET account_json = ? WHERE user_id = ?", "{not-json");
    expectCode(() => store.getConnection(uid), "ACCOUNT_DATA_CORRUPT");
    expectCode(() => store.getPublic(uid), "ACCOUNT_DATA_CORRUPT");
    set("UPDATE hongguo_links SET account_json = ? WHERE user_id = ?", "[]");
    expectCode(() => store.getConnection(uid), "ACCOUNT_DATA_CORRUPT");
    set("UPDATE hongguo_links SET account_json = ? WHERE user_id = ?", JSON.stringify({ name: "正常" }));
    set("UPDATE hongguo_links SET sync_state = ? WHERE user_id = ?", "{bad");
    expectCode(() => store.getConnection(uid), "ACCOUNT_DATA_CORRUPT");
    set("UPDATE hongguo_links SET sync_state = ? WHERE user_id = ?", JSON.stringify({ version: 1 }));
    set("UPDATE hongguo_links SET last_summary = ? WHERE user_id = ?", "not json");
    expectCode(() => store.getPublic(uid), "ACCOUNT_DATA_CORRUPT");
    expectCode(() => store.getConnection(uid), "ACCOUNT_DATA_CORRUPT");
    set("UPDATE hongguo_links SET last_summary = ? WHERE user_id = ?", JSON.stringify({ ok: true }));
    eq(store.getPublic(uid).summary, { ok: true });
  } finally { env.close(); }
});

await test("异常与日志不泄露秘密：错误消息不含 cookie/token/密钥，store.mjs 无 console", () => {
  ok(!/console\s*\./.test(STORE_SOURCE), "store.mjs 不应包含 console 调用");
  ok(!/process\.stdout|process\.stderr/.test(STORE_SOURCE), "store.mjs 不应直接写 stdout/stderr");
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "no_leak_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    store.setConnection(uid, { cookie: COOKIE, token: TOKEN, account: { name: "不泄露" } });
    env.db.prepare("UPDATE hongguo_links SET secrets = ? WHERE user_id = ?").run(flipByte(readRow(env.db, uid).secrets, 30), uid);
    for (const fn of [() => store.getConnection(uid), () => createAccountStore(env.db, { key: "zz".repeat(32) })]) {
      try {
        fn();
        ok(false, "应抛错");
      } catch (error) {
        const dump = [error.message, error.code, String(error.stack || ""), JSON.stringify(error)].join(" ");
        for (const secret of [COOKIE, TOKEN, KEY_A_HEX, KEY_B_HEX, AAD_PREFIX]) ok(!dump.includes(secret), "错误信息泄露 " + secret);
      }
    }
    // 运行期捕获代码内的 console 输出：合法与非法调用都不得打印
    const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
    const captured = [];
    console.log = (...a) => captured.push(["log", a]);
    console.warn = (...a) => captured.push(["warn", a]);
    console.error = (...a) => captured.push(["error", a]);
    console.info = (...a) => captured.push(["info", a]);
    console.debug = (...a) => captured.push(["debug", a]);
    try {
      const quiet = createAccountStore(env.db, { key: KEY_B_HEX });
      const quietUid = 987654;
      try { quiet.setConnection(uid < 0 ? 0 : uid, {}); } catch { /* 预期 */ }
      try { quiet.getConnection(uid); } catch { /* 预期：错 key */ }
      try { quiet.setConnection(uid, { cookie: COOKIE, token: TOKEN, account: { name: "q" } }); } catch { /* 预期 */ }
      void quietUid;
    } finally {
      Object.assign(console, saved);
    }
    eq(captured, [], "store 运行期不得输出 console");
  } finally { env.close(); }
});

await test("连接代次：getConnection 返回 opaque 代次；旧代次无法更新重绑/断开后的连接，且不进入公开视图", () => {
  const env = openEnv();
  try {
    const uid = mkUser(env.db, "generation_user");
    const store = createAccountStore(env.db, { key: KEY_A_HEX });
    eq(store.getConnectionId(uid), null);
    eq(store.updateSyncState(uid, { summary: { old: true } }, { expectedConnectionId: "f".repeat(64) }), null);
    store.setConnection(uid, { cookie: "cookie-g1", token: "token-g1", account: { name: "一代" } });
    const first = store.getConnection(uid);
    eq(typeof first.connectionId, "string");
    eq(first.connectionId.length, 64);
    eq(store.getConnectionId(uid), first.connectionId);
    eq(Object.keys(store.getPublic(uid)).includes("connectionId"), false, "公开视图不得泄露内部连接代次");
    eq(store.updateSyncState(uid, { summary: { bad: 1 } }, {}), null, "未提供代次不得更新");
    eq(store.updateSyncState(uid, { summary: { bad: 2 } }, { expectedConnectionId: "not-this-generation" }), null, "错误代次不得更新");
    eq(store.getConnection(uid).summary, null);
    eq(store.updateSyncState(uid, { summary: { first: 1 } }, { expectedConnectionId: first.connectionId }).summary, { first: 1 });
    store.setConnection(uid, { cookie: "cookie-g1", token: "token-g1", account: { name: "二代" } });
    const second = store.getConnection(uid);
    ok(second.connectionId !== first.connectionId, "即使凭据相同，重新扫码也必须产生新代次");
    eq(second.summary, null);
    eq(second.syncState, null);
    eq(store.updateSyncState(uid, { syncState: { favorites: ["999"] }, lastSyncAt: 999, lastError: "旧", summary: { stale: true } }, { expectedConnectionId: first.connectionId }), null, "旧同步不得写入新连接");
    eq(store.getConnection(uid).syncState, null);
    eq(store.getConnection(uid).lastSyncAt, null);
    eq(store.getConnection(uid).summary, null);
    eq(store.updateSyncState(uid, { syncState: { favorites: [] } }, { expectedConnectionId: second.connectionId }), store.getPublic(uid));
    eq(store.getConnection(uid).syncState, { favorites: [] });
    store.clearConnection(uid);
    eq(store.updateSyncState(uid, { summary: { gone: true } }, { expectedConnectionId: second.connectionId }), null, "断开后旧代次不得更新");
    eq(store.getConnectionId(uid), null);
  } finally { env.close(); }
});

if (failures.length > 0) {
  console.error("\nFAILED " + failures.length + " / passed " + passed);
  process.exitCode = 1;
} else {
  console.log("\nALL PASS (" + passed + " tests)");
}
