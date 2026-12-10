// 统一错误模型：业务码 → HTTP 状态码 + 对外消息。
// 约定：错误对象始终带 code（业务码），http 层只做「码 → 状态」映射，不猜语义。
const STATUS = {
  // 客户端错误
  BAD_INPUT: 400,
  BAD_JSON: 400,
  BAD_URL: 400,
  BAD_METHOD: 405,
  INVALID_SOURCE: 400,
  NEED_PARSE: 400,
  NOT_JS: 400,
  TOO_BIG: 400,
  // 权限
  PROTECTED: 403,
  UNAUTHORIZED: 401,
  // 服务端设了 TOKEN、而请求没带（或带错）访问口令：单独一个业务码，前端才能区分
  // 「站点要口令」和「账号登录态失效」——两者都是 401，但只有前者该弹口令输入框。
  TOKEN_REQUIRED: 401,
  USER_EXISTS: 409,
  RATE_LIMITED: 429,
  // 资源
  NOT_FOUND: 404,
  // 415：请求本身合法，但要求的编码/格式客户端解不了（如 H.266/VVC 档位）
  CODEC_UNSUPPORTED: 415,
  // 服务端 / 上游
  BUSY: 503,
  DOWNLOAD: 502,
  ENCRYPTED: 502,
  EMPTY: 502,
  NO_URL: 502,
  SOURCE_LOAD: 502,
  SOURCE_CRASH: 502,
  // 502：上游把加密格式换成本服务不支持的样子（cbcs/cens/16 字节 IV/subsample/分片），快速失败而非花屏。
  CENC_UNSUPPORTED: 502,
  // 转码这类「整集读进内存」的路径遇到超大文件时的明确业务码，避免抛裸 Error 变成 502 无码。
  SOURCE_OOM: 502,
  TIMEOUT: 504,
  UPSTREAM: 502,
  UPSTREAM_ERROR: 502,
  UPSTREAM_EMPTY: 503,
  // 熔断冷却期：不是「上游坏了」，而是「我们主动不打上游」，语义上是「稍后重试」。
  UPSTREAM_COOLDOWN: 503,
  // 轻量热更新（OTA）：配置/状态/清单/补丁/写入失败分别给明确业务码，
  // 前端据此显示「更新源未配置」「有任务在跑」「清单不合法」等具体原因，而不是统一 502。
  UPDATE_NOT_CONFIGURED: 503,
  UPDATE_BUSY: 409,
  UPDATE_NO_UPDATE: 409,
  UPDATE_PENDING: 409,
  UPDATE_NO_ROLLBACK: 409,
  UPDATE_BAD_MANIFEST: 502,
  UPDATE_BAD_PATCH: 502,
  UPDATE_DOWNLOAD: 502,
  UPDATE_EXTRACT: 502,
  UPDATE_APPLY: 500,
  UPDATE_ROLLBACK: 500,
  UPDATE_RESTORE: 500,
  UPDATE_NO_FACTORY: 500,
  UPDATE_NO_MIRROR: 500,
  UPDATE_NOT_READY: 500,
};

const GENERIC_MESSAGE = "内容源暂不可用，请稍后重试";

export function fail(code, message) {
  const error = new Error(message || GENERIC_MESSAGE);
  error.code = code;
  return error;
}

export function statusOf(code) {
  return STATUS[code] || 502;
}

// 「过一会儿再来」类错误附带 Retry-After，客户端不必猜等多久。
const RETRY_AFTER_CODES = new Set(["UPSTREAM_COOLDOWN", "RATE_LIMITED", "BUSY"]);

export function headersOf(code, error) {
  const headers = {};
  // 405 必须带 Allow（RFC 9110 §15.5.6），否则客户端/网关无法判断该路径支持什么方法。
  if (code === "BAD_METHOD" && error && error.allow) headers.allow = String(error.allow);
  if (!RETRY_AFTER_CODES.has(code)) return headers;
  const seconds = Number(error && error.retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) headers["retry-after"] = String(Math.ceil(seconds));
  return headers;
}

// 只有「本服务自己定义、文案本来就是写给用户看」的业务码才放行 message。
// 其余一律回通用文案：axios 的 ERR_BAD_RESPONSE、Node 的 ENOTFOUND/ECONNREFUSED/EAI_AGAIN、
// sqlite 的 ERR_SQLITE_* 都会带 code，但它们同时把上游主机名、内网地址、SQL 片段写进 message，
// 直接透给浏览器就是信息泄漏（见 review S3 / D1 的 502 英文报错）。
const PUBLIC_CODES = new Set(Object.keys(STATUS));

export function publicMessage(error) {
  const code = error && error.code;
  if (!code || !PUBLIC_CODES.has(code)) return GENERIC_MESSAGE;
  const message = String((error && error.message) || "").trim();
  return message ? message.slice(0, 300) : GENERIC_MESSAGE;
}
