// F05 前端回归（审计修复）：真实 web/app.js 源码段在 vm 中执行，验证本地历史/进度/倍速按账号分区。
// 运行：node server/tests/p7-audit-frontend.mjs
// 不启动服务、不访问外网；fetch 为内存假服务，定时器为假时钟，测试结束清理全部假定时器。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush(n) { const count = n || 10; for (let i = 0; i < count; i++) await tick(); }
const plain = (x) => JSON.parse(JSON.stringify(x));

function slice(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a !== -1, '缺少起始锚点：' + startMarker);
  const b = src.indexOf(endMarker, a + startMarker.length);
  assert.ok(b !== -1, '缺少结束锚点：' + endMarker);
  return src.slice(a, b);
}
function run(ctx, code, name) { vm.runInContext(code, ctx, { filename: name || 'app-f05-extract.js' }); }

// ---------- 假时钟（仅 setTimeout/clearTimeout；不保留真实句柄） ----------
function makeClock() {
  let now = 100000;
  let seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + (Number(ms) || 0) }); return id; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!next || t.at < next.t.at || (t.at === next.t.at && id < next.id))) next = { id, t };
        }
        if (!next) break;
        now = next.t.at;
        timers.delete(next.id);
        next.t.fn();
      }
      now = target;
    },
    pending() { return timers.size; },
    clearAll() { timers.clear(); },
  };
}

// ---------- 假 localStorage（同一浏览器多账号共享同一份 Map） ----------
function makeStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(String(k)) ? map.get(String(k)) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); },
    key(i) { return [...map.keys()][i] === undefined ? null : [...map.keys()][i]; },
    get length() { return map.size; },
  };
}

// ---------- 极简 DOM：renderHistory/updateResumeBar/账号弹窗所需 ----------
function makeElement(tag, doc) {
  let classes = new Set();
  const listeners = new Map();
  const el = {
    tagName: String(tag).toUpperCase(), nodeType: 1, ownerDocument: doc, parentNode: null, children: [], style: {}, dataset: {}, value: '', disabled: false, _text: '',
    get textContent() { return el.children.length ? el.children.map((c) => c.textContent).join('') : el._text; },
    set textContent(v) { el._text = String(v); for (const c of el.children) c.parentNode = null; el.children = []; },
    get className() { return [...classes].join(' '); },
    set className(v) { classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, force) { const on = force === undefined ? !classes.has(c) : !!force; if (on) classes.add(c); else classes.delete(c); return on; },
      contains(c) { return classes.has(c); },
      toString() { return [...classes].join(' '); },
    },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i !== -1) { el.children.splice(i, 1); c.parentNode = null; } return c; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const a = listeners.get(type) || []; const i = a.indexOf(fn); if (i !== -1) a.splice(i, 1); },
    dispatch(type, ev) {
      const event = Object.assign({ type, target: el, currentTarget: el, preventDefault() {}, stopPropagation() {} }, ev || {});
      for (const fn of (listeners.get(type) || []).slice()) fn.call(el, event);
      return event;
    },
    click() { return el.dispatch('click', {}); },
    contains(n) { let p = n; while (p) { if (p === el) return true; p = p.parentNode; } return false; },
    closest() { return null; },
    focus() {},
    setAttribute(k, v) { if (k === 'class') el.className = v; else el[k] = v; },
    getAttribute(k) { return el[k] === undefined ? null : el[k]; },
  };
  return el;
}
function makeDocument() {
  const byId = new Map();
  const doc = {
    createElement(tag) { return makeElement(tag, doc); },
    getElementById(id) { return byId.get(id) || null; },
    register(id, tag) { const el = makeElement(tag || 'div', doc); byId.set(id, el); return el; },
  };
  return doc;
}

// ---------- 内存假服务端：按 token 区分账号，记录全部请求 ----------
function makeServer() {
  const users = { a: { id: 'a', username: 'alice' }, b: { id: 'b', username: 'bob' } };
  const state = { history: { a: [], b: [] }, prefs: { a: null, b: null } };
  const handlers = {};
  const requests = [];
  const uidOf = (token) => {
    if (!token || String(token).indexOf('tok-') !== 0) return null;
    const id = String(token).slice(4);
    return users[id] ? id : null;
  };
  const unauthorized = () => ({ status: 401, body: { code: 'UNAUTHORIZED', error: '未授权' } });
  handlers['POST /api/auth/login'] = (req) => {
    const username = String((req.body && req.body.username) || '');
    const id = username === 'alice' ? 'a' : (username === 'bob' ? 'b' : null);
    if (!id) return { status: 401, body: { error: '账号或密码错误' } };
    return { body: { token: 'tok-' + id, user: users[id] } };
  };
  handlers['POST /api/auth/logout'] = () => ({ body: { ok: true } });
  handlers['GET /api/auth/me'] = (req) => { const id = uidOf(req.token); if (!id) return unauthorized(); return { body: { user: users[id] } }; };
  handlers['GET /api/me/history'] = (req) => { const id = uidOf(req.token); if (!id) return unauthorized(); return { body: { items: plain(state.history[id]) } }; };
  handlers['PUT /api/me/history'] = (req) => { const id = uidOf(req.token); if (!id) return unauthorized(); state.history[id].push(Object.assign({}, req.body)); return { body: { ok: true } }; };
  handlers['GET /api/me/prefs'] = (req) => { const id = uidOf(req.token); if (!id) return unauthorized(); return { body: { prefs: state.prefs[id] == null ? {} : { rate: state.prefs[id] } } }; };
  handlers['PUT /api/me/prefs'] = (req) => { const id = uidOf(req.token); if (!id) return unauthorized(); state.prefs[id] = req.body && req.body.rate; return { body: { ok: true } }; };
  handlers['DELETE /api/me/history'] = (req) => { const id = uidOf(req.token); if (!id) return unauthorized(); state.history[id] = []; return { body: { ok: true } }; };
  handlers['DELETE /api/auth/me'] = (req) => { const id = uidOf(req.token); if (!id) return unauthorized(); state.history[id] = []; return { body: { ok: true } }; };
  const server = { handlers, state, requests, users, uidOf };
  function findHandler(req) {
    const key = req.method + ' ' + req.path;
    if (handlers[key]) return handlers[key];
    if (req.method === 'DELETE' && req.path.indexOf('/api/me/history/') === 0) {
      return (r) => {
        const id = uidOf(r.token);
        if (!id) return unauthorized();
        const parts = r.path.slice('/api/me/history/'.length).split('/').map((s) => decodeURIComponent(s));
        state.history[id] = state.history[id].filter((e) => !(e.source === parts[0] && e.id === parts[1]));
        return { body: { ok: true } };
      };
    }
    return null;
  }
  server.fetch = async function (url, opts) {
    const o = opts || {};
    const method = String(o.method || 'GET').toUpperCase();
    const qi = url.indexOf('?');
    const pth = qi === -1 ? url : url.slice(0, qi);
    const query = qi === -1 ? '' : url.slice(qi + 1);
    const body = o.body ? JSON.parse(o.body) : null;
    const headers = o.headers || {};
    const req = { method, url, path: pth, query, body, headers, token: headers['X-Auth-Token'] || '', auth: headers.Authorization || '' };
    requests.push(req);
    const h = findHandler(req);
    if (!h) throw new Error('unexpected request: ' + method + ' ' + url);
    const desc = await h(req);
    if (!desc) return { ok: true, status: 200, text: () => Promise.resolve('') };
    const status = desc.status || 200;
    const respBody = Object.prototype.hasOwnProperty.call(desc, 'body') ? desc.body : desc;
    const text = (respBody === undefined || respBody === null) ? '' : JSON.stringify(respBody);
    return { ok: status >= 200 && status < 300, status, text: () => Promise.resolve(text) };
  };
  return server;
}

