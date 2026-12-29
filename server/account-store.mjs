// 红果账号连接存储：主密钥管理 + AES-256-GCM 密封 + hongguo_links CRUD。
// 安全约定：本模块不打印任何日志，错误消息/异常里绝不包含 cookie、token、密钥或明文。
// secrets 列只保存 base64(iv(12) || tag(16) || ciphertext)，AAD 绑定表用途与本站 userId。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fail } from "./errors.mjs";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const ACCOUNT_KEY_FILE = "account.key";
const ENV_KEY = "HG_ACCOUNT_KEY";
const AAD_PREFIX = "hongguo_links:secrets:v1:user:";
const MAX_COOKIE = 64 * 1024;
const MAX_TOKEN = 16 * 1024;
const MAX_ERROR = 300;
const MAX_NAME = 120;
const MAX_URL = 1000;
const MAX_ID = 64;
const DECRYPT_FAILED_MESSAGE = "红果账号凭据无法解密（密钥不匹配或数据已损坏）";

function storeError(code, message, cause) {
  const error = fail(code, message);
  if (cause !== undefined) error.cause = cause;
  return error;
}

function decryptFailed() {
  return storeError("ACCOUNT_DECRYPT_FAILED", DECRYPT_FAILED_MESSAGE);
}

// 仅属主可读写（0600/0400 等）才算安全；Windows 无 POSIX mode，调用处会按平台跳过。
export function isSecureKeyFileMode(mode) {
  return Number.isFinite(Number(mode)) && (Number(mode) & 0o077) === 0;
}

// 主密钥输入：Buffer/Uint8Array(32 字节)，或 64 位 hex，或 43/44 位 base64url（可带一个 =）。
export function parseAccountKey(raw) {
  if (raw instanceof Uint8Array) {
    if (raw.length === KEY_BYTES) return Buffer.from(raw);
    throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥长度无效：需要 32 字节");
  }
  if (typeof raw !== "string") {
    throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥格式无效：需要 32 字节的 hex 或 base64url");
  }
  const text = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, "hex");
  if (/^[A-Za-z0-9_-]{43}=?$/.test(text)) {
    const buf = Buffer.from(text, "base64url");
    if (buf.length === KEY_BYTES) return buf;
  }
  throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥格式无效：需要 32 字节的 hex 或 base64url");
}

function keyFilePath(dataDir) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw storeError("ACCOUNT_KEY_INVALID", "未配置红果账号密钥：需要 HG_ACCOUNT_KEY 或 DATA_DIR");
  }
  return path.join(path.resolve(dataDir), ACCOUNT_KEY_FILE);
}

// 读取已有的 account.key；不存在返回 null；存在但格式/权限/类型不对一律显式失败，绝不悄悄换钥。
function readKeyFile(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw storeError("ACCOUNT_KEY_IO", "无法读取红果账号密钥文件", error);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥路径不是普通文件");
  }
  if (process.platform !== "win32" && !isSecureKeyFileMode(stat.mode)) {
    throw storeError("ACCOUNT_KEY_PERMISSIONS", "红果账号密钥文件权限过宽：需要 chmod 600");
  }
  if (stat.size > 4096) {
    throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥文件格式无效：需要 32 字节 hex 或 base64url");
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw storeError("ACCOUNT_KEY_IO", "无法读取红果账号密钥文件", error);
  }
  try {
    return parseAccountKey(text);
  } catch {
    throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥文件格式无效：需要 32 字节 hex 或 base64url");
  }
}

function writeExclusiveKeyFile(file, text) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeSync(fd, Buffer.from(text, "utf8"));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
}

