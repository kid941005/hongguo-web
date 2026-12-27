#!/usr/bin/env node
// 发布冒烟：对运行中的实例做最小闭环检查（只读，不修改数据）。
// 用法：BASE=http://127.0.0.1:8787 node server/scripts/smoke.mjs
// 可选：SMOKE_TIMEOUT_MS 单请求超时毫秒数（默认 15000，最小 100）。
const BASE = (process.env.BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
const rawTimeout = Number(process.env.SMOKE_TIMEOUT_MS);
const TIMEOUT_MS = Number.isFinite(rawTimeout) && rawTimeout >= 100 ? Math.floor(rawTimeout) : 15000;
const results = [];

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - started, detail });
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, detail: String(error && error.message || error) });
  }
}

// 所有请求共用：超时覆盖连接、响应头与响应体读取（AbortSignal 会中止 body 流）。
async function request(path, init = {}) {
  const label = (init.method || "GET") + " " + path;
  try {
    const res = await fetch(BASE + path, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    return { res, text };
  } catch (error) {
    if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error(label + " 超时（" + TIMEOUT_MS + "ms）");
    }
    throw error;
  }
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function getJson(path) {
  const { res, text } = await request(path, { headers: { accept: "application/json" } });
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep text below */ }
  if (!res.ok) throw new Error(path + " -> HTTP " + res.status + " " + text.slice(0, 200));
  return body;
}

await check("health", async () => {
  const body = await getJson("/health");
  if (!body || body.ok !== true) throw new Error("ok != true");
  return "v" + body.version + " active=" + body.active + " sources=" + body.sources;
});

let active = "";
await check("sources", async () => {
  const body = await getJson("/api/sources");
  const list = (body && body.sources) || [];
  if (!list.length) throw new Error("没有可用源");
  active = body.active || active;
  if (!list.some((s) => s.id === active)) throw new Error("active 源不在列表中: " + active);
  return list.length + " 个源，active=" + active;
});

await check("home", async () => {
  const body = await getJson("/api/home?source=" + encodeURIComponent(active) + "&page=1");
  if (!Array.isArray(body.items) || !body.items.length) throw new Error("首页没有内容");
  return body.items.length + " 条";
});

await check("for-you", async () => {
  const { res, text } = await request("/api/for-you", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seeds: [] }),
  });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + text.slice(0, 200));
  const body = JSON.parse(text);
  if (!Array.isArray(body.items) || !body.items.length) throw new Error("推荐结果为空");
  const mode = body.basis && body.basis.mode;
  if (!["collab", "similar", "popular"].includes(mode)) throw new Error("basis.mode 异常: " + mode);
  return body.items.length + " 条，mode=" + mode;
});

await check("source-health", async () => {
  if (!active) throw new Error("未确定 active 源");
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const body = await getJson("/api/sources/" + encodeURIComponent(active) + "/health?deep=1");
      if (!body.ok) throw new Error("源自检失败: " + (body.error || "unknown"));
      if (body.playback && !body.playback.ok) throw new Error("取流自检失败: " + (body.playback.error || "unknown"));
      return (body.playback ? "取流 " + body.playback.total + " 字节" : "首页可达") + " / " + body.ms + "ms";
    } catch (error) {
      lastError = String(error && error.message || error);
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(lastError);
});

await check("admin-xff", async () => {
  // 来源 IP 不是身份凭据：未设置 TOKEN 时 /api/metrics 不区分来源 IP，无 XFF 与伪造 XFF 都必须 403 PROTECTED。
  // 先验证无 XFF 的基线，否则「只在带 XFF 时才 403」的开放实例会被旧断言误放行。
  const plain = await request("/api/metrics");
  const plainBody = parseJson(plain.text);
  if (plain.res.status === 401) {
    if (!plainBody || plainBody.code !== "TOKEN_REQUIRED") {
      throw new Error("无 X-Forwarded-For 返回 401 但业务码不是 TOKEN_REQUIRED: " + plain.text.slice(0, 120));
    }
    return "skip: TOKEN 已配置（无口令 401 TOKEN_REQUIRED）";
  }
  if (plain.res.status !== 403) {
    throw new Error("无 X-Forwarded-For 期望 403，实际 " + plain.res.status + " " + plain.text.slice(0, 120));
  }
  if (!plainBody || plainBody.code !== "PROTECTED") {
    throw new Error("无 X-Forwarded-For 返回 403 但业务码不是 PROTECTED: " + plain.text.slice(0, 120));
  }
  const spoofed = await request("/api/metrics", { headers: { "x-forwarded-for": "203.0.113.9" } });
  const spoofedBody = parseJson(spoofed.text);
  if (spoofed.res.status !== 403) {
    throw new Error("带 X-Forwarded-For 期望 403，实际 " + spoofed.res.status + " " + spoofed.text.slice(0, 120));
  }
  if (!spoofedBody || spoofedBody.code !== "PROTECTED") {
    throw new Error("带 X-Forwarded-For 返回 403 但业务码不是 PROTECTED: " + spoofed.text.slice(0, 120));
  }
  return "无/伪造 XFF 均 403 PROTECTED";
});

await check("alerts", async () => {
  const body = await getJson("/api/alerts");
  if (!body || body.enabled !== true) throw new Error("播放监控未启用（PLAYBACK_MONITOR=0？）");
  const allowed = ["ok", "degraded", "down", "unknown"];
  if (!allowed.includes(body.status)) throw new Error("status 异常: " + body.status);
  if (body.status === "down") throw new Error("通道不可用: " + (body.reason || "unknown"));
  return body.status + (body.channel ? "/" + body.channel : "") + " checks=" + body.checks;
});

for (const item of results) {
  console.log((item.ok ? "PASS" : "FAIL") + "  " + item.name.padEnd(14) + " " + item.ms + "ms  " + item.detail);
}
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? "SMOKE FAILED: " + failed + "/" + results.length : "SMOKE OK: " + results.length + "/" + results.length);
process.exit(failed ? 1 : 0);