// ---------- 组装 vm 世界：抽取真实 app.js 源码段 ----------
const activeWorlds = [];
function makeWorld() {
  const storage = makeStorage();
  const clock = makeClock();
  const doc = makeDocument();
  for (const id of ['histList', 'dResume', 'authUser', 'authPass', 'btnAuthOk', 'authMsg', 'authModal', 'video', 'btnRate', 'delAccountPass', 'delAccountMsg', 'btnDelAccountOk', 'delAccountModal']) {
    doc.register(id, (id === 'authUser' || id === 'authPass' || id === 'delAccountPass') ? 'input' : 'div');
  }
  const server = makeServer();
  const toasts = [];
  const state = { user: null, histKey: null, lastSave: 0, pendingResume: null, rate: 1, detail: null, viewSource: '', favs: [], follows: [] };
  const ctx = {
    console, URLSearchParams, JSON, Math, Number, String, Object, Array, Promise, Date,
    encodeURIComponent, decodeURIComponent, isFinite, parseFloat,
    localStorage: storage, document: doc, fetch: server.fetch,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state, toasts,
    $: (id) => doc.getElementById(id),
    toast: (m) => { toasts.push(String(m)); },
    showGate: () => {},
    readToken: () => '',
    checkUpdates: () => Promise.resolve(),
    loadFavs: () => Promise.resolve([]),
    loadFollows: () => Promise.resolve([]),
    loadSubscriptions: () => Promise.resolve([]),
    checkSubscriptions: () => Promise.resolve([]),
    updateDetailActions: () => {},
    setFollowBadge: () => {},
    setSubBadge: () => {},
    syncHlsBuffer: () => {},
    syncRateMenu: () => {},
    liveRateLimited: () => false,
    switchToCompatForRate: () => false,
    makeCover: () => doc.createElement('div'),
    fmtDur: (s) => String(s),
    ago: () => '刚刚',
    playEpisode: () => {},
    renderEps: () => {},
    closeHistory: () => {},
    openDetail: () => {},
  };
  vm.createContext(ctx);
  // 真实源码段 1：headers/request/api/postJson/putJson/deleteJson（校验 X-Auth-Token 由 headers 同步捕获）
  run(ctx, slice(APP, '  function headers(extra) {', '  // 顶部版本标识'), 'auth-helpers');
  // 真实源码段 2：历史分区键常量 + 历史读写 + authEpoch/histStorageKey + 删除/清空回滚
  run(ctx, slice(APP, '  var HIST_KEY', '  function histLoad() {'), 'history-keys');
  run(ctx, slice(APP, '  function histLoad() {', '  // ---- 账号 / 多设备同步 ----'), 'history');
  // 真实源码段 3：账号切换/登录/退出/删号 + 历史同步（节流推送/补推/合并）
  run(ctx, slice(APP, "  var UTOKEN_KEY = 'hg_user_token'", '  // ---- 收藏 ----'), 'account-sync');
  // 真实源码段 4：倍速分区/本地读写/同步/设置
  run(ctx, slice(APP, '  var RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];', '  // ---- HEVC 能力探测 ----'), 'rate');
  // 真实源码段 5：续播条 + 刷新历史视图 + 历史列表渲染
  run(ctx, slice(APP, '  function updateResumeBar(d) {', '  function openHistory() {'), 'resume-bar');
  run(ctx, slice(APP, '  // F05：账号切换/合并后', '  // ---- 源管理面板 ----'), 'history-ui');
  ctx.__world = { storage, clock, doc, server, toasts };
  activeWorlds.push(ctx);
  return ctx;
}

