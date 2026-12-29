import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { fail } from "./errors.mjs";
import { hashAuthToken } from "./db.mjs";

const DAY = 24 * 60 * 60 * 1000;
const TOKEN_TTL = 30 * DAY;
const USER_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{3,20}$/;
// 允许的播放倍速（与前端 RATES 保持一致），服务端只落库这几个合法值。
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

const scryptAsync = promisify(scrypt);
// 异步 scrypt 不再阻塞事件循环；同时限制并行哈希数与排队长度，避免登录/注册洪泛耗尽 CPU。
const HASH_CONCURRENCY = Math.min(8, Math.max(1, Math.floor(Number(process.env.PASSWORD_HASH_CONCURRENCY) || 2)));
const HASH_QUEUE_MAX = Math.min(1024, Math.max(1, Math.floor(Number(process.env.PASSWORD_HASH_QUEUE_MAX) || 64)));
let activeHashes = 0;
const hashWaiters = [];

function acquireHashSlot() {
  if (activeHashes < HASH_CONCURRENCY) {
    activeHashes++;
    return Promise.resolve();
  }
  if (hashWaiters.length >= HASH_QUEUE_MAX) {
    const error = fail("RATE_LIMITED", "登录/注册请求过多，请稍后再试");
    error.retryAfter = 1;
    return Promise.reject(error);
  }
  return new Promise((resolve) => hashWaiters.push(resolve));
}
function releaseHashSlot() {
  const next = hashWaiters.shift();
  if (next) next();
  else activeHashes = Math.max(0, activeHashes - 1);
}
async function hashPassword(pw, salt) {
  await acquireHashSlot();
  try {
    const derived = await scryptAsync(String(pw), salt, 64);
    return Buffer.from(derived).toString("hex");
  } finally {
    releaseHashSlot();
  }
}
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), "hex");
  const y = Buffer.from(String(b), "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}
function str(value, max = 200) {
  return String(value == null ? "" : value).slice(0, max);
}
function num(value, def = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : def;
}

export class UserStore {
  constructor(db) {
    this.db = db;
    try { this.db.prepare("DELETE FROM auth_tokens WHERE expires_at < ?").run(Date.now()); } catch { /* 清理过期令牌失败不影响启动 */ }
  }

  // ---- 账号 ----
  async register(username, pw) {
    const name = String(username || "").trim();
    const pass = String(pw || "");
    if (!USER_RE.test(name)) throw fail("BAD_INPUT", "用户名需为 3–20 位中文、字母、数字或下划线");
    if (pass.length < 6 || pass.length > 64) throw fail("BAD_INPUT", "密码长度需为 6–64 位");
    const exists = this.db.prepare("SELECT id FROM users WHERE username = ?").get(name);
    if (exists) throw fail("USER_EXISTS", "用户名已被占用");
    const salt = randomBytes(16).toString("hex");
    const now = Date.now();
    let info;
    try {
      info = this.db
        .prepare("INSERT INTO users (username, phash, salt, created_at) VALUES (?, ?, ?, ?)")
        .run(name, await hashPassword(pass, salt), salt, now);
    } catch (error) {
      // 并发注册同名用户时，唯一约束会把竞态暴露到这里，统一转成 409。
      if (/unique constraint failed:\s*users\.username/i.test(String((error && error.message) || error)))
        throw fail("USER_EXISTS", "用户名已被占用");
      throw error;
    }
    const user = { id: Number(info.lastInsertRowid), username: name };
    return { token: this.issueToken(user.id), user };
  }

  async login(username, pw) {
    const name = String(username || "").trim();
    const row = this.db.prepare("SELECT id, username, phash, salt FROM users WHERE username = ?").get(name);
    if (!row) {
      // 用户不存在时也做一次等价开销的哈希，避免通过响应时间枚举用户名。
      await hashPassword(String(pw || ""), "0".repeat(32));
      throw fail("UNAUTHORIZED", "用户名或密码错误");
    }
    if (!safeEqualHex(row.phash, await hashPassword(String(pw || ""), row.salt)))
      throw fail("UNAUTHORIZED", "用户名或密码错误");
    const user = { id: Number(row.id), username: row.username };
    return { token: this.issueToken(user.id), user };
  }

  issueToken(userId) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db.prepare("INSERT INTO auth_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(hashAuthToken(token), userId, now, now + TOKEN_TTL);
    return token;
  }

  auth(token) {
    const t = String(token || "").trim();
    if (!t) return null;
    const tokenHash = hashAuthToken(t);
    const row = this.db
      .prepare("SELECT u.id, u.username, t.expires_at FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?")
      .get(tokenHash);
    if (!row) return null;
    if (Number(row.expires_at) < Date.now()) {
      this.db.prepare("DELETE FROM auth_tokens WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    return { id: Number(row.id), username: row.username, token: t };
  }

  logout(token) {
    const t = String(token || "").trim();
    if (t) this.db.prepare("DELETE FROM auth_tokens WHERE token_hash = ?").run(hashAuthToken(t));
    return { ok: true };
  }

  // 健康探针用：确认用户库和令牌表都可读，不返回任何账号数据。
  healthCheck() {
    try {
      this.db.prepare("SELECT 1 FROM users LIMIT 1").get();
      this.db.prepare("SELECT 1 FROM auth_tokens LIMIT 1").get();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  // 自助删除账号（issue #35）：先校验当前密码，再删除 users 行。
  // auth_tokens/history/favorites/follows/prefs 都是 ON DELETE CASCADE，openDb 已开启 foreign_keys，
  // 一次删除会同时清掉该账号的全部服务端数据，其它账号不受影响。
  async deleteAccount(userId, pw) {
    const row = this.db.prepare("SELECT phash, salt FROM users WHERE id = ?").get(userId);
    if (!row) throw fail("UNAUTHORIZED", "请先登录");
    if (!safeEqualHex(row.phash, await hashPassword(String(pw || ""), row.salt)))
      throw fail("UNAUTHORIZED", "密码不正确");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM users WHERE id = ?").run(userId);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* 事务已经结束 */ }
      throw error;
    }
    return { ok: true };
  }

  // ---- 观看历史 ----
  listHistory(userId, limit = 100) {
    const rows = this.db
      .prepare("SELECT * FROM history WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?")
      .all(userId, Math.min(200, Math.max(1, Math.floor(Number(limit) || 100))));
    return rows.map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover,
      lineIdx: r.line_idx, lineName: r.line_name, epIdx: r.ep_idx, epName: r.ep_name,
      pos: r.pos, dur: r.dur, at: r.updated_at,
    }));
  }

  // 账号同步专用：先按 source 过滤再取最近 N 条，避免其他来源的历史把红果记录挤出 LIMIT 窗口。
  // 只读；与 listHistory 返回相同字段。N 上限为 5000，不用于面向浏览器的分页接口。
  listHistoryBySource(userId, source, limit = 5000) {
    if (typeof source !== "string" || !source || source.length > 64) return [];
    const rows = this.db
      .prepare("SELECT * FROM history WHERE user_id = ? AND source = ? ORDER BY updated_at DESC LIMIT ?")
      .all(userId, source, Math.min(5000, Math.max(1, Math.floor(Number(limit) || 5000))));
    return rows.map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover,
      lineIdx: r.line_idx, lineName: r.line_name, epIdx: r.ep_idx, epName: r.ep_name,
      pos: r.pos, dur: r.dur, at: r.updated_at,
    }));
  }

  // 推荐用：按用户聚合全部观看记录（只读，仅用于协同过滤打分；不对外暴露原始数据）。
  allHistory(maxUsers = 400) {
    // 推荐只吃最近的行为：不加 LIMIT 时全表扫描会随历史线性变慢（review S10）。
    const rows = this.db
      .prepare("SELECT user_id, source, vod_id, title, cover, updated_at FROM history ORDER BY updated_at DESC LIMIT ?")
      .all(Math.max(1, maxUsers) * 50);
    const byUser = new Map();
    for (const row of rows) {
      const uid = Number(row.user_id);
      if (!byUser.has(uid)) {
        if (byUser.size >= maxUsers) continue;
        byUser.set(uid, []);
      }
      byUser.get(uid).push({ source: row.source, id: row.vod_id, title: row.title, cover: row.cover, at: row.updated_at });
    }
    return [...byUser.entries()].map(([userId, items]) => ({ userId, items }));
  }

  putHistory(userId, item) {
    const source = str(item.source, 64);
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    // 允许客户端上报的 at 略早于服务端，但不接受未来时间，避免提前占位。
    // at=0 是合法值（1970），不能被 `|| Date.now()` 吞掉，否则客户端显式给 0 会变成「现在」（review S14）。
    const rawAt = num(item.at, NaN);
    const at = Number.isFinite(rawAt)
      ? Math.min(Date.now() + 5 * 60 * 1000, Math.max(0, Math.floor(rawAt)))
      : Date.now();
    const lineIdx = Math.max(0, Math.floor(num(item.lineIdx)));
    const epIdx = Math.max(0, Math.floor(num(item.epIdx)));
    const pos = Math.max(0, num(item.pos));
    const dur = Math.max(0, num(item.dur));
    this.db.prepare(
      `INSERT INTO history (user_id, source, vod_id, title, cover, line_idx, line_name, ep_idx, ep_name, pos, dur, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET
         title=excluded.title, cover=excluded.cover, line_idx=excluded.line_idx, line_name=excluded.line_name,
         ep_idx=excluded.ep_idx, ep_name=excluded.ep_name, pos=excluded.pos, dur=excluded.dur, updated_at=excluded.updated_at
       WHERE excluded.updated_at >= history.updated_at`,
    ).run(userId, source, vodId, str(item.title), str(item.cover, 500), lineIdx, str(item.lineName),
      epIdx, str(item.epName), pos, dur, at);
    return { ok: true };
  }

  deleteHistory(userId, source, vodId) {
    this.db.prepare("DELETE FROM history WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  clearHistory(userId) {
    this.db.prepare("DELETE FROM history WHERE user_id = ?").run(userId);
    return { ok: true };
  }

  // ---- 收藏 ----
  listFavorites(userId) {
    return this.db.prepare("SELECT * FROM favorites WHERE user_id = ? ORDER BY created_at DESC").all(userId).map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover, remarks: r.remarks, at: r.created_at,
    }));
  }

  addFavorite(userId, item) {
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    this.db.prepare(
      `INSERT INTO favorites (user_id, source, vod_id, title, cover, remarks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET title=excluded.title, cover=excluded.cover, remarks=excluded.remarks`,
    ).run(userId, str(item.source, 64), vodId, str(item.title), str(item.cover, 500), str(item.remarks), Date.now());
    return { ok: true };
  }

  removeFavorite(userId, source, vodId) {
    this.db.prepare("DELETE FROM favorites WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  // ---- 追剧（更新提醒） ----
  listFollows(userId) {
    return this.db.prepare("SELECT * FROM follows WHERE user_id = ? ORDER BY created_at DESC").all(userId).map((r) => ({
      source: r.source, id: r.vod_id, title: r.title, cover: r.cover,
      epCount: Number(r.ep_count), lastChecked: Number(r.last_checked), at: r.created_at,
    }));
  }

  addFollow(userId, item) {
    const vodId = str(item.id, 128);
    if (!vodId) throw fail("BAD_INPUT", "缺少剧集 id");
    this.db.prepare(
      `INSERT INTO follows (user_id, source, vod_id, title, cover, ep_count, last_checked, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(user_id, source, vod_id) DO UPDATE SET title=excluded.title, cover=excluded.cover`,
    ).run(userId, str(item.source, 64), vodId, str(item.title), str(item.cover, 500), Date.now());
    return { ok: true };
  }

  removeFollow(userId, source, vodId) {
    this.db.prepare("DELETE FROM follows WHERE user_id = ? AND source = ? AND vod_id = ?").run(userId, str(source, 64), str(vodId, 128));
    return { ok: true };
  }

  // 集数只增不减：上游偶发少返回几集时不能把基线降下去，否则下次恢复正常会被误判成「更新」。
  touchFollow(userId, source, vodId, epCount) {
    this.db.prepare("UPDATE follows SET ep_count = MAX(ep_count, ?), last_checked = ? WHERE user_id = ? AND source = ? AND vod_id = ?")
      .run(Math.max(0, Math.floor(epCount)), Date.now(), userId, str(source, 64), str(vodId, 128));
  }

  // 只更新检查时间（取不到集数、上游失败时用），避免每次请求都重打同一个上游。
  markFollowChecked(userId, source, vodId) {
    this.db.prepare("UPDATE follows SET last_checked = ? WHERE user_id = ? AND source = ? AND vod_id = ?")
      .run(Date.now(), userId, str(source, 64), str(vodId, 128));
  }

  // ---- 订阅新季（issue #49） ----
  listSubscriptions(userId) {
    return this.db.prepare("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC").all(userId).map((r) => ({
      source: r.source, key: r.series_key, anchorId: r.anchor_id, title: r.title, cover: r.cover,
      lastSeason: Number(r.last_season), lastSeasonId: r.last_season_id,
      lastChecked: Number(r.last_checked), at: r.created_at,
    }));
  }

  addSubscription(userId, item) {
    const source = str(item.source, 64);
    const key = str(item.key || item.seriesKey, 128);
    if (!key) throw fail("BAD_INPUT", "缺少订阅标识");
    const anchorId = str(item.anchorId || key, 128);
    const lastSeason = Math.max(1, Math.floor(num(item.lastSeason, 1)));
    const lastSeasonId = str(item.lastSeasonId || anchorId, 128);
    this.db.prepare(
      `INSERT INTO subscriptions (user_id, source, series_key, anchor_id, title, cover, last_season, last_season_id, last_checked, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(user_id, source, series_key) DO UPDATE SET
         anchor_id=excluded.anchor_id, title=excluded.title, cover=excluded.cover,
         last_season=MAX(subscriptions.last_season, excluded.last_season),
         last_season_id=CASE WHEN excluded.last_season > subscriptions.last_season THEN excluded.last_season_id ELSE subscriptions.last_season_id END`,
    ).run(userId, source, key, anchorId, str(item.title), str(item.cover, 500), lastSeason, lastSeasonId, Date.now());
    return { ok: true };
  }

  removeSubscription(userId, source, seriesKey) {
    const src = str(source, 64);
    const key = str(seriesKey, 128);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM subscription_notices WHERE user_id = ? AND source = ? AND series_key = ?").run(userId, src, key);
      this.db.prepare("DELETE FROM subscriptions WHERE user_id = ? AND source = ? AND series_key = ?").run(userId, src, key);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* 事务已经结束 */ }
      throw error;
    }
    return { ok: true };
  }

  // 检查发现新季时：先写去重通知，再把基线推进到本次最高可播季；两步同一事务，避免通知重复或基线丢失。
  recordSubscriptionNotices(userId, source, seriesKey, updates, lastSeason, lastSeasonId) {
    const src = str(source, 64);
    const key = str(seriesKey, 128);
    const now = Date.now();
    const inserted = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const u of updates || []) {
        const season = Math.max(1, Math.floor(num(u.season, 1)));
        const info = this.db.prepare(
          `INSERT OR IGNORE INTO subscription_notices
           (user_id, source, series_key, title, cover, season, season_id, season_title, episodes, created_at, read_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        ).run(userId, src, key, str(u.title), str(u.cover, 500), season, str(u.seasonId, 128), str(u.seasonTitle), Math.max(0, Math.floor(num(u.episodes))), now);
        if (Number(info.changes) > 0) {
          inserted.push({ id: Number(info.lastInsertRowid), source: src, key, title: str(u.title), cover: str(u.cover, 500), season, seasonId: str(u.seasonId, 128), seasonTitle: str(u.seasonTitle), episodes: Math.max(0, Math.floor(num(u.episodes))), at: now, readAt: 0 });
        }
      }
      const topSeason = Math.max(1, Math.floor(num(lastSeason, 1)));
      this.db.prepare(
        `UPDATE subscriptions SET
           last_season = MAX(last_season, ?),
           last_season_id = CASE WHEN ? > last_season THEN ? ELSE last_season_id END,
           last_checked = ?
         WHERE user_id = ? AND source = ? AND series_key = ?`,
      ).run(topSeason, topSeason, str(lastSeasonId, 128), now, userId, src, key);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* 事务已经结束 */ }
      throw error;
    }
    return inserted;
  }

  markSubscriptionChecked(userId, source, seriesKey) {
    this.db.prepare("UPDATE subscriptions SET last_checked = ? WHERE user_id = ? AND source = ? AND series_key = ?")
      .run(Date.now(), userId, str(source, 64), str(seriesKey, 128));
    return { ok: true };
  }

  listSubscriptionNotices(userId, limit = 50) {
    const rows = this.db.prepare("SELECT * FROM subscription_notices WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(userId, Math.min(200, Math.max(1, Math.floor(Number(limit) || 50))));
    return rows.map((r) => ({
      id: Number(r.id), source: r.source, key: r.series_key, title: r.title, cover: r.cover,
      season: Number(r.season), seasonId: r.season_id, seasonTitle: r.season_title,
      episodes: Number(r.episodes), at: r.created_at, readAt: Number(r.read_at),
    }));
  }

  unreadSubscriptionCount(userId) {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM subscription_notices WHERE user_id = ? AND read_at = 0").get(userId);
    return Number(row && row.n) || 0;
  }

  markSubscriptionNoticesRead(userId) {
    this.db.prepare("UPDATE subscription_notices SET read_at = ? WHERE user_id = ? AND read_at = 0").run(Date.now(), userId);
    return { ok: true };
  }

  // ---- 偏好设置（播放倍速，跨设备同步） ----
  // 返回 { rate, updatedAt }；没有记录时 rate 为 null（前端据此回落到 1.0×）。
  getPrefs(userId) {
    const row = this.db.prepare("SELECT playback_rate, updated_at FROM prefs WHERE user_id = ?").get(userId);
    if (!row) return { rate: null, updatedAt: 0 };
    const rate = Number(row.playback_rate);
    return { rate: Number.isFinite(rate) ? rate : null, updatedAt: Number(row.updated_at) || 0 };
  }

  setPrefs(userId, item) {
    const rate = num(item && item.rate, NaN);
    if (!Number.isFinite(rate) || RATES.indexOf(rate) === -1)
      throw fail("BAD_INPUT", "倍速取值无效（0.5 / 0.75 / 1 / 1.25 / 1.5 / 2）");
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO prefs (user_id, playback_rate, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET playback_rate = excluded.playback_rate, updated_at = excluded.updated_at`,
    ).run(userId, rate, now);
    return { rate, updatedAt: now };
  }
}
