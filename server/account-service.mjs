// 红果账号同步服务层：连接状态、扫码尝试生命周期与同步编排。
// 安全边界：所有公开返回值仅含展示资料/计数；上游 token、密文、Cookie、签名参数永不出本模块。
import crypto from "node:crypto";
import { fail } from "./errors.mjs";

const MAX_TOKEN_LENGTH = 4096;
const MAX_QR_IMAGE_CHARS = 768 * 1024;
const QR_IMAGE_RE = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const RETRYABLE_POLL_CODES = new Set(["HG_NETWORK", "HG_TIMEOUT", "HG_PASSPORT_HTTP", "HG_QR_BAD_RESPONSE"]);

function qrGone(message = "二维码已失效，请刷新二维码") {
  return fail("HONGGUO_QR_GONE", message);
}

function qrFailed(message = "暂时无法连接红果扫码登录服务，请稍后重试") {
  return fail("HONGGUO_QR_FAILED", message);
}

function normalizeUserId(userId) {
  if ((typeof userId !== "number" && typeof userId !== "string") || userId === "") throw fail("BAD_INPUT", "无效的用户 id");
  const n = Number(userId);
  if (!Number.isSafeInteger(n) || n <= 0) throw fail("BAD_INPUT", "无效的用户 id");
  return n;
}

function validImage(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_QR_IMAGE_CHARS && QR_IMAGE_RE.test(value);
}

// 客户端错误里只有固定分类进入公开响应：不透传上游 message/body/URL/status 细节。
function mapQrError(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  if (code.startsWith("HONGGUO_")) return error;
  if (code === "HG_QR_GONE" || code === "HG_QR_EXPIRED") return qrGone();
  if (code === "HG_NOT_PROVISIONED") {
    return fail("HONGGUO_PROFILE_NOT_READY", "该账号尚未在官方红果 App 初始化资料，请先在手机红果 App 登录一次");
  }
  if (code === "HG_QR_CAPTCHA") return qrFailed("官网要求额外安全验证，请稍后刷新二维码");
  if (code === "HG_QR_NO_CREDENTIALS") return qrFailed("官网尚未下发有效登录态，请刷新二维码后重试");
  if (code === "HG_NETWORK" || code === "HG_TIMEOUT" || code === "HG_PASSPORT_HTTP") {
    return qrFailed("暂时无法连接红果扫码登录服务，请稍后重试");
  }
  if (code === "HG_PROFILE_UNAVAILABLE") return qrFailed("暂时无法读取红果账号资料，请刷新二维码后重试");
  if (code.startsWith("HG_QR_") || code === "HG_RESPONSE_TOO_LARGE") return qrFailed("红果扫码登录服务返回异常，请刷新二维码后重试");
  return qrFailed("红果扫码登录暂时不可用，请稍后重试");
}

function mapSyncError(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  if (code === "HONGGUO_NOT_CONNECTED") return fail("HONGGUO_NOT_CONNECTED", "尚未连接红果账号");
  if (code === "HONGGUO_CONNECTION_CHANGED") return fail("HONGGUO_CONNECTION_CHANGED", "红果账号连接已断开或更换，本次同步已停止");
  if (code.startsWith("HONGGUO_") && code !== "HONGGUO_QR_FAILED" && code !== "HONGGUO_QR_GONE") return error;
  if (code.startsWith("ACCOUNT_")) return error;
  return fail("HONGGUO_SYNC_FAILED", "红果账号同步暂时不可用，请稍后重试");
}