// ---------- 断言辅助 ----------
function histIds(ctx) { return plain(ctx.histLoad()).map((e) => e.id); }
function visibleText(ctx) { return ctx.__world.doc.getElementById('histList').textContent; }
function historyPuts(ctx) { return ctx.__world.server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/me/history'); }
function prefsPuts(ctx) { return ctx.__world.server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/me/prefs'); }
async function login(ctx, username) {
  const doc = ctx.__world.doc;
  doc.getElementById('authUser').value = username;
  doc.getElementById('authPass').value = 'pw-' + username;
  ctx.doAuth();
  await flush(14);
}
async function logout(ctx) { ctx.logout(); await flush(14); }
function entry(id, title, extra) {
  return Object.assign({ source: 'src1', id, title, cover: '', pos: 10, dur: 100, lineIdx: 0, lineName: '线路1', epIdx: 0, epName: '第1集', at: 100 }, extra || {});
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ================= T1 =================
test('F05-FE-01 双账号+guest 分区：旧全局键不读不回推，A/B/guest 互不污染，A 再登录恢复并补推', async () => {
  const ctx = makeWorld();
  const { storage, clock, doc, server } = ctx.__world;
  const hk = String(ctx.HIST_KEY), rk = String(ctx.RATE_KEY);
  assert.ok(hk.endsWith(':guest'), 'HIST_KEY 应为访客分区键');
  assert.ok(rk.endsWith(':guest'), 'RATE_KEY 应为访客分区键');
  assert.ok(String(ctx.HIST_PREFIX).endsWith(':u'));
  assert.ok(String(ctx.RATE_PREFIX).endsWith(':u'));
  const oldHist = hk.slice(0, -':guest'.length);
  const oldRate = rk.slice(0, -':guest'.length);
  assert.notEqual(oldHist, hk); assert.notEqual(oldRate, rk);
  const legacyHistEntry = { source: 'legacy', id: 'old1', title: '上一账号旧记录', pos: 9, dur: 10, at: 1 };
  storage.setItem(oldHist, JSON.stringify([legacyHistEntry]));
  storage.setItem(oldRate, '2');

  // guest 初始：不读旧全局键
  assert.deepEqual(plain(ctx.histLoad()), [], '旧全局历史键不得被 guest 读取');
  assert.equal(ctx.loadRate(), 1, '旧全局倍速键不得被 guest 读取');
  ctx.applyRate();
  assert.equal(doc.getElementById('video').playbackRate, 1);
  ctx.renderHistory();
  assert.ok(visibleText(ctx).includes('还没有观看记录'));
  assert.ok(!visibleText(ctx).includes('上一账号旧记录'));

  // guest 写历史/进度/倍速：只落 guest 分区，不 PUT
  ctx.histTouch({ source: 'srcg', id: 'g1', title: '访客专属剧', cover: '', pos: 5, dur: 100, epIdx: 0, epName: '第1集' });
  ctx.histUpdate(15, 100, false);
  assert.equal(ctx.state.histKey, 'srcg|g1');
  ctx.setRate(1.25);
  assert.equal(doc.getElementById('video').playbackRate, 1.25);
  assert.deepEqual(histIds(ctx), ['g1']);
  assert.equal(plain(ctx.histLoad())[0].pos, 15);
  assert.equal(storage.getItem(hk).includes('访客专属剧'), true);
  assert.equal(storage.getItem(rk), '1.25');
  assert.equal(storage.getItem(oldHist), JSON.stringify([legacyHistEntry]), '旧全局历史键保持原样');
  assert.equal(storage.getItem(oldRate), '2', '旧全局倍速键保持原样');
  assert.equal(server.requests.filter((r) => r.method === 'PUT').length, 0, 'guest 不应向服务端 PUT');

  // A 登录：只看到自己分区（此时为空），倍速缺省 1×，只回推 A 的 1×
  await login(ctx, 'alice');
  assert.equal(ctx.state.user.id, 'a');
  assert.equal(storage.getItem('hg_user_token'), 'tok-a');
  assert.deepEqual(plain(ctx.histLoad()), []);
  assert.ok(!visibleText(ctx).includes('访客专属剧'));
  assert.ok(!visibleText(ctx).includes('上一账号旧记录'));
  assert.equal(ctx.state.rate, 1, 'A 无本地值/服务端无记录应为 1×，不读 guest 1.25 或旧全局 2');
  assert.equal(doc.getElementById('video').playbackRate, 1);
  const aPrefsPuts = prefsPuts(ctx).filter((r) => r.token === 'tok-a');
  assert.ok(aPrefsPuts.length >= 1);
  assert.ok(aPrefsPuts.every((r) => r.body.rate === 1), 'A 首次回推只能是自己的缺省 1×');
  assert.equal(prefsPuts(ctx).filter((r) => r.token === 'tok-b').length, 0);
  assert.equal(storage.getItem(rk), '1.25', 'A 登录不能改 guest 倍速键');

  // A 设置倍速/写历史进度
  ctx.setRate(1.5);
  await flush(8);
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'a'), '1.5');
  assert.equal(server.state.prefs.a, 1.5);
  assert.equal(storage.getItem(rk), '1.25');
  ctx.histTouch({ source: 'src1', id: 'a1', title: 'A专属剧', cover: '', pos: 10, dur: 100, epIdx: 0, epName: '第1集' });
  ctx.histUpdate(35, 100, true);
  clock.advance(900); await flush(12);
  const a1Server = server.state.history.a.find((e) => e.id === 'a1');
  assert.ok(a1Server, 'A 的历史应 PUT 到 A 服务端');
  assert.equal(a1Server.pos, 35);
  assert.ok(historyPuts(ctx).filter((r) => r.token === 'tok-a').some((r) => r.body.id === 'a1' && r.body.pos === 35));
  assert.equal(historyPuts(ctx).filter((r) => r.token === 'tok-b').length, 0);

  // A 第二条本地记录：尚未推送到服务端就退出
  ctx.histTouch({ source: 'src1', id: 'a2', title: 'A待补推', cover: '', pos: 7, dur: 100, epIdx: 1, epName: '第2集' });
  assert.equal(plain(ctx.histLoad()).length, 2);
  ctx.renderHistory();
  assert.ok(visibleText(ctx).includes('A专属剧') && visibleText(ctx).includes('A待补推'));
  assert.ok(!visibleText(ctx).includes('访客专属剧'));

  // logout：同步切回 guest，取消 A 未发出的补推
  ctx.logout();
  assert.equal(ctx.state.user, null, 'logout 同步清内存账号');
  assert.equal(ctx.state.histKey, null);
  assert.equal(storage.getItem('hg_user_token'), null);
  assert.equal(ctx.state.rate, 1.25, 'logout 回到 guest 倍速');
  assert.equal(doc.getElementById('video').playbackRate, 1.25);
  assert.deepEqual(histIds(ctx), ['g1']);
  assert.ok(visibleText(ctx).includes('访客专属剧'));
  assert.ok(!visibleText(ctx).includes('A专属剧'));
  await flush(12);
  clock.advance(40000); await flush(12);
  assert.equal(server.state.history.a.some((e) => e.id === 'a2'), false, 'logout 已取消 A 待补推定时器');
  assert.equal(historyPuts(ctx).filter((r) => r.token === 'tok-b').length, 0);
  assert.equal(prefsPuts(ctx).filter((r) => r.token === 'tok-b').length, 0);
  assert.equal(storage.getItem(oldRate), '2');

  // B 登录：服务端只有 B 自己的记录
  server.state.history.b = [{ source: 'src2', id: 'b0', title: 'B自己的记录', cover: '', pos: 3, dur: 80, epIdx: 0, epName: '第1集', at: 500 }];
  await login(ctx, 'bob');
  assert.equal(ctx.state.user.id, 'b');
  assert.equal(storage.getItem('hg_user_token'), 'tok-b');
  assert.deepEqual(histIds(ctx), ['b0'], 'B 只看到自己本地/服务端记录');
  assert.ok(visibleText(ctx).includes('B自己的记录'));
  assert.ok(!visibleText(ctx).includes('A专属剧') && !visibleText(ctx).includes('A待补推') && !visibleText(ctx).includes('访客专属剧'));
  assert.equal(ctx.state.rate, 1, 'B 无本地倍速，不能继承 guest 1.25/A 1.5/旧全局 2');
  assert.equal(doc.getElementById('video').playbackRate, 1);
  const bPrefs = prefsPuts(ctx).filter((r) => r.token === 'tok-b');
  assert.deepEqual(plain(bPrefs.map((r) => r.body.rate)), [1], 'B 只回推当前分区缺省 1×');
  assert.equal(server.state.prefs.b, 1);
  assert.equal(storage.getItem(rk), '1.25');
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'a'), '1.5');

  // B 自己的写入
  ctx.setRate(0.75); await flush(8);
  assert.equal(server.state.prefs.b, 0.75);
  assert.equal(server.state.prefs.a, 1.5);
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'b'), '0.75');
  ctx.histTouch({ source: 'src2', id: 'b1', title: 'B新记录', cover: '', pos: 4, dur: 80, epIdx: 0, epName: '第2集' });
  ctx.histUpdate(8, 80, true);
  clock.advance(900); await flush(12);
  assert.ok(server.state.history.b.some((e) => e.id === 'b1' && e.pos === 8));
  assert.ok(historyPuts(ctx).filter((r) => r.token === 'tok-b').every((r) => r.body.id !== 'a1' && r.body.id !== 'a2' && r.body.title !== 'A专属剧' && r.body.title !== 'A待补推'));
  const bKey = ctx.HIST_PREFIX + 'b';
  const aKey = ctx.HIST_PREFIX + 'a';
  assert.deepEqual(plain(JSON.parse(storage.getItem(bKey))).map((e) => e.id).sort(), ['b0', 'b1']);
  assert.deepEqual(plain(JSON.parse(storage.getItem(aKey))).map((e) => e.id).sort(), ['a1', 'a2']);
  assert.deepEqual(plain(JSON.parse(storage.getItem(hk))).map((e) => e.id), ['g1']);
  assert.equal(storage.getItem(oldHist), JSON.stringify([legacyHistEntry]));

  // logout B -> guest 自己的历史/倍速
  await logout(ctx);
  assert.equal(ctx.state.rate, 1.25);
  assert.ok(visibleText(ctx).includes('访客专属剧'));
  assert.ok(!visibleText(ctx).includes('B自己的记录'));

  // A 再登录：恢复 A 分区并把未推送的 a2 补推到 A
  await login(ctx, 'alice');
  assert.equal(ctx.state.user.id, 'a');
  assert.deepEqual(histIds(ctx).sort(), ['a1', 'a2']);
  assert.ok(visibleText(ctx).includes('A专属剧') && visibleText(ctx).includes('A待补推'));
  assert.ok(!visibleText(ctx).includes('B自己的记录') && !visibleText(ctx).includes('访客专属剧'));
  assert.equal(ctx.state.rate, 1.5);
  assert.equal(doc.getElementById('video').playbackRate, 1.5);
  assert.ok(server.state.history.a.some((e) => e.id === 'a2'), 'A 重新登录应补推自己本地待同步记录');
  assert.deepEqual(plain(server.state.history.b.map((e) => e.id)), ['b0', 'b1']);
  assert.ok(historyPuts(ctx).filter((r) => r.token === 'tok-b').every((r) => r.body.id !== 'a2'));
});

