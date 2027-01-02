/* 红果短剧网页版 Service Worker
 *
 * 策略：所有同源静态资源（HTML / JS / CSS / 图标 / vendor）一律「网络优先」，
 *      缓存只作为离线与弱网兜底。资源新鲜度不依赖任何人工维护的版本号：
 *      每次打开都先回源，所以发布新版本后第一屏就是最新界面。
 *
 * CACHE_REV 只决定缓存目录名，用于在「缓存结构」发生变化时一次性清掉旧目录；
 * 它不影响资源是否最新，因此发布新版本时不需要改它。
 */
const CACHE_REV = 'v2';
const STATIC_CACHE = 'hg-static-' + CACHE_REV;
const PRECACHE = [
  '/', '/index.html', '/style.css', '/app.js', '/enhance.js',
  '/vendor/hls.light.min.js', '/manifest.webmanifest',
  '/icons/icon-192.png', '/icons/icon-512.png',
];
// 正向白名单：只有这些已知静态资源（以及 /icons/ 下的图标）才允许进入缓存管线。
// 其它同源 GET（未来的下载/导出/更新包/用户文件等动态路由）一律不拦截、不写缓存，
// 避免把敏感响应存进 hg-static-*；/api/ 与 /health 仍在 fetch 里单独排除。
const STATIC_PATHS = new Set([
  '/', '/index.html', '/style.css', '/app.js', '/enhance.js',
  '/vendor/hls.light.min.js', '/manifest.webmanifest',
  // Anime4K 库较大，不强制预缓存；仅用户开启超分时按需下载，经此白名单进入离线缓存。
  '/vendor/anime4k-webgpu/index.js',
]);
function isStaticPath(pathname) {
  return STATIC_PATHS.has(pathname) || pathname.indexOf('/icons/') === 0;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) =>
      Promise.all(PRECACHE.map((url) => cache.add(url).catch(() => null))),
    ).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      // 只清本应用的旧缓存目录：同源下可能还有别的站点/应用缓存，不能整库删除。
      Promise.all(
        keys.filter((k) => k !== STATIC_CACHE && k.indexOf('hg-static-') === 0)
          .map((k) => caches.delete(k)),
      ),
    ).then(() => self.clients.claim()),
  );
});

// 网络优先：拿到网络响应就先回给页面，再把最新字节写回缓存；
// 只有网络失败（离线 / 弱网 / DNS 故障）才回落缓存。cacheKey 用于把导航请求统一存成 /index.html。
async function networkFirst(event, req, cacheKey) {
  const cache = await caches.open(STATIC_CACHE);
  try {
    const res = await fetch(req);
    if (res && res.status === 200 && res.type === 'basic') {
      // 不 await：页面先拿到响应；waitUntil 保证写缓存期间 SW 不会被提前回收。
      // 但 waitUntil 只在事件仍可延长时有效，个别浏览器在 await 之后调用会抛
      // InvalidStateError；必须吞掉，否则会被外层 catch 误判成网络失败而回落到旧缓存。
      try {
        event.waitUntil(cache.put(cacheKey || req, res.clone()).catch(() => {}));
      } catch (ignored) { /* 事件已结束：本次响应仍是新的，只是没写回缓存 */ }
    }
    return res;
  } catch (error) {
    const hit = (await cache.match(cacheKey || req)) || (await caches.match(cacheKey || req));
    if (hit) return hit;
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 接口、媒体流与 /health 一律走网络，绝不缓存：
  // /health 用来做版本探测，缓存住会让离线/弱网时读到过期版本号。
  if (url.pathname.indexOf('/api/') === 0 || url.pathname === '/health') return;

  // 页面导航：只有首页导航才统一按 /index.html 缓存（离线回落用）；
  // 直接打开其它路径（例如某个静态文件）不写缓存，避免把非首页响应存成 /index.html。
  if (req.mode === 'navigate') {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      event.respondWith(networkFirst(event, req, '/index.html'));
    }
    return;
  }

  // 正向白名单：只有已知静态资源才进入 networkFirst/缓存；其余同源 GET
  // （Range 媒体请求、未知动态路由、未来新增的下载/导出接口）直接放行给网络，绝不写缓存。
  if (!isStaticPath(url.pathname)) return;
  if (req.headers && typeof req.headers.has === 'function' && req.headers.has('range')) return;
  // 其余静态资源同样是网络优先（旧实现是「缓存优先」，发布后第一屏会拿到旧 app.js/style.css）
  event.respondWith(networkFirst(event, req));
});
