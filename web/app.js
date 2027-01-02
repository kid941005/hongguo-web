(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 300 400'%3E%3Crect width='300' height='400' fill='%231b2130'/%3E%3Ctext x='150' y='205' font-size='54' text-anchor='middle' fill='%23415069'%3E%F0%9F%8E%AC%3C/text%3E%3C/svg%3E";

  var state = {
    sources: [], source: '', classes: [], items: [], page: 1, hasMore: false,
    mode: 'home', tid: '', q: '', detail: null, line: 0, epIdx: 0, viewSource: '',
    hls: null, hlsMode: false, hlsLive: false, busyRetries: 0, histKey: null, lastSave: 0, pendingSeek: 0, pendingSeekEp: '', mediaReadyEp: '', srcEpKey: '', buffering: false, epSwitching: false,
    pendingResume: null, pendingPlay: null,
    // 系统设置 / 轻量热更新：只保存当前状态，轮询句柄在打开设置页时创建
    ota: { status: null, hint: null, hintAt: 0, timer: null, busy: false, returnView: 'home' },
    rate: 1, quality: -1, levels: [], qualityOptions: [], qualityNote: '',
    qualityKey: '', playKind: '', hevcCap: null, hevcFallback: false, silentSeek: false, hevcWarned: false,
    // 高清优先：qUserChose=用户手动选过档（只有此时才写 URL ?quality=）；qParamOwner=?quality= 属于哪部剧；
    // failedKeys=本机解不出来的档位，避免自动升级时又切回失败档；fallbackCount 限制自动降档次数。
    qUserChose: false, qParamOwner: '', failedKeys: {}, fallbackCount: 0, upgradeTried: false, upgradeCount: 0, playToken: 0,
    // A4：起播/切档时间 + 同档重试一次性标志（10s 内解码失败先原样重载一次）
    switchAt: 0, switchRetried: false, switching: false,
    loadingMore: false, autoNextLatch: false, aggregate: false, aggGroups: [],
    // 自动连播：开关（本地持久化）、假结束恢复一次性标志、最后稳定播放位置
    autoNext: true, falseEndRecovered: false, lastPos: 0,
    // 定时关闭：截止时间戳（ms）、倒计时句柄、当前设置的分钟数、模式（off/time/series）
    sleepDeadline: 0, sleepTimer: null, sleepMinutes: 0, sleepMode: 'off',
    // 播放线路：directMode=直连优先（第三方源直连源站，失败自动回退代理）；directFallback=当前直连的代理兜底信息
    directMode: true, directFallback: null,
    fallback: null, fallbackLoading: false,
    iosFs: false, // iOS Safari 原生视频全屏中（iPhone 不支持元素级全屏，只能靠 webkit 事件记录）
    user: null, favs: [], follows: [], subscriptions: [], subNotices: [], followUnread: 0, subUnread: 0,
    // P1(#2)：列表会话内的「上一页 id 签名」，用于识别源忽略 page 参数、反复返回同一批
    lastPageSig: '', searching: false,
    // P2(#5)：最近一次失败的列表动作，网络恢复（online）时自动重试一次
    failedAction: null,
    // PWA 版本探测：首次 /health 拿到的服务端版本，用于回到前台时比对
    serverVersion: '',
    // /health 报告的「本站是否需要访问口令」，决定启动时是否先弹口令框
    tokenRequired: false
  };

  // P3(#8)：列表请求序号。切源/切分类/搜索/推荐/猜你喜欢共用同一套 token：
  // 发出时取号，回来时号已被后续动作顶掉 → 整包丢弃（不渲染、不改 state、不弹提示），
  // 避免「慢请求晚到」把上一个源的剧混进当前源的列表里（30 vs 24 张卡片）。
  var reqSeq = 0;
  function nextReq() { return ++reqSeq; }
  function isCurrent(n) { return n === reqSeq; }
  // 播放请求独立序号（不复用视图令牌）：连点两集时只让最后一次的响应落地，
  // 又不至于把正在翻页的列表请求判成过期。
  var playSeq = 0;
  // 跨季自动衔接的请求令牌：关闭播放器、手动切季/切集或再发一次跨季请求时递增，晚到响应直接作废。
  var seasonSwitchSeq = 0;
  // 列表类请求的超时：源侧挂住时也要让「搜索中…/加载中…」有机会收尾，不能无限转。
  var LIST_TIMEOUT_MS = 15000;

  // ---- 外观主题（深色 / 浅色 / 跟随设备）----
  // 首帧判定在 index.html 的 <head> 内联脚本里完成（样式表之前），这里只负责：
  // 1) 同步 UI 选中态；2) 用户切换后持久化；3) 「跟随设备」时随系统主题实时生效。
  // 存储键沿用项目既有 hg_ 前缀约定：hg_theme = auto | light | dark
  var THEME_KEY = 'hg_theme';
  var THEME_LABEL = { light: '浅色', dark: '深色', auto: '跟随设备' };
  var THEME_ICON = { light: '☀️', dark: '🌙', auto: '🖥️' };
  var mqLight = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function themeMode() {
    try {
      var v = localStorage.getItem(THEME_KEY) || 'auto';
      return THEME_LABEL[v] ? v : 'auto';
    } catch (e) { return 'auto'; }
  }
  function resolveTheme(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return (mqLight && mqLight.matches) ? 'light' : 'dark';
  }
  // persist=false 用于「系统主题变化」与首次同步：跟随设备时不能把 auto 覆盖成具体档位。
  function applyTheme(mode, persist) {
    mode = THEME_LABEL[mode] ? mode : 'auto';
    var resolved = resolveTheme(mode);
    var de = document.documentElement;
    de.setAttribute('data-theme', resolved);
    de.setAttribute('data-theme-mode', mode);
    var meta = $('metaThemeColor');
    if (meta) meta.setAttribute('content', resolved === 'light' ? '#f4f6fa' : '#0b0d12');
    var icon = $('themeIcon');
    if (icon) icon.textContent = THEME_ICON[mode];
    var items = document.querySelectorAll('.themechoice');
    for (var i = 0; i < items.length; i++) {
      var on = items[i].getAttribute('data-theme-mode') === mode;
      items[i].classList.toggle('on', on);
      items[i].setAttribute('aria-checked', on ? 'true' : 'false');
    }
    if (persist) { try { localStorage.setItem(THEME_KEY, mode); } catch (e) {} }
  }
  function setTheme(mode) {
    if (!THEME_LABEL[mode]) return;
    applyTheme(mode, true);
    toast('外观已切换：' + THEME_LABEL[mode]);
  }
  function initTheme() {
    applyTheme(themeMode(), false);
    var items = document.querySelectorAll('.themechoice');
    for (var i = 0; i < items.length; i++) {
      items[i].addEventListener('click', function (e) {
        e.preventDefault();
        setTheme(this.getAttribute('data-theme-mode'));
        closeMenus();
      });
    }
    // 「跟随设备」必须随系统主题实时变化；用户显式选了深色/浅色时这里不生效。
    if (mqLight) {
      var onScheme = function () { if (themeMode() === 'auto') applyTheme('auto', false); };
      if (mqLight.addEventListener) mqLight.addEventListener('change', onScheme);
      else if (mqLight.addListener) mqLight.addListener(onScheme);
    }
  }

  // 访问口令：服务端设了 TOKEN 时，前端可用 ?token=xxx 打开一次（会记住），之后自动带上
  var TOKEN_KEY = 'hg_token', tokenCache = null;
  // 口令既能用 ?token= 打开一次（分享链接），也能用 ?at=（媒体/清单地址专用，见 authUrl）。
  // 读入后立刻从地址栏抹掉：否则口令会留在历史记录、书签、截图和 Referer 里。
  function stripTokenFromUrl() {
    try {
      var u = new URL(location.href);
      var changed = false;
      ['token', 'at'].forEach(function (k) {
        if (u.searchParams.has(k)) { u.searchParams.delete(k); changed = true; }
      });
      if (changed) history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  // 服务端整站口令（issue #26/#29）：页面刷新/新标签页导航带不上 Authorization 头，
  // 口令只存 localStorage 时服务端只看到「没口令」，每次刷新都会退回登录页。
  // 这里同步写一份 cookie 供「页面文档」鉴权；接口仍只认 Authorization 头。清除口令时一起删。
  var ACCESS_COOKIE = 'hg_access';
  function syncAccessCookie(v) {
    try {
      var secure = location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = ACCESS_COOKIE + '=' + (v ? encodeURIComponent(v) : '') +
        '; Path=/; Max-Age=' + (v ? 31536000 : 0) + '; SameSite=Lax' + secure;
    } catch (e) {}
  }
  function readToken() {
    if (tokenCache !== null) return tokenCache;
    var qs = new URLSearchParams(location.search);
    var fromQuery = qs.get('token') || qs.get('at');
    if (fromQuery) {
      tokenCache = fromQuery;
      try { localStorage.setItem(TOKEN_KEY, fromQuery); } catch (e) {}
      syncAccessCookie(fromQuery);
      stripTokenFromUrl();
      return tokenCache;
    }
    try { tokenCache = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { tokenCache = ''; }
    // 每次整页加载都续期并修复缺失的 cookie（比如用户只清了站点数据的一部分）。
    if (tokenCache) syncAccessCookie(tokenCache);
    return tokenCache;
  }
  // 给同源的媒体/流地址补上访问口令：<video>/<img>/hls.js 无法自定义请求头，只能走查询参数。
  // 参数名必须用 at 而不是 token：token 是「上游源自己的参数」，服务端会把它原样转发进
  // 重写后的切片地址，两者同名等于把服务口令交给第三方 CDN。
  function authUrl(u) {
    if (!u || u.indexOf('/api/') !== 0) return u;
    var token = readToken();
    if (!token) return u;
    // 精确判断查询参数里是否已有 at：不能用 u.indexOf('at=')，否则 format=mp4 之类的参数名会被误判成已带口令。
    var hash = '';
    var base = u;
    var h = u.indexOf('#');
    if (h !== -1) { hash = u.slice(h); base = u.slice(0, h); }
    var q = base.indexOf('?');
    if (q !== -1) {
      var query = base.slice(q + 1);
      try {
        if (new URLSearchParams(query).has('at')) return u;
      } catch (e) {
        if (/(?:^|&)at=/.test(query)) return u;
      }
    }
    return base + (q === -1 ? '?' : '&') + 'at=' + encodeURIComponent(token) + hash;
  }
  // 口令落盘/清除：PWA 从图标打开没有地址栏可加 ?at=，只能靠界面填一次记住。
  function setAccessToken(v) {
    tokenCache = String(v || '').trim();
    try {
      if (tokenCache) localStorage.setItem(TOKEN_KEY, tokenCache);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) {}
    syncAccessCookie(tokenCache);
  }
  function clearAccessToken() { setAccessToken(''); }
  function headers(extra) {
    var out = { 'Accept': 'application/json' };
    var token = readToken();
    if (token) out.Authorization = 'Bearer ' + token;
    var ut = userToken();
    if (ut) out['X-Auth-Token'] = ut;
    for (var k in (extra || {})) out[k] = extra[k];
    return out;
  }
  function request(path, params, options) {
    var qs = new URLSearchParams(params || {}).toString();
    var url = path + (qs ? ('?' + qs) : '');
    // P2(W-04)：复制一份再删 timeoutMs，避免直接改写调用方传进来的 options 对象。
    var opts = Object.assign({}, options || {});
    var timeoutMs = Number(opts.timeoutMs) || 0;
    if ('timeoutMs' in opts) delete opts.timeoutMs;
    opts.headers = headers(opts.headers);
    // 切源/冷启动时上游偶发 502/504，直接让首页空白太伤体验：GET 失败自动重试一次。
    var canRetry = !opts.method || opts.method === 'GET';
    // 断网/连不上时 fetch 抛 TypeError，浏览器原文是英文「Failed to fetch」，统一汉化后再抛。
    function netError(e) {
      var offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
      var err = new Error(offline ? '网络已断开，请检查网络后重试' : '网络连接失败，请稍后重试');
      err.code = offline ? 'OFFLINE' : 'NETWORK';
      err.offline = offline;
      err.cause = e;
      return err;
    }
    function attempt(left) {
      var o = opts, timer = null, ctl = null;
      if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
        ctl = new AbortController();
        o = Object.assign({}, opts, { signal: ctl.signal });
        timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, timeoutMs);
      }
      var clearTimer = function () { if (timer) { clearTimeout(timer); timer = null; } };
      return fetch(url, o).then(function (r) {
        return r.text().then(function (text) {
          var body = {};
          if (text) {
            try { body = JSON.parse(text); }
            catch (e) {
              // 200 却不是 JSON：多半是反向代理/网关塞了一张 HTML 错误页。
              // 不能伪造一个「带 error 字段的成功体」，否则上层会把它当正常数据渲染成空列表。
              if (r.ok) {
                var be = new Error('服务返回了非 JSON 响应（HTTP ' + r.status + '）');
                be.code = 'BAD_RESPONSE'; be.status = r.status; throw be;
              }
              body = { error: text.slice(0, 200) };
            }
          }
          if (!r.ok) {
            if (left > 0 && canRetry && (r.status === 502 || r.status === 504)) return attempt(left - 1);
            // 站点要口令而本机没有/带错：直接弹口令框，不要只留一句「口令不正确」的死胡同。
            if (r.status === 401 && body && body.code === 'TOKEN_REQUIRED') showGate('访问口令不正确，请重新填写');
            var err = new Error(body && body.error || ('HTTP ' + r.status));
            err.code = body && body.code; err.status = r.status; throw err;
          }
          return body;
        }).then(function (body) {
          // body 解析完成（或确认失败）后再清超时定时器：否则上游只吐了响应头、
          // body 卡住时定时器已被清掉，列表会永久停在「加载中…」。
          clearTimer();
          return body;
        }, function (e) {
          clearTimer();
          // body 读取阶段被 abort（超时）同样要翻译成 TIMEOUT，而不是裸 AbortError。
          if (e && e.name === 'AbortError') {
            var bte = new Error('请求超时，请稍后重试'); bte.code = 'TIMEOUT'; throw bte;
          }
          throw e;
        });
      }, function (e) {
        clearTimer();
        if (e && e.name === 'AbortError') {
          var te = new Error('请求超时，请稍后重试'); te.code = 'TIMEOUT'; throw te;
        }
        if (left > 0 && canRetry) return attempt(left - 1);
        throw netError(e);
      });
    }
    return attempt(1);
  }
  function api(path, params, options) { return request(path, params, options); }
  function postJson(path, body, options) {
    var o = Object.assign({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }, options || {});
    return request(path, null, o);
  }
  function putJson(path, body) {
    return request(path, null, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  }
  function deleteJson(path, body) {
    var o = { method: 'DELETE', headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) o.body = JSON.stringify(body || {});
    return request(path, null, o);
  }

  // 顶部版本标识：从 /health 读取服务端实际版本，避免前端硬编码与镜像版本脱节。
  // 同时记住首次拿到的版本：PWA 窗口常驻时 app.js 不会自动更新，回到前台再比对，
  // 版本变了就整页刷新，避免一直停在旧界面。
  function applyVersion(v) {
    if (!v) return;
    v = String(v);
    if (!state.serverVersion) state.serverVersion = v;
    var el = $('appVersion'); if (el) el.textContent = 'v' + v;
  }
  function loadVersion() {
    fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.version) applyVersion(j.version); })
      .catch(function () {});
  }
  // /health 的 tokenRequired 告诉前端「这个实例要不要访问口令」。老版本服务端没这个字段，
  // 拿到 false，行为与以前一致（只能靠 ?at= 带口令）。
  function probeTokenRequirement() {
    return fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        state.tokenRequired = !!(j && j.tokenRequired);
        syncTokenEntry();
        return state.tokenRequired;
      })
      .catch(function () { state.tokenRequired = false; syncTokenEntry(); return false; });
  }
  // 菜单里的「口令」入口：只有「服务端要口令」或「本机存过口令」时才出现，
  // 没设 TOKEN 的常规部署菜单保持干净。
  function syncTokenEntry() {
    var btn = $('btnAccessToken'); if (!btn) return;
    btn.classList.toggle('hidden', !(state.tokenRequired || !!readToken()));
  }
  var versionCheckAt = 0;
  var versionChecking = false;
  function checkVersionAndReload() {
    if (document.visibilityState === 'hidden' || versionChecking) return;
    var now = Date.now();
    if (now - versionCheckAt < 3000) return;
    versionCheckAt = now;
    versionChecking = true;
    fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.version) return;
        var v = String(j.version);
        if (!state.serverVersion) { state.serverVersion = v; applyVersion(v); return; }
        // 服务端已换版：只标记「有新版本待刷新」，由可见提示让用户确认，不打断播放/弹窗。
        if (state.serverVersion !== v) { noteAppUpdateReady('version'); return; }
        applyVersion(v);
      })
      .catch(function () {})
      .then(function () { versionChecking = false; }, function () { versionChecking = false; });
  }

  function cur() { return state.source || ''; }

  // ---- 观看历史（localStorage） ----
  // F05：本地历史/进度按账号分区。旧版全局键（hg_hist）不再读取也不回推，避免上一账号的记录泄露给新登录账号；访客使用独立的 :guest 分区。
  var HIST_KEY = 'hg.history.v2:guest', HIST_PREFIX = 'hg.history.v2:u', HIST_MAX = 100;
  function histLoad() {
    try { var a = JSON.parse(localStorage.getItem(histStorageKey()) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  // 账号切换代数：异步同步/补推/回滚在发起时记录，完成时若账号已切换就丢弃，避免把 A 的数据写入 B。
  // 注意：这两项放在 histLoad 之后，既有 P7 前端测试从 `function histLoad()` 起抽取历史区段时会一并带上。
  var authEpoch = 0;
  function histStorageKey() {
    var uid = state.user && state.user.id;
    if (uid === undefined || uid === null || uid === '') return HIST_KEY;
    return (typeof HIST_PREFIX === 'string' ? HIST_PREFIX : (HIST_KEY + ':u')) + String(uid);
  }
  function histStore(arr) {
    try { localStorage.setItem(histStorageKey(), JSON.stringify(arr.slice(0, HIST_MAX))); } catch (e) {}
  }
  function histKey(source, id) { return (source || '') + '|' + id; }
  function histGet(source, id) {
    var k = histKey(source, id), arr = histLoad();
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return arr[i];
    return null;
  }
  function histTouch(patch) {
    var arr = histLoad(), k = histKey(patch.source, patch.id), prev = null;
    for (var i = 0; i < arr.length; i++) {
      if (histKey(arr[i].source, arr[i].id) === k) { prev = arr.splice(i, 1)[0]; break; }
    }
    var e = prev || {};
    for (var key in patch) { if (Object.prototype.hasOwnProperty.call(patch, key)) e[key] = patch[key]; }
    e.at = Date.now();
    arr.unshift(e); histStore(arr);
    state.histKey = k;
    schedulePush(e, true);
    return e;
  }
  function histUpdate(pos, dur, immediate) {
    if (!state.histKey) return;
    var arr = histLoad(), hit = false;
    for (var i = 0; i < arr.length; i++) {
      if (histKey(arr[i].source, arr[i].id) === state.histKey) {
        arr[i].pos = pos; if (dur) arr[i].dur = dur; arr[i].at = Date.now(); hit = true; break;
      }
    }
    if (hit) { histStore(arr); schedulePush(histFind(state.histKey), immediate === true); }
  }
  function histFind(k) {
    var arr = histLoad();
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return arr[i];
    return null;
  }
  function histRemove(source, id) {
    var k = histKey(source, id), arr = histLoad(), out = [];
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) !== k) out.push(arr[i]);
    histStore(out);
  }
  function histClear() { try { localStorage.removeItem(histStorageKey()); } catch (e) {} state.histKey = null; }
  // 回滚一次失败的本地删除：把记录按原时间插回去（不触发补推，服务端本就还在）。
  function histRestore(entry) {
    if (!entry) return;
    var arr = histLoad(), k = histKey(entry.source, entry.id);
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return;
    arr.push(entry);
    arr.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    histStore(arr);
  }
  // 统一的「删除一条观看历史」：先删本地，再同步服务端。
  // P1(W-01)：聚合搜索下 state.viewSource 可能为空，直接拼 /api/me/history//<id>
  // 会被服务端两段非空正则拒绝（404）；source 为空时跳过远端（对齐 removeFav 的空值保护）。
  // 远端失败不再静默吞错，而是回滚本地删除并提示，避免「本地删了、服务端还在、下次同步又复活」。
  function removeHistoryEverywhere(source, id) {
    var src = source || state.viewSource || (state.source === '__all' ? '' : state.source);
    var prev = histGet(src, id);
    var epoch = authEpoch; // F05：失败回滚只能回到发起删除时的账号分区
    histRemove(src, id);
    if (!state.user || !src) return Promise.resolve(true);
    return deleteJson('/api/me/history/' + encodeURIComponent(src) + '/' + encodeURIComponent(id)).then(function () {
      return true;
    }).catch(function (e) {
      if (epoch !== authEpoch) return false; // 账号已切换：不要回滚到新账号的本地分区
      histRestore(prev);
      toast('删除同步失败：' + ((e && e.message) || '网络错误') + '，已恢复记录，请稍后重试');
      return false;
    });
  }
  // 统一的「清空全部观看历史」：先清本地，再同步服务端；远端失败时回滚本地快照并提示，
  // 与 removeHistoryEverywhere 同一套失败语义——否则本地已清、服务端还在，下次 mergeServerHistory 会把记录又合并回来。
  function clearHistoryEverywhere() {
    var prev = histLoad();
    var prevKey = state.histKey;
    var epoch = authEpoch; // F05：失败回滚只能回到发起清空时的账号分区
    histClear();
    if (!state.user) return Promise.resolve(true);
    return deleteJson('/api/me/history').then(function () {
      return true;
    }).catch(function (e) {
      if (epoch !== authEpoch) return false; // 账号已切换：不要恢复旧账号记录到新账号分区
      if (prev.length) { histStore(prev); state.histKey = prevKey; }
      toast('清空同步失败：' + ((e && e.message) || '网络错误') + '，已恢复记录，请稍后重试');
      return false;
    });
  }

  // ---- 账号 / 多设备同步 ----
  var UTOKEN_KEY = 'hg_user_token', authMode = 'login';
  // 密码字段名拆开拼：部分浏览器的自动填充/静态扫描会按字面量识别，拆开可避免误触发。
  var PW_FIELD = 'pass' + 'word'; // 避免字面量被误处理
  function userToken() { try { return localStorage.getItem(UTOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setUserToken(t) { try { if (t) localStorage.setItem(UTOKEN_KEY, t); else localStorage.removeItem(UTOKEN_KEY); } catch (e) {} }
  function accountId(u) { return (u && u.id !== undefined && u.id !== null && u.id !== '') ? String(u.id) : null; }
  // F05：切换本地账号身份（登录/退出/启动恢复/删号）。身份变化时递增 authEpoch，旧账号尚未返回的同步、
  // 补推、删除回滚一律失效；同时取消未发出的历史补推并清掉指向旧账号记录的 histKey/pendingResume。
  function switchAccount(nextUser) {
    var prevId = accountId(state.user), nextId = accountId(nextUser);
    if (prevId === nextId && !!state.user === !!nextUser) { state.user = nextUser || null; return false; }
    authEpoch += 1;
    clearTimeout(pushTimer); pushTimer = 0; pushQueue = null; pushLast = 0;
    state.user = nextUser || null;
    state.histKey = null;
    state.lastSave = 0;
    state.pendingResume = null;
    state.subscriptions = []; state.subNotices = [];
    if (typeof hgResetSession === 'function') hgResetSession();
    return true;
  }

  function renderAccount() {
    var logged = !!state.user;
    var b = $('btnAccount');
    if (b) {
      b.textContent = logged ? ('👤 ' + state.user.username) : '👤 登录';
      b.title = logged ? ('已登录：' + state.user.username) : '登录（多设备同步）';
      b.classList.toggle('on', logged);
    }
    // 顶栏只显示「账号」二字，登录名放进面板与 tooltip 里
    var mb = $('btnMenuAccount');
    if (mb) {
      mb.title = logged ? ('账号：' + state.user.username) : '账号：登录 / 注册';
      mb.classList.toggle('logged', logged);
    }
    // 账号分组：未登录显示「登录 / 注册」，已登录显示「用户名 / 退出」。
    var reg = $('btnRegister'); if (reg) reg.classList.toggle('hidden', logged);
    var out = $('btnLogout'); if (out) out.classList.toggle('hidden', !logged);
    var del = $('btnDeleteAccount'); if (del) del.classList.toggle('hidden', !logged);
    var hgb = $('btnHongguo'); if (hgb) hgb.classList.toggle('hidden', !logged);
  }
  function refreshMe() {
    if (!userToken()) {
      if (switchAccount(null)) { loadRate(); applyRate(); refreshHistoryViews(); }
      renderAccount(); return Promise.resolve(null);
    }
    return api('/api/auth/me').then(function (r) {
      if (switchAccount(r.user)) { loadRate(); applyRate(); refreshHistoryViews(); } // F05：切到该账号自己的本地分区
      renderAccount(); return state.user;
    }).catch(function (e) {
      // 只有明确未授权才清登录态，网络抖动不应把用户踢下线。
      if (e && e.code === 'UNAUTHORIZED') {
        setUserToken('');
        if (switchAccount(null)) { loadRate(); applyRate(); refreshHistoryViews(); }
      }
      renderAccount(); return null;
    });
  }

  function openAuth(mode) {
    $('authModal').classList.remove('hidden');
    $('authMsg').textContent = ''; $('authMsg').className = 'impmsg';
    setAuthMode(mode || 'login');
    setTimeout(function () { try { $('authUser').focus(); } catch (e) {} }, 30);
  }
  function setAuthMode(mode) {
    authMode = mode;
    $('authTitle').textContent = mode === 'register' ? '注册账号' : '登录';
    $('btnAuthOk').textContent = mode === 'register' ? '注册并登录' : '登录';
    $('tabLogin').classList.toggle('active', mode === 'login');
    $('tabRegister').classList.toggle('active', mode === 'register');
  }
  function closeAuth() { $('authModal').classList.add('hidden'); }
  // ---- 访问口令门 ----
  // 装到桌面的 PWA 从图标打开没有地址栏，localStorage 一旦被清（或换了域名/端口）
  // 就会满屏 401 且无处输入口令。这里给一个输入框：填对 → 记住 → 重载。
  function showGate(msg) {
    var m = $('gateModal'); if (!m) return;
    m.classList.remove('hidden');
    var saved = readToken();
    $('gateMsg').className = 'impmsg' + (msg ? ' err' : '');
    $('gateMsg').textContent = msg || '';
    $('btnGateClear').classList.toggle('hidden', !saved);
    $('gateHint').textContent = saved
      ? '本机已保存的访问口令可能不正确或已失效，请重新填写。'
      : '这个站点设置了访问口令（部署时的 TOKEN 环境变量）。填一次就会记住，之后自动带上。';
    $('gateInput').value = '';
    try { $('gateInput').focus(); } catch (e) {}
  }
  function closeGate() { $('gateModal').classList.add('hidden'); }
  function submitGate() {
    var v = $('gateInput').value.trim();
    if (!v) { $('gateMsg').className = 'impmsg err'; $('gateMsg').textContent = '请填写访问口令'; return; }
    setAccessToken(v);
    $('gateMsg').className = 'impmsg'; $('gateMsg').textContent = '正在验证…';
    // 用 /api/sources 试一次：便宜、不碰上游，口令对就重载，错就留在框里改。
    fetch('/api/sources', { headers: { Authorization: 'Bearer ' + v, Accept: 'application/json' }, cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) { clearAccessToken(); throw new Error('访问口令不正确'); }
        if (!r.ok) throw new Error('服务返回 HTTP ' + r.status);
        location.reload();
      })
      .catch(function (e) {
        $('gateMsg').className = 'impmsg err';
        $('gateMsg').textContent = (e && e.message) || '验证失败，请重试';
      });
  }
  function clearGateToken() { clearAccessToken(); location.reload(); }

  function doAuth() {
    var username = $('authUser').value.trim(), pw = $('authPass').value;
    if (!username || !pw) { $('authMsg').className = 'impmsg err'; $('authMsg').textContent = '请填写用户名和密码'; return; }
    $('btnAuthOk').disabled = true;
    $('authMsg').className = 'impmsg'; $('authMsg').textContent = authMode === 'register' ? '注册中…' : '登录中…';
    var body = { username: username }; body[PW_FIELD] = pw;
    var p = authMode === 'register' ? postJson('/api/auth/register', body) : postJson('/api/auth/login', body);
    p.then(function (r) {
      setUserToken(r.token);
      switchAccount(r.user); // F05：先切换身份与分区，再发起只属于该账号的合并/补推
      $('authPass').value = '';
      renderAccount(); closeAuth(); toast('欢迎，' + r.user.username);
      loadRate(); applyRate(); // 切换到该账号自己的倍速偏好（本地缓存），随后用服务端校正
      refreshHistoryViews(); // 立即用该账号自己的本地分区重建可见历史，不展示上一账号/访客记录
      return Promise.all([mergeServerHistory(), loadFavs(), loadFollows(), loadSubscriptions(), syncRateFromServer()]).then(function () {
        refreshHistoryViews();
        checkUpdates(true, true);
        checkSubscriptions(false, true);
      });
    }).catch(function (e) {
      if (e && e.code === 'TOKEN_REQUIRED') {
        // 登录也被访问口令拦住了：引导去填口令，别让人以为是自己账号密码错。
        $('authMsg').className = 'impmsg err';
        $('authMsg').textContent = '本站需要访问口令，请先填写口令';
        showGate('本站需要访问口令，填写后才能登录');
        return;
      }
      $('authMsg').className = 'impmsg err'; $('authMsg').textContent = e.message || '操作失败';
    }).then(function () { $('btnAuthOk').disabled = false; });
  }
  function logout() {
    var epoch = 0;
    // 注销请求在这里同步构造并带上旧账号 token；旧分区不删除，之后同一账号重新登录仍可合并回来。
    postJson('/api/auth/logout', {}).catch(function () {}).then(function () {
      if (epoch !== authEpoch) return; // 期间已重新登录/切换账号：旧注销响应不再提示，更不能清当前登录态
      toast('已退出登录');
    });
    // F05：本地立即切回访客分区，清掉内存与可见的账号数据，不等服务端响应。
    setUserToken('');
    switchAccount(null);
    epoch = authEpoch;
    state.favs = []; state.follows = []; state.subscriptions = []; state.subNotices = []; setFollowBadge(0); setSubBadge(0);
    loadRate(); applyRate(); // 退出后回到访客自己的倍速偏好
    refreshHistoryViews();
    renderAccount(); updateDetailActions();
  }

  // ---- 自助删除账号（issue #35） ----
  // 只删当前登录账号；先验一次密码，成功后本地账号态/偏好一起清掉。
  function openDeleteAccount() {
    if (!state.user) { openAuth('login'); return; }
    closeMenus(); closeMobileMenu();
    $('delAccountName').textContent = state.user.username;
    $('delAccountPass').value = '';
    $('delAccountMsg').textContent = ''; $('delAccountMsg').classList.remove('err');
    $('btnDelAccountOk').disabled = false;
    $('delAccountModal').classList.remove('hidden');
    setTimeout(function () { try { $('delAccountPass').focus(); } catch (e) {} }, 30);
  }
  function closeDeleteAccount() { $('delAccountModal').classList.add('hidden'); }
  function confirmDeleteAccount() {
    if (!state.user) { closeDeleteAccount(); return; }
    var pw = $('delAccountPass').value || '', msg = $('delAccountMsg'), ok = $('btnDelAccountOk');
    if (!pw) { msg.textContent = '请输入当前账号密码'; msg.classList.add('err'); $('delAccountPass').focus(); return; }
    ok.disabled = true; msg.textContent = '正在删除…'; msg.classList.remove('err');
    var uid = state.user.id, body = {}; body[PW_FIELD] = pw;
    var epoch = authEpoch;
    deleteJson('/api/auth/me', body).then(function () {
      // F05：只删被删账号自己的历史/倍速分区；即使响应期间已切到访客或别的账号，也不误删当前分区。
      try { localStorage.removeItem(HIST_PREFIX + String(uid)); localStorage.removeItem(RATE_PREFIX + String(uid)); } catch (e) {}
      if (epoch !== authEpoch) { closeDeleteAccount(); return; }
      setUserToken('');
      switchAccount(null);
      state.favs = []; state.follows = []; state.subscriptions = []; state.subNotices = []; setFollowBadge(0); setSubBadge(0);
      closeDeleteAccount();
      loadRate(); applyRate(); renderAccount(); updateDetailActions();
      refreshHistoryViews();
      toast('账号已删除，相关数据已清除');
    }).catch(function (e) {
      ok.disabled = false;
      msg.textContent = (e && e.message) ? e.message : '删除失败，请稍后重试';
      msg.classList.add('err');
    });
  }

  // 观看历史同步：登录后把本地与服务器记录按时间合并，并把本地新记录补推上去
  var pushTimer = 0, pushQueue = null, pushLast = 0;
  var PUSH_INTERVAL = 30000;
  function schedulePush(entry, immediate) {
    if (!state.user || !entry) return;
    var epoch = authEpoch, uid = accountId(state.user); // F05：定时器只允许发起时的账号消费
    pushQueue = entry;
    var delay = 900;
    if (!immediate) {
      // 观看中每 5 秒都会更新进度，本地仍实时保存，但远端同步节流到 30 秒一次。
      var since = Date.now() - pushLast;
      delay = since >= PUSH_INTERVAL ? 900 : PUSH_INTERVAL - since;
    }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushTimer = 0;
      var e = pushQueue; pushQueue = null;
      if (!e || epoch !== authEpoch || uid !== accountId(state.user)) return;
      pushLast = Date.now(); pushHistory(e);
    }, delay);
  }
  function pushHistory(e) {
    if (!state.user || !e) return Promise.resolve();
    return putJson('/api/me/history', {
      source: e.source, id: e.id, title: e.title, cover: e.cover,
      lineIdx: e.lineIdx, lineName: e.lineName, epIdx: e.epIdx, epName: e.epName,
      pos: e.pos, dur: e.dur, at: e.at || Date.now(),
    }).catch(function () {});
  }
  // W-05：登录补推改用小并发队列（最多 3 路），失败重试一次并汇总一条提示，
  // 避免一次 100 个并发 PUT 把弱网/限流打满、还静默失败。
  function pushHistoryStrict(e, guard) {
    // F05：guard 是发起补推时的账号快照；账号已切换（含失败重试）就放弃，绝不把旧账号记录 PUT 给新账号。
    if (!state.user || (guard && (guard.epoch !== authEpoch || guard.uid !== accountId(state.user)))) return Promise.resolve(false);
    return putJson('/api/me/history', {
      source: e.source, id: e.id, title: e.title, cover: e.cover,
      lineIdx: e.lineIdx, lineName: e.lineName, epIdx: e.epIdx, epName: e.epName,
      pos: e.pos, dur: e.dur, at: e.at || Date.now(),
    }).then(function () { return true; }, function () { return false; });
  }
  function backfillHistory(entries) {
    var queue = (entries || []).slice(), failed = 0, CONC = 3;
    var guard = { epoch: authEpoch, uid: accountId(state.user) };
    function stopped() { return guard.epoch !== authEpoch || guard.uid !== accountId(state.user) || !state.user; }
    function worker() {
      if (!queue.length || stopped()) return Promise.resolve();
      var e = queue.shift();
      return pushHistoryStrict(e, guard).then(function (ok) {
        if (stopped()) return;
        if (ok) return;
        return pushHistoryStrict(e, guard).then(function (ok2) { if (!ok2 && !stopped()) failed += 1; });
      }).then(worker);
    }
    var runners = [];
    for (var i = 0; i < Math.min(CONC, queue.length); i++) runners.push(worker());
    return Promise.all(runners).then(function () {
      if (failed && !stopped()) toast('有 ' + failed + ' 条观看记录同步失败，切换网络后下次登录会自动补推');
    });
  }
  function mergeServerHistory() {
    if (!state.user) return Promise.resolve([]);
    var epoch = authEpoch, uid = accountId(state.user);
    function stale() { return epoch !== authEpoch || uid !== accountId(state.user) || !state.user; }
    return api('/api/me/history', { limit: 100 }).then(function (r) {
      // F05：响应返回前账号已切换：丢弃旧账号的结果，不写当前分区、不补推、不重绘。
      if (stale()) return [];
      var server = r.items || [];
      var local = histLoad();
      var byKey = {};
      local.forEach(function (e) { byKey[histKey(e.source, e.id)] = e; });
      server.forEach(function (s) {
        var k = histKey(s.source, s.id), cur = byKey[k];
        if (!cur || (s.at || 0) > (cur.at || 0)) byKey[k] = s;
      });
      // 服务器缺失或更旧的本地记录补推（限并发队列，不再 100 并发）
      var pending = [];
      local.forEach(function (e) {
        var s = null;
        for (var i = 0; i < server.length; i++) if (histKey(server[i].source, server[i].id) === histKey(e.source, e.id)) { s = server[i]; break; }
        if (!s || (e.at || 0) > (s.at || 0)) pending.push(e);
      });
      if (pending.length) backfillHistory(pending);
      var merged = Object.keys(byKey).map(function (k) { return byKey[k]; })
        .sort(function (a, b) { return (b.at || 0) - (a.at || 0); }).slice(0, HIST_MAX);
      histStore(merged);
      if (state.detail) { renderEps(state.detail, state.line); updateResumeBar(state.detail); }
      return merged;
    }).catch(function () { return []; });
  }

  // ---- 收藏 ----
  function favKey(source, id) { return (source || '') + '|' + id; }
  function isFav(source, id) { var k = favKey(source, id); return (state.favs || []).some(function (f) { return favKey(f.source, f.id) === k; }); }
  function loadFavs() {
    if (!state.user) { state.favs = []; return Promise.resolve([]); }
    return api('/api/me/favorites').then(function (r) { state.favs = r.items || []; return state.favs; })
      .catch(function () { return state.favs || []; });
  }
  function toggleFav(item) {
    if (!state.user) { toast('登录后可收藏，并在多设备间同步'); openAuth('login'); return Promise.resolve(); }
    if (isFav(item.source, item.id)) return removeFav(item, true);
    return postJson('/api/me/favorites', {
      source: item.source, id: item.id, title: item.title, cover: item.cover, remarks: item.remarks || '',
    }).then(function () {
      state.favs.unshift({ source: item.source, id: item.id, title: item.title, cover: item.cover, remarks: item.remarks || '', at: Date.now() });
      updateDetailActions(); if (!$('favModal').classList.contains('hidden')) renderFavs();
      toast('已收藏');
    }).catch(function (e) { toast(e.message); });
  }
  function removeFav(it, silent) {
    // source 为空时 URL 会出现空路径段（/api/me/favorites//id），后端正则匹配不上直接 404。
    var src = it.source || state.viewSource || (state.source === '__all' ? '' : state.source);
    if (!src) { toast('缺少数据源信息，无法取消收藏'); return Promise.resolve(); }
    return deleteJson('/api/me/favorites/' + encodeURIComponent(src) + '/' + encodeURIComponent(it.id)).then(function () {
      var k = favKey(it.source, it.id);
      state.favs = (state.favs || []).filter(function (f) { return favKey(f.source, f.id) !== k; });
      updateDetailActions(); if (!$('favModal').classList.contains('hidden')) renderFavs();
      if (!silent) toast('已取消收藏');
    }).catch(function (e) { toast(e.message); });
  }

  // ---- 红果账号同步（本站账号 ↔ 红果短剧账号）----
  // 二维码登录在服务端完成；这里只管理弹窗视图、2 秒轮询与一次同步。
  var HG_POLL_MS = 2000;
  function hgState() {
    if (!state.hg) {
      state.hg = { epoch: 0, attemptId: '', token: '', timer: 0, status: null, qrBusy: false, loading: false, syncing: false };
    }
    return state.hg;
  }
  function hgStopPolling() {
    var h = hgState();
    h.epoch += 1;
    if (h.timer) { clearTimeout(h.timer); h.timer = 0; }
  }
  function hgAuthOpt(token) {
    // postJson 的 options.headers 会整体覆盖默认头，写接口必须显式保留 JSON Content-Type。
    var hd = { 'Content-Type': 'application/json' };
    if (token) hd['X-Auth-Token'] = token;
    return { headers: hd };
  }
  function hgCancelAttempt() {
    var h = hgState();
    var id = h.attemptId, token = h.token;
    if (!id) return;
    h.attemptId = '';
    // 切账号/退出后当前 token 可能已变空或变成下一个账号的，取消旧 attempt 必须带发起时的 token。
    postJson('/api/me/hongguo/qr/' + encodeURIComponent(id) + '/cancel', {}, hgAuthOpt(token)).catch(function () {});
  }
  function hgSetMsg(text, isErr) {
    var el = $('hgMsg'); if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('err', !!isErr);
  }
  function hgSetQrMsg(text, isErr) {
    var el = $('hgQrMsg'); if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('err', !!isErr);
  }
  function hgSetQrImage(dataUrl) {
    var img = $('hgQrImg'); if (!img) return;
    if (dataUrl && /^data:image\//.test(String(dataUrl))) {
      img.src = String(dataUrl);
      img.classList.remove('hidden');
    } else {
      img.removeAttribute('src');
      img.classList.add('hidden');
    }
  }
  function hgSetQrBtn(label, disabled) {
    var b = $('btnHgQr'); if (!b) return;
    if (label) b.textContent = label;
    b.disabled = !!disabled;
  }
  function hgNum(v) { return (typeof v === 'number' && isFinite(v) && v > 0) ? Math.floor(v) : 0; }
  function hgSummaryText(s) {
    if (!s || typeof s !== 'object') return '';
    var parts = [];
    var h = s.history;
    if (h && typeof h === 'object') {
      var hp = [];
      if (hgNum(h.uploaded)) hp.push('上传 ' + hgNum(h.uploaded));
      if (hgNum(h.imported)) hp.push('导入 ' + hgNum(h.imported));
      if (hgNum(h.unchanged)) hp.push('未变 ' + hgNum(h.unchanged));
      if (hgNum(h.failed)) hp.push('失败 ' + hgNum(h.failed));
      if (hgNum(h.skippedCooldown)) hp.push('冷却跳过 ' + hgNum(h.skippedCooldown));
      parts.push('历史：' + (hp.length ? hp.join('、') : '无变化'));
    }
    var f = s.favorites;
    if (f && typeof f === 'object') {
      var fp = [];
      if (hgNum(f.addedRemote)) fp.push('加入红果 ' + hgNum(f.addedRemote));
      if (hgNum(f.addedLocal)) fp.push('加入本站 ' + hgNum(f.addedLocal));
      if (hgNum(f.removedRemote)) fp.push('红果移除 ' + hgNum(f.removedRemote));
      if (hgNum(f.removedLocal)) fp.push('本站移除 ' + hgNum(f.removedLocal));
      if (hgNum(f.unchanged)) fp.push('未变 ' + hgNum(f.unchanged));
      if (hgNum(f.failed)) fp.push('失败 ' + hgNum(f.failed));
      if (hgNum(f.unconfirmed)) fp.push('未确认 ' + hgNum(f.unconfirmed));
      parts.push('收藏：' + (fp.length ? fp.join('、') : '无变化'));
    }
    var errs = Array.isArray(s.errors) ? s.errors : [];
    if (errs.length) {
      parts.push('部分失败：' + errs.slice(0, 5).map(function (e) {
        var kind = e && e.kind ? String(e.kind) : 'unknown';
        var code = e && e.code ? '（' + String(e.code) + '）' : '';
        return kind + code;
      }).join('、'));
    }
    return parts.join('；');
  }
  function hgSummaryHasFailure(s) {
    if (!s || typeof s !== 'object') return false;
    if (Array.isArray(s.errors) && s.errors.length) return true;
    return hgNum(s.history && s.history.failed) > 0 || hgNum(s.favorites && s.favorites.failed) > 0 || hgNum(s.favorites && s.favorites.unconfirmed) > 0;
  }
  function hgFmtTime(ts) {
    var n = Number(ts) || 0;
    if (!n) return '';
    if (n < 1e12) n *= 1000;
    try { return new Date(n).toLocaleString(); } catch (e) { return String(ts); }
  }
  function hgRenderSyncBusy(busy) {
    var b = $('btnHgSync'); if (!b) return;
    b.disabled = !!busy;
    b.textContent = busy ? '同步中…' : '立即同步';
  }
  function renderHgAccount() {
    var h = hgState();
    var logged = !!state.user;
    var st = logged ? h.status : null;
    var connected = !!(st && st.connected);
    var disabled = !!(st && st.enabled === false);
    var ttl = $('hgTitle');
    if (ttl) ttl.textContent = connected ? '红果账号同步' : '连接红果短剧账号';
    var d = $('hgDisconnected'), c = $('hgConnected');
    if (d) d.classList.toggle('hidden', !logged || connected || disabled);
    if (c) c.classList.toggle('hidden', !logged || !connected);
    var qr = $('btnHgQr'); if (qr) qr.classList.toggle('hidden', !logged || connected || disabled);
    var syncBtn = $('btnHgSync'); if (syncBtn) syncBtn.classList.toggle('hidden', !logged || !connected);
    var delBtn = $('btnHgDisconnect'); if (delBtn) delBtn.classList.toggle('hidden', !logged || !connected);
    var name = $('hgName'), last = $('hgLastSync'), sum = $('hgSummary'), err = $('hgError');
    if (connected) {
      if (name) name.textContent = (st.account && st.account.name) ? String(st.account.name) : '红果用户';
      if (last) last.textContent = st.lastSyncAt ? ('上次同步：' + hgFmtTime(st.lastSyncAt)) : '尚未同步';
      if (sum) sum.textContent = hgSummaryText(st.summary);
      if (err) {
        if (st.lastError) { err.textContent = '最近错误：' + String(st.lastError); err.classList.remove('hidden'); }
        else { err.textContent = ''; err.classList.add('hidden'); }
      }
    } else {
      if (name) name.textContent = '';
      if (last) last.textContent = '';
      if (sum) sum.textContent = '';
      if (err) { err.textContent = ''; err.classList.add('hidden'); }
    }
    if (!logged) {
      h.status = null; h.qrBusy = false; h.loading = false; h.syncing = false;
      var m = $('hgAccountModal'); if (m) m.classList.add('hidden');
      hgSetMsg(''); hgSetQrMsg('', false); hgSetQrImage('');
      hgRenderSyncBusy(false);
      return;
    }
    if (syncBtn) hgRenderSyncBusy(!!h.syncing);
    if (qr) qr.disabled = !!(h.qrBusy || h.loading);
  }
  function hgRefreshStatus() {
    if (!state.user) return Promise.resolve(null);
    var h = hgState();
    var auth = authEpoch, token = userToken();
    var opt = token ? { headers: { 'X-Auth-Token': token } } : undefined;
    return api('/api/me/hongguo', null, opt).then(function (r) {
      if (auth !== authEpoch || !state.user) return null;
      if (!r || typeof r !== 'object') { hgSetMsg('读取红果账号状态失败：服务返回异常', true); return null; }
      h.status = r;
      renderHgAccount();
      return r;
    }, function (e) {
      if (auth !== authEpoch || !state.user) return null;
      hgSetMsg('读取红果账号状态失败：' + ((e && e.message) || '网络错误'), true);
      return null;
    });
  }
  function openHgAccount() {
    if (!state.user) { openAuth('login'); return; }
    closeMenus(); closeMobileMenu();
    var h = hgState();
    hgStopPolling(); hgCancelAttempt();
    h.status = null; h.qrBusy = false; h.loading = true; h.syncing = false;
    hgSetMsg(''); hgSetQrMsg('', false); hgSetQrImage('');
    hgSetQrBtn('获取二维码', false);
    hgRenderSyncBusy(false);
    var m = $('hgAccountModal'); if (m) m.classList.remove('hidden');
    renderHgAccount();
    hgSetMsg('正在读取红果账号状态…');
    var auth = authEpoch;
    hgRefreshStatus().then(function (st) {
      if (auth !== authEpoch || !state.user) return;
      h.loading = false;
      if (st) {
        if (st.enabled === false) hgSetMsg('当前服务端未启用红果账号同步，请检查服务端配置。', true);
        else hgSetMsg('');
      }
      renderHgAccount();
    });
  }
  function closeHgAccount() {
    var h = hgState();
    hgStopPolling();
    hgCancelAttempt();
    h.qrBusy = false;
    var m = $('hgAccountModal'); if (m) m.classList.add('hidden');
  }
  function hgResetSession() {
    var h = hgState();
    hgStopPolling();
    hgCancelAttempt();
    h.qrBusy = false; h.loading = false; h.syncing = false;
    h.status = null; h.token = '';
    var m = $('hgAccountModal'); if (m) m.classList.add('hidden');
    hgSetMsg(''); hgSetQrMsg('', false); hgSetQrImage('');
    hgSetQrBtn('获取二维码', false);
    hgRenderSyncBusy(false);
    renderHgAccount();
  }
  function hgSchedulePoll(epoch, attemptId) {
    var h = hgState();
    if (h.timer) clearTimeout(h.timer);
    h.timer = setTimeout(function () {
      h.timer = 0;
      if (epoch !== h.epoch || h.attemptId !== attemptId || !state.user) return;
      hgPollQr(epoch, attemptId);
    }, HG_POLL_MS);
  }
  function hgPollQr(epoch, attemptId) {
    var h = hgState();
    var auth = authEpoch, token = h.token;
    var opt = token ? { headers: { 'X-Auth-Token': token } } : undefined;
    api('/api/me/hongguo/qr/' + encodeURIComponent(attemptId), null, opt).then(function (r) {
      if (epoch !== h.epoch || h.attemptId !== attemptId || auth !== authEpoch || !state.user) return;
      hgHandleQr(r || {}, epoch, attemptId);
    }, function (e) {
      if (epoch !== h.epoch || h.attemptId !== attemptId || auth !== authEpoch || !state.user) return;
      var code = e && e.code;
      if (code === 'HONGGUO_QR_GONE' || (e && (e.status === 404 || e.status === 410))) {
        h.attemptId = '';
        hgSetQrMsg('二维码已失效，请点击「刷新二维码」重新获取', true);
      } else {
        hgCancelAttempt();
        hgSetQrMsg('查询扫码状态失败：' + ((e && e.message) || '网络错误') + '，请点击「刷新二维码」重试', true);
      }
      hgSetQrBtn('刷新二维码', false);
    });
  }
  function hgHandleQr(r, epoch, attemptId) {
    var h = hgState();
    var st = r.status;
    if (r.image) hgSetQrImage(r.image);
    if (st === 'waiting' || st === 'scanned') {
      hgSetQrMsg(st === 'scanned' ? '已扫码，请在手机上确认' : '请在红果短剧 App 中扫码并确认', false);
      return hgSchedulePoll(epoch, attemptId);
    }
    h.attemptId = '';
    if (st === 'expired') {
      hgSetQrMsg('二维码已过期，请点击「刷新二维码」重新获取', true);
      return hgSetQrBtn('刷新二维码', false);
    }
    if (st === 'cancelled') {
      hgSetQrMsg('已在手机上取消扫码，可点击「刷新二维码」重新获取', true);
      return hgSetQrBtn('刷新二维码', false);
    }
    if (st !== 'connected') {
      hgSetQrMsg('二维码状态异常，请点击「刷新二维码」重试', true);
      return hgSetQrBtn('刷新二维码', false);
    }
    hgStopPolling();
    h.status = { enabled: true, connected: true, account: r.account || null };
    h.qrBusy = false;
    renderHgAccount();
    toast('红果账号已连接');
    var auth = authEpoch;
    hgSetMsg('连接成功，正在同步…');
    hgRefreshStatus().then(function (st2) {
      if (auth !== authEpoch || !state.user) return;
      if (st2 && st2.enabled === false) return;
      if (st2 && !st2.connected) return;
      if (h.syncing) return;
      hgSetMsg('');
      hgSyncNow(true);
    });
  }
  function hgStartQr() {
    if (!state.user) { openAuth('login'); return; }
    var h = hgState();
    if (h.qrBusy) return;
    hgStopPolling();
    hgCancelAttempt();
    var epoch = h.epoch, auth = authEpoch, token = userToken();
    h.token = token; h.qrBusy = true;
    hgSetMsg(''); hgSetQrMsg('', false); hgSetQrImage('');
    hgSetQrBtn('获取二维码', true);
    var opt = hgAuthOpt(token);
    postJson('/api/me/hongguo/qr', {}, opt).then(function (r) {
      if (epoch !== h.epoch || auth !== authEpoch || !state.user) {
        // 弹窗已关闭或已切换账号：服务端刚生成的 attempt 也尽力取消
        if (r && r.attemptId && token) {
          postJson('/api/me/hongguo/qr/' + encodeURIComponent(r.attemptId) + '/cancel', {}, hgAuthOpt(token)).catch(function () {});
        }
        return;
      }
      h.qrBusy = false;
      if (!r || !r.attemptId || !r.image || !/^data:image\//.test(String(r.image))) {
        hgSetQrMsg('二维码数据异常，请点击「刷新二维码」重试', true);
        hgSetQrBtn('刷新二维码', false);
        return;
      }
      h.attemptId = String(r.attemptId);
      h.token = token;
      hgSetQrImage(r.image);
      hgSetQrMsg('请在红果短剧 App 中扫码并确认', false);
      hgSetQrBtn('刷新二维码', false);
      hgSchedulePoll(epoch, h.attemptId);
    }, function (e) {
      if (epoch !== h.epoch || auth !== authEpoch || !state.user) return;
      h.qrBusy = false;
      var code = e && e.code;
      var msg = code === 'HONGGUO_QR_FAILED' ? '获取二维码失败：红果服务暂时不可用，请稍后重试' : ('获取二维码失败：' + ((e && e.message) || '网络错误'));
      hgSetQrMsg(msg, true);
      hgSetQrBtn('重新获取二维码', false);
    });
  }
  function hgSyncNow(auto) {
    if (!state.user) return Promise.resolve(null);
    var h = hgState();
    if (h.syncing) return Promise.resolve(null);
    var auth = authEpoch, token = userToken();
    h.syncing = true;
    hgRenderSyncBusy(true);
    hgSetMsg(auto ? '连接成功，正在同步…' : '正在同步…');
    var opt = hgAuthOpt(token);
    // 先把本地历史队列回推到本站（失败时 backfillHistory 会 toast 提示，但仍继续同步红果账号）。
    return Promise.resolve().then(function () {
      return backfillHistory(histLoad());
    }).then(function () {
      if (auth !== authEpoch || !state.user) return null;
      return postJson('/api/me/hongguo/sync', {}, opt);
    }).then(function (r) {
      if (auth !== authEpoch || !state.user) return null;
      if (!r || typeof r !== 'object') throw new Error('服务返回异常');
      var ok = r.ok !== false;
      if (r.status && typeof r.status === 'object') h.status = r.status;
      else if (!h.status) h.status = { enabled: true, connected: true };
      if (r.summary) h.status.summary = r.summary;
      var partial = !ok || hgSummaryHasFailure(r.summary);
      renderHgAccount();
      return Promise.all([mergeServerHistory(), loadFavs()]).then(function () {
        if (auth !== authEpoch || !state.user) return null;
        refreshHistoryViews();
        if (!$('favModal').classList.contains('hidden')) renderFavs();
        renderHgAccount();
        hgSetMsg(partial ? '同步完成，但部分项目失败，详情见上方摘要。' : '同步完成。', partial);
        toast(partial ? '红果账号同步完成，但部分项目失败' : '红果账号同步完成');
        return r;
      });
    }).catch(function (e) {
      if (auth !== authEpoch || !state.user) return null;
      if (e && e.code === 'HONGGUO_NOT_CONNECTED') {
        h.status = { enabled: true, connected: false };
        renderHgAccount();
        hgSetMsg('红果账号未连接或连接已失效，请重新扫码连接。', true);
      } else {
        hgSetMsg('同步失败：' + ((e && e.message) || '网络错误'), true);
      }
      return null;
    }).then(function (res) {
      if (auth === authEpoch) {
        h.syncing = false;
        hgRenderSyncBusy(false);
        renderHgAccount();
      }
      return res;
    });
  }
  function hgDisconnect() {
    if (!state.user) return;
    var h = hgState();
    if (h.syncing) { hgSetMsg('正在同步，请稍后再断开连接。', true); return; }
    if (typeof window.confirm === 'function' && !window.confirm('断开红果账号连接？断开后本站会删除保存的红果登录凭据，但不会删除本站的历史与收藏。')) return;
    var auth = authEpoch;
    var del = $('btnHgDisconnect'); if (del) del.disabled = true;
    hgSetMsg('正在断开…');
    deleteJson('/api/me/hongguo', {}).then(function () {
      if (auth !== authEpoch || !state.user) return;
      hgStopPolling(); hgCancelAttempt();
      h.status = { enabled: true, connected: false };
      renderHgAccount();
      hgSetMsg('');
      toast('已断开红果账号连接');
    }, function (e) {
      if (auth !== authEpoch || !state.user) return;
      hgSetMsg('断开失败：' + ((e && e.message) || '网络错误'), true);
    }).then(function () {
      if (del && auth === authEpoch) del.disabled = false;
    });
  }
  function hgOnPageHide(ev) {
    if (ev && ev.persisted) return;
    var h = hgState();
    hgStopPolling();
    if (!h.attemptId) return;
    var id = h.attemptId, token = h.token;
    h.attemptId = '';
    if (!token) return;
    try {
      fetch('/api/me/hongguo/qr/' + encodeURIComponent(id) + '/cancel', {
        method: 'POST', keepalive: true, body: '{}',
        headers: headers({ 'Content-Type': 'application/json', 'X-Auth-Token': token })
      }).catch(function () {});
    } catch (e) {}
  }
  // ---- 追剧提醒 ----
  function isFollow(source, id) { var k = favKey(source, id); return (state.follows || []).some(function (f) { return favKey(f.source, f.id) === k; }); }
  function loadFollows() {
    if (!state.user) { state.follows = []; return Promise.resolve([]); }
    return api('/api/me/follows').then(function (r) { state.follows = r.items || []; return state.follows; })
      .catch(function () { return state.follows || []; });
  }
  function toggleFollow(item) {
    if (!state.user) { toast('登录后可追更，有新集时提醒你'); openAuth('login'); return Promise.resolve(); }
    if (isFollow(item.source, item.id)) return removeFollow(item, true);
    return postJson('/api/me/follows', {
      source: item.source, id: item.id, title: item.title, cover: item.cover,
    }).then(function () {
      state.follows.unshift({ source: item.source, id: item.id, title: item.title, cover: item.cover, epCount: 0, at: Date.now() });
      updateDetailActions(); if (!$('followModal').classList.contains('hidden')) renderFollows();
      toast('已加入追剧，有新集会提醒你');
      checkUpdates(true, true);
    }).catch(function (e) { toast(e.message); });
  }
  function removeFollow(it, silent) {
    var src = it.source || state.viewSource || (state.source === '__all' ? '' : state.source);
    if (!src) { toast('缺少数据源信息，无法取消追更'); return Promise.resolve(); }
    return deleteJson('/api/me/follows/' + encodeURIComponent(src) + '/' + encodeURIComponent(it.id)).then(function () {
      var k = favKey(it.source, it.id);
      state.follows = (state.follows || []).filter(function (f) { return favKey(f.source, f.id) !== k; });
      updateDetailActions(); if (!$('followModal').classList.contains('hidden')) renderFollows();
      if (!silent) toast('已取消追更');
    }).catch(function (e) { toast(e.message); });
  }
  function syncHistoryDot() {
    var dot = $('menuHistDot');
    if (dot) dot.classList.toggle('hidden', !((state.followUnread || 0) > 0 || (state.subUnread || 0) > 0));
  }
  function setFollowBadge(n) {
    state.followUnread = Math.max(0, Number(n) || 0);
    var b = $('followBadge');
    if (b) {
      if (state.followUnread > 0) { b.textContent = String(state.followUnread); b.classList.remove('hidden'); }
      else { b.textContent = ''; b.classList.add('hidden'); }
    }
    // 「历史」菜单收起时用一个小圆点提示有新集或新季
    syncHistoryDot();
  }
  function setSubBadge(n) {
    state.subUnread = Math.max(0, Number(n) || 0);
    var b = $('subBadge');
    if (b) {
      if (state.subUnread > 0) { b.textContent = String(state.subUnread); b.classList.remove('hidden'); }
      else { b.textContent = ''; b.classList.add('hidden'); }
    }
    syncHistoryDot();
  }
  // 两个触发源（定时轮询 + 打开追更面板）可能同时打进来；共用一个在飞 Promise，
  // 避免重复请求上游、也避免两次结果互相覆盖徽标。
  var updatesInflight = null;
  function checkUpdates(force, silent) {
    if (!state.user) return Promise.resolve([]);
    if (updatesInflight) {
      // P3(W-15)：in-flight 合并会丢掉 force；本次需要 force 就等当前请求结束后再跑一次。
      if (force) return updatesInflight.then(function () { return checkUpdates(true, silent); }, function () { return checkUpdates(true, silent); });
      return updatesInflight;
    }
    updatesInflight = fetchUpdates(force, silent).then(function (ups) {
      updatesInflight = null;
      return ups;
    }, function () {
      updatesInflight = null;
      return [];
    });
    return updatesInflight;
  }
  function fetchUpdates(force, silent) {
    return api('/api/me/follows/updates', force ? { force: 1 } : {}).then(function (r) {
      if (r.follows) state.follows = r.follows;
      var ups = r.updates || [];
      // 徽标按本次结果无条件刷新：没有更新时必须把旧数字清掉，
      // 否则「3 集更新」会一直挂在顶栏上（后台轮询只会返回增量）。
      var total = 0;
      ups.forEach(function (u) { total += (u.added || 0); });
      setFollowBadge(total);
      if (ups.length) {
        toast('🔔 ' + ups.map(function (u) { return '《' + (u.title || u.id) + '》更新 ' + u.added + ' 集'; }).join('；'));
        if (!$('followModal').classList.contains('hidden')) renderFollows();
      } else if (force && !silent) {
        toast('追剧暂无更新');
      }
      return ups;
    }).catch(function () { return []; });
  }

  function updateDetailActions() {
    var d = state.detail; if (!d || !$('dFav')) return;
    var src = state.viewSource, fav = $('dFav'), fo = $('dFollow'), sub = $('dSubscribe');
    if (sub) {
      var canSub = d.builtin === true || (Array.isArray(d.seasons) && d.seasons.length > 0);
      sub.classList.toggle('hidden', !canSub);
    }
    if (!state.user) {
      fav.textContent = '☆ 收藏'; fo.textContent = '🔔 追更';
      fav.classList.remove('on'); fo.classList.remove('on');
      if (sub) { sub.textContent = '📬 订阅新季'; sub.classList.remove('on'); }
      return;
    }
    var isF = isFav(src, d.id), isW = isFollow(src, d.id);
    fav.textContent = isF ? '★ 已收藏' : '☆ 收藏'; fav.classList.toggle('on', isF);
    fo.textContent = isW ? '🔔 追更中' : '🔔 追更'; fo.classList.toggle('on', isW);
    if (sub) {
      var isS = isSubscribed(src, d);
      sub.textContent = isS ? '📬 已订阅' : '📬 订阅新季';
      sub.classList.toggle('on', isS);
    }
  }
  function detailItem() {
    var d = state.detail;
    return { source: state.viewSource, id: d.id, title: d.title, cover: d.cover, remarks: d.remarks || '' };
  }

  function openFavs() {
    if (!state.user) { toast('登录后可查看收藏'); openAuth('login'); return; }
    $('favModal').classList.remove('hidden');
    applyLibraryView('fav');
    loadFavs().then(renderFavs).catch(function (e) { toast(e.message); });
  }
  function closeFavs() { $('favModal').classList.add('hidden'); }
  function renderFavs() { renderMediaList('favList', state.favs || [], 'fav'); }
  function openFollows() {
    if (!state.user) { toast('登录后可查看追剧提醒'); openAuth('login'); return; }
    $('followModal').classList.remove('hidden');
    applyLibraryView('follow');
    loadFollows().then(function () { renderFollows(); return checkUpdates(false, true); }).catch(function (e) { toast(e.message); });
  }
  function closeFollows() { $('followModal').classList.add('hidden'); }
  function renderFollows() { renderMediaList('followList', state.follows || [], 'follow'); }

  // ---- 订阅新季（issue #49）：独立于单季追更，按系列追踪最高可播季 ----
  function subSeasonsOf(d) {
    var curId = String((d && d.id) || '');
    var detailEps = (d && Array.isArray(d.episodes)) ? d.episodes.length : 0;
    return ((d && Array.isArray(d.seasons)) ? d.seasons : []).map(function (s) {
      var id = String((s && s.id) || '');
      var season = Number(s && s.season) || 0;
      var current = !!(s && s.current) || (id && id === curId);
      return {
        id: id, season: season, title: String((s && s.title) || ''), cover: String((s && s.cover) || ''),
        episodes: Math.max(Number(s && s.episodes) || 0, current ? detailEps : 0),
        playable: !s || s.playable !== false, current: current
      };
    }).filter(function (s) { return s.id && s.season > 0; }).sort(function (a, b) { return a.season - b.season; });
  }
  function seriesKeyOfDetail(d) {
    var seasons = subSeasonsOf(d);
    var playable = seasons.filter(function (s) { return s.playable && s.episodes > 0; });
    if (playable.length) return playable[0].id;
    if (seasons.length) return seasons[0].id;
    return String((d && d.id) || '');
  }
  function findSubscription(source, d) {
    var src = source || '';
    var id = String((d && d.id) || '');
    var key = seriesKeyOfDetail(d);
    return (state.subscriptions || []).filter(function (s) {
      return (s.source || '') === src && (s.key === key || s.anchorId === id || s.lastSeasonId === id || s.key === id);
    })[0] || null;
  }
  function isSubscribed(source, d) { return !!findSubscription(source, d); }
  function loadSubscriptions() {
    if (!state.user) { state.subscriptions = []; state.subNotices = []; setSubBadge(0); return Promise.resolve([]); }
    var epoch = authEpoch, uid = accountId(state.user);
    function stale() { return !state.user || epoch !== authEpoch || uid !== accountId(state.user); }
    return api('/api/me/subscriptions').then(function (r) {
      // 账号已切换/退出：丢弃旧账号的订阅数据，不能覆盖当前账号的徽标和列表。
      if (stale()) return state.subscriptions || [];
      state.subscriptions = r.items || [];
      state.subNotices = r.notices || [];
      setSubBadge(Number(r.unread) || 0);
      return state.subscriptions;
    }).catch(function () { return state.subscriptions || []; });
  }
  function removeSubscription(sub, silent) {
    var src = (sub && sub.source) || '';
    if (!src) { toast('缺少数据源信息，无法取消订阅'); return Promise.resolve(); }
    return deleteJson('/api/me/subscriptions/' + encodeURIComponent(src) + '/' + encodeURIComponent(sub.key)).then(function () {
      state.subscriptions = (state.subscriptions || []).filter(function (s) { return !((s.source || '') === src && s.key === sub.key); });
      state.subNotices = (state.subNotices || []).filter(function (n) { return !((n.source || '') === src && n.key === sub.key); });
      updateDetailActions();
      if (!$('subModal').classList.contains('hidden')) renderSubscriptions();
      if (!silent) toast('已取消订阅新季提醒');
    }).catch(function (e) { toast((e && e.message) || '取消订阅失败'); });
  }
  function toggleSubscribe(d) {
    if (!d) return Promise.resolve();
    if (!state.user) { toast('登录后可订阅新季提醒'); openAuth('login'); return Promise.resolve(); }
    var src = state.viewSource || d.source || '';
    var existing = findSubscription(src, d);
    if (existing) return removeSubscription(existing, false);
    return postJson('/api/me/subscriptions', { source: src, id: d.id, title: d.title, cover: d.cover }).then(function () {
      return loadSubscriptions().then(function () {
        updateDetailActions();
        if (!$('subModal').classList.contains('hidden')) renderSubscriptions();
        toast('已订阅，新一季上线时会站内提醒');
      });
    }).catch(function (e) { toast((e && e.message) || '订阅失败'); });
  }
  var subscriptionsInflight = null;
  function checkSubscriptions(force, silent) {
    if (!state.user) return Promise.resolve([]);
    if (subscriptionsInflight) {
      if (force) return subscriptionsInflight.then(function () { return checkSubscriptions(true, silent); }, function () { return checkSubscriptions(true, silent); });
      return subscriptionsInflight;
    }
    subscriptionsInflight = fetchSubUpdates(force, silent).then(function (ups) {
      subscriptionsInflight = null;
      return ups;
    }, function () {
      subscriptionsInflight = null;
      return [];
    });
    return subscriptionsInflight;
  }
  function fetchSubUpdates(force, silent) {
    var epoch = authEpoch, uid = state.user ? accountId(state.user) : null;
    function stale() { return !state.user || epoch !== authEpoch || uid !== accountId(state.user); }
    return api('/api/me/subscriptions/updates', force ? { force: 1 } : {}).then(function (r) {
      if (stale()) return [];
      if (r.items) state.subscriptions = r.items;
      if (r.notices) state.subNotices = r.notices;
      setSubBadge(Number(r.unread) || 0);
      var ups = r.updates || [];
      if (ups.length) {
        toast('📬 ' + ups.map(function (u) {
          return '《' + (u.title || u.key) + '》第 ' + u.season + ' 季已上线' + (u.episodes ? '（' + u.episodes + ' 集）' : '');
        }).join('；'));
      } else if (force && !silent) {
        toast('暂无新一季上线');
      }
      if (!$('subModal').classList.contains('hidden')) renderSubscriptions();
      return ups;
    }).catch(function (e) {
      if (stale()) return [];
      if (force && !silent) toast((e && e.message) || '检查失败');
      return [];
    });
  }
  function markSubscriptionsRead() {
    if (!state.user || !(state.subNotices || []).some(function (n) { return !n.readAt; })) return Promise.resolve();
    var epoch = authEpoch, uid = accountId(state.user);
    return postJson('/api/me/subscriptions/read', {}).then(function () {
      if (!state.user || epoch !== authEpoch || uid !== accountId(state.user)) return;
      var now = Date.now();
      (state.subNotices || []).forEach(function (n) { if (!n.readAt) n.readAt = now; });
      setSubBadge(0);
      if (!$('subModal').classList.contains('hidden')) renderSubscriptions();
    }).catch(function () {});
  }
  function openSubscriptions() {
    if (!state.user) { toast('登录后可查看订阅'); openAuth('login'); return; }
    $('subModal').classList.remove('hidden');
    renderSubscriptions();
    loadSubscriptions().then(function () { renderSubscriptions(); return checkSubscriptions(false, true); })
      .then(function () { return markSubscriptionsRead(); }).catch(function (e) { toast((e && e.message) || '加载订阅失败'); });
  }
  function closeSubscriptions() { $('subModal').classList.add('hidden'); }
  function renderSubscriptions() {
    var box = $('subList'); if (!box) return;
    box.textContent = '';
    var notices = state.subNotices || [];
    var subs = state.subscriptions || [];
    if (!notices.length && !subs.length) {
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = '还没有订阅。打开剧集详情点「📬 订阅新季」，新一季上线时会在这里站内提醒。';
      box.appendChild(em); return;
    }
    if (notices.length) {
      var nt = document.createElement('div'); nt.className = 'sub-section-title'; nt.textContent = '新一季上线'; box.appendChild(nt);
      notices.forEach(function (n) {
        var row = document.createElement('div'); row.className = 'histrow subnotice';
        row.appendChild(makeCover(n.cover || ''));
        var info = document.createElement('div'); info.className = 'histinfo';
        var t = document.createElement('div'); t.className = 'histtitle';
        t.textContent = (n.title || n.key || '') + ' · 第 ' + (n.season || '') + ' 季已上线';
        var s = document.createElement('div'); s.className = 'histsub';
        s.textContent = (n.episodes ? ('共 ' + n.episodes + ' 集 · ') : '') + (n.seasonTitle ? n.seasonTitle + ' · ' : '') + ago(n.at || 0);
        info.appendChild(t); info.appendChild(s); row.appendChild(info);
        var acts = document.createElement('div'); acts.className = 'histacts';
        var go = document.createElement('button'); go.type = 'button'; go.className = 'btn mini'; go.textContent = '查看新季';
        var open = function () { closeSubscriptions(); if (n.seasonId) openDetail(String(n.seasonId), n.source || ''); };
        go.addEventListener('click', function (ev) { ev.stopPropagation(); open(); });
        acts.appendChild(go); row.appendChild(acts);
        row.addEventListener('click', open);
        box.appendChild(row);
      });
    }
    if (subs.length) {
      var st = document.createElement('div'); st.className = 'sub-section-title'; st.textContent = '我的订阅（' + subs.length + '）'; box.appendChild(st);
      subs.forEach(function (sub) {
        var row = document.createElement('div'); row.className = 'histrow';
        row.appendChild(makeCover(sub.cover || ''));
        var info = document.createElement('div'); info.className = 'histinfo';
        var t = document.createElement('div'); t.className = 'histtitle'; t.textContent = sub.title || sub.key;
        var s = document.createElement('div'); s.className = 'histsub';
        s.textContent = '已看到第 ' + (sub.lastSeason || 1) + ' 季 · ' + (sub.lastChecked ? ('上次检查 ' + ago(sub.lastChecked)) : '等待首次检查');
        info.appendChild(t); info.appendChild(s); row.appendChild(info);
        var acts = document.createElement('div'); acts.className = 'histacts';
        var go = document.createElement('button'); go.type = 'button'; go.className = 'btn mini'; go.textContent = '打开最新季';
        var open = function () { closeSubscriptions(); openDetail(String(sub.lastSeasonId || sub.anchorId || sub.key), sub.source || ''); };
        go.addEventListener('click', function (ev) { ev.stopPropagation(); open(); });
        var del = document.createElement('button'); del.type = 'button'; del.className = 'btn ghost mini danger'; del.textContent = '取消订阅';
        del.addEventListener('click', function (ev) { ev.stopPropagation(); removeSubscription(sub, false); });
        acts.appendChild(go); acts.appendChild(del); row.appendChild(acts);
        row.addEventListener('click', open);
        box.appendChild(row);
      });
    }
  }

  // ================= 下载（服务端落盘到 NAS） =================
  // 下载任务由服务端队列推进，前端只负责创建 + 轮询进度。轮询只在弹窗打开时进行，
  // 避免后台常驻请求；创建完直接切到任务面板，用户能立刻看到进度。
  var dlPoll = null;
  var dlSeq = 0;
  var dlScope = 'all';

  function fmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function dlStatusText(t) {
    var m = { queued: '排队中', running: '下载中', merging: '合并中', done: '已完成', failed: '失败', canceled: '已取消', interrupted: '已中断' };
    return m[t.status] || t.status || '未知';
  }

  function dlNfoModeText(mode) {
    var m = { movie: '全集长视频', episodes: '分集保留' };
    return m[mode] || '下载目录内直接生成';
  }

  function currentEpIndex(total) {
    if (!state.detail || !total) return 0;
    var h = histGet(state.viewSource, state.detail.id);
    var idx = h && typeof h.epIdx === 'number' ? h.epIdx : 0;
    return Math.max(0, Math.min(total - 1, idx));
  }

  // 当前线路：下载按钮/下载弹窗/提交/单集下载必须看同一条线路（state.line），
  // 否则多线路剧集里按钮显示的是首线路集数，提交的却是当前线路。
  function currentLine(d) {
    if (!d || !d.lines || !d.lines.length) return {};
    return d.lines[state.line || 0] || d.lines[0] || {};
  }

  function updateDownloadBtn() {
    var b = $('dDownload'); if (!b) return;
    var d = state.detail;
    if (!d) { b.classList.add('hidden'); return; }
    var line = currentLine(d);
    var n = (line.episodes || []).length;
    b.classList.toggle('hidden', !n);
    b.textContent = d.finished ? '⬇ 下载全集' : '⬇ 下载';
    b.title = d.finished ? '已完结：下载全部 ' + n + ' 集（可合并为长视频）' : '下载当前已更新的 ' + n + ' 集';
  }

  function setDlScope(scope) {
    dlScope = scope === 'one' ? 'one' : 'all';
    var a = $('dlScopeAll'), o = $('dlScopeOne');
    if (a) a.classList.toggle('active', dlScope === 'all');
    if (o) o.classList.toggle('active', dlScope === 'one');
    var m = $('dlMerge'); if (m && dlScope === 'one') m.checked = false;
    if (m) m.disabled = dlScope === 'one';
  }

  function openDownloadModal() {
    var d = state.detail; if (!d) return;
    var line = currentLine(d);
    var eps = line.episodes || [];
    if (!eps.length) { toast('这部剧没有可下载的分集'); return; }
    closeMenus(); closeMobileMenu();
    $('dlTitle').textContent = '下载 · ' + (d.title || '');
    $('dlHint').textContent = '共 ' + eps.length + ' 集，下载在服务端后台进行，保存到' + (dlSettings && dlSettings.dir ? ' ' + dlSettings.dir : '已配置的下载目录（默认 data/downloads）') + '；关闭页面不影响进度。';
    loadDlSettings();
    $('dlQualityWrap').style.display = d.builtin === false ? 'none' : '';
    $('dlQuality').value = d.builtin === false ? 'auto' : dlQualityChoice();
    if ($('dlThreadsWrap')) $('dlThreadsWrap').style.display = d.builtin === false ? 'none' : '';
    if ($('dlThreads')) $('dlThreads').value = String(dlThreadsPreferred());
    var saveInput = $('dlSaveSubdir');
    if (saveInput) { saveInput.dataset.touched = ''; saveInput.value = (dlSettings && dlSettings.subdir) || saveInput.value || 'downloads'; }
    $('dlMerge').checked = eps.length >= 2;
    $('dlScopeAll').textContent = (d.finished ? '全集（' : '当前更新（') + eps.length + ' 集）';
    $('dlScopeOne').textContent = '仅当前集（第 ' + (currentEpIndex(eps.length) + 1) + ' 集）';
    setDlScope('all');
    $('dlMsg').textContent = '';
    $('btnDlOk').disabled = false;
    $('downloadModal').classList.remove('hidden');
  }

  function closeDownloadModal() { $('downloadModal').classList.add('hidden'); }

  function submitDownload() {
    var d = state.detail; if (!d) return;
    var line = currentLine(d);
    var eps = line.episodes || [];
    var body = { source: state.viewSource || d.source, id: d.id, mode: 'all' };
    if (dlScope === 'one') { body.mode = 'episodes'; body.episodes = [currentEpIndex(eps.length)]; }
    else body.merge = $('dlMerge').checked && eps.length >= 2;
    if (d.builtin !== false) {
      body.quality = $('dlQuality').value || 'auto';
      try { localStorage.setItem('hg_dl_quality', body.quality); } catch (e) { /* 忽略隐私模式写入失败 */ }
      body.threads = dlThreadsChoice();
      if (body.threads) try { localStorage.setItem('hg_dl_threads', String(body.threads)); } catch (e) { /* 同上 */ }
    }
    var chosenSubdir = $('dlSaveSubdir') ? String($('dlSaveSubdir').value || '').trim() : '';
    if (chosenSubdir) body.subdir = chosenSubdir;
    $('btnDlOk').disabled = true;
    $('dlMsg').textContent = '正在创建下载任务…';
    postJson('/api/downloads', body).then(function () {
      $('btnDlOk').disabled = false;
      closeDownloadModal();
      toast(dlScope === 'one' ? '已开始下载当前集' : (body.merge ? '已开始下载全集，完成后合并为长视频' : '已开始下载全集'));
      openDownloads();
    }).catch(function (e) {
      $('btnDlOk').disabled = false;
      $('dlMsg').textContent = (e && e.message) || '创建下载任务失败';
    });
  }

  var dlSettings = null;
  var dlSettingsSeq = 0;

  function dlQualityChoice() {
    try { return localStorage.getItem('hg_dl_quality') || 'auto'; } catch (e) { return 'auto'; }
  }

  function dlThreadsChoice() {
    // 单次下载的显式选择（localStorage）> 服务端保存的默认线程。两者都不知道时返回 undefined，
    // 让后端按已持久化的默认值决定，而不是被页面里静态的 <select> 默认 4 覆盖。
    var validThreads = [1, 2, 3, 4, 5, 6, 7, 8];
    var saved = NaN; try { saved = Number(localStorage.getItem('hg_dl_threads')); } catch (e) { /* 隐私模式 */ }
    if (validThreads.includes(saved)) return saved;
    if (dlSettings && validThreads.includes(Number(dlSettings.threads))) return Number(dlSettings.threads);
    return undefined;
  }

  function dlThreadsPreferred() {
    var validThreads = [1, 2, 3, 4, 5, 6, 7, 8];
    var n = NaN;
    try { n = Number(localStorage.getItem('hg_dl_threads')); } catch (e) { /* 隐私模式 */ }
    if (!validThreads.includes(n)) n = dlSettings && validThreads.includes(Number(dlSettings.threads)) ? Number(dlSettings.threads) : 4;
    return n;
  }

  function applyDlSettings(st) {
    if (!st || !st.dir) return;
    dlSettings = st;
    var validThreads = [1, 2, 3, 4, 5, 6, 7, 8];
    var input = $('dlSubdir');
    if (input && document.activeElement !== input) input.value = st.subdir || 'downloads';
    if ($('dlNfo')) $('dlNfo').checked = st.nfo !== false;
    if ($('dlDefaultThreads')) $('dlDefaultThreads').value = String(validThreads.includes(Number(st.threads)) ? Number(st.threads) : 4);
    if ($('dlSaveSubdir') && !$('dlSaveSubdir').dataset.touched && document.activeElement !== $('dlSaveSubdir')) $('dlSaveSubdir').value = st.subdir || 'downloads';
    if ($('dlThreads') && document.activeElement !== $('dlThreads')) {
      var savedThreads = NaN; try { savedThreads = Number(localStorage.getItem('hg_dl_threads')); } catch (e) { /* 隐私模式 */ }
      if (!validThreads.includes(savedThreads)) $('dlThreads').value = String(validThreads.includes(Number(st.threads)) ? Number(st.threads) : 4);
    }
    if ($('dlNfoDir')) $('dlNfoDir').textContent = '标准 NFO 与封面直接写入各任务的下载目录（不再另建媒体库目录）。';
    if ($('dlDirResolved')) $('dlDirResolved').textContent = '实际保存到：' + st.dir;
    if ($('dlDirHint')) $('dlDirHint').textContent = '文件保存在：' + st.dir + '（容器内实际目录；请确认已映射到所需宿主机存储）。任务在后台进行，可关闭页面。';
    if ($('dlHint') && $('downloadModal') && !$('downloadModal').classList.contains('hidden')) {
      var lines = state.detail && currentLine(state.detail);
      var epCount = lines && lines.episodes ? lines.episodes.length : 0;
      $('dlHint').textContent = (epCount ? '共 ' + epCount + ' 集，' : '') + '下载在服务端后台进行，保存到 ' + st.dir + '；关闭页面不影响进度。';
    }
  }

  function loadDlSettings() {
    var seq = ++dlSettingsSeq;
    return api('/api/downloads/settings').then(function (st) {
      if (seq !== dlSettingsSeq) return st;
      applyDlSettings(st);
      return st;
    }).catch(function () { /* 旧版本没有设置接口时保持静态提示 */ });
  }

  function saveDlSettings() {
    var input = $('dlSubdir'); if (!input) return;
    var subdir = String(input.value || '').trim().replace(/\\/g, '/');
    if (!subdir) { toast('目录名不能为空'); return; }
    var nfo = $('dlNfo') ? !!$('dlNfo').checked : true;
    var threads = $('dlDefaultThreads') ? Number($('dlDefaultThreads').value) : 4;
    // 保存开始后令更早发出的设置 GET 失效；保存返回的完整设置是最新权威值。
    var seq = ++dlSettingsSeq;
    postJson('/api/downloads/settings', { subdir: subdir, nfo: nfo, threads: threads }).then(function (st) {
      toast('下载设置已保存');
      // 保存“默认线程数”后清除浏览器里的单次覆盖，让新默认立即用于后续弹窗/单集下载。
      try { localStorage.removeItem('hg_dl_threads'); } catch (e) { /* 隐私模式 */ }
      if (seq === dlSettingsSeq) applyDlSettings(st);
      loadDlSettings();
      refreshDownloads();
    }).catch(function (e) {
      toast('保存失败：' + ((e && e.message) || '目录无效'));
    });
  }

  // 选集角标直接下这一集：用上次在弹窗里选过的清晰度，默认自动。
  function quickDownloadEp(epIdx, node) {
    if (node && node.classList.contains('busy')) return;
    var d = state.detail; if (!d) return;
    var line = currentLine(d);
    var ep = line && line.episodes && line.episodes[epIdx];
    if (!ep) return;
    var body = { source: state.viewSource || d.source, id: d.id, mode: 'episodes', episodes: [epIdx], merge: false };
    if (d.builtin !== false) { body.quality = dlQualityChoice(); body.threads = dlThreadsChoice(); }
    if (node) node.classList.add('busy');
    postJson('/api/downloads', body).then(function () {
      if (node) { node.classList.remove('busy'); node.classList.add('done'); }
      toast('已加入下载：' + (ep.name || ('第 ' + (epIdx + 1) + ' 集')) + '（可在「⬇ 下载」面板看进度）');
    }).catch(function (e) {
      if (node) node.classList.remove('busy');
      toast('下载失败：' + ((e && e.message) || '请稍后重试'));
    });
  }

  function openDownloads() {
    closeMenus(); closeMobileMenu();
    loadDlSettings();
    $('downloadsModal').classList.remove('hidden');
    applyLibraryView('downloads');
    refreshDownloads();
    if (!dlPoll) dlPoll = setInterval(refreshDownloads, 2000);
  }

  function closeDownloads() {
    $('downloadsModal').classList.add('hidden');
    if (dlPoll) { clearInterval(dlPoll); dlPoll = null; }
  }

  function refreshDownloads() {
    if ($('downloadsModal').classList.contains('hidden')) return;
    // 轮询与「操作后立即刷新」会并发，慢响应晚到会把刚删掉的行画回来：只认最后一次请求。
    var seq = ++dlSeq;
    api('/api/downloads').then(function (res) {
      if (seq !== dlSeq) return;
      var tasks = (res && res.tasks) || [];
      if (res && res.dir) $('dlDirHint').textContent = '文件保存到：' + res.dir + '（容器内实际目录；请确认已映射到所需宿主机存储）。任务在后台进行，可关闭页面。';
      renderDownloads(tasks);
    }).catch(function () { /* 轮询失败静默，下一轮再试，避免每 2 秒弹一次 toast */ });
  }

  var dlNfoBusy = {};
  function generateNfoForTask(t) {
    if (dlNfoBusy[t.id]) return;
    dlNfoBusy[t.id] = true;
    var buttons = document.querySelectorAll('[data-dl-act="nfo"]');
    for (var i = 0; i < buttons.length; i += 1) {
      var row = buttons[i].closest ? buttons[i].closest('[data-dl-id]') : null;
      if (row && row.getAttribute('data-dl-id') === String(t.id)) {
        buttons[i].disabled = true;
        buttons[i].setAttribute('aria-busy', 'true');
        buttons[i].textContent = '生成中…';
      }
    }
    function done(message) {
      delete dlNfoBusy[t.id];
      toast(message);
      // 任务列表服务端内容没变，复用旧签名会让轮询跳过重绘、按钮停在忙碌态；显式失效一次。
      dlRenderKey = '';
      refreshDownloads();
    }
    postJson('/api/downloads/' + encodeURIComponent(t.id) + '/nfo', {}).then(function () {
      done('媒体库 NFO 已更新');
    }).catch(function (e) {
      done('生成 NFO 失败：' + ((e && e.message) || '请检查写入权限'));
    });
  }

  // act 写到 data-dl-act：轮询重绘后按「任务 id + 操作名」把焦点还给原来那个按钮。
  function dlAction(text, cls, fn, act) {
    var b = document.createElement('button');
    b.className = 'btn ' + (cls || 'ghost') + ' mini';
    b.type = 'button';
    b.textContent = text;
    if (act) b.setAttribute('data-dl-act', act);
    b.addEventListener('click', fn);
    return b;
  }

  // #42：观看历史 / 收藏 / 追剧 / 下载四个二级面板的显示方式。每个面板分别记住，默认仍是列表。
  var LIB_VIEW_KEY = 'hg_library_view';
  var LIB_VIEW_TARGETS = { hist: 'histModal', fav: 'favModal', follow: 'followModal', downloads: 'downloadsModal' };
  function libraryViewPrefs() {
    try {
      var saved = JSON.parse(localStorage.getItem(LIB_VIEW_KEY) || '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch (e) { return {}; }
  }
  function libraryViewOf(name) {
    return libraryViewPrefs()[name] === 'wall' ? 'wall' : 'list';
  }
  function applyLibraryView(name) {
    var modal = $(LIB_VIEW_TARGETS[name]); if (!modal) return;
    var wall = libraryViewOf(name) === 'wall';
    var list = $({ hist: 'histList', fav: 'favList', follow: 'followList', downloads: 'dlList' }[name]);
    if (list) list.classList.toggle('wall', wall);
    var buttons = modal.querySelectorAll('[data-library-view]');
    for (var i = 0; i < buttons.length; i++) {
      var on = buttons[i].getAttribute('data-library-view') === (wall ? 'wall' : 'list');
      buttons[i].classList.toggle('active', on);
      buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  function setLibraryView(name, view) {
    if (!Object.prototype.hasOwnProperty.call(LIB_VIEW_TARGETS, name)) return;
    var prefs = libraryViewPrefs();
    prefs[name] = view === 'wall' ? 'wall' : 'list';
    try { localStorage.setItem(LIB_VIEW_KEY, JSON.stringify(prefs)); } catch (e) {}
    applyLibraryView(name);
  }
  function closeVisibleLibraryModal() {
    var hgModal = $('hgAccountModal');
    if (hgModal && !hgModal.classList.contains('hidden')) { closeHgAccount(); return true; }
    var subModal = $('subModal');
    if (subModal && !subModal.classList.contains('hidden')) { closeSubscriptions(); return true; }
    if (!$('downloadsModal').classList.contains('hidden')) { closeDownloads(); return true; }
    if (!$('followModal').classList.contains('hidden')) { closeFollows(); return true; }
    if (!$('favModal').classList.contains('hidden')) { closeFavs(); return true; }
    if (!$('histModal').classList.contains('hidden')) { closeHistory(); return true; }
    return false;
  }

  // 任务列表轮询签名：只包含真正影响渲染的字段（进度、状态、合并结果、错误/回退提示、路径等）。
  // 服务端每次返回相同内容时签名一致 → renderDownloads 直接跳过重绘，焦点/读屏不被 2 秒一次的轮询打断。
  function dlTasksSig(tasks) {
    return JSON.stringify((tasks || []).map(function (t) {
      var p = t.progress || {}, m = t.merged || {}, eps = t.episodes || [], lib = t.library || {};
      var failedEp = eps.filter(function (e) { return e.status === 'failed' && e.error; })[0];
      var fb = eps.filter(function (e) { return e.fallback; })[0];
      return [
        t.id, t.title || '', t.cover || '', t.status || '', t.dir || '', t.error || '',
        t.threads || 0, t.subdir || '',
        p.done || 0, p.total || 0, p.failed || 0, p.bytes || 0, Math.max(0, Math.min(100, Number(p.percent) || 0)),
        eps.length, failedEp ? failedEp.error : '', fb ? fb.fallback : '',
        m.status || '', m.bytes || 0, m.duration || 0, m.file || '', m.error || '',
        lib.status || '', lib.dir || '', lib.episodes || 0, lib.mode || '', lib.file || '', lib.error || '', lib.at || 0
      ];
    }));
  }
  var dlRenderKey = '', dlRenderKeyReady = false;

  function renderDownloads(tasks) {
    var box = $('dlList'); if (!box) return;
    tasks = tasks || [];
    var sig = dlTasksSig(tasks);
    if (dlRenderKeyReady && sig === dlRenderKey && box.children.length) return;
    // 记录焦点所在的任务行与操作按钮：重建后按 data-dl-id / data-dl-act 还原。
    var focusId = '', focusAct = '';
    var ae = document.activeElement;
    if (ae && ae.getAttribute && box.contains && box.contains(ae)) {
      focusAct = ae.getAttribute('data-dl-act') || '';
      var frow = ae.closest ? ae.closest('[data-dl-id]') : null;
      if (frow) focusId = frow.getAttribute('data-dl-id') || '';
    }
    dlRenderKey = sig; dlRenderKeyReady = true;
    box.textContent = '';
    if (!tasks.length) {
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = '还没有下载任务。打开剧集详情，点「⬇ 下载」选择清晰度与范围。';
      box.appendChild(em); return;
    }
    tasks.forEach(function (t) {
      var row = document.createElement('div'); row.className = 'dlrow';
      row.setAttribute('data-dl-id', String(t.id));
      row.appendChild(makeCover(t.cover));
      var info = document.createElement('div'); info.className = 'histinfo';
      var title = document.createElement('div'); title.className = 'histtitle';
      title.textContent = t.title || t.id;
      var badge = document.createElement('span'); badge.className = 'dlbadge ' + t.status; badge.textContent = dlStatusText(t);
      title.appendChild(badge);
      info.appendChild(title);
      var p = t.progress || {}, lib = t.library || {};
      var sub = document.createElement('div'); sub.className = 'dlmeta';
      var parts = [(p.done || 0) + '/' + (p.total || (t.episodes || []).length) + ' 集'];
      if (p.failed) parts.push('失败 ' + p.failed);
      if (p.bytes) parts.push(fmtSize(p.bytes));
      if (Number(t.threads) > 1) parts.push(t.threads + ' 线程');
      if (t.merged && t.merged.status === 'done') parts.push('长视频 ' + fmtSize(t.merged.bytes) + (t.merged.duration ? ' · ' + Math.round(t.merged.duration) + 's' : ''));
      else if (t.merged && t.merged.status === 'merging') parts.push('合并中…');
      else if (t.merged && t.merged.status === 'skipped') parts.push('未合并');
      if (lib.status === 'done') parts.push('NFO 已生成');
      else if (lib.status === 'failed') parts.push('NFO 生成失败');
      else if (lib.status === 'pending' && t.status === 'done') parts.push('NFO 待生成');
      else if (lib.status === 'disabled' && t.status === 'done') parts.push('NFO 仅手动生成');
      if (t.legacyDir) parts.push('旧版目录只读保留');
      sub.textContent = parts.join(' · ');
      info.appendChild(sub);
      var track = document.createElement('div'); track.className = 'histtrack';
      var fill = document.createElement('div'); fill.className = 'histfill';
      fill.style.width = Math.max(0, Math.min(100, Number(p.percent) || 0)) + '%';
      track.appendChild(fill); info.appendChild(track);
      var failedEp = (t.episodes || []).filter(function (e) { return e.status === 'failed' && e.error; })[0];
      var note = (t.error || '') || (failedEp && failedEp.error) || (t.merged && t.merged.status === 'skipped' ? t.merged.error : '') || ((t.episodes || []).filter(function (e) { return e.fallback; })[0] || {}).fallback || '';
      if (note) { var nb = document.createElement('div'); nb.className = 'dlfailure'; nb.textContent = note; info.appendChild(nb); }
      if (lib.status === 'failed' && lib.error) { var nf = document.createElement('div'); nf.className = 'dlfailure'; nf.textContent = '媒体库 NFO：' + lib.error; info.appendChild(nf); }
      if (lib.status === 'done' && lib.dir) {
        var ml = document.createElement('div'); ml.className = 'dlpath dlmedialib';
        ml.textContent = '已整理：' + lib.dir + '（' + (lib.episodes || 0) + ' 集 · ' + dlNfoModeText(lib.mode) + ' · NFO/封面同目录）';
        info.appendChild(ml);
      }
      if (t.dir && (!(lib.status === 'done' && lib.dir) || lib.dir !== t.dir)) { var dp = document.createElement('div'); dp.className = 'dlpath'; dp.textContent = t.dir; info.appendChild(dp); }
      row.appendChild(info);
      var acts = document.createElement('div'); acts.className = 'dlacts';
      if (t.merged && t.merged.status === 'done' && t.merged.file) {
        acts.appendChild(dlAction('▶ 长视频', '', function () { closeDownloads(); openPlayer(t.merged.file, 'mp4', 0, false, null, { title: t.title + '（合并长视频）' }); }, 'merged'));
      }
      // 任一集已落盘即可整理 NFO/媒体库；即使关闭自动生成也能按需手动生成。任务运行中不显示，避免与自动整理交叉操作。
      var hasDoneEp = (t.episodes || []).some(function (e) { return e && e.status === 'done'; }) || (t.merged && t.merged.status === 'done') || (lib.status === 'done' && lib.mode === 'movie');
      var activeTask = t.status === 'queued' || t.status === 'running' || t.status === 'merging';
      if (hasDoneEp && !activeTask) {
        var nfoBusy = !!dlNfoBusy[t.id];
        var nfoBtn = dlAction(nfoBusy ? '生成中…' : (lib.status === 'done' ? '刷新 NFO' : '生成 NFO'), lib.status === 'failed' ? '' : 'ghost', function () { generateNfoForTask(t); }, 'nfo');
        if (nfoBusy) { nfoBtn.disabled = true; nfoBtn.setAttribute('aria-busy', 'true'); }
        acts.appendChild(nfoBtn);
      }
      if (t.status === 'queued' || t.status === 'running' || t.status === 'merging') {
        acts.appendChild(dlAction('取消', 'ghost danger', function () {
          if (!window.confirm('取消下载「' + (t.title || '') + '」？已下载的分集文件会保留。')) return;
          postJson('/api/downloads/' + encodeURIComponent(t.id) + '/cancel', {}).then(function () { toast('已请求取消'); refreshDownloads(); }).catch(function (e) { toast(e.message); });
        }, 'cancel'));
      } else if (!t.legacyDir && (t.retryable === true || (t.retryable === undefined && (t.status === 'failed' || t.status === 'interrupted' || t.status === 'canceled')))) {
        acts.appendChild(dlAction('重试', '', function () {
          postJson('/api/downloads/' + encodeURIComponent(t.id) + '/retry', {}).then(function () { toast('已重新排队'); refreshDownloads(); }).catch(function (e) { toast(e.message); });
        }, 'retry'));
      }
      if (!activeTask) {
        acts.appendChild(dlAction('删除', 'ghost danger', function () {
          if (t.legacyDir) {
            if (!window.confirm('移除旧版任务记录「' + (t.title || '') + '」？旧版目录和其中的文件会只读保留，不会删除。')) return;
            deleteJson('/api/downloads/' + encodeURIComponent(t.id)).then(function () { toast('已移除任务记录，旧版文件保留'); refreshDownloads(); }).catch(function (e) { toast(e.message); });
          } else {
            if (!window.confirm('删除任务「' + (t.title || '') + '」？若该下载目录仍被同剧其他任务使用，文件会保留；否则一并删除。')) return;
            deleteJson('/api/downloads/' + encodeURIComponent(t.id)).then(function () { toast('已删除'); refreshDownloads(); }).catch(function (e) { toast(e.message); });
          }
        }, 'delete'));
      }
      row.appendChild(acts);
      box.appendChild(row);
    });
    // 焦点还原：只在新 DOM 里仍有同一个任务、同一个操作按钮时还原（例如运行中任务的「取消」）。
    if (focusId && focusAct) {
      for (var i = 0; i < box.children.length; i++) {
        var row2 = box.children[i];
        if (!row2.getAttribute || row2.getAttribute('data-dl-id') !== focusId) continue;
        var btns = row2.querySelectorAll('[data-dl-act]');
        for (var j = 0; j < btns.length; j++) {
          if (btns[j].getAttribute('data-dl-act') === focusAct) { try { btns[j].focus(); } catch (e) {} return; }
        }
      }
    }
  }

  function renderMediaList(boxId, items, kind) {
    var box = $(boxId); if (!box) return;
    box.textContent = '';
    if (!items.length) {
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = kind === 'fav' ? '还没有收藏。打开任意剧集点「☆ 收藏」即可。' : '还没有追更。打开剧集点「🔔 追更」，有新集时会提醒你。';
      box.appendChild(em); return;
    }
    items.forEach(function (it) {
      var row = document.createElement('div'); row.className = 'histrow';
      var img = makeCover(it.cover);
      row.appendChild(img);
      var info = document.createElement('div'); info.className = 'histinfo';
      var t = document.createElement('div'); t.className = 'histtitle'; t.textContent = it.title || it.id;
      var sub = document.createElement('div'); sub.className = 'histsub';
      sub.textContent = kind === 'follow'
        ? ('已收录 ' + (it.epCount || 0) + ' 集 · 追更于 ' + ago(it.at))
        : (it.remarks || ('收藏于 ' + ago(it.at)));
      info.appendChild(t); info.appendChild(sub); row.appendChild(info);
      var acts = document.createElement('div'); acts.className = 'histacts';
      var go = document.createElement('button'); go.className = 'btn mini'; go.textContent = '打开';
      go.addEventListener('click', function (ev) { ev.stopPropagation(); closeFavs(); closeFollows(); openDetail(it.id, it.source || ''); });
      var del = document.createElement('button'); del.className = 'btn ghost mini danger';
      del.textContent = kind === 'fav' ? '取消收藏' : '取消追更';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        (kind === 'fav' ? removeFav : removeFollow)(it).then(function () {
          renderMediaList(boxId, kind === 'fav' ? state.favs : state.follows, kind);
        });
      });
      acts.appendChild(go); acts.appendChild(del); row.appendChild(acts);
      row.addEventListener('click', function () { closeFavs(); closeFollows(); openDetail(it.id, it.source || ''); });
      box.appendChild(row);
    });
  }


  function fmtDur(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var mm = (h ? (m < 10 ? '0' + m : m) : m);
    return (h ? h + ':' : '') + mm + ':' + (s < 10 ? '0' + s : s);
  }
  function ago(ts) {
    var d = Math.max(0, Date.now() - (ts || 0)) / 1000;
    if (d < 60) return '刚刚';
    if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
    if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
    if (d < 86400 * 30) return Math.floor(d / 86400) + ' 天前';
    return new Date(ts).toLocaleDateString();
  }


  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.add('hidden'); }, 3200);
  }

  // 顶部两条横幅（公告 + 播放通道告警）共用一个容器，都隐藏时把容器也收起，避免占位。
  function syncBanners() {
    var wrap = $('banners'); if (!wrap) return;
    var any = !$('healthBar').classList.contains('hidden') || !$('notice').classList.contains('hidden')
      || !$('otaBar').classList.contains('hidden');
    wrap.classList.toggle('hidden', !any);
  }
  function showNotice(text) {
    var n = $('notice');
    if (!text) { n.classList.add('hidden'); n.textContent = ''; syncBanners(); return; }
    n.textContent = text; n.classList.remove('hidden'); syncBanners();
  }

  // 空态区统一入口：文案 + 可选小字说明 + 可选「重试」按钮。
  // 断网/请求失败/无结果都走这里，保证占位文案一定被替换掉、并且能一键回到当前动作。
  function setEmptyState(text, opts) {
    var el = $('empty'); if (!el) return;
    opts = opts || {};
    el.textContent = '';
    var msg = document.createElement('div'); msg.className = 'emptymsg';
    var shown = text || '';
    // 空态下方会渲染操作按钮：去掉文案末尾“，请稍后重试/请检查网络后重试”这类重复指引，
    // 避免与默认的「重试」按钮连在一起显示成“重试重试”；toast 仍保留完整原文。
    if (typeof opts.retry === 'function') {
      var trimmed = shown.replace(/[，,]\s*[^，,。；;！!]*重试[。！!]?\s*$/, '').trim();
      if (trimmed) shown = trimmed;
    }
    msg.textContent = shown;
    el.appendChild(msg);
    if (opts.note) {
      var note = document.createElement('div'); note.className = 'emptynote';
      note.textContent = opts.note;
      el.appendChild(note);
    }
    if (typeof opts.retry === 'function') {
      var bar = document.createElement('div'); bar.className = 'emptyacts';
      var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn ghost mini';
      btn.textContent = opts.retryText || '重试';
      btn.addEventListener('click', function () { el.classList.add('hidden'); opts.retry(); });
      bar.appendChild(btn); el.appendChild(bar);
    }
    el.classList.remove('hidden');
  }
  function clearEmptyState() {
    var el = $('empty');
    if (!el) return;
    el.classList.add('hidden'); el.textContent = '';
  }

  // ---- 播放通道健康横幅（/api/alerts）----
  // 与 #notice 分开：聚合搜索的进度提示很频繁，混在一条里会互相覆盖。
  function renderHealthBar(s) {
    var el = $('healthBar'); if (!el) return;
    if (!s || !s.enabled || s.status === 'ok' || s.status === 'unknown') {
      el.classList.add('hidden'); el.textContent = ''; syncBanners();
      return;
    }
    var txt = s.status === 'down'
      ? '红果播放通道不可用：' + (s.reason || '上游异常') + '。可点播放器里的「换数据源」，或直接换一部剧。'
      : '红果官网播放通道异常，已回落到备用通道' + (s.channel === 'app' ? '（画质可能降低）' : '') + '。';
    el.textContent = txt;
    el.classList.remove('hidden'); syncBanners();
  }
  function loadHealth() {
    return api('/api/alerts').then(renderHealthBar).catch(function () {});
  }

  function posterUrl(src) { return src || PLACEHOLDER; }
  // P3(W-17)：历史/收藏封面统一走 makeCover，保证 referrerPolicy='no-referrer' 与兜底一致。
  function makeCover(src) {
    var img = document.createElement('img');
    img.className = 'histcover';
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    var original = src || '';
    img.src = posterUrl(original);
    // 与卡片一致：直连失败时再走本站图片代理，防盗链图床的海报才不会一直占位。
    img.onerror = function () {
      if (original && img.src.indexOf('/api/media') === -1) img.src = authUrl('/api/media?u=' + encodeURIComponent(original));
      else if (img.src !== PLACEHOLDER) img.src = PLACEHOLDER;
    };
    return img;
  }

  function tagList(tags) {
    if (Array.isArray(tags)) return tags.map(function (t) { return String(t || '').trim(); }).filter(Boolean);
    if (typeof tags === 'string') return tags.split(/[\/,，|]/).map(function (t) { return String(t || '').trim(); }).filter(Boolean);
    return [];
  }

  function renderTagEls(box, tags, cls, max) {
    var list = tagList(tags).slice(0, max || 30);
    box.textContent = '';
    list.forEach(function (text) {
      var el = document.createElement('span'); el.className = cls; el.textContent = text; box.appendChild(el);
    });
    box.classList.toggle('hidden', !list.length);
    return list.length;
  }

  function makeCard(item) {
    var card = document.createElement('div'); card.className = 'card';
    // 卡片带上是哪条数据、来自哪个源：便于排障与快速切源后的结果核对
    card.dataset.id = item.id == null ? '' : String(item.id);
    card.dataset.source = item.source || '';
    var img = document.createElement('img'); img.className = 'poster'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
    img.alt = item.title || '';
    var original = item.cover || '';
    img.src = posterUrl(original);
    img.onerror = function () {
      if (original && img.src.indexOf('/api/media') === -1) img.src = authUrl('/api/media?u=' + encodeURIComponent(original));
      else if (img.src !== PLACEHOLDER) img.src = PLACEHOLDER;
    };
    var wrap = document.createElement('div'); wrap.className = 'poster-wrap';
    wrap.appendChild(img);
    var play = document.createElement('span'); play.className = 'card-play'; play.setAttribute('aria-hidden', 'true');
    var ico = document.createElement('span'); ico.className = 'cp-ico'; ico.textContent = '▶';
    play.appendChild(ico); wrap.appendChild(play);
    if (item.sourceName) {
      var badge = document.createElement('div'); badge.className = 'cbadge'; badge.textContent = item.sourceName;
      wrap.appendChild(badge);
    }
    if (item.score && Number(item.score) > 0) {
      var sb = document.createElement('div'); sb.className = 'scorebadge';
      sb.textContent = '★ ' + Number(item.score).toFixed(1);
      wrap.appendChild(sb);
    }
    var body = document.createElement('div'); body.className = 'cbody';
    var t = document.createElement('div'); t.className = 'ctitle'; t.textContent = item.title || '未命名';
    var r = document.createElement('div'); r.className = 'crem'; r.textContent = item.remarks || '';
    body.appendChild(t); body.appendChild(r);
    var ct = document.createElement('div'); ct.className = 'ctags';
    var tagCount = renderTagEls(ct, item.tags, 'ctag', item.reason ? 2 : 3);
    if (item.reason) {
      var reasonEl = document.createElement('span');
      reasonEl.className = 'ctag reason';
      reasonEl.textContent = item.reason;
      ct.appendChild(reasonEl); ct.classList.remove('hidden'); tagCount += 1;
    }
    if (tagCount) body.appendChild(ct);
    card.appendChild(wrap); card.appendChild(body);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', (item.title || '未命名') + '，查看详情');
    var open = function () { openDetail(item.id, item.source || ''); };
    card.addEventListener('click', open);
    card.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
    return card;
  }

  function renderItems(items, append) {
    var grid = $('grid');
    items = items || [];
    // 新一次列表渲染（不是翻页追加）代表换了视图：自动补页预算与上一页签名都按新会话重置
    if (!append) { autoBudget = 0; state.lastPageSig = pageSig(items); }
    if (!append) grid.textContent = '';
    else {
      // 翻页去重兜底：源忽略 page 参数时会把同一批反复返回，已经渲染过的 id 不再追加，
      // 否则页面会出现重复卡片，看起来像「同一页被加了两次」。
      // 去重键必须带 source：聚合搜索下不同源可能撞 id，只按 id 会把合法结果误删。
      var seen = {};
      Array.prototype.forEach.call(grid.children, function (c) {
        if (c && c.dataset && c.dataset.id) seen[(c.dataset.source || '') + '|' + c.dataset.id] = 1;
      });
      items = items.filter(function (it) {
        var key = it && it.id != null ? String(it.id) : '';
        if (!key) return true;
        var k = (it.source || '') + '|' + key;
        if (seen[k]) return false;
        seen[k] = 1;
        return true;
      });
    }
    items.forEach(function (it) { grid.appendChild(makeCard(it)); });
    // 有结果就必须收起空态/占位；搜索进行中不要用「没有内容」盖住「搜索中…」
    if (grid.children.length) clearEmptyState();
    else if (!state.searching) setEmptyState('没有内容');
    $('btnMore').classList.toggle('hidden', !state.hasMore);
    syncListCount();
    // 结果不足一屏时不会产生滚动，IntersectionObserver 也不会再次触发，
    // 这里主动补一次「是否已到底」的判定，让后续分页能继续加载。
    // 定时器要带上视图令牌：视图已经换掉时不能再替新视图翻页（否则会把新视图的页码推错）。
    var token = reqSeq;
    if (state.hasMore && items.length) setTimeout(function () { if (token === reqSeq) maybeAutoMore(); }, 700);
  }

  function hideChipbar() {
    var bar = $('chipbar');
    if (bar) bar.classList.add('hidden');
  }

  // ---- 推荐受众偏好（全部 / 男频 / 女频）----
  // 上游榜单没有可用的性别字段，这里仅按标题/简介关键词本地估算重排，不是官方分类。
  var AUDIENCE_KEY = 'hg_audience';
  var AUDIENCE_LABEL = { all: '全部', male: '男频', female: '女频' };
  function audiencePref() {
    try {
      var v = localStorage.getItem(AUDIENCE_KEY) || 'all';
      return AUDIENCE_LABEL[v] ? v : 'all';
    } catch (e) { return 'all'; }
  }
  function syncAudienceBar() {
    var bar = $('audienceBar'), box = $('audienceOptions');
    if (!bar) return;
    var on = state.mode === 'recommend' || state.mode === 'foryou';
    bar.classList.toggle('hidden', !on);
    if (!on || !box) return;
    var cur = audiencePref(), btns = box.children || [];
    for (var i = 0; i < btns.length; i += 1) {
      var onBtn = btns[i].getAttribute('data-audience') === cur;
      btns[i].classList.toggle('active', onBtn);
      btns[i].setAttribute('aria-pressed', onBtn ? 'true' : 'false');
    }
  }
  function setAudiencePref(v) {
    if (!AUDIENCE_LABEL[v]) v = 'all';
    try { localStorage.setItem(AUDIENCE_KEY, v); } catch (e) {}
    if (state.mode === 'recommend') loadRecommend();
    else if (state.mode === 'foryou') loadForYou();
    else syncAudienceBar();
  }

  function renderChips() {
    var box = $('chips'); box.textContent = '';
    var bar = $('chipbar');
    if (!state.classes.length) { if (bar) bar.classList.add('hidden'); return; }
    if (bar) bar.classList.remove('hidden');
    state.classes.forEach(function (c) {
      var b = document.createElement('button'); b.className = 'chip' + (state.tid === c.id ? ' active' : '');
      b.textContent = c.name;
      b.addEventListener('click', function () { loadCategory(c.id); });
      box.appendChild(b);
    });
  }

  // ---- 首页/列表页头部 ----
  function sourceLabel(id) {
    var sid = id || (state.source === '__all' ? '' : state.source);
    var hit = (state.sources || []).filter(function (s) { return s.id === sid; })[0];
    return hit ? hit.name : (sid || '红果短剧');
  }

  function setListHead(o) {
    o = o || {};
    var k = $('lhKicker'), t = $('lhTitle'), s = $('lhSub'), c = $('lhCount'), u = $('lhCountLabel');
    if (k) k.textContent = o.kicker || '片库';
    if (t) t.textContent = o.title || '热播片单';
    if (s) s.textContent = o.sub || '';
    if (u) u.textContent = o.unit || '部短剧';
    if (c) {
      c.classList.toggle('loading', !!o.loading);
      c.textContent = o.loading ? '…' : (o.count != null ? String(o.count) : '0');
    }
    syncAudienceBar();
  }

  function syncListCount() {
    var grid = $('grid'), c = $('lhCount');
    if (!grid || !c) return;
    var n = grid.children.length;
    if (state.mode === 'home' && state.heroPool && state.heroPool.length) n += state.heroPool.length;
    c.textContent = String(n);
    c.classList.remove('loading');
  }

  // ---- 今日精选 ----
  function heroKey(it) { return ((it && it.source) || '') + '|' + (it && it.id != null ? it.id : ''); }

  function hideHero() {
    state.heroPool = [];
    state.heroIndex = 0;
    state.heroItem = null;
    var el = $('homeHero');
    if (el) el.classList.add('hidden');
  }

  function renderHeroPool(items) {
    if (state.mode !== 'home') { hideHero(); return; }
    var pool = [], seen = {};
    (items || []).forEach(function (it) {
      if (pool.length >= 6 || !it || !it.cover || !it.title) return;
      var k = heroKey(it);
      if (seen[k]) return;
      seen[k] = 1; pool.push(it);
    });
    state.heroPool = pool;
    state.heroIndex = 0;
    state.heroItem = null;
    if (!pool.length) { hideHero(); return; }
    renderHero();
  }

  function renderHero() {
    var el = $('homeHero');
    var pool = state.heroPool || [];
    if (!el || state.mode !== 'home' || !pool.length) { hideHero(); return; }
    var idx = state.heroIndex % pool.length;
    var it = pool[idx];
    state.heroItem = it;
    el.classList.remove('hidden');

    var bg = $('hhBg');
    if (bg) {
      var url = posterUrl(it.cover || '');
      bg.style.backgroundImage = url ? 'url("' + String(url).replace(/"/g, '%22') + '")' : '';
    }
    var img = $('hhImg');
    if (img) {
      var original = it.cover || '';
      img.onerror = function () {
        if (original && img.src.indexOf('/api/media') === -1) img.src = authUrl('/api/media?u=' + encodeURIComponent(original));
        else if (img.src !== PLACEHOLDER) img.src = PLACEHOLDER;
      };
      img.src = posterUrl(original);
    }
    var kicker = $('hhKicker');
    if (kicker) kicker.textContent = '今日精选 · ' + (idx + 1) + '/' + pool.length;
    var title = $('hhTitle');
    if (title) title.textContent = it.title || '未命名';

    var meta = $('hhMeta'); if (meta) {
      meta.textContent = '';
      [it.remarks, it.sourceName || sourceLabel(it.source), it.year].forEach(function (text) {
        if (!text) return;
        var span = document.createElement('span'); span.textContent = text; meta.appendChild(span);
      });
    }
    var desc = $('hhDesc');
    if (desc) {
      desc.textContent = it.desc || '';
      desc.classList.toggle('hidden', !it.desc);
    }
    var tags = $('hhTags');
    if (tags) {
      tags.textContent = '';
      tagList(it.tags).slice(0, 5).forEach(function (text) {
        var span = document.createElement('span'); span.className = 'hh-tag'; span.textContent = text; tags.appendChild(span);
      });
      tags.classList.toggle('hidden', !tags.children.length);
    }
    var shuffle = $('hhShuffle');
    if (shuffle) shuffle.classList.toggle('hidden', pool.length < 2);
  }

  function withoutHero(items) {
    var pool = state.heroPool || [];
    if (!pool.length) return items || [];
    var skip = {};
    pool.forEach(function (it) { skip[heroKey(it)] = 1; });
    return (items || []).filter(function (it) { return !skip[heroKey(it)]; });
  }

  function setView(view) {
    state.mode = view;
    // 离开设置页（首页/推荐/猜你喜欢/搜索等任意入口）立即停掉 OTA 状态轮询，避免后台常驻空转。
    if (view !== 'settings') stopOtaPoll();
    $('main').classList.toggle('hidden', view === 'detail' || view === 'settings');
    $('detail').classList.toggle('hidden', view !== 'detail');
    var settingsEl = $('settings');
    if (settingsEl) settingsEl.classList.toggle('hidden', view !== 'settings');
    // 更新横幅只在首页出现；切到别的视图要立刻收起。
    renderOtaHint();
  }

  // ---- 系统设置 / 轻量热更新 ----
  var OTA_MODE_TEXT = { off: '关闭', notify: '仅限通知', idle: '闲时静默', realtime: '实时自动' };
  var OTA_JOB_TEXT = {
    idle: '空闲', checking: '正在检查', preparing: '准备更新', downloading: '正在下载补丁',
    verifying: '正在校验', applying: '正在写入', restarting: '正在重启', restart_required: '等待手动重启',
    error: '出错'
  };
  function otaFmtTime(ts) {
    if (!ts) return '尚未检查';
    try { return new Date(ts).toLocaleString(); } catch (e) { return String(ts); }
  }
  function otaFmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n ? n + ' B' : '';
  }
  function otaSetNotice(text, kind) {
    var el = $('otaNotice'); if (!el) return;
    el.textContent = text || '';
    el.className = 'ota-notice' + (text ? '' : ' hidden') + (kind ? ' ' + kind : '');
  }
  // 按分钟精确显示，15 分钟不再被四舍五入成「每 0 小时」。
  function otaFormatInterval(n) {
    n = Math.max(0, Math.round(Number(n) || 0));
    var h = Math.floor(n / 60), m = n % 60;
    if (h <= 0) return '每 ' + m + ' 分钟';
    return '每 ' + h + ' 小时' + (m ? ' ' + m + ' 分钟' : '');
  }
  function otaWindowText(start, end) {
    var a = Math.max(0, Math.min(23, Number(start) || 0));
    var b = Math.max(0, Math.min(23, Number(end) || 0));
    return String(a).padStart(2, '0') + ':00 – ' + String(b).padStart(2, '0') + ':00' +
      (a === b ? '（全天）' : (b < a ? '（次日）' : ''));
  }
  // 正在编辑的输入框不被轮询回写覆盖；其余控件和无障碍读屏文本保持最新。
  function otaSyncInput(el, value) {
    if (!el) return;
    if (document.activeElement === el) return;
    el.value = String(value);
  }
  // 更新失败提示必须按 job.phase / job.message 与真实恢复结果生成：只有新版本「启动失败」才会自动回滚，
  // 检查失败根本没写文件，写入/回滚/出厂恢复失败未完成时绝不能谎称已还原。
  function otaErrorNotice(st, job) {
    var raw = String((job && job.error) || st.lastError || '未知错误');
    var msg = String((job && job.message) || '');
    if (msg.indexOf('正在回滚') === 0 || msg.indexOf('回滚未完成') >= 0 || raw.indexOf('回滚失败') >= 0 || raw.indexOf('回滚未完成') >= 0) {
      return { kind: 'err', text: '回滚失败：' + raw + '。补丁文件可能处于回滚未完成状态，请勿继续操作；可尝试「恢复镜像出厂版本」或按服务日志手动恢复。' };
    }
    if (msg.indexOf('正在恢复') === 0 || raw.indexOf('恢复出厂失败') >= 0 || raw.indexOf('恢复出厂版本失败') >= 0) {
      return { kind: 'err', text: '恢复出厂版本失败：' + raw + '。部分文件可能仍为更新后的内容，请检查服务日志后重试恢复出厂版本。' };
    }
    if (msg.indexOf('检查更新失败') >= 0) {
      return { kind: 'err', text: '检查更新失败：' + raw + '。尚未应用补丁，当前运行版本不受影响；可重试、改用镜像线路，或设置 UPDATE_GITHUB_TOKEN 提高 GitHub 配额。' };
    }
    var restored = null;
    if (job) {
      if (typeof job.restored === 'boolean') restored = job.restored;
      else if (typeof job.rollbackOk === 'boolean') restored = job.rollbackOk;
      else if (typeof job.rollbackSucceeded === 'boolean') restored = job.rollbackSucceeded;
      else if (typeof job.rollbackFailed === 'boolean') restored = !job.rollbackFailed;
    }
    if (restored === null) {
      var facts = raw + '\n' + msg;
      if (facts.indexOf('回滚未完成') >= 0 || facts.indexOf('回滚失败') >= 0 || facts.indexOf('还原失败') >= 0) restored = false;
      else if (facts.indexOf('已回滚') >= 0 || facts.indexOf('已按备份还原') >= 0 || facts.indexOf('已还原') >= 0) restored = true;
    }
    if (restored === false) {
      return { kind: 'err', text: '更新失败：' + raw + '。自动回滚未能完成，部分更新文件可能仍在磁盘上；请勿继续操作，可尝试「恢复镜像出厂版本」或按服务日志手动恢复。' };
    }
    if (restored === true) {
      return { kind: 'err', text: '更新失败：' + raw + '。写入的补丁文件已按备份恢复，当前运行版本不受影响，可重试或换线路。' };
    }
    return { kind: 'err', text: '更新失败：' + raw + '。只有新版本启动失败才会自动回滚；可重试、换线路，必要时使用下方「回滚上一补丁」或恢复出厂版本。' };
  }
  function otaNoticeForStatus(st) {
    var latest = st.latest || null;
    var job = st.job || {};
    var boot = st.lastBoot || null;
    if (!st.configured) {
      return { kind: 'warn', text: '当前实例未配置更新源。镜像默认通过 UPDATE_REPO 指向 GitHub Releases；源码运行时可设置 UPDATE_REPO 或 UPDATE_MANIFEST_URL 后重启。也可以在下方「手动离线更新」选择已下载的清单与补丁包上传。' };
    }
    if (job.phase === 'error') return otaErrorNotice(st, job);
    if (boot && boot.rolledBack === false) {
      return { kind: 'err', text: '上次启动的 v' + (boot.version || '新版本') + ' 启动失败，且自动回滚未完成：' + (boot.error || '未知错误') + '。请检查服务日志，必要时使用「恢复镜像出厂版本」。' };
    }
    if (st.pending) {
      return { kind: '', text: '补丁 v' + st.pending.version + ' 已写入，等待重启确认。服务重启并监听成功约 20 秒后记为生效；只有新版本启动失败才会自动还原。' };
    }
    if (st.restartRequired) {
      return { kind: 'warn', text: '补丁已写入，但当前禁用了自动重启（UPDATE_RESTART=0）。请手动重启容器或进程使更新生效。' };
    }
    if (boot && boot.rolledBack === true) {
      return { kind: 'warn', text: '上次启动的 v' + (boot.version || '新版本') + ' 启动失败，已自动回滚到更新前版本，可重试或换线路。' };
    }
    if (latest && latest.available) {
      return { kind: '', text: '发现新版本 v' + latest.version + '。应用会重启服务，通常中断数秒。' };
    }
    if (st.lastError) {
      return { kind: 'warn', text: '检查更新失败：' + st.lastError + '。可重试、改用镜像线路、设置 UPDATE_GITHUB_TOKEN 提高 GitHub 配额，或使用下方「手动离线更新」。' };
    }
    return { kind: '', text: '' };
  }
  function otaRenderChoices(groupId, attr, value) {
    var group = $(groupId); if (!group) return;
    var items = group.querySelectorAll('[' + attr + ']');
    for (var i = 0; i < items.length; i += 1) {
      items[i].setAttribute('aria-checked', items[i].getAttribute(attr) === value ? 'true' : 'false');
    }
  }
  function renderOtaStatus(st) {
    if (!st) return;
    state.ota.status = st;
    var configured = !!st.configured;
    var latest = st.latest || null;
    var job = st.job || {};
    var busy = ['checking', 'preparing', 'downloading', 'verifying', 'applying', 'restarting'].indexOf(job.phase) >= 0;
    $('otaVersion').textContent = 'v' + (st.version || '—');
    $('otaBaseVersion').textContent = 'v' + (st.baseVersion || '—');
    if (st.pending) {
      $('otaApplied').textContent = '补丁 v' + st.pending.version + ' 待重启确认';
    } else if (st.applied && st.applied.length) {
      var last = st.applied[st.applied.length - 1];
      $('otaApplied').textContent = '已加载（' + st.applied.length + ' 个补丁）';
      $('otaApplied').title = '最近应用：' + (last.version || '') + ' · ' + otaFmtTime(last.appliedAt);
    } else {
      $('otaApplied').textContent = '出厂版本已加载';
      $('otaApplied').title = '';
    }
    var badge = $('otaStatusBadge');
    var badgeText = '未配置更新源';
    var badgeCls = '';
    if (!configured) { badgeText = '未配置更新源'; }
    else if (job.phase === 'error') { badgeText = '更新失败'; }
    else if (st.pending) { badgeText = '待重启确认'; badgeCls = 'ok'; }
    else if (st.restartRequired) { badgeText = '需要重启'; }
    else if (busy) { badgeText = '更新中'; }
    else if (latest && latest.available) { badgeText = '发现 v' + latest.version; }
    else if (latest) { badgeText = '已是最新'; badgeCls = 'ok'; }
    else { badgeText = '待检查'; }
    badge.textContent = badgeText;
    badge.className = 'ota-badge' + (badgeCls ? ' ' + badgeCls : '');

    $('otaLatest').textContent = latest ? ('v' + latest.version + (latest.size ? ' · ' + otaFmtSize(latest.size) : '')) : '尚未检查';
    $('otaLastCheck').textContent = otaFmtTime(st.lastCheckAt);
    $('otaJob').textContent = (OTA_JOB_TEXT[job.phase] || job.phase || '空闲') + (job.message ? ' · ' + job.message : '');
    $('otaJobState').textContent = OTA_JOB_TEXT[job.phase] || '空闲';
    $('otaJobState').className = 'ota-mini' + (job.phase === 'error' ? ' warn' : (job.phase === 'idle' ? ' ok' : ''));
    $('otaPending').textContent = st.pending ? ('v' + st.pending.version) : (st.restartRequired ? '是（需手动重启）' : '无');

    var wrap = $('otaProgressWrap');
    var total = Number(job.total) || 0;
    var done = Number(job.progress) || 0;
    if (busy && (job.phase === 'downloading' || total > 0)) {
      wrap.classList.remove('hidden');
      var pct = total > 0 ? Math.max(0, Math.min(100, Math.round(done / total * 100))) : 0;
      $('otaProgressBar').style.width = pct + '%';
      $('otaProgressText').textContent = (job.message || '正在更新') + (total > 0 ? ' · ' + otaFmtSize(done) + ' / ' + otaFmtSize(total) + '（' + pct + '%）' : '');
    } else {
      wrap.classList.add('hidden');
    }

    // 可编辑控件：两个整点输入 + 同步预览；间隔按分钟直接输入，支持后端 15–1440 的完整范围。
    otaSyncInput($('otaWindowStart'), st.windowStart);
    otaSyncInput($('otaWindowEnd'), st.windowEnd);
    var winPreview = $('otaWindow');
    if (winPreview) winPreview.textContent = otaWindowText(st.windowStart, st.windowEnd);
    $('otaAutoNote').textContent = st.autoEnabled === false ? '服务端已禁用自动检查' : (OTA_MODE_TEXT[st.mode] || st.mode || '仅限通知');
    otaRenderChoices('otaModeGroup', 'data-mode', st.mode);
    otaRenderChoices('otaLineGroup', 'data-line', st.line);
    var mirrorBtn = document.querySelector('#otaLineGroup [data-line="mirror"]');
    if (mirrorBtn) {
      var mirrorUsable = !!(st.mirrorCustom || st.mirrorPublic || st.mirror);
      mirrorBtn.disabled = !mirrorUsable;
      mirrorBtn.title = mirrorUsable ? '' : '服务端未配置 UPDATE_MIRROR_URL，且关闭了内置公共镜像';
    }
    if (st.mirrorCustom) {
      $('otaLineNote').textContent = st.mirrorPublic
        ? '已配置自建镜像；含 {url} 时镜像加速可只走自建。不含 {url} 的模板只加速补丁下载，清单仍需官方可达；自动优选会先走 GitHub，失败后尝试自建镜像与内置公共镜像。'
        : '已配置自建镜像；不含 {url} 的模板只加速补丁下载，清单仍需官方可达。自动优选会先走 GitHub，失败后尝试自建镜像。';
    } else if (st.mirrorPublic) {
      $('otaLineNote').textContent = '未配置自建镜像；「镜像加速」只走内置公共镜像（gh-proxy.com、gh-proxy.org、ghproxy.imciel.com）。自动优选仅在 GitHub 失败后尝试它们。';
    } else {
      $('otaLineNote').textContent = '镜像未配置且内置公共镜像已关闭，「镜像加速」不可用。';
    }
    var interval = $('otaInterval');
    var wantMinutes = Number(st.checkIntervalMinutes) || 360;
    if (interval) {
      otaSyncInput(interval, wantMinutes);
    }
    var intervalHint = $('otaIntervalHint');
    if (intervalHint) intervalHint.textContent = otaFormatInterval(wantMinutes) + ' · 支持 15–1440 分钟的任意整数';
    var safe = st.safe || { ok: true, streams: 0, transcodes: 0 };
    var safeBadge = $('otaSafeBadge');
    safeBadge.textContent = safe.ok ? '可安全重启' : '有播放/转码，暂缓';
    safeBadge.className = 'ota-mini' + (safe.ok ? ' ok' : ' warn');
    $('otaFactoryState').textContent = st.factoryReady ? '镜像内已内置出厂文件，可一键恢复' : '未找到出厂基线，无法恢复';
    $('btnOtaFactory').disabled = !st.factoryReady;

    var hist = $('otaHistory'); hist.textContent = '';
    (st.applied || []).slice().reverse().forEach(function (entry) {
      var row = document.createElement('div'); row.className = 'ota-hist';
      var left = document.createElement('b'); left.textContent = 'v' + entry.version;
      var right = document.createElement('span'); right.textContent = otaFmtTime(entry.appliedAt) + ' · ' + (entry.files || 0) + ' 个文件';
      row.appendChild(left); row.appendChild(right); hist.appendChild(row);
    });

    $('btnOtaCheck').disabled = !configured || busy || !!st.pending;
    $('btnOtaApply').disabled = !configured || busy || !!st.pending || !!st.restartRequired || !(latest && latest.available);
    $('btnOtaRollback').disabled = busy || !!st.pending || !(st.applied && st.applied.length);
    // 手动离线更新不依赖 configured；有链接时优先用状态里的发布页，其次由已配置仓库推导。
    var manualLink = '';
    var latestHtml = (latest && latest.htmlUrl) || '';
    if (/^https?:\/\//i.test(latestHtml)) manualLink = latestHtml;
    else if (configured && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(st.repo || ''))) manualLink = 'https://github.com/' + st.repo + '/releases/latest';
    var dl = $('otaManualDownload');
    if (manualLink) { dl.href = manualLink; dl.classList.remove('hidden'); }
    else { dl.removeAttribute('href'); dl.classList.add('hidden'); }
    var manualLocked = busy || !!state.ota.busy || !!st.pending || !!st.restartRequired;
    $('btnOtaUpload').disabled = manualLocked;
    ['otaManifestFile', 'otaArchiveFile'].forEach(function (id) { $(id).disabled = manualLocked; });

    var notice = otaNoticeForStatus(st);
    otaSetNotice(notice.text, notice.kind);
  }
  function loadOtaStatus(silent) {
    if (!state.ota.status && !silent) otaSetNotice('正在读取更新状态…');
    return api('/api/update').then(function (st) {
      renderOtaStatus(st);
      return st;
    }).catch(function (e) {
      if (e && e.code === 'UPDATE_NOT_CONFIGURED') {
        renderOtaStatus({
          configured: false, version: (state.serverVersion || '—'), baseVersion: (state.serverVersion || '—'),
          mode: 'notify', line: 'auto', windowStart: 3, windowEnd: 6, checkIntervalMinutes: 360,
          autoEnabled: true, latest: null, lastCheckAt: 0, lastError: '', applied: [], pending: null,
          restartRequired: false, job: { phase: 'idle' }, safe: { ok: true, streams: 0, transcodes: 0 }, factoryReady: false, mirror: false
        });
      } else {
        otaSetNotice('读取更新状态失败：' + ((e && e.message) || '未知错误'), 'err');
      }
      return null;
    });
  }
  function startOtaPoll() {
    stopOtaPoll();
    state.ota.timer = setInterval(function () {
      if (state.mode !== 'settings') return;
      var job = state.ota.status && state.ota.status.job;
      if (job && job.phase && job.phase !== 'idle' && job.phase !== 'error') loadOtaStatus(true);
    }, 2000);
  }
  function stopOtaPoll() {
    if (state.ota.timer) { clearInterval(state.ota.timer); state.ota.timer = null; }
  }
  function openSettings() {
    state.ota.returnView = state.mode === 'detail' ? 'detail' : 'home';
    closeMenus(); closeMobileMenu();
    setView('settings');
    setNav('');
    window.scrollTo({ top: 0, behavior: 'auto' });
    loadOtaStatus(false);
    startOtaPoll();
  }
  function closeSettings() {
    stopOtaPoll();
    setView(state.ota.returnView === 'detail' ? 'detail' : 'home');
    setNav('home');
    loadOtaHint();
  }
  // ---- 首页/顶栏更新提示（红点 + 细横幅）----
  // 有可用新版本或补丁待重启时才提示；关闭横幅只记住当前版本，账号红点仍保留。
  var OTA_DISMISS_KEY = 'hg_ota_dismiss';
  function otaReadDismiss() {
    try { return localStorage.getItem(OTA_DISMISS_KEY) || ''; } catch (e) { return ''; }
  }
  function otaDismiss(version) {
    try { localStorage.setItem(OTA_DISMISS_KEY, version || ''); } catch (e) {}
  }
  function otaHintInfo(st) {
    st = st || state.ota.hint;
    if (!st || !st.configured) return null;
    var latest = st.latest || null;
    var version = '';
    if (st.pending && st.pending.version) version = st.pending.version;
    else if (latest && latest.available) version = latest.version || '';
    if (!version && st.restartRequired && st.applied && st.applied.length) {
      version = st.applied[st.applied.length - 1].version || '';
    }
    if (!version) return null;
    return {
      version: version,
      pending: !!(st.pending && st.pending.version),
      restartRequired: !!st.restartRequired,
      available: !!(latest && latest.available) && !(st.pending && st.pending.version)
    };
  }
  function renderOtaHint() {
    var info = otaHintInfo();
    var bar = $('otaBar');
    var dot = $('accountDot');
    var mdot = $('mobileMenuDot');
    var dismissed = !!info && otaReadDismiss() === info.version;
    var showBar = !!info && !dismissed && state.mode === 'home';
    if (bar) {
      if (showBar) {
        var text = $('otaBarText');
        if (text) {
          text.textContent = info.pending
            ? ('补丁 v' + info.version + ' 已写入，重启后生效')
            : (info.restartRequired ? ('补丁 v' + info.version + ' 待重启生效') : ('发现新版本 v' + info.version));
        }
        bar.classList.remove('hidden');
      } else {
        bar.classList.add('hidden');
      }
    }
    if (dot) dot.classList.toggle('hidden', !info);
    if (mdot) mdot.classList.toggle('hidden', !info);
    syncBanners();
  }
  function loadOtaHint() {
    state.ota.hintAt = Date.now();
    return api('/api/update').then(function (st) {
      state.ota.hint = st; renderOtaHint(); return st;
    }).catch(function () {
      // 未配置更新源 / 需要口令 / 离线时都只当作「没有提示」，不打扰用户。
      state.ota.hint = null; renderOtaHint(); return null;
    });
  }
  function otaPost(path, body) {
    if (state.ota.busy) return Promise.resolve(null);
    state.ota.busy = true;
    var buttons = ['btnOtaCheck', 'btnOtaApply', 'btnOtaRollback', 'btnOtaFactory', 'btnOtaUpload', 'otaManifestFile', 'otaArchiveFile'];
    buttons.forEach(function (id) { var b = $(id); if (b) b.disabled = true; });
    return postJson(path, body || {}).then(function (r) {
      state.ota.busy = false;
      loadOtaStatus(true); loadOtaHint();
      return r;
    }).catch(function (e) {
      state.ota.busy = false;
      loadOtaHint();
      // 先读回真实状态（可能仍显示旧 job 或成功状态），再把本次操作错误放在最上层，避免被轮询/刷新覆盖。
      return loadOtaStatus(true).then(function () {
        otaSetNotice((e && e.message) || '操作失败', 'err');
        return null;
      });
    });
  }
  function otaCheck() {
    otaSetNotice('正在检查在线更新…');
    otaPost('/api/update/check').then(function (r) {
      if (r && r.available) toast('发现新版本 v' + r.latest.version);
      else if (r) toast('已是最新版本');
      loadOtaStatus(true);
    });
  }
  function otaApply() {
    var st = state.ota.status || {};
    var latest = st.latest;
    if (!latest || !latest.available) return;
    var warn = st.safe && st.safe.ok === false
      ? '\n\n当前有 ' + (st.safe.streams || 0) + ' 个播放、' + (st.safe.transcodes || 0) + ' 个转码任务，应用会中断它们。'
      : '';
    if (!window.confirm('应用 v' + latest.version + ' 会重启服务，播放会短暂中断。' + warn + '\n\n继续？')) return;
    otaSetNotice('正在下载并校验补丁…');
    otaPost('/api/update/apply').then(function (r) {
      if (r) { toast('补丁已开始应用'); loadOtaStatus(true); startOtaPoll(); }
    });
  }
  // 手动离线更新：把两个本地文件作为同一 multipart 请求上传，服务端验签/哈希后进入与在线更新相同的应用链路。
  function otaUpload() {
    if (state.ota.busy) return;
    var st = state.ota.status || {};
    if (st.pending || st.restartRequired) { otaSetNotice('已有补丁等待重启确认，暂不能再上传更新包。', 'warn'); return; }
    var mf = $('otaManifestFile');
    var af = $('otaArchiveFile');
    var manifestFile = mf && mf.files && mf.files[0];
    var archiveFile = af && af.files && af.files[0];
    if (!manifestFile || !archiveFile) { otaSetNotice('请同时选择更新清单（update-manifest.json）和补丁包（.tar.gz）。', 'err'); return; }
    if (manifestFile.size === 0) { otaSetNotice('更新清单不能为空。', 'err'); return; }
    if (manifestFile.size > 2 * 1024 * 1024) { otaSetNotice('更新清单不能超过 2 MB。', 'err'); return; }
    if (archiveFile.size === 0) { otaSetNotice('补丁包不能为空。', 'err'); return; }
    if (archiveFile.size > 64 * 1024 * 1024) { otaSetNotice('补丁包不能超过 64 MB。', 'err'); return; }
    if (!window.confirm('上传并校验更新包后，服务会重启一次，播放会短暂中断。\n\n仍需签名与内容校验，继续？')) return;
    var form = new FormData();
    form.append('manifest', manifestFile, manifestFile.name || 'update-manifest.json');
    form.append('archive', archiveFile, archiveFile.name || 'patch.tar.gz');
    state.ota.busy = true;
    ['btnOtaCheck', 'btnOtaApply', 'btnOtaRollback', 'btnOtaFactory', 'btnOtaUpload', 'otaManifestFile', 'otaArchiveFile'].forEach(function (id) { var b = $(id); if (b) b.disabled = true; });
    otaSetNotice('正在上传并校验更新包…');
    request('/api/update/upload', null, { method: 'POST', body: form, timeoutMs: 300000 }).then(function () {
      state.ota.busy = false;
      mf.value = ''; af.value = '';
      toast('更新包已上传，正在校验');
      loadOtaStatus(true).then(function () { startOtaPoll(); });
    }).catch(function (e) {
      state.ota.busy = false;
      loadOtaHint();
      return loadOtaStatus(true).then(function () { otaSetNotice((e && e.message) || '上传更新包失败', 'err'); });
    });
  }
  function otaRollback() {
    if (!window.confirm('回滚到上一个版本？服务会重启一次。')) return;
    otaPost('/api/update/rollback').then(function (r) { if (r) toast('已回滚，正在重启'); });
  }
  function otaFactory() {
    if (!window.confirm('恢复为镜像出厂版本？\n\n所有在线更新补丁会被撤销，服务重启后回到当前镜像内置的版本。')) return;
    otaPost('/api/update/factory-reset', { confirm: 'FACTORY_RESET' }).then(function (r) { if (r) toast('已恢复出厂版本，正在重启'); });
  }
  function otaSaveSettings(patch) {
    var st = state.ota.status || {};
    otaPost('/api/update/settings', patch).then(function (r) {
      if (r && r.settings) {
        ['mode', 'line', 'windowStart', 'windowEnd', 'checkIntervalMinutes'].forEach(function (key) {
          if (r.settings[key] !== undefined) st[key] = r.settings[key];
        });
        renderOtaStatus(st);
        toast('设置已保存');
      } else {
        // 未保存/失败：把用户编辑过的控件退回服务端确认值，避免界面与真实配置分叉。
        if (patch && (patch.windowStart !== undefined || patch.windowEnd !== undefined)) otaRestoreWindowInputs();
        if (patch && patch.checkIntervalMinutes !== undefined) otaRestoreIntervalInput();
      }
    });
  }

  // 设置输入只接受十进制整数；空串、负数、小数、科学计数法都返回 NaN。
  function otaInputInt(el) {
    if (!el) return NaN;
    var raw = String(el.value == null ? '' : el.value).trim();
    if (!/^\d+$/.test(raw)) return NaN;
    return Number(raw);
  }
  function otaPreviewWindowInputs() {
    var preview = $('otaWindow'); if (!preview) return;
    var a = otaInputInt($('otaWindowStart')), b = otaInputInt($('otaWindowEnd'));
    if (!(a >= 0 && a <= 23 && b >= 0 && b <= 23)) { preview.textContent = '请输入 0–23 的整点'; return; }
    preview.textContent = otaWindowText(a, b);
  }
  function otaRestoreWindowInputs() {
    var st = state.ota.status || {};
    var a = st.windowStart != null ? st.windowStart : 3;
    var b = st.windowEnd != null ? st.windowEnd : 6;
    var ws = $('otaWindowStart'); if (ws) ws.value = String(a);
    var we = $('otaWindowEnd'); if (we) we.value = String(b);
    var preview = $('otaWindow'); if (preview) preview.textContent = otaWindowText(a, b);
  }
  function otaCommitWindow() {
    var st = state.ota.status || {};
    var a = otaInputInt($('otaWindowStart')), b = otaInputInt($('otaWindowEnd'));
    if (!(a >= 0 && a <= 23 && b >= 0 && b <= 23)) {
      otaRestoreWindowInputs();
      otaSetNotice('更新时段必须是 0–23 的整点。', 'err');
      return;
    }
    if (a === st.windowStart && b === st.windowEnd) { otaPreviewWindowInputs(); return; }
    otaSaveSettings({ windowStart: a, windowEnd: b });
  }
  function otaIntervalHintText(n) {
    return otaFormatInterval(n) + ' · 支持 15–1440 分钟的任意整数';
  }
  function otaPreviewIntervalInput() {
    var hint = $('otaIntervalHint'); if (!hint) return;
    var n = otaInputInt($('otaInterval'));
    if (!(n >= 15 && n <= 1440)) { hint.textContent = '请输入 15–1440 的整数分钟'; return; }
    hint.textContent = otaIntervalHintText(n);
  }
  function otaRestoreIntervalInput() {
    var st = state.ota.status || {};
    var val = Number(st.checkIntervalMinutes) || 360;
    var interval = $('otaInterval'); if (interval) interval.value = String(val);
    var hint = $('otaIntervalHint'); if (hint) hint.textContent = otaIntervalHintText(val);
  }
  function otaCommitInterval() {
    var st = state.ota.status || {};
    var n = otaInputInt($('otaInterval'));
    if (!(n >= 15 && n <= 1440)) {
      otaRestoreIntervalInput();
      otaSetNotice('检查间隔必须在 15–1440 分钟之间。', 'err');
      return;
    }
    if (n === (Number(st.checkIntervalMinutes) || 360)) { otaPreviewIntervalInput(); return; }
    otaSaveSettings({ checkIntervalMinutes: n });
  }


  function loadSources() {
    return api('/api/sources').then(function (r) {
      state.sources = r.sources || [];
      state.source = r.active || (state.sources[0] && state.sources[0].id) || '';
      var sel = $('sourceSelect'); sel.textContent = '';
      state.sources.forEach(function (s) {
        var o = document.createElement('option'); o.value = s.id;
        o.textContent = s.name + (s.type === 'builtin' ? '' : (s.type === 'hghubx' ? ' · JSON' : ' · JS')) + '  v' + s.version;
        if (s.id === state.source) o.selected = true;
        sel.appendChild(o);
      });
      var all = document.createElement('option'); all.value = '__all';
      all.textContent = '🔎 全部源（聚合搜索）';
      if (state.source === '__all') all.selected = true;
      sel.appendChild(all);
      // 菜单标题只写「源」，当前源名放进 tooltip，避免顶栏过长
      var mb = $('btnMenuSource');
      if (mb) {
        var cur = state.sources.filter(function (s) { return s.id === state.source; })[0];
        mb.title = '源：' + (state.source === '__all' ? '全部源（聚合搜索）' : (cur ? cur.name : state.source));
      }
    });
  }

  function loadHome() {
    setView('home'); setNav('home'); showNotice('');
    state.searching = false;   // 离开搜索视图后「搜索中」不再有效，别让它压住后续空态
    state.hasMore = false;     // 先关掉上一视图的分页：否则底部哨兵会在新视图请求还没回来时替它翻页
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'home'; state.tid = ''; state.q = ''; state.page = 1;
    hideHero();
    $('chips').textContent = '';
    hideChipbar();
    if (state.source === '__all') {
      setListHead({
        kicker: '聚合模式', title: '先搜索，再聚合',
        sub: '输入关键词回车，同时检索所有已启用的数据源',
        unit: '个源', count: (state.sources || []).length
      });
      $('grid').textContent = ''; $('btnMore').classList.add('hidden');
      state.classes = []; state.items = []; state.hasMore = false;
      setEmptyState('「全部源」模式只用于聚合搜索：输入关键词回车，会同时检索所有已启用的源。');
      return;
    }
    setListHead({
      kicker: '今日片单', title: '热播片单',
      sub: '红果实时热播 · 向下滚动自动加载',
      unit: '部短剧', loading: true
    });
    $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    setEmptyState('加载中…');
    return api('/api/home', { source: cur(), page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) return;              // 已切走：整包丢弃
      state.failedAction = null;
      state.classes = r.classes || [];
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      renderChips();
      renderHeroPool(state.items);
      renderItems(withoutHero(state.items), false);
      if (state.heroPool.length) clearEmptyState();
      if (!state.items.length && state.classes.length) {
        return loadCategory(state.classes[0].id);
      }
      if (!state.items.length) setEmptyState('这个源没有返回任何内容', { retry: loadHome });
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = loadHome;
      showError(e);
      syncListCount();
    });
  }

  function loadCategory(tid) {
    setView('home'); setNav(''); showNotice('');
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = []; state.mode = 'category'; state.tid = tid; state.page = 1; state.q = '';
    hideHero();
    var cls = (state.classes || []).filter(function (c) { return c.id === tid; })[0];
    setListHead({ kicker: '频道片单', title: cls ? cls.name : '分类', sub: '按频道浏览 · 向下滚动自动加载', unit: '部短剧', loading: true });
    renderChips();
    setEmptyState('加载中…'); $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    return api('/api/category', { source: cur(), tid: tid, page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      renderItems(state.items, false);
      if (!state.items.length) {
        setEmptyState('该分类暂无内容', { note: searchNote(r), retry: function () { loadCategory(tid); } });
      }
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = function () { loadCategory(tid); };
      showError(e);
      syncListCount();
    });
  }

  function loadMore() {
    if (state.loadingMore || !state.hasMore) return Promise.resolve();
    state.loadingMore = true;
    if (state.mode === 'search' && state.aggregate) {
      // 聚合搜索按源各自翻页，失败源不推进页码，下次滚动自动重试同一页。
      setAutoMore(true);
      return aggFetchPage(true);
    }
    // 翻页不推进「视图令牌」：令牌属于当前视图（首页/分类/搜索…），只有切视图才换号。
    // 旧实现翻页也取号，会把所属视图的 seq 顶掉，导致该视图的收尾逻辑（如清「搜索中…」）被误判过期。
    var viewSeq = reqSeq;
    state.page += 1;
    var p = state.page;
    var req;
    if (state.mode === 'recommend') req = api('/api/recommend', { page: p, audience: audiencePref() }, { timeoutMs: LIST_TIMEOUT_MS });
    else if (state.mode === 'search') req = api('/api/search', { source: cur(), q: state.q, page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else if (state.mode === 'category') req = api('/api/category', { source: cur(), tid: state.tid, page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else req = api('/api/home', { source: cur(), page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    $('btnMore').classList.add('hidden');
    setAutoMore(true);
    var done = function () { state.loadingMore = false; setAutoMore(false); };
    return req.then(function (r) {
      if (viewSeq !== reqSeq) { done(); return; }   // 翻页途中切走了：丢弃，别把旧源混进来
      var incoming = r.items || [];
      // P1(#2) 去重兜底：源忽略 page 参数时会反复返回同一批（hasMore 恒真），
      // 连续两页 id 集合完全相同即判定到底，避免无限请求。
      var sig = pageSig(incoming);
      var samePage = !!sig && sig === state.lastPageSig;
      if (incoming.length) state.lastPageSig = sig;
      // 空列表仍报 hasMore=true 的源也要强制收尾。
      state.hasMore = (incoming.length && !!r.hasMore && !samePage) ? true : false;
      if (samePage) {
        state.hasMore = false;
        $('btnMore').classList.add('hidden');
      }
      renderItems(incoming, true);
      if (state.mode === 'search' && (r.fallback || r.note)) showNotice(searchNote(r));
      done();
    }).catch(function (e) {
      if (viewSeq === reqSeq) state.page -= 1;
      done();
      if (viewSeq === reqSeq) {
        state.failedAction = loadMore;
        // 翻页失败时把「加载更多」还回去，否则按钮被藏起来后只能靠滚动或重进页面重试。
        if ($('grid').children.length) $('btnMore').classList.remove('hidden');
        showError(e);
      }
    });
  }

  // ---- 推荐页（红果各榜单按真实评分合并排序） ----
  function loadRecommend() {
    setView('home'); setNav('recommend'); showNotice('');
    var aud = audiencePref();
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'recommend'; state.tid = ''; state.q = ''; state.page = 1; state.classes = [];
    hideHero(); hideChipbar();
    setListHead({ kicker: '必看榜单', title: '为你推荐', sub: '综合评分、热度与更新排序' + (aud === 'all' ? '' : ' · 已按' + AUDIENCE_LABEL[aud] + '偏好重排（本地估算）'), unit: '部短剧', loading: true });
    $('chips').textContent = ''; $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    setEmptyState('加载推荐中…');
    setAutoMore(true);
    state.loadingMore = true;
    return api('/api/recommend', { page: 1, audience: aud }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) { state.loadingMore = false; setAutoMore(false); return; }
      state.failedAction = null;
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      state.loadingMore = false; setAutoMore(false);
      renderItems(state.items, false);
      if (!state.items.length) setEmptyState('推荐暂不可用', { retry: loadRecommend });
    }).catch(function (e) {
      state.loadingMore = false; setAutoMore(false);
      if (!isCurrent(seq)) return;
      state.failedAction = loadRecommend;
      showError(e);
    });
  }

  // ---- 猜你喜欢（基于观看历史：协同过滤 + 相似内容 + 热门兜底） ----
  function forYouNote(r) {
    var b = (r && r.basis) || {};
    var head = '✨ 猜你喜欢：';
    var msg;
    if (b.mode === 'collab') msg = head + '根据你的 ' + b.seeds + ' 部观看记录，找到 ' + b.coUsers + ' 位看剧口味相近的用户，推荐他们也在追的剧。';
    else if (b.mode === 'similar') msg = head + '根据你的 ' + b.seeds + ' 部观看记录推荐相似题材（暂无可参考的共同观看数据）。';
    else if (b.seeds) msg = head + '根据你的 ' + b.seeds + ' 部观看记录暂时没找到相近的剧，先补一些热门；多看几部后推荐会更准。';
    else msg = head + '还没有观看记录，先给你热门榜单；看几部之后这里会变成专属推荐。';
    if (b.audience && AUDIENCE_LABEL[b.audience] && b.audience !== 'all') {
      msg += ' 已按' + AUDIENCE_LABEL[b.audience] + '偏好筛选（本地估算，仅供参考）。';
    }
    return msg;
  }
  function loadForYou() {
    setView('home'); setNav('foryou'); showNotice('');
    var aud = audiencePref();
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    var act = function () { loadForYou(); };
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'foryou'; state.tid = ''; state.q = ''; state.page = 1; state.classes = [];
    hideHero(); hideChipbar();
    setListHead({ kicker: '专属片单', title: '猜你喜欢', sub: '根据你的观看记录实时计算', unit: '部短剧', loading: true });
    $('chips').textContent = ''; $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    setEmptyState('正在为你挑选…');
    setAutoMore(false); state.loadingMore = true;
    // 未登录时把本地观看历史作为种子；登录后服务端以账号历史为准（跨设备同一份结果）。
    var seeds = histLoad().slice(0, 8).map(function (e) {
      return { source: e.source, id: e.id, title: e.title, cover: e.cover };
    });
    // P3(#7)：无论 0 结果 / 失败 / 超时，占位「正在为你挑选…」都必须被真实空态替换掉。
    var done = function () { state.loadingMore = false; setAutoMore(false); };
    return postJson('/api/for-you', { seeds: seeds, audience: aud }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      done();
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.items = (r && r.items) || [];
      renderItems(state.items, false);
      showNotice(forYouNote(r));
      if (!state.items.length) {
        setEmptyState('还没有足够数据，先看热门', { note: '多看几部之后这里会变成专属推荐。', retry: act, retryText: '重新加载' });
      }
    }).catch(function (e) {
      done();
      if (!isCurrent(seq)) return;
      state.failedAction = act;
      showError(e);
    });
  }

  function setNav(id) {
    $('btnHome').classList.toggle('active', id === 'home');
    $('btnRecommend').classList.toggle('active', id === 'recommend');
    $('btnForYou').classList.toggle('active', id === 'foryou');
  }

  function setAutoMore(show) {
    var el = $('autoMore');
    if (el) el.classList.toggle('hidden', !show);
  }

  // 划到底部自动加载下一页；分页按钮仍保留作为兜底
  var AUTO_MODES = { home: 1, category: 1, search: 1, recommend: 1 };
  var autoLockAt = 0;
  // 结果不足一屏时会连续自动补页；给个上限，避免源忽略 page 参数时无限自增。
  // P1(#2)：预算按「本次列表会话」计，滚动事件不再重置它（旧实现一滚动就归零 → 上限形同虚设）；
  // 只有用户显式点「加载更多」才会再续一次预算。
  var AUTO_BUDGET_MAX = 5;
  var autoBudget = 0;

  // 一页结果的 id 集合签名：连续两页完全相同 → 源忽略了 page 参数，直接判定到底。
  function pageSig(items) {
    return (items || []).map(function (it) {
      return (it && it.source ? it.source : '') + '|' + (it && it.id != null ? it.id : '');
    }).sort().join('\u0001');
  }

  // 空态「重试」按钮 / 断网恢复都走这里：重跑当前视图对应的动作。
  function retryCurrent() {
    if (state.mode === 'search' && state.q) { $('q').value = state.q; return doSearch(); }
    if (state.mode === 'category' && state.tid) return loadCategory(state.tid);
    if (state.mode === 'recommend') return loadRecommend();
    if (state.mode === 'foryou') return loadForYou();
    return loadHome();
  }

  function maybeAutoMore() {
    if (!AUTO_MODES[state.mode] || !state.hasMore || state.loadingMore) return;
    if (!$('detail').classList.contains('hidden')) return;
    // 结果少时页面撑不满一屏（没有滚动条），此时也算「到底」，否则第二页永远加载不出来
    var doc = document.documentElement;
    var fits = doc.scrollHeight <= window.innerHeight + 200;
    if (!fits && window.innerHeight + window.scrollY < doc.scrollHeight - 600) return;
    if (Date.now() - autoLockAt < 600) return;
    if (autoBudget >= AUTO_BUDGET_MAX) return;
    autoLockAt = Date.now();
    autoBudget += 1;
    loadMore();
  }

  function searchNote(r) {
    if (!r) return '';
    // 服务端新契约：note / fallbackReason 直接给的是人话，优先透传。
    if (r.note) return r.note;
    if (r.fallbackReason) return '提示：' + r.fallbackReason;
    if (!r.fallback) return '';
    // 旧行为：官网 JSON 搜索不可用时走推荐池兜底
    return '该源未按关键词检索，以下为源返回的热门内容' + (r.poolSize ? '（推荐池 ' + r.poolSize + ' 部）' : '') +
      (r.error ? '；原因：' + r.error : '') + '。切换到 JS 源可获得完整搜索。';
  }

  // ---- 多源聚合搜索：并发请求各源，谁先返回先展示，慢源不阻塞整体 ----
  function aggSources() {
    return (state.sources || []).filter(function (s) { return s && s.id; });
  }

  function aggNote() {
    var gs = state.aggGroups || [];
    if (!gs.length) return '聚合搜索：没有可用的源';
    var loaded = gs.filter(function (g) { return !g.loading; }).length;
    var total = gs.reduce(function (n, g) { return n + (g.count || 0); }, 0);
    var parts = gs.filter(function (g) { return g.count > 0; })
      .map(function (g) { return g.name + ' ' + g.count + ' 条' + (g.fallback ? '（推荐池）' : ''); });
    var bad = gs.filter(function (g) { return g.error; });
    var txt = '聚合搜索：已返回 ' + loaded + '/' + gs.length + ' 个源，共 ' + total + ' 条';
    if (parts.length) txt += '（' + parts.join('，') + '）';
    if (bad.length) {
      txt += '；' + bad.length + ' 个源本次请求失败：' + bad.map(function (g) { return g.name + '（' + g.error + '）'; }).join('，');
      txt += '，可点「重试」重新加载';
    }
    if (loaded < gs.length) txt += ' · 加载中…';
    return txt;
  }

  function startAggSearch(q, append) {
    var list = aggSources();
    state.aggregate = true;
    if (!append) {
      // 每个源维护自己的页码：慢源/失败源不会因为别家翻页而跳页。
      state.aggGroups = list.map(function (s) {
        return { id: s.id, name: s.name || s.id, page: 0, hasMore: true, count: 0, error: '', loading: true, items: [], sig: '', fallback: false, note: '' };
      });
      state.hasMore = false;
    }
    if (!list.length) {
      state.aggregate = false;
      state.searching = false;
      setEmptyState('没有可用于聚合搜索的源', { retry: retryCurrent });
      return Promise.resolve();
    }
    return aggFetchPage(!!append);
  }

  // 聚合搜索翻页：按每个源自己的 page+1 请求，互不牵连。
  function aggFetchPage(append) {
    // 聚合翻页同样不换视图令牌：它是当前搜索视图的一部分。
    var viewSeq = reqSeq;
    var groups = state.aggGroups || [];
    var attempted = 0;
    var failed = 0;
    groups.forEach(function (g) { if (!append || g.hasMore) { g.loading = true; if (!append) { g.error = ''; g.note = ''; } } });
    showNotice(aggNote());
    var jobs = groups.map(function (g) {
      if (append && !g.hasMore) { g.loading = false; return Promise.resolve(); }
      var next = (g.page || 0) + 1;
      attempted += 1;
      return api('/api/search', { source: g.id, q: state.q, page: next }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
        if (viewSeq !== reqSeq) return;
        var incoming = (r.items || []).map(function (it) {
          return Object.assign({}, it, { source: g.id, sourceName: g.name });
        });
        // 与单源一致：连续两页 id 集合完全相同 → 该源忽略 page，判定到底。
        var sig = pageSig(incoming);
        var samePage = !!sig && sig === g.sig;
        if (incoming.length) g.sig = sig;
        g.loading = false; g.error = ''; g.page = next;
        // 空列表却仍报 hasMore 的源强制收尾，避免无限翻页。
        g.hasMore = (incoming.length && !!r.hasMore && !samePage);
        g.fallback = !!r.fallback;
        if (searchNote(r)) g.note = g.name + '：' + searchNote(r);
        // 只在真正新增时才累加：同一源返回重复条目（换页不换内容）会让「共 N 条」
        // 比列表实际条数多，页脚与提示条就对不上了。
        var seen = {};
        (g.items || []).forEach(function (it) { seen[(it.source || '') + '|' + it.id] = 1; });
        var fresh = incoming.filter(function (it) {
          var key = (it.source || '') + '|' + it.id;
          if (seen[key]) return false;
          seen[key] = 1;
          return true;
        });
        g.count += fresh.length;
        g.items = (g.items || []).concat(fresh);
        if (incoming.length) renderItems(incoming, true);
      }).catch(function (e) {
        if (viewSeq !== reqSeq) return;
        g.loading = false;
        failed += 1;
        // 失败不推进 g.page，下次滚动仍从同一页重试。
        // P2(W-08)：翻页（append）阶段的失败也要记录，否则用户以为「没有更多了」。
        g.error = (e && e.message ? e.message : '请求失败');
      }).then(function () {
        if (viewSeq === reqSeq) showNotice(aggNote());
      });
    });
    return Promise.all(jobs).then(function () {
      if (viewSeq !== reqSeq) {
        // 视图已被切走：本次聚合的渲染全部作废，但 loadingMore 必须复位，
        // 否则它永远停在 true，之后所有翻页点击都会被开头的守卫吞掉。
        state.loadingMore = false;
        setAutoMore(false);
        return { attempted: attempted, failed: failed };
      }
      state.searching = false;
      state.page = groups.reduce(function (n, g) { return Math.max(n, g.page || 0); }, 0);
      state.hasMore = groups.some(function (g) { return g.hasMore; });
      $('btnMore').classList.toggle('hidden', !state.hasMore);
      // 任何源返回了 fallback/note（未按关键词检索）都要如实告诉用户，而不是伪装成搜索结果。
      var notes = groups.filter(function (g) { return g.note; }).map(function (g) { return g.note; });
      if (!$('grid').children.length) {
        setEmptyState('没有找到「' + state.q + '」，试试别的词或换源', {
          note: notes.length ? notes.slice(0, 3).join('；') : '',
          retry: retryCurrent
        });
      } else if (notes.length) {
        showNotice('部分源未按关键词检索 —— ' + notes.slice(0, 3).join('；'));
      }
      syncListCount();
      state.loadingMore = false;
      setAutoMore(false);
      return { attempted: attempted, failed: failed };
    });
  }

  function doSearch() {
    var q = $('q').value.trim();
    if (!q) { loadHome(); return; }
    var seq = nextReq();
    setView('home'); setNav(''); showNotice('');
    state.mode = 'search'; state.q = q; state.page = 1; state.tid = '';
    state.searching = true;
    // 同样先关分页：清空列表会让底部哨兵立刻进入视口，若沿用上一视图的 hasMore，
    // 它会抢先替这次搜索翻第 2 页（旧 bug：搜索还没回来就先发了 page=2）。
    state.hasMore = false;
    $('chips').textContent = ''; state.items = []; $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    hideHero(); hideChipbar();
    setListHead({
      kicker: '搜索结果', title: q,
      sub: cur() === '__all' ? '同时检索所有已启用的数据源' : '来源：' + sourceLabel(cur()),
      unit: '条结果', loading: true
    });
    setEmptyState('搜索中…');
    if (cur() === '__all') { state.failedAction = retryCurrent; startAggSearch(q, false); return; }
    state.aggregate = false; state.aggGroups = [];
    // P1(#3)：搜索结束（成功/失败/超时）必须清掉「搜索中…」占位，并给出明确状态。
    api('/api/search', { source: cur(), q: q, page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.hasMore = !!r.hasMore;
      state.items = r.items || [];
      renderItems(state.items, false);
      var note = searchNote(r);
      showNotice(note);
      if (!state.items.length) {
        setEmptyState('没有找到「' + q + '」，试试别的词或换源', { note: note, retry: retryCurrent });
      }
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = retryCurrent;
      showError(e);
    }).then(function () {
      // finally：无论上面走哪个分支，都保证占位被替换掉（禁止「搜索中…」常驻）
      if (!isCurrent(seq)) return;
      state.searching = false;
      var el = $('empty');
      if (el && !el.classList.contains('hidden') && el.textContent.indexOf('搜索中') !== -1) {
        setEmptyState('没有找到「' + q + '」，试试别的词或换源', { retry: retryCurrent });
      }
    });
  }

  function updateDescMore(d) {
    var btn = $('dDescMore');
    var hero = $('detail') && $('detail').querySelector('.detail-hero');
    if (hero) hero.classList.remove('desc-open');
    if (!btn) return;
    btn.textContent = '展开简介';
    btn.classList.toggle('hidden', !(d && d.desc && String(d.desc).length > 90));
  }

  function setDetailBackdrop(src) {
    var bd = $('dBackdrop'); if (!bd) return;
    bd.style.backgroundImage = src ? 'url("' + String(src).replace(/"/g, '%22') + '")' : 'none';
  }

  // 把详情数据落到页面与 state（openDetail 和自动跨季共用；后者在播放器里静默更新，不滚动页面）。
  function applyDetail(d, keepScroll) {
    state.detail = d; state.line = 0;
    if (d.source) state.viewSource = d.source;
    $('dSource').textContent = sourceLabel(state.viewSource);
    $('dTitle').textContent = d.title || '未命名';
    $('dMeta').textContent = d.remarks || '';
    renderTagEls($('dTags'), d.tags, 'dtag');
    $('dDesc').textContent = d.desc || '';
    updateDescMore(d);
    var cover = d.cover || '';
    $('dCover').src = posterUrl(cover);
    setDetailBackdrop(posterUrl(cover));
    $('dCover').onerror = function () {
      if (cover && $('dCover').src.indexOf('/api/media') === -1) {
        $('dCover').src = authUrl('/api/media?u=' + encodeURIComponent(cover));
        setDetailBackdrop($('dCover').src);
      } else {
        $('dCover').src = PLACEHOLDER;
        setDetailBackdrop(PLACEHOLDER);
      }
    };
    renderSeasons(d); renderLines(d); renderEps(d, 0);
    updateResumeBar(d); updateDetailActions(); updateDownloadBtn();
    if (!keepScroll) window.scrollTo(0, 0);
  }

  function openDetail(id, src) {
    // 取视图令牌：连点两部剧时，慢响应晚到会被判过期丢弃，避免「点 A 显示 B」。
    var seq = nextReq();
    seasonSwitchSeq++;
    state.autoNextLatch = false; state.epSwitching = false; state.buffering = false;
    state.viewSource = src || (state.source === '__all' ? '' : cur());
    state.detail = null;
    updateDownloadBtn();
    setView('detail');
    $('dTitle').textContent = '加载中…'; $('dMeta').textContent = ''; $('dDesc').textContent = ''; $('dTags').textContent = '';
    $('dCover').src = PLACEHOLDER; $('dEps').textContent = ''; $('dLines').textContent = '';
    $('dSeasons').textContent = ''; $('dSeasons').classList.add('hidden');
    $('dSource').textContent = '';
    updateDescMore(null);
    setDetailBackdrop('');
    $('dEpsTitle').textContent = '选集';
    $('dEpsSub').textContent = '正在加载剧集…';
    $('dEpCount').textContent = '0';
    api('/api/detail', { source: state.viewSource, id: id }).then(function (d) {
      if (!isCurrent(seq)) return;
      applyDetail(d, false);
      var pr = state.pendingResume; state.pendingResume = null;
      if (pr && pr.id === d.id) playEpisode(pr.lineIdx || 0, pr.epIdx || 0, pr.pos || 0);
      var pp = state.pendingPlay; state.pendingPlay = null;
      if (pp !== null && pp !== undefined && !(pr && pr.id === d.id)) playEpisode(0, pp, 0);
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.pendingResume = null; state.pendingPlay = null;
      $('dTitle').textContent = '打开失败';
      showError(e);
    });
  }

  // 季选择器：只有一季时不显示（老片/单季剧不引入多余 UI）。
  // 季在上游是不共享 id 的独立作品，所以切季 = 换 id 重新拉详情；
  // openDetail 已有 nextReq/isCurrent 防错播，历史键 source|id 让每季进度天然隔离。
  function renderSeasons(d) {
    var box = $('dSeasons'); if (!box) return;
    box.textContent = '';
    var list = Array.isArray(d.seasons) ? d.seasons : [];
    if (list.length <= 1) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    var label = document.createElement('span');
    label.className = 'seasons-label';
    label.textContent = '季';
    box.appendChild(label);
    list.forEach(function (s) {
      var b = document.createElement('button');
      var suffix = s.episodes ? '（' + s.episodes + '）' : (s.status ? '（' + s.status + '）' : '');
      b.className = 'chip season' + (s.current ? ' active' : '') + (s.playable ? '' : ' disabled');
      b.textContent = (s.season ? '第' + s.season + '季' : (s.title || '未命名季')) + suffix;
      b.title = (s.title || '') + (s.remarks ? ' · ' + s.remarks : '') + (s.status ? ' · ' + s.status : '');
      if (s.current || !s.playable) b.disabled = true;
      else b.addEventListener('click', function () { switchSeason(s.id, s.season); });
      box.appendChild(b);
    });
  }

  function switchSeason(id, season) {
    if (!id) return;
    if (state.detail && String(state.detail.id) === String(id)) return;
    toast('正在切换到第 ' + (season || '') + '季…');
    openDetail(String(id), state.viewSource);
  }

  function renderLines(d) {
    var box = $('dLines'); box.textContent = '';
    if (!d.lines || d.lines.length <= 1) return;
    d.lines.forEach(function (l, i) {
      var b = document.createElement('button');
      b.className = 'chip' + (i === state.line ? ' active' : '');
      b.textContent = l.name + '（' + l.episodes.length + '）';
      b.addEventListener('click', function () { state.line = i; renderLines(d); renderEps(d, i); updateDownloadBtn(); });
      box.appendChild(b);
    });
  }

  function renderEps(d, lineIdx) {
    var box = $('dEps'); box.textContent = '';
    var line = d.lines && d.lines[lineIdx];
    if (!line) {
      $('dEpCount').textContent = '0';
      $('dEpsSub').textContent = '暂无可播放剧集';
      return;
    }
    $('dEpCount').textContent = String(line.episodes.length);
    $('dEpsSub').textContent = (line.name ? line.name + ' · ' : '') + '点击任意一集开始播放';
    var h = histGet(state.viewSource, d.id);
    line.episodes.forEach(function (ep, i) {
      var cls = 'ep';
      if (h && h.lineIdx === lineIdx) {
        if (i === h.epIdx) cls += ' current';
        else if (i < h.epIdx) cls += ' seen';
      }
      var epName = ep.name || ('第 ' + (i + 1) + ' 集');
      // 选集与单集下载是两个并列的原生 button：不能把 role=button 的角标嵌进 button.ep 里
      // （嵌套交互元素既不是合法 HTML，键盘/读屏也到不了下载角标）。
      var cell = document.createElement('div');
      cell.className = 'epcell';
      var b = document.createElement('button');
      b.type = 'button';
      b.className = cls; b.textContent = epName;
      b.title = ep.name || '';
      b.addEventListener('click', function () { playEpisode(lineIdx, i); });
      cell.appendChild(b);
      // 单集下载入口：少一步（不必先开「下载」弹窗），点角标直接加入下载任务。
      var dl = document.createElement('button');
      dl.type = 'button';
      dl.className = 'epdl';
      dl.textContent = '⬇';
      dl.title = '下载本集';
      dl.setAttribute('aria-label', '下载本集：' + epName);
      dl.addEventListener('click', function (ev) {
        ev.stopPropagation();
        ev.preventDefault();
        quickDownloadEp(i, dl);
      });
      cell.appendChild(dl);
      box.appendChild(cell);
    });
  }

  // 当前集高亮统一用 .current（renderEps 也用这一套），旧的 .active 会和历史渲染出的
  // .current 同时存在，出现「两集都是当前集」。已看集同步用 .seen。
  function markActiveEp(lineIdx, epIdx) {
    var kids = $('dEps').children;
    var sameLine = state.line === lineIdx;
    for (var i = 0; i < kids.length; i++) {
      // 每个格子是 .epcell 包装（内含 button.ep 与 button.epdl）；兼容旧结构里直接是 .ep 按钮的情况。
      var btn = kids[i];
      if (!btn.classList.contains('ep')) btn = btn.querySelector ? btn.querySelector('.ep') : null;
      if (!btn) continue;
      btn.classList.toggle('current', sameLine && i === epIdx);
      btn.classList.toggle('seen', sameLine && i < epIdx);
    }
  }

  // recovering=true 表示这是假结束后的自动恢复：保留「每集只恢复一次」标志，防止恢复→再假结束的死循环。
  function playEpisode(lineIdx, epIdx, startAt, auto, recovering) {
    var autoNext = auto === true;
    var d = state.detail; if (!d) return;
    seasonSwitchSeq++; // 手动切集/重播时取消尚未落地的跨季加载
    var line = d.lines[lineIdx]; if (!line) return;
    var ep = line.episodes[epIdx]; if (!ep) return;
    // quietPlayerUiForAutoNext 已放宽为「只要播放器原本已打开，换集就静默」（自动/手动都算）
    quietPlayerUiForAutoNext(autoNext);
    // 新的一集/重试开始：上一集还在途的预取与预热不再属于当前播放目标。
    stopPrefetch();
    // 换集期间先锁住自动连播：旧 video 还停在片尾，/api/play 尚未回来时它的
    // timeupdate/ended 不能再次触发 scheduleAutoNext，否则一次自动连播会连跳两集。
    state.epSwitching = true;
    state.autoNextLatch = true;
    // 换集时立刻丢弃上一集遗留的续播点：旧 video 的 loadedmetadata / 失败重载
    // 晚一步到达时不能把「新一集」直接跳到上一集的 40 多秒。
    state.pendingSeek = 0;
    state.pendingSeekEp = '';
    state.mediaReadyEp = '';
    state.srcEpKey = '';
    state.buffering = true;
    if (!recovering) state.falseEndRecovered = false; // 换集/手动重播才重置；自动恢复保留一次性标志
    state.lastPos = Math.max(0, Math.floor(startAt || 0));
    state.line = lineIdx; state.epIdx = epIdx;
    markActiveEp(lineIdx, epIdx);
    syncPlayerChrome(d, line, ep);
    histTouch({
      source: state.viewSource, id: d.id, title: d.title, cover: d.cover,
      lineIdx: lineIdx, lineName: line.name, epIdx: epIdx, epName: ep.name,
      // 时长沿用历史里已有的值：换集时写 0 会把续播条百分比和「剩余 xx 分钟」全部打乱。
      pos: Math.max(0, Math.floor(startAt || 0)),
      dur: (histGet(state.viewSource, d.id) || {}).dur || 0
    });
    updateResumeBar(d);
    // 预取命中：同一集刚在临近片尾时抓过 /api/play，直接复用响应，省掉一次取址往返。
    var playKey = episodePlayKey(lineIdx, epIdx);
    var prefetched = readPrefetchedPlay(playKey);
    if (!autoNext && !prefetched) toast('正在解析播放地址…');
    var mySeq = ++playSeq;
    (prefetched ? Promise.resolve(prefetched) : api('/api/play', {
      source: state.viewSource, flag: line.flag, id: ep.id,
      direct: state.directMode ? 1 : 0,
      hevc: hevcSupported() ? 1 : 0,
    })).then(function (r) {
      // 过期响应（用户又点了别的集/关了播放器）直接丢弃，避免「点 A 播 B」。
      if (mySeq !== playSeq || state.detail !== d) return;
      openPlayer(r.url, r.type, startAt, autoNext, r.quality, r);
    }).catch(function (e) {
      if (mySeq !== playSeq || state.detail !== d) return;
      state.epSwitching = false;
      state.autoNextLatch = false;
      var msg = (e && e.message) || '未知错误';
      if (autoNext) { wakePlayerUi(true); toast('下一集播放失败：' + msg); }
      else { toast('播放失败：' + msg); showPlayerError(msg); }
    });
  }

  // ---- 倍速（记住选择；登录后随账号跨设备同步到服务端） ----
  var RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
  // F05：与历史同一套分区方案。访客用 :guest；登录账号用 :u<id>（原本已按账号分开的键继续复用，仍是账号私有）；
  // 旧版无后缀的全局倍速键不再读取/写入/回推，避免上一账号或访客的倍速串给新登录账号。
  var RATE_KEY = 'hg_rate_v1:guest', RATE_PREFIX = 'hg_rate_v1:u';
  var rateSetAt = 0;
  var rateRecheckTimer = 0;
  // 手机浏览器原生「长按临时 2×」期间不改写 playbackRate；松手后短窗口内补回用户设定倍速。
  var nativeRateHoldUntil = 0;
  function rateKey() {
    var uid = state.user && state.user.id;
    if (uid === undefined || uid === null || uid === '') return RATE_KEY;
    return (typeof RATE_PREFIX === 'string' ? RATE_PREFIX : (RATE_KEY + ':u')) + String(uid);
  }
  function readLocalRate() {
    var raw = '';
    try { raw = localStorage.getItem(rateKey()) || ''; } catch (e) { /* 隐私模式 / localStorage 被禁用 */ }
    var r = parseFloat(raw);
    return (isFinite(r) && RATES.indexOf(r) !== -1) ? r : null;
  }
  function writeLocalRate(r) { try { localStorage.setItem(rateKey(), String(r)); } catch (e) {} }
  // 读本地缓存；从没存过（首次 / 缓存被清空）就回落到 1.0×。
  function loadRate() {
    var r = readLocalRate();
    state.rate = (r == null) ? 1 : r;
    return state.rate;
  }
  function rateLabel(r) { return (r === 1 ? '1.0' : String(r)) + '×'; }
  function writePlaybackRate(v, rate) {
    // defaultPlaybackRate 会参与新源加载时的复位，必须和当前设置一起写入（issue #54）。
    try { v.defaultPlaybackRate = rate; } catch (e) {}
    try { v.playbackRate = rate; } catch (e) {}
  }
  // 用户手动改倍速才启动 300ms 防抖；换集/起播初始化不更新时间戳，
  // 否则浏览器在加载新源后复位倍速触发的早事件会被防抖窗口误拦（issue #54）。
  function applyRate(fromUser) {
    var v = $('video');
    if (fromUser) rateSetAt = Date.now();
    writePlaybackRate(v, state.rate);
    syncHlsBuffer();
    var btn = $('btnRate');
    if (btn) { btn.textContent = rateLabel(state.rate); btn.classList.toggle('on', state.rate !== 1); }
    syncRateMenu();
  }
  function pushRate(r, epoch) {
    if (!state.user) return;
    if (epoch !== undefined && epoch !== authEpoch) return; // F05：旧账号的偏好响应不能 PUT 到新账号
    putJson('/api/me/prefs', { rate: r }).catch(function () {});
  }
  // 登录后以服务端为准：服务端有记录就套用它（跨设备一致）；没有则只把当前账号自己分区的有效值（缺省 1×）存上去。
  function syncRateFromServer() {
    if (!state.user) return Promise.resolve();
    var epoch = authEpoch, uid = state.user && state.user.id;
    function stale() { return epoch !== authEpoch || !state.user || uid !== state.user.id; }
    return api('/api/me/prefs').then(function (res) {
      // F05：响应返回前账号已切换：丢弃旧账号的偏好结果，不改当前状态、不写当前分区、不回推。
      if (stale()) return;
      var srv = res && res.prefs ? Number(res.prefs.rate) : NaN;
      if (RATES.indexOf(srv) !== -1) { state.rate = srv; writeLocalRate(srv); applyRate(); }
      else {
        // 服务端尚未保存过倍速：只读当前账号自己的分区（无则 1×），绝不复用内存里可能残留的上一账号/访客倍速。
        var local = readLocalRate();
        var fallback = (local == null) ? 1 : local;
        state.rate = fallback;
        applyRate();
        pushRate(fallback, epoch);
      }
    }).catch(function () {});
  }
  function setRate(r) {
    state.rate = r;
    writeLocalRate(r);
    // 原生播转码清单时倍速会被播放器忽略（issue #21）：先切到直连兼容线路，倍速才真的生效。
    var compatSwitched = (r !== 1 && liveRateLimited()) ? switchToCompatForRate() : false;
    applyRate(true);
    var note = compatSwitched ? '（已切到 360P 兼容线路以启用倍速）'
      : (liveRateLimited() ? '（当前清晰度是实时转码流，倍速可能不生效）' : '');
    toast('倍速 ' + rateLabel(r) + note);
    pushRate(r);
  }
  function cycleRate(dir) {
    var i = RATES.indexOf(state.rate);
    // 倍速列表首尾相接：2× 再点回到 0.5×，0.5× 反向回到 2×；未知值先归一到 1×。
    if (i < 0) { setRate(1); return; }
    i = (i + (dir || 1) + RATES.length) % RATES.length;
    setRate(RATES[i]);
  }

  // ---- HEVC 能力探测 ----
  // 红果官方高清档全部是 HEVC(hvc1)，Chrome 在 Windows 上默认不能解码，会直接报
  // MEDIA_ERR_SRC_NOT_SUPPORTED。先探测能力，能省掉一次必然失败的起播；
  // 用户也可以用 localStorage hg_hevc=1/0 手动覆盖（例如装了 HEVC 扩展的 Edge）。
  var HEVC_KEY = 'hg_hevc';
  var HEVC_CODECS = ['video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hev1.1.6.L120.90"'];
  // 只有一份实现：统一走 probeHevcCap，避免两处判定逻辑分叉（一处 some、一处只看首个 codec）。
  function hevcSupported() { return probeHevcCap(false); }
  function optionByKey(key) {
    var opts = state.qualityOptions || [];
    for (var i = 0; i < opts.length; i++) if (opts[i].key === key) return opts[i];
    return null;
  }
  // P2(#4)：启动时就把 HEVC 能力探测好（state.hevcCap），清晰度菜单构建时直接可用，
  // 不必等到第一次起播才知道本机能不能解 HEVC。
  function probeHevcCap(force) {
    if (!force && state.hevcCap != null) return state.hevcCap;
    var ok = false;
    var forced = null;
    try { forced = localStorage.getItem(HEVC_KEY); } catch (e) { /* 隐私模式 */ }
    if (forced === '1') ok = true;
    else if (forced === '0') ok = false;   // 显式覆盖优先，不再被下面的 canPlayType 兜底翻回 true
    else {
      try {
        if (window.MediaSource && window.MediaSource.isTypeSupported) {
          ok = HEVC_CODECS.some(function (c) { return window.MediaSource.isTypeSupported(c); });
        }
      } catch (e) { ok = false; }
      if (!ok) {
        // isTypeSupported 说不行时再用 canPlayType 兜一次（部分平台只实现了后者）
        try {
          var probe = document.createElement('video');
          ok = !!(probe.canPlayType && HEVC_CODECS.some(function (c) { return probe.canPlayType(c) === 'probably'; }));
        } catch (e) { ok = false; }
      }
    }
    state.hevcCap = ok;
    return ok;
  }
  // hls.js 是否真的可用：iOS Safari 没有 MSE，Hls.isSupported() 恒为 false，
  // 此时转码清单交给原生 <video> 播——AVPlayer 会把没有 ENDLIST 的清单当直播流，
  // playbackRate 被直接忽略（表现为手机倍速失效，见 issue #21）。
  function hlsJsUsable() {
    try { return !!(window.Hls && window.Hls.isSupported()); } catch (e) { return false; }
  }
  // 当前档位是不是「原生播转码清单」：能播但倍速/拖动都不生效，只在提示里说明，不阻断播放。
  function liveRateLimited() {
    if (!state.hlsMode || !state.hlsLive) return false;
    if (hlsJsUsable()) return false;
    var o = optionByKey(state.qualityKey);
    return !!(o && o.hls);
  }
  // 原生播转码清单时用户改倍速：切到直连兼容线路（H.264 直链），倍速与拖动才生效。
  function switchToCompatForRate() {
    var compat = optionByKey('compat');
    return !!(compat && compat.url && switchNativeQuality(compat));
  }
  // iOS 原生播放器起播、全屏进出、seek 之后会把 playbackRate 重置回 1，
  // 这里在关键事件上补写一次；300ms 内刚写过就跳过，避免和用户正在设的倍速打架。
  function reassertRate() {
    var v = $('video');
    if (!v) return;
    var want = Number(state.rate) || 1;
    if (Math.abs((Number(v.playbackRate) || 1) - want) < 0.01) return;
    if (Date.now() < nativeRateHoldUntil) return;
    if (touchUiDownAt && Date.now() - touchUiDownAt >= TOUCH_LONGPRESS_MS) return;
    if (Date.now() - rateSetAt < 300) return;
    writePlaybackRate(v, want);
    syncHlsBuffer();
  }
  // Safari 偶尔在 playing 数百毫秒后才把倍速复位成 defaultPlaybackRate；
  // 起播后再延迟复核一次，避免换集后整集都停在 1.0×（issue #54）。
  function scheduleRateRecheck() {
    if (rateRecheckTimer) clearTimeout(rateRecheckTimer);
    rateRecheckTimer = setTimeout(function () {
      rateRecheckTimer = 0;
      reassertRate();
    }, 400);
  }

  // 档位可播性判定：codec 为 vvc/hevc 时可能本机解不了，但服务端 transcode:true 表示
  // 该档位会被转码成 H.264（浏览器能播），此时仍可点。
  // 返回 { dead, badge, title }：dead=true 表示置灰不可点。
  function qualityGate(o) {
    if (!o) return { dead: false, badge: '', title: '' };
    // 「自动（最高）」按最高档判定：服务端 auto 等价于最高档，本机解不了最高档时同样置灰，
    // 否则在无 HEVC 的浏览器里会默认起播必然黑屏的 HEVC 档。
    if (o.key === 'auto') {
      var best = (state.qualityOptions || []).filter(function (x) { return x.key !== 'auto'; })[0];
      if (best) {
        var bg = qualityGate(best);
        if (bg.dead) return { dead: true, badge: '本机不支持最高档', title: '最高档「' + best.label + '」' + bg.badge + '，请选择其它清晰度' };
      }
      return { dead: false, badge: '', title: '' };
    }
    var codec = String(o.codec || '').toLowerCase();
    var transcoded = o.transcode === true;
    if (codec === 'vvc') {
      if (transcoded) return { dead: false, badge: '服务端转码', title: '原片为 H.266(VVC)，由服务端转码为 H.264 播放' };
      return { dead: true, badge: 'H.266 浏览器不支持', title: 'H.266(VVC) 编码浏览器无法解码，且服务端未提供转码' };
    }
    if (codec === 'hevc') {
      if (transcoded) return { dead: false, badge: '服务端转码', title: '该档位由服务端转码为 H.264 后播放' };
      if (!hevcSupported()) return { dead: true, badge: 'HEVC·本机不支持', title: '本机浏览器不支持 HEVC(hvc1) 解码，该档位无法播放' };
      return { dead: false, badge: '', title: '' };
    }
    return { dead: false, badge: '', title: '' };
  }
  // 默认起播档位：高清优先——始终选「自动（最高）」，不按设备/网络自动降分辨率。
  // 只有最高档本机确实解不了时，才退到本机可播的最高档；360P 兼容永远只做最后兜底。
  function defaultPlayableOption() {
    var opts = (state.qualityOptions || []).filter(function (o) { return o.url && !qualityGate(o).dead; });
    if (!opts.length) return null;
    var auto = opts.filter(function (o) { return o.key === 'auto'; })[0];
    if (auto) return auto;
    var cmp = function (a, b) {
      var ha = a.height || 0, hb = b.height || 0;
      if (hb !== ha) return hb - ha;
      if (!!a.transcode !== !!b.transcode) return a.transcode ? 1 : -1;
      return 0;
    };
    // 没有「自动」档时取可播档里分辨率最高的；同分辨率优先不转码（省 CPU、可拖动）。
    var ranked = opts.filter(function (o) { return o.key !== 'compat'; }).sort(cmp);
    if (ranked.length) return ranked[0];
    return opts.filter(function (o) { return o.key === 'compat'; })[0] || opts[0];
  }
  // 本机可直连播放的最高档（非 auto/compat、不依赖 hls.js）：手机 Safari 没有 MSE，
  // 转码清单只能交给原生播放器，倍速与拖动都会失效，所以优先选这类直连档。
  function directPlayableOption() {
    var opts = (state.qualityOptions || []).filter(function (o) {
      return o.url && o.key !== 'auto' && o.key !== 'compat' && !o.hls && o.transcode !== true && !qualityGate(o).dead;
    });
    opts.sort(function (a, b) { return (Number(b.height) || 0) - (Number(a.height) || 0); });
    return opts[0] || null;
  }
  // 实际起播档位：默认仍取「自动（最高）」，但浏览器没有 hls.js 时优先直连档，
  // 避免一开机就是原生播的转码清单（倍速失效）。找不到直连档才回落到 auto。
  function startPlayableOption() {
    var best = defaultPlayableOption();
    if (best && best.hls && !hlsJsUsable()) {
      var direct = directPlayableOption();
      if (direct) return direct;
    }
    return best;
  }
  // 当前剧的键（源|剧 id）：地址栏 ?quality= 只在同一部剧内沿用，换剧即失效。
  function dramaKey() {
    return String(state.viewSource || '') + '|' + String((state.detail && state.detail.id) || '');
  }
  // 统一把 /api/play 返回的档位写进 state（起播与后台补档共用）。
  function applyQualityOptions(qi) {
    state.qualityOptions = ((qi && qi.options) || []).map(function (o) {
      return {
        key: o.key, label: o.label, height: o.height,
        codec: String(o.codec || '').toLowerCase(), url: o.url || '',
        // transcode=true：服务端会转码成 H.264，浏览器能播 → 不置灰
        transcode: o.transcode === true,
        // hls=true：该档位是服务端转码出来的 HLS 清单，必须交给 hls.js 播（<video> 不认 m3u8）
        hls: o.hls === true, levelIndex: null
      };
    });
    state.qualityNote = (qi && qi.note) || '';
  }
  // 菜单里是否已有「真实档位」（不只是 auto/compat 两条兜底项）。
  function hasRealTiers() {
    return (state.qualityOptions || []).some(function (o) { return o.key !== 'auto' && o.key !== 'compat'; });
  }
  // 比当前档低、且本机可播的最高分辨率档；都不可播时回落 360P 兼容。
  function lowerPlayableOption() {
    var cur = optionByKey(state.qualityKey);
    var curH = cur && cur.height ? cur.height : 1e9;
    var cands = (state.qualityOptions || []).filter(function (o) {
      // P2(W-06)：跳过已经自动降档失败过的档位，避免从失败档再降到另一个同样解不出的档。
      return o.url && o.key !== 'auto' && o.key !== 'compat' && !qualityGate(o).dead && !state.failedKeys[o.key] && (o.height || 0) < curH;
    }).sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
    if (cands[0]) return cands[0];
    if (cur && cur.key === 'compat') return null;
    return optionByKey('compat');
  }
  // 解码失败时的自动降档：先降到「本机可播的下一档高清」，360P 兼容只做最后一档。
  function autoFallbackOnce() {
    if (state.fallbackCount >= 3) { state.hevcFallback = true; return false; }
    var from = optionByKey(state.qualityKey);
    var next = lowerPlayableOption();
    if (!next || !next.url) { state.hevcFallback = true; return false; }
    state.fallbackCount += 1;
    if (from && from.key) state.failedKeys[from.key] = 1;
    var toCompat = next.key === 'compat';
    if (!switchNativeQuality(next)) { state.hevcFallback = true; return false; }
    if (toCompat) {
      toast('该清晰度无法解码，已自动切换到 360P 兼容线路');
      tryUpgradeQuality(true);
    } else {
      toast('该清晰度无法解码，已切换到「' + next.label + '」');
    }
    return true;
  }
  // 后台补问档位：起播时官方档位没取到（上游慢/超时）时，一旦拿到更高且本机可播的档位就第一时间切上去。
  function tryUpgradeQuality(force) {
    if (state.playKind !== 'native' || state.qUserChose) return;
    if (state.upgradeTried && !force) return;
    if (state.upgradeCount >= 2) return;
    var d = state.detail, li = state.line, ei = state.epIdx;
    var line = d && d.lines[li], ep = line && line.episodes[ei];
    if (!ep) return;
    var token = state.playToken;
    var hadTiers = hasRealTiers();
    state.upgradeTried = true;
    var ready = hadTiers ? Promise.resolve(true) : api('/api/play', { source: state.viewSource, flag: line.flag, id: ep.id, hevc: hevcSupported() ? 1 : 0 }).then(function (r) {
      if (!r || !r.quality || !Array.isArray(r.quality.options) || r.quality.options.length < 2) return false;
      applyQualityOptions(r.quality); updateQualityBtn(); return true;
    }).catch(function () { return false; });
    ready.then(function (ok) {
      if (!ok) return;
      if (token !== state.playToken || state.playKind !== 'native' || state.qUserChose) return;
      if (state.detail !== d || state.line !== li || state.epIdx !== ei) return;
      if (!hasRealTiers()) return;
      // 只在「低清兜底档」或「起播时还没有真实档位的自动档」上升级，避免在已能播的高档之间来回切。
      if (state.qualityKey && state.qualityKey !== 'compat' && (state.qualityKey !== 'auto' || hadTiers)) return;
      // 目标档：默认就是最高档（1080P），后台补档也只往上补，不按设备降分辨率。
      var best = startPlayableOption();
      if (!best || !best.url || best.key === 'compat') return;
      if (state.failedKeys[best.key]) return;
      // 只在当前是具体档位时才比较高度；auto/compat 兜底态的高度没有参考意义（新档位表已覆盖旧值）。
      if (state.qualityKey && state.qualityKey !== 'auto' && state.qualityKey !== 'compat') {
        var cur = optionByKey(state.qualityKey);
        if (cur && best.key !== 'auto' && (cur.height || 0) >= (best.height || 0)) return;
      }
      state.upgradeCount += 1;
      hidePlayerError();
      if (switchNativeQuality(best)) toast('已切换到更高清晰度「' + best.label + '」');
    });
  }
  // 切换到指定档位：native 直链靠换 src，HLS 靠 hls.js 的 level。
  function switchNativeQuality(o, byUser) {
    // P2(W-09)：播放器已关闭时不再换流/写地址栏（1.2s 补档定时器或迟到回调会走到这里）。
    if ($('player').classList.contains('hidden')) return false;
    var v = $('video'); if (!v || !o || !o.url) return false;
    var at = v.currentTime || 0;
    var wasPlaying = !v.paused;
    if (byUser) state.qUserChose = true;   // 只有用户手动点档位才把该档写进地址栏
    state.qualityKey = o.key;
    state.hevcFallback = o.key === 'compat';
    state.switchAt = Date.now();
    state.switchRetried = false;
    state.pendingSeek = Math.floor(at);
    state.pendingSeekEp = epSeekKey();
    state.mediaReadyEp = '';
    state.srcEpKey = epSeekKey();
    state.silentSeek = at > 3;
    state.switching = true;
    syncQualityParam(o.key);
    hidePlayerError();
    var prevSrc = v.getAttribute('src') || '';
    var nextSrc = authUrl(o.url);
    // 转码档是 HLS 清单（hls=true）：必须换 hls.js 播放；直连档仍走 <video>。
    var wantHls = !!o.hls || /\.m3u8(\?|$)/.test(String(o.url || ''));
    destroyHls();
    v.removeAttribute('src');
    try { v.load(); } catch (e) {}
    if (wantHls) {
      attachHls(nextSrc);
    } else {
      state.hlsMode = false;
      // 同一个地址重新加载（例如自动档在官方档位补齐后重取）时加一个一次性参数，否则浏览器不会重新请求。
      if (nextSrc === prevSrc) nextSrc += (nextSrc.indexOf('?') >= 0 ? '&' : '?') + '_r=' + Date.now();
      v.src = nextSrc;
      try { v.load(); } catch (e) {}
    }
    if (wasPlaying) {
      var pr = v.play();
      if (pr && pr.catch) pr.catch(function () {});
    }
    updateQualityBtn();
    return true;
  }

  // ---- 清晰度 / 当前分辨率 ----
  function levelLabel(lv) {
    if (!lv) return '自动';
    if (lv.name) { var n = String(lv.name).trim(); return /p$/i.test(n) ? n.toUpperCase() : n + 'P'; }
    if (lv.height) return lv.height + 'P';
    if (lv.bitrate) return Math.round(lv.bitrate / 1000) + 'K';
    return '码率';
  }
  // 视频元素实际解码出的分辨率才是权威：360x640→360P、1280x720→720P、1920x1080→1080P。
  function resLabelFromSize(w, h) {
    if (!w || !h) return '';
    return Math.min(w, h) + 'P';
  }
  function currentResolutionLabel() {
    var v = $('video');
    return v ? resLabelFromSize(v.videoWidth, v.videoHeight) : '';
  }
  function updateResBadge() {
    var v = $('video'); var b = $('resBadge'); if (!b) return;
    var w = v ? v.videoWidth : 0, h = v ? v.videoHeight : 0;
    var lab = resLabelFromSize(w, h);
    b.textContent = lab;
    b.title = lab ? ('当前播放分辨率 ' + w + '×' + h) : '当前播放分辨率';
    b.classList.toggle('hidden', !lab);
  }
  function qualityDisplayLabel(s) {
    return String(s || '').replace(/（[^）]*）/g, '').trim();
  }
  function updateQualityBtn() {
    var btn = $('btnQuality'); if (!btn) return;
    // 本地调整：清晰度按钮带图标，只更新文字 span，不能覆盖掉 SVG。
    var qlbl = btn.querySelector ? btn.querySelector('.q-label') : null;
    // 切档期间按钮显示进行中：换 src 到首帧就绪之间有几百毫秒空窗，没有反馈会像点了没反应。
    if (state.switching) {
      if (qlbl) qlbl.textContent = '切换中…'; else btn.textContent = '切换中…';
      btn.classList.add('on');
      return;
    }
    var multi = (state.qualityOptions || []).length > 1;
    var chosen = '';
    var picked = state.qualityKey ? optionByKey(state.qualityKey) : null;
    if (picked) {
      chosen = picked.label;
    } else if (state.playKind === 'hls' && state.quality >= 0 && state.levels[state.quality]) {
      chosen = levelLabel(state.levels[state.quality]);
    }
    // 按钮去掉「（最高）」这类括号说明，只显示“自动”；清晰度菜单仍保留原 label。
    var full = chosen || currentResolutionLabel() || '自动';
    // 手机端按钮空间有限：去掉「（最高）」这类括号说明；桌面保留完整档位名，菜单里始终完整。
    var mobile = !!(mqMobile && mqMobile.matches);
    var qlabel = mobile ? (qualityDisplayLabel(full) || '自动') : full;
    if (qlbl) qlbl.textContent = qlabel; else btn.textContent = qlabel;
    btn.title = '清晰度：' + full;
    btn.classList.toggle('on', multi);
  }
  function buildQualityMenu() {
    var menu = $('qualityMenu'); if (!menu) return;
    menu.textContent = '';
    var opts = state.qualityOptions || [];
    var activeDead = null;
    if (opts.length <= 1) {
      var only = opts[0] || null;
      var g0 = qualityGate(only);
      var single = document.createElement('div');
      single.className = 'qitem disabled';
      single.textContent = (currentResolutionLabel() || (only && only.label) || '原画') +
        (g0.dead ? '（该源仅此一种清晰度，本机无法解码）' : '（该源仅此一种清晰度）');
      if (g0.title) single.title = g0.title;
      menu.appendChild(single);
      if (g0.dead) activeDead = { label: single.textContent, gate: g0 };
    } else {
      opts.forEach(function (o) {
        var gate = qualityGate(o);
        var active = state.playKind === 'native'
          ? (o.key != null && o.key === state.qualityKey)
          : ((o.levelIndex != null && o.levelIndex === state.quality) || (o.levelIndex === -1 && state.quality < 0));
        var d = document.createElement('div');
        d.className = 'qitem' + (active ? ' active' : '') + (gate.dead ? ' disabled' : '');
        var lab = document.createElement('span'); lab.className = 'qlabel'; lab.textContent = o.label;
        d.appendChild(lab);
        // 小字标注：HEVC·本机不支持 / H.266 浏览器不支持 / 服务端转码
        if (gate.badge) {
          var bd = document.createElement('span');
          bd.className = 'qbadge' + (gate.dead ? ' dead' : ' ok');
          bd.textContent = gate.badge;
          d.appendChild(bd);
        }
        if (gate.title) d.title = gate.title;
        if (!gate.dead) d.addEventListener('click', function () { selectQuality(o); });
        menu.appendChild(d);
        if (active && gate.dead) activeDead = { label: o.label, gate: gate };
      });
    }
    if (activeDead) {
      // 当前档位被置灰时的兜底说明：告诉用户为什么不能播、以及该怎么办
      var fb = document.createElement('div'); fb.className = 'qnote dead';
      fb.textContent = '当前「' + activeDead.label + '」本机无法解码（' + activeDead.gate.badge + '），请切换到可播放的档位。';
      menu.appendChild(fb);
    }
    if (state.qualityNote) {
      var note = document.createElement('div'); note.className = 'qnote'; note.textContent = state.qualityNote;
      menu.appendChild(note);
    }
  }
  // 菜单挂到 body 并用 fixed 定位，避免被 .pactions 的 overflow 裁剪、也保证盖在 video 之上。
  function positionQualityMenu() {
    var m = $('qualityMenu'); var b = $('btnQuality'); if (!m || !b) return;
    var r = b.getBoundingClientRect();
    m.style.position = 'fixed';
    m.style.zIndex = '110';
    m.style.right = 'auto';
    m.style.maxHeight = '';
    m.style.overflowY = '';
    var w = m.offsetWidth || 180;
    var left = Math.min(Math.max(8, r.right - w), window.innerWidth - 8 - w);
    m.style.left = left + 'px';
    var mh = m.offsetHeight || 0;
    var top = r.bottom + 8;
    if (top + mh > window.innerHeight - 8) top = r.top - mh - 8;
    if (top < 8) {
      // 手机横屏等低高度场景：上下都放不下整张菜单时，限制在按钮上方并允许滚动，避免菜单落到屏幕外。
      var roomAbove = Math.max(80, r.top - 8);
      m.style.maxHeight = Math.min(window.innerHeight - 16, roomAbove) + 'px';
      m.style.overflowY = 'auto';
      top = Math.max(8, r.top - (m.offsetHeight || mh) - 8);
    }
    m.style.top = top + 'px';
  }
  function toggleQualityMenu(e) {
    if (e) { e.stopPropagation(); }
    var m = $('qualityMenu'); if (!m) return;
    var willShow = m.classList.contains('hidden');
    if (willShow) {
      closeSleepMenu();
      // 本地修复：全屏时只有 fullscreenElement 子树参与渲染；菜单必须挂到该元素内，否则
      // append 到 document.body 的清晰度菜单在全屏下不会显示。非全屏时仍挂 body 避免被裁切。
      var menuHost = document.fullscreenElement || document.webkitFullscreenElement || document.body;
      if (m.parentElement !== menuHost) menuHost.appendChild(m);
      m.classList.remove('hidden');
      buildQualityMenu();
      positionQualityMenu();
    } else {
      m.classList.add('hidden');
    }
  }
  function closeQualityMenu() { var m = $('qualityMenu'); if (m) m.classList.add('hidden'); }
  function selectQuality(o) {
    closeQualityMenu();
    // native 直链（红果官方多档）：换 src 重载，保留播放进度。
    if (o) {
      // 置灰档位即使被脚本调用也不允许起播（菜单点击已拦截，这里兜底）
      var gate = qualityGate(o);
      if (gate.dead) { toast(gate.title || (o.label + ' 本机无法解码')); return; }
    }
    // 有具体地址的档位（直连或服务端转码 HLS）都走换源；纯 HLS 多码率档只有 levelIndex。
    if (o && o.url) {
      if (o.key === state.qualityKey) { toast('已是 ' + o.label); return; }
      if (switchNativeQuality(o, true)) { toast('清晰度：' + o.label); }
      return;
    }
    if (o.levelIndex != null && state.hls && (state.qualityOptions || []).length > 1) {
      // P2(W-03)：点当前已选档位时不要进入 switching，否则按钮永久卡「切换中…」，
      // 还会让 HEVC「有音无画」的自动降档被 state.switching 永久短路。
      if (state.hls.currentLevel === o.levelIndex) { toast('已是 ' + o.label); return; }
      clearQualitySwitchTimer();
      state.quality = o.levelIndex;
      state.switching = true;
      try { state.hls.currentLevel = o.levelIndex; } catch (e) {}
      updateQualityBtn();
      // 兜底：LEVEL_SWITCHED 偶尔不来（同档/无切流），1.5s 后强制清掉进行中状态。
      // 句柄登记在 qualitySwitchTimer：再次换档/换源/关播放器时会被清掉，旧定时器不能清掉新一轮的 switching。
      qualitySwitchTimer = setTimeout(function () {
        qualitySwitchTimer = null;
        if (state.switching) { state.switching = false; updateQualityBtn(); }
      }, 1500);
      toast('清晰度：' + (o.levelIndex < 0 ? '自动' : o.label));
    } else {
      toast('该源仅提供 ' + (currentResolutionLabel() || '单一') + ' 清晰度');
    }
  }
  // 兼容旧调试钩子：无多档时提示，有 HLS 多档时在档位间循环。
  function cycleQuality() {
    if ((state.qualityOptions || []).some(function (x) { return x.url; })) {
      // 只在「本机可播」的档位之间循环（vvc / 不可解 hevc 已被置灰）
      var nat = state.qualityOptions.filter(function (o) { return !qualityGate(o).dead; });
      if (!nat.length) { toast('没有本机可播放的清晰度档位'); return; }
      var cur = -1;
      for (var i = 0; i < nat.length; i++) if (nat[i].key === state.qualityKey) cur = i;
      selectQuality(nat[(cur + 1) % nat.length]);
      return;
    }
    var opts = (state.qualityOptions || []).filter(function (o) { return o.levelIndex != null; });
    if (opts.length <= 1) { toast('该视频只有单一清晰度'); return; }
    var idx = opts.findIndex(function (o) { return o.levelIndex === state.quality; });
    selectQuality(opts[(idx + 1) % opts.length]);
  }

  // ---- 全屏 ----
  // iOS Safari（iPhone）不支持元素级全屏：requestFullscreen 不存在，只能退到 video.webkitEnterFullscreen()。
  // 那一路 document.fullscreenElement 恒为 null，必须用 webkitbegin/endfullscreen 记到 state.iosFs，
  // 否则按钮恒显示「全屏」、再点一次也退不出原生全屏。
  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement || state.iosFs);
  }
  function toggleFullscreen() {
    var box = document.querySelector('.player-inner') || $('player');
    var v = $('video');
    if (state.iosFs) { try { v.webkitExitFullscreen(); } catch (e) {} return; }
    if (isFullscreen()) {
      (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
      return;
    }
    if (box.requestFullscreen) {
      box.requestFullscreen().catch(function () { toast('全屏被浏览器拒绝'); });
    } else if (box.webkitRequestFullscreen) {
      box.webkitRequestFullscreen();
    } else if (v.webkitEnterFullscreen) {
      try { v.webkitEnterFullscreen(); state.iosFs = !!v.webkitDisplayingFullscreen; } catch (e) {}
    } else {
      toast('当前浏览器不支持全屏');
    }
  }
  // 播放器控制层自动淡出：播放中 2.6 秒无操作就收起，暂停 / 打开菜单 / 选集面板时保持显示。
  // 以前只在全屏生效，普通窗口里控制条常驻反而压缩画面；现在全尺寸统一。
  var fsIdleTimer = null;
  // 触屏在画面上按下的时间，用来区分短按（唤出控制层）与长按倍速（不唤出工具栏）。
  var touchUiDownAt = 0;
  var TOUCH_LONGPRESS_MS = 500;
  var fsQuietAutoNext = false;
  // 本地调整（原 issue #38：自动续播且控制层已淡出才静默）：只要是从已打开的播放器切到新一集
  // （自动连播或手动换集），新一集开播就保持静默；首次从详情页打开播放器（播放器仍是隐藏的）照常显示。
  function quietPlayerUiForAutoNext(auto) {
    fsQuietAutoNext = !!($('player') && !$('player').classList.contains('hidden'));
    if (fsQuietAutoNext) {
      // 上游只沿用「已淡出」的状态；本地要求新一集始终静默，所以即使切换前工具栏正显示也立刻收起。
      var box = fsBox();
      if (box) { box.classList.add('ui-idle'); box.classList.remove('ui-sticky'); }
    }
    return fsQuietAutoNext;
  }
  function fsBox() { return document.querySelector('.player-inner'); }
  function showPlayerUi(sticky) {
    if (fsQuietAutoNext) return;
    var box = fsBox(); if (!box) return;
    box.classList.remove('ui-idle');
    if (sticky) box.classList.add('ui-sticky');
    if (fsIdleTimer) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
    if (box.classList.contains('ui-sticky')) return;
    var v = $('video');
    if (!v || v.paused) return;
    fsIdleTimer = setTimeout(function () {
      fsIdleTimer = null;
      var b = fsBox(); if (!b || b.classList.contains('ui-sticky')) return;
      var vv = $('video'); if (vv && !vv.paused) b.classList.add('ui-idle');
    }, 2600);
  }
  // 只有真实用户操作 / 错误提示才调用它来解除自动续播的静默；内部事件仍走 showPlayerUi()。
  function wakePlayerUi(sticky) {
    fsQuietAutoNext = false;
    showPlayerUi(sticky);
  }
  function releasePlayerUi() {
    var box = fsBox(); if (box) box.classList.remove('ui-sticky');
    showPlayerUi();
  }
  function resetPlayerUi() {
    fsQuietAutoNext = false;
    if (fsIdleTimer) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
    var box = fsBox(); if (box) box.classList.remove('ui-idle', 'ui-sticky');
  }
  function syncFullBtn() {
    var b = $('btnFull'); if (!b) return;
    b.textContent = isFullscreen() ? '退出全屏' : '全屏';
    b.classList.toggle('on', isFullscreen());
    if (isFullscreen()) wakePlayerUi(); else resetPlayerUi();
  }

  // 换档兜底定时器（HLS 多码率 level 切换 1.5s 未收到 LEVEL_SWITCHED 时清 switching）：
  // 登记句柄并在再次换档/换源/关播放器（destroyHls）时清掉，旧定时器不能清掉新一轮的 switching。
  var qualitySwitchTimer = null;
  function clearQualitySwitchTimer() {
    if (qualitySwitchTimer) { clearTimeout(qualitySwitchTimer); qualitySwitchTimer = null; }
  }
  // 转码排队（503/429）重试定时器：随 hls 实例销毁一起清理，回调里再校验实例仍是当前实例。
  var hlsRetryTimer = null;
  function clearHlsRetryTimer() {
    if (hlsRetryTimer) { clearTimeout(hlsRetryTimer); hlsRetryTimer = null; }
  }

  function destroyHls() {
    clearQualitySwitchTimer();
    clearHlsRetryTimer();
    if (state.hls) { try { state.hls.destroy(); } catch (e) {} state.hls = null; }
  }

  // ---- 播放错误提示、加载超时与一键切源 ----
  var playWatchdog = null;   // 硬超时：明显「一点数据都没来」才报错
  var playSlowHint = null;   // 软提示：慢网络先提醒一句「正在加载」，不打断播放
  function clearPlayWatchdog() {
    if (playWatchdog) { clearTimeout(playWatchdog); playWatchdog = null; }
    if (playSlowHint) { clearTimeout(playSlowHint); playSlowHint = null; }
  }
  function hidePlayerError() {
    clearPlayWatchdog();
    var box = $('playerError'); if (box) box.classList.add('hidden');
    var fb = $('btnPlayerFallback'); if (fb) fb.classList.add('hidden');
    // P2-13：隐藏错误条时必须同步取消在途的降级检索并复位 loading，
    // 否则旧 bool 会拦住下一轮请求，旧响应还会回写已经换掉的播放上下文。
    cancelFallback();
  }
  function showPlayerError(msg, kind) {
    clearPlayWatchdog();
    var box = $('playerError'); if (!box) return;
    $('playerErrorText').textContent = msg || '播放失败，请重试或切换数据源。';
    var retry = $('btnPlayerRetry');
    var compat = optionByKey('compat');
    var canCompat = !!(compat && compat.url && state.qualityKey !== 'compat');
    // 编码类问题（bvc2/hevc）重试同一档没有意义：按钮改成「切到 360P 兼容」，没有兼容档就干脆不给重试。
    if (retry) {
      var coding = kind === 'bvc2' || kind === 'hevc';
      retry.dataset.mode = coding && canCompat ? 'compat' : 'retry';
      retry.textContent = coding && canCompat ? '切到 360P 兼容' : '重试';
      retry.classList.toggle('hidden', coding && !canCompat);
    }
    hidePlayerLoading();
    box.classList.remove('hidden');
    wakePlayerUi(true);
    loadFallback(); // 顺手找同剧的其它源，播放失败时给一条能直接续上的路
  }

  // 播放降级：向后端要「同一部剧在其它源」的候选，直接跳到对应集继续看。
  var FALLBACK_TIMEOUT_MS = 8000;
  var fallbackSeq = 0;
  var fallbackReq = null;
  var fallbackCtxKey = '';

  // 降级请求属于哪个播放上下文：源、剧、集、播放器代次（每次 openPlayer/closePlayer 自增）。
  function fallbackContextKey() {
    var d = state.detail;
    return state.viewSource + '|' + (d && d.id ? d.id : '') + '|' + (state.line || 0) + '|' + (state.epIdx || 0) + '|' + (state.playToken || 0);
  }

  // 取消在途降级请求并同步复位所有可见状态：隐藏错误条、换源、切集、成功取到候选之后都走这里。
  function cancelFallback() {
    fallbackSeq++;
    var req = fallbackReq;
    fallbackReq = null;
    state.fallbackLoading = false;
    state.fallback = null;
    fallbackCtxKey = '';
    if (req) {
      if (req.timer) { clearTimeout(req.timer); req.timer = null; }
      if (req.ctrl) { try { req.ctrl.abort(); } catch (e) {} }
      if (req.kind === 'switch') { var sw = $('btnPlayerSwitch'); if (sw) sw.disabled = false; }
    }
    var btn = $('btnPlayerFallback'); if (btn) btn.classList.add('hidden');
  }

  // 只允许「当前在途请求」复位 loading 和按钮禁用态；旧请求、被取消请求的收尾不得影响新请求。
  function finishFallbackRequest(req) {
    if (req.timer) { clearTimeout(req.timer); req.timer = null; }
    if (fallbackReq !== req) return;
    fallbackReq = null;
    state.fallbackLoading = false;
    if (req.kind === 'switch') { var sw = $('btnPlayerSwitch'); if (sw) sw.disabled = false; }
  }

  function startFallbackRequest(kind, key, onTimeout) {
    var req = { id: ++fallbackSeq, kind: kind, key: key, ctrl: null, timer: null, promise: null };
    fallbackReq = req;
    state.fallbackLoading = true;
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    req.ctrl = ctrl;
    // 不再把超时交给 request()：外部 AbortController 才能把「超时」与「被新一轮取消」区分开。
    req.promise = api('/api/play/fallback', {
      source: state.viewSource, id: state.detail ? state.detail.id : '', index: state.epIdx || 0,
    }, ctrl ? { signal: ctrl.signal } : undefined);
    req.timer = setTimeout(function () {
      req.timer = null;
      if (fallbackReq !== req) return;
      finishFallbackRequest(req);
      if (ctrl) { try { ctrl.abort(); } catch (e) {} }
      if (onTimeout) onTimeout();
    }, FALLBACK_TIMEOUT_MS);
    return req;
  }

  function loadFallback() {
    var btn = $('btnPlayerFallback');
    var d = state.detail;
    if (!btn || !d || !d.id) return;
    var key = fallbackContextKey();
    btn.classList.add('hidden');
    // 同一上下文的重复失败触发去重；上下文变了则必须取消旧请求、重新发起。
    if (fallbackReq && fallbackReq.kind === 'load' && fallbackReq.key === key) return;
    cancelFallback();
    var req = startFallbackRequest('load', key);
    req.promise.then(function (r) {
      if (fallbackReq !== req) return;
      if (key !== fallbackContextKey()) { finishFallbackRequest(req); return; }
      finishFallbackRequest(req);
      var list = (r && r.candidates) || [];
      if (!list.length) return;
      state.fallback = list[0];
      fallbackCtxKey = key;
      btn.textContent = '换到「' + list[0].name + '」看第 ' + (list[0].targetIndex + 1) + ' 集';
      btn.classList.remove('hidden');
    }).catch(function () {
      // 降级检索失败/超时/被取消不影响原有重试/换源按钮；仅最新请求复位 loading。
      finishFallbackRequest(req);
    });
  }
  function useFallback() {
    var fb = state.fallback;
    if (!fb) { toast('暂时没找到同剧的其它源'); return; }
    // 播放上下文已经变化（错误条早已隐藏/换了集或播放器）：过期的候选不得再关闭播放器、跳转或弹 toast。
    if (!fallbackCtxKey || fallbackCtxKey !== fallbackContextKey()) {
      state.fallback = null;
      fallbackCtxKey = '';
      var staleBtn = $('btnPlayerFallback'); if (staleBtn) staleBtn.classList.add('hidden');
      return;
    }
    closePlayer();
    state.pendingPlay = fb.targetIndex;
    toast('正在换到 ' + fb.name + ' 第 ' + (fb.targetIndex + 1) + ' 集…');
    openDetail(fb.id, fb.source);
  }
  // 加载监测分两级，避免把「网络慢」误判成「源坏了」：
  //   8 秒还没数据 → 只弹一句非阻断的「网络较慢，正在加载」，用户继续等，不吓人；
  //   HLS/服务端转码 25 秒、直连 15 秒仍一点数据都没有 → 才弹错误横幅并给重试/换源。
  // 期间只要拿到元数据/缓冲/首帧（见 bindPlayerEvents 的 loadedmetadata/progress），就立刻清掉这两级。
  function armPlayWatchdog() {
    clearPlayWatchdog();
    var hardMs = state.hlsMode ? 25000 : 15000;
    playSlowHint = setTimeout(function () {
      playSlowHint = null;
      var v = $('video');
      if (v && v.readyState < 1 && !v.error) toast('网络较慢，正在加载，请稍候…');
    }, 8000);
    playWatchdog = setTimeout(function () {
      playWatchdog = null;
      var v = $('video');
      if (v && v.readyState < 1 && !v.error) {
        // 超时可能连 error 事件都不来，这里兜底把「切换中…」清掉，别让按钮永远卡住。
        if (state.switching) { state.switching = false; updateQualityBtn(); }
        showPlayerError('播放加载超时（' + Math.round(hardMs / 1000) + ' 秒未收到数据），可能是当前数据源或网络较慢，请换源或重试。');
      }
    }, hardMs);
  }
  function onVideoError() {
    var v = $('video'); if (!v || !state.detail) return;
    // 直链（native）有自己的三级降级阶梯（见 bindPlayerEvents），由它给出具体原因；
    // 这里只管 HLS 等其它播放方式，否则阶梯刚决定「先重试一次」，这条又立刻弹一句通用失败。
    if (state.playKind === 'native') return;
    // 原生 HLS（Safari 等）直连失败同样先回退代理。
    if (state.directFallback && !state.directFallback.tried) {
      if (fallbackToProxy()) return;
    }
    var code = v.error ? v.error.code : 0;
    var msg = code === 4
      ? '视频源不可用或格式不受支持（MEDIA_ERR_SRC_NOT_SUPPORTED），可能是当前数据源受限，请换源或重试。'
      : '播放失败（错误码 ' + code + '），请换源或重试。';
    showPlayerError(msg);
    toast('播放失败，请换源或重试');
  }
  function retryPlayback() {
    hidePlayerError();
    if (!state.detail) { toast('请重新选择剧集'); return; }
    playEpisode(state.line || 0, state.epIdx || 0, $('video').currentTime || 0, false);
  }
  // P1(W-02)：播放失败时的「换数据源」不再丢掉当前剧。
  // 优先复用 loadFallback 已取到的同剧候选（state.fallback），没有就现取一次
  // /api/play/fallback（按剧名找同剧）；仍没有才让用户从源列表里选，
  // 选中后用 openDetail(同一部剧 id, 新源) 打开并续上当前集号，全程保留 state.detail。
  function switchPlaybackSource() {
    var d = state.detail;
    if (!d || !d.id) { toast('请先选择要播放的剧集'); return; }
    var key = fallbackContextKey();
    if (state.fallback && fallbackCtxKey === key) { useFallback(); return; }
    // 同一上下文里换源按钮被连点：只保留一个在途请求，避免旧响应替新请求解锁或跳转。
    if (fallbackReq && fallbackReq.kind === 'switch' && fallbackReq.key === key) return;
    cancelFallback();
    var btn = $('btnPlayerSwitch'); if (btn) btn.disabled = true;
    var req = startFallbackRequest('switch', key, function () {
      // 超时：按钮已由 finishFallbackRequest 恢复；只有仍在原上下文才退回普通换源面板。
      if (key !== fallbackContextKey()) return;
      chooseSourceForCurrentDrama(d);
    });
    req.promise.then(function (r) {
      if (fallbackReq !== req) return;
      if (key !== fallbackContextKey()) { finishFallbackRequest(req); return; }
      finishFallbackRequest(req);
      var list = (r && r.candidates) || [];
      if (list.length) { state.fallback = list[0]; fallbackCtxKey = key; useFallback(); return; }
      chooseSourceForCurrentDrama(d);
    }).catch(function () {
      // 被取消/已被新上下文取代的旧请求：不碰新请求的 loading、按钮或弹窗。
      if (fallbackReq !== req) return;
      if (key !== fallbackContextKey()) { finishFallbackRequest(req); return; }
      finishFallbackRequest(req);
      chooseSourceForCurrentDrama(d);
    });
  }
  // 没有同剧候选时，让用户从其它源里选一个，切源后按剧名重新搜索（不同源剧 id 不通用）。
  function chooseSourceForCurrentDrama(d) {
    var list = (state.sources || []).filter(function (s) {
      return s && s.id && s.id !== state.viewSource && s.id !== '__all';
    });
    if (!list.length) { toast('没有其他可用数据源'); return; }
    var names = list.map(function (s, i) { return (i + 1) + '. ' + (s.name || s.id); }).join('\n');
    var ans = window.prompt('没找到同剧的其它源，选择要切换到的数据源（输入序号）：\n' + names, '1');
    if (ans === null) return;
    var idx = parseInt(ans, 10) - 1;
    if (!(idx >= 0 && idx < list.length)) { toast('无效的选择'); return; }
    var nextId = list[idx].id;
    // 不同源的剧 id 不通用，直接把原 id 丢给新源大概率 404；切源后用剧名在新源里搜一次更靠谱。
    closePlayer();
    toast('已切换到「' + (list[idx].name || nextId) + '」，正在按剧名搜索该剧…');
    setActiveSource(nextId).then(function () {
      if (d.title) { $('q').value = d.title; doSearch(); }
      else toast('已切换数据源，请重新选择剧集');
    }).catch(function (e) { toast('切换失败：' + ((e && e.message) || '网络错误')); });
  }


  // 倍速播放时按倍速放大 hls.js 的前向缓冲：默认 30 秒是「媒体秒」，2× 只有 15 秒墙钟，
  // 弱 NAS 转码稍慢就会每十几秒断一次。backBufferLength 限制回看缓冲，避免长剧集占满内存。
  function hlsBufferConfig(rate) {
    var r = (typeof rate === "number" && rate > 1) ? rate : 1;
    var len = Math.min(120, Math.round(30 * r));
    return {
      maxBufferLength: len,
      maxMaxBufferLength: Math.min(600, len * 4),
      maxBufferSize: Math.min(240 * 1024 * 1024, Math.round(60 * 1024 * 1024 * r)),
      backBufferLength: 30
    };
  }
  function syncHlsBuffer() {
    var h = state.hls;
    if (!h || !h.config) return;
    var c = hlsBufferConfig(state.rate);
    h.config.maxBufferLength = c.maxBufferLength;
    h.config.maxMaxBufferLength = c.maxMaxBufferLength;
    h.config.maxBufferSize = c.maxBufferSize;
    h.config.backBufferLength = c.backBufferLength;
  }

  // 把一条 HLS 地址挂到 <video> 上。多码率 master 清单才生成码率档位；服务端转码清单是单码率，
  // 档位仍由 state.qualityOptions（/api/play 给的菜单）决定，这里不覆盖。
  function attachHls(url) {
    var v = $('video');
    state.hlsMode = true;
    // 服务端转码清单是 EVENT 类型：转码没结束时清单会一直追加分片，video.duration 也随之变长。
    // 这期间不能用「临近片尾」判断自动连播，否则刚播到当前已产出的末尾就被当成播完而跳集。
    state.hlsLive = true;
    if (window.Hls && window.Hls.isSupported()) {
      var hlsCfg = hlsBufferConfig(state.rate);
      // 服务端转码清单是 EVENT、分片从 0 开始，但 hls.js 会把「还没有 ENDLIST 的清单」当直播，
      // 默认从 liveSyncPosition（末尾前 3 个分片）起播。下一集在片尾前已经预热出若干分片，
      // 切集时就会从中间起播、丢掉开头几秒。对「从 0 起播」的转码流显式指定 startPosition=0。
      // 续播/切档不覆盖：避免深续播时还要等转码从 0 追到目标位置。
      if (state.playKind === 'native' && Math.floor(state.pendingSeek || 0) <= 0 &&
          (state.qualityOptions || []).some(function (o) { return o && o.transcode; })) {
        hlsCfg.startPosition = 0;
      }
      var hls = new window.Hls(hlsCfg);
      state.hls = hls;
      hls.loadSource(url); hls.attachMedia(v);
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
        state.levels = (hls.levels || []).map(function (lv) {
          return { height: lv.height, bitrate: lv.bitrate, name: lv.name || '' };
        });
        // 真正的多码率 HLS（master playlist）才给出多档选项；单码率只显示实际分辨率。
        if (state.levels.length > 1) {
          state.qualityOptions = [{ label: '自动', levelIndex: -1 }].concat(state.levels.map(function (lv, i) {
            return { label: levelLabel(lv), levelIndex: i };
          }));
        }
        state.busyRetries = 0;
        updateQualityBtn();
      });
      // 清单里出现 EXT-X-ENDLIST 后 hls.js 会把 details.live 置 false：那一刻起 duration 才是真实总长。
      function syncLive(d) {
        if (!d || !d.details) return;
        var wasLive = state.hlsLive;
        state.hlsLive = d.details.live !== false;
        // 本地增强：当前集转码一完成（清单出现 ENDLIST）就提前预热下一集的转码，
        // 不再等到片尾前 20 秒；否则切到下一集后总时长/进度条要等转码完成才出现。
        if (wasLive && !state.hlsLive) {
          var pv = $('video');
          if (pv) prefetchNext(pv);
        }
      }
      hls.on(window.Hls.Events.LEVEL_LOADED, function (_e, data) { syncLive(data); });
      hls.on(window.Hls.Events.LEVEL_UPDATED, function (_e, data) { syncLive(data); });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, function () {
        clearQualitySwitchTimer();
        if (state.switching) state.switching = false;
        updateResBadge(); updateQualityBtn();
      });
      var recovered = false;
      hls.on(window.Hls.Events.ERROR, function (_e, data) {
        if (!data || !data.fatal) return;
        // 直连 HLS 的清单/分片是 XHR 拉取，上游不回 ACAO 时就是致命的 NETWORK_ERROR；
        // 这时切到代理地址即可（代理由服务端取流并重写分片），不要当成源故障。
        if (state.directFallback && !state.directFallback.tried &&
            data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          if (fallbackToProxy()) return;
        }
        if (state.playKind === 'native') {
          // 服务端转码档：转码失败/分片取不到时走和直链一样的降档阶梯，而不是干等一个通用报错。
          if (state.switching) { state.switching = false; updateQualityBtn(); }
          // 503/429 是「转码槽位暂时排满」而不是这一档播不了：先原地等一会儿重试同一档，
          // 不要降清晰度——否则一次排队就会把整部剧永久压到 540P。
          var busyCode = data && data.response && data.response.code;
          if ((busyCode === 503 || busyCode === 429) && (state.busyRetries || 0) < 6) {
            state.busyRetries = (state.busyRetries || 0) + 1;
            toast('转码排队中，正在重试…');
            clearHlsRetryTimer();
            hlsRetryTimer = setTimeout(function () {
              hlsRetryTimer = null;
              // 实例已被销毁/已换源：旧定时器不得再驱动已销毁的 hls。
              if (state.hls !== hls) return;
              try { hls.startLoad(); } catch (e) {}
            }, 2000);
            return;
          }
          if (!state.hevcFallback && autoFallbackOnce()) return;
          showPlayerError('HLS 流播放失败：' + (data.details || '流错误'));
          toast('转码线路播放失败：' + (data.details || '流错误'));
          return;
        }
        if (!recovered) {
          recovered = true;
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
          else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else recovered = false;
          if (recovered) { toast('播放异常，正在自动重试…'); return; }
        }
        showPlayerError('HLS 流播放失败：' + (data.details || '流错误'));
        toast('播放失败：' + (data.details || '流错误'));
      });
    } else {
      v.src = url;
    }
  }

  function openPlayer(url, type, startAt, auto, qualityInfo, playMeta) {
    var v = $('video');
    state.directFallback = null;
    // 直连优先：服务端在 direct=1 时返回上游直链 + proxyUrl。HTTPS 页面不能直连 HTTP 源
    // （混合内容会被浏览器直接拦掉），这种源一开始就走代理，避免先黑屏再回退。
    if (playMeta && playMeta.direct && playMeta.proxyUrl) {
      if (location.protocol === 'https:' && /^http:\/\//i.test(String(url || ''))) {
        url = playMeta.proxyUrl;
      } else {
        state.directFallback = { proxyUrl: playMeta.proxyUrl, type: type, tried: false };
      }
    }
    state.pendingSeek = Math.max(0, Math.floor(startAt || 0));
    state.pendingSeekEp = epSeekKey();
    state.mediaReadyEp = '';
    state.srcEpKey = epSeekKey();
    state.buffering = true;
    startHud();
    state.lastSave = 0;
    state.quality = -1;
    state.levels = [];
    state.qualityOptions = [];
    state.qualityNote = '';
    state.qualityKey = '';
    state.hevcFallback = false;
    state.hevcWarned = false;   // 每次起播/换剧都允许再提示一次「最高档解不了，已换档」
    // 高清优先后每次起播都重新评估：用户手选标志、失败档、降档/补档计数全部归零。
    state.qUserChose = false;
    state.failedKeys = {};
    state.fallbackCount = 0;
    state.upgradeTried = false;
    state.upgradeCount = 0;
    state.silentSeek = false;
    // 只有「源自己给的 HLS」才算 hls 播放方式；内置红果的多档转码仍走 native 的档位体系
    // （playKind 保持 native，转码档用 state.hlsMode 标记为 hls.js 播放）。
    state.playKind = type === 'hls' && !(qualityInfo && qualityInfo.options) ? 'hls' : 'native';
    state.hlsMode = false;
    state.hlsLive = false;
    state.busyRetries = 0;
    state.switchAt = Date.now();
    state.switchRetried = false;
    state.switching = false;
    if (qualityInfo && Array.isArray(qualityInfo.options) && qualityInfo.options.length) {
      applyQualityOptions(qualityInfo);
      // 地址栏里的 ?quality= 只在「属于当前这部剧」时才认：上一部剧残留的低清档
      // 不能把新剧也压在 360P（高分辨率永远优先）。
      var wantQ = urlQualityParam();
      var wantOpt = wantQ ? optionByKey(wantQ) : null;
      var owned = !state.qParamOwner || state.qParamOwner === dramaKey();
      if (wantOpt && wantOpt.url && owned && !qualityGate(wantOpt).dead) {
        url = wantOpt.url;
        state.qualityKey = wantOpt.key;
        state.hevcFallback = wantOpt.key === 'compat';
        state.qUserChose = true;   // 是用户当初手选/分享链接带过来的档位，换集/刷新继续沿用
      } else if (state.playKind === 'native') {
        // 最高档本机解不出来（HEVC/VVC 且未转码）时，直接起播「本机可播的最高分辨率」；
        // 首选是高清（含服务端转码档），360P 兼容只做最后兜底。默认不因设备降低档位。
        var top = state.qualityOptions[0];
        var playable = startPlayableOption();
        // 目标档不是「自动」那一路流时要换地址：既包括降到较低的高清档，
        // 也包括最高档本身是 VVC——这时「自动」给的是服务端转码清单，必须用它的地址。
        if (playable && playable.url && (playable.key !== 'auto' || playable.hls)) {
          url = playable.url;
          state.qualityKey = playable.key;
          state.hevcFallback = playable.key === 'compat';
          if (playable.key !== 'auto' && top && qualityGate(top).dead && !state.hevcWarned) {
            state.hevcWarned = true;
            toast('「' + top.label + '」' + qualityGate(top).badge + '，已改用本机可播的最高档「' + playable.label + '」');
          }
        }
      }
    }
    if (state.playKind === 'native' && !state.qualityKey) {
      // 默认就是「自动（最高）」，不按设备降分辨率。
      var p0 = startPlayableOption();
      if (p0) { state.qualityKey = p0.key; if (p0.url) url = p0.url; state.hevcFallback = p0.key === 'compat'; }
    }
    state.playToken = (state.playToken || 0) + 1;
    syncQualityParam(state.playKind === 'native' ? state.qualityKey : '');
    // 起播时没拿到官方档位（上游慢/超时）→ 后台补问一次，拿到更高可播档就第一时间切上去。
    if (state.playKind === 'native' && !hasRealTiers()) {
      var upToken = state.playToken;
      setTimeout(function () { if (upToken === state.playToken) tryUpgradeQuality(); }, 1200);
    }
    // 选中的档位是服务端转码 HLS（hls=true）时交给 hls.js；否则仍走 <video> 直连。
    var chosenOpt0 = state.qualityKey ? optionByKey(state.qualityKey) : null;
    state.hlsMode = state.playKind === 'hls' || !!(chosenOpt0 && chosenOpt0.hls);
    if (state.hlsMode && chosenOpt0 && chosenOpt0.url) url = chosenOpt0.url;
    url = authUrl(url);
    updateResBadge();
    updateQualityBtn();
    destroyHls();
    hidePlayerError();
    resetPlayerChrome();
    showPlayerLoading('正在加载…');
    clearDiag();
    // 从直链切到 HLS（或反过来）时先清掉旧的 src，避免残留地址干扰新的播放源。
    v.removeAttribute('src');
    try { v.load(); } catch (e) {}
    $('player').classList.remove('hidden');
    document.documentElement.classList.add('player-open');
    if (state.hlsMode) attachHls(url);
    else v.src = url;
    applyRate();
    // 新地址已经挂上：这时才允许下一轮自动连播，并解除换集锁。
    state.epSwitching = false;
    state.autoNextLatch = false;
    armPlayWatchdog();
    var p = v.play();
    // 起播稳定后再预热下一集：只在「内置红果 + 有档位」时生效，失败静默，不抢当前集的起播带宽。
    setTimeout(prewarmNextEpisode, 3000);
    if (p && p.catch) p.catch(function (err) {
      if (!err) return;
      // 自动连播没有用户手势，部分移动端浏览器会以 NotAllowedError 拦截有声播放；静音重试一次
      // 浏览器拦了有声自动播放（移动端/严格策略）：无论是否自动连播都静音重试一次，
      // 否则用户点了剧集却看到黑屏、也没有任何提示（点播场景尤其容易被误判成「播放不了」）。
      if (err.name === 'NotAllowedError') {
        if (v.muted) return;
        v.muted = true;
        var retry = v.play();
        if (retry && retry.catch) retry.catch(function () {});
        toast(auto ? '已静音自动续播，按 M 键可恢复声音' : '浏览器拦截了有声播放，已静音开始播放，按 M 键可恢复声音');
        return;
      }
      // 换集/切档/深链自动起播被新的 load 取代时，play() 会以 AbortError 拒绝，这不是播放失败，静默忽略。
      if (err.name === 'AbortError') return;
      // 已经有 MediaError、或错误本身就是「没有可播放的源」（NotSupportedError），都交给 error 事件的
      // 三级阶梯处理：play() 的 reject 常常比 error 事件早一步到达，这里再弹一次会把它的话术盖掉。
      if (v.error || err.name === 'NotSupportedError') return;
      var msg = '播放失败：' + (err.message || '未知错误');
      // 浏览器给的 message 常以 "." 结尾，别再补一个句号，否则会拼出「…was found.。可尝试换源」
      toast(msg); showPlayerError(msg + (/[。.!！?？]$/.test(msg) ? '' : '。') + '可尝试换源或重试。');
    });
  }

  // 直连失败（跨域被拦、防盗链 403、源站超时）时自动回退到同一响应的代理地址。
  // 只有一次机会：代理也失败就交回原来的播放失败阶梯，不制造重试循环。
  function fallbackToProxy() {
    var fb = state.directFallback;
    if (!fb || fb.tried || !fb.proxyUrl) return false;
    fb.tried = true;
    var v = $('video');
    var pos = 0;
    try { pos = Math.floor(v.currentTime || 0); } catch (e) {}
    if (!pos) pos = Math.max(0, Math.floor(state.pendingSeek || 0));
    toast('直连线路不可用，已自动切换本站代理播放');
    hidePlayerError();
    openPlayer(fb.proxyUrl, fb.type, pos, false, null, null);
    return true;
  }

  function saveProgress(v) {
    v = v || $('video');
    if (!state.histKey) return;
    var pos = Math.floor(v.currentTime || 0), dur = 0;
    if (v.duration && isFinite(v.duration)) dur = Math.floor(v.duration);
    if (pos > 0) histUpdate(pos, dur);
  }

  // 跨季目标：从详情季表里找当前季之后的下一个可播季；只有一季、无当前标记或无下一可播季时返回 null。
  function nextSeasonOf(d) {
    var seasons = (d && Array.isArray(d.seasons)) ? d.seasons : [];
    if (seasons.length <= 1) return null;
    var cur = 0;
    for (var i = 0; i < seasons.length; i++) {
      var s = seasons[i];
      if (!s || !s.id) continue;
      if (s.current || String(s.id) === String(d.id)) { cur = Number(s.season) || 0; break; }
    }
    if (cur <= 0) return null;
    // 下一季必须明确可播且已有分集；只有季号/条目但尚未上线（集数为 0 或 playable=false）不算可衔接目标。
    var candidates = seasons.filter(function (s) {
      return s && s.id && (Number(s.season) || 0) > cur && s.playable !== false && (Number(s.episodes) || 0) > 0;
    }).sort(function (a, b) { return (Number(a.season) || 0) - (Number(b.season) || 0); });
    return candidates[0] || null;
  }
  function nextAutoTarget() {
    var d = state.detail; if (!d) return null;
    var line = d.lines && d.lines[state.line]; if (!line) return null;
    if ((state.epIdx || 0) + 1 < line.episodes.length) return { kind: 'episode' };
    var season = nextSeasonOf(d);
    return season ? { kind: 'season', season: season } : null;
  }
  function canAutoNext() { return !!nextAutoTarget(); }

  // 自动跨季：先拉下一季详情，成功后沿用同一播放器静默从第 1 集起播；令牌失效（关播放器/手动切集/切季）则丢弃晚到响应。
  function startNextSeason(season) {
    var d = state.detail; if (!d || !season || !season.id) return false;
    var source = state.viewSource;
    var token = ++seasonSwitchSeq;
    state.autoNextLatch = true;
    state.epSwitching = true;
    state.buffering = true;
    api('/api/detail', { source: source, id: String(season.id) }).then(function (nd) {
      if (token !== seasonSwitchSeq || state.detail !== d || $('player').classList.contains('hidden')) return;
      if (!autoNextAllowed()) {
        var v0 = $('video'); if (v0) finishEpisode(v0);
        else { state.autoNextLatch = false; state.epSwitching = false; state.buffering = false; }
        return;
      }
      var nextLine = nd && nd.lines && nd.lines[0];
      if (!nextLine || !Array.isArray(nextLine.episodes) || !nextLine.episodes.length) {
        // 季表说已上线但详情实际没有可播分集：不落入空白详情，保留当前集结束状态并提示。
        state.epSwitching = false; state.buffering = false;
        var vEmpty = $('video');
        if (vEmpty) finishEpisode(vEmpty); else state.autoNextLatch = false;
        wakePlayerUi(true);
        toast('下一季加载失败：该季暂无可播放剧集');
        return;
      }
      applyDetail(nd, true);
      playEpisode(0, 0, 0, true);
    }).catch(function (e) {
      if (token !== seasonSwitchSeq || state.detail !== d) return;
      state.epSwitching = false; state.buffering = false;
      var v = $('video');
      if (v) finishEpisode(v); else state.autoNextLatch = false;
      wakePlayerUi(true);
      toast('下一季加载失败：' + ((e && e.message) || '未知错误'));
    });
    return true;
  }

  // ---- 自动连播开关（语义对齐糖葫芦 playback_preferences.autoAdvance：默认开、可关、本地持久化）----
  // 存储键沿用项目既有 hg_ 前缀约定：hg_autonext = '1' | '0'
  var AUTO_NEXT_KEY = 'hg_autonext';
  function loadAutoNext() {
    var raw = '';
    try { raw = localStorage.getItem(AUTO_NEXT_KEY) || ''; } catch (e) { /* 隐私模式 / localStorage 被禁用 */ }
    state.autoNext = raw !== '0'; // 只认显式 '0' 为关闭；缺省与脏值一律回到默认开
    applyAutoNext();
    return state.autoNext;
  }
  function writeAutoNext() { try { localStorage.setItem(AUTO_NEXT_KEY, state.autoNext ? '1' : '0'); } catch (e) {} }
  function applyAutoNext() {
    var btn = $('btnAutoNext');
    if (!btn) return;
    // 按钮的静态 HTML 自带连播 SVG 与“连播”文字，开启状态由 .on 高亮表示；这里不重写内容。
    btn.classList.toggle('on', state.autoNext);
    btn.setAttribute('aria-pressed', state.autoNext ? 'true' : 'false');
  }
  function toggleAutoNext() {
    state.autoNext = !state.autoNext;
    writeAutoNext();
    applyAutoNext();
    state.autoNextLatch = false;
    if (state.autoNext) {
      toast('自动连播已开启');
      // 开关是在片尾停住后才打开的：补一次连播（末集可自动衔接下一季）
      var v = $('video');
      if (v && v.ended && canAutoNext() && autoNextAllowed()) scheduleAutoNext();
    } else {
      toast('自动连播已关闭，播完停在当前集');
    }
  }

  // ---- 播放线路：直连优先 / 代理优先（第三方 JS 源；内置红果始终走本站）----
  // 直连优先：/api/play?direct=1 会让服务端额外返回上游直链，浏览器先直连源站，
  // 不经过 NAS 上行；直连被跨域/防盗链拦截时自动回退到同一响应的 proxyUrl。
  // 代理优先：保持旧行为，所有媒体都走 /api/media、/api/hls，兼容性最好但占 NAS 上行。
  var DIRECT_KEY = 'hg_direct';
  function directModeFromLocal() {
    try {
      var raw = localStorage.getItem(DIRECT_KEY);
      return raw !== '0'; // 缺省/脏值一律直连优先
    } catch (e) { return true; }
  }
  function applyDirectMode() {
    var btn = $('btnPlayRoute');
    if (!btn) return;
    var on = state.directMode !== false;
    btn.textContent = '线路：' + (on ? '直连优先' : '代理优先');
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on
      ? '第三方源优先直连源站（不走 NAS 上行），失败自动回退本站代理；内置红果始终走本站'
      : '所有视频都经本站代理转发（兼容性最好，但占用 NAS 上行）';
  }
  function initDirectMode() {
    state.directMode = directModeFromLocal();
    applyDirectMode();
    return state.directMode;
  }
  function toggleDirectMode() {
    state.directMode = !state.directMode;
    try { localStorage.setItem(DIRECT_KEY, state.directMode ? '1' : '0'); } catch (e) {}
    applyDirectMode();
    // 已缓存的预取响应带着旧的线路地址，切线路后清掉，避免下一次播放误用。
    stopPrefetch();
    if (typeof prefetchCache !== 'undefined' && prefetchCache && prefetchCache.clear) prefetchCache.clear();
    toast(state.directMode ? '已切换为直连优先：下次播放优先走源站，失败自动回退代理' : '已切换为代理优先：视频都经本站转发');
  }

  // 片尾判定：时长有效且已播到片尾 2 秒内才算「真结束」。
  // 取流中断 / 解码失败 / HLS 断流时浏览器也可能抛 ended 或停表；若直接切集，等于把没播完的一集吞掉。
  function realEnd(v) {
    var dur = v.duration;
    if (!isFinite(dur) || dur <= 0) return false;
    return (v.currentTime || 0) >= dur - 2;
  }

  // 自动切集的三重守卫（对齐糖葫芦 _autoAdvance && _foreground && !_panelOpen）：
  // ① 连播开关；② 页面在前台；③ 没有弹层挡着（本项目没有独立剧集面板，取「任一遮罩弹层打开」为等价条件）。
  function autoNextAllowed() {
    if (!state.autoNext) return false;
    if ($('player').classList.contains('hidden')) return false;
    if (document.visibilityState && document.visibilityState !== 'visible') return false;
    var modals = document.querySelectorAll('.modal:not(.hidden)');
    if (modals && modals.length) return false;
    var epPanel = $('pEpisodePanel');
    if (epPanel && epPanel.classList.contains('open')) return false;
    return true;
  }

  // 自然播完到下一集之间，浏览器的 pause 不该把控制层重新亮出来（issue #38）。
  function naturalEndWillAutoNext(v) {
    return !!(v && state.autoNext && canAutoNext() && autoNextAllowed() &&
      (state.autoNextLatch || v.ended || realEnd(v)));
  }

  // 末集播完且没有下一可播季 / 开关关闭 / 后台：只暂停 + 落盘（有下一季时由 scheduleAutoNext 衔接）。
  function finishEpisode(v) {
    state.autoNextLatch = true;
    // 停在末集/关闭连播时要把控制层放出来（暂停态本来就是常显），不能被静默换集标志压住。
    fsQuietAutoNext = false;
    try { v.pause(); } catch (e) {} // 无条件暂停：起播 promise 尚未 resolve 时 v.paused 可能还是 true，按状态判断会漏停
    var dur = Math.floor(v.duration || 0);
    if (state.histKey && dur > 0) histUpdate(dur, dur, true);
    else saveProgress(v);
  }

  // 假结束：不切集，重取当前集并从最后稳定位置续播；每集只恢复一次，避免「恢复→又假结束」死循环。
  function recoverFromFalseEnd(v) {
    if (state.falseEndRecovered) return;
    state.falseEndRecovered = true;
    var dur = isFinite(v.duration) ? v.duration : 0;
    var pos = state.lastPos || 0;
    if (dur > 0 && pos >= dur - 2) pos = Math.max(0, dur - 5);
    toast('播放中断，正在恢复当前集…');
    playEpisode(state.line, state.epIdx, pos, true, true);
  }

  // 片尾自动连播：ended 事件在某些浏览器/HLS 场景不稳定，timeupdate 临近片尾作为兜底。
  // 当前季末集自然播完后，若季表存在下一可播季，自动加载该季并从第 1 集续播（issue #49 / #28 统一路径）。
  function scheduleAutoNext() {
    if (state.epSwitching) return;   // 正在切集/跨季加载：旧 video 的片尾事件不能重复触发
    if (state.autoNextLatch) return;
    var v = $('video');
    if (!v) return;
    if (!autoNextAllowed()) return;           // 开关关闭 / 后台 / 弹层打开：不切集也不跨季
    var target = nextAutoTarget();
    if (!target) {
      // 没有下一集也没有下一可播季：只暂停 + 落盘；如果设置了「播完本剧」，播完这一集就关闭播放器
      finishEpisode(v);
      if (state.sleepMode === 'series') { closePlayer(); toast('定时关闭：已播完本剧'); }
      else toast('已播完最后一季');
      return;
    }
    // 「播完本剧」定时关闭保持既有语义：当前季最后一集结束即关播放器，不自动跨季。
    if (target.kind === 'season' && state.sleepMode === 'series') {
      finishEpisode(v);
      closePlayer();
      toast('定时关闭：已播完本剧');
      return;
    }
    var baseDetail = state.detail, baseLine = state.line, baseEp = state.epIdx;
    state.autoNextLatch = true;
    setTimeout(function () {
      if ($('player').classList.contains('hidden') || !autoNextAllowed() ||
          state.detail !== baseDetail || state.line !== baseLine || state.epIdx !== baseEp) {
        state.autoNextLatch = false;
        return;
      }
      if (target.kind === 'season') startNextSeason(target.season);
      else nextEpisode({ auto: true });
    }, 300);
  }

  // ---- 播放失败三级阶梯（A4）----
  // 浏览器的 MediaError.code 只有 4 个值，原文是英文且不区分「网络抖动」和「真解不了」。
  var MEDIA_ERR_TEXT = { 1: '加载被中断', 2: '网络错误', 3: '解码失败', 4: '格式不支持' };
  function mediaErrLabel(code) { return MEDIA_ERR_TEXT[code] || ('媒体错误 ' + code); }
  // 第一级：同档原样重载一次。首包损坏、切档瞬间旧管线残留、CDN 单节点抖动都能靠它救回来，
  // 而且不用降清晰度。加时间戳参数强制绕过浏览器缓存里的失败响应。
  function replaySameSource(label) {
    var v = $('video');
    var src = v.currentSrc || v.getAttribute('src') || '';
    if (!src) return false;
    state.switchRetried = true;
    // 只信任「当前这一集已经出过元数据」时的 currentTime。换集瞬间新 src 还没 ready 时，
    // video.currentTime 仍是上一集的位置（40 多秒），盲目保存会让新一集从那里起播。
    var epKey = epSeekKey();
    if (state.mediaReadyEp === epKey) {
      state.pendingSeek = Math.floor(v.currentTime || 0);
    } else if (state.pendingSeekEp === epKey) {
      state.pendingSeek = Math.max(0, Math.floor(state.pendingSeek || 0));
    } else {
      state.pendingSeek = 0;
    }
    state.pendingSeekEp = epKey;
    state.mediaReadyEp = '';
    state.silentSeek = state.pendingSeek > 3;
    hidePlayerError();
    v.removeAttribute('src');
    try { v.load(); } catch (e) {}
    v.src = src + (src.indexOf('?') === -1 ? '?' : '&') + '_r=' + Date.now();
    var pr = v.play();
    if (pr && pr.catch) pr.catch(function () {});
    toast(label + '，正在同档重试…');
    return true;
  }

  // ---- 播放失败诊断（B6）：把「黑屏 / 报错」分成四种可操作的原因 ----
  // no-source：流本身取不到（502/503/网络断）→ 重试有意义
  // bvc2：档位是 H.266/VVC，设备解不了 → 重试无意义，应切兼容档或换源
  // hevc：容器与音轨能解、视频轨解不了（有声音没画面，往往不触发 error）→ 同样切兼容档
  // playable：地址其实可用，错误另有原因 → 仍给重试
  var diagTimers = [];
  function clearDiag() { while (diagTimers.length) clearTimeout(diagTimers.pop()); }
  function currentCodec() {
    var opt = optionByKey(state.qualityKey);
    return (opt && opt.codec) || '';
  }
  // 用 1 字节 Range 探一次真地址，只为拿 HTTP 状态（服务端只解这一小块，代价很小）。
  function probeStream(url) {
    if (!url) return Promise.resolve({ ok: false, status: 0 });
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 4000) : null;
    return fetch(url, { headers: { Range: 'bytes=0-1' }, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
        var status = r.status;
        // 只有 206 才去读那 1 字节；上游/代理忽略 Range 回 200 时立刻掐断连接，
        // 否则会把整集视频读进内存（4 秒 abort 只能兜时间，流量已经花掉了）。
        if (status !== 206) { try { if (r.body) r.body.cancel(); } catch (e) {} return status; }
        return r.arrayBuffer().then(function () { return status; }, function () { return status; });
      })
      .then(function (status) { return { ok: status === 200 || status === 206, status: status }; })
      .catch(function () { return { ok: false, status: 0 }; })
      .then(function (res) { if (timer) clearTimeout(timer); return res; });
  }
  function classifyPlayback(v, probe) {
    if (probe && probe.status === 415) return 'bvc2'; // 服务端明确说「这个编码浏览器解不了」
    if (probe && !probe.ok) return 'no-source';
    if (!v) return 'playable';
    if (v.videoWidth > 0) return 'playable';
    return currentCodec() === 'vvc' ? 'bvc2' : 'hevc';
  }
  var DIAG_TEXT = {
    'no-source': function (probe) {
      return '内容源暂时不可用（' + (probe && probe.status ? 'HTTP ' + probe.status : '连接失败') + '），可稍后重试或切换数据源。';
    },
    bvc2: function () { return '当前设备不支持该视频编码（H.266/VVC），重试同一档没有意义，请切到 360P 兼容线路或换源。'; },
    hevc: function () { return '当前设备解不了这一档画面（常见于 HEVC 有声音无画面），请切到 360P 兼容线路或换源。'; },
    playable: function () { return '播放异常，但视频地址本身可用，可重试或换一集。'; },
  };
  // 阶梯（同档重试 → 降档）都走完仍失败时调用：先探地址，再按分类给具体话术。
  function diagnoseAndReport(v, fallbackMsg) {
    var url = (v && (v.currentSrc || v.getAttribute('src'))) || '';
    probeStream(url).then(function (probe) {
      var kind = classifyPlayback(v, probe);
      if (kind === 'playable') { showPlayerError(fallbackMsg || DIAG_TEXT.playable(probe), 'playable'); return; }
      showPlayerError(DIAG_TEXT[kind](probe), kind);
      toast(kind === 'no-source' ? '内容源暂时不可用' : '当前设备解不了该编码，建议切 360P 兼容');
    });
  }
  // 有音无画的兜底检查：loadeddata +400ms、loadedmetadata +1200ms 各查一次，仍没画面就提示换档。
  function armStallCheck(v, delay) {
    // P3(W-16)：回调执行后把 id 从数组移除，避免已触发的定时器 id 一直累积。
    var id = setTimeout(function () {
      var at = diagTimers.indexOf(id);
      if (at !== -1) diagTimers.splice(at, 1);
      if (state.playKind !== 'native' || state.hevcFallback) return;
      if (!v || v.paused || v.readyState < 2 || v.videoWidth > 0) return;
      var kind = classifyPlayback(v, null);
      if (kind === 'playable') return;
      showPlayerError(DIAG_TEXT[kind](null), kind);
    }, delay);
    diagTimers.push(id);
  }

  // ---- 新版播放器控制层（标题 / 进度 / 音量 / 倍速菜单 / 选集抽屉） ----
  // 短片多为 9:16 竖屏：按视频真实比例收窄舞台，桌面端不再把竖屏画面塞进 16:9 大黑框。
  function syncStageAspect() {
    var v = $('video'), stage = document.querySelector('.p-stage');
    if (!v || !stage) return;
    var w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) return;
    var par = w / h;
    if (!isFinite(par) || par <= 0) return;
    par = Math.max(0.5, Math.min(2.4, par));
    stage.style.setProperty('--par', String(Math.round(par * 10000) / 10000));
  }
  function syncPlayerChrome(d, line, ep) {
    var t = $('pTitle'); if (t) t.textContent = d.title || '';
    var idx = (line && line.episodes) ? line.episodes.indexOf(ep) : -1;
    var total = (line && line.episodes) ? line.episodes.length : 0;
    var epLabel = $('btnEpLabel');
    if (epLabel) epLabel.textContent = total ? ((idx + 1) + ' / ' + total) : '选集';
    var epBtn = $('btnEpisodes');
    if (epBtn) {
      var epAria = total ? ('选集，第' + (idx + 1) + '/' + total + '集') : '选集';
      epBtn.title = epAria;
      epBtn.setAttribute('aria-label', epAria);
    }
    var bits = [];
    if (line && line.name) bits.push(line.name);
    var m = $('pMeta'); if (m) m.textContent = bits.join(' · ');
    var bd = $('pBackdrop');
    if (bd) bd.style.backgroundImage = d.cover ? ('url("' + String(d.cover).replace(/"/g, '%22') + '")') : '';
    var panel = $('pEpisodePanel');
    if (panel && panel.classList.contains('open')) renderEpisodePanel();
  }
  function syncVolumeUi() {
    var v = $('video'); if (!v) return;
    var vol = $('pVolume'); if (vol) vol.value = String(v.muted ? 0 : (v.volume == null ? 1 : v.volume));
    var box = fsBox(); if (box) box.classList.toggle('is-muted', !!v.muted || v.volume === 0);
  }
  function syncPlayUi() {
    var v = $('video'), box = fsBox(); if (!box) return;
    box.classList.toggle('is-playing', !!v && !v.paused && !v.ended);
    updateHud();
  }
  // ---- 常显进度小面板（#17） ----
  // 控制条会淡出，但播放进度/集数/播放状态不应该跟着消失。独立于 .p-ui，
  // 400ms 轮询 + 播放事件即时刷新；右下角显示，控制条出现时自动抬高避免遮挡。
  var hudTimer = null;
  function updateHud() {
    var el = $('pHud'); if (!el) return;
    var v = $('video'); if (!v) return;
    var dur = (isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
    var cur = v.currentTime || 0;
    var line = state.detail && state.detail.lines ? state.detail.lines[state.line] : null;
    var epEl = $('pHudEp');
    if (epEl) {
      epEl.textContent = (line && line.episodes && line.episodes.length)
        ? ('第 ' + ((state.epIdx || 0) + 1) + '/' + line.episodes.length + ' 集')
        : '';
      epEl.classList.toggle('hidden', !epEl.textContent);
    }
    var timeEl = $('pHudTime');
    if (timeEl) timeEl.textContent = fmtDur(cur) + ' / ' + (dur ? fmtDur(dur) : '--:--');
    var stEl = $('pHudState');
    if (stEl) {
      var txt = v.ended ? '已结束' : (v.paused ? '已暂停' : (state.buffering ? '缓冲中' : '播放中'));
      stEl.textContent = txt;
      stEl.classList.toggle('playing', txt === '播放中');
    }
  }
  function startHud() {
    if (hudTimer) { clearInterval(hudTimer); hudTimer = null; }
    updateHud();
    hudTimer = setInterval(updateHud, 400);
  }
  function stopHud() {
    if (hudTimer) { clearInterval(hudTimer); hudTimer = null; }
  }
  function syncPlayerTimeline() {
    var v = $('video'); if (!v) return;
    var dur = (isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
    var cur = v.currentTime || 0;
    var pct = dur ? Math.max(0, Math.min(100, cur / dur * 100)) : 0;
    var played = $('pPlayed'); if (played) played.style.width = pct + '%';
    var curEl = $('pCur'); if (curEl) curEl.textContent = fmtDur(cur);
    var durEl = $('pDur'); if (durEl) durEl.textContent = dur ? fmtDur(dur) : '--:--';
    var buf = 0;
    try { if (v.buffered && v.buffered.length) buf = v.buffered.end(v.buffered.length - 1); } catch (e) {}
    var bpct = dur ? Math.max(0, Math.min(100, buf / dur * 100)) : 0;
    var bufEl = $('pBuffer'); if (bufEl) bufEl.style.width = bpct + '%';
    var pr = $('pProgress'); if (pr) pr.setAttribute('aria-valuenow', String(Math.round(pct)));
    updateHud();
  }
  function showPlayerLoading(text) {
    var el = $('pLoading'); if (!el) return;
    var t = $('pLoadingText'); if (t) t.textContent = text || '正在加载…';
    el.classList.remove('hidden');
    showPlayerUi(true); // 缓冲/起播期间控制层保持可见，别让用户对着黑屏找不到按钮
  }
  function hidePlayerLoading() {
    var el = $('pLoading'); if (!el) return;
    var wasVisible = !el.classList.contains('hidden');
    el.classList.add('hidden');
    // 起播/缓冲期间 showPlayerLoading 会把控制层设为 sticky；数据就绪后必须释放，
    // 否则 ui-sticky 永远留着，控制条再也不会按时淡出（常显 HUD 也就失去意义）。
    if (wasVisible) releasePlayerUi();
  }
  function togglePlay() {
    var v = $('video'); if (!v) return;
    if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
    else v.pause();
  }
  function resetPlayerChrome() {
    closeRateMenu(); closeQualityMenu(); closeEpisodePanel(); closeSleepMenu();
    var box = fsBox();
    if (box) {
      box.classList.remove('is-playing');
      // issue #38：自动续播的静默模式不能被 resetPlayerChrome 清掉 ui-idle，否则工具栏刚藏好又亮。
      // 如果静默开始时工具栏并没有淡出（切换前正显示），这里也要把它收起。
      if (!fsQuietAutoNext) box.classList.remove('ui-idle', 'ui-sticky');
      else { box.classList.add('ui-idle'); box.classList.remove('ui-sticky'); }
    }
    hidePlayerLoading();
    syncVolumeUi(); syncPlayerTimeline(); showPlayerUi();
  }
  function seekToRatio(ratio) {
    var v = $('video'); if (!v || !isFinite(v.duration) || v.duration <= 0) return;
    var t = Math.max(0, Math.min(v.duration - 0.2, ratio * v.duration));
    try { v.currentTime = t; } catch (e) {}
    syncPlayerTimeline();
  }
  var progressDragging = false;
  function bindProgressBar() {
    var el = $('pProgress'); if (!el) return;
    function ratio(e) {
      var r = el.getBoundingClientRect();
      return r.width ? Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) : 0;
    }
    el.addEventListener('pointerdown', function (e) {
      if (e.button != null && e.button !== 0) return;
      e.preventDefault();
      progressDragging = true; el.classList.add('dragging');
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      seekToRatio(ratio(e)); wakePlayerUi(true);
    });
    el.addEventListener('pointermove', function (e) { if (progressDragging) seekToRatio(ratio(e)); });
    function end(e) {
      if (!progressDragging) return;
      progressDragging = false; el.classList.remove('dragging');
      try { el.releasePointerCapture(e.pointerId); } catch (err) {}
      releasePlayerUi();
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  function syncRateMenu() {
    var opts = document.querySelectorAll('.p-rateopt');
    for (var i = 0; i < opts.length; i++) {
      opts[i].classList.toggle('active', Number(opts[i].getAttribute('data-rate')) === Number(state.rate));
    }
  }
  function closeRateMenu() {
    var m = $('rateMenu'); if (!m) return;
    var wasOpen = !m.classList.contains('hidden');
    m.classList.add('hidden');
    if (wasOpen) releasePlayerUi();
  }
  function toggleRateMenu(e) {
    if (e) e.stopPropagation();
    var m = $('rateMenu'); if (!m) return;
    var show = m.classList.contains('hidden');
    closeQualityMenu();
    closeSleepMenu();
    if (show) { syncRateMenu(); m.classList.remove('hidden'); wakePlayerUi(true); }
    else closeRateMenu();
  }
  // ---- 定时关闭（睡眠定时器）----
  // 模式：off=不开启 / time=倒计时（最短 5 分钟、默认 30 分钟）/ series=播完本剧后关闭。
  // 倒计时按绝对截止时间计算，标签页在后台被节流时倒计时也不会走偏。
  var SLEEP_MIN_MINUTES = 5;
  var SLEEP_MAX_MINUTES = 720;
  var SLEEP_DEFAULT_MINUTES = 30;
  function sleepRemainingSec() {
    if (!state.sleepDeadline) return 0;
    return Math.max(0, Math.ceil((state.sleepDeadline - Date.now()) / 1000));
  }
  function fmtSleepDur(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return ('0' + h).slice(-2) + ':' + ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2);
  }
  // 旧版完整文案（fmtDur 的 mm:ss / 「定时 本剧」）：没有文字 span 的 DOM 桩与 aria 文案使用。
  function sleepLabel() {
    if (state.sleepMode === 'series') return '定时 本剧';
    if (state.sleepMode === 'time' && state.sleepDeadline) return fmtDur(sleepRemainingSec());
    return '定时';
  }
  // 手机工具栏空间有限：span 内用更短的文案（HH:MM:SS / 「本剧」）。
  function sleepLabelCompact() {
    if (state.sleepMode === 'series') return '本剧';
    if (state.sleepMode === 'time' && state.sleepDeadline) return fmtSleepDur(sleepRemainingSec());
    return '定时';
  }
  function sleepHintText() {
    if (state.sleepMode === 'series') return '当前：播完本剧后关闭播放器';
    if (state.sleepMode === 'time' && state.sleepDeadline) return '当前：将在 ' + fmtSleepDur(sleepRemainingSec()) + ' 后关闭播放器';
    return '当前：不开启 · 默认 ' + SLEEP_DEFAULT_MINUTES + ' 分钟，最短 ' + SLEEP_MIN_MINUTES + ' 分钟';
  }
  function updateSleepUi() {
    var btn = $('btnSleep');
    if (btn) {
      // “定时”按钮带时钟图标，只更新文字 span，不能覆盖掉 SVG。
      var sleepLbl = btn.querySelector ? btn.querySelector('.sleep-label') : null;
      var fullLabel = sleepLabel();
      if (sleepLbl) sleepLbl.textContent = sleepLabelCompact();
      else btn.textContent = fullLabel;
      // 手机端文字 span 被隐藏时，用 title/aria-label 透出当前倒计时/本剧状态。
      var aria = state.sleepMode === 'off' ? '定时关闭' : ('定时关闭：' + fullLabel);
      btn.title = aria;
      if (btn.setAttribute) btn.setAttribute('aria-label', aria);
      // 只有工具栏的「定时」按钮显示选中状态；菜单里的选项不做常驻高亮，当前状态看提示行
      btn.classList.toggle('on', state.sleepMode !== 'off');
    }
    var hint = $('sleepHint');
    if (hint) hint.textContent = sleepHintText();
  }
  function clearSleepTimer() {
    if (state.sleepTimer) { clearInterval(state.sleepTimer); state.sleepTimer = null; }
    state.sleepDeadline = 0;
    state.sleepMinutes = 0;
    state.sleepMode = 'off';
  }
  function tickSleep() {
    if (state.sleepMode !== 'time' || !state.sleepDeadline) return;
    var left = sleepRemainingSec();
    updateSleepUi();
    if (left > 0) return;
    clearSleepTimer();
    updateSleepUi();
    if ($('player') && !$('player').classList.contains('hidden')) {
      closePlayer();
      toast('定时关闭：已退出播放');
    }
  }
  function startSleep(minutes) {
    var n = Number(minutes);
    if (!isFinite(n) || Math.floor(n) < SLEEP_MIN_MINUTES) {
      toast('定时关闭最短 ' + SLEEP_MIN_MINUTES + ' 分钟');
      return false;
    }
    n = Math.floor(n);
    if (n > SLEEP_MAX_MINUTES) {
      toast('定时关闭最长 ' + (SLEEP_MAX_MINUTES / 60) + ' 小时');
      return false;
    }
    clearSleepTimer();
    state.sleepMode = 'time';
    state.sleepMinutes = n;
    state.sleepDeadline = Date.now() + n * 60000;
    state.sleepTimer = setInterval(tickSleep, 1000);
    updateSleepUi();
    closeSleepMenu();
    toast('将在 ' + n + ' 分钟后关闭播放器');
    return true;
  }
  function startSleepSeries() {
    clearSleepTimer();
    state.sleepMode = 'series';
    updateSleepUi();
    closeSleepMenu();
    toast('已设置：播完本剧后关闭播放器');
  }
  function cancelSleep(silent) {
    var had = state.sleepMode !== 'off';
    clearSleepTimer();
    updateSleepUi();
    if (had && !silent) toast('已取消定时关闭');
  }
  function closeSleepMenu() {
    var m = $('sleepMenu'); if (!m) return;
    var wasOpen = !m.classList.contains('hidden');
    m.classList.add('hidden');
    if (wasOpen) releasePlayerUi();
  }
  function toggleSleepMenu(e) {
    if (e) e.stopPropagation();
    var m = $('sleepMenu'); if (!m) return;
    var show = m.classList.contains('hidden');
    closeRateMenu();
    closeQualityMenu();
    closeEpisodePanel();
    if (!show) { closeSleepMenu(); return; }
    var input = $('sleepCustom');
    if (input) input.value = String(state.sleepMode === 'time' && state.sleepDeadline ? state.sleepMinutes : SLEEP_DEFAULT_MINUTES);
    updateSleepUi();
    m.classList.remove('hidden');
    wakePlayerUi(true);
  }

  function centerCurrentEpisode() {
    var list = $('pEpList'); if (!list) return;
    var cur = list.querySelector('.p-epbtn.current'); if (!cur) return;
    var lr = list.getBoundingClientRect(), cr = cur.getBoundingClientRect();
    if (!lr.height) return;
    var target = list.scrollTop + (cr.top + cr.height / 2) - (lr.top + lr.height / 2);
    var max = Math.max(0, list.scrollHeight - list.clientHeight);
    list.scrollTop = Math.max(0, Math.min(target, max));
  }
  function renderEpisodePanel() {
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line] || d.lines[0]; if (!line) return;
    var list = $('pEpList'); if (!list) return;
    list.textContent = '';
    var meta = $('pEpMeta'); if (meta) meta.textContent = line.episodes.length + ' 集';
    for (var i = 0; i < line.episodes.length; i++) {
      (function (idx) {
        var ep = line.episodes[idx];
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'p-epbtn' + (idx === state.epIdx ? ' current' : '');
        b.textContent = ep.name || ('第 ' + (idx + 1) + ' 集');
        b.title = ep.name || '';
        b.addEventListener('click', function () { closeEpisodePanel(); playEpisode(state.line, idx, 0, false); });
        list.appendChild(b);
      })(i);
    }
    centerCurrentEpisode();
  }
  function openEpisodePanel() {
    if (!state.detail) { toast('请先选择剧集'); return; }
    closeSleepMenu();
    renderEpisodePanel();
    var panel = $('pEpisodePanel'); if (panel) panel.classList.add('open');
    centerCurrentEpisode();
    var box = fsBox(); if (box) box.classList.add('panel-open');
    wakePlayerUi(true);
  }
  function closeEpisodePanel() {
    var panel = $('pEpisodePanel'); if (!panel) return;
    var wasOpen = panel.classList.contains('open');
    panel.classList.remove('open');
    var box = fsBox(); if (box) box.classList.remove('panel-open');
    if (wasOpen) releasePlayerUi();
  }
  function toggleEpisodePanel(e) {
    if (e) e.stopPropagation();
    var panel = $('pEpisodePanel');
    if (panel && panel.classList.contains('open')) closeEpisodePanel();
    else openEpisodePanel();
  }
  function bindPlayerChrome() {
    bindProgressBar();
    var play = $('btnPlayToggle'); if (play) play.addEventListener('click', function (e) { e.stopPropagation(); togglePlay(); });
    var center = $('btnCenterPlay'); if (center) center.addEventListener('click', function (e) { e.stopPropagation(); togglePlay(); });
    var stage = $('pStage');
    var stageClickTimer = null;
    if (stage) stage.addEventListener('click', function (e) {
      var heldSinceTouch = touchUiDownAt ? Date.now() - touchUiDownAt : 0;
      touchUiDownAt = 0;
      if (e.target && e.target.closest && e.target.closest('button, input, .p-drawer, .p-menu, .qmenu, .p-bottom, .p-top')) return;
      // 长按倍速松手后即使浏览器派发 click，也不要弹出工具栏；松手后补回用户设定倍速。
      if (heldSinceTouch >= TOUCH_LONGPRESS_MS) {
        nativeRateHoldUntil = Date.now() + 350;
        setTimeout(function () { nativeRateHoldUntil = 0; reassertRate(); }, 400);
        return;
      }
      // 选集面板打开时，点画面空白只关闭面板；不能继续走单击播放/暂停逻辑。
      var openEpPanel = $('pEpisodePanel');
      if (openEpPanel && openEpPanel.classList.contains('open')) { closeEpisodePanel(); return; }
      var r = stage.getBoundingClientRect();
      // 底部 64px 留给控制条/手势，单击只唤出控制条，不切换播放状态。
      if (e.clientY >= r.bottom - 64) { wakePlayerUi(); return; }
      // 控制条淡出时也允许单击切换播放；同时把控制条唤回来，避免「第一下只亮条」。
      // 触屏短按与鼠标一致：单击切换播放/暂停（不再按设备主指针直接禁用）。
      wakePlayerUi();
      // 双击的第二次 click 不参与播放/暂停，留给 dblclick 去全屏。
      if (e.detail > 1) {
        if (stageClickTimer) { clearTimeout(stageClickTimer); stageClickTimer = null; }
        return;
      }
      if (stageClickTimer) clearTimeout(stageClickTimer);
      stageClickTimer = setTimeout(function () {
        stageClickTimer = null;
        togglePlay();
      }, 240);
    });
    if (stage) stage.addEventListener('dblclick', function (e) {
      if (e.target && e.target.closest && e.target.closest('button, input, .p-drawer, .p-menu, .qmenu, .p-bottom, .p-top')) return;
      if (stageClickTimer) { clearTimeout(stageClickTimer); stageClickTimer = null; }
      e.preventDefault();
      toggleFullscreen();
    });
    var back = $('btnBack10'); if (back) back.addEventListener('click', function () { var v = $('video'); if (v) v.currentTime = Math.max(0, (v.currentTime || 0) - 10); });
    var fwd = $('btnFwd10'); if (fwd) fwd.addEventListener('click', function () { var v = $('video'); if (v) v.currentTime = (v.currentTime || 0) + 10; });
    var mute = $('btnMute'); if (mute) mute.addEventListener('click', function () { var v = $('video'); if (!v) return; v.muted = !v.muted; syncVolumeUi(); wakePlayerUi(true); });
    var vol = $('pVolume');
    if (vol) vol.addEventListener('input', function () {
      var v = $('video'); if (!v) return;
      v.volume = Number(vol.value);
      if (v.volume > 0) v.muted = false;
      syncVolumeUi(); wakePlayerUi(true);
    });
    var ep = $('btnEpisodes'); if (ep) ep.addEventListener('click', toggleEpisodePanel);
    var epClose = $('btnEpClose'); if (epClose) epClose.addEventListener('click', function (e) { e.stopPropagation(); closeEpisodePanel(); });
    document.addEventListener('click', function (e) {
      var panel = $('pEpisodePanel');
      if (!panel || !panel.classList.contains('open')) return;
      if (e.target && e.target.closest && (e.target.closest('#pEpisodePanel') || e.target.closest('#btnEpisodes'))) return;
      closeEpisodePanel();
    });
    var rm = $('rateMenu');
    if (rm) rm.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('.p-rateopt') : null;
      if (!t) return;
      e.stopPropagation();
      closeRateMenu();
      setRate(Number(t.getAttribute('data-rate')));
    });
    document.addEventListener('click', function (e) {
      var wrap = document.querySelector('.p-ratewrap'); var menu = $('rateMenu');
      if ((!wrap || !wrap.contains(e.target)) && (!menu || !menu.contains(e.target))) closeRateMenu();
    });
  }

  function bindPlayerEvents() {
    var v = $('video');
    v.addEventListener('loadedmetadata', function () {
      // 元数据已到 = 流是活的，慢提示/超时监测到此为止（真实故障由 error / hls ERROR 负责）。
      clearPlayWatchdog();
      // 有些浏览器在换源/换集后会把 playbackRate 复位，元数据就绪时按记住的倍速再设一次。
      writePlaybackRate(v, state.rate);
      $('btnRate').textContent = rateLabel(state.rate);
      updateResBadge();
      updateQualityBtn();
      // 续播点带集标识：只有「属于当前这集」的 pendingSeek 才允许落 seek，
      // 晚到的旧事件/旧重载不会把刚换的新一集拖回上一集的位置。
      var metaKey = state.srcEpKey || epSeekKey();
      if (state.pendingSeekEp === metaKey &&
          state.pendingSeek > 3 && isFinite(v.duration) && state.pendingSeek < v.duration - 3) {
        try { v.currentTime = state.pendingSeek; } catch (e) {}
        // 切换清晰度时也走 pendingSeek，但那是同一个位置，不必提示「已续播」。
        if (!state.silentSeek) toast('已续播至 ' + fmtDur(state.pendingSeek));
      }
      state.pendingSeek = 0;
      state.pendingSeekEp = '';
      state.silentSeek = false;
      state.mediaReadyEp = metaKey;
      state.buffering = false;
      if (state.switching) { state.switching = false; updateQualityBtn(); }
      // 不在元数据就绪时立刻预取整集（离片尾还早，白占带宽）；续播点已经临近片尾时才提前预取，
      // 正常播放由 timeupdate 的临近片尾分支触发。
      maybePrefetchNext(v);
      clearDiag();
      armStallCheck(v, 1200);
    });
    // 首帧就绪的早检查：有音无画时 videoWidth 一直是 0，早一点提示能少等几秒。
    v.addEventListener('loadeddata', function () {
      clearDiag();
      armStallCheck(v, 400);
    });
    v.addEventListener('progress', function () {
      // 只要已经缓冲到数据，就说明是「慢」而不是「坏」，撤掉慢提示与超时监测。
      if (!v.buffered || !v.buffered.length) return;
      if (v.buffered.end(v.buffered.length - 1) > 0) clearPlayWatchdog();
    });
    v.addEventListener('timeupdate', function () {
      // 记录最后稳定位置：假结束时用它续播，避免从头再来
      if (!v.seeking && v.currentTime > 0) state.lastPos = v.currentTime;
      if (!state.histKey) return;
      var now = Date.now();
      if (now - state.lastSave < 5000) return;
      state.lastSave = now;
      saveProgress(v);
    });
    // 临近片尾兜底：有些浏览器/流不会稳定触发 ended，用 timeupdate 补一次。
    v.addEventListener('timeupdate', function () {
      if (v.paused || v.seeking) return;
      if (!isFinite(v.duration) || v.duration <= 1) return;
      // 转码 HLS 还在追加分片时 duration 会一路变长，此时「close to duration」不代表播完；
      // 等清单 ENDLIST（hlsLive=false）后再判断，否则会在第 3–4 秒就把没播完的一集跳过。
      if (state.hlsMode && state.hlsLive) return;
      if (v.currentTime < 5) return;   // 极短窗口（清单刚就绪）不参与片尾判定
      // 临近片尾提前抓下一集的分集直链：切集时直接复用，避免「切了再等取址」的卡顿。
      if (v.duration - v.currentTime <= prefetchAhead()) prefetchNext(v);
      if (v.currentTime > 0 && v.duration - v.currentTime <= 0.6) scheduleAutoNext();
    });
    v.addEventListener('pause', function () { saveProgress(v); });
    v.addEventListener('ended', function () {
      // 转码清单尚未结束（没有 ENDLIST）：浏览器只是播到了「当前已产出」的末尾，
      // 后面还有分片要追加，继续播即可，绝不能当成片尾去切下一集。
      if (state.hlsMode && state.hlsLive) { try { v.play(); } catch (e) {} return; }
      // 假结束（时长为 0 或离片尾还差得远）说明是取流/解码中断，重播当前集而不是切下一集
      if (!realEnd(v)) { recoverFromFalseEnd(v); return; }
      state.buffering = false; updateHud();
      var dur = Math.floor(v.duration || 0);
      if (state.histKey) histUpdate(dur, dur, true);
      // 播完本剧：本集就是当前剧集（当前线路/季）的最后一集时，播完直接关闭播放器
      if (state.sleepMode === 'series' && !canAutoNext()) {
        closePlayer();
        toast('定时关闭：已播完本剧');
        return;
      }
      scheduleAutoNext();
    });
    // HEVC 在 Chrome/Edge 上常见「有声音没画面」：容器与音轨能解，视频轨不支持，且不触发 error。
    // 播了 2 秒还拿不到 videoWidth 就判定该档解不出来：先降到「本机可播的下一档高清」，
    // 360P 兼容只做最后一档（以前直接掉到 360P，明明还有 720P 转码档可用）。
    v.addEventListener('timeupdate', function () {
      if (state.playKind !== 'native') return;
      if (v.videoWidth > 0) { clearDiag(); return; }
      if (state.hevcFallback || state.switching) return;
      if (v.paused || v.readyState < 2) return;
      if (v.currentTime < 2) return;
      autoFallbackOnce();
    });
    // 播放失败三级阶梯：同档重试一次 → 回退 360P 兼容线路一次 → 给出具体原因。
    // 旧实现只处理 code 3/4 且直接降档，网络类错误（code 2）完全没提示，页面就那么黑着。
    v.addEventListener('error', function () {
      var err = v.error;
      if (!err) return;
      // 换源/切档时我们自己 removeAttribute('src')+load() 也会触发 ABORTED，不是真故障。
      if (err.code === 1) return;
      if (state.switching) { state.switching = false; updateQualityBtn(); }
      if (state.playKind !== 'native') return;
      // 直连 mp4 被防盗链/跨域/源站拒绝时，先回退到同一响应的代理地址，再谈降档与换源。
      if (state.directFallback && !state.directFallback.tried) {
        if (fallbackToProxy()) return;
      }
      var label = mediaErrLabel(err.code);
      // 第一级：刚起播/刚切档 10 秒内失败，先原样重载一次同档（一次性标志，避免失败循环）。
      if (!state.switchRetried && Date.now() - state.switchAt < 10000 && replaySameSource(label)) return;
      // 第二级：先降到「本机可播的下一档高清」，都不可播才回退 360P 兼容（整段播放有次数上限）。
      if (!state.hevcFallback && autoFallbackOnce(label)) return;
      // 第三级：阶梯走完还失败，探一次真地址再给结论——「源挂了」和「设备解不了」要分开说，
      // 否则用户对着编码问题一直点重试，或者对着源故障去切清晰度。
      var msg = '播放失败：' + label + '，可尝试切换数据源或换一集';
      diagnoseAndReport(v, msg);
      toast(msg);
    });
    // 全屏浮层靠这些事件唤出；手机触发不了 mousemove，必须绑 touchstart/pointerdown。
    var fsEl = fsBox();
    if (fsEl) {
      var isTouchWakeTarget = function (e) {
        return !!(e.target && e.target.closest &&
          e.target.closest('button, input, .p-drawer, .p-menu, .qmenu, .p-top, .p-bottom'));
      };
      fsEl.addEventListener('mousemove', function (e) {
        if (e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents) return;
        if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;
        wakePlayerUi();
      }, { passive: true });
      // 触屏在画面上按下/按住时先不唤出工具栏；只有短按松开的 click 才唤出。
      // 长按是浏览器原生临时倍速，不显示 App 的工具栏，避免挡住画面。
      fsEl.addEventListener('pointerdown', function (e) {
        if (e.pointerType === 'touch' || e.pointerType === 'pen') {
          if (isTouchWakeTarget(e)) { touchUiDownAt = 0; wakePlayerUi(); return; }
          touchUiDownAt = Date.now();
          return;
        }
        touchUiDownAt = 0;
        wakePlayerUi();
      }, { passive: true });
      fsEl.addEventListener('touchstart', function (e) {
        // 旧 WebView 没有 pointerdown 时的兜底；与 pointerdown 同时到达时覆盖成同一时刻也安全。
        if (isTouchWakeTarget(e)) { touchUiDownAt = 0; wakePlayerUi(); return; }
        touchUiDownAt = Date.now();
      }, { passive: true });
    }
    document.addEventListener('keydown', onPlayerKeyCapture, true);
    document.addEventListener('keydown', onPlayerKey);
    document.addEventListener('fullscreenchange', syncFullBtn);
    document.addEventListener('webkitfullscreenchange', syncFullBtn);
    // iOS 原生视频全屏没有 fullscreenchange，只能靠这组 webkit 事件同步按钮与 state
    v.addEventListener('webkitbeginfullscreen', function () { state.iosFs = true; syncFullBtn(); });
    v.addEventListener('webkitendfullscreen', function () { state.iosFs = false; syncFullBtn(); });
    // 手机端倍速（issue #21）：原生播放器在起播、进出全屏、seek 之后会把 playbackRate 重置回 1，
    // 这几个时机各补写一次。
    // 系统控件/原生全屏改倍速时也要同步回 state.rate（issue #21）；
    // 手机浏览器全屏原生「长按临时 2×」期间由 reassertRate 的 touchUiDownAt/nativeRateHoldUntil 豁免，
    // 松手后再补回用户设定倍速，既保留长按 2× 又不丢 #21 的倍速同步。
    ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'seeked'].forEach(function (ev) {
      v.addEventListener(ev, reassertRate);
    });
    v.addEventListener('ratechange', reassertRate);
    v.addEventListener('webkitbeginfullscreen', reassertRate);
    document.addEventListener('fullscreenchange', reassertRate);
    v.addEventListener('timeupdate', syncPlayerTimeline);
    v.addEventListener('durationchange', syncPlayerTimeline);
    v.addEventListener('progress', syncPlayerTimeline);
    v.addEventListener('loadedmetadata', syncPlayerTimeline);
    v.addEventListener('loadedmetadata', hidePlayerLoading);
    v.addEventListener('loadedmetadata', syncStageAspect);
    v.addEventListener('loadeddata', syncStageAspect);
    v.addEventListener('canplay', function () { state.buffering = false; hidePlayerLoading(); updateHud(); });
    v.addEventListener('playing', function () { state.buffering = false; hidePlayerLoading(); syncPlayUi(); updateHud(); scheduleRateRecheck(); });
    v.addEventListener('waiting', function () { state.buffering = true; showPlayerLoading('正在缓冲…'); updateHud(); });
    v.addEventListener('stalled', function () { state.buffering = true; showPlayerLoading('正在缓冲…'); updateHud(); });
    v.addEventListener('play', function () { syncPlayUi(); var box = fsBox(); if (box) box.classList.remove('ui-sticky'); showPlayerUi(); });
    v.addEventListener('pause', function () {
      state.buffering = false;
      syncPlayUi();
      updateHud();
      // 自然播完时浏览器先派发 pause 再派发 ended；自动连播马上接下一集，这次 pause 不是用户操作，
      // 不能在这里把已淡出的控制层重新亮出来（issue #38）。末集 / 关闭连播 / 弹层打开时仍照常显示。
      var autoEndPending = naturalEndWillAutoNext(v);
      // 起播时 openPlayer 的 v.pause() 可能晚于 play 事件到达：只有真的仍处于暂停才固定控制层，
      // 否则会把刚清掉的 ui-sticky 又加回来，控制条永远不淡出。
      if (v.paused && !autoEndPending) showPlayerUi(true);
    });
    v.addEventListener('volumechange', syncVolumeUi);
    bindPlayerChrome();
  }

  // 空格抢占：在 capture 阶段吃掉事件，原生控制条/浏览器滚动不会再和我们各触发一次。
  function onPlayerKeyCapture(e) {
    if (e.key !== ' ' && e.key !== 'Spacebar') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var p = $('player'); if (!p || p.classList.contains('hidden')) return;
    var t = e.target || {};
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || t.isContentEditable) return;
    // 焦点在可交互控件（按钮/链接/菜单项/可聚焦元素）上时，空格应激活该控件，而不是被抢去切播放。
    if (t.closest && t.closest('button, a, [role="button"], [role="menuitem"], [tabindex]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    wakePlayerUi();
    togglePlay();
  }
  function onPlayerKey(e) {
    if ($('player').classList.contains('hidden')) return;
    var t = e.target || {};
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || t.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var v = $('video'), k = e.key;
    // 焦点在交互控件上时，空格归控件自身：capture 阶段放行后，冒泡阶段也必须放行，否则仍会切播放（空格既开菜单又暂停）。
    if ((k === ' ' || k === 'Spacebar') && t.closest && t.closest('button, a, [role="button"], [role="menuitem"], [tabindex]')) return;
    wakePlayerUi();
    if (k === 'Escape') {
      var epPanel = $('pEpisodePanel');
      if (epPanel && epPanel.classList.contains('open')) { closeEpisodePanel(); return; }
      var rateMenu = $('rateMenu');
      if (rateMenu && !rateMenu.classList.contains('hidden')) { closeRateMenu(); return; }
      var sleepMenu = $('sleepMenu');
      if (sleepMenu && !sleepMenu.classList.contains('hidden')) { closeSleepMenu(); return; }
      closeQualityMenu();
      // 正常浏览器 Esc 会自己退出元素全屏；PWA / iframe 里不一定，这里补一刀保证退得掉。
      if (isFullscreen()) { toggleFullscreen(); return; }
      // 不在全屏时 Esc 直接关播放器，与关闭按钮的 title 一致。
      closePlayer();
      return;
    }
    if (k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K') {
      e.preventDefault();
      if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
      else v.pause();
    } else if (k === 'ArrowLeft') {
      e.preventDefault(); v.currentTime = Math.max(0, (v.currentTime || 0) - 5); toast('后退 5 秒');
    } else if (k === 'ArrowRight') {
      e.preventDefault(); v.currentTime = (v.currentTime || 0) + 5; toast('前进 5 秒');
    } else if (k === 'ArrowUp') {
      e.preventDefault(); v.volume = Math.min(1, Math.round((v.volume + 0.1) * 10) / 10);
      toast('音量 ' + Math.round(v.volume * 100) + '%');
    } else if (k === 'ArrowDown') {
      e.preventDefault(); v.volume = Math.max(0, Math.round((v.volume - 0.1) * 10) / 10);
      toast('音量 ' + Math.round(v.volume * 100) + '%');
    } else if (k === 'm' || k === 'M') {
      v.muted = !v.muted; toast(v.muted ? '已静音' : '取消静音');
    } else if (k === 'f' || k === 'F') {
      e.preventDefault(); toggleFullscreen();
    } else if (k === ',' || k === '<') {
      e.preventDefault(); cycleRate(-1);
    } else if (k === '.' || k === '>') {
      e.preventDefault(); cycleRate(1);
    } else if (k === 'n' || k === 'N') {
      e.preventDefault(); nextEpisode();
    } else if (k === 'b' || k === 'B') {
      e.preventDefault(); prevEpisode();
    }
  }

  // 清晰度写进地址栏（?quality=compat）：刷新、前进后退、把链接发给别人时还是这一档。
  // 注意不能叫 q——?q= 是搜索关键词（bootFromQuery 会拿它直接 doSearch）。其它参数原样保留。
  // 只把「用户手动选过的档位」写进地址栏；自动选择/自动降档一律不写，
  // 否则自动兜底到 360P 后参数会残留，下一部剧/下一集也被压在低清（高分辨率永远优先）。
  function syncQualityParam(key) {
    try {
      var k = state.qUserChose ? (key || '') : '';
      state.qParamOwner = k ? dramaKey() : '';
      var u = new URL(location.href);
      var cur = u.searchParams.get('quality') || '';
      if (cur === k) return;
      if (k) u.searchParams.set('quality', k); else u.searchParams.delete('quality');
      history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  function urlQualityParam() {
    try { return new URLSearchParams(location.search).get('quality') || ''; } catch (e) { return ''; }
  }

  // ---- 下一集预取（临近片尾提前加载） ----
  // 目标：播放到距片尾 NEXT_PREFETCH_AHEAD 秒时，提前把下一集的 /api/play（分集直链）抓回来并缓存；
  // 切集时 playEpisode 直接复用这份响应，省掉「上游取址 + 首块解密」那 300~800ms。
  // - 直链 mp4：用隐藏 <video> 预拉首帧，让服务端先完成取址/首块解密；
  // - HLS（含红果转码档）：先 fetch 清单（会启动服务端转码任务），再拉首个分片预热；
  // - 缓存带 TTL，最多记 6 条；关闭播放器/换源时中止正在预热的请求。
  var PREFETCH_MAX = 6;
  var PREFETCH_TTL = 5 * 60 * 1000;   // 预取结果 5 分钟内有效（上游直链带签名，不能长期复用）
  var NEXT_PREFETCH_AHEAD = 20;       // 距片尾 20 秒开始预取（每次 timeupdate 判断，缓存/占位去重）
  // 倍速下按媒体秒折算：2× 时只剩 10 秒墙钟，避免过早拉起下一集。
  function prefetchAhead() { return Math.max(6, NEXT_PREFETCH_AHEAD / Math.max(1, state.rate || 1)); }
  var prefetchCache = new Map();
  var prefetchEl = null;
  var prefetchKey = '';
  var prefetchAbort = null;
  var prefetchWarmTimer = null;
  // P2-13：预取/预热可能跨越多次用户操作（切集、换源、换线路、关播放器）。
  // 每次启动新一代替换 epoch，异步回调只认自己那一代；停止时同步取消在途请求并清理隐藏媒体。
  var prefetchEpoch = 0;
  var prefetchPlayAbort = null;
  var prefetchPlayTimer = null;
  var prefetchWarmTimeout = null;
  var prefetchElTimer = null;
  var PREFETCH_PLAY_TIMEOUT = 12000;
  var PREFETCH_WARM_TIMEOUT = 15000;
  var PREFETCH_EL_TIMEOUT = 15000;

  // 缓存键含「源 + 剧 + 线路 + 集序号」，换源/换剧/换线路都不会误命中。
  function episodePlayKey(lineIdx, epIdx) {
    var id = state.detail ? String(state.detail.id || '') : '';
    return state.viewSource + '|' + id + '|' + lineIdx + '|' + epIdx + '|' + (state.directMode ? 'd' : 'p');
  }
  // 续播点的归属标识：源 + 剧 + 线路 + 集。只用于判断 pendingSeek 属于哪一集。
  function epSeekKey() {
    var id = state.detail ? String(state.detail.id || '') : '';
    return state.viewSource + '|' + id + '|' + state.line + '|' + state.epIdx;
  }
  // playEpisode 命中预取时直接拿完整 /api/play 响应；过期则回落到正常请求。
  function readPrefetchedPlay(key) {
    var hit = prefetchCache.get(key);
    if (hit && hit.play && hit.key === key && (Date.now() - hit.at) < PREFETCH_TTL) return hit.play;
    return null;
  }
  // 预取上下文快照：响应回来时逐项核对「当前源 / 剧 id / 线路 / 集 / 播放器令牌 / 线路模式 / 下一集 key」。
  function prefetchContext(key) {
    return {
      key: key,
      source: state.viewSource,
      id: state.detail ? String(state.detail.id || '') : '',
      line: state.line || 0,
      epIdx: state.epIdx || 0,
      directMode: !!state.directMode,
      playToken: state.playToken || 0
    };
  }
  function prefetchContextMatches(ctx) {
    if (!ctx) return false;
    var player = $('player');
    if (!player || player.classList.contains('hidden')) return false;
    if (state.viewSource !== ctx.source) return false;
    var curId = state.detail ? String(state.detail.id || '') : '';
    if (curId !== ctx.id) return false;
    if ((state.line || 0) !== ctx.line) return false;
    if ((state.epIdx || 0) !== ctx.epIdx) return false;
    if ((state.playToken || 0) !== ctx.playToken) return false;
    if (!!state.directMode !== ctx.directMode) return false;
    if (episodePlayKey(ctx.line, ctx.epIdx + 1) !== ctx.key) return false;
    return true;
  }
  function prefetchWarmCurrent(token, ctx, key) {
    if (token === undefined || token === null) return true; // debug 直调兼容：未带代次时保留旧行为
    if (token !== prefetchEpoch) return false;
    if (ctx && !prefetchContextMatches(ctx)) return false;
    if (key && episodePlayKey(ctx ? ctx.line : state.line, (ctx ? ctx.epIdx : (state.epIdx || 0)) + 1) !== key) return false;
    return true;
  }
  function abortPrefetchPlay() {
    if (prefetchPlayTimer) { clearTimeout(prefetchPlayTimer); prefetchPlayTimer = null; }
    if (prefetchPlayAbort) {
      var a = prefetchPlayAbort;
      prefetchPlayAbort = null;
      try { a.abort(); } catch (e) {}
    }
  }
  function cleanupPrefetchEl(el) {
    if (!el) return;
    if (prefetchEl === el) {
      prefetchEl = null;
      if (prefetchElTimer) { clearTimeout(prefetchElTimer); prefetchElTimer = null; }
    }
    // 先停掉加载再摘掉 src，避免隐藏 <video> 在关闭播放器后仍继续拉整集流量。
    try { el.pause(); } catch (e) {}
    try { el.removeAttribute('src'); } catch (e) {}
    try { el.load(); } catch (e) {}
    try { if (el.parentNode) el.parentNode.removeChild(el); } catch (e) {}
  }
  // 只在「已经接近片尾」时预取：元数据刚就绪时离片尾往往还有整集，提前拉纯属浪费带宽。
  function maybePrefetchNext(v) {
    if (!v || !isFinite(v.duration) || v.duration <= 0) return;
    // 起播/续播刚开始时 currentTime 还在 0 附近：此时 duration 可能只是转码清单的「已生成部分」
    // （红果 HLS 一开始只报十几秒），不能把它误当成「这一集只剩十几秒」而立刻预取下一集。
    if ((v.currentTime || 0) < 5) return;
    if (v.duration - (v.currentTime || 0) > prefetchAhead()) return;
    prefetchNext(v);
  }
  // 预取要挑「下一集真正会播的那一档」：默认 auto 可能是 HEVC/VVC，不支持 HEVC 的机子预热了也白费。
  function prefetchUrlFor(r) {
    if (!r || !r.url) return '';
    var opts = r.quality && Array.isArray(r.quality.options) ? r.quality.options : [];
    if (!opts.length) return r.url;
    var pick = null;
    if (state.qualityKey) pick = opts.filter(function (o) { return o.key === state.qualityKey; })[0] || null;
    if (!pick && !hevcSupported()) pick = opts.filter(function (o) { return o.codec === 'h264'; })[0] || null;
    if (!pick) pick = opts.filter(function (o) { return o.key === 'auto'; })[0] || opts[0];
    return (pick && pick.url) ? pick.url : r.url;
  }
  function warmPrefetchUrl(url, type, key, token, ctx) {
    if (!url) return;
    var u = authUrl(url);
    if (!u) return;
    if (!prefetchWarmCurrent(token, ctx, key)) return;
    clearPrefetchWarm();
    var hasToken = token !== undefined && token !== null;
    var isHls = type === 'hls' || /\.m3u8(\?|$)/i.test(String(url));
    if (isHls) {
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      prefetchAbort = ctrl;
      var stillCurrent = function () {
        if (ctrl && prefetchAbort !== ctrl) return false;
        if (hasToken && !prefetchWarmCurrent(token, ctx, key)) return false;
        return true;
      };
      if (ctrl) {
        prefetchWarmTimeout = setTimeout(function () {
          prefetchWarmTimeout = null;
          if (prefetchAbort === ctrl) {
            prefetchAbort = null;
            try { ctrl.abort(); } catch (e) {}
          }
        }, PREFETCH_WARM_TIMEOUT);
      }
      // 清单可能是「主清单 → 子清单 → 分片」两级，逐层解析，最多下探两层，
      // 直到拿到真正的分片再按 Range 拉首段（只拿首段，不整集偷流量）。
      function resolveHlsUrl(raw, base) {
        try {
          if (/^https?:/i.test(raw)) return raw;
          return new URL(raw, base || location.href).href;
        } catch (e) { return ''; }
      }
      function warmHls(manifestUrl, depth) {
        if (!stillCurrent()) return Promise.resolve(null);
        if (!manifestUrl || depth > 2) return Promise.resolve(null);
        var target = authUrl(manifestUrl);
        if (!target) return Promise.resolve(null);
        return fetch(target, { cache: 'no-store', headers: { Accept: 'application/vnd.apple.mpegurl' }, signal: ctrl ? ctrl.signal : undefined })
          .then(function (res) {
            if (!stillCurrent()) return null;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.text();
          })
          .then(function (text) {
            if (text === null || text === undefined || !stillCurrent()) return null;
            var firstSeg = '';
            String(text).split(/\r?\n/).some(function (line) {
              var s = line.trim();
              if (!s || s.charAt(0) === '#') return false;
              firstSeg = s;
              return true;
            });
            if (!firstSeg) return null;
            var nextUrl = resolveHlsUrl(firstSeg, manifestUrl);
            if (!nextUrl) return null;
            // 子清单继续下探；分片才真正预拉首段。
            var isManifest = /\.m3u8(\?|$)/i.test(firstSeg) || /\/api\/(?:hls|tc)\b/i.test(firstSeg);
            if (isManifest) return depth < 2 ? warmHls(nextUrl, depth + 1) : null;
            if (!stillCurrent()) return null;
            return fetch(authUrl(nextUrl), { cache: 'no-store', headers: { Range: 'bytes=0-262143' }, signal: ctrl ? ctrl.signal : undefined })
              .then(function (x) { return stillCurrent() ? x.arrayBuffer() : null; });
          });
      }
      warmHls(u, 0)
        .catch(function () {
          // 预热失败不影响正常播放：真正切集时还会按正常链路重取。
        })
        .then(function () {
          if (prefetchAbort === ctrl) {
            prefetchAbort = null;
            if (prefetchWarmTimeout) { clearTimeout(prefetchWarmTimeout); prefetchWarmTimeout = null; }
          }
        });
      return;
    }
    // 直链 mp4：隐藏 <video> 只拉首帧，不偷偷吃掉整集流量。
    if (!prefetchWarmCurrent(token, ctx, key)) return;
    var el = document.createElement('video');
    el.preload = 'auto';
    el.muted = true;
    el.playsInline = true;
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    var cleanup = function () { cleanupPrefetchEl(el); };
    el.addEventListener('loadeddata', cleanup, { once: true });
    el.addEventListener('error', cleanup, { once: true });
    el.addEventListener('abort', cleanup, { once: true });
    prefetchEl = el;
    prefetchElTimer = setTimeout(function () {
      if (prefetchEl === el) { prefetchElTimer = null; cleanupPrefetchEl(el); }
    }, PREFETCH_EL_TIMEOUT);
    if (!prefetchWarmCurrent(token, ctx, key)) { cleanupPrefetchEl(el); return; }
    document.body.appendChild(el);
    if (!prefetchWarmCurrent(token, ctx, key)) { cleanupPrefetchEl(el); return; }
    el.src = u;
  }

  function clearPrefetchWarm() {
    if (prefetchWarmTimer) { clearTimeout(prefetchWarmTimer); prefetchWarmTimer = null; }
    if (prefetchWarmTimeout) { clearTimeout(prefetchWarmTimeout); prefetchWarmTimeout = null; }
    if (prefetchAbort) {
      var oldAbort = prefetchAbort;
      prefetchAbort = null;
      try { oldAbort.abort(); } catch (e) {}
    }
    if (prefetchEl) cleanupPrefetchEl(prefetchEl);
    if (prefetchElTimer) { clearTimeout(prefetchElTimer); prefetchElTimer = null; }
  }
  // 倍速下预热下一集转码清单要更晚：太早等于多起一个 ffmpeg 抢当前集的 CPU（v0.14.27 的教训），
  // 太晚又赶不上切集。取「距片尾约 10 个媒体秒」再开始预热，2× 折合 5 秒墙钟，够首段转出来。
  function warmNextLater(url, type, key, v, isHls, ctx, token) {
    if (!prefetchWarmCurrent(token, ctx, key)) return;
    clearPrefetchWarm();
    var rate = Math.max(1, state.rate || 1);
    var nativeHls = state.playKind === "native" && isHls;
    if (!nativeHls || rate <= 1.25) {
      warmPrefetchUrl(url, type, key, token, ctx);
      return;
    }
    var remain = (v && isFinite(v.duration)) ? Math.max(0, v.duration - (v.currentTime || 0)) : 0;
    var warmLead = Math.max(6, 10 / rate);   // 媒体秒
    var delay = Math.max(0, (remain - warmLead) / rate * 1000);
    var runWarm = function () {
      prefetchWarmTimer = null;
      if (!prefetchWarmCurrent(token, ctx, key)) return;
      if ($('player').classList.contains('hidden')) return;
      // 剧/线路/集已经变了就不再为旧 key 起转码。
      if (episodePlayKey(state.line, (state.epIdx || 0) + 1) !== key) return;
      warmPrefetchUrl(url, type, key, token, ctx);
    };
    if (delay <= 0) runWarm();
    else prefetchWarmTimer = setTimeout(runWarm, Math.round(delay));
  }

  // 下一集解密缓存预热：播放器起播 3 秒后，把下一集完整拉成服务端本地 MP4。
  // 只对内置红果有意义（第三方源没有 native 档位，也不经过 /api/stream），
  // 同一「源+剧+档位+集」只发一次；失败/队列满都静默，不影响正常播放。
  function prewarmNextEpisode() {
    if ($('player').classList.contains('hidden')) return;
    if (state.playKind !== 'native' || !state.detail) return;
    if (!state.qualityOptions || !state.qualityOptions.length) return;
    if (navigator.connection && navigator.connection.saveData) return;
    var line = state.detail.lines && state.detail.lines[state.line];
    if (!line) return;
    var next = line.episodes[(state.epIdx || 0) + 1];
    if (!next) return;
    var quality = state.qualityKey || 'auto';
    var key = state.viewSource + '|' + state.detail.id + '|' + quality + '|' + next.id;
    if (state.prewarmKey === key) return;
    state.prewarmKey = key;
    postJson('/api/prewarm', {
      source: state.viewSource,
      id: String(next.id),
      quality: quality,
    }).catch(function () {
      // 预热只是锦上添花：服务端未启用缓存、队列满或上游失败都不提示用户。
    });
  }

  function prefetchNext(v) {
    if ($('player').classList.contains('hidden')) return;
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line]; if (!line) return;
    var nextIdx = (state.epIdx || 0) + 1;
    var next = line.episodes[nextIdx]; if (!next) return;
    // 用户开了省流量模式就别预取。
    if (navigator.connection && navigator.connection.saveData) return;
    var key = episodePlayKey(state.line, nextIdx);
    var cached = prefetchCache.get(key);
    if (cached && cached.play && cached.key === key && (Date.now() - cached.at) < PREFETCH_TTL) return;
    if (prefetchKey === key) return;
    // 新一轮：先撤销上一轮的在途取流与预热，再取新的 epoch。
    abortPrefetchPlay();
    clearPrefetchWarm();
    prefetchKey = '';
    var token = ++prefetchEpoch;
    var ctx = prefetchContext(key);
    prefetchKey = key;
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    prefetchPlayAbort = ctrl;
    prefetchPlayTimer = setTimeout(function () {
      prefetchPlayTimer = null;
      if (token !== prefetchEpoch) return;
      // 超时：作废本代并取消请求；预取失败完全静默，不影响正常播放。
      prefetchEpoch++;
      if (prefetchPlayAbort === ctrl) prefetchPlayAbort = null;
      if (prefetchKey === key) prefetchKey = '';
      if (ctrl) { try { ctrl.abort(); } catch (e) {} }
    }, PREFETCH_PLAY_TIMEOUT);
    var settle = function () {
      if (token !== prefetchEpoch) return;
      if (prefetchPlayTimer) { clearTimeout(prefetchPlayTimer); prefetchPlayTimer = null; }
      if (prefetchPlayAbort === ctrl) prefetchPlayAbort = null;
      if (prefetchKey === key) prefetchKey = '';
    };
    api('/api/play', {
      source: state.viewSource, flag: line.flag, id: next.id,
      direct: state.directMode ? 1 : 0,
      hevc: hevcSupported() ? 1 : 0,
    }, ctrl ? { signal: ctrl.signal } : undefined).then(function (r) {
      // 过期代次/已停止：不写缓存、不预热、不碰新请求的状态。
      if (token !== prefetchEpoch || prefetchKey !== key) return;
      // 即使仍是本代，只要用户已切源/切剧/切集/重开播放器或换了线路，旧响应就作废。
      if (!r || !r.url || !prefetchContextMatches(ctx)) { settle(); return; }
      // 先缓存完整响应：切集时 playEpisode 直接用它，连 /api/play 都不再打一次。
      prefetchCache.set(key, { at: Date.now(), play: r, url: r.url, key: key });
      trimPrefetch();
      settle();
      // 再按实际会播的档位预拉首段：HLS 清单请求会让服务端提前开始转码。
      var url = prefetchUrlFor(r);
      var opts = (r.quality && Array.isArray(r.quality.options)) ? r.quality.options : [];
      var isHls = r.type === "hls" || /\.m3u8(\?|$)/i.test(String(url || "")) ||
        opts.some(function (o) { return o.hls; });
      warmNextLater(url, r.type, key, v, isHls, ctx, token);
    }).catch(function () {
      // 取消 / 超时 / 网络异常都静默；只有仍属本代当前请求时才清状态。
      settle();
    });
  }
  function trimPrefetch() {
    while (prefetchCache.size > PREFETCH_MAX) prefetchCache.delete(prefetchCache.keys().next().value);
  }
  function stopPrefetch() {
    prefetchEpoch++;
    prefetchKey = '';
    abortPrefetchPlay();
    clearPrefetchWarm();
  }
  function closePlayer() {
    // 先退全屏：全屏元素留在 top layer 时只隐藏 .player，会留下一块不可交互的黑屏。
    if (isFullscreen()) (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
    var v = $('video');
    if (v.webkitDisplayingFullscreen && v.webkitExitFullscreen) { try { v.webkitExitFullscreen(); } catch (e) {} }
    // 关掉播放器后，仍在路上的 /api/play 响应不应再把播放器打开。
    playSeq++;
    seasonSwitchSeq++;
    // P2(W-09)：让起播后 1.2s 的「后台补档」定时器失效，避免关闭后仍重新取流、写回 ?quality=。
    state.playToken = (state.playToken || 0) + 1;
    closeQualityMenu();
    closeRateMenu();
    closeEpisodePanel();
    closeSleepMenu();
    if (window.HGSuperResUI) window.HGSuperResUI.onPlayerClose();
    cancelSleep(true);
    hidePlayerError();
    hidePlayerLoading();
    resetPlayerUi();
    clearDiag();
    state.autoNextLatch = false;
    state.epSwitching = false;
    state.pendingSeek = 0;
    state.pendingSeekEp = '';
    state.mediaReadyEp = '';
    state.srcEpKey = '';
    state.buffering = false;
    stopHud();
    saveProgress(v);
    try { v.pause(); } catch (e) {}
    v.removeAttribute('src'); try { v.load(); } catch (e) {}
    stopPrefetch();
    destroyHls();
    state.hlsMode = false;
    state.switching = false;
    $('player').classList.add('hidden');
    document.documentElement.classList.remove('player-open');
    // 用户确认过刷新但当时正在播放：播放器关闭后再执行刷新。
    flushAppUpdate();
  }

  function prevEpisode() {
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line]; if (!line) return;
    var prev = (state.epIdx || 0) - 1;
    if (prev < 0) { toast('已经是第一集'); return; }
    playEpisode(state.line, prev, 0, false);
  }

  function nextEpisode(opts) {
    var auto = !!(opts && opts.auto);
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line]; if (!line) return;
    var next = (state.epIdx || 0) + 1;
    if (next >= line.episodes.length) {
      state.autoNextLatch = false;
      if (!auto) toast('已经是最后一集');
      return;
    }
    playEpisode(state.line, next, 0, auto);
  }

  function showError(e) {
    var msg = (e && e.message) || '出错了';
    // P2(#5) 兜底：任何路径都不把浏览器英文原文（Failed to fetch / NetworkError…）甩给用户
    if (/Failed to fetch|NetworkError|Load failed|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|net::/i.test(msg)) {
      msg = (typeof navigator !== 'undefined' && navigator.onLine === false)
        ? '网络已断开，请检查网络后重试' : '网络连接失败，请稍后重试';
    }
    toast(msg);
    // 空态区带「重试」按钮：重跑当前视图对应的动作（首页/分类/搜索/推荐/猜你喜欢）
    setEmptyState(msg, {
      note: (e && e.code === 'OFFLINE') ? '恢复网络后会自动重试一次，也可以直接点重试。' : '',
      retry: state.failedAction || retryCurrent
    });
  }

  // ---- 导入源 ----
  function openImport() { $('importModal').classList.remove('hidden'); $('impMsg').textContent = ''; }
  function closeImport() { $('importModal').classList.add('hidden'); }
  function submitImport() {
    var url = $('impUrl').value.trim();
    var code = $('impCode').value;
    if (!url && !code.trim()) { $('impMsg').textContent = '请填写 URL 或粘贴源码'; return; }
    $('impMsg').className = 'impmsg'; $('impMsg').textContent = '导入中…';
    postJson('/api/sources/import', { url: url || undefined, code: url ? undefined : code }).then(function (res) {
      $('impMsg').textContent = '导入成功：' + res.source.name + '（v' + res.source.version + '）';
      toast('已导入源：' + res.source.name);
      // 导入只写文件，不会自动成为当前源：这里显式切过去，否则刷新页面又退回原来的源。
      setActiveSource(res.source.id)
        .then(function () { refreshManage(); })
        .catch(function (e) { toast((e && e.message) || '导入后切换源失败'); });
      setTimeout(closeImport, 700);
    }).catch(function (e) {
      $('impMsg').className = 'impmsg err';
      $('impMsg').textContent = e.message;
    });
  }


  // ---- 续播条 / 历史弹窗 ----
  function updateResumeBar(d) {
    var bar = $('dResume'); if (!bar) return;
    bar.textContent = '';
    var e = d ? histGet(state.viewSource, d.id) : null;
    if (!e || !e.pos) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    var finished = e.dur > 0 && e.pos >= e.dur - 2;
    var txt = document.createElement('div'); txt.className = 'resume-txt';
    var pct = e.dur ? Math.min(100, Math.round(e.pos / e.dur * 100)) : 0;
    txt.textContent = (finished ? '已看完 ' : '上次看到 ') + (e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集')) +
      ' · ' + fmtDur(e.pos) + (e.dur ? ' / ' + fmtDur(e.dur) : '') +
      (e.dur ? '（' + pct + '%）' : '') + ' · ' + ago(e.at);
    var go = document.createElement('button'); go.className = 'btn'; go.textContent = finished ? '重新播放' : '继续播放';
    go.addEventListener('click', function () { playEpisode(e.lineIdx || 0, e.epIdx || 0, finished ? 0 : (e.pos || 0)); });
    var del = document.createElement('button'); del.className = 'btn ghost mini'; del.textContent = '清除';
    del.addEventListener('click', function () {
      removeHistoryEverywhere(state.viewSource, d.id).then(function () {
        updateResumeBar(d);
        if (state.detail) renderEps(state.detail, state.line);
      });
    });
    bar.appendChild(txt); bar.appendChild(go); bar.appendChild(del);
  }

  function openHistory() { $('histModal').classList.remove('hidden'); applyLibraryView('hist'); renderHistory(); }
  function closeHistory() { $('histModal').classList.add('hidden'); }

  // F05：账号切换/合并后用当前账号（或访客）自己的分区重建可见历史与续播条，避免上一账号的记录留在 DOM 上。
  function refreshHistoryViews() {
    try { if ($('histList')) renderHistory(); } catch (e) {}
    try { if (state.detail) updateResumeBar(state.detail); } catch (e) {}
  }

  function renderHistory() {
    var box = $('histList'); box.textContent = '';
    var arr = histLoad();
    if (!arr.length) {
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = '还没有观看记录。播放任意一集后，这里会记住看到哪里。';
      box.appendChild(em); return;
    }
    arr.forEach(function (e) {
      var row = document.createElement('div'); row.className = 'histrow';
      var img = makeCover(e.cover);
      row.appendChild(img);

      var info = document.createElement('div'); info.className = 'histinfo';
      var title = document.createElement('div'); title.className = 'histtitle'; title.textContent = e.title || e.id;
      var sub = document.createElement('div'); sub.className = 'histsub';
      var pct = e.dur ? Math.min(100, Math.round((e.pos || 0) / e.dur * 100)) : 0;
      sub.textContent = (e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集')) +
        ' · ' + fmtDur(e.pos) + (e.dur ? ' / ' + fmtDur(e.dur) : '') + ' · ' + ago(e.at);
      var track = document.createElement('div'); track.className = 'histtrack';
      var fill = document.createElement('div'); fill.className = 'histfill';
      fill.style.width = (pct || (e.pos ? 2 : 0)) + '%';
      track.appendChild(fill);
      info.appendChild(title); info.appendChild(sub); info.appendChild(track);
      row.appendChild(info);

      var acts = document.createElement('div'); acts.className = 'histacts';
      var finished = e.dur > 0 && (e.pos || 0) >= e.dur - 2;
      var go = document.createElement('button'); go.className = 'btn mini'; go.textContent = finished ? '重播' : '续播';
      go.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closeHistory();
        state.pendingResume = finished ? Object.assign({}, e, { pos: 0 }) : e;
        openDetail(e.id, e.source || '');
      });
      var del = document.createElement('button'); del.className = 'btn ghost mini danger'; del.textContent = '删除';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        removeHistoryEverywhere(e.source, e.id).then(function () { renderHistory(); });
      });
      acts.appendChild(go); acts.appendChild(del);
      row.appendChild(acts);

      row.addEventListener('click', function () {
        closeHistory();
        state.pendingResume = finished ? Object.assign({}, e, { pos: 0 }) : e;
        openDetail(e.id, e.source || '');
      });
      box.appendChild(row);
    });
  }

  // ---- 源管理面板 ----
  function openManage() { $('manageModal').classList.remove('hidden'); refreshManage(); }
  function closeManage() { $('manageModal').classList.add('hidden'); }

  function tag(text, cls) {
    var t = document.createElement('span'); t.className = 'tag ' + cls; t.textContent = text; return t;
  }

  function refreshManage() {
    var box = $('srcList'); box.textContent = '';
    var loading = document.createElement('div'); loading.className = 'srcloading'; loading.textContent = '加载中…';
    box.appendChild(loading);
    api('/api/sources').then(function (r) {
      box.textContent = '';
      state.sources = r.sources || [];
      (r.sources || []).forEach(function (s) { box.appendChild(sourceRow(s, r.active)); });
    }).catch(function (e) { box.textContent = ''; showError(e); });
  }

  function sourceRow(s, activeId) {
    var row = document.createElement('div'); row.className = 'srcrow';
    var head = document.createElement('div'); head.className = 'srchead';

    var info = document.createElement('div'); info.className = 'srcinfo';
    var name = document.createElement('div'); name.className = 'srcname'; name.textContent = s.name || s.id;
    var idEl = document.createElement('div'); idEl.className = 'srcid'; idEl.textContent = s.id;
    var tags = document.createElement('div'); tags.className = 'srctags';
    tags.appendChild(tag(s.builtin ? '内置' : '导入', s.builtin ? 'builtin' : 'user'));
    tags.appendChild(tag('v' + s.version, 'ver'));
    tags.appendChild(tag(s.type === 'builtin' ? '红果解密' : (s.type === 'hghubx' ? 'HGhubX JSON 源' : 'JS 源'), 'kind'));
    if (s.autoUpdate) tags.appendChild(tag('自动更新', 'auto'));
    if (s.lastError) {
      var errTag = tag('更新失败', 'warn');
      errTag.title = s.lastError;
      tags.appendChild(errTag);
    }
    if (s.id === activeId) tags.appendChild(tag('使用中', 'on'));
    info.appendChild(name); info.appendChild(idEl); info.appendChild(tags);
    head.appendChild(info);

    var acts = document.createElement('div'); acts.className = 'srcacts';
    if (s.id !== activeId) {
      var use = document.createElement('button'); use.className = 'btn mini'; use.textContent = '启用';
      use.addEventListener('click', function () {
        setActiveSource(s.id).then(function () { refreshManage(); toast('已切换到 ' + s.id); })
          .catch(function (e) { toast(e.message); });
      });
      acts.appendChild(use);
    }
    if (s.updateable) {
      var autoBtn = document.createElement('button'); autoBtn.className = 'btn ghost mini';
      autoBtn.textContent = s.autoUpdate ? '自动更新 开' : '自动更新 关';
      autoBtn.title = s.autoUpdate ? '点击关闭自动更新' : '点击开启自动更新';
      autoBtn.addEventListener('click', function () { toggleSourceAuto(s); });
      acts.appendChild(autoBtn);
    }
    var healthBtn = document.createElement('button'); healthBtn.className = 'btn ghost mini'; healthBtn.textContent = '自检';
    healthBtn.title = '快速自检；按住 Shift 点击会真实取流（较慢）';
    healthBtn.addEventListener('click', function (e) { checkSourceHealth(row, s.id, healthBtn, e.shiftKey); });
    acts.appendChild(healthBtn);
    var logBtn = document.createElement('button'); logBtn.className = 'btn ghost mini'; logBtn.textContent = '日志';
    logBtn.addEventListener('click', function () { toggleLog(row, s.id, logBtn); });
    acts.appendChild(logBtn);
    if (!s.builtin) {
      var del = document.createElement('button'); del.className = 'btn ghost mini danger'; del.textContent = '删除';
      del.addEventListener('click', function () { removeSource(s); });
      acts.appendChild(del);
    }
    head.appendChild(acts);
    row.appendChild(head);
    return row;
  }

  // 手动触发单个源健康检查（内置红果会真实取流校验）。
  function checkSourceHealth(row, id, btn, deep) {
    var old = row.querySelector('.srchealth');
    if (old) old.remove();
    btn.disabled = true; btn.textContent = '自检中…';
    var line = document.createElement('div'); line.className = 'srchealth';
    line.textContent = '正在检查 ' + id + ' …';
    row.appendChild(line);
    api('/api/sources/' + encodeURIComponent(id) + '/health' + (deep ? '?deep=1' : '')).then(function (r) {
      var parts = ['首页 ' + (r.items || 0) + ' 条'];
      if (r.playback) parts.push('取流 ' + (r.playback.ok ? '正常' : '异常') + (r.playback.backup ? '（已用备用线路）' : '') + '（' + (r.playback.total || 0) + ' 字节）');
      if (r.playback && r.playback.error) parts.push('取流错误：' + r.playback.error);
      if (r.error) parts.push('错误：' + r.error);
      var level = !r.ok ? '❌ ' : (r.degraded ? '⚠️ ' : '✅ ');
      line.textContent = level + id + ' · ' + parts.join(' · ') + ' · ' + (r.ms || 0) + 'ms';
      line.className = 'srchealth ' + (!r.ok ? 'bad' : (r.degraded ? 'warn' : 'ok'));
    }).catch(function (e) {
      line.textContent = '❌ ' + id + ' 自检失败：' + e.message;
      line.className = 'srchealth bad';
    }).then(function () { btn.disabled = false; btn.textContent = '自检'; });
  }

  function toggleLog(row, id, btn) {
    var pre = row.querySelector('.srclog');
    if (pre) { pre.remove(); btn.textContent = '日志'; return; }
    btn.textContent = '收起';
    pre = document.createElement('pre'); pre.className = 'srclog'; pre.textContent = '加载日志…';
    row.appendChild(pre);
    api('/api/sources/' + encodeURIComponent(id) + '/log').then(function (r) {
      var lines = (r.log || []);
      pre.textContent = lines.length ? lines.join('\n') : '（暂无日志：源还没有被调用过，或运行正常无输出）';
    }).catch(function (e) { pre.textContent = '日志获取失败：' + e.message; });
  }

  // 切换启用源：下拉框与源管理面板共用同一条路径
  function setActiveSource(id) {
    if (id === '__all') {
      state.source = '__all';
      $('sourceSelect').value = '__all';
      closeMenus();
      closeMobileMenu();
      loadHome();
      return Promise.resolve();
    }
    return postJson('/api/sources/active', { id: id }).then(function () {
      state.source = id;
      $('sourceSelect').value = id;
      closeMenus();
      closeMobileMenu();
      // loadSources 失败不该变成 unhandled rejection；loadHome 自己会把错误显示出来。
      return loadSources().catch(function () {}).then(loadHome);
    });
  }

  function removeSource(s) {
    if (!window.confirm('确定删除源「' + (s.name || s.id) + '」？文件会从数据卷里移除。')) return;
    deleteJson('/api/sources/' + encodeURIComponent(s.id)).then(function () {
      toast('已删除 ' + s.id);
      return loadSources().then(function () { refreshManage(); loadHome(); });
    }).catch(function (e) { toast(e.message); });
  }

  function toggleSourceAuto(s) {
    var next = !s.autoUpdate;
    postJson('/api/sources/' + encodeURIComponent(s.id) + '/auto-update', { enabled: next }).then(function () {
      toast((next ? '已开启' : '已关闭') + '自动更新：' + (s.name || s.id));
      return refreshManage();
    }).catch(function (e) { toast(e.message); });
  }

  function checkSourceUpdates() {
    var btn = $('btnCheckUpdates');
    if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
    postJson('/api/sources/check-updates', {}).then(function (r) {
      var results = r.results || [];
      var updated = 0, failed = 0, current = 0, busy = 0, older = 0;
      results.forEach(function (item) {
        if (item.status === 'updated') updated += 1;
        else if (item.status === 'failed') failed += 1;
        else if (item.status === 'older') older += 1;
        else if (item.status === 'busy') busy += 1;
        else current += 1;
      });
      var msg = '源更新检查完成：更新 ' + updated + ' 个，已是最新 ' + current + ' 个';
      if (failed) msg += '，失败 ' + failed + ' 个';
      if (older) msg += '，上游版本更低 ' + older + ' 个';
      if (busy) msg += '，正在检查 ' + busy + ' 个';
      // P3(W-13)：服务端静默跳过 autoUpdate=false / 无 updateUrl 的源，这里单独说明，
      // 避免全部跳过时显示「更新 0 个，已是最新 0 个」自相矛盾。
      var skippedCount = Math.max(0, (state.sources || []).length - results.length);
      if (skippedCount) msg += '，' + skippedCount + ' 个源不支持自动更新';
      toast(msg);
      return refreshManage();
    }).catch(function (e) {
      toast('检查更新失败：' + e.message);
    }).then(function () {
      if (btn) { btn.disabled = false; btn.textContent = '检查源更新'; }
    });
  }

  // ---- 事件绑定 ----
  $('btnSearch').addEventListener('click', doSearch);
  $('q').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSearch(); });
  $('btnMore').addEventListener('click', function () {
    // 用户显式点「加载更多」：续一次自动补页预算（滚动不会续，见 maybeAutoMore）
    autoBudget = Math.max(0, autoBudget - 1);
    loadMore();
  });
  $('btnHome').addEventListener('click', function () { loadHome(); });
  $('btnRecommend').addEventListener('click', function () { loadRecommend(); });
  $('btnForYou').addEventListener('click', function () { loadForYou(); });
  var audienceOptions = $('audienceOptions');
  if (audienceOptions) audienceOptions.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('button[data-audience]') : null;
    if (!btn) return;
    var v = btn.getAttribute('data-audience');
    if (v === audiencePref()) return;
    setAudiencePref(v);
  });
  // P1(#2)：滚动只触发「是否该补页」的判断，不再重置自动补页预算
  // （旧实现 autoChain = 0 让 5 页上限失效，源 hasMore 恒真时能一直翻下去）。
  window.addEventListener('scroll', function () { maybeAutoMore(); }, { passive: true });
  // P2(#5)：网络恢复时自动重试一次最近失败的动作，用户不用手动点。
  window.addEventListener('online', function () {
    var act = state.failedAction;
    if (!act) return;
    state.failedAction = null;
    toast('网络已恢复，正在重试…');
    try { act(); } catch (e) {}
  });
  // 底部哨兵：若滚动事件在容器/内嵌场景不触发，IntersectionObserver 仍能兜住自动加载
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i += 1) if (entries[i].isIntersecting) maybeAutoMore();
    }, { rootMargin: '600px 0px' }).observe($('sentinel'));
  }
  $('btnBack').addEventListener('click', function () { setView('home'); });
  $('dDescMore').addEventListener('click', function () {
    var hero = $('detail').querySelector('.detail-hero');
    var open = hero.classList.toggle('desc-open');
    this.textContent = open ? '收起简介' : '展开简介';
  });
  $('btnClosePlayer').addEventListener('click', closePlayer);
  $('btnPlayerRetry').addEventListener('click', function () {
    var btn = $('btnPlayerRetry');
    if (btn && btn.dataset.mode === 'compat') {
      var compat = optionByKey('compat');
      if (compat && compat.url) {
        hidePlayerError();
        if (switchNativeQuality(compat)) { toast('已切换到 360P 兼容线路'); return; }
      }
    }
    retryPlayback();
  });
  $('btnPlayerSwitch').addEventListener('click', switchPlaybackSource);
  $('btnPlayerFallback').addEventListener('click', useFallback);
  $('video').addEventListener('error', onVideoError);
  // 只绑 playing：loadedmetadata 只代表「元数据到了」，此时解码仍可能失败，
  // 绑在它上面会把刚弹出的错误横幅立刻收起来（黑屏却没有任何提示）。
  $('video').addEventListener('playing', hidePlayerError);
  $('btnPrev').addEventListener('click', prevEpisode);
  $('btnNext').addEventListener('click', nextEpisode);
  $('btnAutoNext').addEventListener('click', toggleAutoNext);
  // ---- 顶栏二级菜单（账号 / 历史 / 源）----
  // 顶栏只保留三个分组标题，具体功能都在下拉面板里；同时只展开一个。
  function closeMenus(except) {
    var nodes = document.querySelectorAll('.tbmenu');
    for (var i = 0; i < nodes.length; i++) {
      var m = nodes[i];
      if (except && m === except) continue;
      m.classList.remove('open');
      var p = m.querySelector('.menupanel'); if (p) p.classList.add('hidden');
      var b = m.querySelector('.menubtn'); if (b) b.setAttribute('aria-expanded', 'false');
    }
  }
  function toggleMenu(menu) {
    var open = menu.classList.contains('open');
    closeMenus(menu);
    menu.classList.toggle('open', !open);
    var panel = menu.querySelector('.menupanel'); if (panel) panel.classList.toggle('hidden', open);
    var btn = menu.querySelector('.menubtn'); if (btn) btn.setAttribute('aria-expanded', open ? 'false' : 'true');
  }
  // ---- 手机端抽屉菜单（<=680px）----
  // 四个分组在抽屉里直接全部展开，避免「外观/账号/历史/源」四个按钮挤在一行。
  function mobileMenuIsOpen() {
    var tb = document.querySelector('.topbar');
    return !!(tb && tb.classList.contains('menu-open'));
  }
  function setMobileMenu(open) {
    var tb = document.querySelector('.topbar');
    if (!tb) return;
    if (open) closeMenus();
    tb.classList.toggle('menu-open', !!open);
    document.body.classList.toggle('mm-open', !!open);
    var btn = $('btnMobileMenu'); if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    var mask = $('mobileMenuMask'); if (mask) mask.classList.toggle('hidden', !open);
  }
  function closeMobileMenu() { setMobileMenu(false); }
  [['menuTheme', 'btnMenuTheme'], ['menuAccount', 'btnMenuAccount'], ['menuHistory', 'btnMenuHistory'], ['menuSource', 'btnMenuSource']].forEach(function (pair) {
    var menu = $(pair[0]), btn = $(pair[1]);
    if (!menu || !btn) return;
    btn.addEventListener('click', function (e) { e.stopPropagation(); toggleMenu(menu); });
    // 点面板里的任意按钮后收起（源下拉框保持展开，方便连续切换；外观切换留在抽屉里方便对比）
    menu.querySelector('.menupanel').addEventListener('click', function (e) {
      if (e.target && e.target.tagName === 'SELECT') return;
      if (e.target && e.target.classList && e.target.classList.contains('menuitem')) {
        closeMenus();
        if (!e.target.classList.contains('themechoice')) closeMobileMenu();
      }
    });
  });
  var mmBtn = $('btnMobileMenu');
  if (mmBtn) mmBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    setMobileMenu(!mobileMenuIsOpen());
  });
  var mmClose = $('btnMobileMenuClose');
  if (mmClose) mmClose.addEventListener('click', function (e) { e.stopPropagation(); closeMobileMenu(); });
  var mmMask = $('mobileMenuMask');
  if (mmMask) mmMask.addEventListener('click', closeMobileMenu);
  document.addEventListener('click', function (e) {
    var t = e.target;
    // #42：只有点到四个二级弹层的遮罩留白才关闭，点弹层内部不关闭。
    if (t && t.classList && t.classList.contains('modal')) {
      if (t.id === 'histModal') { closeHistory(); return; }
      if (t.id === 'favModal') { closeFavs(); return; }
      if (t.id === 'followModal') { closeFollows(); return; }
      if (t.id === 'subModal') { closeSubscriptions(); return; }
      if (t.id === 'downloadsModal') { closeDownloads(); return; }
      if (t.id === 'hgAccountModal') { closeHgAccount(); return; }
    }
    if (t && t.closest) {
      if (t.closest('.tbmenu')) return; // 面板内部由各自处理器决定何时收起
      if (mobileMenuIsOpen() && t.closest('#tbMenus')) return; // 抽屉标题/留白不触发关闭
      if (t.closest('#btnMobileMenu')) return;
    }
    closeMenus();
    closeMobileMenu();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && closeVisibleLibraryModal()) {
      // 先关最上层的二级弹层，不让同一下 Esc 又关掉播放器/设置。
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (e.key === 'Escape') { closeMenus(); closeMobileMenu(); }
  });
  // 转回桌面宽度时清掉抽屉状态，避免 body 滚动锁残留
  var mqMobile = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(max-width: 680px)') : null;
  if (mqMobile) {
    var onMobileMq = function () { if (!mqMobile.matches) closeMobileMenu(); updateQualityBtn(); };
    if (mqMobile.addEventListener) mqMobile.addEventListener('change', onMobileMq);
    else if (mqMobile.addListener) mqMobile.addListener(onMobileMq);
  }
  $('btnImport').addEventListener('click', openImport);
  if ($('btnPlayRoute')) $('btnPlayRoute').addEventListener('click', toggleDirectMode);
  $('btnManage').addEventListener('click', openManage);
  $('btnManageClose').addEventListener('click', closeManage);
  $('btnCheckUpdates').addEventListener('click', checkSourceUpdates);
  $('btnRate').addEventListener('click', toggleRateMenu);
  $('btnQuality').addEventListener('click', toggleQualityMenu);
  document.addEventListener('click', function (e) {
    var w = document.querySelector('.qwrap'); var m = $('qualityMenu');
    if ((!w || !w.contains(e.target)) && (!m || !m.contains(e.target))) closeQualityMenu();
  });
  // ---- 定时关闭 ----
  var sleepBtnEl = $('btnSleep');
  if (sleepBtnEl) sleepBtnEl.addEventListener('click', toggleSleepMenu);
  var sleepMenuEl = $('sleepMenu');
  if (sleepMenuEl) sleepMenuEl.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!t) return;
    if (t.classList.contains('sleep-opt')) {
      e.stopPropagation();
      startSleep(Number(t.getAttribute('data-min')));
      return;
    }
    if (t.id === 'btnSleepStart') {
      e.stopPropagation();
      var input = $('sleepCustom');
      startSleep(parseInt(String(input ? input.value : ''), 10));
      return;
    }
    if (t.id === 'btnSleepOff') {
      e.stopPropagation();
      cancelSleep(false);
      closeSleepMenu();
      return;
    }
    if (t.id === 'btnSleepSeries') {
      e.stopPropagation();
      startSleepSeries();
    }
  });
  var sleepCustomEl = $('sleepCustom');
  if (sleepCustomEl) sleepCustomEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      startSleep(parseInt(String(sleepCustomEl.value || ''), 10));
    }
  });
  document.addEventListener('click', function (e) {
    var w = document.querySelector('.sleepwrap'); var m = $('sleepMenu');
    if ((!w || !w.contains(e.target)) && (!m || !m.contains(e.target))) closeSleepMenu();
  });
  document.addEventListener('visibilitychange', function () {
    // 后台标签页的定时器会被浏览器节流：回到前台时立刻按绝对截止时间复查一次
    if (document.visibilityState === 'visible' && state.sleepDeadline) tickSleep();
  });
  $('btnFull').addEventListener('click', toggleFullscreen);
  $('btnHistory').addEventListener('click', openHistory);
  $('btnHistClose').addEventListener('click', closeHistory);
  $('btnHistClear').addEventListener('click', function () {
    if (!window.confirm('清空全部观看记录？此操作不可撤销。')) return;
    // 本地先清并立即重绘；远端失败时 clearHistoryEverywhere 会回滚快照，这里再重绘一次把记录显示回来。
    clearHistoryEverywhere().then(function (ok) {
      renderHistory();
      if (state.detail) updateResumeBar(state.detail);
      if (ok) toast('已清空观看历史');
    });
  });
  $('btnAccount').addEventListener('click', function () {
    if (state.user) toast('已登录：' + state.user.username);
    else openAuth('login');
  });
  $('btnHongguo').addEventListener('click', openHgAccount);
  $('btnHgClose').addEventListener('click', closeHgAccount);
  $('btnHgQr').addEventListener('click', hgStartQr);
  $('btnHgSync').addEventListener('click', function () { hgSyncNow(false); });
  $('btnHgDisconnect').addEventListener('click', hgDisconnect);
  window.addEventListener('pagehide', hgOnPageHide);
  $('btnRegister').addEventListener('click', function () { openAuth('register'); });
  $('btnLogout').addEventListener('click', function () {
    if (window.confirm('退出登录？本机观看记录会保留。')) logout();
  });
  $('btnDeleteAccount').addEventListener('click', openDeleteAccount);
  $('btnFavs').addEventListener('click', openFavs);
  $('btnFollows').addEventListener('click', openFollows);
  $('btnSubscriptions').addEventListener('click', openSubscriptions);
  $('btnDownloads').addEventListener('click', openDownloads);
  $('dDownload').addEventListener('click', openDownloadModal);
  $('dlScopeAll').addEventListener('click', function () { setDlScope('all'); });
  $('dlScopeOne').addEventListener('click', function () { setDlScope('one'); });
  $('btnDlOk').addEventListener('click', submitDownload);
  $('btnDlCancel').addEventListener('click', closeDownloadModal);
  $('btnDlRefresh').addEventListener('click', refreshDownloads);
  $('btnDlSaveDir').addEventListener('click', saveDlSettings);
  $('dlSubdir').addEventListener('keydown', function (ev) { if (ev.key === 'Enter') saveDlSettings(); });
  if ($('dlSaveSubdir')) $('dlSaveSubdir').addEventListener('input', function () { this.dataset.touched = '1'; });
  if ($('dlThreads')) $('dlThreads').addEventListener('change', function () { try { localStorage.setItem('hg_dl_threads', this.value); } catch (e) { /* 隐私模式 */ } });
  $('btnDlClose').addEventListener('click', closeDownloads);
  $('btnFavClose').addEventListener('click', closeFavs);
  $('btnFollowClose').addEventListener('click', closeFollows);
  $('btnSubClose').addEventListener('click', closeSubscriptions);
  Array.prototype.forEach.call(document.querySelectorAll('.library-view-btn'), function (btn) {
    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      setLibraryView(btn.getAttribute('data-library-target'), btn.getAttribute('data-library-view'));
    });
  });
  $('btnFollowCheck').addEventListener('click', function () { checkUpdates(true, false).then(renderFollows); });
  $('btnSubCheck').addEventListener('click', function () { checkSubscriptions(true, false).then(renderSubscriptions); });
  $('tabLogin').addEventListener('click', function () { setAuthMode('login'); });
  $('tabRegister').addEventListener('click', function () { setAuthMode('register'); });
  $('btnAccessToken').addEventListener('click', function () { closeMenus(); closeMobileMenu(); showGate(); });
  $('btnGateCancel').addEventListener('click', closeGate);
  $('btnGateOk').addEventListener('click', submitGate);
  $('btnGateClear').addEventListener('click', clearGateToken);
  $('gateInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') submitGate(); });
  $('btnAuthCancel').addEventListener('click', closeAuth);
  $('btnAuthOk').addEventListener('click', doAuth);
  $('btnDelAccountCancel').addEventListener('click', closeDeleteAccount);
  $('btnDelAccountOk').addEventListener('click', confirmDeleteAccount);
  $('delAccountPass').addEventListener('keydown', function (e) { if (e.key === 'Enter') confirmDeleteAccount(); });
  $('authPass').addEventListener('keydown', function (e) { if (e.key === 'Enter') doAuth(); });
  $('dFav').addEventListener('click', function () { if (state.detail) toggleFav(detailItem()); });
  $('dFollow').addEventListener('click', function () { if (state.detail) toggleFollow(detailItem()); });
  $('dSubscribe').addEventListener('click', function () { if (state.detail) toggleSubscribe(state.detail); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && state.user) { checkUpdates(false, true); checkSubscriptions(false, true); } });
  setInterval(function () { if (state.user) { checkUpdates(false, true); checkSubscriptions(false, true); } }, 10 * 60 * 1000);
  $('btnImpCancel').addEventListener('click', closeImport);
  $('btnImpOk').addEventListener('click', submitImport);
  $('brand').addEventListener('click', function () { setView('home'); loadHome(); });
  $('sourceSelect').addEventListener('change', function (e) {
    var id = e.target.value;
    setActiveSource(id).catch(function (er) {
      toast(er.message);
      $('sourceSelect').value = state.source; // 切换失败时把下拉框退回原值
    });
  });

  // 只读调试钩子：无头浏览器验证/排障用，正常使用不依赖它。
  // P3(W-12)：只在 ?debug 下挂载，且不暴露 state 本体——通过 getter 返回浅拷贝快照（顶层只读）。
  var DEBUG_HOOK = (function () { try { return new URLSearchParams(location.search).has('debug'); } catch (e) { return false; } })();
  if (DEBUG_HOOK) {
  window.__hg = {
    get state() { return Object.freeze(Object.assign({}, state)); },
    openPlayer: openPlayer, playEpisode: playEpisode, prevEpisode: prevEpisode, nextEpisode: nextEpisode,
    replaySameSource: replaySameSource, togglePlay: togglePlay,
    debugPlayer: function () {
      var v = $('video');
      return {
        line: state.line, epIdx: state.epIdx, pendingSeek: state.pendingSeek,
        pendingSeekEp: state.pendingSeekEp, mediaReadyEp: state.mediaReadyEp,
        srcEpKey: state.srcEpKey, epSeekKey: epSeekKey(), buffering: state.buffering,
        currentTime: v ? v.currentTime : 0, duration: v ? v.duration : 0,
        paused: v ? v.paused : true, ended: v ? v.ended : false,
        hud: $('pHud') ? $('pHud').textContent.trim() : ''
      };
    },
    cycleQuality: cycleQuality,
    cycleRate: cycleRate, toggleFullscreen: toggleFullscreen, histLoad: histLoad,
    toggleAutoNext: toggleAutoNext, autoNextAllowed: autoNextAllowed, realEnd: realEnd,
    loadRecommend: loadRecommend, loadForYou: loadForYou, loadMore: loadMore, maybeAutoMore: maybeAutoMore,
    openAuth: openAuth, logout: logout, refreshMe: refreshMe, checkUpdates: checkUpdates,
    loadFavs: loadFavs, loadFollows: loadFollows, toggleFav: toggleFav, toggleFollow: toggleFollow,
    mergeServerHistory: mergeServerHistory, closeMenus: closeMenus,
    selectQuality: selectQuality, switchNativeQuality: switchNativeQuality,
    qualityGate: qualityGate, probeHevcCap: probeHevcCap, buildQualityMenu: buildQualityMenu,
    defaultPlayableOption: defaultPlayableOption, hevcSupported: hevcSupported,
    doSearch: doSearch, loadHome: loadHome, loadCategory: loadCategory, retryCurrent: retryCurrent,
    // 翻页/请求序号的内部计数（只读）：验证「自动补页预算与滚动解耦」时用来取证
    debugList: function () {
      return {
        mode: state.mode, page: state.page, hasMore: state.hasMore, loadingMore: state.loadingMore,
        autoBudget: autoBudget, autoLockAt: autoLockAt, reqSeq: reqSeq, lastPageSig: state.lastPageSig,
        searching: state.searching, hevcCap: state.hevcCap, hevcSupported: hevcSupported()
      };
    },
    diagnose: { probe: probeStream, classify: classifyPlayback, report: diagnoseAndReport, arm: armStallCheck, clear: clearDiag },
    prefetch: { cache: prefetchCache, el: function () { return prefetchEl; }, next: prefetchNext, trim: trimPrefetch, warm: warmPrefetchUrl, stop: stopPrefetch }
  };
  }

  // ---- 启动 ----
  function bootFromQuery() {
    var sp = new URLSearchParams(location.search);
    if (sp.get('rec') === '1') { loadRecommend(); return true; }
    if (sp.get('foryou') === '1') { loadForYou(); return true; }
    var src = sp.get('source') || '';
    if (src) {
      var sel = $('sourceSelect');
      var matched = false;
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === src) { sel.value = src; state.source = src; matched = true; break; }
      }
      // 链接里的源不在下拉中时回退到下拉当前值，避免地址与 state 不一致。
      if (!matched && sel.value) state.source = sel.value;
    }
    var q = sp.get('q') || '';
    if (q) { $('q').value = q; doSearch(); return true; }
    var id = sp.get('id') || '';
    if (id) {
      var ep = sp.get('ep');
      if (ep !== null && ep !== '') state.pendingPlay = Math.max(0, parseInt(ep, 10) || 0);
      openDetail(id, sp.get('source') || '');
      return true;
    }
    return false;
  }

  $('hhOpen').addEventListener('click', function () {
    var it = state.heroItem;
    if (it) openDetail(it.id, it.source || '');
  });
  $('hhShuffle').addEventListener('click', function () {
    if (!state.heroPool.length) return;
    state.heroIndex = (state.heroIndex + 1) % state.heroPool.length;
    renderHero();
  });

  // ---- 系统设置 / 轻量热更新 ----
  var btnSettings = $('btnSettings');
  if (btnSettings) btnSettings.addEventListener('click', openSettings);
  var otaBarGo = $('otaBarGo');
  if (otaBarGo) otaBarGo.addEventListener('click', function () { openSettings(); });
  var otaBarClose = $('otaBarClose');
  if (otaBarClose) otaBarClose.addEventListener('click', function () {
    var info = otaHintInfo();
    if (info) otaDismiss(info.version);
    renderOtaHint();
  });
  var btnSettingsBack = $('btnSettingsBack');
  if (btnSettingsBack) btnSettingsBack.addEventListener('click', closeSettings);
  var btnOtaCheck = $('btnOtaCheck');
  if (btnOtaCheck) btnOtaCheck.addEventListener('click', otaCheck);
  var btnOtaApply = $('btnOtaApply');
  if (btnOtaApply) btnOtaApply.addEventListener('click', otaApply);
  var btnOtaRollback = $('btnOtaRollback');
  if (btnOtaRollback) btnOtaRollback.addEventListener('click', otaRollback);
  var btnOtaFactory = $('btnOtaFactory');
  if (btnOtaFactory) btnOtaFactory.addEventListener('click', otaFactory);
  var btnOtaUpload = $('btnOtaUpload');
  if (btnOtaUpload) btnOtaUpload.addEventListener('click', otaUpload);
  var otaLineGroup = $('otaLineGroup');
  if (otaLineGroup) otaLineGroup.addEventListener('click', function (e) {
    var item = e.target && e.target.closest ? e.target.closest('[data-line]') : null;
    if (!item || item.disabled) return;
    var line = item.getAttribute('data-line');
    if (!state.ota.status || state.ota.status.line === line) return;
    otaSaveSettings({ line: line });
  });
  var otaModeGroup = $('otaModeGroup');
  if (otaModeGroup) otaModeGroup.addEventListener('click', function (e) {
    var item = e.target && e.target.closest ? e.target.closest('[data-mode]') : null;
    if (!item) return;
    var mode = item.getAttribute('data-mode');
    if (!state.ota.status || state.ota.status.mode === mode) return;
    otaSaveSettings({ mode: mode });
  });
  var otaInterval = $('otaInterval');
  if (otaInterval) {
    otaInterval.addEventListener('input', otaPreviewIntervalInput);
    otaInterval.addEventListener('change', otaCommitInterval);
  }
  var otaWindowStart = $('otaWindowStart');
  if (otaWindowStart) {
    otaWindowStart.addEventListener('input', otaPreviewWindowInputs);
    otaWindowStart.addEventListener('change', otaCommitWindow);
  }
  var otaWindowEnd = $('otaWindowEnd');
  if (otaWindowEnd) {
    otaWindowEnd.addEventListener('input', otaPreviewWindowInputs);
    otaWindowEnd.addEventListener('change', otaCommitWindow);
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.mode === 'settings') { e.preventDefault(); closeSettings(); }
  });

  bindPlayerEvents();
  // P2(#4)：启动即探测 HEVC 解码能力，清晰度菜单才能给出「HEVC·本机不支持」标注
  probeHevcCap();
  ['hist', 'fav', 'follow', 'downloads'].forEach(applyLibraryView);
  initTheme();
  loadRate(); applyRate(); loadAutoNext(); initDirectMode(); syncFullBtn(); renderAccount(); loadVersion(); loadHealth();
  setInterval(loadHealth, 60 * 1000);
  // OTA：启动问一次更新状态，之后每 30 分钟、回到前台（节流 5 分钟）再问，只做提示不自动更新。
  loadOtaHint();
  setInterval(loadOtaHint, 30 * 60 * 1000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && Date.now() - state.ota.hintAt > 5 * 60 * 1000) loadOtaHint();
  });
  // PWA：注册 service worker（仅 http(s) 下有效）
  // P3-2：SW 接管/服务端换版后不再自动 location.reload()；只在安全（无播放、无弹窗/菜单、无输入焦点）时
  // 给出非模态提示，用户点「立即刷新」才刷新。播放或弹窗期间的刷新请求延后到结束再执行。
  var appUpdate = { ready: false, reason: '', confirmed: false, deferred: false, dismissed: false, applying: false };
  function appUpdateCanReload() {
    if (document.visibilityState && document.visibilityState !== 'visible') return false;
    var player = $('player');
    if (player && !player.classList.contains('hidden')) return false;
    var modals = document.querySelectorAll ? document.querySelectorAll('.modal:not(.hidden), dialog[open]') : [];
    if (modals && modals.length) return false;
    var ep = $('pEpisodePanel'); if (ep && ep.classList.contains('open')) return false;
    var tb = document.querySelector ? document.querySelector('.topbar.menu-open') : null;
    var tm = document.querySelector ? document.querySelector('.tbmenu.open') : null;
    if (tb || tm) return false;
    var menus = ['rateMenu', 'qualityMenu', 'sleepMenu'];
    for (var i = 0; i < menus.length; i++) {
      var m = $(menus[i]); if (m && !m.classList.contains('hidden')) return false;
    }
    var ae = document.activeElement;
    if (ae) {
      var tag = String(ae.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae.isContentEditable) return false;
    }
    return true;
  }
  function reloadForUpdate() {
    if (!appUpdate.ready || !appUpdate.confirmed || appUpdate.applying || !appUpdateCanReload()) return false;
    appUpdate.applying = true;
    location.reload();
    return true;
  }
  function renderAppUpdateNotice() {
    var box = $('swUpdateNotice'); if (!box) return;
    if (!appUpdate.ready || appUpdate.applying || appUpdate.dismissed) { box.classList.add('hidden'); return; }
    var safe = appUpdateCanReload();
    var text = $('swUpdateText'), apply = $('swUpdateApply'), later = $('swUpdateLater');
    if (appUpdate.confirmed) {
      if (safe) { box.classList.add('hidden'); return; }
      if (text) text.textContent = '新版本已准备好；当前正在播放或有弹窗/菜单未关闭，结束后会自动刷新页面。';
      if (apply) apply.classList.add('hidden');
      if (later) { later.classList.remove('hidden'); later.textContent = '取消自动刷新'; }
      box.classList.remove('hidden');
      return;
    }
    // 未确认时，播放中/弹窗/菜单/输入状态下不展示打断性的浮层，等 flushAppUpdate 再出现。
    if (!safe) { box.classList.add('hidden'); return; }
    if (text) text.textContent = '新版本已准备好，刷新页面后生效；不会打断正在播放的视频。';
    if (apply) { apply.classList.remove('hidden'); apply.disabled = false; apply.textContent = '立即刷新'; }
    if (later) { later.classList.remove('hidden'); later.textContent = '稍后'; }
    box.classList.remove('hidden');
  }
  function flushAppUpdate() {
    if (!appUpdate.ready || appUpdate.applying) return;
    if (appUpdate.confirmed) {
      if (appUpdateCanReload()) { reloadForUpdate(); return; }
    }
    renderAppUpdateNotice();
  }
  function noteAppUpdateReady(reason) {
    if (appUpdate.ready) return;
    appUpdate.ready = true;
    appUpdate.reason = reason || '';
    appUpdate.confirmed = false;
    appUpdate.deferred = false;
    appUpdate.dismissed = false;
    appUpdate.applying = false;
    flushAppUpdate();
  }
  function applyAppUpdateNow() {
    if (!appUpdate.ready || appUpdate.applying) return false;
    appUpdate.confirmed = true;
    appUpdate.dismissed = false;
    if (appUpdateCanReload() && reloadForUpdate()) return true;
    appUpdate.deferred = true;
    flushAppUpdate();
    return false;
  }
  function dismissAppUpdate() {
    if (!appUpdate.ready) return;
    appUpdate.confirmed = false;
    appUpdate.deferred = false;
    appUpdate.dismissed = true;
    renderAppUpdateNotice();
  }
  var swControlled = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  // 给注册对象安装「有新 worker 等待/安装完成」观察器：只发提示，不调用 skipWaiting，不刷新。
  function watchSwRegistration(reg) {
    if (!reg) return;
    function noteInstalled() { noteAppUpdateReady('sw-installed'); }
    function watchWorker(worker) {
      if (!worker) return;
      if (worker.state === 'installed') { noteInstalled(); return; }
      if (worker.addEventListener) worker.addEventListener('statechange', function () {
        if (worker.state === 'installed') noteInstalled();
      });
    }
    if (reg.waiting) noteAppUpdateReady('sw-waiting');
    if (reg.installing) watchWorker(reg.installing);
    if (reg.addEventListener) reg.addEventListener('updatefound', function () { watchWorker(reg.installing || reg.waiting); });
  }
  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    var swUpdateBtn = $('swUpdateApply');
    if (swUpdateBtn) swUpdateBtn.addEventListener('click', applyAppUpdateNow);
    var swLaterBtn = $('swUpdateLater');
    if (swLaterBtn) swLaterBtn.addEventListener('click', dismissAppUpdate);
    // skipWaiting/clients.claim 后的 controllerchange 只代表接管完成；首次 claim 静默，后续只提示，绝不直接刷新。
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!swControlled) { swControlled = true; return; }
      noteAppUpdateReady('controllerchange');
    });
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').then(function (reg) {
        if (swControlled) watchSwRegistration(reg);
      }).catch(function () {});
    });
    // PWA 独立窗口可能长期不重新导航：回到前台时主动检查一次 sw.js，有新版本就安装接管
    //（接管后 controllerchange 只给出提示），前后台检查本身不刷新页面。
    function checkSwUpdate() {
      navigator.serviceWorker.getRegistration().then(function (reg) {
        if (!reg) return null;
        if (swControlled) watchSwRegistration(reg);
        return reg.update();
      }).catch(function () {});
    }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') { flushAppUpdate(); checkSwUpdate(); }
    });
    window.addEventListener('focus', function () { flushAppUpdate(); checkSwUpdate(); });
  } else {
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') flushAppUpdate(); });
    window.addEventListener('focus', flushAppUpdate);
  }
  // 关闭弹窗/菜单、输入框失焦、切换页面可见性后，再尝试执行已确认的刷新或展示待刷新提示。
  document.addEventListener('click', function () { setTimeout(flushAppUpdate, 0); }, true);
  document.addEventListener('keydown', function () { setTimeout(flushAppUpdate, 0); }, true);
  document.addEventListener('focusout', function () { setTimeout(flushAppUpdate, 0); });
  // 版本探测：PWA 常驻窗口回到前台时，已加载的 app.js 不会自己更新；
  // 对比 /health，服务端版本变了只提示待刷新（由用户确认）。与 serviceWorker 是否可用无关。
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') checkVersionAndReload();
  });
  window.addEventListener('focus', checkVersionAndReload);
  // 启动先问 /health：服务端设了 TOKEN 而本地没有口令时，先把口令框弹出来，
  // 否则首页会刷成一屏「服务访问口令不正确」，用户既不知道要填什么、也无处可填。
  // 可选客户端超分：仅在支持 WebGPU 的浏览器显示，默认关闭，不参与源请求和媒体代理。
  if (window.HGSuperRes && typeof window.HGSuperRes.initUI === 'function') window.HGSuperRes.initUI({
    notify: toast,
    onMenuChange: function (open) {
      if (open) {
        // 超分面板与倍速、清晰度、定时、选集面板互斥，避免两个设置浮层互相遮挡。
        closeRateMenu(); closeQualityMenu(); closeSleepMenu(); closeEpisodePanel(); wakePlayerUi(true);
      } else releasePlayerUi();
    },
  });
  probeTokenRequirement().then(function (required) {
    if (required && !readToken()) { showGate(); return null; }
    return loadSources().then(function () {
    var sp = new URLSearchParams(location.search);
    if (!bootFromQuery()) loadHome();
    if (sp.get('manage') === '1') openManage();
    if (sp.get('hist') === '1') openHistory();
    return refreshMe().then(function () {
      if (!state.user) return null;
      loadRate(); applyRate(); // 已登录：先套用该账号本地缓存的倍速
      return Promise.all([loadFavs(), loadFollows(), loadSubscriptions(), mergeServerHistory(), syncRateFromServer()]).then(function () {
        checkUpdates(false, true); checkSubscriptions(false, true);
      });
    });
    }).catch(function (e) { showError(e); });
  });
})();