// ================= T2 =================
test('F05-FE-02 A 的合并响应迟到/补推失败在切换账号后不写 B、不向 B PUT', async () => {
  // 2a 迟到的合并响应
  let ctx = makeWorld();
  let { storage, server, toasts } = ctx.__world;
  const aKey = ctx.HIST_PREFIX + 'a';
  storage.setItem(aKey, JSON.stringify([entry('a-local', 'A本地待推', { at: 100 })]));
  const pendingHist = [];
  server.handlers['GET /api/me/history'] = (req) => new Promise((resolve) => { pendingHist.push({ token: req.token, resolve }); });
  await login(ctx, 'alice');
  assert.equal(ctx.state.user.id, 'a');
  await logout(ctx);
  await login(ctx, 'bob');
  assert.equal(ctx.state.user.id, 'b');
  const aPending = pendingHist.find((p) => p.token === 'tok-a');
  const bPending = pendingHist.find((p) => p.token === 'tok-b');
  assert.ok(aPending && bPending);
  bPending.resolve({ body: { items: [{ source: 'src2', id: 'b0', title: 'B服务器记录', cover: '', pos: 2, dur: 20, epIdx: 0, epName: '第1集', at: 200 }] } });
  await flush(14);
  assert.deepEqual(histIds(ctx), ['b0']);
  aPending.resolve({ body: { items: [{ source: 'src1', id: 'a-srv', title: 'A服务器记录', cover: '', pos: 3, dur: 30, epIdx: 0, epName: '第1集', at: 300 }] } });
  await flush(14);
  assert.deepEqual(histIds(ctx), ['b0'], '迟到的 A 合并结果不能写进 B 分区');
  assert.ok(!visibleText(ctx).includes('A服务器记录') && !visibleText(ctx).includes('A本地待推'));
  assert.ok(visibleText(ctx).includes('B服务器记录'));
  assert.equal(historyPuts(ctx).filter((r) => r.token === 'tok-b').length, 0, '迟到 A 响应不能触发向 B 补推');
  assert.deepEqual(plain(server.state.history.b), []);
  assert.deepEqual(plain(JSON.parse(storage.getItem(aKey))).map((e) => e.id), ['a-local'], 'A 分区应保持原样');

  // 2b 补推失败后的重试在切换账号后停止
  ctx = makeWorld();
  ({ storage, server, toasts } = ctx.__world);
  const aKey2 = ctx.HIST_PREFIX + 'a';
  storage.setItem(aKey2, JSON.stringify([entry('a-retry', 'A待重试', { at: 100 })]));
  const putWaiters = [];
  server.handlers['PUT /api/me/history'] = (req) => new Promise((resolve) => { putWaiters.push({ req, resolve }); });
  await login(ctx, 'alice');
  assert.equal(putWaiters.length, 1, 'A 登录应发起一条补推 PUT');
  assert.equal(putWaiters[0].req.token, 'tok-a');
  assert.equal(putWaiters[0].req.body.id, 'a-retry');
  await logout(ctx);
  await login(ctx, 'bob');
  assert.equal(ctx.state.user.id, 'b');
  const before = historyPuts(ctx).length;
  assert.equal(before, 1);
  // A 的补推失败：若未按账号隔离，重试会以 B 身份再 PUT
  putWaiters[0].resolve({ status: 500, body: { error: 'boom' } });
  await flush(18);
  assert.equal(historyPuts(ctx).length, before, '切到 B 后 A 补推失败不得重试/不得再发 PUT');
  assert.equal(historyPuts(ctx).filter((r) => r.token === 'tok-b').length, 0);
  assert.deepEqual(histIds(ctx), []);
  assert.ok(!visibleText(ctx).includes('A待重试'));
  assert.ok(!toasts.some((t) => t.includes('同步失败')), '旧账号补推失败不应在 B 上提示');
  assert.deepEqual(plain(server.state.history.b), []);
});

