import {
  acquire,
  breakerSeconds,
  breakerSummary,
  createBreaker,
  releaseProbe,
  reportOk,
  reportReject,
} from "./breaker.mjs";

// 通用上游熔断：按「用途 + 上游 origin」分桶，给 /api/media、/api/hls 这类
// 「浏览器只连本站、由服务端转发」的路径使用。内置红果自己的 official/compat
// 两条通道有更细的语义（在 provider.mjs 里），不要重复接这一层。
//
// 与 breaker.mjs 的分工：这里只负责从 URL 取 origin、按桶复用状态机、汇总 metrics；
// 阈值/半开/日志节流全部复用 breaker.mjs，避免出现第二套熔断逻辑。
const DEFAULTS = {
  failThreshold: 3,
  baseCooldownMs: 30 * 1000,
  maxCooldownMs: 5 * 60 * 1000,
  warnIntervalMs: 60 * 1000,
};

export function isRejectStatus(status) {
  const code = Number(status) || 0;
  return code === 403 || code === 429 || code >= 500;
}

export function createUpstreamGuard({ name = "media", options = {}, logger = console.log } = {}) {
  const breakers = new Map();
  const metrics = {
    checks: 0,
    blocked: 0,
    successes: 0,
    rejects: 0,
    transient: 0,
    lastError: "",
    lastRejectAt: 0,
  };

  function keyOf(url, kind) {
    try {
      const parsed = new URL(String(url));
      return kind + "|" + parsed.origin;
    } catch {
      return kind + "|invalid";
    }
  }

  function breakerFor(key) {
    let breaker = breakers.get(key);
    if (!breaker) {
      breaker = createBreaker(name + ":" + key, {
        ...DEFAULTS,
        ...options,
        logger: (line) => logger(line),
      });
      breakers.set(key, breaker);
    }
    return breaker;
  }

  // 申请一次上游请求；wait>0 表示熔断冷却中，调用方直接回 503 + Retry-After，不要排队。
  function acquireGate(url, kind = "media") {
    const key = keyOf(url, kind);
    const breaker = breakerFor(key);
    const wait = acquire(breaker);
    metrics.checks += 1;
    if (wait) metrics.blocked += 1;
    return { key, breaker, wait };
  }

  function success(gate) {
    if (!gate) return;
    metrics.successes += 1;
    reportOk(gate.breaker);
  }

  function reject(gate, message) {
    if (!gate) return { opened: false, retryAfter: 0 };
    metrics.rejects += 1;
    metrics.lastError = String(message || "").slice(0, 300);
    metrics.lastRejectAt = Date.now();
    const opened = reportReject(gate.breaker, message);
    return { opened, retryAfter: breakerSeconds(gate.breaker) };
  }

  // 网络瞬态（DNS/TLS/超时）不拉闸，只释放半开探测占位。
  function transient(gate) {
    if (!gate) return;
    metrics.transient += 1;
    releaseProbe(gate.breaker);
  }

  function stats() {
    const active = [];
    for (const [key, breaker] of breakers) {
      const summary = breakerSummary(breaker);
      if (summary.state !== "closed" || summary.fails > 0) {
        active.push({ key, ...summary });
      }
    }
    return {
      ...metrics,
      breakers: active.slice(0, 20),
      open: active.filter((item) => item.state === "open").length,
    };
  }

  return {
    name,
    acquire: acquireGate,
    success,
    reject,
    transient,
    stats,
    // 测试/运维用：清空所有桶，下一次请求重新从 closed 开始。
    clear: () => {
      breakers.clear();
      metrics.checks = 0;
      metrics.blocked = 0;
      metrics.successes = 0;
      metrics.rejects = 0;
      metrics.transient = 0;
      metrics.lastError = "";
      metrics.lastRejectAt = 0;
    },
  };
}

// 统一构造 503 冷却错误：错误码/Retry-After 头由 errors.mjs 映射。
export function upstreamCooldown(seconds, label = "上游") {
  const wait = Math.max(1, Math.ceil(Number(seconds) || 1));
  const error = new Error(`${label}暂时不可用，${wait} 秒后自动重试`);
  error.code = "UPSTREAM_COOLDOWN";
  error.retryAfter = wait;
  return error;
}
