import { fail } from "./errors.mjs";

// 红果官方账号与本站 hongguo 内置源之间的显式双向合并。
// 该模块只做归一化后的合并决策，不直接访问网络；client/store/users 均可注入。

export const SYNC_TOLERANCE_MS = 2000;
const DIGITS = /^[0-9]{1,24}$/;
const MAX_HISTORY_PAGES = 50;
const MAX_ERRORS = 20;

function codeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isCooldown(error) {
  return error && error.code === "HG_COOLDOWN";
}

function isConnectionChanged(error) {
  return Boolean(error && error.code === "HONGGUO_CONNECTION_CHANGED");
}

function connectionChanged() {
  return codeError("HONGGUO_CONNECTION_CHANGED", "红果账号连接已变更，本次同步已停止");
}

function cooldownSeconds(error) {
  const raw = Number(error && error.cooldownSeconds);
  const n = Number.isFinite(raw) ? Math.floor(raw) : 90;
  return Math.min(600, Math.max(30, n));
}

function errorCode(error, fallback) {
  const c = error && typeof error.code === "string" ? error.code : "";
  return /^[A-Z][A-Z0-9_]{1,47}$/.test(c) ? c : fallback;
}

function toNumber(value, def = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : def;
}

function toMs(value) {
  let n = toNumber(value, 0);
  if (n <= 0) return 0;
  if (n < 1e12) n *= 1000;
  return Math.floor(n);
}

function text(value, max = 500) {
  return String(value == null ? "" : value).slice(0, max);
}

function normalizeHistory(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id == null ? "" : raw.id).trim();
  if (!DIGITS.test(id)) return null;
  let idx1 = Math.floor(toNumber(raw.idx1, 1));
  if (idx1 < 1) idx1 = 1;
  const episodeId = DIGITS.test(String(raw.episodeId == null ? "" : raw.episodeId).trim()) && String(raw.episodeId).trim() !== "0"
    ? String(raw.episodeId).trim() : undefined;
  return {
    id,
    idx1,
    count: Math.max(0, Math.floor(toNumber(raw.count, 0))),
    ...(episodeId ? { episodeId } : {}),
    title: text(raw.title),
    cover: text(raw.cover, 500),
    posMs: Math.max(0, Math.round(toNumber(raw.posMs, 0))),
    durMs: Math.max(0, Math.round(toNumber(raw.durMs, 0))),
    updatedAt: toMs(raw.updatedAt),
  };
}

function normalizeFavorite(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id == null ? "" : raw.id).trim();
  if (!DIGITS.test(id)) return null;
  return {
    id,
    title: text(raw.title),
    cover: text(raw.cover, 500),
    count: Math.max(0, Math.floor(toNumber(raw.count, 0))),
    collectTimeMs: toMs(raw.collectTimeMs),
  };
}

function readState(raw) {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  if (!value || typeof value !== "object") value = {};
  const favorites = Array.isArray(value.favorites) ? [...new Set(value.favorites.map(String).filter((id) => DIGITS.test(id)))] : [];
  const historySeen = Array.isArray(value.historySeen) ? value.historySeen.map(String).filter((id) => DIGITS.test(id)).slice(0, 500) : [];
  const hiddenHistory = Array.isArray(value.hiddenHistory) ? value.hiddenHistory.map(String).filter((id) => DIGITS.test(id)) : [];
  const cooldownUntil = Math.max(0, toNumber(value.cooldownUntil, 0));
  return { version: 1, favorites, historySeen, hiddenHistory, cooldownUntil };
}

function emptySummary() {
  return {
    history: { cloud: 0, local: 0, uploaded: 0, imported: 0, unchanged: 0, failed: 0, skippedCooldown: 0, progressFailed: 0 },
    favorites: { cloud: 0, local: 0, addedRemote: 0, addedLocal: 0, removedRemote: 0, removedLocal: 0, unchanged: 0, failed: 0, unconfirmed: 0, skippedCooldown: 0 },
    errors: [],
  };
}

