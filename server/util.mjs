import { fail } from "./errors.mjs";

// 统一超时：超时抛带 code 的 fail，交由 http 层映射状态码（不再各模块各写一份）。
export function withTimeout(promise, ms, message, code = "TIMEOUT") {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(fail(code, message)), ms);
    if (timer && timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 分集 id 的形态随上游变过：
//   早期官网 SSR 直接下发纯数字（7710503618658454553 这种 19 位数字）；
//   2026-11 起改发 v<版本>_<base64url> 的 vid token（实测 v1_OrVn8y1MeMEceiaS9W_vEwgRLqA）。
// 两边都要放行——2026-11-28 全站报「分集数据异常」就是因为各处写死 /^\d+$/。
// 仍然拒绝的：空值、畸形值、含 | 的 id（会和播放缓存键 playKey(vid, quality) 撞车）、
// 含路径分隔符的 id（分集 id 会拼进 /api/stream/… 这类 URL 路径）。
export const EPISODE_ID_SOURCE = "(?:\\d{1,30}|[A-Za-z0-9]{1,8}_[A-Za-z0-9_-]{1,128})";
export const EPISODE_ID_RE = new RegExp("^" + EPISODE_ID_SOURCE + "$");

export function isEpisodeId(value) {
  return EPISODE_ID_RE.test(String(value == null ? "" : value));
}

// 官网分集 token 形态（v1_xxx）：官网 web 通道（fallback-play-info）只认这种 id，
// 官方 App 通道给的数字 vid 打过去必然 public_fallback_unavailable。
// 判定「这一集能不能走官网 360P 兼容线路」时用它，避免拿必然失败的请求去试上游。
export const TOKEN_EPISODE_ID_RE = /^[A-Za-z0-9]{1,8}_[A-Za-z0-9_-]{1,128}$/;

export function isTokenEpisodeId(value) {
  return TOKEN_EPISODE_ID_RE.test(String(value == null ? "" : value));
}

// 标题归一：去掉空白/标点/「短剧」「全集」这类营销后缀，避免同一部剧在不同源写法不同而匹配不上。
export function titleKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[\s\u3000·・:：!！?？,，.。、\-—_~～|/\\()（）\[\]【】{}<>《》"'“”‘’#*+]/g, "")
    .replace(/(短剧|全集|全\d+集|已完结|更新至\d+集?|第[一二三四五六七八九十百\d]+季)/g, "");
}

// 二元组 Dice 系数：中文短剧名多为 4–8 字，重合度比编辑距离更抗「多两个字/少一个字」的写法差异。
export function titleScore(a, b) {
  const x = titleKey(a);
  const y = titleKey(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x))) return 0.9;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = (text) => {
    const set = new Set();
    for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
    return set;
  };
  const gx = grams(x);
  const gy = grams(y);
  let hit = 0;
  for (const gram of gx) if (gy.has(gram)) hit += 1;
  return (2 * hit) / (gx.size + gy.size);
}