export function createHongguoService({ store, sync, client, now = Date.now } = {}) {
  if (!store || typeof store.getPublic !== "function" || typeof store.getConnection !== "function" || typeof store.setConnection !== "function" || typeof store.clearConnection !== "function") {
    throw new TypeError("store is required");
  }
  if (!client || typeof client.startQR !== "function" || typeof client.pollQR !== "function") throw new TypeError("client is required");
  if (!sync || typeof sync.sync !== "function") throw new TypeError("sync is required");
  const clock = () => {
    const raw = typeof now === "function" ? now() : now;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : Date.now();
  };
  // 只存在内存：上游 QR token 不落库。每个本站用户最多一个活动尝试。
  const attempts = new Map();
  const byUser = new Map();
  const generations = new Map();

  function dropAttempt(attempt) {
    if (!attempt) return;
    if (attempts.get(attempt.id) === attempt) attempts.delete(attempt.id);
    if (byUser.get(attempt.userId) === attempt.id) byUser.delete(attempt.userId);
  }

  function sweep() {
    const t = clock();
    for (const attempt of Array.from(attempts.values())) {
      if (attempt.expiresAt <= t || attempt.state !== "active") dropAttempt(attempt);
    }
  }

  function sendCancel(attempt) {
    if (!attempt || !attempt.token || attempt.cancelSent) return Promise.resolve();
    attempt.cancelSent = true;
    try {
      if (typeof client.cancelQR === "function") return Promise.resolve(client.cancelQR(attempt.token)).catch(() => {});
    } catch { /* 取消失败不影响本地失效 */ }
    return Promise.resolve();
  }

  function invalidate(attempt, state) {
    if (!attempt) return Promise.resolve();
    attempt.state = state;
    dropAttempt(attempt);
    return sendCancel(attempt);
  }

  function status(userId) {
    const uid = normalizeUserId(userId);
    const view = store.getPublic(uid);
    return view ? { enabled: true, ...view } : { enabled: true, connected: false };
  }

  async function startQR(userId) {
    const uid = normalizeUserId(userId);
    sweep();
    const gen = (generations.get(uid) || 0) + 1;
    generations.set(uid, gen);
    const old = byUser.get(uid) ? attempts.get(byUser.get(uid)) : null;
    if (old) await invalidate(old, "cancelled");
    if (generations.get(uid) !== gen) throw qrGone("扫码请求已被更新的操作替代，请重新获取二维码");
    let upstream;
    try {
      upstream = await client.startQR();
    } catch (error) {
      if (generations.get(uid) !== gen) throw qrGone();
      throw mapQrError(error);
    }
    const token = upstream && typeof upstream.token === "string" ? upstream.token : "";
    if (!token || token.length > MAX_TOKEN_LENGTH) {
      if (token) await sendCancel({ token });
      throw qrFailed("红果扫码登录服务返回异常，请刷新二维码后重试");
    }
    if (generations.get(uid) !== gen) {
      await sendCancel({ token });
      throw qrGone("扫码请求已被更新的操作替代，请重新获取二维码");
    }
    if (!validImage(upstream.image)) {
      await sendCancel({ token });
      throw qrFailed("红果扫码登录服务返回异常，请刷新二维码后重试");
    }
    const expiresAt = Number(upstream.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= clock()) {
      await sendCancel({ token });
      throw qrFailed("红果扫码登录服务返回异常，请刷新二维码后重试");
    }
    let attemptId;
    do { attemptId = crypto.randomBytes(24).toString("base64url"); } while (attempts.has(attemptId));
    const attempt = { id: attemptId, userId: uid, token, image: upstream.image, expiresAt: Math.trunc(expiresAt), state: "active", inflight: null, cancelSent: false };
    attempts.set(attemptId, attempt);
    byUser.set(uid, attemptId);
    return { attemptId, image: attempt.image, expiresAt: attempt.expiresAt };
  }

  async function performPoll(attempt) {
    const { id, userId } = attempt;
    let res;
    try {
      res = await client.pollQR(attempt.token);
    } catch (error) {
      if (attempt.state !== "active") { dropAttempt(attempt); throw qrGone(); }
      const retryable = error && RETRYABLE_POLL_CODES.has(error.code);
      if (!retryable) dropAttempt(attempt);
      throw mapQrError(error);
    }
    if (attempts.get(id) !== attempt || attempt.state !== "active") throw qrGone();
    if (clock() >= attempt.expiresAt) { dropAttempt(attempt); throw qrGone(); }
    const statusValue = res && typeof res.status === "string" ? res.status : "";
    if (statusValue === "waiting" || statusValue === "scanned") {
      if (res.image !== undefined) {
        if (!validImage(res.image)) throw qrFailed("红果扫码登录服务返回异常，请刷新二维码后重试");
        attempt.image = res.image;
      }
      const nextExpiry = Number(res.expiresAt);
      if (Number.isFinite(nextExpiry) && nextExpiry > clock()) attempt.expiresAt = Math.trunc(nextExpiry);
      return { status: statusValue, image: attempt.image, expiresAt: attempt.expiresAt };
    }
    if (statusValue === "expired" || statusValue === "cancelled") {
      attempt.state = statusValue;
      dropAttempt(attempt);
      return { status: statusValue, expiresAt: attempt.expiresAt };
    }
    if (statusValue !== "connected") {
      dropAttempt(attempt);
      throw qrFailed("红果扫码登录服务返回异常，请刷新二维码后重试");
    }
    const session = res.session;
    if (!session || typeof session !== "object" || (typeof session.cookie !== "string" && typeof session.token !== "string")) {
      dropAttempt(attempt);
      throw qrFailed("官网尚未下发有效登录态，请刷新二维码后重试");
    }
    let profile = res.profile;
    if (!profile) {
      try { profile = await client.fetchProfile(session); } catch (error) { dropAttempt(attempt); throw mapQrError(error); }
    }
    // fetchProfile 是外部调用：回来时必须确认尝试仍活动（期间可能已取消/刷新/断开）。
    if (attempts.get(id) !== attempt || attempt.state !== "active") throw qrGone();
    if (clock() >= attempt.expiresAt) { dropAttempt(attempt); throw qrGone(); }
    if (!profile || typeof profile !== "object") { dropAttempt(attempt); throw qrFailed("暂时无法读取红果账号资料，请刷新二维码后重试"); }
    const cookie = typeof session.cookie === "string" ? session.cookie : "";
    const token = typeof session.token === "string" ? session.token : "";
    if (!cookie && !token) { dropAttempt(attempt); throw qrFailed("官网尚未下发有效登录态，请刷新二维码后重试"); }
    let view;
    try {
      view = store.setConnection(userId, {
        cookie, token, connectedAt: clock(), account: { name: profile.name, avatarUrl: profile.avatarUrl, userId: profile.userId, bizUserId: profile.bizUserId },
      });
    } catch (error) {
      dropAttempt(attempt);
      const code = error && typeof error.code === "string" ? error.code : "";
      if (code.startsWith("ACCOUNT_") || code.startsWith("HONGGUO_")) throw error;
      throw qrFailed("红果账号连接保存失败，请稍后重试");
    }
    attempt.state = "connected";
    dropAttempt(attempt);
    if (!view || !view.account) throw qrFailed("红果账号连接保存失败，请稍后重试");
    return { status: "connected", account: { name: view.account.name, avatarUrl: view.account.avatarUrl } };
  }

  async function pollQR(userId, attemptId) {
    const uid = normalizeUserId(userId);
    const id = typeof attemptId === "string" ? attemptId : "";
    if (!id || id.length > 128) throw qrGone();
    sweep();
    const attempt = attempts.get(id);
    if (!attempt || attempt.userId !== uid) throw qrGone();
    if (attempt.expiresAt <= clock() || attempt.state !== "active") { dropAttempt(attempt); throw qrGone(); }
    if (!attempt.inflight) {
      attempt.inflight = performPoll(attempt).finally(() => { attempt.inflight = null; });
    }
    return attempt.inflight;
  }

  async function cancelQR(userId, attemptId) {
    const uid = normalizeUserId(userId);
    sweep();
    const id = typeof attemptId === "string" ? attemptId : "";
    const attempt = id ? attempts.get(id) : null;
    if (attempt && attempt.userId === uid) await invalidate(attempt, "cancelled");
    return { ok: true };
  }

  async function disconnect(userId) {
    const uid = normalizeUserId(userId);
    generations.set(uid, (generations.get(uid) || 0) + 1);
    const pending = [];
    for (const attempt of Array.from(attempts.values())) {
      if (attempt.userId === uid) { attempt.state = "cancelled"; dropAttempt(attempt); pending.push(sendCancel(attempt)); }
    }
    store.clearConnection(uid);
    await Promise.all(pending);
    return { ok: true };
  }

  async function syncNow(userId) {
    const uid = normalizeUserId(userId);
    if (!store.getPublic(uid)) throw fail("HONGGUO_NOT_CONNECTED", "尚未连接红果账号");
    let result;
    try {
      result = await sync.sync(uid);
    } catch (error) {
      throw mapSyncError(error);
    }
    const summary = result && result.summary && typeof result.summary === "object" ? result.summary : { errors: [{ kind: "sync", code: "HG_SYNC_EMPTY" }] };
    const ok = Boolean(result && result.ok);
    return { ok, summary, status: status(uid) };
  }

  return { status, startQR, pollQR, cancelQR, disconnect, sync: syncNow };
}