// ================= T3 =================
test('F05-FE-03 倍速按账号分区：服务端无记录只回推当前分区；迟到 A 偏好不影响 B', async () => {
  // 3a 服务端无记录时回推当前分区值
  let ctx = makeWorld();
  let { storage, server, doc } = ctx.__world;
  const rk = String(ctx.RATE_KEY);
  const oldRate = rk.slice(0, -':guest'.length);
  storage.setItem(rk, '2');
  storage.setItem(ctx.RATE_PREFIX + 'a', '1.5');
  storage.setItem(oldRate, '0.5');
  await login(ctx, 'alice');
  assert.equal(ctx.state.rate, 1.5, 'A 本地 1.5 应回推');
  assert.deepEqual(plain(prefsPuts(ctx).filter((r) => r.token === 'tok-a').map((r) => r.body.rate)), [1.5]);
  assert.equal(server.state.prefs.a, 1.5);
  assert.equal(storage.getItem(rk), '2');
  await logout(ctx);
  assert.equal(ctx.state.rate, 2, 'guest 仍读自己的 2');
  await login(ctx, 'bob');
  assert.equal(ctx.state.rate, 1, 'B 无本地值回退 1，不继承 guest 2/A 1.5/旧全局 0.5');
  assert.deepEqual(plain(prefsPuts(ctx).filter((r) => r.token === 'tok-b').map((r) => r.body.rate)), [1]);
  assert.equal(server.state.prefs.b, 1);
  assert.equal(storage.getItem(rk), '2');
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'a'), '1.5');
  assert.equal(storage.getItem(oldRate), '0.5', '旧全局倍速键不被改写');

  // 3b 延迟偏好响应：A 的响应迟到不能覆盖 B
  ctx = makeWorld();
  ({ storage, server, doc } = ctx.__world);
  storage.setItem(ctx.RATE_KEY, '2');
  storage.setItem(ctx.RATE_PREFIX + 'a', '1.5');
  const pendingPrefs = [];
  server.handlers['GET /api/me/prefs'] = (req) => new Promise((resolve) => { pendingPrefs.push({ token: req.token, resolve }); });
  await login(ctx, 'alice');
  await logout(ctx);
  await login(ctx, 'bob');
  assert.equal(ctx.state.user.id, 'b');
  const pa = pendingPrefs.find((p) => p.token === 'tok-a');
  const pb = pendingPrefs.find((p) => p.token === 'tok-b');
  assert.ok(pa && pb);
  pb.resolve({ body: { prefs: {} } });
  await flush(14);
  assert.equal(ctx.state.rate, 1);
  assert.equal(doc.getElementById('video').playbackRate, 1);
  assert.deepEqual(plain(prefsPuts(ctx).filter((r) => r.token === 'tok-b').map((r) => r.body.rate)), [1]);
  pa.resolve({ body: { prefs: { rate: 0.75 } } });
  await flush(14);
  assert.equal(ctx.state.rate, 1, '迟到 A 偏好不得改写 B 当前倍速');
  assert.equal(doc.getElementById('video').playbackRate, 1);
  assert.deepEqual(plain(prefsPuts(ctx).filter((r) => r.token === 'tok-b').map((r) => r.body.rate)), [1]);
  assert.equal(server.state.prefs.b, 1);
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'b'), null, '迟到 A 偏好不得写入 B 本地分区');
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'a'), '1.5', '迟到响应也不应改写已退出的 A 分区');
  assert.equal(storage.getItem(ctx.RATE_KEY), '2');
});

