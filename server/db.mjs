import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";

export function hashAuthToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

// SQLite 持久化：账号、登录令牌、观看历史、收藏、追剧。
// 数据文件放在 DATA_DIR（默认 /app/data，容器里挂在命名卷上），重建容器不丢。
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phash       TEXT NOT NULL,
  salt        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_tokens (
  token       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON auth_tokens(user_id);

CREATE TABLE IF NOT EXISTS history (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source      TEXT NOT NULL DEFAULT '',
  vod_id      TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  cover       TEXT NOT NULL DEFAULT '',
  line_idx    INTEGER NOT NULL DEFAULT 0,
  line_name   TEXT NOT NULL DEFAULT '',
  ep_idx      INTEGER NOT NULL DEFAULT 0,
  ep_name     TEXT NOT NULL DEFAULT '',
  pos         REAL NOT NULL DEFAULT 0,
  dur         REAL NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, source, vod_id)
);
CREATE INDEX IF NOT EXISTS idx_history_user ON history(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS favorites (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source      TEXT NOT NULL DEFAULT '',
  vod_id      TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  cover       TEXT NOT NULL DEFAULT '',
  remarks     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, source, vod_id)
);

CREATE TABLE IF NOT EXISTS follows (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source      TEXT NOT NULL DEFAULT '',
  vod_id      TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  cover       TEXT NOT NULL DEFAULT '',
  ep_count    INTEGER NOT NULL DEFAULT 0,
  last_checked INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, source, vod_id)
);
CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_follows_user ON follows(user_id, created_at DESC);

-- 用户偏好（目前只有播放倍速），随账号跨设备同步；每个账号一行。
CREATE TABLE IF NOT EXISTS prefs (
  user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  playback_rate  REAL NOT NULL DEFAULT 1,
  updated_at     INTEGER NOT NULL
);
`;

// v2: 登录令牌只保存 SHA-256 摘要，旧库中的明文令牌在迁移时逐一转换。
function migrateTokenHashes(db) {
  const columns = db.prepare("PRAGMA table_info(auth_tokens)").all();
  const hasPlain = columns.some((c) => c.name === "token");
  const hasHash = columns.some((c) => c.name === "token_hash");
  if (!hasPlain && hasHash) return;
  if (!hasPlain) throw new Error("auth_tokens schema is missing token column");
  db.exec(`
    CREATE TABLE auth_tokens_v2 (
      token_hash  TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL
    );
  `);
  const rows = db.prepare("SELECT token, user_id, created_at, expires_at FROM auth_tokens").all();
  const insert = db.prepare("INSERT OR IGNORE INTO auth_tokens_v2(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)");
  for (const row of rows) {
    if (typeof row.token !== "string" || !row.token) continue;
    insert.run(hashAuthToken(row.token), row.user_id, row.created_at, row.expires_at);
  }
  db.exec("DROP TABLE auth_tokens");
  db.exec("ALTER TABLE auth_tokens_v2 RENAME TO auth_tokens");
  db.exec("CREATE INDEX IF NOT EXISTS idx_tokens_user ON auth_tokens(user_id)");
}

// v3（issue #49）：跨季订阅与新一季站内提醒。
// series_key 是系列内最低可播季 id，用作跨季稳定锚点；anchor_id 保存订阅时拿到的同一锚点，
// 后续检查始终从锚点拉完整季表，避免用户在某季详情页订阅后丢掉其它季。
const SUBSCRIPTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source         TEXT NOT NULL DEFAULT '',
  series_key     TEXT NOT NULL,
  anchor_id      TEXT NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  cover          TEXT NOT NULL DEFAULT '',
  last_season    INTEGER NOT NULL DEFAULT 1,
  last_season_id TEXT NOT NULL DEFAULT '',
  last_checked   INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (user_id, source, series_key)
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS subscription_notices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source       TEXT NOT NULL DEFAULT '',
  series_key   TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  cover        TEXT NOT NULL DEFAULT '',
  season       INTEGER NOT NULL,
  season_id    TEXT NOT NULL DEFAULT '',
  season_title TEXT NOT NULL DEFAULT '',
  episodes     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  read_at      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, source, series_key, season)
);
CREATE INDEX IF NOT EXISTS idx_subscription_notices_user ON subscription_notices(user_id, created_at DESC);
`;

// v4（红果账号同步）：每个本站账号最多一行红果连接。
// secrets 是 AES-256-GCM 密文（base64 的 iv/tag/ciphertext，AAD 绑定 user_id）；
// account_json 只存脱敏展示资料；sync_state 是同步引擎基线，均不含明文凭据。
const HONGGUO_LINKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS hongguo_links (
  user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secrets       TEXT NOT NULL,
  account_json  TEXT NOT NULL,
  connected_at  INTEGER NOT NULL,
  expires_at    INTEGER,
  last_sync_at  INTEGER,
  last_error    TEXT,
  last_summary  TEXT,
  sync_state    TEXT
);
`;

// 版本化迁移：user_version 记录已应用到第几版；新改动只往后追加，别改历史项。
const MIGRATIONS = [SCHEMA, migrateTokenHashes, SUBSCRIPTIONS_SCHEMA, HONGGUO_LINKS_SCHEMA];

function migrate(db) {
  const row = db.prepare("PRAGMA user_version").get();
  const current = Number(row && row.user_version ? row.user_version : 0);
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN");
    try {
      const step = MIGRATIONS[v];
      if (typeof step === "function") step(db);
      else db.exec(step);
      db.exec("PRAGMA user_version = " + (v + 1));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "hongguo.db");
  const db = new DatabaseSync(file);
  // 多设备同时写（历史/收藏/追更）时，SQLite 默认立刻抛 SQLITE_BUSY；
  // 给 5 秒等待窗口，让并发写退化成「慢一点」而不是 500（review S10）。
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}