export function createHongguoSync({ store, users, client, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), readbackDelays = [0, 300, 800, 1500] } = {}) {
  if (!store || !users || !client) throw new TypeError("store, users, client are required");
  const readNow = () => toNumber(typeof now === "function" ? now() : now, Date.now());
  const delays = Array.isArray(readbackDelays) && readbackDelays.length ? readbackDelays.map((n) => Math.max(0, toNumber(n, 0))) : [0];
  const locks = new Map();

  async function confirmFavorite(userId, session, id, expectedPresent, assertCurrent) {
    for (const delay of delays) {
      if (delay > 0) await sleep(delay);
      assertCurrent();
      try {
        const res = await client.readFavorites(session);
        // 连接在回读期间被断开/换绑：立即中止，不能把旧账号的结果算作确认。
        assertCurrent();
        // 不完整列表（若客户端以 complete:false 标记）不是权威证据，继续按未确认处理。
        if (!res || !Array.isArray(res.items) || res.complete !== true) continue;
        const present = res.items.some((raw) => {
          const n = normalizeFavorite(raw);
          return n && n.id === id;
        });
        if (present === expectedPresent) return true;
      } catch (error) {
        if (isConnectionChanged(error)) throw error;
        /* 回读失败按未确认处理，继续下一次延迟回读 */
      }
    }
    return false;
  }

  async function runSync(userId) {
    const conn = await store.getConnection(userId);
    if (!conn) throw codeError("HONGGUO_NOT_CONNECTED", "尚未连接红果账号");
    const cookie = conn.cookie != null ? conn.cookie : conn.secrets && conn.secrets.cookie;
    const token = conn.token != null ? conn.token : conn.secrets && conn.secrets.token;
    if (!cookie && !token) throw codeError("HONGGUO_NOT_CONNECTED", "红果账号连接已失效，请重新扫码");
    const connectionId = conn.connectionId;
    if (typeof connectionId !== "string" || connectionId.length === 0) throw connectionChanged();
    // 原子失效栅栏：实际 AccountStore.getConnectionId 是同步读；在每个上游读写和本地落库前紧邻调用，
    // 断开或重新扫码后旧代次立即中止，既不继续写入旧账号，也不把旧摘要/基线写入新连接。
    function assertCurrent() {
      if (typeof store.getConnectionId !== "function") throw connectionChanged();
      if (store.getConnectionId(userId) !== connectionId) throw connectionChanged();
    }
    const session = { cookie: String(cookie || ""), token: String(token || "") };
    assertCurrent();
    const summary = emptySummary();
    const state = readState(conn.syncState);
    let cooldownUntil = state.cooldownUntil;
    let hadError = false;
    const errorKeys = new Set();
    const addError = (kind, code) => {
      hadError = true;
      const key = kind + ":" + code;
      if (errorKeys.has(key)) return;
      errorKeys.add(key);
      if (summary.errors.length < MAX_ERRORS) summary.errors.push({ kind, code });
    };
    const beginCooldown = (error) => {
      const seconds = cooldownSeconds(error);
      cooldownUntil = Math.max(cooldownUntil, readNow() + seconds * 1000);
      return seconds;
    };

    // ---------- 观看历史：按更新时间双向合并，只更新/新增，不传播删除 ----------
    let cloudHistory = null;
    let localHistory = null;
    try {
      const map = new Map();
      let offset = 0;
      let pages = 0;
      for (; pages < MAX_HISTORY_PAGES; pages++) {
        assertCurrent();
        const page = await client.readHistory(session, { offset, limit: 100 });
        assertCurrent();
        if (!page || !Array.isArray(page.items)) throw codeError("HISTORY_BAD_RESPONSE", "红果历史响应格式异常");
        for (const raw of page.items) {
          const item = normalizeHistory(raw);
          if (!item) continue;
          const old = map.get(item.id);
          if (!old || item.updatedAt > old.updatedAt) map.set(item.id, item);
        }
        if (page.hasMore !== true) {
          cloudHistory = map;
          break;
        }
        if (page.items.length === 0) throw codeError("HISTORY_PAGINATION", "红果历史分页未推进");
        const next = Number(page.nextOffset);
        if (!Number.isFinite(next) || next <= offset) throw codeError("HISTORY_PAGINATION", "红果历史分页未推进");
        offset = Math.floor(next);
      }
      if (!cloudHistory) throw codeError("HISTORY_TOO_MANY_PAGES", "红果历史分页过多，已中止本次历史同步");
      summary.history.cloud = cloudHistory.size;
    } catch (error) {
        if (isConnectionChanged(error)) throw error;
      cloudHistory = null;
      summary.history.failed++;
      addError("history", errorCode(error, "HISTORY_READ_FAILED"));
    }

    if (cloudHistory) {
      try {
        assertCurrent();
        const rows = typeof users.listHistoryBySource === "function"
          ? users.listHistoryBySource(userId, "hongguo", 5000)
          : users.listHistory(userId, 200).filter((row) => row && row.source === "hongguo");
        const map = new Map();
        for (const row of rows) {
          if (!row || row.source !== "hongguo") continue;
          const id = String(row.id == null ? "" : row.id).trim();
          if (!DIGITS.test(id)) continue;
          map.set(id, row);
        }
        localHistory = map;
        summary.history.local = map.size;
      } catch (error) {
        if (isConnectionChanged(error)) throw error;
        localHistory = null;
        summary.history.failed++;
        addError("history", errorCode(error, "HISTORY_LOCAL_READ_FAILED"));
      }
    }

    if (cloudHistory && localHistory) {
      const ids = [...new Set([...localHistory.keys(), ...cloudHistory.keys()])].sort();
      for (const id of ids) {
        const local = localHistory.get(id);
        const cloud = cloudHistory.get(id);
        if (local && cloud) {
          const localAt = toMs(local.at);
          const cloudAt = cloud.updatedAt;
          if (localAt > cloudAt + SYNC_TOLERANCE_MS) {
            // 本地进度更新：上传。
          } else if (cloudAt > localAt + SYNC_TOLERANCE_MS) {
            // 云端进度更新：导入。
            try {
              assertCurrent();
              users.putHistory(userId, {
                source: "hongguo", id, title: cloud.title || ("红果短剧 " + id), cover: cloud.cover,
                lineIdx: 0, lineName: "红果短剧", epIdx: cloud.idx1 - 1, epName: "第" + cloud.idx1 + "集",
                pos: cloud.posMs / 1000, dur: cloud.durMs / 1000, at: cloudAt,
              });
              summary.history.imported++;
            } catch (error) {
        if (isConnectionChanged(error)) throw error;
              summary.history.failed++;
              addError("history", errorCode(error, "HISTORY_IMPORT_FAILED"));
            }
            continue;
          } else {
            summary.history.unchanged++;
            continue;
          }
        } else if (cloud && !local) {
          try {
            assertCurrent();
            users.putHistory(userId, {
              source: "hongguo", id, title: cloud.title || ("红果短剧 " + id), cover: cloud.cover,
              lineIdx: 0, lineName: "红果短剧", epIdx: cloud.idx1 - 1, epName: "第" + cloud.idx1 + "集",
              pos: cloud.posMs / 1000, dur: cloud.durMs / 1000, at: cloud.updatedAt,
            });
            summary.history.imported++;
          } catch (error) {
        if (isConnectionChanged(error)) throw error;
            summary.history.failed++;
            addError("history", errorCode(error, "HISTORY_IMPORT_FAILED"));
          }
          continue;
        } else if (!local) {
          continue;
        }

        // 到这里是“仅本地有”或“本地较新，需要上传”。
        if (cooldownUntil > readNow()) {
          summary.history.skippedCooldown++;
          addError("history", "HG_COOLDOWN");
          continue;
        }
        const epIdx = Math.max(0, Math.floor(toNumber(local.epIdx, 0)));
        const knownCount = cloud ? cloud.count : 0;
        const item = {
          id,
          idx1: epIdx + 1,
          count: knownCount > 0 ? knownCount : Math.max(1, epIdx + 1),
          ...(cloud && cloud.episodeId ? { episodeId: cloud.episodeId } : {}),
          title: text(local.title) || (cloud ? cloud.title : "") || ("红果短剧 " + id),
          cover: text(local.cover, 500) || (cloud ? cloud.cover : ""),
          posMs: Math.max(0, Math.round(toNumber(local.pos, 0) * 1000)),
          durMs: Math.max(0, Math.round(toNumber(local.dur, 0) * 1000)),
          updatedAt: toMs(local.at),
        };
        try {
          assertCurrent();
          const result = await client.uploadHistory(session, item, { guard: assertCurrent });
          // 上传可能已在途：完成后再次确认连接仍属于本次同步，旧代次不再计入或继续写。
          assertCurrent();
          summary.history.uploaded++;
          // 只有分集 id 存在时才可能写第二条进度；客户端在无 id 时不写。第二条失败是部分失败。
          if (item.episodeId && result && result.progressOk === false) {
            summary.history.progressFailed++;
            addError("history", "HISTORY_PROGRESS_FAILED");
          }
        } catch (error) {
        if (isConnectionChanged(error)) throw error;
          if (isCooldown(error)) {
            beginCooldown(error);
            summary.history.skippedCooldown++;
            addError("history", "HG_COOLDOWN");
          } else {
            summary.history.failed++;
            addError("history", errorCode(error, "HISTORY_UPLOAD_FAILED"));
          }
        }
      }
    }

    // ---------- 收藏：带基线，首次取并集；之后的单边差异区分为新增/取消 ----------
    let cloudFavorites = null;
    let localFavorites = null;
    const baseline = new Set(state.favorites);
    let nextBaseline = new Set();
    try {
      assertCurrent();
      const res = await client.readFavorites(session);
      assertCurrent();
      // 只有完整收藏快照才能参与删除/取消确认；不完整读取视为失败并保持基线。
      if (!res || !Array.isArray(res.items) || res.complete !== true) throw codeError("FAVORITES_INCOMPLETE", "红果收藏列表读取不完整，已跳过本次收藏合并");
      const map = new Map();
      for (const raw of res.items) {
        const item = normalizeFavorite(raw);
        if (!item) continue;
        const old = map.get(item.id);
        if (!old || item.collectTimeMs > old.collectTimeMs) map.set(item.id, item);
      }
      cloudFavorites = map;
      summary.favorites.cloud = map.size;
    } catch (error) {
        if (isConnectionChanged(error)) throw error;
      summary.favorites.failed++;
      addError("favorites", errorCode(error, "FAVORITES_READ_FAILED"));
    }

    if (cloudFavorites) {
      try {
        assertCurrent();
        const map = new Map();
        for (const row of users.listFavorites(userId)) {
          if (!row || row.source !== "hongguo") continue;
          const id = String(row.id == null ? "" : row.id).trim();
          if (!DIGITS.test(id)) continue;
          map.set(id, row);
        }
        localFavorites = map;
        summary.favorites.local = map.size;
      } catch (error) {
        if (isConnectionChanged(error)) throw error;
        localFavorites = null;
        summary.favorites.failed++;
        addError("favorites", errorCode(error, "FAVORITES_LOCAL_READ_FAILED"));
      }
    }

    if (cloudFavorites && localFavorites) {
      const ids = [...new Set([...baseline, ...localFavorites.keys(), ...cloudFavorites.keys()])].sort();
      const cooling = () => cooldownUntil > readNow();
      for (const id of ids) {
        const local = localFavorites.get(id);
        const cloud = cloudFavorites.get(id);
        const inBase = baseline.has(id);

        if (local && cloud) {
          // 两边都有：清元数据（仅补空字段，保留本站备注），并记为已同步。
          if ((!local.title && cloud.title) || (!local.cover && cloud.cover)) {
            try {
              assertCurrent();
              users.addFavorite(userId, { source: "hongguo", id, title: local.title || cloud.title || ("红果短剧 " + id), cover: local.cover || cloud.cover, remarks: local.remarks || "" });
            } catch (error) {
        if (isConnectionChanged(error)) throw error;
              summary.favorites.failed++;
              addError("favorites", errorCode(error, "FAVORITES_LOCAL_WRITE_FAILED"));
            }
          }
          nextBaseline.add(id);
          summary.favorites.unchanged++;
          continue;
        }

        if (local && !cloud) {
          if (inBase) {
            // 上次两边都有，现在官方没了：用户在其他红果客户端取消，同步取消本站。
            try {
              assertCurrent();
              users.removeFavorite(userId, "hongguo", id);
              summary.favorites.removedRemote++;
            } catch (error) {
        if (isConnectionChanged(error)) throw error;
              nextBaseline.add(id);
              summary.favorites.failed++;
              addError("favorites", errorCode(error, "FAVORITES_LOCAL_REMOVE_FAILED"));
            }
          } else {
            // 本地新收藏：向官方新增，写后回读确认，确认后才进基线。
            if (cooling()) {
              summary.favorites.skippedCooldown++;
              addError("favorites", "HG_COOLDOWN");
              continue;
            }
            try {
              assertCurrent();
              await client.setFavorite(session, id, true);
              assertCurrent();
              if (await confirmFavorite(userId, session, id, true, assertCurrent)) {
                assertCurrent();
                summary.favorites.addedRemote++;
                nextBaseline.add(id);
              } else {
                summary.favorites.unconfirmed++;
                summary.favorites.failed++;
                addError("favorites", "FAVORITE_ADD_UNCONFIRMED");
              }
            } catch (error) {
        if (isConnectionChanged(error)) throw error;
              if (isCooldown(error)) {
                beginCooldown(error);
                summary.favorites.skippedCooldown++;
                addError("favorites", "HG_COOLDOWN");
              } else {
                summary.favorites.failed++;
                addError("favorites", errorCode(error, "FAVORITES_REMOTE_ADD_FAILED"));
              }
            }
          }
          continue;
        }

        if (!local && cloud) {
          if (inBase) {
            // 上次两边都有，现在本站没了：向官方取消，回读确认消失，失败保留基线以便下次重试。
            if (cooling()) {
              nextBaseline.add(id);
              summary.favorites.skippedCooldown++;
              addError("favorites", "HG_COOLDOWN");
              continue;
            }
            try {
              assertCurrent();
              await client.setFavorite(session, id, false);
              assertCurrent();
              if (await confirmFavorite(userId, session, id, false, assertCurrent)) {
                assertCurrent();
                summary.favorites.removedLocal++;
              } else {
                nextBaseline.add(id);
                summary.favorites.unconfirmed++;
                summary.favorites.failed++;
                addError("favorites", "FAVORITE_REMOVE_UNCONFIRMED");
              }
            } catch (error) {
        if (isConnectionChanged(error)) throw error;
              nextBaseline.add(id);
              if (isCooldown(error)) {
                beginCooldown(error);
                summary.favorites.skippedCooldown++;
                addError("favorites", "HG_COOLDOWN");
              } else {
                summary.favorites.failed++;
                addError("favorites", errorCode(error, "FAVORITES_REMOTE_REMOVE_FAILED"));
              }
            }
          } else {
            // 官方新收藏（此前本站没有）：导入本站。
            try {
              assertCurrent();
              users.addFavorite(userId, { source: "hongguo", id, title: cloud.title || ("红果短剧 " + id), cover: cloud.cover, remarks: "" });
              summary.favorites.addedLocal++;
              nextBaseline.add(id);
            } catch (error) {
        if (isConnectionChanged(error)) throw error;
              summary.favorites.failed++;
              addError("favorites", errorCode(error, "FAVORITES_LOCAL_ADD_FAILED"));
            }
          }
          continue;
        }
        // 两边都没有：如果此前在基线，说明取消已由双方确认，从基线移除。
      }
    } else {
      // 任一集合读不到时绝不改写基线，避免把未知误判为取消。
      nextBaseline = baseline;
    }

    assertCurrent();
    const finishedAt = readNow();
    const nextState = {
      version: 1,
      favorites: [...nextBaseline].sort(),
      historySeen: [...new Set([...((cloudHistory && localHistory) ? [...cloudHistory.keys()] : []), ...(localHistory ? [...localHistory.keys()] : [])])].slice(0, 500),
      hiddenHistory: state.hiddenHistory,
      updatedAt: finishedAt,
      cooldownUntil: cooldownUntil > finishedAt ? cooldownUntil : 0,
    };
    const saved = await store.updateSyncState(userId, {
      syncState: nextState,
      lastSyncAt: finishedAt,
      lastError: hadError ? "部分内容未同步，请稍后重试" : null,
      summary,
    }, { expectedConnectionId: connectionId });
    // 条件更新未命中说明连接已断开或以新代次重连：拒绝旧同步结果，绝不覆盖新连接状态。
    if (!saved) throw connectionChanged();
    return { ok: !hadError, summary };
  }

  function sync(userId) {
    const key = String(userId);
    const previous = locks.get(key) || Promise.resolve();
    const tail = previous.catch(() => {}).then(() => runSync(userId));
    locks.set(key, tail);
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key); }, () => { if (locks.get(key) === tail) locks.delete(key); });
    return tail;
  }

  return { sync };
}