// ================= T4 =================
test('F05-FE-04 logout 不等服务端：同步清内存/可见历史/续播条并切回 guest，A 分区保留', async () => {
  const ctx = makeWorld();
  const { storage, doc, server, toasts } = ctx.__world;
  const aKey = ctx.HIST_PREFIX + 'a';
  storage.setItem(ctx.HIST_KEY, JSON.stringify([entry('g1', '访客记录', { source: 'srcg', pos: 12, epIdx: 0, epName: '第1集', at: 100 })]));
  storage.setItem(ctx.RATE_KEY, '1.25');
  const aEntry = entry('a1', 'A剧', { source: 'src1', pos: 30, epIdx: 1, epName: '第2集', at: 200 });
  storage.setItem(aKey, JSON.stringify([aEntry]));
  storage.setItem(ctx.RATE_PREFIX + 'a', '1.5');
  server.state.history.a = plain([aEntry]);
  server.state.prefs.a = 1.5;
  let releaseLogout;
  server.handlers['POST /api/auth/logout'] = () => new Promise((resolve) => { releaseLogout = () => resolve({ body: { ok: true } }); });
  await login(ctx, 'alice');
  ctx.state.favs = [{ source: 'src1', id: 'a1' }];
  ctx.state.follows = [{ id: 'x' }];
  ctx.state.detail = { id: 'a1' };
  ctx.state.viewSource = 'src1';
  ctx.state.pendingResume = { source: 'src1', id: 'a1' };
  ctx.state.lastSave = 123456;
  ctx.renderHistory();
  ctx.updateResumeBar(ctx.state.detail);
  assert.ok(visibleText(ctx).includes('A剧'));
  const bar = doc.getElementById('dResume');
  assert.equal(bar.classList.contains('hidden'), false);
  assert.ok(bar.textContent.includes('第2集'));
  ctx.logout();
  // 同步断言：不等 releaseLogout
  assert.equal(ctx.state.user, null);
  assert.equal(ctx.state.histKey, null);
  assert.equal(ctx.state.pendingResume, null);
  assert.equal(ctx.state.lastSave, 0);
  assert.deepEqual(plain(ctx.state.favs), []);
  assert.deepEqual(plain(ctx.state.follows), []);
  assert.equal(storage.getItem('hg_user_token'), null);
  assert.equal(ctx.state.rate, 1.25);
  assert.equal(doc.getElementById('video').playbackRate, 1.25);
  assert.deepEqual(histIds(ctx), ['g1']);
  assert.ok(visibleText(ctx).includes('访客记录'));
  assert.ok(!visibleText(ctx).includes('A剧'));
  assert.equal(bar.classList.contains('hidden'), true, '续播条应刷新为 guest 视角，不显示 A 的续播');
  assert.ok(!bar.textContent.includes('第2集'));
  assert.ok(server.requests.some((r) => r.method === 'POST' && r.path === '/api/auth/logout' && r.token === 'tok-a'));
  assert.ok(releaseLogout, '注销请求应已发出');
  releaseLogout();
  await flush(14);
  assert.ok(toasts.includes('已退出登录'));
  assert.equal(ctx.state.user, null);
  assert.notEqual(storage.getItem(aKey), null, 'A 分区本地保留供再次登录');
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'a'), '1.5');
});

