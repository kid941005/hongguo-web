// 日志节流：高频上游/访问日志只保留首条，窗口结束再补一条汇总。
//
// 为什么需要：播放一集会产生几十条 Range 请求，上游一挂就是整屏 502；
// 每条都打一行 JSON 既看不清真正的第一条错误，也会把容器日志配额迅速吃掉。
// 这里只做「同一 key 在窗口内最多一条」，不改变状态机，也不挂长驻定时器。
const DEFAULTS = {
  intervalMs: 30 * 1000,
  maxKeys: 500,
};

function normalizeMaxKeys(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULTS.maxKeys;
  return Math.max(0, Math.floor(n));
}

const KNOWN_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
export function normalizeMethod(method) {
  const upper = String(method || "").toUpperCase();
  return KNOWN_METHODS.has(upper) ? upper : "OTHER";
}

// 从路由正则派生稳定模板：把捕获组替换成 :paramN，保留静态路径段。
// 路由表是唯一事实来源，以后新增路由时日志 key 自动跟随，不需要另维护一份白名单。
function routeTemplate(pattern) {
  let source = pattern.source;
  if (source.startsWith("^")) source = source.slice(1);
  if (source.endsWith("$") && !source.endsWith("\\$")) source = source.slice(0, -1);
  let out = "";
  let params = 0;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      if (i + 1 < source.length) out += source[i + 1];
      i += 2;
      continue;
    }
    if (ch === "(") {
      let depth = 1;
      let inClass = false;
      let j = i + 1;
      for (; j < source.length && depth > 0; j++) {
        const c = source[j];
        if (c === "\\") { j++; continue; }
        if (c === "[") { inClass = true; continue; }
        if (c === "]") { inClass = false; continue; }
        if (inClass) continue;
        if (c === "(") depth += 1;
        else if (c === ")") depth -= 1;
      }
      out += ":param" + (++params);
      i = j;
      continue;
    }
    if (ch === "^" || ch === "$") { i += 1; continue; }
    out += ch;
    i += 1;
  }
  return out || "/";
}

// 访问日志 key 生成器：已知路由用模板，未知 /api/* 与静态错误分别聚合，
// 避免匿名请求用随机 pathname 无限造 key。原始 path 仍保留在日志 entry 里供诊断。
export function createAccessLogKey(routes = []) {
  const compiled = [];
  for (const route of Array.isArray(routes) ? routes : []) {
    const pattern = Array.isArray(route) ? route[1] : route && route.pattern;
    if (!(pattern instanceof RegExp)) continue;
    compiled.push({ pattern, template: routeTemplate(pattern) });
  }

  function normalize(pathname, status = 0) {
    const path = typeof pathname === "string" && pathname ? pathname : "/";
    for (const { pattern, template } of compiled) {
      if (pattern.global || pattern.sticky) pattern.lastIndex = 0;
      if (pattern.test(path)) return template;
    }
    if (path.startsWith("/api/")) return "unknown-api";
    return Number(status) === 404 ? "static-404" : "static-error";
  }

  function accessLogKey(method, pathname, status) {
    // 非标准 method 聚合为 OTHER，避免用自定义 method 绕过路径归一化继续造 key。
    return normalizeMethod(method) + "|" + normalize(pathname, status) + "|" + status;
  }
  accessLogKey.normalize = normalize;
  return accessLogKey;
}

export function createLogThrottle(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const logger = options.logger || ((line) => console.log(line));
  const maxKeys = normalizeMaxKeys(config.maxKeys);
  const slots = new Map();
  let total = 0;
  let suppressed = 0;

  function write(entry) {
    if (typeof entry === "string") logger(entry);
    else logger(JSON.stringify(entry));
  }

  function log(key, entry, now = Date.now()) {
    let slot = slots.get(key);
    total += 1;
    if (!slot) {
      // 硬上限：插入前按 LRU（Map 迭代顺序）淘汰最久未用的 key，O(1)。
      if (maxKeys > 0) {
        while (slots.size >= maxKeys) {
          const oldest = slots.keys().next().value;
          if (oldest === undefined) break;
          slots.delete(oldest);
        }
        slots.set(key, { at: now, suppressed: 0 });
      }
      write(entry);
      return true;
    }
    // 命中即移到队尾，活跃 key 不会在容量紧张时被最先淘汰。
    slots.delete(key);
    slots.set(key, slot);
    if (now - slot.at >= config.intervalMs) {
      const count = slot.suppressed;
      slot.at = now;
      slot.suppressed = 0;
      // 汇总条保留原 entry 的字段，只多一个 suppressed，便于直接 grep 同一 event。
      write(typeof entry === "object" && entry ? { ...entry, suppressed: count } : entry);
      return true;
    }
    slot.suppressed += 1;
    suppressed += 1;
    return false;
  }

  log.stats = () => ({ keys: slots.size, total, suppressed });
  log.clear = () => slots.clear();
  return log;
}