// 首次启动生成 32 随机字节，写入同目录临时文件后 link 到 account.key（原子且不覆盖并发赢家）。
function loadOrCreateKeyFile(dataDir) {
  const file = keyFilePath(dataDir);
  const dir = path.dirname(file);
  const existing = readKeyFile(file);
  if (existing) return existing;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw storeError("ACCOUNT_KEY_IO", "无法创建数据目录以写入红果账号密钥", error);
  }
  const raw = crypto.randomBytes(KEY_BYTES);
  const text = raw.toString("hex") + "\n";
  const tmp = path.join(dir, `.${ACCOUNT_KEY_FILE}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeSync(fd, Buffer.from(text, "utf8"));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
    try {
      fs.linkSync(tmp, file);
      return raw;
    } catch (error) {
      if (error && error.code === "EEXIST") {
        const winner = readKeyFile(file);
        if (!winner) throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥文件创建后不可用");
        return winner;
      }
      // 个别文件系统不支持硬链接：退回独占创建，仍不覆盖已有文件。
      try {
        writeExclusiveKeyFile(file, text);
        return raw;
      } catch (fallbackError) {
        if (fallbackError && fallbackError.code === "EEXIST") {
          const winner = readKeyFile(file);
          if (!winner) throw storeError("ACCOUNT_KEY_INVALID", "红果账号密钥文件创建后不可用");
          return winner;
        }
        throw storeError("ACCOUNT_KEY_IO", "无法写入红果账号密钥文件", fallbackError);
      }
    }
  } catch (error) {
    if (error && typeof error.code === "string" && error.code.startsWith("ACCOUNT_")) throw error;
    throw storeError("ACCOUNT_KEY_IO", "无法写入红果账号密钥文件", error);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能已不在 */ }
  }
}

// 优先级：显式 key 参数（测试/嵌入注入）> HG_ACCOUNT_KEY > DATA_DIR/account.key。
function resolveMasterKey({ dataDir, key }) {
  if (key !== undefined && key !== null && key !== "") return parseAccountKey(key);
  const envKey = process.env[ENV_KEY];
  if (typeof envKey === "string" && envKey.trim() !== "") return parseAccountKey(envKey);
  return loadOrCreateKeyFile(dataDir);
}

function normalizeUserId(userId) {
  if (typeof userId !== "number" && typeof userId !== "string") throw fail("BAD_INPUT", "无效的用户 id");
  const n = Number(userId);
  if (!Number.isSafeInteger(n) || n <= 0) throw fail("BAD_INPUT", "无效的用户 id");
  return n;
}

function normalizeTimestamp(value, label) {
  const n = Number(value);
  if (value === null || value === "" || !Number.isFinite(n) || n < 0 || !Number.isSafeInteger(n)) {
    throw fail("BAD_INPUT", `无效的${label}`);
  }
  return Math.floor(n);
}

function cleanText(value, max) {
  if (value === null || value === undefined) return "";
  return String(value).trim().slice(0, max);
}

function safeAvatarUrl(value) {
  const url = cleanText(value, MAX_URL);
  return /^https?:\/\//i.test(url) ? url : "";
}

// 账户展示资料白名单；永不带凭据，也不保留上游多余字段。
function normalizeAccount(account) {
  const a = account && typeof account === "object" ? account : {};
  return {
    name: cleanText(a.name, MAX_NAME),
    avatarUrl: safeAvatarUrl(a.avatarUrl),
    userId: cleanText(a.userId, MAX_ID),
    bizUserId: cleanText(a.bizUserId, MAX_ID),
    provisioned: true,
  };
}

function parseStoredAccount(text) {
  let a;
  try {
    a = JSON.parse(String(text));
  } catch {
    throw storeError("ACCOUNT_DATA_CORRUPT", "红果账号连接数据已损坏");
  }
  if (!a || typeof a !== "object" || Array.isArray(a)) {
    throw storeError("ACCOUNT_DATA_CORRUPT", "红果账号连接数据已损坏");
  }
  return {
    name: cleanText(a.name, MAX_NAME),
    avatarUrl: safeAvatarUrl(a.avatarUrl),
    userId: cleanText(a.userId, MAX_ID),
    bizUserId: cleanText(a.bizUserId, MAX_ID),
    provisioned: a.provisioned !== false,
  };
}

function parseStoredJson(text, label) {
  if (text === null || text === undefined || text === "") return null;
  try {
    return JSON.parse(String(text));
  } catch {
    throw storeError("ACCOUNT_DATA_CORRUPT", `红果账号${label}已损坏`);
  }
}

function serializeJsonField(value, label) {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw fail("BAD_INPUT", `红果账号${label}必须是对象或 null`);
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw fail("BAD_INPUT", `红果账号${label}无法序列化`);
  }
  if (typeof text !== "string") throw fail("BAD_INPUT", `红果账号${label}无法序列化`);
  return text;
}

function aadFor(userId) {
  return Buffer.from(AAD_PREFIX + userId, "utf8");
}

// 连接代次：密文每次 setConnection 都用新随机 IV 重新密封，因此 SHA-256(密文) 可唯一标识一次连接。
// 它不是凭据或密钥，不返回给浏览器；用于阻止断开/换绑后在途的旧同步写入状态或采用旧快照。
function connectionIdForSealed(sealed) {
  return crypto.createHash("sha256").update("hongguo-links:connection:v1:", "utf8").update(String(sealed), "utf8").digest("hex");
}

export class AccountStore {
  constructor(db, { dataDir, key, now } = {}) {
    if (!db || typeof db.prepare !== "function") {
      throw storeError("BAD_INPUT", "AccountStore 需要有效的数据库连接");
    }
    this.db = db;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.key = resolveMasterKey({ dataDir, key });
  }

  // 仅供内部/测试验证密文用；不用于日志。
  _seal(userId, secrets) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aadFor(userId));
    const plaintext = Buffer.from(JSON.stringify(secrets), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    plaintext.fill(0);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString("base64");
  }

  _open(userId, blob) {
    if (typeof blob !== "string" || blob.length === 0 || blob.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) {
      throw decryptFailed();
    }
    const buf = Buffer.from(blob, "base64");
    if (buf.length < IV_BYTES + TAG_BYTES) throw decryptFailed();
    const iv = buf.subarray(0, IV_BYTES);
    const tag = buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = buf.subarray(IV_BYTES + TAG_BYTES);
    let plaintext = null;
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(aadFor(userId));
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const secrets = JSON.parse(plaintext.toString("utf8"));
      if (!secrets || typeof secrets !== "object" || typeof secrets.cookie !== "string" || typeof secrets.token !== "string"
        || (!secrets.cookie && !secrets.token)) {
        throw decryptFailed();
      }
      return { cookie: secrets.cookie, token: secrets.token };
    } catch (error) {
      if (plaintext) plaintext.fill(0);
      if (error && error.code === "ACCOUNT_DECRYPT_FAILED") throw error;
      throw decryptFailed();
    }
  }

  // 保存/替换连接：重新扫码会覆盖旧连接并清空旧的同步状态/基线（新连接从干净基线开始）。
  // 返回 getPublic 视图（不含凭据）。
  setConnection(userId, input = {}) {
    const uid = normalizeUserId(userId);
    const data = input && typeof input === "object" ? input : {};
    // 官方登录态以 Cookie 会话为主，x-tt-token 允许为空（仍至少保留一种凭据）。
    if (data.cookie !== undefined && typeof data.cookie !== "string") throw fail("BAD_INPUT", "红果账号 Cookie 格式无效");
    if (data.token !== undefined && typeof data.token !== "string") throw fail("BAD_INPUT", "红果账号令牌格式无效");
    const cookie = typeof data.cookie === "string" ? data.cookie.trim() : "";
    const token = typeof data.token === "string" ? data.token.trim() : "";
    if (!cookie && !token) throw fail("BAD_INPUT", "缺少红果账号凭据");
    if (cookie.length > MAX_COOKIE || token.length > MAX_TOKEN) throw fail("BAD_INPUT", "红果账号凭据过长");
    const account = normalizeAccount(data.account);
    const connectedAt = data.connectedAt === undefined || data.connectedAt === null
      ? Math.floor(Number(this.now()))
      : normalizeTimestamp(data.connectedAt, "连接时间");
    if (!Number.isFinite(connectedAt)) throw fail("BAD_INPUT", "无效的连接时间");
    const expiresAt = data.expiresAt === undefined || data.expiresAt === null
      ? null
      : normalizeTimestamp(data.expiresAt, "过期时间");
    const blob = this._seal(uid, { cookie, token });
    this.db.prepare(
      `INSERT INTO hongguo_links (user_id, secrets, account_json, connected_at, expires_at, last_sync_at, last_error, last_summary, sync_state)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
       ON CONFLICT(user_id) DO UPDATE SET
         secrets = excluded.secrets, account_json = excluded.account_json,
         connected_at = excluded.connected_at, expires_at = excluded.expires_at,
         last_sync_at = NULL, last_error = NULL, last_summary = NULL, sync_state = NULL`,
    ).run(uid, blob, JSON.stringify(account), connectedAt, expiresAt);
    return this.getPublic(uid);
  }

  // 服务端内部使用（同步引擎）：返回解密后的 cookie/token 与展示/状态字段；未连接返回 null。
  // 密钥不匹配、跨用户密文、篡改、密文格式损坏都会抛出 ACCOUNT_DECRYPT_FAILED。
  getConnection(userId) {
    const uid = normalizeUserId(userId);
    const row = this.db.prepare(
      `SELECT secrets, account_json, connected_at, expires_at, last_sync_at, last_error, last_summary, sync_state
       FROM hongguo_links WHERE user_id = ?`,
    ).get(uid);
    if (!row) return null;
    const secrets = this._open(uid, row.secrets);
    const account = parseStoredAccount(row.account_json);
    return {
      cookie: secrets.cookie,
      token: secrets.token,
      connectionId: connectionIdForSealed(row.secrets),
      account,
      connectedAt: row.connected_at,
      expiresAt: row.expires_at === undefined ? null : row.expires_at,
      lastSyncAt: row.last_sync_at === undefined ? null : row.last_sync_at,
      lastError: row.last_error === undefined ? null : row.last_error,
      summary: parseStoredJson(row.last_summary, "同步摘要"),
      syncState: parseStoredJson(row.sync_state, "同步基线"),
    };
  }

  // 只返回当前连接的 opaque 代次（无密文/凭据）；未连接返回 null。供同步引擎做写前失效栅栏。
  getConnectionId(userId) {
    const uid = normalizeUserId(userId);
    const row = this.db.prepare("SELECT secrets FROM hongguo_links WHERE user_id = ?").get(uid);
    return row ? connectionIdForSealed(row.secrets) : null;
  }

  // 浏览器可见视图：只有脱敏状态/展示名/头像/同步摘要，永不含 cookie/token/红果内部 id。
  getPublic(userId) {
    const uid = normalizeUserId(userId);
    const row = this.db.prepare(
      `SELECT account_json, connected_at, last_sync_at, last_error, last_summary FROM hongguo_links WHERE user_id = ?`,
    ).get(uid);
    if (!row) return null;
    const account = parseStoredAccount(row.account_json);
    return {
      connected: true,
      account: { name: account.name, avatarUrl: account.avatarUrl },
      connectedAt: row.connected_at,
      lastSyncAt: row.last_sync_at === undefined ? null : row.last_sync_at,
      lastError: row.last_error === undefined ? null : row.last_error,
      summary: parseStoredJson(row.last_summary, "同步摘要"),
    };
  }

  // 部分更新同步状态：undefined 字段保持不变，null 清空；绝不触碰 secrets/account_json/connected_at。
  // 返回更新后的 getPublic 视图；该用户未连接返回 null。
  // 必须传入开始时 getConnection 得到的 expectedConnectionId（连接代次）。若期间断开或重新扫码换绑，
  // 条件更新不会命中并返回 null；旧连接的结果/基线绝不会写进新连接。
  updateSyncState(userId, patch = {}, options = {}) {
    const uid = normalizeUserId(userId);
    const expected = options && typeof options === "object" ? options.expectedConnectionId : undefined;
    const currentId = this.getConnectionId(uid);
    if (currentId === null) return null;
    if (typeof expected !== "string" || expected !== currentId) return null;
    const p = patch && typeof patch === "object" ? patch : {};
    const sets = [];
    const values = [];
    if (p.syncState !== undefined) {
      sets.push("sync_state = ?");
      values.push(serializeJsonField(p.syncState, "同步基线"));
    }
    if (p.lastSyncAt !== undefined) {
      sets.push("last_sync_at = ?");
      values.push(p.lastSyncAt === null ? null : normalizeTimestamp(p.lastSyncAt, "同步时间"));
    }
    if (p.lastError !== undefined) {
      if (p.lastError === null) {
        sets.push("last_error = ?");
        values.push(null);
      } else if (typeof p.lastError !== "string") {
        throw fail("BAD_INPUT", "无效的同步错误信息");
      } else {
        const text = p.lastError.trim().slice(0, MAX_ERROR);
        sets.push("last_error = ?");
        values.push(text || null);
      }
    }
    if (p.summary !== undefined) {
      sets.push("last_summary = ?");
      values.push(serializeJsonField(p.summary, "同步摘要"));
    }
    if (!sets.length) return this.getPublic(uid);
    // 代次校验与 UPDATE 之间没有 await，Node 单线程下不会被断开/换绑插入。
    const info = this.db.prepare(`UPDATE hongguo_links SET ${sets.join(", ")} WHERE user_id = ?`).run(...values, uid);
    if (Number(info.changes) === 0) return null;
    return this.getPublic(uid);
  }

  // 断开连接：删除密文行；返回是否确实删除了连接（幂等）。
  clearConnection(userId) {
    const uid = normalizeUserId(userId);
    const info = this.db.prepare("DELETE FROM hongguo_links WHERE user_id = ?").run(uid);
    return Number(info.changes) > 0;
  }
}

export function createAccountStore(db, options = {}) {
  return new AccountStore(db, options);
}