// ================= T5 =================
test('F05-FE-05 A 的删除/清空失败回滚在切账号后失效，不写 guest/B', async () => {
  const ctx = makeWorld();
  const { storage, server, toasts } = ctx.__world;
  const aKey = ctx.HIST_PREFIX + 'a';
  const aEntries = [
    entry('a1', 'A记录一', { pos: 10, epIdx: 0, epName: '第1集', at: 200 }),
    entry('a2', 'A记录二', { pos: 20, epIdx: 1, epName: '第2集', at: 300 }),
  ];
  const gEntries = [entry('g1', '访客记录', { source: 'srcg', pos: 5, dur: 50, epIdx: 0, epName: '第1集', at: 100 })];
  storage.setItem(aKey, JSON.stringify(aEntries));
  storage.setItem(ctx.HIST_KEY, JSON.stringify(gEntries));
  server.state.history.a = plain(aEntries);
  let releaseDelete;
  server.handlers['DELETE /api/me/history/src1/a1'] = () => new Promise((resolve) => { releaseDelete = () => resolve({ status: 500, body: { error: 'boom' } }); });
  await login(ctx, 'alice');
  assert.equal(ctx.state.user.id, 'a');
  const p = ctx.removeHistoryEverywhere('src1', 'a1');
  assert.deepEqual(histIds(ctx), ['a2'], '本地先删');
  await logout(ctx);
  assert.equal(ctx.state.user, null);
  assert.deepEqual(histIds(ctx), ['g1']);
  releaseDelete();
  assert.equal(await p, false);
  await flush(12);
  assert.deepEqual(histIds(ctx), ['g1'], '旧账号删除失败不得把 a1 回滚到 guest');
  assert.ok(!visibleText(ctx).includes('A记录一'));
  assert.ok(!toasts.some((t) => t.includes('删除同步失败')));
  assert.deepEqual(plain(JSON.parse(storage.getItem(aKey))).map((e) => e.id), ['a2']);

  // 清空失败迟到：先让 A 服务端只保留 a2（模拟 a1 已删）
  server.state.history.a = [plain(aEntries[1])];
  let releaseClear;
  server.handlers['DELETE /api/me/history'] = () => new Promise((resolve) => { releaseClear = () => resolve({ status: 500, body: { error: 'boom' } }); });
  await login(ctx, 'alice');
  assert.deepEqual(histIds(ctx), ['a2']);
  const p2 = ctx.clearHistoryEverywhere();
  assert.deepEqual(histIds(ctx), []);
  await logout(ctx);
  assert.deepEqual(histIds(ctx), ['g1']);
  releaseClear();
  assert.equal(await p2, false);
  await flush(12);
  assert.deepEqual(histIds(ctx), ['g1'], '旧账号清空失败不得恢复记录到 guest');
  assert.ok(!visibleText(ctx).includes('A记录二'));
  assert.ok(!toasts.some((t) => t.includes('清空同步失败')));
  assert.equal(storage.getItem(aKey), null, 'A 分区已清空（不回滚到已切走的账号）');
});

// ================= T6 =================
test('F05-FE-06 refreshMe 启动恢复按账号分区，无 token/UNAUTHORIZED 回落 guest', async () => {
  // A token：恢复 A 自己的分区
  let ctx = makeWorld();
  let { storage, server, doc } = ctx.__world;
  const aKey = ctx.HIST_PREFIX + 'a';
  storage.setItem('hg_user_token', 'tok-a');
  storage.setItem(aKey, JSON.stringify([entry('a1', 'A启动记录', { pos: 12, at: 100 })]));
  storage.setItem(ctx.RATE_PREFIX + 'a', '1.5');
  storage.setItem(ctx.HIST_KEY, JSON.stringify([entry('g1', '访客启动记录', { source: 'srcg', pos: 5, dur: 50, at: 100 })]));
  storage.setItem(ctx.RATE_KEY, '2');
  // 模拟启动前访客态：先按 guest 加载倍速/历史
  ctx.loadRate(); ctx.applyRate(); ctx.renderHistory();
  assert.equal(ctx.state.rate, 2);
  const me = await ctx.refreshMe();
  await flush(10);
  assert.equal(me.id, 'a');
  assert.equal(ctx.state.user.id, 'a');
  assert.equal(ctx.state.rate, 1.5);
  assert.equal(doc.getElementById('video').playbackRate, 1.5);
  assert.deepEqual(histIds(ctx), ['a1']);
  assert.ok(visibleText(ctx).includes('A启动记录'));
  assert.ok(!visibleText(ctx).includes('访客启动记录'));
  assert.ok(server.requests.filter((r) => r.method === 'GET' && r.path === '/api/auth/me').every((r) => r.token === 'tok-a'));

  // B token：本地只有 A/guest 数据，B 必须为空
  ctx = makeWorld();
  ({ storage, server, doc } = ctx.__world);
  storage.setItem('hg_user_token', 'tok-b');
  storage.setItem(ctx.HIST_PREFIX + 'a', JSON.stringify([entry('a1', 'A记录', { at: 100 })]));
  storage.setItem(ctx.HIST_KEY, JSON.stringify([entry('g1', '访客记录', { source: 'srcg', pos: 5, dur: 50, at: 100 })]));
  storage.setItem(ctx.RATE_KEY, '2');
  ctx.loadRate(); ctx.applyRate(); ctx.renderHistory();
  const meB = await ctx.refreshMe();
  await flush(10);
  assert.equal(meB.id, 'b');
  assert.equal(ctx.state.user.id, 'b');
  assert.deepEqual(histIds(ctx), []);
  assert.ok(visibleText(ctx).includes('还没有观看记录'));
  assert.ok(!visibleText(ctx).includes('A记录') && !visibleText(ctx).includes('访客记录'));
  assert.equal(ctx.state.rate, 1);

  // 清 token 后 refreshMe -> guest 分区
  const reqCountBefore = server.requests.length;
  ctx.setUserToken('');
  const me0 = await ctx.refreshMe();
  await flush(10);
  assert.equal(me0, null);
  assert.equal(ctx.state.user, null);
  assert.equal(server.requests.length, reqCountBefore, '无 token 不应请求 /api/auth/me');
  assert.deepEqual(histIds(ctx), ['g1']);
  assert.ok(visibleText(ctx).includes('访客记录'));
  assert.equal(ctx.state.rate, 2);

  // UNAUTHORIZED：清 token，回到 guest 分区
  ctx = makeWorld();
  ({ storage, server, doc } = ctx.__world);
  storage.setItem('hg_user_token', 'tok-bad');
  storage.setItem(ctx.HIST_KEY, JSON.stringify([entry('g1', '访客记录', { source: 'srcg', pos: 5, dur: 50, at: 100 })]));
  storage.setItem(ctx.RATE_KEY, '1.25');
  ctx.loadRate(); ctx.applyRate(); ctx.renderHistory();
  const meBad = await ctx.refreshMe();
  await flush(10);
  assert.equal(meBad, null);
  assert.equal(ctx.state.user, null);
  assert.equal(storage.getItem('hg_user_token'), null, 'UNAUTHORIZED 应清 token');
  assert.deepEqual(histIds(ctx), ['g1']);
  assert.ok(visibleText(ctx).includes('访客记录'));
  assert.equal(ctx.state.rate, 1.25);
});

