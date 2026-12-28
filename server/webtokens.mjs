// 官网分集 token（v1_…）的抓取 —— 官方 SDK 通道被上游限流时的唯一退路。
//
// 背景（2026-12-16 实测）：
//   1. 官网 hongguoduanju.com 已用 jsvm 加壳：HTML 正文是空的，数据靠页面里的
//      JS 执行后写进全局 `window._ROUTER_DATA`。所以服务端直接 curl 详情页
//      拿不到任何路由数据（vendor 里的 extractAssignedJson 会报「页面没有路由数据」）。
//   2. 官网 web 通道（fallback-play-info）只认 `v1_<base64url>` 分集 id，
//      而官方 App 通道给的是数字 vid —— 两者不是同一套 id。
//   3. 详情页 SSR 的 `seriesDetail.vid_list` 就是 v1_ token 列表，且与 App 分集
//      列表同序（第 1 集起对齐）。
//
// 所以：用一个已经渲染好的浏览器（默认本机 CDP 9222）打开官网详情页，把
// `window._ROUTER_DATA` 读出来，token 就能对上数字 vid，官方通道不可用时
// 仍能走 360P 明文线路播放。
//
// 依赖：本机有一个开着远程调试端口的 Chrome（没有就明确报错，不静默失败）。

const SITE = "https://hongguoduanju.com";
const DEFAULT_CDP = "http://127.0.0.1:9222";
const NAV_TIMEOUT_MS = 20000;

function cdpBase() {
  return String(process.env.CHROME_CDP || DEFAULT_CDP).replace(/\/+$/, "");
}

async function cdpJson(path, init) {
  const response = await fetch(`${cdpBase()}${path}`, init);
  if (!response.ok) throw new Error(`CDP HTTP ${response.status}`);
  return response.json();
}

/** Open a tab with the given URL and return its target info. */
async function openTab(url) {
  const target = await cdpJson(`/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  if (!target || !target.webSocketDebuggerUrl) throw new Error("CDP 未能打开标签");
  return target;
}

async function closeTab(targetId) {
  try {
    await cdpJson(`/json/close/${targetId}`);
  } catch {
    /* 标签可能已经关了 */
  }
}

/** Evaluate an expression in the tab and return its value. */
function evaluate(socket, expression, timeoutMs = NAV_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      reject(new Error("CDP 求值超时"));
    }, timeoutMs);
    socket.addEventListener("message", (event) => {
      let message = null;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : "");
      } catch {
        return;
      }
      if (!message || message.id !== 1) return;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      if (message.error) {
        reject(new Error(String(message.error.message || message.error).slice(0, 200)));
        return;
      }
      const result = message.result && message.result.result;
      if (message.result && message.result.exceptionDetails) {
        reject(new Error("页面求值出错"));
        return;
      }
      resolve(result ? result.value : undefined);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("CDP 连接失败"));
    });
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 打开官网详情页，取该剧的 v1_ 分集 token 列表。
 * 返回 { seriesId, tokens: [...] }；拿不到时抛错（调用方负责降级）。
 */
export async function fetchSeriesWebTokens(seriesId) {
  const id = String(seriesId || "").trim();
  if (!/^\d{1,30}$/.test(id)) throw new Error("剧 id 无效");
  const url = `${SITE}/detail?series_id=${encodeURIComponent(id)}`;
  const target = await openTab(url);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("CDP 连接失败")), { once: true });
    });
    // 页面是客户端渲染：等 _ROUTER_DATA 就位（最多 ~15 秒）。
    const expression = `(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const d = window._ROUTER_DATA;
        const sd = d && d.loaderData && d.loaderData.detail_page && d.loaderData.detail_page.seriesDetail;
        if (sd) {
          const list = Array.isArray(sd.vid_list) ? sd.vid_list : [];
          return { name: sd.series_name || sd.series_title || '', accessible: sd.accessible_episode_cnt, tokens: list.slice(0, 20) };
        }
        await new Promise(r => setTimeout(r, 400));
      }
      return null;
    })()`;
    // jsvm 加壳的页面在加载时会重定向一次，那一瞬间求值会得到
    // 「Execution context was destroyed」。等页面落定再求值，并对这类失败重试。
    let value = null;
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await sleep(attempt === 0 ? 2500 : 1500);
      try {
        value = await evaluate(socket, expression);
        lastError = null;
        if (value) break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) throw new Error(String(lastError.message || lastError).slice(0, 200));
    if (!value || !Array.isArray(value.tokens) || !value.tokens.length) {
      throw new Error("官网详情页没有分集 token（页面结构可能又变了）");
    }
    return { seriesId: id, name: value.name, tokens: value.tokens };
  } finally {
    try {
      socket.close();
    } catch {
      /* ignore */
    }
    await closeTab(target.id);
  }
}
