// HTTP 路由级延迟/错误计数（P0 可观测性）。
// 零依赖、固定内存：每个路由模板一个固定大小环形样本，snapshot() 现算分位数。
// 只记录路由模板（例如 GET /api/:param1），不把随机匿名 path 当 key，避免造出无限 key。
const DEFAULT_MAX_SAMPLES = 2048;

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function createHttpMetrics(options = {}) {
  const maxSamples = Math.max(16, Math.min(20000, Number(options.maxSamples) || DEFAULT_MAX_SAMPLES));
  const startedAt = Date.now();
  const slots = new Map();

  function slot(name) {
    let value = slots.get(name);
    if (!value) {
      value = { count: 0, errors: 0, totalMs: 0, maxMs: 0, n: 0, next: 0, samples: new Float64Array(maxSamples) };
      slots.set(name, value);
    }
    return value;
  }

  function record(name, ms, status = 0) {
    if (!name) return;
    const value = slot(String(name));
    const duration = Number.isFinite(ms) && ms >= 0 ? ms : 0;
    value.count += 1;
    if (Number(status) >= 400) value.errors += 1;
    value.totalMs += duration;
    if (duration > value.maxMs) value.maxMs = duration;
    value.samples[value.next] = duration;
    value.next = (value.next + 1) % maxSamples;
    if (value.n < maxSamples) value.n += 1;
  }

  function snapshot() {
    const routes = {};
    for (const [name, value] of slots) {
      const sorted = Array.from(value.samples.subarray(0, value.n)).sort((a, b) => a - b);
      routes[name] = {
        count: value.count,
        errors: value.errors,
        avgMs: value.count ? round3(value.totalMs / value.count) : 0,
        p50Ms: round3(percentile(sorted, 50)),
        p95Ms: round3(percentile(sorted, 95)),
        p99Ms: round3(percentile(sorted, 99)),
        maxMs: round3(value.maxMs),
        samples: value.n,
      };
    }
    return { since: startedAt, maxSamples, routes };
  }

  return { record, snapshot, reset: () => slots.clear() };
}