// ================= T7 =================
test('F05-FE-07 删除账号响应期间切到 B：只删 A 分区，不误删 B/guest、不改 B 登录态；正常删除回 guest', async () => {
  const ctx = makeWorld();
  const { storage, server, doc, toasts } = ctx.__world;
  const aKey = ctx.HIST_PREFIX + 'a', bKey = ctx.HIST_PREFIX + 'b';
  const aEntry = entry('a1', 'A记录', { source: 'src1', pos: 10, at: 100 });
  const bEntry = entry('b1', 'B记录', { source: 'src2', pos: 20, at: 200 });
  const gEntry = entry('g1', '访客记录', { source: 'srcg', pos: 5, dur: 50, at: 50 });
  storage.setItem(aKey, JSON.stringify([aEntry]));
  storage.setItem(ctx.RATE_PREFIX + 'a', '1.5');
  storage.setItem(bKey, JSON.stringify([bEntry]));
  storage.setItem(ctx.RATE_PREFIX + 'b', '0.75');
  storage.setItem(ctx.HIST_KEY, JSON.stringify([gEntry]));
  storage.setItem(ctx.RATE_KEY, '1.25');
  server.state.history.a = [plain(aEntry)];
  server.state.history.b = [plain(bEntry)];
  server.state.prefs.a = 1.5;
  server.state.prefs.b = 0.75;
  let releaseDelete;
  server.handlers['DELETE /api/auth/me'] = () => new Promise((resolve) => { releaseDelete = () => resolve({ body: { ok: true } }); });
  await login(ctx, 'alice');
  assert.equal(ctx.state.user.id, 'a');
  doc.getElementById('delAccountPass').value = 'pw-alice';
  ctx.confirmDeleteAccount();
  assert.ok(server.requests.some((r) => r.method === 'DELETE' && r.path === '/api/auth/me' && r.token === 'tok-a'));
  assert.ok(releaseDelete, '删除请求应已发出');
  // 响应未回时退出并登录 B
  await logout(ctx);
  await login(ctx, 'bob');
  assert.equal(ctx.state.user.id, 'b');
  assert.equal(storage.getItem('hg_user_token'), 'tok-b');
  assert.deepEqual(histIds(ctx), ['b1']);
  assert.equal(ctx.state.rate, 0.75);
  releaseDelete();
  await flush(14);
  assert.equal(storage.getItem(aKey), null, '被删 A 的历史分区应清除');
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'a'), null, '被删 A 的倍速分区应清除');
  assert.notEqual(storage.getItem(bKey), null, '不能误删 B 历史分区');
  assert.deepEqual(plain(JSON.parse(storage.getItem(bKey))).map((e) => e.id), ['b1']);
  assert.equal(storage.getItem(ctx.RATE_PREFIX + 'b'), '0.75');
  assert.notEqual(storage.getItem(ctx.HIST_KEY), null);
  assert.equal(storage.getItem(ctx.RATE_KEY), '1.25');
  assert.equal(ctx.state.user.id, 'b', '迟到删除响应不得把当前 B 踢回 guest');
  assert.equal(storage.getItem('hg_user_token'), 'tok-b');
  assert.equal(ctx.state.rate, 0.75);
  assert.ok(visibleText(ctx).includes('B记录'));
  assert.ok(!visibleText(ctx).includes('A记录'));
  assert.ok(!toasts.some((t) => t.includes('账号已删除')), '迟到删除响应不应在 B 上提示');

  // 正常删除（无切换）回到 guest，保留 guest 分区
  const ctx2 = makeWorld();
  const w2 = ctx2.__world;
  w2.storage.setItem(ctx2.HIST_PREFIX + 'a', JSON.stringify([aEntry]));
  w2.storage.setItem(ctx2.RATE_PREFIX + 'a', '1.5');
  w2.storage.setItem(ctx2.HIST_KEY, JSON.stringify([gEntry]));
  w2.storage.setItem(ctx2.RATE_KEY, '1.25');
  w2.server.state.history.a = [plain(aEntry)];
  w2.server.state.prefs.a = 1.5;
  await login(ctx2, 'alice');
  w2.doc.getElementById('delAccountPass').value = 'pw-alice';
  ctx2.confirmDeleteAccount();
  await flush(14);
  assert.equal(ctx2.state.user, null);
  assert.equal(w2.storage.getItem('hg_user_token'), null);
  assert.equal(w2.storage.getItem(ctx2.HIST_PREFIX + 'a'), null);
  assert.equal(w2.storage.getItem(ctx2.RATE_PREFIX + 'a'), null);
  assert.deepEqual(histIds(ctx2), ['g1']);
  assert.equal(ctx2.state.rate, 1.25);
  assert.ok(visibleText(ctx2).includes('访客记录'));
  assert.ok(w2.toasts.some((t) => t.includes('账号已删除')));
  const delReqs = w2.server.requests.filter((r) => r.method === 'DELETE' && r.path === '/api/auth/me');
  assert.equal(delReqs.length, 1);
  assert.equal(delReqs[0].token, 'tok-a');
});

let passed = 0, failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    passed += 1;
    console.log('PASS ' + t.name);
  } catch (e) {
    failed += 1;
    console.error('FAIL ' + t.name);
    console.error((e && e.stack) || e);
  } finally {
    while (activeWorlds.length) {
      const ctx = activeWorlds.pop();
      try { ctx.__world.clock.clearAll(); } catch (e) {}
    }
  }
}
console.log('SUMMARY total=' + tests.length + ' pass=' + passed + ' fail=' + failed);
process.exitCode = failed ? 1 : 0;
