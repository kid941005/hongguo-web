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
  // 本地 NFO/媒体库文件写入失败（权限/磁盘/文件被占用），不影响已下载的视频。
  DOWNLOAD_NFO_FAILED: 500,

  // 红果官方账号同步：只在服务端保管凭据/签名，对外错误均为固定安全分类。
  HONGGUO_DISABLED: 503,
  HONGGUO_QR_FAILED: 502,
  HONGGUO_QR_GONE: 410,
  HONGGUO_NOT_CONNECTED: 409,
  HONGGUO_PROFILE_NOT_READY: 409,
  HONGGUO_SYNC_FAILED: 502,
  HONGGUO_CONNECTION_CHANGED: 409,
  // 连接密文/主密钥本地故障（消息由 account-store.mjs 固定生成，不含凭据）。
  ACCOUNT_DATA_CORRUPT: 500,
  ACCOUNT_DECRYPT_FAILED: 500,
  ACCOUNT_KEY_INVALID: 503,
  ACCOUNT_KEY_PERMISSIONS: 500,
  ACCOUNT_KEY_IO: 500,
};

const GENERIC_MESSAGE = "内容源暂不可用，请稍后重试";

// 上游链路的错误码只承诺「稳定的业务码」，不承诺 message 是写给用户看的。
// vendor/官方通道/浏览器运行时抛出的原始错误里可能带签名 URL、token、请求参数，
// 因此这些码的对外文案一律由本模块固定生成；排障所需的关联 ID 由 error.errorId 携带。
// 仅覆盖上游链路码；DOWNLOAD/SOURCE_*/EMPTY/ENCRYPTED 等由本服务自己生成、
// 面向管理或用户诊断的业务文案保持原样，避免误伤既有提示与前端兼容。
const FIXED_PUBLIC_MESSAGES = {
  UPSTREAM: GENERIC_MESSAGE,
  UPSTREAM_ERROR: "内容源异常，请稍后重试",
  UPSTREAM_EMPTY: "内容源暂不可用，请稍后重试",
  // 红果账号同步：即使底层库/客户端抛出同码错误，也只透传固定安全文案。
  HONGGUO_DISABLED: "红果账号同步暂未启用",
  HONGGUO_QR_FAILED: "红果扫码登录暂时不可用，请稍后重试",
  HONGGUO_QR_GONE: "扫码登录已失效，请刷新二维码",
  HONGGUO_NOT_CONNECTED: "尚未连接红果账号",
  HONGGUO_PROFILE_NOT_READY: "该账号尚未在官方红果 App 初始化资料，请先在手机红果 App 登录一次",
  HONGGUO_SYNC_FAILED: "红果账号同步暂时不可用，请稍后重试",
  HONGGUO_CONNECTION_CHANGED: "红果账号连接已断开或更换，本次同步已停止",
  ACCOUNT_DATA_CORRUPT: "红果账号连接数据异常，请重新连接红果账号",
  ACCOUNT_DECRYPT_FAILED: "红果账号连接无法解密，请重新连接红果账号",
  ACCOUNT_KEY_INVALID: "红果账号同步服务暂不可用，请联系管理员检查服务端密钥配置",
  ACCOUNT_KEY_PERMISSIONS: "红果账号同步服务暂不可用，请联系管理员检查服务端密钥配置",
  ACCOUNT_KEY_IO: "红果账号同步服务暂不可用，请联系管理员检查服务端密钥配置",
  DOWNLOAD_NFO_FAILED: "生成媒体库 NFO 失败，请检查数据目录写入权限与磁盘空间",
};

// errorId 会进响应头，限成短小的安全字符集，避免把任意上游文本反射回客户端。
const ERROR_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function safeErrorId(error) {
  const id = error && error.errorId;
  return typeof id === "string" && ERROR_ID_RE.test(id) ? id : "";
}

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
  const errorId = safeErrorId(error);
  if (errorId) headers["x-error-id"] = errorId;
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
  const fixed = FIXED_PUBLIC_MESSAGES[code];
  if (fixed) {
    const errorId = safeErrorId(error);
    return errorId ? `${fixed}（错误 ID：${errorId}）` : fixed;
  }
  const message = String((error && error.message) || "").trim();
  return message ? message.slice(0, 300) : GENERIC_MESSAGE;
}
